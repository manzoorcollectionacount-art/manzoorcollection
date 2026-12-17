import { apiFetch, getApiUrl, hasMemoryAccessToken, registerTokenReadyListener } from './apiUrl';
import {
  applyDeltasLocally,
  clearLocalCacheStores,
  deleteDocLocally,
  getAllHydrationBundle,
  getCollectionCacheBundle,
  getDocLocally,
  getQueryCacheEntry,
  getStorageUserScope,
  matchFilter,
  sanitizeForLocalCache,
  saveDocLocally,
  saveFullScopeLocally,
  saveQueryLocally,
  setStorageUserScope,
  setStoredActiveScopeKey,
  SyncScopeMeta,
  touchScopesCheckedLocally,
} from './offlineStorage';

export function generateFirestoreId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < 20; i++) {
    id += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return id;
}

export class MockTimestamp {
  seconds: number;
  nanoseconds: number;

  constructor(seconds: number, nanoseconds: number) {
    this.seconds = seconds;
    this.nanoseconds = nanoseconds;
  }

  static now() {
    const ms = Date.now();
    return new MockTimestamp(Math.floor(ms / 1000), (ms % 1000) * 1000000);
  }

  static fromDate(date: Date) {
    const ms = date.getTime();
    return new MockTimestamp(Math.floor(ms / 1000), (ms % 1000) * 1000000);
  }

  static fromMillis(ms: number) {
    return new MockTimestamp(Math.floor(ms / 1000), (ms % 1000) * 1000000);
  }

  toDate() {
    return new Date(this.seconds * 1000 + Math.floor(this.nanoseconds / 1000000));
  }

  toMillis() {
    return this.seconds * 1000 + Math.floor(this.nanoseconds / 1000000);
  }

  toISOString() {
    return this.toDate().toISOString();
  }

  toString() {
    return this.toDate().toString();
  }

  toJSON() {
    return {
      seconds: this.seconds,
      nanoseconds: this.nanoseconds,
    };
  }
}

export { MockTimestamp as Timestamp };

function convertTimestamps(val: any): any {
  if (!val) return val;
  if (typeof val === 'object') {
    if (typeof val.seconds === 'number' && typeof val.nanoseconds === 'number') {
      return new MockTimestamp(val.seconds, val.nanoseconds);
    }
    if (Array.isArray(val)) {
      return val.map(convertTimestamps);
    }
    const result: any = {};
    for (const key of Object.keys(val)) {
      result[key] = convertTimestamps(val[key]);
    }
    return result;
  }
  return val;
}

function stripTimestampsForStorage(val: any): any {
  if (val === null || val === undefined) return val;
  if (val instanceof MockTimestamp) {
    return val.toJSON();
  }
  if (val instanceof Date) {
    return val.getTime();
  }
  if (Array.isArray(val)) {
    return val.map(stripTimestampsForStorage);
  }
  if (typeof val === 'object') {
    if (typeof val.toJSON === 'function' && !(val instanceof Object && val.constructor === Object)) {
      return val.toJSON();
    }
    const out: any = {};
    for (const k of Object.keys(val)) {
      out[k] = stripTimestampsForStorage(val[k]);
    }
    return out;
  }
  return val;
}

export class MockDocumentSnapshot {
  id: string;
  private _data: any;
  private _exists: boolean;
  ref: MockDocumentReference;

  constructor(id: string, data: any, exists: boolean = true, collectionName: string = '') {
    this.id = id;
    this._data = convertTimestamps(data);
    this._exists = exists;
    this.ref = new MockDocumentReference(collectionName, id);
  }

  exists() {
    return this._exists;
  }

  data() {
    return this._data;
  }
}

export class MockQuerySnapshot {
  docs: MockDocumentSnapshot[];
  empty: boolean;

  constructor(docs: MockDocumentSnapshot[]) {
    this.docs = docs;
    this.empty = docs.length === 0;
  }

  forEach(callback: (doc: MockDocumentSnapshot) => void) {
    this.docs.forEach(callback);
  }
}

export class MockCollectionReference {
  type = 'collection' as const;
  collectionName: string;

  constructor(collectionName: string) {
    this.collectionName = collectionName;
  }
}

export class MockDocumentReference {
  type = 'document' as const;
  collectionName: string;
  id: string;

  constructor(collectionName: string, id: string) {
    this.collectionName = collectionName;
    this.id = id;
  }
}

export class MockQuery {
  type = 'query' as const;
  collectionName: string;
  filters: { field: string; op: string; val: any }[] = [];
  orderByField?: string;
  orderByDirection?: 'asc' | 'desc';
  limitVal?: number;

  constructor(collectionName: string) {
    this.collectionName = collectionName;
  }
}

export function collection(_dbOrDoc: any, path: string, ..._pathSegments: string[]): MockCollectionReference {
  return new MockCollectionReference(path);
}

export function doc(dbOrCol: any, path?: string, ...pathSegments: string[]): MockDocumentReference {
  if (dbOrCol && dbOrCol.type === 'collection') {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const randomId = Array.from({ length: 20 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
    return new MockDocumentReference(dbOrCol.collectionName, path || randomId);
  }
  const colName = path || '';
  const id = pathSegments[0] || '';
  return new MockDocumentReference(colName, id);
}

export function query(queryOrCol: any, ...queryConstraints: any[]): MockQuery {
  const collectionName = queryOrCol.collectionName;
  const q = new MockQuery(collectionName);

  if (queryOrCol.type === 'query') {
    q.filters = [...queryOrCol.filters];
    q.orderByField = queryOrCol.orderByField;
    q.orderByDirection = queryOrCol.orderByDirection;
    q.limitVal = queryOrCol.limitVal;
  }

  queryConstraints.forEach((constraint) => {
    if (constraint.type === 'where') {
      q.filters.push({ field: constraint.field, op: constraint.op, val: constraint.val });
    } else if (constraint.type === 'orderBy') {
      q.orderByField = constraint.field;
      q.orderByDirection = constraint.direction;
    } else if (constraint.type === 'limit') {
      q.limitVal = constraint.limitValue;
    }
  });

  return q;
}

export function where(field: string, op: string, val: any) {
  return { type: 'where' as const, field, op, val };
}

export function orderBy(field: string, direction?: 'asc' | 'desc') {
  return { type: 'orderBy' as const, field, direction: direction || 'asc' };
}

export function limit(limitValue: number) {
  return { type: 'limit' as const, limitValue };
}

export function getFirestore() {
  return { type: 'firestore' };
}

// ============================================================================
// L1 (Memory) + L2 (IndexedDB) Intelligent Cache & Delta Sync Engine
// ============================================================================

const CONFIG_COLLECTIONS = new Set([
  'branches',
  'settings',
  'users',
  'chart_of_accounts',
  'onlineSalesEmployees',
  'salesmen',
  'expenseAccountHeads',
]);
const MASTER_COLLECTIONS = new Set(['vendors', 'customers', 'employees']);
const REPORT_HEAVY_COLLECTIONS = new Set([
  'activity_logs',
  'payroll',
  'attendance',
  'employeePurchases',
  'employeeReturns',
  'stock_transfers',
]);

const SYNC_TTL_REALTIME_MS = 2_500;
const SYNC_TTL_MASTER_MS = 4_000;
const SYNC_TTL_CONFIG_MS = 8_000;
const SYNC_TTL_REPORT_HEAVY_MS = 2_500;

function isConfigOrMasterCollection(collectionName: string): boolean {
  return CONFIG_COLLECTIONS.has(collectionName) || MASTER_COLLECTIONS.has(collectionName);
}

function getCollectionTtlMs(collectionName: string): number {
  if (CONFIG_COLLECTIONS.has(collectionName)) return SYNC_TTL_CONFIG_MS; // 8s
  if (MASTER_COLLECTIONS.has(collectionName)) return SYNC_TTL_MASTER_MS; // 4s
  if (REPORT_HEAVY_COLLECTIONS.has(collectionName)) return SYNC_TTL_REPORT_HEAVY_MS; // 2.5s
  return SYNC_TTL_REALTIME_MS; // 2.5s for real-time operational tables (sales, inventory, ledger, ownerTransactions, counters, etc.)
}

// L1 in-memory document store per collection: collectionName -> Map<docId, rawData>
const collectionDocsMap = new Map<string, Map<string, any>>();
// Scopes marked as complete snapshots: `${collectionName}::${scopeId}` -> SyncScopeMeta
const scopeMetaMap = new Map<string, SyncScopeMeta>();
// Highest known server version per collection
const collectionVersionMap = new Map<string, number>();
// Last sync-check timestamp per collection
const collectionLastCheckedMap = new Map<string, number>();
// Exact query cache (for narrowed / limited queries): cacheKey -> entry
interface CachedQueryEntry {
  collection: string;
  docs: Array<{ id: string; data: any }>;
  version: number;
  lastCheckedAt: number;
  filters?: Array<{ field: string; op: string; val: any }>;
  orderByField?: string;
  orderByDirection?: 'asc' | 'desc';
  limitVal?: number;
}
const queryCache = new Map<string, CachedQueryEntry>();
// Individual document cache: `${collectionName}::${id}` -> entry
const docCache = new Map<string, { data: any; exists: boolean; version: number; lastCheckedAt: number }>();

// Deduplication maps for concurrent loads
const hydratedCollections = new Set<string>();
const hydrationPromises = new Map<string, Promise<void>>();
const inFlightQueries = new Map<string, Promise<{ rows: Array<{ id: string; data: any }>; version: number }>>();
const inFlightDocs = new Map<string, Promise<{ data: any; exists: boolean; version: number }>>();
const inFlightDeltas = new Map<string, Promise<boolean>>();
const pendingDeltaTargetVer = new Map<string, number>();
const sessionValidatedCollections = new Set<string>();
let activeMemoryScopeKey = '';
let globalHydrationPromise: Promise<void> | null = null;
let lastSyncCheckOk = true;

interface ActiveListener {
  queryOrCol: any;
  onNext: (snap: any) => void;
  onError?: (err: any) => void;
  emitFromCache: () => Promise<void>;
  refreshIfNeeded: (forceCheck?: boolean) => Promise<void>;
}

const activeListeners = new Set<ActiveListener>();

function getQueryKey(
  collectionName: string,
  filters: any[],
  orderByField?: string,
  orderByDirection?: string,
  limitVal?: number
): string {
  return `${collectionName}::${JSON.stringify(filters || [])}::${orderByField || ''}::${orderByDirection || ''}::${limitVal || ''}`;
}

function getQueryEntryMeta(qKey: string, entry: CachedQueryEntry) {
  if (entry.filters !== undefined) {
    return {
      filters: entry.filters,
      orderByField: entry.orderByField,
      orderByDirection: entry.orderByDirection,
      limitVal: entry.limitVal,
    };
  }
  const parts = qKey.split('::');
  let filters: any[] = [];
  try {
    filters = JSON.parse(parts[1] || '[]');
  } catch {}
  return {
    filters,
    orderByField: parts[2] || undefined,
    orderByDirection: (parts[3] as 'asc' | 'desc') || undefined,
    limitVal: parts[4] ? Number(parts[4]) : undefined,
  };
}

function classifyScope(
  filters: Array<{ field: string; op: string; val: any }>,
  limitVal?: number
): { isFullScopeCandidate: boolean; scopeId: string; scopeFilters: Array<{ field: string; op: string; val: any }> } {
  if (limitVal && limitVal > 0) {
    return { isFullScopeCandidate: false, scopeId: '', scopeFilters: [] };
  }
  if (!filters || filters.length === 0) {
    return { isFullScopeCandidate: true, scopeId: 'ALL', scopeFilters: [] };
  }
  const allowedFields = new Set(['branchId', 'tenantId']);
  const allSimpleBranchOrTenant = filters.every(
    (f) => (f.op === '==' || f.op === '===') && allowedFields.has(f.field) && f.val !== undefined && f.val !== null
  );
  if (!allSimpleBranchOrTenant) {
    return { isFullScopeCandidate: false, scopeId: '', scopeFilters: [] };
  }
  const sorted = [...filters].sort((a, b) => a.field.localeCompare(b.field));
  const scopeId = sorted.map((f) => `${f.field}=${String(f.val)}`).join('|');
  return { isFullScopeCandidate: true, scopeId, scopeFilters: sorted };
}

function findMatchingFullScope(
  collectionName: string,
  filters: Array<{ field: string; op: string; val: any }>
): SyncScopeMeta | null {
  const allScope = scopeMetaMap.get(`${collectionName}::ALL`);
  if (allScope?.isFullScope) return allScope;

  const branchFilter = filters.find((f) => f.field === 'branchId' && (f.op === '==' || f.op === '==='));
  const tenantFilter = filters.find((f) => f.field === 'tenantId' && (f.op === '==' || f.op === '==='));

  if (branchFilter && tenantFilter) {
    const exactBoth = scopeMetaMap.get(
      `${collectionName}::branchId=${String(branchFilter.val)}|tenantId=${String(tenantFilter.val)}`
    );
    if (exactBoth?.isFullScope) return exactBoth;
  }

  if (branchFilter) {
    const branchOnly = scopeMetaMap.get(`${collectionName}::branchId=${String(branchFilter.val)}`);
    if (branchOnly?.isFullScope) return branchOnly;
  }

  if (tenantFilter && !branchFilter) {
    const tenantOnly = scopeMetaMap.get(`${collectionName}::tenantId=${String(tenantFilter.val)}`);
    if (tenantOnly?.isFullScope) return tenantOnly;
  }

  return null;
}

function toComparable(v: any): any {
  if (v && typeof v === 'object') {
    if (typeof v.toMillis === 'function') return v.toMillis();
    if (typeof v.seconds === 'number') return v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1000000);
    if (v instanceof Date) return v.getTime();
  }
  return v;
}

function evaluateQueryAgainstMemory(
  collectionName: string,
  filters: Array<{ field: string; op: string; val: any }>,
  orderByField?: string,
  orderByDirection?: 'asc' | 'desc',
  limitVal?: number
): Array<{ id: string; data: any }> {
  const docMap = collectionDocsMap.get(collectionName);
  if (!docMap) return [];

  const matched: Array<{ id: string; data: any }> = [];
  for (const [id, data] of docMap.entries()) {
    let passes = true;
    for (const f of filters) {
      if (!matchFilter(data, f)) {
        passes = false;
        break;
      }
    }
    if (passes) {
      matched.push({ id, data });
    }
  }

  if (orderByField) {
    matched.sort((a, b) => {
      const valA = toComparable(a.data ? a.data[orderByField] : undefined);
      const valB = toComparable(b.data ? b.data[orderByField] : undefined);
      if (valA === valB) return 0;
      if (valA === undefined || valA === null) return 1;
      if (valB === undefined || valB === null) return -1;
      const comp = valA > valB ? 1 : -1;
      return orderByDirection === 'desc' ? -comp : comp;
    });
  }

  if (limitVal && limitVal > 0) {
    return matched.slice(0, limitVal);
  }

  return matched;
}

function getOrCreateCollectionMap(collectionName: string): Map<string, any> {
  let map = collectionDocsMap.get(collectionName);
  if (!map) {
    map = new Map<string, any>();
    collectionDocsMap.set(collectionName, map);
  }
  return map;
}

async function ensureHydrated(collectionName: string): Promise<void> {
  if (globalHydrationPromise) {
    await globalHydrationPromise;
  }
  if (hydratedCollections.has(collectionName)) return;
  if (hydrationPromises.has(collectionName)) {
    return hydrationPromises.get(collectionName)!;
  }

  const p = (async () => {
    try {
      const bundle = await getCollectionCacheBundle(collectionName);
      const docMap = getOrCreateCollectionMap(collectionName);

      for (const item of bundle.docs) {
        if (item && item.id && !docMap.has(item.id)) {
          docMap.set(item.id, item.data);
        }
        const docKey = `${collectionName}::${item.id}`;
        if (!docCache.has(docKey)) {
          docCache.set(docKey, {
            data: { ...item.data, id: item.id },
            exists: true,
            version: 0,
            lastCheckedAt: 0,
          });
        }
      }

      let hasScopeMeta = collectionVersionMap.has(collectionName);
      let maxVersion = collectionVersionMap.get(collectionName) || 0;
      let maxCheckedAt = collectionLastCheckedMap.get(collectionName) || 0;

      for (const scope of bundle.scopes) {
        const metaKey = `${collectionName}::${scope.scopeId}`;
        if (!scopeMetaMap.has(metaKey)) {
          scopeMetaMap.set(metaKey, scope);
        }
        hasScopeMeta = true;
        if ((scope.version || 0) >= maxVersion) maxVersion = Number(scope.version) || 0;
        if ((scope.lastCheckedAt || 0) > maxCheckedAt) maxCheckedAt = scope.lastCheckedAt;
      }

      if (hasScopeMeta) {
        collectionVersionMap.set(collectionName, maxVersion);
      }
      if (maxCheckedAt > 0) {
        collectionLastCheckedMap.set(collectionName, maxCheckedAt);
      }
    } finally {
      hydratedCollections.add(collectionName);
      hydrationPromises.delete(collectionName);
    }
  })();

  hydrationPromises.set(collectionName, p);
  return p;
}

function buildSnapshotFromRows(collectionName: string, rows: Array<{ id: string; data: any }>): MockQuerySnapshot {
  const docs = rows.map((row) => new MockDocumentSnapshot(row.id, row.data, true, collectionName));
  return new MockQuerySnapshot(docs);
}

// ============================================================================
// Server Fetch + Delta Sync Coordinator
// ============================================================================

async function fetchQueryFromServer(
  queryOrCol: any,
  knownVersion?: number
): Promise<{ rows: Array<{ id: string; data: any }>; version: number; upToDate?: boolean }> {
  const collectionName = queryOrCol.collectionName;
  const filters = queryOrCol.filters || [];
  const orderByField = queryOrCol.orderByField;
  const orderByDirection = queryOrCol.orderByDirection;
  const limitVal = queryOrCol.limitVal;
  const cacheKey = getQueryKey(collectionName, filters, orderByField, orderByDirection, limitVal);

  if (inFlightQueries.has(cacheKey)) {
    return await inFlightQueries.get(cacheKey)!;
  }

  const fetchPromise = (async () => {
    try {
      const response = await apiFetch('/api/db/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          collection: collectionName,
          filters,
          orderByField,
          orderByDirection,
          limitVal,
          withMeta: true,
          ...(knownVersion !== undefined ? { clientVersion: knownVersion } : {}),
        }),
      });

      const nowTs = Date.now();
      let rows: Array<{ id: string; data: any }> = [];
      let version = 0;

      if (response && typeof response === 'object' && !Array.isArray(response)) {
        if (response.upToDate) {
          version = Number(response.version || knownVersion || 0);
          collectionLastCheckedMap.set(collectionName, nowTs);
          collectionVersionMap.set(collectionName, version);
          touchScopesCheckedLocally([{ collection: collectionName, version }]).catch(() => {});
          const existingRows = evaluateQueryAgainstMemory(
            collectionName,
            filters,
            orderByField,
            orderByDirection,
            limitVal
          );
          return { rows: existingRows, version, upToDate: true };
        }
        rows = Array.isArray(response.rows) ? response.rows : [];
        version = Number(response.version || 0);
      } else if (Array.isArray(response)) {
        rows = response;
      }

      const cleanRows = rows.map((r: any) => ({
        id: String(r.id),
        data: sanitizeForLocalCache(collectionName, r.data || {}),
      }));

      // Update L1 memory docs
      const docMap = getOrCreateCollectionMap(collectionName);
      const scopeInfo = classifyScope(filters, limitVal);

      if (scopeInfo.isFullScopeCandidate) {
        const incomingIds = new Set(cleanRows.map((r) => r.id));
        for (const [existingId, existingData] of Array.from(docMap.entries())) {
          if (!incomingIds.has(existingId)) {
            const belongs =
              scopeInfo.scopeId === 'ALL' ||
              scopeInfo.scopeFilters.every((f) => matchFilter(existingData, f));
            if (belongs) {
              docMap.delete(existingId);
              docCache.delete(`${collectionName}::${existingId}`);
            }
          }
        }
      }

      for (const r of cleanRows) {
        docMap.set(r.id, r.data);
        docCache.set(`${collectionName}::${r.id}`, {
          data: { ...r.data, id: r.id },
          exists: true,
          version,
          lastCheckedAt: nowTs,
        });
      }

      collectionLastCheckedMap.set(collectionName, nowTs);
      sessionValidatedCollections.add(collectionName);

      if (scopeInfo.isFullScopeCandidate) {
        const metaKey = `${collectionName}::${scopeInfo.scopeId}`;
        scopeMetaMap.set(metaKey, {
          key: `scope::${metaKey}`,
          collection: collectionName,
          scopeId: scopeInfo.scopeId,
          isFullScope: true,
          version,
          lastCheckedAt: nowTs,
          lastSyncedAt: nowTs,
        });
        saveFullScopeLocally(collectionName, scopeInfo.scopeId, scopeInfo.scopeFilters, cleanRows, version).catch(
          () => {}
        );

        // If another cached branch/full scope for this collection is at an older version,
        // keep collectionVersionMap at that minimum and pull only the missed delta so switching back never shows stale data
        let minOtherScopeVer: number | undefined;
        for (const [k, meta] of scopeMetaMap.entries()) {
          if (meta.collection === collectionName && meta.isFullScope && k !== metaKey && (meta.version || 0) > 0) {
            if (minOtherScopeVer === undefined || meta.version < minOtherScopeVer) {
              minOtherScopeVer = meta.version;
            }
          }
        }
        if (minOtherScopeVer !== undefined && minOtherScopeVer < version) {
          collectionVersionMap.set(collectionName, minOtherScopeVer);
          applyServerDeltaForCollection(collectionName, minOtherScopeVer)
            .then((changed) => {
              if (changed) emitListenersFromCache(collectionName);
            })
            .catch(() => {});
        } else if (version >= (collectionVersionMap.get(collectionName) || 0)) {
          collectionVersionMap.set(collectionName, version);
        }
      } else {
        queryCache.set(cacheKey, {
          collection: collectionName,
          docs: cleanRows,
          version,
          lastCheckedAt: nowTs,
          filters,
          orderByField,
          orderByDirection,
          limitVal,
        });
        saveQueryLocally(collectionName, cacheKey, cleanRows, version).catch(() => {});

        let minScopeVer: number | undefined;
        for (const meta of scopeMetaMap.values()) {
          if (meta.collection === collectionName && meta.isFullScope && (meta.version || 0) > 0) {
            if (minScopeVer === undefined || meta.version < minScopeVer) {
              minScopeVer = meta.version;
            }
          }
        }
        if (minScopeVer !== undefined && minScopeVer < version) {
          collectionVersionMap.set(collectionName, minScopeVer);
        } else if (version >= (collectionVersionMap.get(collectionName) || 0)) {
          collectionVersionMap.set(collectionName, version);
        }
      }

      return { rows: cleanRows, version };
    } finally {
      inFlightQueries.delete(cacheKey);
    }
  })();

  inFlightQueries.set(cacheKey, fetchPromise);
  return await fetchPromise;
}

async function runFullCollectionRefresh(collectionName: string): Promise<void> {
  const refreshedQueryKeys = new Set<string>();
  const scopesForCol = Array.from(scopeMetaMap.values()).filter(
    (s) => s.collection === collectionName && s.isFullScope
  );
  const allScope = scopesForCol.find((s) => s.scopeId === 'ALL');
  const scopesToFetch = allScope ? [allScope] : scopesForCol;

  for (const s of scopesToFetch) {
    const fakeQ = new MockQuery(collectionName);
    if (s.scopeId !== 'ALL') {
      s.scopeId.split('|').forEach((part) => {
        const eqIdx = part.indexOf('=');
        if (eqIdx > 0) {
          fakeQ.filters.push({ field: part.slice(0, eqIdx), op: '==', val: part.slice(eqIdx + 1) });
        }
      });
    }
    await fetchQueryFromServer(fakeQ);
  }

  for (const l of Array.from(activeListeners)) {
    if (l.queryOrCol?.collectionName !== collectionName) continue;
    if (l.queryOrCol?.type === 'document' && l.queryOrCol?.id) {
      await getDocFromServer(collectionName, String(l.queryOrCol.id)).catch(() => {});
    } else if (l.queryOrCol?.type !== 'document') {
      const filters = l.queryOrCol.filters || [];
      if (!findMatchingFullScope(collectionName, filters)) {
        const qk = getQueryKey(
          collectionName,
          filters,
          l.queryOrCol.orderByField,
          l.queryOrCol.orderByDirection,
          l.queryOrCol.limitVal
        );
        refreshedQueryKeys.add(qk);
        await fetchQueryFromServer(l.queryOrCol);
      }
    }
  }

  for (const qKey of Array.from(queryCache.keys())) {
    if (qKey.startsWith(`${collectionName}::`) && !refreshedQueryKeys.has(qKey)) {
      queryCache.delete(qKey);
    }
  }
}

async function applyServerDeltaForCollection(
  collectionName: string,
  sinceVersion: number,
  targetServerVersion?: number
): Promise<boolean> {
  if (typeof targetServerVersion === 'number' && targetServerVersion > 0) {
    const prevTarget = pendingDeltaTargetVer.get(collectionName) || 0;
    if (targetServerVersion > prevTarget) {
      pendingDeltaTargetVer.set(collectionName, targetServerVersion);
    }
  }

  if (inFlightDeltas.has(collectionName)) {
    return await inFlightDeltas.get(collectionName)!;
  }

  const p = (async () => {
    let anyChanged = false;
    let cursorSince = sinceVersion;
    try {
      while (true) {
        const res = await apiFetch('/api/db/delta', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ collection: collectionName, sinceVersion: cursorSince }),
        });

        const nowTs = Date.now();
        const newVersion = Number(res?.version || cursorSince);
        const changes: Array<{ id: string; op: 'upsert' | 'delete'; data?: any }> = Array.isArray(res?.changes)
          ? res.changes
          : [];

        if (res?.fullSyncRequired || newVersion < cursorSince || (newVersion > cursorSince && changes.length === 0)) {
          await runFullCollectionRefresh(collectionName);
          collectionLastCheckedMap.set(collectionName, nowTs);
          collectionVersionMap.set(collectionName, newVersion);
          for (const [k, meta] of scopeMetaMap.entries()) {
            if (meta.collection === collectionName) {
              scopeMetaMap.set(k, { ...meta, version: newVersion, lastCheckedAt: nowTs, lastSyncedAt: nowTs });
            }
          }
          anyChanged = true;
        } else if (changes.length === 0) {
          collectionLastCheckedMap.set(collectionName, nowTs);
          collectionVersionMap.set(collectionName, newVersion);
          touchScopesCheckedLocally([{ collection: collectionName, version: newVersion }]).catch(() => {});
        } else {
          const docMap = getOrCreateCollectionMap(collectionName);
          for (const ch of changes) {
            const cleanId = String(ch.id);
            if (ch.op === 'delete') {
              docMap.delete(cleanId);
              docCache.set(`${collectionName}::${cleanId}`, {
                data: null,
                exists: false,
                version: newVersion,
                lastCheckedAt: nowTs,
              });
            } else {
              const cleanData = sanitizeForLocalCache(collectionName, ch.data || {});
              docMap.set(cleanId, cleanData);
              docCache.set(`${collectionName}::${cleanId}`, {
                data: { ...cleanData, id: cleanId },
                exists: true,
                version: newVersion,
                lastCheckedAt: nowTs,
              });
            }
          }

          for (const [k, meta] of scopeMetaMap.entries()) {
            if (meta.collection === collectionName) {
              scopeMetaMap.set(k, { ...meta, version: newVersion, lastCheckedAt: nowTs, lastSyncedAt: nowTs });
            }
          }

          for (const [qKey, entry] of queryCache.entries()) {
            if (entry.collection === collectionName) {
              const { filters, orderByField, orderByDirection, limitVal } = getQueryEntryMeta(qKey, entry);

              let nextDocs = [...entry.docs];
              for (const ch of changes) {
                const cleanId = String(ch.id);
                nextDocs = nextDocs.filter((d) => String(d.id) !== cleanId);
                if (ch.op === 'upsert') {
                  const cleanData = sanitizeForLocalCache(collectionName, ch.data || {});
                  const passes = filters.every((f) => matchFilter(cleanData, f));
                  if (passes) {
                    nextDocs.push({ id: cleanId, data: cleanData });
                  }
                }
              }

              if (orderByField) {
                nextDocs.sort((a, b) => {
                  const valA = toComparable(a.data ? a.data[orderByField] : undefined);
                  const valB = toComparable(b.data ? b.data[orderByField] : undefined);
                  if (valA === valB) return 0;
                  if (valA === undefined || valA === null) return 1;
                  if (valB === undefined || valB === null) return -1;
                  const comp = valA > valB ? 1 : -1;
                  return orderByDirection === 'desc' ? -comp : comp;
                });
              }
              if (limitVal && limitVal > 0) {
                nextDocs = nextDocs.slice(0, limitVal);
              }

              queryCache.set(qKey, {
                ...entry,
                docs: nextDocs,
                version: newVersion,
                lastCheckedAt: nowTs,
                filters,
                orderByField,
                orderByDirection,
                limitVal,
              });
              saveQueryLocally(collectionName, qKey, nextDocs, newVersion).catch(() => {});
            }
          }

          collectionVersionMap.set(collectionName, newVersion);
          collectionLastCheckedMap.set(collectionName, nowTs);
          applyDeltasLocally(collectionName, changes, newVersion).catch(() => {});
          anyChanged = true;
        }

        const pendingTarget = pendingDeltaTargetVer.get(collectionName) || 0;
        const currentKnownVer = collectionVersionMap.get(collectionName) || newVersion;
        if (pendingTarget > currentKnownVer) {
          cursorSince = currentKnownVer;
          pendingDeltaTargetVer.delete(collectionName);
          continue;
        }
        pendingDeltaTargetVer.delete(collectionName);
        break;
      }

      sessionValidatedCollections.add(collectionName);
      return anyChanged;
    } catch {
      return anyChanged;
    } finally {
      inFlightDeltas.delete(collectionName);
    }
  })();

  inFlightDeltas.set(collectionName, p);
  return await p;
}

// Micro-batched sync-check queue so multiple simultaneous component mounts fire ONE tiny request
const pendingSyncCheckCollections = new Set<string>();
let syncCheckBatchTimer: any = null;
let inFlightSyncCheckCallbacks: Array<(changedCols: Set<string>) => void> = [];
let syncCheckChain: Promise<void> = Promise.resolve();

function enqueueBatchedSyncCheck(collections: string[]): Promise<Set<string>> {
  for (const col of collections) {
    if (col) pendingSyncCheckCollections.add(col);
  }

  return new Promise((resolve) => {
    inFlightSyncCheckCallbacks.push(resolve);
    if (!syncCheckBatchTimer) {
      syncCheckBatchTimer = setTimeout(() => {
        syncCheckBatchTimer = null;
        const callbacks = inFlightSyncCheckCallbacks;
        inFlightSyncCheckCallbacks = [];
        const colsToCheck = Array.from(pendingSyncCheckCollections);
        pendingSyncCheckCollections.clear();

        if (colsToCheck.length === 0) {
          callbacks.forEach((cb) => cb(new Set()));
          return;
        }

        const exec = syncCheckChain.then(async () => {
          const changedSet = await executeBatchedSyncCheck(colsToCheck);
          callbacks.forEach((cb) => cb(changedSet));
        });
        syncCheckChain = exec.catch(() => {});
      }, 50);
    }
  });
}

async function executeBatchedSyncCheck(collections: string[]): Promise<Set<string>> {
  const changedResult = new Set<string>();
  if (!hasMemoryAccessToken()) {
    return changedResult;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    lastSyncCheckOk = false;
    return changedResult;
  }

  const versionsPayload: Record<string, number> = {};
  for (const col of collections) {
    await ensureHydrated(col);
    if (collectionVersionMap.has(col)) {
      let minVer = collectionVersionMap.get(col)!;
      for (const meta of scopeMetaMap.values()) {
        if (meta.collection === col && meta.isFullScope && meta.version > 0 && meta.version < minVer) {
          minVer = meta.version;
        }
      }
      for (const entry of queryCache.values()) {
        if (entry.collection === col && entry.version > 0 && entry.version < minVer) {
          minVer = entry.version;
        }
      }
      versionsPayload[col] = minVer;
    }
  }

  const colKeys = Object.keys(versionsPayload);
  if (colKeys.length === 0) {
    lastSyncCheckOk = true;
    return changedResult;
  }

  const checkStartedAt = Date.now();
  try {
    const res = await apiFetch('/api/db/sync-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ versions: versionsPayload }),
    });

    lastSyncCheckOk = true;
    const serverVersions: Record<string, number> = res?.serverVersions || {};
    const changedList: string[] = Array.isArray(res?.changed) ? res.changed : [];
    const unchangedUpdates: Array<{ collection: string; version?: number }> = [];

    for (const col of colKeys) {
      if (!changedList.includes(col)) {
        collectionLastCheckedMap.set(col, checkStartedAt);
        sessionValidatedCollections.add(col);
        unchangedUpdates.push({ collection: col, version: serverVersions[col] });
      }
    }
    if (unchangedUpdates.length > 0) {
      touchScopesCheckedLocally(unchangedUpdates).catch(() => {});
    }

    if (changedList.length > 0) {
      await Promise.all(
        changedList.map(async (col) => {
          const localVer = versionsPayload[col] || 0;
          const targetVer = Number(serverVersions[col]) || undefined;
          const didChange = await applyServerDeltaForCollection(col, localVer, targetVer);
          if (didChange) {
            changedResult.add(col);
          }
        })
      );
    }
  } catch (err: any) {
    lastSyncCheckOk = false;
    const msg = err?.message || '';
    const isExpectedOfflineOrAuth =
      err?.name === 'AuthSessionError' ||
      msg.includes('Failed to fetch') ||
      msg.includes('Load failed') ||
      msg.includes('NetworkError') ||
      msg.includes('Authentication session');
    if (!isExpectedOfflineOrAuth) {
      console.warn('[Sync] Periodic sync check notice:', msg || err);
    }
  }
  return changedResult;
}

// ============================================================================
// Cache Invalidation & Local Listener Notification
// ============================================================================

export function invalidateCache(collectionName?: string) {
  if (!collectionName) {
    queryCache.clear();
    docCache.clear();
    collectionDocsMap.clear();
    scopeMetaMap.clear();
    collectionVersionMap.clear();
    collectionLastCheckedMap.clear();
    return;
  }
  collectionDocsMap.delete(collectionName);
  collectionVersionMap.delete(collectionName);
  collectionLastCheckedMap.delete(collectionName);
  for (const key of Array.from(scopeMetaMap.keys())) {
    if (key.startsWith(`${collectionName}::`)) scopeMetaMap.delete(key);
  }
  for (const key of Array.from(queryCache.keys())) {
    if (key.startsWith(`${collectionName}::`)) queryCache.delete(key);
  }
  for (const key of Array.from(docCache.keys())) {
    if (key.startsWith(`${collectionName}::`)) docCache.delete(key);
  }
}

function emitListenersFromCache(collectionName?: string) {
  activeListeners.forEach((listener) => {
    const col = listener.queryOrCol?.collectionName;
    if (!collectionName || !col || col === collectionName) {
      listener.emitFromCache().catch(() => {});
    }
  });
}

// Apply surgical write operation to RAM + IndexedDB without reloading the collection
async function applyMutationOpLocally(
  op: 'upsert' | 'delete',
  collectionName: string,
  id: string,
  data?: any,
  merge?: boolean,
  serverSyncVersion?: number,
  prevServerSyncVersion?: number,
  preCommitLocalVersion?: number
): Promise<{ saved: any; hasGap: boolean }> {
  await ensureHydrated(collectionName);
  const nowTs = Date.now();
  const cleanId = String(id);
  const docMap = getOrCreateCollectionMap(collectionName);
  const prevVersion =
    preCommitLocalVersion !== undefined ? preCommitLocalVersion : collectionVersionMap.get(collectionName) || 0;

  // Detect whether another login/client committed changes between our local version and this server write
  const hasGap =
    typeof serverSyncVersion === 'number' &&
    serverSyncVersion > 0 &&
    typeof prevServerSyncVersion === 'number' &&
    prevServerSyncVersion > 0 &&
    prevVersion > 0 &&
    prevServerSyncVersion > prevVersion;

  let finalData: any = null;
  if (op === 'delete') {
    docMap.delete(cleanId);
    docCache.set(`${collectionName}::${cleanId}`, {
      data: null,
      exists: false,
      version: hasGap ? prevVersion : serverSyncVersion || prevVersion,
      lastCheckedAt: nowTs,
    });
    deleteDocLocally(collectionName, cleanId).catch(() => {});
  } else {
    const rawIncoming = stripTimestampsForStorage(data || {});
    const existing =
      docMap.get(cleanId) ||
      docCache.get(`${collectionName}::${cleanId}`)?.data ||
      (await getDocLocally(collectionName, cleanId)) ||
      {};
    finalData = sanitizeForLocalCache(
      collectionName,
      merge ? { ...existing, ...rawIncoming } : rawIncoming
    );
    docMap.set(cleanId, finalData);
    docCache.set(`${collectionName}::${cleanId}`, {
      data: { ...finalData, id: cleanId },
      exists: true,
      version: hasGap ? prevVersion : serverSyncVersion || prevVersion,
      lastCheckedAt: nowTs,
    });
    saveDocLocally(collectionName, cleanId, finalData).catch(() => {});
  }

  // Update any narrowed queryCache entries for this collection in-place
  for (const [qKey, entry] of queryCache.entries()) {
    if (entry.collection === collectionName) {
      const { filters, orderByField, orderByDirection, limitVal } = getQueryEntryMeta(qKey, entry);

      let nextDocs = entry.docs.filter((d) => String(d.id) !== cleanId);
      if (op === 'upsert' && finalData && filters.every((f) => matchFilter(finalData, f))) {
        nextDocs.push({ id: cleanId, data: finalData });
      }
      if (orderByField) {
        nextDocs.sort((a, b) => {
          const valA = toComparable(a.data ? a.data[orderByField] : undefined);
          const valB = toComparable(b.data ? b.data[orderByField] : undefined);
          if (valA === valB) return 0;
          if (valA === undefined || valA === null) return 1;
          if (valB === undefined || valB === null) return -1;
          const comp = valA > valB ? 1 : -1;
          return orderByDirection === 'desc' ? -comp : comp;
        });
      }
      if (limitVal && limitVal > 0) {
        nextDocs = nextDocs.slice(0, limitVal);
      }

      const nextEntryVer = hasGap ? entry.version : serverSyncVersion || entry.version;
      queryCache.set(qKey, {
        ...entry,
        docs: nextDocs,
        version: nextEntryVer,
        lastCheckedAt: nowTs,
      });
      saveQueryLocally(collectionName, qKey, nextDocs, nextEntryVer).catch(() => {});
    }
  }

  // Only advance local collection version if contiguous (no missed writes from other logins)
  if (typeof serverSyncVersion === 'number' && serverSyncVersion > 0 && !hasGap) {
    collectionVersionMap.set(collectionName, serverSyncVersion);
    collectionLastCheckedMap.set(collectionName, nowTs);
    for (const [k, meta] of scopeMetaMap.entries()) {
      if (meta.collection === collectionName) {
        scopeMetaMap.set(k, { ...meta, version: serverSyncVersion, lastCheckedAt: nowTs, lastSyncedAt: nowTs });
      }
    }
    touchScopesCheckedLocally([{ collection: collectionName, version: serverSyncVersion }]).catch(() => {});
  }

  return { saved: finalData, hasGap };
}

function getActiveTenantPrefix(): string {
  return activeMemoryScopeKey ? activeMemoryScopeKey.split('::')[0] : '';
}

let broadcastChannel: BroadcastChannel | null = null;
if (typeof window !== 'undefined' && window.BroadcastChannel) {
  broadcastChannel = new BroadcastChannel('db-mutation-channel');
  broadcastChannel.onmessage = async (event) => {
    const payload = event.data;
    const myTenant = getActiveTenantPrefix();
    if (payload?.scopeTenant && myTenant && payload.scopeTenant !== myTenant) {
      return;
    }

    if (payload?.type === 'ops' && Array.isArray(payload.ops)) {
      const touched = new Set<string>();
      const gapped = new Set<string>();
      const preVersions = new Map<string, number>();

      for (const item of payload.ops) {
        await ensureHydrated(item.collectionName);
        if (!preVersions.has(item.collectionName)) {
          preVersions.set(item.collectionName, collectionVersionMap.get(item.collectionName) || 0);
        }
        touched.add(item.collectionName);
        const { hasGap } = await applyMutationOpLocally(
          item.op,
          item.collectionName,
          item.id,
          item.data,
          item.merge,
          item.syncVersion,
          item.prevSyncVersion,
          preVersions.get(item.collectionName)
        );
        if (hasGap) gapped.add(item.collectionName);
      }
      touched.forEach((col) => emitListenersFromCache(col));
      if (gapped.size > 0) {
        enqueueBatchedSyncCheck(Array.from(gapped))
          .then((changed) => changed.forEach((c) => emitListenersFromCache(c)))
          .catch(() => {});
      }
      return;
    }

    const col = payload?.collectionName;
    if (col) {
      const localVer = collectionVersionMap.get(col);
      if (localVer !== undefined) {
        await applyServerDeltaForCollection(col, localVer);
      }
      emitListenersFromCache(col);
    }
  };
}

export function notifyListeners(collectionName?: string) {
  emitListenersFromCache(collectionName);
  if (broadcastChannel && collectionName) {
    broadcastChannel.postMessage({ collectionName, scopeTenant: getActiveTenantPrefix() });
  }
}

// ============================================================================
// Public Query & Document Read APIs (Cache-First + Delta Revalidation)
// ============================================================================

export async function getDocs(queryOrCol: any): Promise<MockQuerySnapshot> {
  const collectionName = queryOrCol.collectionName;
  const filters = queryOrCol.filters || [];
  const orderByField = queryOrCol.orderByField;
  const orderByDirection = queryOrCol.orderByDirection;
  const limitVal = queryOrCol.limitVal;
  const cacheKey = getQueryKey(collectionName, filters, orderByField, orderByDirection, limitVal);
  const now = Date.now();
  const ttl = getCollectionTtlMs(collectionName);

  await ensureHydrated(collectionName);

  // 1. Check if a complete scope already covers this query locally (e.g. 'ALL' or 'branchId=X')
  const matchingFullScope = findMatchingFullScope(collectionName, filters);
  if (matchingFullScope) {
    const lastChecked = Math.max(
      matchingFullScope.lastCheckedAt || 0,
      collectionLastCheckedMap.get(collectionName) || 0
    );
    const needsSessionValidation = !sessionValidatedCollections.has(collectionName);
    if ((needsSessionValidation || now - lastChecked >= ttl) && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
      await enqueueBatchedSyncCheck([collectionName]);
    }
    const rows = evaluateQueryAgainstMemory(collectionName, filters, orderByField, orderByDirection, limitVal);
    return buildSnapshotFromRows(collectionName, rows);
  }

  // 2. Check narrowed queryCache in L1 RAM or L2 IndexedDB
  let cachedQuery = queryCache.get(cacheKey);
  if (!cachedQuery) {
    const idbEntry = await getQueryCacheEntry(cacheKey);
    const knownColVersion = collectionVersionMap.get(collectionName) || 0;
    const entryVersion = Number(idbEntry?.version ?? 0);
    if (idbEntry && Array.isArray(idbEntry.docs) && (!collectionVersionMap.has(collectionName) || entryVersion >= knownColVersion)) {
      cachedQuery = {
        collection: collectionName,
        docs: idbEntry.docs,
        version: entryVersion || knownColVersion,
        lastCheckedAt: idbEntry.timestamp || 0,
        filters,
        orderByField,
        orderByDirection,
        limitVal,
      };
      queryCache.set(cacheKey, cachedQuery);
      if (!collectionVersionMap.has(collectionName) || cachedQuery.version > knownColVersion) {
        collectionVersionMap.set(collectionName, cachedQuery.version);
      }
      if (cachedQuery.lastCheckedAt > (collectionLastCheckedMap.get(collectionName) || 0)) {
        collectionLastCheckedMap.set(collectionName, cachedQuery.lastCheckedAt);
      }
    }
  }

  if (cachedQuery) {
    const lastChecked = Math.max(
      cachedQuery.lastCheckedAt || 0,
      collectionLastCheckedMap.get(collectionName) || 0
    );
    const needsSessionValidation = !sessionValidatedCollections.has(collectionName);
    if (!needsSessionValidation && now - lastChecked < ttl) {
      return buildSnapshotFromRows(collectionName, cachedQuery.docs);
    }
    // Stale or first check this session: validate cheaply via batched sync-check (only fetches delta if version changed)
    await enqueueBatchedSyncCheck([collectionName]);
    const refreshed = queryCache.get(cacheKey) || cachedQuery;
    return buildSnapshotFromRows(collectionName, refreshed.docs);
  }

  // 3. First time fetching this scope/query -> download once from server
  try {
    const result = await fetchQueryFromServer(queryOrCol);
    return buildSnapshotFromRows(collectionName, result.rows);
  } catch (err: any) {
    const isExpectedAuthOrRateLimit =
      err?.name === 'AuthSessionError' ||
      err?.message?.includes('Authentication session') ||
      err?.message?.includes('__cookie_check') ||
      err?.message?.includes('429') ||
      err?.message === 'Failed to fetch' ||
      err?.message === 'Load failed' ||
      err?.message?.includes('cookie is missing');

    if (!isExpectedAuthOrRateLimit) {
      console.warn(`[Firestore] Query notice for collection "${collectionName}":`, err?.message || err);
    }

    // Fallback to any local docs available in IndexedDB/Memory
    const fallbackRows = evaluateQueryAgainstMemory(collectionName, filters, orderByField, orderByDirection, limitVal);
    if (fallbackRows.length > 0) {
      return buildSnapshotFromRows(collectionName, fallbackRows);
    }
    throw err;
  }
}

export async function getDocsFromCache(queryRef: any): Promise<MockQuerySnapshot> {
  const collectionName = queryRef.collectionName;
  const filters = queryRef.filters || [];
  const orderByField = queryRef.orderByField;
  const orderByDirection = queryRef.orderByDirection;
  const limitVal = queryRef.limitVal;
  const cacheKey = getQueryKey(collectionName, filters, orderByField, orderByDirection, limitVal);

  await ensureHydrated(collectionName);

  if (findMatchingFullScope(collectionName, filters)) {
    const rows = evaluateQueryAgainstMemory(collectionName, filters, orderByField, orderByDirection, limitVal);
    return buildSnapshotFromRows(collectionName, rows);
  }

  const cached = queryCache.get(cacheKey) || (await getQueryCacheEntry(cacheKey));
  if (cached && Array.isArray(cached.docs)) {
    return buildSnapshotFromRows(collectionName, cached.docs);
  }

  const rows = evaluateQueryAgainstMemory(collectionName, filters, orderByField, orderByDirection, limitVal);
  if (rows.length > 0) {
    return buildSnapshotFromRows(collectionName, rows);
  }

  return await getDocs(queryRef);
}

export async function getDoc(docRef: any): Promise<MockDocumentSnapshot> {
  const collectionName = docRef.collectionName;
  const id = String(docRef.id || '');
  const cacheKey = `${collectionName}::${id}`;
  const now = Date.now();
  const ttl = getCollectionTtlMs(collectionName);

  await ensureHydrated(collectionName);

  const cachedDoc = docCache.get(cacheKey);
  if (cachedDoc) {
    const lastChecked = Math.max(
      cachedDoc.lastCheckedAt || 0,
      collectionLastCheckedMap.get(collectionName) || 0
    );
    if (now - lastChecked < ttl) {
      return new MockDocumentSnapshot(id, cachedDoc.data, cachedDoc.exists, collectionName);
    }
    if (collectionVersionMap.has(collectionName)) {
      await enqueueBatchedSyncCheck([collectionName]);
      const refreshed = docCache.get(cacheKey);
      if (refreshed) {
        return new MockDocumentSnapshot(id, refreshed.data, refreshed.exists, collectionName);
      }
    }
  }

  const localData = await getDocLocally(collectionName, id);
  if (localData && collectionVersionMap.has(collectionName)) {
    const lastChecked = collectionLastCheckedMap.get(collectionName) || 0;
    if (now - lastChecked >= ttl) {
      await enqueueBatchedSyncCheck([collectionName]);
      const refreshed = docCache.get(cacheKey);
      if (refreshed) {
        return new MockDocumentSnapshot(id, refreshed.data, refreshed.exists, collectionName);
      }
    }
    return new MockDocumentSnapshot(id, localData, true, collectionName);
  }

  try {
    const res = await getDocFromServer(collectionName, id);
    if (!res.exists || !res.data) {
      return new MockDocumentSnapshot(id, null, false, collectionName);
    }
    return new MockDocumentSnapshot(id, res.data, true, collectionName);
  } catch (err: any) {
    if (localData) {
      return new MockDocumentSnapshot(id, localData, true, collectionName);
    }
    const isExpectedAuthOrRateLimit =
      err?.name === 'AuthSessionError' ||
      err?.message?.includes('Authentication session') ||
      err?.message?.includes('__cookie_check') ||
      err?.message?.includes('429') ||
      err?.message === 'Failed to fetch' ||
      err?.message?.includes('cookie is missing');

    if (!isExpectedAuthOrRateLimit) {
      console.warn(`[Firestore] Doc notice for "${id}" in "${collectionName}":`, err?.message || err);
    }
    throw err;
  }
}

async function getDocFromServer(
  collectionName: string,
  id: string
): Promise<{ data: any; exists: boolean; version: number }> {
  const cacheKey = `${collectionName}::${id}`;
  if (inFlightDocs.has(cacheKey)) {
    return await inFlightDocs.get(cacheKey)!;
  }

  const fetchPromise = (async () => {
    try {
      const result = await apiFetch('/api/db/get', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: collectionName, id, withMeta: true }),
      });
      const nowTs = Date.now();
      const rawData = result?.data ? sanitizeForLocalCache(collectionName, result.data) : null;
      const version = Number(result?.version || collectionVersionMap.get(collectionName) || 0);
      const exists = Boolean(rawData);

      docCache.set(cacheKey, { data: rawData, exists, version, lastCheckedAt: nowTs });
      if (rawData) {
        getOrCreateCollectionMap(collectionName).set(String(id), rawData);
        saveDocLocally(collectionName, String(id), rawData).catch(() => {});
      }
      if (!collectionVersionMap.has(collectionName)) {
        collectionVersionMap.set(collectionName, version);
      } else if (version > (collectionVersionMap.get(collectionName) || 0)) {
        let hasOlderFullScope = false;
        for (const meta of scopeMetaMap.values()) {
          if (meta.collection === collectionName && meta.isFullScope && meta.version > 0 && meta.version < version) {
            hasOlderFullScope = true;
            break;
          }
        }
        if (!hasOlderFullScope) {
          collectionVersionMap.set(collectionName, version);
        }
      }
      collectionLastCheckedMap.set(collectionName, nowTs);
      return { data: rawData, exists, version };
    } catch (err: any) {
      if (err.message && err.message.includes('status 404')) {
        const nowTs = Date.now();
        const cachedVer = collectionVersionMap.get(collectionName) || 0;
        docCache.set(cacheKey, { data: null, exists: false, version: cachedVer, lastCheckedAt: nowTs });
        if (!collectionVersionMap.has(collectionName)) {
          collectionVersionMap.set(collectionName, 0);
        }
        collectionLastCheckedMap.set(collectionName, nowTs);
        return { data: null, exists: false, version: cachedVer };
      }
      throw err;
    } finally {
      inFlightDocs.delete(cacheKey);
    }
  })();

  inFlightDocs.set(cacheKey, fetchPromise);
  return await fetchPromise;
}

// ============================================================================
// Write Operations (Surgical Cache Update — Zero Full-Table Reload!)
// ============================================================================

export async function addDoc(colRef: any, data: any): Promise<MockDocumentReference> {
  const collectionName = colRef.collectionName;
  const serialized = stripTimestampsForStorage(data);
  try {
    const result = await apiFetch('/api/db/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ collection: collectionName, data: serialized }),
    });
    const id = String(result.id);
    const syncVersion = typeof result.syncVersion === 'number' ? result.syncVersion : undefined;
    const prevSyncVersion = typeof result.prevSyncVersion === 'number' ? result.prevSyncVersion : undefined;
    const { saved, hasGap } = await applyMutationOpLocally(
      'upsert',
      collectionName,
      id,
      { ...serialized, id },
      false,
      syncVersion,
      prevSyncVersion
    );
    emitListenersFromCache(collectionName);
    if (hasGap) {
      enqueueBatchedSyncCheck([collectionName])
        .then((changed) => changed.forEach((c) => emitListenersFromCache(c)))
        .catch(() => {});
    }
    if (broadcastChannel) {
      broadcastChannel.postMessage({
        type: 'ops',
        scopeTenant: getActiveTenantPrefix(),
        ops: [{ op: 'upsert', collectionName, id, data: saved, merge: false, syncVersion, prevSyncVersion }],
      });
    }
    return new MockDocumentReference(collectionName, id);
  } catch (err) {
    console.error('Add doc failed:', err);
    throw err;
  }
}

export async function setDoc(docRef: any, data: any, options?: { merge?: boolean }): Promise<void> {
  const collectionName = docRef.collectionName;
  const id = String(docRef.id);
  const serialized = stripTimestampsForStorage(data);
  try {
    const result = await apiFetch('/api/db/set', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        collection: collectionName,
        id,
        data: serialized,
        merge: options?.merge,
      }),
    });
    const syncVersion = typeof result?.syncVersion === 'number' ? result.syncVersion : undefined;
    const prevSyncVersion = typeof result?.prevSyncVersion === 'number' ? result.prevSyncVersion : undefined;
    const { saved, hasGap } = await applyMutationOpLocally(
      'upsert',
      collectionName,
      id,
      serialized,
      Boolean(options?.merge),
      syncVersion,
      prevSyncVersion
    );
    emitListenersFromCache(collectionName);
    if (hasGap) {
      enqueueBatchedSyncCheck([collectionName])
        .then((changed) => changed.forEach((c) => emitListenersFromCache(c)))
        .catch(() => {});
    }
    if (broadcastChannel) {
      broadcastChannel.postMessage({
        type: 'ops',
        scopeTenant: getActiveTenantPrefix(),
        ops: [{ op: 'upsert', collectionName, id, data: saved, merge: Boolean(options?.merge), syncVersion, prevSyncVersion }],
      });
    }
  } catch (err) {
    console.error('Set doc failed:', err);
    throw err;
  }
}

export async function updateDoc(docRef: any, data: any): Promise<void> {
  const collectionName = docRef.collectionName;
  const id = String(docRef.id);
  const serialized = stripTimestampsForStorage(data);
  try {
    const result = await apiFetch('/api/db/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ collection: collectionName, id, data: serialized }),
    });
    const syncVersion = typeof result?.syncVersion === 'number' ? result.syncVersion : undefined;
    const prevSyncVersion = typeof result?.prevSyncVersion === 'number' ? result.prevSyncVersion : undefined;
    const { saved, hasGap } = await applyMutationOpLocally(
      'upsert',
      collectionName,
      id,
      serialized,
      true,
      syncVersion,
      prevSyncVersion
    );
    emitListenersFromCache(collectionName);
    if (hasGap) {
      enqueueBatchedSyncCheck([collectionName])
        .then((changed) => changed.forEach((c) => emitListenersFromCache(c)))
        .catch(() => {});
    }
    if (broadcastChannel) {
      broadcastChannel.postMessage({
        type: 'ops',
        scopeTenant: getActiveTenantPrefix(),
        ops: [{ op: 'upsert', collectionName, id, data: saved, merge: true, syncVersion, prevSyncVersion }],
      });
    }
  } catch (err) {
    console.error('Update doc failed:', err);
    throw err;
  }
}

export async function deleteDoc(docRef: any): Promise<void> {
  const collectionName = docRef.collectionName;
  const id = String(docRef.id);
  try {
    const result = await apiFetch('/api/db/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ collection: collectionName, id }),
    });
    const syncVersion = typeof result?.syncVersion === 'number' ? result.syncVersion : undefined;
    const prevSyncVersion = typeof result?.prevSyncVersion === 'number' ? result.prevSyncVersion : undefined;
    const { hasGap } = await applyMutationOpLocally(
      'delete',
      collectionName,
      id,
      null,
      false,
      syncVersion,
      prevSyncVersion
    );
    emitListenersFromCache(collectionName);
    if (hasGap) {
      enqueueBatchedSyncCheck([collectionName])
        .then((changed) => changed.forEach((c) => emitListenersFromCache(c)))
        .catch(() => {});
    }
    if (broadcastChannel) {
      broadcastChannel.postMessage({
        type: 'ops',
        scopeTenant: getActiveTenantPrefix(),
        ops: [{ op: 'delete', collectionName, id, syncVersion, prevSyncVersion }],
      });
    }
  } catch (err) {
    console.error('Delete doc failed:', err);
    throw err;
  }
}

// ============================================================================
// Adaptive Visibility-Aware Global Sync Coordinator (SSE + ~100-byte Sync Checks)
// ============================================================================

let globalCoordinatorStarted = false;
let lastFocusSyncAt = 0;
let lastUserActivityAt = typeof Date !== 'undefined' ? Date.now() : 0;
let lastIdleSyncAt = 0;
let lastSseActivityAt = 0;
let realtimeEventSource: EventSource | null = null;
let sseUnsupported = false;
let sseRetryTimer: any = null;
let sseConnecting = false;

function disconnectRealtimeEvents() {
  if (sseRetryTimer) {
    clearTimeout(sseRetryTimer);
    sseRetryTimer = null;
  }
  if (realtimeEventSource) {
    try {
      realtimeEventSource.close();
    } catch {}
    realtimeEventSource = null;
  }
}

async function connectRealtimeEvents() {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
  if (sseUnsupported || sseConnecting) return;
  if (!hasMemoryAccessToken()) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (activeListeners.size === 0) return;

  if (realtimeEventSource) {
    const isClosed = realtimeEventSource.readyState === 2;
    const isStaleZombie = lastSseActivityAt > 0 && Date.now() - lastSseActivityAt > 40_000;
    if (!isClosed && !isStaleZombie) {
      return;
    }
    disconnectRealtimeEvents();
  }

  sseConnecting = true;
  try {
    const ticketRes = await apiFetch('/api/auth/sse-ticket', { method: 'POST' }, 0);
    const ticket = ticketRes?.ticket;
    if (!ticket || !hasMemoryAccessToken() || activeListeners.size === 0) {
      return;
    }
    const url = getApiUrl(`/api/db/events?ticket=${encodeURIComponent(ticket)}`);
    lastSseActivityAt = Date.now();
    const es = new EventSource(url, { withCredentials: true });
    realtimeEventSource = es;

    es.addEventListener('connected', () => {
      lastSseActivityAt = Date.now();
    });

    es.addEventListener('ping', () => {
      lastSseActivityAt = Date.now();
    });

    es.addEventListener('unsupported', () => {
      sseUnsupported = true;
      disconnectRealtimeEvents();
    });

    es.addEventListener('sync', (evt: MessageEvent) => {
      lastSseActivityAt = Date.now();
      if (!evt.data) return;
      let serverVersions: Record<string, number> = {};
      try {
        serverVersions = JSON.parse(evt.data);
      } catch {
        return;
      }

      const activeCols = new Set<string>();
      activeListeners.forEach((listener) => {
        const col = listener.queryOrCol?.collectionName;
        if (col) activeCols.add(col);
      });

      const uncachedCols = new Set<string>();
      for (const [col, verRaw] of Object.entries(serverVersions)) {
        if (!activeCols.has(col)) continue;
        const serverVer = Number(verRaw) || 0;
        if (!collectionVersionMap.has(col)) {
          uncachedCols.add(col);
          continue;
        }
        const localVer = collectionVersionMap.get(col) || 0;
        if (serverVer > localVer) {
          applyServerDeltaForCollection(col, localVer, serverVer)
            .then((didChange) => {
              if (didChange) emitListenersFromCache(col);
            })
            .catch(() => {});
        }
      }

      if (uncachedCols.size > 0) {
        activeListeners.forEach((listener) => {
          const col = listener.queryOrCol?.collectionName;
          if (col && uncachedCols.has(col)) {
            listener.refreshIfNeeded(true).catch(() => {});
          }
        });
      }
    });

    es.onerror = () => {
      // On serverless deployments or proxy/iOS drops, reconnect gently after a short cooldown if not disabled
      disconnectRealtimeEvents();
      if (!sseUnsupported && typeof document !== 'undefined' && !document.hidden && activeListeners.size > 0) {
        sseRetryTimer = setTimeout(() => {
          sseRetryTimer = null;
          connectRealtimeEvents();
        }, 5_000);
      }
    };
  } catch {
    // Retry gently when transient network/session issues happen
  } finally {
    sseConnecting = false;
  }
}

export async function forceSyncActiveCollections(): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const cols = new Set<string>();
  const uncachedListeners: ActiveListener[] = [];
  activeListeners.forEach((listener) => {
    const col = listener.queryOrCol?.collectionName;
    if (!col) return;
    if (collectionVersionMap.has(col)) {
      cols.add(col);
    } else {
      uncachedListeners.push(listener);
    }
  });
  if (cols.size > 0) {
    const changedCols = await enqueueBatchedSyncCheck(Array.from(cols));
    changedCols.forEach((col) => emitListenersFromCache(col));
  }
  for (const listener of uncachedListeners) {
    listener.refreshIfNeeded(true).catch(() => {});
  }
}

function startGlobalSyncCoordinator() {
  if (globalCoordinatorStarted || typeof window === 'undefined') return;
  globalCoordinatorStarted = true;
  lastUserActivityAt = Date.now();

  import('./offlineSync')
    .then(({ registerServerRefreshHandler }) => {
      registerServerRefreshHandler(forceSyncActiveCollections);
    })
    .catch(() => {});

  const markActivity = () => {
    const now = Date.now();
    if (now - lastUserActivityAt > 1000) {
      lastUserActivityAt = now;
    }
  };
  window.addEventListener('pointerdown', markActivity, { passive: true });
  window.addEventListener('keydown', markActivity, { passive: true });
  window.addEventListener('touchstart', markActivity, { passive: true });
  window.addEventListener('scroll', markActivity, { passive: true });

  const runPeriodicCheck = async (options?: { forceAllActive?: boolean; minFocusElapsedMs?: number }) => {
    if (activeListeners.size === 0) return;
    if (!hasMemoryAccessToken()) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    const now = Date.now();
    if (options?.minFocusElapsedMs) {
      if (now - lastFocusSyncAt < options.minFocusElapsedMs) return;
    } else if (!options?.forceAllActive) {
      // Adaptive backoff when tab is visible but untouched for >5 minutes (every 4s instead of 2.5s)
      const isIdle = now - lastUserActivityAt > 300_000;
      if (isIdle && now - lastIdleSyncAt < 4_000) {
        return;
      }
      if (isIdle) {
        lastIdleSyncAt = now;
      }
    }

    // Ensure SSE stays alive or heals after silent WebKit TCP suspension
    connectRealtimeEvents();

    const colsToCheck = new Set<string>();
    const uncachedCols = new Set<string>();

    activeListeners.forEach((listener) => {
      const col = listener.queryOrCol?.collectionName;
      if (!col) return;
      if (!collectionVersionMap.has(col)) {
        uncachedCols.add(col);
        return;
      }
      if (options?.forceAllActive) {
        colsToCheck.add(col);
        return;
      }
      const lastChecked = collectionLastCheckedMap.get(col) || 0;
      const ttl = getCollectionTtlMs(col);
      // Subtract 400ms tolerance so network latency never skips an entire periodic tick
      if (now - lastChecked >= Math.max(1_000, ttl - 400)) {
        colsToCheck.add(col);
      }
    });

    if (colsToCheck.size > 0) {
      const changedCols = await enqueueBatchedSyncCheck(Array.from(colsToCheck));
      if (options?.minFocusElapsedMs && lastSyncCheckOk) {
        lastFocusSyncAt = Date.now();
      }
      changedCols.forEach((col) => emitListenersFromCache(col));
    } else if (options?.minFocusElapsedMs) {
      lastFocusSyncAt = Date.now();
    }

    if (uncachedCols.size > 0) {
      activeListeners.forEach((listener) => {
        const col = listener.queryOrCol?.collectionName;
        if (col && uncachedCols.has(col)) {
          listener.refreshIfNeeded(true).catch(() => {});
        }
      });
    }
  };

  // Real-time 2.5-second tick for visible active tabs (paused when hidden, 4s when idle; ~100 bytes per check)
  setInterval(() => {
    runPeriodicCheck();
  }, 2_500);

  connectRealtimeEvents();

  const onVisibilityOrFocus = () => {
    if (typeof document !== 'undefined' && document.hidden) {
      disconnectRealtimeEvents();
      return;
    }
    if (typeof document !== 'undefined' && !document.hidden) {
      lastUserActivityAt = Date.now();
      connectRealtimeEvents();
      runPeriodicCheck({ forceAllActive: true, minFocusElapsedMs: 400 });
    }
  };

  window.addEventListener('focus', onVisibilityOrFocus);
  window.addEventListener('pageshow', onVisibilityOrFocus);
  document.addEventListener('visibilitychange', onVisibilityOrFocus);
  window.addEventListener('online', () => {
    lastUserActivityAt = Date.now();
    connectRealtimeEvents();
    runPeriodicCheck({ forceAllActive: true, minFocusElapsedMs: 400 });
  });

  registerTokenReadyListener(() => {
    if (activeListeners.size > 0) {
      connectRealtimeEvents();
      forceSyncActiveCollections().catch(() => {});
    }
  });
}

// ============================================================================
// Event-Driven Cache-First onSnapshot (Instant UI + Stale-While-Revalidate)
// ============================================================================

export function onSnapshot(queryOrCol: any, onNext: (snapshot: any) => void, onError?: (error: any) => void) {
  startGlobalSyncCoordinator();

  let active = true;
  let hasEmitted = false;
  let generation = 0;
  const isDoc = queryOrCol?.type === 'document';
  const collectionName = queryOrCol?.collectionName;

  const buildLocalSnapshot = async (): Promise<{ snap: any; hasCache: boolean }> => {
    await ensureHydrated(collectionName);

    if (isDoc) {
      const id = String(queryOrCol.id || '');
      const cacheKey = `${collectionName}::${id}`;
      const cached = docCache.get(cacheKey);
      if (cached) {
        return { snap: new MockDocumentSnapshot(id, cached.data, cached.exists, collectionName), hasCache: true };
      }
      const localData = await getDocLocally(collectionName, id);
      if (localData) {
        docCache.set(cacheKey, {
          data: localData,
          exists: true,
          version: collectionVersionMap.get(collectionName) || 0,
          lastCheckedAt: collectionLastCheckedMap.get(collectionName) || 0,
        });
        return { snap: new MockDocumentSnapshot(id, localData, true, collectionName), hasCache: true };
      }
      return { snap: null, hasCache: false };
    }

    const filters = queryOrCol.filters || [];
    const orderByField = queryOrCol.orderByField;
    const orderByDirection = queryOrCol.orderByDirection;
    const limitVal = queryOrCol.limitVal;

    if (findMatchingFullScope(collectionName, filters)) {
      const rows = evaluateQueryAgainstMemory(collectionName, filters, orderByField, orderByDirection, limitVal);
      return { snap: buildSnapshotFromRows(collectionName, rows), hasCache: true };
    }

    const cacheKey = getQueryKey(collectionName, filters, orderByField, orderByDirection, limitVal);
    let cachedQuery = queryCache.get(cacheKey);
    if (!cachedQuery) {
      const idbEntry = await getQueryCacheEntry(cacheKey);
      const knownColVersion = collectionVersionMap.get(collectionName) || 0;
      const entryVersion = Number(idbEntry?.version ?? 0);
      if (idbEntry && Array.isArray(idbEntry.docs) && (!collectionVersionMap.has(collectionName) || entryVersion >= knownColVersion)) {
        cachedQuery = {
          collection: collectionName,
          docs: idbEntry.docs,
          version: entryVersion || knownColVersion,
          lastCheckedAt: idbEntry.timestamp || 0,
          filters,
          orderByField,
          orderByDirection,
          limitVal,
        };
        queryCache.set(cacheKey, cachedQuery);
        if (!collectionVersionMap.has(collectionName) || cachedQuery.version > knownColVersion) {
          collectionVersionMap.set(collectionName, cachedQuery.version);
        }
        if (cachedQuery.lastCheckedAt > (collectionLastCheckedMap.get(collectionName) || 0)) {
          collectionLastCheckedMap.set(collectionName, cachedQuery.lastCheckedAt);
        }
      }
    }

    if (cachedQuery) {
      return { snap: buildSnapshotFromRows(collectionName, cachedQuery.docs), hasCache: true };
    }

    return { snap: null, hasCache: false };
  };

  const emitFromCache = async () => {
    if (!active) return;
    generation++;
    const thisGen = generation;
    try {
      const { snap, hasCache } = await buildLocalSnapshot();
      if (active && thisGen === generation && hasCache && snap) {
        hasEmitted = true;
        onNext(snap);
      }
    } catch {
      // Ignore transient local read error
    }
  };

  const refreshIfNeeded = async (forceCheck = false) => {
    if (!active) return;
    if (typeof document !== 'undefined' && document.hidden && hasEmitted) return;

    generation++;
    const thisGen = generation;

    try {
      const { snap: localSnap, hasCache } = await buildLocalSnapshot();

      // Step 1: Immediately serve cached snapshot to UI if available
      if (hasCache && localSnap && active) {
        hasEmitted = true;
        onNext(localSnap);
      }

      const now = Date.now();
      const ttl = getCollectionTtlMs(collectionName);
      const mountCheckThreshold = isConfigOrMasterCollection(collectionName) ? Math.min(ttl, 10_000) : 2_000;
      const lastChecked = collectionLastCheckedMap.get(collectionName) || 0;
      const needsSessionValidation = !sessionValidatedCollections.has(collectionName);

      // Step 2: Skip server check only if validated within the tight mount window
      if (hasCache && !forceCheck && !needsSessionValidation && now - lastChecked < mountCheckThreshold) {
        return;
      }

      // Step 3: If cached & we have a known version -> check tiny /api/db/sync-check (~100 bytes)
      if (hasCache && collectionVersionMap.has(collectionName)) {
        const changedCols = await enqueueBatchedSyncCheck([collectionName]);
        if (!active) return;
        if (changedCols.has(collectionName)) {
          const { snap: updatedSnap, hasCache: stillHas } = await buildLocalSnapshot();
          if (active && stillHas && updatedSnap) {
            hasEmitted = true;
            onNext(updatedSnap);
          }
        }
        return;
      }

      // Step 4: First time fetching this collection/doc (cache miss)
      const freshSnap = isDoc ? await getDoc(queryOrCol) : await getDocs(queryOrCol);
      if (active && thisGen === generation) {
        hasEmitted = true;
        onNext(freshSnap);
      }
    } catch (e: any) {
      if (active && thisGen === generation && onError && !hasEmitted) {
        const isExpectedAuthOrRateLimit =
          e?.name === 'AuthSessionError' ||
          e?.message?.includes('Authentication session') ||
          e?.message?.includes('__cookie_check') ||
          e?.message?.includes('429') ||
          e?.message === 'Failed to fetch' ||
          e?.message === 'Load failed' ||
          e?.message?.includes('cookie is missing');
        if (!isExpectedAuthOrRateLimit) {
          onError(e);
        }
      }
    }
  };

  const listenerItem: ActiveListener = {
    queryOrCol,
    onNext,
    onError,
    emitFromCache,
    refreshIfNeeded,
  };
  activeListeners.add(listenerItem);
  connectRealtimeEvents();

  // Initial cache-first load + background validation only if stale/missing
  refreshIfNeeded(false);

  return () => {
    active = false;
    activeListeners.delete(listenerItem);
  };
}

// ============================================================================
// Transactions & Write Batches (Surgical Local Apply — Zero Reload!)
// ============================================================================

class MockTransaction {
  private writes: { type: 'set' | 'update' | 'delete'; collection: string; id: string; data?: any; merge?: boolean }[] = [];

  async get(docRef: any) {
    const colName = docRef.collectionName;
    const id = String(docRef.id);
    await ensureHydrated(colName);

    let data: any = null;
    const docMap = collectionDocsMap.get(colName);
    if (docMap?.has(id)) {
      data = docMap.get(id);
    }
    if (!data) {
      const cached = docCache.get(`${colName}::${id}`);
      if (cached && cached.exists) data = cached.data;
    }
    if (!data) {
      data = await getDocLocally(colName, id);
    }
    if (!data) {
      try {
        const res = await getDocFromServer(colName, id);
        data = res.exists ? res.data : null;
      } catch {}
    }
    return new MockDocumentSnapshot(id, data, !!data, colName);
  }

  set(docRef: any, data: any, options?: { merge?: boolean }) {
    this.writes.push({
      type: 'set',
      collection: docRef.collectionName,
      id: String(docRef.id),
      data: stripTimestampsForStorage(data),
      merge: options?.merge,
    });
  }

  update(docRef: any, data: any) {
    this.writes.push({
      type: 'update',
      collection: docRef.collectionName,
      id: String(docRef.id),
      data: stripTimestampsForStorage(data),
    });
  }

  delete(docRef: any) {
    this.writes.push({
      type: 'delete',
      collection: docRef.collectionName,
      id: String(docRef.id),
    });
  }

  async commit() {
    if (this.writes.length === 0) return;
    try {
      const res = await apiFetch('/api/db-batch/transaction', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ writes: this.writes }),
      });

      const versions: Record<string, number> = res?.versions || {};
      const prevVersions: Record<string, number> = res?.prevVersions || {};
      const touchedCols = new Set<string>();
      const gappedCols = new Set<string>();
      const preCommitLocalVersions = new Map<string, number>();
      const broadcastOps: any[] = [];

      for (const w of this.writes) {
        await ensureHydrated(w.collection);
        if (!preCommitLocalVersions.has(w.collection)) {
          preCommitLocalVersions.set(w.collection, collectionVersionMap.get(w.collection) || 0);
        }
      }

      for (const w of this.writes) {
        touchedCols.add(w.collection);
        const ver = typeof versions[w.collection] === 'number' ? versions[w.collection] : undefined;
        const prevVer = typeof prevVersions[w.collection] === 'number' ? prevVersions[w.collection] : undefined;
        const preLocal = preCommitLocalVersions.get(w.collection) || 0;

        if (w.type === 'delete') {
          const { hasGap } = await applyMutationOpLocally(
            'delete',
            w.collection,
            w.id,
            null,
            false,
            ver,
            prevVer,
            preLocal
          );
          if (hasGap) gappedCols.add(w.collection);
          broadcastOps.push({
            op: 'delete',
            collectionName: w.collection,
            id: w.id,
            syncVersion: ver,
            prevSyncVersion: prevVer,
          });
        } else {
          const isMerge = w.type === 'update' || Boolean(w.merge);
          const { saved, hasGap } = await applyMutationOpLocally(
            'upsert',
            w.collection,
            w.id,
            w.data,
            isMerge,
            ver,
            prevVer,
            preLocal
          );
          if (hasGap) gappedCols.add(w.collection);
          broadcastOps.push({
            op: 'upsert',
            collectionName: w.collection,
            id: w.id,
            data: saved,
            merge: isMerge,
            syncVersion: ver,
            prevSyncVersion: prevVer,
          });
        }
      }

      touchedCols.forEach((col) => emitListenersFromCache(col));
      if (gappedCols.size > 0) {
        enqueueBatchedSyncCheck(Array.from(gappedCols))
          .then((changed) => changed.forEach((c) => emitListenersFromCache(c)))
          .catch(() => {});
      }
      if (broadcastChannel && broadcastOps.length > 0) {
        broadcastChannel.postMessage({ type: 'ops', scopeTenant: getActiveTenantPrefix(), ops: broadcastOps });
      }
    } catch (err) {
      console.error('Transaction commit failed:', err);
      throw err;
    }
  }
}

export async function runTransaction(
  _db: any,
  updateFunction: (transaction: MockTransaction) => Promise<any>,
  maxAttempts = 3
) {
  let lastError: any = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const transaction = new MockTransaction();
      const result = await updateFunction(transaction);
      await transaction.commit();
      return result;
    } catch (err: any) {
      lastError = err;
      const isTransient =
        err?.name === 'TypeError' ||
        err?.message?.includes('Failed to fetch') ||
        err?.message?.includes('NetworkError') ||
        err?.message?.includes('429') ||
        err?.message?.includes('status 502') ||
        err?.message?.includes('status 503') ||
        err?.message?.includes('status 504');

      if (!isTransient || attempt >= maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  throw lastError;
}

class MockWriteBatch {
  private writes: { type: 'set' | 'update' | 'delete'; collection: string; id: string; data?: any; merge?: boolean }[] = [];

  set(docRef: any, data: any, options?: { merge?: boolean }) {
    this.writes.push({
      type: 'set',
      collection: docRef.collectionName,
      id: String(docRef.id),
      data: stripTimestampsForStorage(data),
      merge: options?.merge,
    });
  }

  update(docRef: any, data: any) {
    this.writes.push({
      type: 'update',
      collection: docRef.collectionName,
      id: String(docRef.id),
      data: stripTimestampsForStorage(data),
    });
  }

  delete(docRef: any) {
    this.writes.push({
      type: 'delete',
      collection: docRef.collectionName,
      id: String(docRef.id),
    });
  }

  async commit() {
    if (this.writes.length === 0) return;
    try {
      const res = await apiFetch('/api/db-batch/transaction', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ writes: this.writes }),
      });

      const versions: Record<string, number> = res?.versions || {};
      const prevVersions: Record<string, number> = res?.prevVersions || {};
      const touchedCols = new Set<string>();
      const gappedCols = new Set<string>();
      const preCommitLocalVersions = new Map<string, number>();
      const broadcastOps: any[] = [];

      for (const w of this.writes) {
        await ensureHydrated(w.collection);
        if (!preCommitLocalVersions.has(w.collection)) {
          preCommitLocalVersions.set(w.collection, collectionVersionMap.get(w.collection) || 0);
        }
      }

      for (const w of this.writes) {
        touchedCols.add(w.collection);
        const ver = typeof versions[w.collection] === 'number' ? versions[w.collection] : undefined;
        const prevVer = typeof prevVersions[w.collection] === 'number' ? prevVersions[w.collection] : undefined;
        const preLocal = preCommitLocalVersions.get(w.collection) || 0;

        if (w.type === 'delete') {
          const { hasGap } = await applyMutationOpLocally(
            'delete',
            w.collection,
            w.id,
            null,
            false,
            ver,
            prevVer,
            preLocal
          );
          if (hasGap) gappedCols.add(w.collection);
          broadcastOps.push({
            op: 'delete',
            collectionName: w.collection,
            id: w.id,
            syncVersion: ver,
            prevSyncVersion: prevVer,
          });
        } else {
          const isMerge = w.type === 'update' || Boolean(w.merge);
          const { saved, hasGap } = await applyMutationOpLocally(
            'upsert',
            w.collection,
            w.id,
            w.data,
            isMerge,
            ver,
            prevVer,
            preLocal
          );
          if (hasGap) gappedCols.add(w.collection);
          broadcastOps.push({
            op: 'upsert',
            collectionName: w.collection,
            id: w.id,
            data: saved,
            merge: isMerge,
            syncVersion: ver,
            prevSyncVersion: prevVer,
          });
        }
      }

      touchedCols.forEach((col) => emitListenersFromCache(col));
      if (gappedCols.size > 0) {
        enqueueBatchedSyncCheck(Array.from(gappedCols))
          .then((changed) => changed.forEach((c) => emitListenersFromCache(c)))
          .catch(() => {});
      }
      if (broadcastChannel && broadcastOps.length > 0) {
        broadcastChannel.postMessage({ type: 'ops', scopeTenant: getActiveTenantPrefix(), ops: broadcastOps });
      }
    } catch (err) {
      console.error('Batch commit failed:', err);
      throw err;
    }
  }
}

export function writeBatch(_db: any) {
  return new MockWriteBatch();
}

export async function hydrateMemoryFromIndexedDB(scopeKey?: string): Promise<void> {
  const targetScope = scopeKey || getStorageUserScope();
  if (targetScope) {
    setStorageUserScope(targetScope);
  }
  if (activeMemoryScopeKey && targetScope && activeMemoryScopeKey === targetScope) {
    return;
  }
  if (globalHydrationPromise) {
    return globalHydrationPromise;
  }

  globalHydrationPromise = (async () => {
    try {
      const bundle = await getAllHydrationBundle();
      const targetTenant = targetScope ? targetScope.split('::')[0] : '';
      const storedTenant = bundle.activeScopeKey ? bundle.activeScopeKey.split('::')[0] : '';
      if (targetTenant && storedTenant && storedTenant !== targetTenant) {
        invalidateCache();
        hydratedCollections.clear();
        sessionValidatedCollections.clear();
        await clearLocalCacheStores();
        await setStoredActiveScopeKey(targetScope);
        activeMemoryScopeKey = targetScope;
        return;
      }

      if (targetScope && !bundle.activeScopeKey) {
        await setStoredActiveScopeKey(targetScope);
      }

      if (targetScope && activeMemoryScopeKey && activeMemoryScopeKey !== targetScope) {
        invalidateCache();
        hydratedCollections.clear();
        sessionValidatedCollections.clear();
      }

      for (const item of bundle.docs) {
        if (!item || !item.collection || !item.id) continue;
        const docMap = getOrCreateCollectionMap(item.collection);
        if (!docMap.has(item.id)) {
          docMap.set(item.id, item.data);
        }
        const docKey = `${item.collection}::${item.id}`;
        if (!docCache.has(docKey)) {
          docCache.set(docKey, {
            data: { ...item.data, id: item.id },
            exists: true,
            version: 0,
            lastCheckedAt: 0,
          });
        }
        hydratedCollections.add(item.collection);
      }

      for (const scope of bundle.scopes) {
        if (!scope || !scope.collection) continue;
        const metaKey = `${scope.collection}::${scope.scopeId}`;
        if (!scopeMetaMap.has(metaKey)) {
          scopeMetaMap.set(metaKey, scope);
        }
        const scopeVer = Number(scope.version) || 0;
        if (!collectionVersionMap.has(scope.collection) || scopeVer > (collectionVersionMap.get(scope.collection) || 0)) {
          collectionVersionMap.set(scope.collection, scopeVer);
        }
        const prevChecked = collectionLastCheckedMap.get(scope.collection) || 0;
        if ((scope.lastCheckedAt || 0) > prevChecked) {
          collectionLastCheckedMap.set(scope.collection, scope.lastCheckedAt);
        }
        hydratedCollections.add(scope.collection);
      }

      if (targetScope) {
        activeMemoryScopeKey = targetScope;
      }
    } finally {
      globalHydrationPromise = null;
    }
  })();

  return globalHydrationPromise;
}

export async function initializeBrowserCacheForUser(params?: {
  scopeKey?: string;
  branchId?: string | null;
  tenantId?: string;
  role?: string;
}): Promise<void> {
  try {
    // Hydrate RAM from IndexedDB immediately; active mounted listeners handle delta sync lazily when stale
    await hydrateMemoryFromIndexedDB(params?.scopeKey);
  } catch {
    // Non-fatal: individual screens hydrate and sync on demand
  }
}

export async function clearBrowserCacheForLogout(_scopeToClear?: string): Promise<void> {
  disconnectRealtimeEvents();
  invalidateCache();
  hydratedCollections.clear();
  hydrationPromises.clear();
  sessionValidatedCollections.clear();
  activeMemoryScopeKey = '';
  setStorageUserScope('');
  await clearLocalCacheStores();
}

export async function updateDocInLocalCache(
  collectionName: string,
  id: string,
  data: any,
  merge = true,
  syncVersion?: number,
  prevSyncVersion?: number
): Promise<void> {
  const { saved, hasGap } = await applyMutationOpLocally(
    'upsert',
    collectionName,
    String(id),
    data,
    merge,
    syncVersion,
    prevSyncVersion
  );
  emitListenersFromCache(collectionName);
  if (hasGap) {
    enqueueBatchedSyncCheck([collectionName])
      .then((changed) => changed.forEach((c) => emitListenersFromCache(c)))
      .catch(() => {});
  }
  if (broadcastChannel) {
    broadcastChannel.postMessage({
      type: 'ops',
      scopeTenant: getActiveTenantPrefix(),
      ops: [{ op: 'upsert', collectionName, id: String(id), data: saved, merge, syncVersion, prevSyncVersion }],
    });
  }
}

export async function warmUpOfflineCache(
  _branchId?: string | null,
  _tenantId?: string,
  _options?: { role?: string }
): Promise<void> {}

export async function enableIndexedDbPersistence() {
  // Handled automatically by L2 IndexedDB hydration in offlineStorage.ts
}

export function registerFirebaseRefs(_db: any, _config: any) {}
export function isNeonOnly(): boolean {
  return true;
}
export function isQuotaExceeded(): boolean {
  return true;
}
export function setQuotaExceeded(_exceeded: boolean) {}
export function setNeonOnly(_exceeded: boolean) {}
