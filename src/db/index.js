import 'dotenv/config';
import { clearReportReadScope } from './read-scope.js';
import { AsyncLocalStorage } from 'async_hooks';
import { assertWorkspaceLease } from './workspace-lease.js';

const DATABASE_URL = process.env.DATABASE_URL;

// DATABASE_URL is required only when the default driver is actually used (a
// query with no tenant scope) — checked lazily in getDefaultDriver(), not at
// import. This lets DB-free commands (e.g. `auth:status`) run without a database
// configured, while anything that touches the DB still fails loud + helpfully.
const MISSING_DATABASE_URL_MESSAGE =
  'DATABASE_URL is not set. Copy .env.example to .env and configure a connection.\n' +
  '  Local embedded database:  DATABASE_URL=file:./radar.db\n' +
  '  Neon / Postgres:          DATABASE_URL=postgresql://user:password@host/dbname';

// ---------------------------------------------------------------------------
// Driver selection
// ---------------------------------------------------------------------------

function isPgliteUrl(url) {
  return url.startsWith('file:') || url.startsWith('pglite:');
}

function pglitePathFromUrl(url) {
  return url.replace(/^(file:|pglite:)/, '');
}

// ---------------------------------------------------------------------------
// PGlite singleton (lazy async init)
// ---------------------------------------------------------------------------

const _pgliteInstances = new Map(); // dataDir → initialization promise

async function getPgliteInstance(dataDir) {
  if (_pgliteInstances.has(dataDir)) return _pgliteInstances.get(dataDir);
  // Publish the promise BEFORE yielding. Concurrent default/scoped requests
  // must not open independent WASM databases over the same filesystem.
  const initializing = (async () => {
    assertWorkspaceLease(dataDir);
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite(dataDir);
    try {
      await db.waitReady;
      return db;
    } catch (error) {
      await db.close().catch(() => {});
      throw error;
    }
  })();
  _pgliteInstances.set(dataDir, initializing);
  try {
    return await initializing;
  } catch (error) {
    if (_pgliteInstances.get(dataDir) === initializing) _pgliteInstances.delete(dataDir);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Neon client cache
// ---------------------------------------------------------------------------

const _neonClients = new Map(); // connectionString → neon client

async function getNeonClient(url) {
  if (_neonClients.has(url)) return _neonClients.get(url);
  const { neon } = await import('@neondatabase/serverless');
  const client = neon(url);
  _neonClients.set(url, client);
  return client;
}

// ---------------------------------------------------------------------------
// Unified query function (returns plain rows array for all drivers)
// ---------------------------------------------------------------------------

function normalizePgliteRows(result) {
  // Normalize DATE columns (oid 1082) to local-midnight Dates so both drivers
  // represent date-only values identically. PGlite hands back UTC-midnight
  // Dates; the Neon driver uses local midnight.
  const dateCols = (result.fields || [])
    .filter(f => f.dataTypeID === 1082)
    .map(f => f.name);
  if (dateCols.length > 0) {
    for (const row of result.rows) {
      for (const col of dateCols) {
        const value = row[col];
        if (value instanceof Date) {
          row[col] = new Date(
            value.getUTCFullYear(),
            value.getUTCMonth(),
            value.getUTCDate(),
          );
        }
      }
    }
  }
  return result.rows;
}

function pgliteDriver(client, { transactionOwner = null } = {}) {
  const driver = {
    async query(text, params = []) {
      return normalizePgliteRows(await client.query(text, params));
    },
    async exec(sql) {
      await client.exec(sql);
    },
    readIdentity: transactionOwner || client,
    isPglite: true,
    driverName: 'pglite',
    supportsAtomicWrite: true,
    serializedWrites: true,
  };

  if (transactionOwner) {
    driver.transaction = callback => transactionOwner.transaction(
      tx => callback(pgliteDriver(tx)),
    );
  }
  return driver;
}

/**
 * Get the appropriate client for a given connection string.
 * Returns an object with a query(text, params) method that always yields rows[].
 */
async function getDriver(connectionString) {
  if (isPgliteUrl(connectionString)) {
    const dataDir = pglitePathFromUrl(connectionString);
    const db = await getPgliteInstance(dataDir);
    return pgliteDriver(db, { transactionOwner: db });
  } else {
    const client = await getNeonClient(connectionString);
    return {
      async query(text, params = []) {
        return client.query(text, params);
      },
      async exec(sql) {
        // Neon doesn't have exec; run statements individually
        const statements = sql
          .split(/;\s*\n/)
          .map(s => s.trim())
          .filter(s => s.length > 0);
        for (const stmt of statements) {
          await client.query(stmt);
        }
      },
      readIdentity: client,
      isPglite: false,
      driverName: 'neon-http',
      supportsAtomicWrite: false,
      serializedWrites: false,
    };
  }
}

// Default driver (for DATABASE_URL)
let _defaultDriverPromise = null;

function getDefaultDriver() {
  if (!DATABASE_URL) {
    throw new Error(MISSING_DATABASE_URL_MESSAGE);
  }
  if (!_defaultDriverPromise) {
    _defaultDriverPromise = getDriver(DATABASE_URL).catch(error => {
      _defaultDriverPromise = null;
      throw error;
    });
  }
  return _defaultDriverPromise;
}

// ---------------------------------------------------------------------------
// AsyncLocalStorage for withTenant()
// ---------------------------------------------------------------------------

// Stores a driver object (from getDriver()) for the current async context.
const tenantStorage = new AsyncLocalStorage();
// Stores the tx-scoped driver while the outermost atomic write owns a real
// transaction. It must win over tenantStorage so ambient query() calls cannot
// escape to the root PGlite instance.
const transactionStorage = new AsyncLocalStorage();

async function activeDriver() {
  return transactionStorage.getStore()
    ?? tenantStorage.getStore()
    ?? await getDefaultDriver();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Run fn with a specific connection string active; query() uses it automatically. */
export async function withTenant(connectionString, fn) {
  const driver = await getDriver(connectionString);
  return tenantStorage.run(driver, fn);
}


/**
 * Close embedded database instances so short-lived processes (the CLI) can
 * exit naturally. PGlite holds the event loop open until closed; network
 * drivers have nothing to close. Safe to call when nothing is open.
 */
export async function closeDb() {
  for (const initializing of _pgliteInstances.values()) {
    try { await (await initializing).close(); } catch { /* failed to open or already closed */ }
  }
  _pgliteInstances.clear();
  _defaultDriverPromise = null;
}

/**
 * True when the currently-active driver (tenant-scoped, else DATABASE_URL)
 * is PGlite. PGlite supports real cross-statement transactions (BEGIN/COMMIT/
 * ROLLBACK persist across separate query() calls on the same embedded
 * instance); the Neon HTTP driver does not (each query() call is an
 * independent HTTP request, so a mid-sequence BEGIN has nothing to commit
 * against). src/intake's withTx() uses this to pick a strategy.
 */
export async function isPgliteActive() {
  const driver = await activeDriver();
  return driver.isPglite;
}

export async function writeCapabilities() {
  const driver = await activeDriver();
  if (driver.supportsAtomicWrite && driver.serializedWrites) {
    return {
      proposalApply: 'transactional',
      serializedWrites: true,
      driver: driver.driverName,
      hosted: false,
    };
  }
  return {
    proposalApply: 'unavailable',
    serializedWrites: false,
    driver: driver.driverName,
    hosted: true,
  };
}

/**
 * Own one serialized, re-entrant write transaction.
 *
 * The outermost PGlite call uses the native transaction callback, which holds
 * PGlite's transaction mutex for the complete callback. Nested calls
 * participate through AsyncLocalStorage and never issue transaction-control
 * statements. Neon HTTP fails closed because it has no cross-statement
 * transaction session.
 */
export async function withAtomicWrite(fn) {
  clearReportReadScope();
  if (typeof fn !== 'function') throw new TypeError('withAtomicWrite requires a callback');
  if (transactionStorage.getStore()) return fn();

  const driver = await activeDriver();
  if (!driver.isPglite || typeof driver.transaction !== 'function') {
    const error = new Error('Atomic writes require local PGlite transaction support');
    error.code = 'ATOMIC_WRITE_UNAVAILABLE';
    throw error;
  }

  return driver.transaction(
    txDriver => transactionStorage.run(txDriver, fn),
  );
}

export async function reportReadIdentity() {
  if (transactionStorage.getStore()) return null;
  const driver = await activeDriver();
  return driver.readIdentity || driver;
}

export async function query(text, params = []) {
  // Conservative invalidation, including write CTEs and transaction controls.
  // This is scoped report reuse, not a general SQL cache or snapshot isolation.
  if (!/^\s*(SELECT|WITH)\b/i.test(text) || /\b(INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|DROP|TRUNCATE|CALL|DO|REFRESH|SET|RESET|BEGIN|COMMIT|ROLLBACK)\b/i.test(text)) clearReportReadScope();
  // Fails open to DATABASE_URL when no ALS tenant scope is set. Correct for
  // single-tenant (today); becomes a cross-tenant hazard once multi-tenancy
  // lands, at which point this must throw instead of falling back. See
  // RADAR_SUPABASE_AUTH_PLAN.md §7.
  const driver = await activeDriver();
  return driver.query(text, params);
}

/** Execute a raw multi-statement SQL string (used by runSchema and tests). */
export async function exec(sql) {
  clearReportReadScope();
  const driver = await activeDriver();
  return driver.exec(sql);
}

export async function runSchema(schemaSQL) {
  const driver = await activeDriver();
  if (driver.isPglite) {
    // PGlite exec handles multi-statement strings natively
    await driver.exec(schemaSQL);
  } else {
    const statements = schemaSQL
      .split(/;\s*$/m)
      .map(s => s.trim())
      .filter(s => s.length > 0);
    for (const stmt of statements) {
      await driver.query(stmt);
    }
  }
}

// ---------------------------------------------------------------------------
// Legacy default export (neon-only callers that use `sql` directly)
// For backwards compat: expose an object with a .query() method.
// ---------------------------------------------------------------------------

// Most code uses the exported query() function. The default export was `sql`
// (a neon tagged-template function). Since new code is PGlite-compatible, we
// export a proxy object. Any remaining direct `sql` usage in old code will
// still work because it goes through the driver.
const sqlProxy = {
  query: (text, params) => query(text, params),
};

export default sqlProxy;
