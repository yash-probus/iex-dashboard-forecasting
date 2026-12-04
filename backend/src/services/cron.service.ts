import cron from 'node-cron';
import { exec } from 'child_process';
import path from 'path';
import { PrismaClient } from '@prisma/client';
import { VidyutPravahScraper } from './scraper.service';
import { WeatherEngine } from './weather.service';
import { seedCtuCharges } from '../scripts/seed-ctu';
import { checkAndSendDailyChargeAlerts } from './email-alert.service';

import { ApiLogService } from '../modules/api-log/api-log.service';
import { NppAdjustmentService } from '../modules/dataset/npp-adjustment.service';

import config from '../config';

const prisma = new PrismaClient();

export class CronService {
  private static syncingMarkets = new Set<string>();

  /**
   * Execute up_market_sync.py for a specific market with overlap guard, timeout, and ApiLog tracking.
   */
  public static runUpMarketSync(market: 'DAM' | 'GDAM' | 'RTM'): Promise<void> {
    if (CronService.syncingMarkets.has(market)) {
      console.log(`[Cron] Skipping ${market} sync: previous run still in progress.`);
      return Promise.resolve();
    }

    CronService.syncingMarkets.add(market);
    const scriptPath = path.resolve(__dirname, '../../scripts/up_market_sync.py');
    const pythonBin = [
      path.resolve(__dirname, '../../../venv/bin/python3'),
      path.resolve(__dirname, '../../venv/bin/python3'),
    ].find(p => require('fs').existsSync(p)) || 'python3';

    const apiName = `IEX ${market} Sync`;
    const endpoint = 'https://www.iexindia.com/IEXPublish/AppServices.svc/IEXGetTradeData/';

    return new Promise((resolve) => {
      exec(
        `${pythonBin} ${scriptPath} --market ${market}`,
        { cwd: path.resolve(__dirname, '../..'), timeout: 5 * 60 * 1000, maxBuffer: 5 * 1024 * 1024 },
        async (error, stdout, stderr) => {
          CronService.syncingMarkets.delete(market);
          if (error) {
            const msg = error.message || String(error);
            console.error(`[Cron] UP Market Scraper ${market} Error: ${msg}`);
            if (stderr) console.error(`[Cron] UP Market Scraper ${market} Stderr: ${stderr}`);
            await ApiLogService.createLog(apiName, endpoint, 'ERROR', msg).catch(() => {});
            return resolve();
          }
          if (stderr) {
            console.log(`[Cron] UP Market Scraper ${market} Output:\n${stderr}`);
          }
          if (stdout) {
            console.log(`[Cron] UP Market Scraper ${market} Stdout:\n${stdout}`);
          }
          const summaryMatch = (stderr || stdout || '').match(/Total (?:DAM|GDAM|RTM) rows:\s*\d+/);
          const detailMsg = summaryMatch ? summaryMatch[0] : `Synced ${market} market data via IEX API`;
          await ApiLogService.createLog(apiName, endpoint, 'SUCCESS', detailMsg).catch(() => {});
          resolve();
        }
      );
    });
  }

  public static init() {
    if (!config.runScraper) {
      console.log('[CronService] RUN_SCRAPER is false. Skipping cron jobs initialization.');
      return;
    }
    console.log('[CronService] Initializing background cron jobs...');

    // Run every day at 10:00 AM for Resource Center Daily Charge Alerts (Asia/Kolkata)
    cron.schedule('0 10 * * *', async () => {
      if (config.env === 'development' || config.env === 'dev') {
        console.log('[Cron] Skipping daily Resource Center missing charges check in dev environment');
        return;
      }
      
      console.log('[Cron] Running daily Resource Center missing charges check');
      try {
        await checkAndSendDailyChargeAlerts();
      } catch (error) {
        console.error('[Cron] Error in daily Resource Center check:', error);
      }
    }, {
      timezone: "Asia/Kolkata"
    });
    
    // Run every 5 minutes
    cron.schedule('*/5 * * * *', async () => {
      console.log('[Cron] Running 5-minute scheduled tasks');
      try {

        await VidyutPravahScraper.scrapeStateDemand();
      } catch (error) {
        console.error('[Cron] Error in 5-minute schedule:', error);
      }
    });

    // Run every hour for Weather Forecast (Hourly)
    cron.schedule('0 * * * *', async () => {
      console.log('[Cron] Running hourly weather forecast tasks');
      try {
        await WeatherEngine.updateHourlyForecast();
      } catch (error) {
        console.error('[Cron] Error in hourly weather forecast schedule:', error);
      }
    });

    // Note: RTM All-India & UP Market data is synced via official IEX API (up_market_sync.py)
    // in the External Scripts section below to avoid heavy Chromium EAGAIN fork crashes.

    // Run every day at midnight for Weather Historical and Forecast Summaries
    cron.schedule('0 0 * * *', async () => {
      console.log('[Cron] Running daily midnight tasks');
      try {
        await WeatherEngine.updateDailyHistorical();
        await WeatherEngine.updateDailyForecastSummary();
      } catch (error) {
        console.error('[Cron] Error in daily schedule:', error);
      }
    }, {
      timezone: 'Asia/Kolkata'
    });
    

    // Run on the 1st of every month at 2:00 AM for CTU Charges
    cron.schedule('0 2 1 * *', async () => {
      console.log('[Cron] Running monthly CTU charges schedule');
      try {
        await seedCtuCharges();
      } catch (error) {
        console.error('[Cron] Error in monthly CTU schedule:', error);
      }
    }, {
      timezone: 'Asia/Kolkata'
    });

    // Run every day at 7:00 AM for Forecasting Sync (Demand and Generation)
    cron.schedule('0 7 * * *', async () => {
      console.log('[Cron] Running daily Forecasting (Demand & Generation) sync at 7 AM');
      try {
        const dateStr = new Date().toISOString().split('T')[0];
        // Ensure demand and generation data is up to date for the day
        await VidyutPravahScraper.getNppDemandData(dateStr);
        await VidyutPravahScraper.getNppGenerationData(dateStr);
        await NppAdjustmentService.updateAdjustedDemandForDate(dateStr);
        await NppAdjustmentService.updateAdjustedGenerationForDate(dateStr);
        
        // Also ensure hourly forecast is updated
        await WeatherEngine.updateHourlyForecast();
        console.log('[Cron] Forecasting sync completed successfully');
      } catch (error) {
        console.error('[Cron] Error in daily forecasting sync:', error);
      }
    }, {
      timezone: 'Asia/Kolkata'
    });

    // Note: DAM & GDAM All-India & UP Market data are synced via official IEX API (up_market_sync.py)
    // in the External Scripts section below with multi-window retries (no Chromium spawn overhead).

    // Run every 4 minutes for NPP Data (polls today & yesterday to ensure no missing slots)
    cron.schedule('*/4 * * * *', async () => {
      console.log('[Cron] Running 4-minute scheduled tasks');
      try {
        const today = new Date();
        const yesterday = new Date();
        yesterday.setDate(today.getDate() - 1);

        const targetDates = [
          today.toISOString().split('T')[0],
          yesterday.toISOString().split('T')[0]
        ];

        for (const dateStr of targetDates) {
          // Real time NPP demand
          const data = await VidyutPravahScraper.getNppDemandData(dateStr);
          if (data && data.length > 0) {
            await prisma.nppRawDemandData.createMany({
              data: data.map(d => ({
                date: d.date,
                timeStr: d.timeStr,
                demandMet: d.demandMet,
                dataUpdatedAt: d.dataUpdatedAt,
                fetchedAt: new Date(),
              })),
              skipDuplicates: true
            });
            console.log(`[CronService] Polled NPP Demand for ${dateStr} -> ${data.length} records`);
            await NppAdjustmentService.updateAdjustedDemandForDate(dateStr);
          }
          
          // Real time NPP generation
          const genData = await VidyutPravahScraper.getNppGenerationData(dateStr);
          if (genData && genData.length > 0) {
            await prisma.nppRawGenerationData.createMany({
              data: genData.map(g => ({
                date: g.date,
                timeStr: g.timeStr,
                thermal: g.thermal,
                gas: g.gas,
                nuclear: g.nuclear,
                hydro: g.hydro,
                wind: g.wind,
                solar: g.solar,
                dataUpdatedAt: g.dataUpdatedAt,
                fetchedAt: new Date(),
              })),
              skipDuplicates: true
            });
            console.log(`[CronService] Polled NPP Generation for ${dateStr} -> ${genData.length} records`);
            await NppAdjustmentService.updateAdjustedGenerationForDate(dateStr);
          }
        }
      } catch (error) {
        console.error('[Cron] Error in 4-minute schedule:', error);
      }
    });

    // Run every day at 12:05 AM for Market Selection Recommendation Forecast
    cron.schedule('5 0 * * *', async () => {
      console.log('[Cron] Running daily Market Selection Forecast at 12:05 AM');
      try {
        const { ForecastService } = await import('../modules/forecast/forecast.service');
        const today = new Date();
        
        const tomorrow = new Date(today);
        tomorrow.setDate(today.getDate() + 1);
        
        const endDate = new Date(today);
        endDate.setDate(today.getDate() + 7);
        
        const formatter = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Kolkata',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit'
        });
        
        const tomorrowStr = formatter.format(tomorrow);
        const endDateStr = formatter.format(endDate);
        
        console.log(`[Cron] Fetching market selection forecast from ${tomorrowStr} to ${endDateStr}`);
        await ForecastService.getMarketSelectionForecast(tomorrowStr, endDateStr);
        console.log('[Cron] Market selection forecast updated successfully');
      } catch (error) {
        console.error('[Cron] Error in daily market selection forecast update:', error);
      }
    }, {
      timezone: 'Asia/Kolkata'
    });

    // ----------------------------------------------------------------------
    // External Scripts Cron Jobs (Official IEX JSON API via up_market_sync.py)
    // ----------------------------------------------------------------------
    
    // 1. UP Market & All-India Sync (RTM) - Runs every 30 minutes
    cron.schedule('*/30 * * * *', () => {
      console.log('[Cron] Running half-hourly IEX API sync for RTM');
      CronService.runUpMarketSync('RTM');
    }, {
      timezone: 'Asia/Kolkata'
    });

    // 2. UP Market & All-India Sync (DAM) - Runs at 7 AM, 8 AM, 10 AM, 2 PM, 6 PM IST
    cron.schedule('0 7,8,10,14,18 * * *', () => {
      console.log('[Cron] Running scheduled IEX API sync for DAM');
      CronService.runUpMarketSync('DAM');
    }, {
      timezone: 'Asia/Kolkata'
    });

    // 2b. UP Market & All-India Sync (GDAM) - Runs at 7:15 AM, 8:15 AM, 10:15 AM, 2:15 PM, 6:15 PM IST
    cron.schedule('15 7,8,10,14,18 * * *', () => {
      console.log('[Cron] Running scheduled IEX API sync for GDAM');
      CronService.runUpMarketSync('GDAM');
    }, {
      timezone: 'Asia/Kolkata'
    });

    // 3. Database Backup - Runs daily at 2:00 AM
    cron.schedule('0 2 * * *', () => {
      console.log('[Cron] Running daily database backup script');
      const scriptPath = path.resolve(__dirname, '../../scripts/db_backup.sh');
      
      exec(`bash ${scriptPath}`, { cwd: path.resolve(__dirname, '../..') }, (error, stdout, stderr) => {
        if (error) {
          console.error(`[Cron] DB Backup Error: ${error.message}`);
          return;
        }
        if (stderr) {
          console.error(`[Cron] DB Backup Stderr: ${stderr}`);
        }
        console.log(`[Cron] DB Backup Output:\n${stdout}`);
      });
    }, {
      timezone: 'Asia/Kolkata'
    });

    // Note: Consumer Demand Forecasting & Actuals have no synthetic auto-fill fallback.
    // Forecasts are read strictly from forecasting.consumer_demand_forecasting DB table,
    // and actuals are queried directly from StarrocksService at read time.

    // Run initial catch-up syncs on startup asynchronously
    setTimeout(() => {
      CronService.runUpMarketSync('GDAM')
        .then(() => CronService.runUpMarketSync('DAM'))
        .then(() => CronService.runUpMarketSync('RTM'))
        .catch(err => {
          console.error('[CronService] Initial market sync error:', err?.message || err);
        });
    }, 5000);

    console.log('[CronService] Cron jobs initialized successfully.');
  }
}
