import pg from 'pg';
import type sqlTypes from 'mssql';
import { EventEmitter } from 'events';

type SqlModule = typeof import('mssql');
let cachedSqlDriver: SqlModule | null = null;
async function getSqlDriver(): Promise<SqlModule> {
  if (!cachedSqlDriver) {
    const mod = await import('mssql');
    cachedSqlDriver = (mod as any).default || mod;
  }
  return cachedSqlDriver!;
}

const syncEventBus = new EventEmitter();
syncEventBus.setMaxListeners(500);

export function publishSyncEvents(versions?: Record<string, number> | null) {
  if (!versions || typeof versions !== 'object') return;
  const clean: Record<string, number> = {};
  for (const [col, ver] of Object.entries(versions)) {
    const n = Number(ver);
    if (col && isFinite(n) && n > 0) {
      clean[col] = n;
    }
  }
  if (Object.keys(clean).length > 0) {
    syncEventBus.emit('sync', clean);
  }
}

export function subscribeToSyncEvents(listener: (versions: Record<string, number>) => void): () => void {
  syncEventBus.on('sync', listener);
  return () => {
    syncEventBus.off('sync', listener);
  };
}

let pgNotifyListenerStarted = false;
let pgNotifyListenerDisabled = false;

export async function ensureRealtimeEventBridge(): Promise<void> {
  if (pgNotifyListenerStarted || pgNotifyListenerDisabled) return;
  const isServerless = Boolean(
    process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NETLIFY
  );
  if (isServerless || getActiveDbDialect() !== 'postgres') {
    pgNotifyListenerDisabled = true;
    return;
  }

  const rawUrl =
    process.env.DATABASE_URL_UNPOOLED ||
    process.env.POSTGRES_URL_NON_POOLING ||
    process.env.DATABASE_URL ||
    process.env.NEON_DATABASE_URL ||
    process.env.POSTGRES_URL;

  if (!rawUrl) return;
  const connectionString = rawUrl.trim().replace(/^['"]|['"]$/g, '');
  const disableSsl = process.env.PG_SSL === 'false' || connectionString.includes('sslmode=disable');

  pgNotifyListenerStarted = true;
  try {
    const listenClient = new pg.Client({
      connectionString,
      ...(disableSsl ? {} : { ssl: { rejectUnauthorized: false } }),
      connectionTimeoutMillis: 10000,
    });
    listenClient.on('error', () => {
      pgNotifyListenerStarted = false;
      listenClient.end().catch(() => {});
    });
    listenClient.on('end', () => {
      pgNotifyListenerStarted = false;
    });
    listenClient.on('notification', (msg) => {
      if (msg.channel !== '_mc_sync_events' || !msg.payload) return;
      try {
        const parsed = JSON.parse(msg.payload);
        publishSyncEvents(parsed);
      } catch {
        // Ignore malformed payloads
      }
    });
    await listenClient.connect();
    await listenClient.query('LISTEN _mc_sync_events');
  } catch {
    // Pooler or read-only mode without LISTEN support: fall back cleanly to in-process bus + 2.5s sync check
    pgNotifyListenerStarted = false;
    pgNotifyListenerDisabled = true;
  }
}

export const ALLOWED_COLLECTIONS = [
  'branches', 'inventory', 'sales', 'customers', 'vendors',
  'purchases', 'expenses', 'payroll', 'employees', 'ledger',
  'users', 'settings', 'chart_of_accounts', 'stock_transfers', 'onlineSalesEmployees',
  'counters', 'activity_logs', 'salesmen', 'employeePurchases', 'employeeReturns',
  'ownerTransactions', 'expenseAccountHeads', 'attendance', 'dailyOpeningCash'
] as const;

export type AllowedCollection = typeof ALLOWED_COLLECTIONS[number];
export type DbDialect = 'mssql' | 'postgres';

export interface QueryFilter {
  field: string;
  op: string;
  val: any;
}

export interface TransactionWriteOp {
  type: 'set' | 'update' | 'delete';
  collection: string;
  id: string;
  data?: any;
  merge?: boolean;
}

export interface BatchRecordOp {
  collection: string;
  id: string;
  data: any;
}

export function isAllowedCollection(colName: string): boolean {
  return (ALLOWED_COLLECTIONS as readonly string[]).includes(colName);
}

export function getActiveDbDialect(): DbDialect {
  const clientEnv = process.env.DB_CLIENT?.trim().toLowerCase();
  if (clientEnv === 'postgres' || clientEnv === 'postgresql' || clientEnv === 'pg') {
    return 'postgres';
  }
  if (
    clientEnv === 'mssql' ||
    clientEnv === 'sqlserver' ||
    Boolean(process.env.MSSQL_CONNECTION_STRING?.trim()) ||
    Boolean(process.env.MSSQL_SERVER?.trim()) ||
    Boolean(process.env.MSSQL_HOST?.trim())
  ) {
    return 'mssql';
  }
  return 'postgres';
}

export function generateFirestoreId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < 20; i++) {
    id += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return id;
}

function assertValidField(field: string) {
  if (typeof field !== 'string' || !/^[a-zA-Z0-9_]+$/.test(field)) {
    throw new Error(`Invalid query field: ${field}`);
  }
}

function safeParseJson(raw: any): any {
  if (raw == null) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
}

// ============================================================================
// POSTGRESQL ENGINE (Cloud / Neon / Supabase)
// ============================================================================
let pgPool: pg.Pool | null = null;
const verifiedPgTables = new Set<string>();
const inFlightPgTables = new Map<string, Promise<void>>();

function getPgPool(): pg.Pool {
  if (!pgPool) {
    const rawUrl =
      process.env.DATABASE_URL ||
      process.env.NEON_DATABASE_URL ||
      process.env.POSTGRES_URL ||
      process.env.DATABASE_URL_UNPOOLED;

    if (!rawUrl || !rawUrl.trim()) {
      throw new Error(
        'Database connection string is missing! Set DATABASE_URL for PostgreSQL (or MSSQL_SERVER / MSSQL_DATABASE for offline MSSQL).'
      );
    }

    const connectionString = rawUrl.trim().replace(/^['"]|['"]$/g, '');
    const disableSsl = process.env.PG_SSL === 'false' || connectionString.includes('sslmode=disable');
    const isServerless = Boolean(
      process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NETLIFY
    );

    pgPool = new pg.Pool({
      connectionString,
      ...(disableSsl ? {} : { ssl: { rejectUnauthorized: false } }),
      max: isServerless ? 5 : 10,
      idleTimeoutMillis: isServerless ? 10000 : 30000,
      connectionTimeoutMillis: 8000,
    });

    pgPool.on('error', (err) => {
      console.error('Unexpected PostgreSQL client error in connection pool:', err);
      pgPool = null;
    });
  }
  return pgPool;
}

async function ensurePgTable(pool: pg.Pool, colName: string) {
  if (verifiedPgTables.has(colName)) return;
  await ensurePgSyncTables(pool);
  if (verifiedPgTables.has(colName)) return;

  const existing = inFlightPgTables.get(colName);
  if (existing) return existing;

  const p = (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS "${colName}" (
        id TEXT PRIMARY KEY,
        data JSONB NOT NULL
      );
    `);
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = '${colName}' AND t.tgname = 'trg_mc_sync'
        ) THEN
          EXECUTE 'CREATE TRIGGER trg_mc_sync AFTER INSERT OR UPDATE OR DELETE ON "${colName}" FOR EACH ROW EXECUTE FUNCTION _mc_sync_trigger()';
        END IF;
      END $$;
    `);
    await pool.query(
      `INSERT INTO "_sync_meta" (collection_name, version, updated_at)
       VALUES ($1, 1, $2)
       ON CONFLICT (collection_name) DO NOTHING;`,
      [colName, Date.now()]
    );
    verifiedPgTables.add(colName);
  })().finally(() => {
    inFlightPgTables.delete(colName);
  });

  inFlightPgTables.set(colName, p);
  return p;
}

let pgSyncTablesVerified = false;
let pgSyncInitPromise: Promise<void> | null = null;
async function ensurePgSyncTables(pool: pg.Pool) {
  if (pgSyncTablesVerified) return;
  if (pgSyncInitPromise) {
    return pgSyncInitPromise;
  }

  pgSyncInitPromise = (async () => {
    try {
      // Fast 1-query check for already-initialized databases (eliminates 48+ round-trips on serverless cold starts)
      const fastCheck = await pool.query(
        `SELECT
           to_regclass('public."_sync_meta"') IS NOT NULL AS has_meta,
           to_regclass('public."_sync_deltas"') IS NOT NULL AS has_deltas,
           ARRAY(
             SELECT tablename FROM pg_tables
             WHERE schemaname = 'public' AND tablename = ANY($1)
           ) AS existing_tables;`,
        [[...ALLOWED_COLLECTIONS]]
      );
      const checkRow = fastCheck.rows[0];
      if (checkRow?.has_meta && checkRow?.has_deltas) {
        for (const tbl of checkRow.existing_tables || []) {
          const tblName = String(tbl);
          if (isAllowedCollection(tblName)) {
            verifiedPgTables.add(tblName);
          }
        }
        pgSyncTablesVerified = true;
        return;
      }

      await pool.query(`
        CREATE TABLE IF NOT EXISTS "_sync_meta" (
          collection_name TEXT PRIMARY KEY,
          version BIGINT NOT NULL DEFAULT 0,
          updated_at BIGINT NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS "_sync_deltas" (
          seq BIGSERIAL PRIMARY KEY,
          collection_name TEXT NOT NULL,
          doc_id TEXT NOT NULL,
          op TEXT NOT NULL,
          data JSONB,
          changed_at BIGINT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS "idx_sync_deltas_col_seq" ON "_sync_deltas" (collection_name, seq);

        CREATE OR REPLACE FUNCTION _mc_sync_trigger() RETURNS TRIGGER AS $$
        DECLARE
          v_doc_id TEXT;
          v_op TEXT;
          v_data JSONB;
          v_seq BIGINT;
          v_now BIGINT;
        BEGIN
          IF current_setting('app.skip_sync_trigger', true) = '1' THEN
            RETURN NULL;
          END IF;

          IF (TG_OP = 'DELETE') THEN
            v_doc_id := OLD.id;
            v_op := 'delete';
            v_data := NULL;
          ELSE
            v_doc_id := NEW.id;
            v_op := 'upsert';
            v_data := NEW.data;
          END IF;

          v_now := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;

          PERFORM pg_advisory_xact_lock(8472910);

          INSERT INTO "_sync_deltas" (collection_name, doc_id, op, data, changed_at)
          VALUES (TG_TABLE_NAME, v_doc_id, v_op, v_data, v_now)
          RETURNING seq INTO v_seq;

          INSERT INTO "_sync_meta" (collection_name, version, updated_at)
          VALUES (TG_TABLE_NAME, v_seq, v_now)
          ON CONFLICT (collection_name)
          DO UPDATE SET
            version = GREATEST("_sync_meta".version, EXCLUDED.version),
            updated_at = EXCLUDED.updated_at;

          PERFORM pg_notify('_mc_sync_events', json_build_object(TG_TABLE_NAME, v_seq)::text);

          RETURN NULL;
        END;
        $$ LANGUAGE plpgsql;
      `);

      // Ensure _sync_deltas sequence is at least 1 (is_called = true) so real deltas get seq >= 2
      await pool.query(`
        SELECT setval(
          pg_get_serial_sequence('"_sync_deltas"', 'seq'),
          GREATEST((SELECT COALESCE(MAX(seq), 0) FROM "_sync_deltas"), 1),
          true
        );
      `);

      const now = Date.now();
      await pool.query(
        `INSERT INTO "_sync_meta" (collection_name, version, updated_at)
         VALUES ('__pruned_before__', 1, $1)
         ON CONFLICT (collection_name) DO NOTHING;`,
        [now]
      );

      // Attach triggers and baseline version >= 1 to all existing allowed collection tables
      const existingTbls = await pool.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1);`,
        [[...ALLOWED_COLLECTIONS]]
      );

      for (const row of existingTbls.rows) {
        const tbl = String(row.tablename);
        if (!isAllowedCollection(tbl)) continue;
        await pool.query(
          `INSERT INTO "_sync_meta" (collection_name, version, updated_at)
           VALUES ($1, 1, $2)
           ON CONFLICT (collection_name)
           DO UPDATE SET version = GREATEST("_sync_meta".version, 1);`,
          [tbl, now]
        );
        await pool.query(`
          DO $$
          BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_trigger t
              JOIN pg_class c ON c.oid = t.tgrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relname = '${tbl}' AND t.tgname = 'trg_mc_sync'
            ) THEN
              EXECUTE 'CREATE TRIGGER trg_mc_sync AFTER INSERT OR UPDATE OR DELETE ON "${tbl}" FOR EACH ROW EXECUTE FUNCTION _mc_sync_trigger()';
            END IF;
          END $$;
        `);
        verifiedPgTables.add(tbl);
      }

      pgSyncTablesVerified = true;
    } finally {
      pgSyncInitPromise = null;
    }
  })();

  return pgSyncInitPromise;
}

async function recordPgSyncDeltas(
  runner: pg.Pool | pg.PoolClient,
  ops: Array<{ collection: string; docId: string; op: 'upsert' | 'delete'; data?: any }>
): Promise<{ versions: Record<string, number>; prevVersions: Record<string, number> }> {
  const versions: Record<string, number> = {};
  const prevVersions: Record<string, number> = {};
  if (!ops || ops.length === 0) return { versions, prevVersions };
  // Serialize final delta sequence assignment to commit order so concurrent transactions never hide lower seqs behind higher committed versions
  await runner.query(`SELECT pg_advisory_xact_lock(8472910);`);
  const uniqueCols = Array.from(new Set(ops.map((o) => o.collection)));
  const prevRes = await runner.query(
    `SELECT collection_name, version FROM "_sync_meta" WHERE collection_name = ANY($1);`,
    [uniqueCols]
  );
  for (const r of prevRes.rows) {
    prevVersions[r.collection_name] = Number(r.version) || 0;
  }

  const now = Date.now();
  const latestPerCol = new Map<string, number>();

  for (const item of ops) {
    const res = await runner.query(
      `INSERT INTO "_sync_deltas" (collection_name, doc_id, op, data, changed_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       RETURNING seq;`,
      [item.collection, String(item.docId), item.op, item.op === 'upsert' ? JSON.stringify(item.data ?? {}) : null, now]
    );
    const seq = Number(res.rows[0]?.seq || 0);
    if (seq > (latestPerCol.get(item.collection) || 0)) {
      latestPerCol.set(item.collection, seq);
    }
  }

  for (const [col, seq] of latestPerCol.entries()) {
    await runner.query(
      `INSERT INTO "_sync_meta" (collection_name, version, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (collection_name)
       DO UPDATE SET version = GREATEST("_sync_meta".version, EXCLUDED.version), updated_at = EXCLUDED.updated_at;`,
      [col, seq, now]
    );
    versions[col] = seq;
  }

  if (Object.keys(versions).length > 0) {
    await runner.query(`SELECT pg_notify('_mc_sync_events', $1);`, [JSON.stringify(versions)]).catch(() => {});
  }

  // Probabilistic lightweight pruning (~1% of writes) keeping newest 5,000 delta entries
  if (Math.random() < 0.01) {
    runner
      .query(`
        WITH cutoff_calc AS (
          SELECT GREATEST(COALESCE(MAX(seq), 0) - 5000, 1) AS cutoff FROM "_sync_deltas"
        ),
        pruned AS (
          DELETE FROM "_sync_deltas" WHERE seq < (SELECT cutoff FROM cutoff_calc)
        )
        INSERT INTO "_sync_meta" (collection_name, version, updated_at)
        SELECT '__pruned_before__', cutoff, $1 FROM cutoff_calc
        ON CONFLICT (collection_name)
        DO UPDATE SET version = GREATEST("_sync_meta".version, EXCLUDED.version), updated_at = EXCLUDED.updated_at;
      `, [now])
      .catch(() => {});
  }

  return { versions, prevVersions };
}

// ============================================================================
// MICROSOFT SQL SERVER ENGINE (Offline Windows / LAN / SQLEXPRESS)
// ============================================================================
let mssqlPoolPromise: Promise<sqlTypes.ConnectionPool> | null = null;
const verifiedMssqlTables = new Set<string>();

function buildMssqlConfig(databaseOverride?: string): sqlTypes.config | string {
  const connStr = process.env.MSSQL_CONNECTION_STRING?.trim();
  if (connStr && !databaseOverride) {
    return connStr;
  }

  const server = (process.env.MSSQL_SERVER || process.env.MSSQL_HOST || 'localhost').trim();
  const instanceName = process.env.MSSQL_INSTANCE?.trim();
  const database = (databaseOverride || process.env.MSSQL_DATABASE || 'ManzoorCollectionPOS').trim();
  const user = (process.env.MSSQL_USER || 'sa').trim();
  const password = process.env.MSSQL_PASSWORD ?? '';
  const portRaw = process.env.MSSQL_PORT?.trim();
  const encrypt = process.env.MSSQL_ENCRYPT === 'true';
  const trustServerCertificate = process.env.MSSQL_TRUST_CERT !== 'false';

  const cfg: sqlTypes.config = {
    server,
    database,
    user,
    password,
    pool: {
      max: 10,
      min: 0,
      idleTimeoutMillis: 30000,
    },
    options: {
      encrypt,
      trustServerCertificate,
      enableArithAbort: true,
      ...(instanceName ? { instanceName } : {}),
    },
  };

  if (portRaw && !isNaN(Number(portRaw))) {
    cfg.port = Number(portRaw);
  } else if (!instanceName) {
    cfg.port = 1433;
  }

  return cfg;
}

async function getMssqlPool(): Promise<sqlTypes.ConnectionPool> {
  const sql = await getSqlDriver();
  if (!mssqlPoolPromise) {
    mssqlPoolPromise = (async () => {
      const targetDb = (process.env.MSSQL_DATABASE || 'ManzoorCollectionPOS').trim();
      const autoCreate = process.env.MSSQL_AUTO_CREATE_DB !== 'false';
      const hasRawConnStr = Boolean(process.env.MSSQL_CONNECTION_STRING?.trim());

      if (autoCreate && !hasRawConnStr && targetDb) {
        let masterPool: sqlTypes.ConnectionPool | null = null;
        try {
          const masterCfg = buildMssqlConfig('master');
          masterPool = await new sql.ConnectionPool(masterCfg as sqlTypes.config).connect();
          const safeDbName = targetDb.replace(/[^a-zA-Z0-9_-]/g, '');
          if (safeDbName) {
            const req = masterPool.request();
            req.input('dbName', sql.NVarChar(128), safeDbName);
            await req.query(`
              IF DB_ID(@dbName) IS NULL
              BEGIN
                EXEC('CREATE DATABASE [' + @dbName + ']');
              END
            `);
          }
        } catch (err: any) {
          console.warn('MSSQL auto-create database check skipped:', err?.message || err);
        } finally {
          if (masterPool) {
            await masterPool.close().catch(() => {});
          }
        }
      }

      const cfg = buildMssqlConfig();
      const pool = typeof cfg === 'string'
        ? await new sql.ConnectionPool(cfg).connect()
        : await new sql.ConnectionPool(cfg).connect();

      pool.on('error', (err) => {
        console.error('Unexpected MSSQL connection pool error:', err);
        mssqlPoolPromise = null;
      });

      return pool;
    })().catch((err) => {
      mssqlPoolPromise = null;
      throw err;
    });
  }

  return mssqlPoolPromise;
}

async function ensureMssqlTable(pool: sqlTypes.ConnectionPool, colName: string) {
  if (verifiedMssqlTables.has(colName)) return;
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.[${colName}]', N'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[${colName}] (
        [id] NVARCHAR(255) NOT NULL PRIMARY KEY,
        [data] NVARCHAR(MAX) NOT NULL,
        [created_at] DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
      );
    END
  `);
  verifiedMssqlTables.add(colName);
}

let mssqlSyncTablesVerified = false;
async function ensureMssqlSyncTables(pool: sqlTypes.ConnectionPool) {
  if (mssqlSyncTablesVerified) return;
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.[_sync_meta]', N'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[_sync_meta] (
        [collection_name] NVARCHAR(128) NOT NULL PRIMARY KEY,
        [version] BIGINT NOT NULL DEFAULT 0,
        [updated_at] BIGINT NOT NULL DEFAULT 0
      );
    END;
    IF OBJECT_ID(N'dbo.[_sync_deltas]', N'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[_sync_deltas] (
        [seq] BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        [collection_name] NVARCHAR(128) NOT NULL,
        [doc_id] NVARCHAR(255) NOT NULL,
        [op] NVARCHAR(16) NOT NULL,
        [data] NVARCHAR(MAX) NULL,
        [changed_at] BIGINT NOT NULL
      );
      CREATE INDEX [idx_sync_deltas_col_seq] ON [dbo].[_sync_deltas] ([collection_name], [seq]);
    END;
  `);
  mssqlSyncTablesVerified = true;
}

async function recordMssqlSyncDeltas(
  poolOrTx: sqlTypes.ConnectionPool | sqlTypes.Transaction,
  ops: Array<{ collection: string; docId: string; op: 'upsert' | 'delete'; data?: any }>
): Promise<{ versions: Record<string, number>; prevVersions: Record<string, number> }> {
  const sql = await getSqlDriver();
  const versions: Record<string, number> = {};
  const prevVersions: Record<string, number> = {};
  if (!ops || ops.length === 0) return { versions, prevVersions };

  const uniqueCols = Array.from(new Set(ops.map((o) => o.collection)));
  const prevReq = new sql.Request(poolOrTx as any);
  const prevPlaceholders: string[] = [];
  uniqueCols.forEach((c, idx) => {
    prevReq.input(`pc${idx}`, sql.NVarChar(128), c);
    prevPlaceholders.push(`@pc${idx}`);
  });
  const prevRes = await prevReq.query(`
    SELECT [collection_name], [version]
    FROM [dbo].[_sync_meta]
    WHERE [collection_name] IN (${prevPlaceholders.join(', ')});
  `);
  for (const r of prevRes.recordset || []) {
    prevVersions[r.collection_name] = Number(r.version) || 0;
  }

  const now = Date.now();
  const latestPerCol = new Map<string, number>();

  for (const item of ops) {
    const req = new sql.Request(poolOrTx as any);
    req.input('col', sql.NVarChar(128), item.collection);
    req.input('docId', sql.NVarChar(255), String(item.docId));
    req.input('op', sql.NVarChar(16), item.op);
    req.input('data', sql.NVarChar(sql.MAX), item.op === 'upsert' ? JSON.stringify(item.data ?? {}) : null);
    req.input('ts', sql.BigInt, now);
    const res = await req.query(`
      INSERT INTO [dbo].[_sync_deltas] ([collection_name], [doc_id], [op], [data], [changed_at])
      OUTPUT INSERTED.[seq]
      VALUES (@col, @docId, @op, @data, @ts);
    `);
    const seq = Number(res.recordset?.[0]?.seq || 0);
    if (seq > (latestPerCol.get(item.collection) || 0)) {
      latestPerCol.set(item.collection, seq);
    }
  }

  for (const [col, seq] of latestPerCol.entries()) {
    const mReq = new sql.Request(poolOrTx as any);
    mReq.input('col', sql.NVarChar(128), col);
    mReq.input('ver', sql.BigInt, seq);
    mReq.input('ts', sql.BigInt, now);
    await mReq.query(`
      MERGE [dbo].[_sync_meta] AS target
      USING (SELECT @col AS [collection_name]) AS src
      ON (target.[collection_name] = src.[collection_name])
      WHEN MATCHED THEN
        UPDATE SET [version] = CASE WHEN target.[version] > @ver THEN target.[version] ELSE @ver END, [updated_at] = @ts
      WHEN NOT MATCHED THEN
        INSERT ([collection_name], [version], [updated_at]) VALUES (@col, @ver, @ts);
    `);
    versions[col] = seq;
  }

  if (Math.random() < 0.01) {
    new sql.Request(poolOrTx as any)
      .query(`DELETE FROM [dbo].[_sync_deltas] WHERE [seq] < (SELECT COALESCE(MAX([seq]), 0) - 5000 FROM [dbo].[_sync_deltas]);`)
      .catch(() => {});
  }

  return { versions, prevVersions };
}

// ============================================================================
// UNIFIED DATA ADAPTER OPERATIONS
// ============================================================================

export async function dbGetDoc(colName: string, id: string): Promise<{ id: string; data: any } | null> {
  const dialect = getActiveDbDialect();

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlTable(pool, colName);
    const req = pool.request();
    req.input('id', sql.NVarChar(255), String(id));
    const result = await req.query(`
      SELECT TOP (1) [id], [data]
      FROM [dbo].[${colName}]
      WHERE [id] = @id OR JSON_VALUE([data], '$.id') = @id;
    `);
    if (!result.recordset || result.recordset.length === 0) return null;
    const row = result.recordset[0];
    const parsed = safeParseJson(row.data);
    return { id: row.id, data: { ...parsed, id: row.id } };
  }

  const pool = getPgPool();
  await ensurePgTable(pool, colName);
  const result = await pool.query(
    `SELECT id, data FROM "${colName}" WHERE id = $1 OR data->>'id' = $1 LIMIT 1;`,
    [String(id)]
  );
  if (result.rows.length === 0) return null;
  return {
    id: result.rows[0].id,
    data: { ...(result.rows[0].data || {}), id: result.rows[0].id },
  };
}

export async function dbQueryDocs(
  colName: string,
  filters?: QueryFilter[],
  orderByField?: string,
  orderByDirection?: string,
  limitVal?: number
): Promise<{ id: string; data: any }[]> {
  const dialect = getActiveDbDialect();

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlTable(pool, colName);

    const req = pool.request();
    const whereClauses: string[] = [];
    let paramIndex = 0;

    if (Array.isArray(filters) && filters.length > 0) {
      for (const filter of filters) {
        const { field, op, val } = filter;
        assertValidField(field);
        const jsonPath = `$.${field}`;

        if (op === '==' || op === '===') {
          if (val === null) {
            whereClauses.push(`(JSON_VALUE([data], '${jsonPath}') IS NULL OR JSON_VALUE([data], '${jsonPath}') = 'null')`);
          } else if (typeof val === 'boolean') {
            const pName = `p${paramIndex++}`;
            req.input(pName, sql.NVarChar(10), val ? 'true' : 'false');
            whereClauses.push(`LOWER(ISNULL(JSON_VALUE([data], '${jsonPath}'), '')) = @${pName}`);
          } else if (typeof val === 'number') {
            const pName = `p${paramIndex++}`;
            req.input(pName, sql.Float, val);
            whereClauses.push(`TRY_CAST(JSON_VALUE([data], '${jsonPath}') AS FLOAT) = @${pName}`);
          } else {
            const pName = `p${paramIndex++}`;
            req.input(pName, sql.NVarChar(sql.MAX), String(val));
            whereClauses.push(`JSON_VALUE([data], '${jsonPath}') = @${pName}`);
          }
        } else if (op === '!=' || op === '!==') {
          if (val === null) {
            whereClauses.push(`JSON_VALUE([data], '${jsonPath}') IS NOT NULL`);
          } else {
            const pName = `p${paramIndex++}`;
            req.input(pName, sql.NVarChar(sql.MAX), String(val));
            whereClauses.push(`(JSON_VALUE([data], '${jsonPath}') IS NULL OR JSON_VALUE([data], '${jsonPath}') <> @${pName})`);
          }
        } else if (op === '>' || op === '>=' || op === '<' || op === '<=') {
          if (typeof val === 'number') {
            const pName = `p${paramIndex++}`;
            req.input(pName, sql.Float, val);
            whereClauses.push(`TRY_CAST(JSON_VALUE([data], '${jsonPath}') AS FLOAT) ${op} @${pName}`);
          } else {
            const pName = `p${paramIndex++}`;
            req.input(pName, sql.NVarChar(sql.MAX), String(val));
            whereClauses.push(`JSON_VALUE([data], '${jsonPath}') ${op} @${pName}`);
          }
        } else if (op === 'in') {
          if (Array.isArray(val)) {
            if (val.length === 0) {
              whereClauses.push('1 = 0');
            } else {
              const placeholders: string[] = [];
              for (const item of val) {
                const pName = `p${paramIndex++}`;
                req.input(pName, sql.NVarChar(sql.MAX), String(item));
                placeholders.push(`@${pName}`);
              }
              whereClauses.push(`JSON_VALUE([data], '${jsonPath}') IN (${placeholders.join(', ')})`);
            }
          } else {
            const pName = `p${paramIndex++}`;
            req.input(pName, sql.NVarChar(sql.MAX), String(val));
            whereClauses.push(`JSON_VALUE([data], '${jsonPath}') = @${pName}`);
          }
        } else {
          const pName = `p${paramIndex++}`;
          req.input(pName, sql.NVarChar(sql.MAX), String(val));
          whereClauses.push(`JSON_VALUE([data], '${jsonPath}') = @${pName}`);
        }
      }
    }

    let topClause = '';
    if (limitVal && !isNaN(Number(limitVal)) && Number(limitVal) > 0) {
      const safeLimit = Math.max(1, Math.min(100000, Math.floor(Number(limitVal))));
      topClause = `TOP (${safeLimit}) `;
    }

    let queryStr = `SELECT ${topClause}[id], [data] FROM [dbo].[${colName}]`;
    if (whereClauses.length > 0) {
      queryStr += ` WHERE ${whereClauses.join(' AND ')}`;
    }
    if (orderByField && typeof orderByField === 'string' && /^[a-zA-Z0-9_]+$/.test(orderByField)) {
      const dir = orderByDirection === 'desc' ? 'DESC' : 'ASC';
      queryStr += ` ORDER BY JSON_VALUE([data], '$.${orderByField}') ${dir}`;
    }

    const result = await req.query(queryStr);
    return (result.recordset || []).map((row: any) => ({
      id: row.id,
      data: safeParseJson(row.data),
    }));
  }

  // PostgreSQL query
  const pool = getPgPool();
  await ensurePgTable(pool, colName);

  let queryStr = `SELECT id, data FROM "${colName}"`;
  const values: any[] = [];
  const whereClauses: string[] = [];

  if (Array.isArray(filters) && filters.length > 0) {
    filters.forEach((filter) => {
      const { field, op, val } = filter;
      assertValidField(field);
      const placeholder = `$${values.length + 1}`;

      if (op === '==' || op === '===') {
        if (val === null) {
          whereClauses.push(`((data->'${field}') IS NULL OR (data->>'${field}') = 'null')`);
        } else if (typeof val === 'boolean') {
          whereClauses.push(`(data->>'${field}')::boolean = ${placeholder}`);
          values.push(val);
        } else if (typeof val === 'number') {
          whereClauses.push(
            `(CASE WHEN (data->>'${field}') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (data->>'${field}')::numeric ELSE NULL END) = ${placeholder}`
          );
          values.push(val);
        } else {
          whereClauses.push(`data->>'${field}' = ${placeholder}`);
          values.push(String(val));
        }
      } else if (op === '!=' || op === '!==') {
        whereClauses.push(`data->>'${field}' != ${placeholder}`);
        values.push(String(val));
      } else if (op === '>' || op === '>=' || op === '<' || op === '<=') {
        if (typeof val === 'number') {
          whereClauses.push(
            `(CASE WHEN (data->>'${field}') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (data->>'${field}')::numeric ELSE NULL END) ${op} ${placeholder}`
          );
          values.push(val);
        } else {
          whereClauses.push(`data->>'${field}' ${op} ${placeholder}`);
          values.push(String(val));
        }
      } else if (op === 'in') {
        if (Array.isArray(val)) {
          whereClauses.push(`data->>'${field}' = ANY(${placeholder})`);
          values.push(val.map(String));
        } else {
          whereClauses.push(`data->>'${field}' = ${placeholder}`);
          values.push(String(val));
        }
      } else {
        whereClauses.push(`data->>'${field}' = ${placeholder}`);
        values.push(String(val));
      }
    });
  }

  if (whereClauses.length > 0) {
    queryStr += ' WHERE ' + whereClauses.join(' AND ');
  }

  if (orderByField && typeof orderByField === 'string' && /^[a-zA-Z0-9_]+$/.test(orderByField)) {
    const dir = orderByDirection === 'desc' ? 'DESC' : 'ASC';
    queryStr += ` ORDER BY data->>'${orderByField}' ${dir}`;
  }

  if (limitVal) {
    queryStr += ` LIMIT ${Number(limitVal)}`;
  }

  const result = await pool.query(queryStr, values);
  return result.rows;
}

export async function dbGetSyncVersions(collections?: string[]): Promise<Record<string, number>> {
  const dialect = getActiveDbDialect();
  const targetCols = Array.isArray(collections) && collections.length > 0
    ? collections.filter(isAllowedCollection)
    : [...ALLOWED_COLLECTIONS];

  const versions: Record<string, number> = {};
  for (const c of targetCols) {
    versions[c] = 0;
  }

  if (targetCols.length === 0) return versions;

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlSyncTables(pool);
    const req = pool.request();
    const placeholders: string[] = [];
    targetCols.forEach((c, idx) => {
      req.input(`c${idx}`, sql.NVarChar(128), c);
      placeholders.push(`@c${idx}`);
    });
    const res = await req.query(`
      SELECT [collection_name], [version]
      FROM [dbo].[_sync_meta]
      WHERE [collection_name] IN (${placeholders.join(', ')});
    `);
    for (const row of res.recordset || []) {
      versions[row.collection_name] = Number(row.version) || 0;
    }
    return versions;
  }

  const pool = getPgPool();
  await ensurePgSyncTables(pool);
  const res = await pool.query(
    `SELECT collection_name, version FROM "_sync_meta" WHERE collection_name = ANY($1);`,
    [targetCols]
  );
  for (const row of res.rows) {
    versions[row.collection_name] = Number(row.version) || 0;
  }
  return versions;
}

export async function dbGetSyncDeltas(
  colName: string,
  sinceVersion: number
): Promise<{
  version: number;
  fullSyncRequired: boolean;
  changes: Array<{ id: string; op: 'upsert' | 'delete'; data?: any }>;
}> {
  const dialect = getActiveDbDialect();
  const since = Math.max(0, Number(sinceVersion) || 0);

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlSyncTables(pool);

    const metaReq = pool.request();
    metaReq.input('col', sql.NVarChar(128), colName);
    const metaRes = await metaReq.query(`SELECT [version] FROM [dbo].[_sync_meta] WHERE [collection_name] = @col;`);
    const currentVersion = Number(metaRes.recordset?.[0]?.version || 0);

    if (currentVersion < since) {
      return { version: currentVersion, fullSyncRequired: true, changes: [] };
    }
    if (currentVersion === since) {
      return { version: currentVersion, fullSyncRequired: false, changes: [] };
    }

    const minRes = await pool.request().query(`SELECT COALESCE(MIN([seq]), 0) AS min_seq FROM [dbo].[_sync_deltas];`);
    const minSeq = Number(minRes.recordset?.[0]?.min_seq || 0);
    if (minSeq === 0 || since < minSeq - 1) {
      return { version: currentVersion, fullSyncRequired: true, changes: [] };
    }

    const dReq = pool.request();
    dReq.input('col', sql.NVarChar(128), colName);
    dReq.input('since', sql.BigInt, since);
    const dRes = await dReq.query(`
      SELECT TOP (501) [seq], [doc_id], [op], [data]
      FROM [dbo].[_sync_deltas]
      WHERE [collection_name] = @col AND [seq] > @since
      ORDER BY [seq] ASC;
    `);
    const rows = dRes.recordset || [];
    if (rows.length === 0 || rows.length > 500) {
      return { version: currentVersion, fullSyncRequired: true, changes: [] };
    }

    const dedup = new Map<string, { id: string; op: 'upsert' | 'delete'; data?: any }>();
    for (const r of rows) {
      dedup.set(String(r.doc_id), {
        id: String(r.doc_id),
        op: r.op === 'delete' ? 'delete' : 'upsert',
        ...(r.op === 'delete' ? {} : { data: safeParseJson(r.data) }),
      });
    }
    return { version: currentVersion, fullSyncRequired: false, changes: Array.from(dedup.values()) };
  }

  const pool = getPgPool();
  await ensurePgSyncTables(pool);

  const metaRes = await pool.query(`SELECT version FROM "_sync_meta" WHERE collection_name = $1;`, [colName]);
  const currentVersion = Number(metaRes.rows[0]?.version || 0);

  if (currentVersion < since) {
    return { version: currentVersion, fullSyncRequired: true, changes: [] };
  }
  if (currentVersion === since) {
    return { version: currentVersion, fullSyncRequired: false, changes: [] };
  }

  const floorRes = await pool.query(`SELECT version FROM "_sync_meta" WHERE collection_name = '__pruned_before__';`);
  const prunedBefore = Number(floorRes.rows[0]?.version || 1);
  if (since < prunedBefore) {
    return { version: currentVersion, fullSyncRequired: true, changes: [] };
  }

  const hasAnyRes = await pool.query(`SELECT 1 FROM "_sync_deltas" LIMIT 1;`);
  if (hasAnyRes.rows.length === 0) {
    return { version: currentVersion, fullSyncRequired: true, changes: [] };
  }

  const dRes = await pool.query(
    `SELECT seq, doc_id, op, data
     FROM "_sync_deltas"
     WHERE collection_name = $1 AND seq > $2
     ORDER BY seq ASC
     LIMIT 501;`,
    [colName, since]
  );
  if (dRes.rows.length === 0 || dRes.rows.length > 500) {
    return { version: currentVersion, fullSyncRequired: true, changes: [] };
  }

  const dedup = new Map<string, { id: string; op: 'upsert' | 'delete'; data?: any }>();
  for (const r of dRes.rows) {
    dedup.set(String(r.doc_id), {
      id: String(r.doc_id),
      op: r.op === 'delete' ? 'delete' : 'upsert',
      ...(r.op === 'delete' ? {} : { data: r.data }),
    });
  }

  return { version: currentVersion, fullSyncRequired: false, changes: Array.from(dedup.values()) };
}

export async function dbAddDoc(colName: string, data: any): Promise<string> {
  const res = await dbAddDocWithMeta(colName, data);
  return res.id;
}

export async function dbAddDocWithMeta(
  colName: string,
  data: any
): Promise<{ id: string; syncVersion: number; prevSyncVersion: number }> {
  const id = generateFirestoreId();
  const dialect = getActiveDbDialect();

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlTable(pool, colName);
    await ensureMssqlSyncTables(pool);
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      const req = new sql.Request(tx);
      req.input('id', sql.NVarChar(255), id);
      req.input('data', sql.NVarChar(sql.MAX), JSON.stringify(data));
      await req.query(`INSERT INTO [dbo].[${colName}] ([id], [data]) VALUES (@id, @data);`);
      const { versions, prevVersions } = await recordMssqlSyncDeltas(tx, [{ collection: colName, docId: id, op: 'upsert', data }]);
      await tx.commit();
      publishSyncEvents(versions);
      return { id, syncVersion: versions[colName] || 0, prevSyncVersion: prevVersions[colName] || 0 };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e;
    }
  }

  const pool = getPgPool();
  await ensurePgTable(pool, colName);
  await ensurePgSyncTables(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL app.skip_sync_trigger = '1';`);
    await client.query(`INSERT INTO "${colName}" (id, data) VALUES ($1, $2::jsonb);`, [id, JSON.stringify(data)]);
    const { versions, prevVersions } = await recordPgSyncDeltas(client, [{ collection: colName, docId: id, op: 'upsert', data }]);
    await client.query('COMMIT');
    publishSyncEvents(versions);
    return { id, syncVersion: versions[colName] || 0, prevSyncVersion: prevVersions[colName] || 0 };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function mssqlUpsertRow(
  tx: sqlTypes.Transaction,
  colName: string,
  id: string,
  data: any,
  merge?: boolean
): Promise<{ id: string; data: any }> {
  const sql = await getSqlDriver();
  const req = new sql.Request(tx);
  req.input('id', sql.NVarChar(255), String(id));
  const existing = await req.query(`SELECT TOP (1) [data] FROM [dbo].[${colName}] WITH (UPDLOCK, HOLDLOCK) WHERE [id] = @id;`);

  if (existing.recordset && existing.recordset.length > 0) {
    const finalPayload = merge
      ? { ...safeParseJson(existing.recordset[0].data), ...data }
      : data;
    const updReq = new sql.Request(tx);
    updReq.input('id', sql.NVarChar(255), String(id));
    updReq.input('data', sql.NVarChar(sql.MAX), JSON.stringify(finalPayload));
    await updReq.query(`UPDATE [dbo].[${colName}] SET [data] = @data WHERE [id] = @id;`);
    return { id: String(id), data: finalPayload };
  } else {
    const insReq = new sql.Request(tx);
    insReq.input('id', sql.NVarChar(255), String(id));
    insReq.input('data', sql.NVarChar(sql.MAX), JSON.stringify(data));
    await insReq.query(`INSERT INTO [dbo].[${colName}] ([id], [data]) VALUES (@id, @data);`);
    return { id: String(id), data };
  }
}

async function mssqlUpdateRow(
  tx: sqlTypes.Transaction,
  colName: string,
  id: string,
  data: any
): Promise<{ id: string; data: any } | null> {
  const sql = await getSqlDriver();
  const req = new sql.Request(tx);
  req.input('id', sql.NVarChar(255), String(id));
  const existing = await req.query(`
    SELECT TOP (1) [id], [data]
    FROM [dbo].[${colName}] WITH (UPDLOCK, HOLDLOCK)
    WHERE [id] = @id OR JSON_VALUE([data], '$.id') = @id;
  `);

  if (existing.recordset && existing.recordset.length > 0) {
    const row = existing.recordset[0];
    const merged = { ...safeParseJson(row.data), ...data };
    const updReq = new sql.Request(tx);
    updReq.input('rowId', sql.NVarChar(255), String(row.id));
    updReq.input('data', sql.NVarChar(sql.MAX), JSON.stringify(merged));
    await updReq.query(`UPDATE [dbo].[${colName}] SET [data] = @data WHERE [id] = @rowId;`);
    return { id: String(row.id), data: merged };
  }
  return null;
}

export async function dbSetDoc(
  colName: string,
  id: string,
  data: any,
  merge?: boolean
): Promise<{ syncVersion: number; prevSyncVersion: number }> {
  const dialect = getActiveDbDialect();

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlTable(pool, colName);
    await ensureMssqlSyncTables(pool);
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      const saved = await mssqlUpsertRow(tx, colName, id, data, merge);
      const { versions, prevVersions } = await recordMssqlSyncDeltas(tx, [{ collection: colName, docId: saved.id, op: 'upsert', data: saved.data }]);
      await tx.commit();
      publishSyncEvents(versions);
      return { syncVersion: versions[colName] || 0, prevSyncVersion: prevVersions[colName] || 0 };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e;
    }
  }

  const pool = getPgPool();
  await ensurePgTable(pool, colName);
  await ensurePgSyncTables(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL app.skip_sync_trigger = '1';`);
    const resDb = merge
      ? await client.query(
          `INSERT INTO "${colName}" (id, data)
           VALUES ($1, $2::jsonb)
           ON CONFLICT (id)
           DO UPDATE SET data = COALESCE("${colName}".data, '{}'::jsonb) || EXCLUDED.data
           RETURNING id, data;`,
          [id, JSON.stringify(data)]
        )
      : await client.query(
          `INSERT INTO "${colName}" (id, data)
           VALUES ($1, $2::jsonb)
           ON CONFLICT (id)
           DO UPDATE SET data = EXCLUDED.data
           RETURNING id, data;`,
          [id, JSON.stringify(data)]
        );
    const savedRow = resDb.rows[0] || { id: String(id), data };
    const { versions, prevVersions } = await recordPgSyncDeltas(client, [{ collection: colName, docId: savedRow.id, op: 'upsert', data: savedRow.data }]);
    await client.query('COMMIT');
    publishSyncEvents(versions);
    return { syncVersion: versions[colName] || 0, prevSyncVersion: prevVersions[colName] || 0 };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function dbUpdateDoc(
  colName: string,
  id: string,
  data: any
): Promise<{ syncVersion: number; prevSyncVersion: number }> {
  const dialect = getActiveDbDialect();

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlTable(pool, colName);
    await ensureMssqlSyncTables(pool);
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      const updated = await mssqlUpdateRow(tx, colName, id, data);
      let versions: Record<string, number> = {};
      let prevVersions: Record<string, number> = {};
      if (updated) {
        const res = await recordMssqlSyncDeltas(tx, [{ collection: colName, docId: updated.id, op: 'upsert', data: updated.data }]);
        versions = res.versions;
        prevVersions = res.prevVersions;
      }
      await tx.commit();
      publishSyncEvents(versions);
      return { syncVersion: versions[colName] || 0, prevSyncVersion: prevVersions[colName] || 0 };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e;
    }
  }

  const pool = getPgPool();
  await ensurePgTable(pool, colName);
  await ensurePgSyncTables(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL app.skip_sync_trigger = '1';`);
    const resDb = await client.query(
      `UPDATE "${colName}"
       SET data = COALESCE(data, '{}'::jsonb) || $2::jsonb
       WHERE id = $1 OR data->>'id' = $1
       RETURNING id, data;`,
      [String(id), JSON.stringify(data)]
    );
    let versions: Record<string, number> = {};
    let prevVersions: Record<string, number> = {};
    if (resDb.rows.length > 0) {
      const res = await recordPgSyncDeltas(
        client,
        resDb.rows.map((r: any) => ({ collection: colName, docId: r.id, op: 'upsert' as const, data: r.data }))
      );
      versions = res.versions;
      prevVersions = res.prevVersions;
    }
    await client.query('COMMIT');
    publishSyncEvents(versions);
    return { syncVersion: versions[colName] || 0, prevSyncVersion: prevVersions[colName] || 0 };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function dbDeleteDoc(
  colName: string,
  id: string
): Promise<{ syncVersion: number; prevSyncVersion: number }> {
  const dialect = getActiveDbDialect();

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlTable(pool, colName);
    await ensureMssqlSyncTables(pool);
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      const req = new sql.Request(tx);
      req.input('id', sql.NVarChar(255), String(id));
      const delRes = await req.query(
        `DELETE FROM [dbo].[${colName}] OUTPUT DELETED.[id] WHERE [id] = @id OR JSON_VALUE([data], '$.id') = @id;`
      );
      const deletedIds = (delRes.recordset || []).map((r: any) => String(r.id));
      const ops = (deletedIds.length > 0 ? deletedIds : [String(id)]).map((dId) => ({
        collection: colName,
        docId: dId,
        op: 'delete' as const,
      }));
      const { versions, prevVersions } = await recordMssqlSyncDeltas(tx, ops);
      await tx.commit();
      publishSyncEvents(versions);
      return { syncVersion: versions[colName] || 0, prevSyncVersion: prevVersions[colName] || 0 };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e;
    }
  }

  const pool = getPgPool();
  await ensurePgTable(pool, colName);
  await ensurePgSyncTables(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL app.skip_sync_trigger = '1';`);
    const delRes = await client.query(
      `DELETE FROM "${colName}" WHERE id = $1 OR data->>'id' = $1 RETURNING id;`,
      [String(id)]
    );
    const deletedIds = delRes.rows.map((r: any) => String(r.id));
    const ops = (deletedIds.length > 0 ? deletedIds : [String(id)]).map((dId) => ({
      collection: colName,
      docId: dId,
      op: 'delete' as const,
    }));
    const { versions, prevVersions } = await recordPgSyncDeltas(client, ops);
    await client.query('COMMIT');
    publishSyncEvents(versions);
    return { syncVersion: versions[colName] || 0, prevSyncVersion: prevVersions[colName] || 0 };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function dbBatchUpsert(
  records: BatchRecordOp[]
): Promise<{ count: number; versions: Record<string, number>; prevVersions: Record<string, number> }> {
  const dialect = getActiveDbDialect();

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlSyncTables(pool);
    const uniqueCols = Array.from(new Set(records.map((r) => r.collection)));
    for (const c of uniqueCols) {
      if (!isAllowedCollection(c)) throw new Error(`Forbidden collection name: ${c}`);
      await ensureMssqlTable(pool, c);
    }

    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      const deltaOps: Array<{ collection: string; docId: string; op: 'upsert' | 'delete'; data?: any }> = [];
      for (const record of records) {
        const saved = await mssqlUpsertRow(tx, record.collection, record.id, record.data, false);
        deltaOps.push({ collection: record.collection, docId: saved.id, op: 'upsert', data: saved.data });
      }
      const { versions, prevVersions } = await recordMssqlSyncDeltas(tx, deltaOps);
      await tx.commit();
      publishSyncEvents(versions);
      return { count: records.length, versions, prevVersions };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e;
    }
  }

  const pool = getPgPool();
  await ensurePgSyncTables(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL app.skip_sync_trigger = '1';`);
    const deltaOps: Array<{ collection: string; docId: string; op: 'upsert' | 'delete'; data?: any }> = [];
    for (const record of records) {
      const { collection: colName, id, data } = record;
      if (!isAllowedCollection(colName)) {
        throw new Error(`Forbidden collection name: ${colName}`);
      }
      await ensurePgTable(pool, colName);
      await client.query(
        `INSERT INTO "${colName}" (id, data)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (id)
         DO UPDATE SET data = EXCLUDED.data;`,
        [id, JSON.stringify(data)]
      );
      deltaOps.push({ collection: colName, docId: String(id), op: 'upsert', data });
    }
    const { versions, prevVersions } = await recordPgSyncDeltas(client, deltaOps);
    await client.query('COMMIT');
    publishSyncEvents(versions);
    return { count: records.length, versions, prevVersions };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function dbBatchMigrate(
  records: BatchRecordOp[]
): Promise<{ count: number; inserted: number; skipped: number }> {
  const dialect = getActiveDbDialect();

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlSyncTables(pool);
    const uniqueCols = Array.from(new Set(records.map((r) => r.collection)));
    for (const c of uniqueCols) {
      if (!isAllowedCollection(c)) throw new Error(`Forbidden collection name: ${c}`);
      await ensureMssqlTable(pool, c);
    }

    const tx = new sql.Transaction(pool);
    await tx.begin();
    let inserted = 0;
    let skipped = 0;
    const deltaOps: Array<{ collection: string; docId: string; op: 'upsert' | 'delete'; data?: any }> = [];
    try {
      for (const record of records) {
        const req = new sql.Request(tx);
        req.input('id', sql.NVarChar(255), String(record.id));
        const exists = await req.query(`SELECT TOP (1) 1 AS found FROM [dbo].[${record.collection}] WHERE [id] = @id;`);
        if (exists.recordset && exists.recordset.length > 0) {
          skipped++;
        } else {
          const insReq = new sql.Request(tx);
          insReq.input('id', sql.NVarChar(255), String(record.id));
          insReq.input('data', sql.NVarChar(sql.MAX), JSON.stringify(record.data));
          await insReq.query(`INSERT INTO [dbo].[${record.collection}] ([id], [data]) VALUES (@id, @data);`);
          deltaOps.push({ collection: record.collection, docId: String(record.id), op: 'upsert', data: record.data });
          inserted++;
        }
      }
      let publishedVers: Record<string, number> = {};
      if (deltaOps.length > 0) {
        const res = await recordMssqlSyncDeltas(tx, deltaOps);
        publishedVers = res.versions;
      }
      await tx.commit();
      publishSyncEvents(publishedVers);
      return { count: records.length, inserted, skipped };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e;
    }
  }

  const pool = getPgPool();
  await ensurePgSyncTables(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL app.skip_sync_trigger = '1';`);
    let inserted = 0;
    let skipped = 0;
    const deltaOps: Array<{ collection: string; docId: string; op: 'upsert' | 'delete'; data?: any }> = [];
    for (const record of records) {
      const { collection: colName, id, data } = record;
      if (!isAllowedCollection(colName)) {
        throw new Error(`Forbidden collection name: ${colName}`);
      }
      await ensurePgTable(pool, colName);
      const resDb = await client.query(
        `INSERT INTO "${colName}" (id, data)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [id, JSON.stringify(data)]
      );
      if (resDb.rowCount && resDb.rowCount > 0) {
        inserted++;
        deltaOps.push({ collection: colName, docId: String(id), op: 'upsert', data });
      } else {
        skipped++;
      }
    }
    let publishedVers: Record<string, number> = {};
    if (deltaOps.length > 0) {
      const res = await recordPgSyncDeltas(client, deltaOps);
      publishedVers = res.versions;
    }
    await client.query('COMMIT');
    publishSyncEvents(publishedVers);
    return { count: records.length, inserted, skipped };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function dbBatchTransaction(
  writes: TransactionWriteOp[]
): Promise<{ versions: Record<string, number>; prevVersions: Record<string, number> }> {
  const dialect = getActiveDbDialect();

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlSyncTables(pool);
    const uniqueCols = Array.from(new Set(writes.map((w) => w.collection)));
    for (const c of uniqueCols) {
      if (!isAllowedCollection(c)) throw new Error(`Forbidden collection name: ${c}`);
      await ensureMssqlTable(pool, c);
    }

    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      const deltaOps: Array<{ collection: string; docId: string; op: 'upsert' | 'delete'; data?: any }> = [];
      for (const op of writes) {
        if (op.type === 'set') {
          const saved = await mssqlUpsertRow(tx, op.collection, op.id, op.data, op.merge);
          deltaOps.push({ collection: op.collection, docId: saved.id, op: 'upsert', data: saved.data });
        } else if (op.type === 'update') {
          const updated = await mssqlUpdateRow(tx, op.collection, op.id, op.data);
          if (updated) {
            deltaOps.push({ collection: op.collection, docId: updated.id, op: 'upsert', data: updated.data });
          }
        } else if (op.type === 'delete') {
          const delReq = new sql.Request(tx);
          delReq.input('id', sql.NVarChar(255), String(op.id));
          const delRes = await delReq.query(
            `DELETE FROM [dbo].[${op.collection}] OUTPUT DELETED.[id] WHERE [id] = @id OR JSON_VALUE([data], '$.id') = @id;`
          );
          const delIds = (delRes.recordset || []).map((r: any) => String(r.id));
          for (const dId of delIds.length > 0 ? delIds : [String(op.id)]) {
            deltaOps.push({ collection: op.collection, docId: dId, op: 'delete' });
          }
        }
      }
      const { versions, prevVersions } = await recordMssqlSyncDeltas(tx, deltaOps);
      await tx.commit();
      publishSyncEvents(versions);
      return { versions, prevVersions };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e;
    }
  }

  const pool = getPgPool();
  await ensurePgSyncTables(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL app.skip_sync_trigger = '1';`);
    const deltaOps: Array<{ collection: string; docId: string; op: 'upsert' | 'delete'; data?: any }> = [];
    for (const op of writes) {
      const { type, collection: colName, id, data, merge } = op;
      if (!isAllowedCollection(colName)) {
        throw new Error(`Forbidden collection name: ${colName}`);
      }
      await ensurePgTable(pool, colName);

      if (type === 'set') {
        const resDb = merge
          ? await client.query(
              `INSERT INTO "${colName}" (id, data)
               VALUES ($1, $2::jsonb)
               ON CONFLICT (id)
               DO UPDATE SET data = COALESCE("${colName}".data, '{}'::jsonb) || EXCLUDED.data
               RETURNING id, data;`,
              [id, JSON.stringify(data)]
            )
          : await client.query(
              `INSERT INTO "${colName}" (id, data)
               VALUES ($1, $2::jsonb)
               ON CONFLICT (id)
               DO UPDATE SET data = EXCLUDED.data
               RETURNING id, data;`,
              [id, JSON.stringify(data)]
            );
        const savedRow = resDb.rows[0] || { id: String(id), data };
        deltaOps.push({ collection: colName, docId: savedRow.id, op: 'upsert', data: savedRow.data });
      } else if (type === 'update') {
        const resDb = await client.query(
          `UPDATE "${colName}"
           SET data = COALESCE(data, '{}'::jsonb) || $2::jsonb
           WHERE id = $1 OR data->>'id' = $1
           RETURNING id, data;`,
          [String(id), JSON.stringify(data)]
        );
        for (const r of resDb.rows) {
          deltaOps.push({ collection: colName, docId: String(r.id), op: 'upsert', data: r.data });
        }
      } else if (type === 'delete') {
        const delRes = await client.query(
          `DELETE FROM "${colName}" WHERE id = $1 OR data->>'id' = $1 RETURNING id;`,
          [String(id)]
        );
        const delIds = delRes.rows.map((r: any) => String(r.id));
        for (const dId of delIds.length > 0 ? delIds : [String(id)]) {
          deltaOps.push({ collection: colName, docId: dId, op: 'delete' });
        }
      }
    }
    const { versions, prevVersions } = await recordPgSyncDeltas(client, deltaOps);
    await client.query('COMMIT');
    publishSyncEvents(versions);
    return { versions, prevVersions };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function dbPreviewNextInvoice(
  branchId: string,
  prefix: string
): Promise<{ nextSeq: number; invoiceNo: string }> {
  const dialect = getActiveDbDialect();

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlTable(pool, 'counters');
    await ensureMssqlTable(pool, 'sales');

    const salesReq = pool.request();
    salesReq.input('branchId', sql.NVarChar(255), branchId);
    salesReq.input('prefixLike', sql.NVarChar(255), `${prefix}%`);
    const salesRes = await salesReq.query(`
      SELECT JSON_VALUE([data], '$.invoiceNo') AS invoice_no
      FROM [dbo].[sales]
      WHERE JSON_VALUE([data], '$.branchId') = @branchId
        AND JSON_VALUE([data], '$.invoiceNo') LIKE @prefixLike;
    `);

    let maxSaleSeq = 0;
    for (const row of salesRes.recordset || []) {
      const inv = row.invoice_no;
      if (inv && inv.startsWith(prefix)) {
        const parts = inv.split('-');
        const seq = parseInt(parts[parts.length - 1], 10);
        if (!isNaN(seq) && seq > maxSaleSeq) maxSaleSeq = seq;
      }
    }

    const id = `invoice_${branchId}`;
    const cReq = pool.request();
    cReq.input('id', sql.NVarChar(255), id);
    const counterRes = await cReq.query(`SELECT [data] FROM [dbo].[counters] WHERE [id] = @id;`);
    let currentCounterSeq = 0;
    if (counterRes.recordset && counterRes.recordset.length > 0) {
      const data = safeParseJson(counterRes.recordset[0].data);
      if (data && (data.prefix === prefix || !data.prefix)) {
        currentCounterSeq = Number(data.lastSeq) || 0;
      }
    }

    let effectiveBaseSeq = maxSaleSeq;
    if (currentCounterSeq > maxSaleSeq) {
      const checkReq = pool.request();
      checkReq.input('branchId', sql.NVarChar(255), branchId);
      checkReq.input('invNo', sql.NVarChar(255), `${prefix}${currentCounterSeq}`);
      const checkSale = await checkReq.query(`
        SELECT TOP (1) [id]
        FROM [dbo].[sales]
        WHERE JSON_VALUE([data], '$.branchId') = @branchId
          AND JSON_VALUE([data], '$.invoiceNo') = @invNo;
      `);
      if (checkSale.recordset && checkSale.recordset.length > 0) {
        effectiveBaseSeq = currentCounterSeq;
      }
    }

    const nextSeq = effectiveBaseSeq + 1;
    return { nextSeq, invoiceNo: `${prefix}${nextSeq}` };
  }

  const pool = getPgPool();
  await ensurePgTable(pool, 'counters');
  await ensurePgTable(pool, 'sales');

  const salesResult = await pool.query(
    `SELECT data->>'invoiceNo' as invoice_no
     FROM "sales"
     WHERE data->>'branchId' = $1 AND data->>'invoiceNo' LIKE $2`,
    [branchId, `${prefix}%`]
  );

  let maxSaleSeq = 0;
  for (const row of salesResult.rows) {
    const inv = row.invoice_no;
    if (inv && inv.startsWith(prefix)) {
      const parts = inv.split('-');
      const seq = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(seq) && seq > maxSaleSeq) maxSaleSeq = seq;
    }
  }

  const id = `invoice_${branchId}`;
  const counterRes = await pool.query('SELECT data FROM "counters" WHERE id = $1', [id]);
  let currentCounterSeq = 0;
  if (counterRes.rows.length > 0) {
    const data = counterRes.rows[0].data;
    if (data && (data.prefix === prefix || !data.prefix)) {
      currentCounterSeq = Number(data.lastSeq) || 0;
    }
  }

  let effectiveBaseSeq = maxSaleSeq;
  if (currentCounterSeq > maxSaleSeq) {
    const checkSale = await pool.query(
      `SELECT id FROM "sales" WHERE data->>'branchId' = $1 AND data->>'invoiceNo' = $2 LIMIT 1`,
      [branchId, `${prefix}${currentCounterSeq}`]
    );
    if (checkSale.rows.length > 0) {
      effectiveBaseSeq = currentCounterSeq;
    }
  }

  const nextSeq = effectiveBaseSeq + 1;
  return { nextSeq, invoiceNo: `${prefix}${nextSeq}` };
}

export async function dbAllocateNextInvoice(
  branchId: string,
  prefix: string
): Promise<{ nextSeq: number; invoiceNo: string; syncVersion?: number; prevSyncVersion?: number }> {
  const dialect = getActiveDbDialect();

  if (dialect === 'mssql') {
    const sql = await getSqlDriver();
    const pool = await getMssqlPool();
    await ensureMssqlTable(pool, 'counters');
    await ensureMssqlTable(pool, 'sales');

    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      const id = `invoice_${branchId}`;
      const cReq = new sql.Request(tx);
      cReq.input('id', sql.NVarChar(255), id);
      const result = await cReq.query(
        `SELECT [data] FROM [dbo].[counters] WITH (UPDLOCK, HOLDLOCK) WHERE [id] = @id;`
      );

      let currentCounterSeq = 0;
      if (result.recordset && result.recordset.length > 0) {
        const data = safeParseJson(result.recordset[0].data);
        if (data && (data.prefix === prefix || !data.prefix)) {
          currentCounterSeq = Number(data.lastSeq) || 0;
        }
      }

      const salesReq = new sql.Request(tx);
      salesReq.input('branchId', sql.NVarChar(255), branchId);
      salesReq.input('prefixLike', sql.NVarChar(255), `${prefix}%`);
      const salesRes = await salesReq.query(`
        SELECT JSON_VALUE([data], '$.invoiceNo') AS invoice_no
        FROM [dbo].[sales]
        WHERE JSON_VALUE([data], '$.branchId') = @branchId
          AND JSON_VALUE([data], '$.invoiceNo') LIKE @prefixLike;
      `);

      let maxSaleSeq = 0;
      for (const row of salesRes.recordset || []) {
        const inv = row.invoice_no;
        if (inv && inv.startsWith(prefix)) {
          const parts = inv.split('-');
          const seq = parseInt(parts[parts.length - 1], 10);
          if (!isNaN(seq) && seq > maxSaleSeq) maxSaleSeq = seq;
        }
      }

      let effectiveBaseSeq = maxSaleSeq;
      if (currentCounterSeq > maxSaleSeq) {
        const checkReq = new sql.Request(tx);
        checkReq.input('branchId', sql.NVarChar(255), branchId);
        checkReq.input('invNo', sql.NVarChar(255), `${prefix}${currentCounterSeq}`);
        const checkSale = await checkReq.query(`
          SELECT TOP (1) [id]
          FROM [dbo].[sales]
          WHERE JSON_VALUE([data], '$.branchId') = @branchId
            AND JSON_VALUE([data], '$.invoiceNo') = @invNo;
        `);
        if (checkSale.recordset && checkSale.recordset.length > 0) {
          effectiveBaseSeq = currentCounterSeq;
        }
      }

      const nextSeq = effectiveBaseSeq + 1;
      const invoiceNo = `${prefix}${nextSeq}`;
      await ensureMssqlSyncTables(pool);
      const savedCounter = await mssqlUpsertRow(tx, 'counters', id, { prefix, lastSeq: nextSeq }, false);
      const { versions, prevVersions } = await recordMssqlSyncDeltas(tx, [{ collection: 'counters', docId: savedCounter.id, op: 'upsert', data: savedCounter.data }]);
      await tx.commit();
      publishSyncEvents(versions);
      return { nextSeq, invoiceNo, syncVersion: versions['counters'], prevSyncVersion: prevVersions['counters'] };
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e;
    }
  }

  const pool = getPgPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL app.skip_sync_trigger = '1';`);
    await ensurePgTable(pool, 'counters');
    await ensurePgTable(pool, 'sales');
    await ensurePgSyncTables(pool);

    const id = `invoice_${branchId}`;
    const result = await client.query(`SELECT data FROM "counters" WHERE id = $1 FOR UPDATE;`, [id]);

    let currentCounterSeq = 0;
    if (result.rows.length > 0) {
      const data = result.rows[0].data;
      if (data && (data.prefix === prefix || !data.prefix)) {
        currentCounterSeq = Number(data.lastSeq) || 0;
      }
    }

    const salesResult = await client.query(
      `SELECT data->>'invoiceNo' as invoice_no
       FROM "sales"
       WHERE data->>'branchId' = $1 AND data->>'invoiceNo' LIKE $2`,
      [branchId, `${prefix}%`]
    );

    let maxSaleSeq = 0;
    for (const row of salesResult.rows) {
      const inv = row.invoice_no;
      if (inv && inv.startsWith(prefix)) {
        const parts = inv.split('-');
        const seq = parseInt(parts[parts.length - 1], 10);
        if (!isNaN(seq) && seq > maxSaleSeq) maxSaleSeq = seq;
      }
    }

    let effectiveBaseSeq = maxSaleSeq;
    if (currentCounterSeq > maxSaleSeq) {
      const checkSale = await client.query(
        `SELECT id FROM "sales" WHERE data->>'branchId' = $1 AND data->>'invoiceNo' = $2 LIMIT 1`,
        [branchId, `${prefix}${currentCounterSeq}`]
      );
      if (checkSale.rows.length > 0) {
        effectiveBaseSeq = currentCounterSeq;
      }
    }

    const nextSeq = effectiveBaseSeq + 1;
    const invoiceNo = `${prefix}${nextSeq}`;
    const newData = { prefix, lastSeq: nextSeq };

    await client.query(
      `INSERT INTO "counters" (id, data)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (id)
       DO UPDATE SET data = EXCLUDED.data;`,
      [id, JSON.stringify(newData)]
    );
    const { versions, prevVersions } = await recordPgSyncDeltas(client, [{ collection: 'counters', docId: id, op: 'upsert', data: newData }]);

    await client.query('COMMIT');
    publishSyncEvents(versions);
    return { nextSeq, invoiceNo, syncVersion: versions['counters'], prevSyncVersion: prevVersions['counters'] };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
