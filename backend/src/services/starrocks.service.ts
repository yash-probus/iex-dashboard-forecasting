import mysql from 'mysql2/promise';

export class StarrocksService {
  private static pool: mysql.Pool | null = null;
  private static isAvailable: boolean = true;
  private static lastCheckTime: number = 0;
  private static readonly CIRCUIT_BREAKER_INTERVAL_MS = 60 * 1000; // retry every 60s

  private static getPool(): mysql.Pool {
    if (!this.pool) {
      this.pool = mysql.createPool({
        host: process.env.HES_DB_HOST || process.env.STARROCKS_HOST || 'prolt-prod-starrocks.prolt.energy',
        port: Number(process.env.HES_DB_PORT || process.env.STARROCKS_PORT) || 9030,
        user: process.env.HES_DB_USER || process.env.STARROCKS_USER || 'ro_analyst',
        password: process.env.HES_DB_PASSWORD || process.env.STARROCKS_PASSWORD || 'StrongPassword#2026',
        database: process.env.HES_DB_NAME || process.env.STARROCKS_DATABASE || 'prolt_hes_db',
        waitForConnections: true,
        connectionLimit: 10,
        queueLimit: 0,
        connectTimeout: 2000
      });
    }
    return this.pool;
  }

  public static async getAvailableMeters(): Promise<string[]> {
    if (!this.isAvailable && Date.now() - this.lastCheckTime < this.CIRCUIT_BREAKER_INTERVAL_MS) {
      return [];
    }

    try {
      const pool = this.getPool();
      const [rows]: any = await pool.query(`
        SELECT DISTINCT meter_number 
        FROM prolt_load_data 
        WHERE meter_number IS NOT NULL AND meter_number != ''
      `);
      this.isAvailable = true;
      this.lastCheckTime = Date.now();
      if (Array.isArray(rows)) {
        return rows.map((r: any) => r.meter_number);
      }
      return [];
    } catch (err: any) {
      this.isAvailable = false;
      this.lastCheckTime = Date.now();
      console.error('StarRocks getAvailableMeters error (temporarily disabled for 60s):', err.message);
      return [];
    }
  }

  /**
   * Fetch 15-minute aggregated consumer actual load data from StarRocks (prolt_load_data)
   */
  public static async getConsumerActualDemandMap(dates: string[], meterNo?: string): Promise<Map<string, number>> {
    const actualMap = new Map<string, number>();
    if (!dates || dates.length === 0) return actualMap;

    if (!this.isAvailable && Date.now() - this.lastCheckTime < this.CIRCUIT_BREAKER_INTERVAL_MS) {
      return actualMap;
    }

    try {
      const pool = this.getPool();
      const targetMeter = meterNo || 'X2521837'; // Default to X2521837 if no meter provided

      let [rows]: any = await pool.query(`
        SELECT 
          DATE_FORMAT(datetime_slot, '%Y-%m-%d') as date_str,
          DATE_FORMAT(datetime_slot, '%H:%i') as time_str,
          ROUND(MAX(block_apparent_energy * 0.4), 2) as total_apparent_kvah,
          ROUND(MAX(block_active_energy * 0.4), 2) as total_active_kwh
        FROM prolt_load_data 
        WHERE DATE_FORMAT(datetime_slot, '%Y-%m-%d') IN (?)
          AND meter_number = ?
        GROUP BY datetime_slot, date_str, time_str
        ORDER BY datetime_slot ASC
      `, [dates, targetMeter]);

      // Fallback query if specific meter query has no rows for date and no specific meter was asked
      if ((!Array.isArray(rows) || rows.length === 0) && !meterNo) {
        [rows] = await pool.query(`
          SELECT 
            DATE_FORMAT(datetime_slot, '%Y-%m-%d') as date_str,
            DATE_FORMAT(datetime_slot, '%H:%i') as time_str,
            ROUND(MAX(block_apparent_energy * 0.4), 2) as total_apparent_kvah,
            ROUND(MAX(block_active_energy * 0.4), 2) as total_active_kwh
          FROM prolt_load_data 
          WHERE DATE_FORMAT(datetime_slot, '%Y-%m-%d') IN (?)
          GROUP BY datetime_slot, date_str, time_str
          ORDER BY datetime_slot ASC
        `, [dates]);
      }

      if (Array.isArray(rows)) {
        this.isAvailable = true;
        this.lastCheckTime = Date.now();
        rows.forEach((r: any) => {
          const dateStr = r.date_str;
          const timeStr = r.time_str;
          const val = Number(r.total_apparent_kvah || r.total_active_kwh || 0);
          
          actualMap.set(`${dateStr}_${timeStr}`, val);

          const parts = timeStr.split(':').map(Number);
          if (parts.length >= 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
            const intervalNum = Math.floor((parts[0] * 60 + parts[1]) / 15) + 1;
            actualMap.set(`${dateStr}_${intervalNum}`, val);
          }
        });
      }
    } catch (err: any) {
      this.isAvailable = false;
      this.lastCheckTime = Date.now();
      console.warn('[StarrocksService] StarRocks unreachable (temporarily cooling down for 60s):', err.message);
    }

    return actualMap;
  }

  /**
   * Fetch all distinct dates (YYYY-MM-DD) that have non-null block_apparent_energy in StarRocks.
   */
  public static async getConsumerAvailableDates(): Promise<string[]> {
    if (!this.isAvailable && Date.now() - this.lastCheckTime < this.CIRCUIT_BREAKER_INTERVAL_MS) {
      return [];
    }

    try {
      const pool = this.getPool();
      const [rows]: any = await pool.query(`
        SELECT DISTINCT DATE_FORMAT(datetime_slot, '%Y-%m-%d') as date_str
        FROM prolt_load_data
        WHERE block_apparent_energy IS NOT NULL
        ORDER BY date_str DESC
      `);
      this.isAvailable = true;
      this.lastCheckTime = Date.now();
      if (Array.isArray(rows)) {
        return rows.map((r: any) => String(r.date_str)).filter(Boolean);
      }
      return [];
    } catch (err: any) {
      this.isAvailable = false;
      this.lastCheckTime = Date.now();
      console.warn('[StarrocksService] StarRocks getConsumerAvailableDates failed:', err.message);
      return [];
    }
  }

  /**
   * Fetch 15-minute consumer actual apparent load data from StarRocks (prolt_load_data).
   * Returns both the keyed map (`${meter}_${date}_${HH:mm}` / `${meter}_${date}_${slot}`) and structured rows
   * so dates/meters present in StarRocks without PostgreSQL forecasts can still render actuals.
   * Uses raw block_apparent_energy (no * 0.4 multiplier, no active_energy fallback).
   */
  public static async getConsumerActualDemandData(
    dates: string[],
    meterNo?: string
  ): Promise<{
    map: Map<string, number>;
    rows: Array<{ meterNo: string; dateStr: string; timeStr: string; slotNum: number; value: number }>;
  }> {
    const actualMap = new Map<string, number>();
    const structuredRows: Array<{ meterNo: string; dateStr: string; timeStr: string; slotNum: number; value: number }> = [];
    if (!dates || dates.length === 0) return { map: actualMap, rows: structuredRows };

    if (!this.isAvailable && Date.now() - this.lastCheckTime < this.CIRCUIT_BREAKER_INTERVAL_MS) {
      return { map: actualMap, rows: structuredRows };
    }

    try {
      const pool = this.getPool();
      const params: any[] = [dates];
      let meterCondition = '';
      if (meterNo) {
        meterCondition = 'AND meter_number = ?';
        params.push(meterNo);
      }

      const [rows]: any = await pool.query(`
        SELECT 
          meter_number,
          DATE_FORMAT(datetime_slot, '%Y-%m-%d') as date_str,
          DATE_FORMAT(datetime_slot, '%H:%i') as time_str,
          ROUND(MAX(block_apparent_energy), 2) as total_apparent_energy
        FROM prolt_load_data 
        WHERE DATE_FORMAT(datetime_slot, '%Y-%m-%d') IN (?)
          AND meter_number IS NOT NULL AND meter_number != ''
          AND block_apparent_energy IS NOT NULL
          ${meterCondition}
        GROUP BY meter_number, datetime_slot, date_str, time_str
        ORDER BY datetime_slot ASC
      `, params);

      if (Array.isArray(rows)) {
        this.isAvailable = true;
        this.lastCheckTime = Date.now();
        rows.forEach((r: any) => {
          const meter = String(r.meter_number).trim();
          const dateStr = String(r.date_str);
          const timeStr = String(r.time_str);
          const rawVal = r.total_apparent_energy;
          if (rawVal === null || rawVal === undefined) return;
          const val = Number(rawVal);
          if (isNaN(val)) return;

          actualMap.set(`${meter}_${dateStr}_${timeStr}`, val);

          const parts = timeStr.split(':').map(Number);
          if (parts.length >= 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
            const slotNum = Math.floor((parts[0] * 60 + parts[1]) / 15) + 1;
            actualMap.set(`${meter}_${dateStr}_${slotNum}`, val);
            structuredRows.push({ meterNo: meter, dateStr, timeStr, slotNum, value: val });
          }
        });
      }
    } catch (err: any) {
      this.isAvailable = false;
      this.lastCheckTime = Date.now();
      console.warn('[StarrocksService] StarRocks unreachable (temporarily cooling down for 60s):', err.message);
    }

    return { map: actualMap, rows: structuredRows };
  }

  public static async getConsumerActualDemandByMeterMap(dates: string[], meterNo?: string): Promise<Map<string, number>> {
    const { map } = await this.getConsumerActualDemandData(dates, meterNo);
    return map;
  }
}
