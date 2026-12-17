import { openDB, IDBPDatabase } from 'idb';

export interface LocalDoc {
  key: string; // `${collection}::${id}`
  collection: string;
  id: string;
  data: any;
  updatedAt: number;
}

export interface CachedQuery {
  cacheKey: string;
  collection: string;
  docs: Array<{ id: string; data: any }>;
  version?: number;
  timestamp: number;
}

export interface SyncScopeMeta {
  key: string; // `scope::${collection}::${scopeId}`
  collection: string;
  scopeId: string; // 'ALL' | `branch:${branchId}` | ...
  isFullScope: boolean;
  version: number;
  lastCheckedAt: number;
  lastSyncedAt: number;
}

export interface SyncWriteOp {
  type: 'set' | 'update' | 'delete';
  collection: string;
  id: string;
  data?: any;
  merge?: boolean;
}

export interface SyncQueueItem {
  queueId?: number;
  scopeKey?: string;
  opId?: string;
  opType: 'add' | 'set' | 'update' | 'delete' | 'batch';
  collection: string;
  docId: string;
  data?: any;
  merge?: boolean;
  writes?: SyncWriteOp[];
  description?: string;
  timestamp: number;
  retryCount?: number;
  nextRetryAt?: number;
  lastError?: string;
}

const DB_NAME = 'pos_offline_db';
const DB_VERSION = 2;

let dbPromise: Promise<IDBPDatabase> | null = null;
let currentStorageScope = '';

export function setStorageUserScope(scopeKey: string): void {
  currentStorageScope = scopeKey || '';
}

export function getStorageUserScope(): string {
  return currentStorageScope;
}

export function sanitizeForLocalCache(collectionName: string, data: any): any {
  if (!data || typeof data !== 'object') return data;
  if (collectionName === 'users') {
    const { offlinePasswordHash: _h, offlinePassword: _p, ...safeData } = data;
    return safeData;
  }
  return data;
}

function getDB(): Promise<IDBPDatabase> {
  if (typeof window === 'undefined' || !window.indexedDB) {
    return Promise.reject(new Error('IndexedDB is only available in browser environment'));
  }

  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        // 1. Documents store
        if (!db.objectStoreNames.contains('documents')) {
          const docStore = db.createObjectStore('documents', { keyPath: 'key' });
          docStore.createIndex('by_collection', 'collection', { unique: false });
          docStore.createIndex('by_id', 'id', { unique: false });
          docStore.createIndex('by_updated', 'updatedAt', { unique: false });
        }

        // 2. Query cache store
        if (!db.objectStoreNames.contains('queries')) {
          db.createObjectStore('queries', { keyPath: 'cacheKey' });
        }

        // 3. Sync queue store
        if (!db.objectStoreNames.contains('syncQueue')) {
          const syncStore = db.createObjectStore('syncQueue', { keyPath: 'queueId', autoIncrement: true });
          syncStore.createIndex('by_timestamp', 'timestamp', { unique: false });
        }

        // 4. Metadata store
        if (!db.objectStoreNames.contains('metadata')) {
          db.createObjectStore('metadata', { keyPath: 'key' });
        }
      }
    });
  }

  return dbPromise;
}

// -------------------------------------------------------------
// Document Storage Operations
// -------------------------------------------------------------

export async function saveDocLocally(collectionName: string, id: string, data: any): Promise<void> {
  try {
    const db = await getDB();
    const key = `${collectionName}::${id}`;
    const entry: LocalDoc = {
      key,
      collection: collectionName,
      id,
      data: sanitizeForLocalCache(collectionName, data),
      updatedAt: Date.now()
    };
    await db.put('documents', entry);
  } catch (err) {
    console.warn(`[OfflineStorage] Failed to save doc locally ${collectionName}/${id}:`, err);
  }
}

export async function getDocLocally(collectionName: string, id: string): Promise<any | null> {
  try {
    const db = await getDB();
    const key = `${collectionName}::${id}`;
    const entry = await db.get('documents', key);
    return entry ? entry.data : null;
  } catch (err) {
    console.warn(`[OfflineStorage] Failed to get doc locally ${collectionName}/${id}:`, err);
    return null;
  }
}

export async function deleteDocLocally(collectionName: string, id: string): Promise<void> {
  try {
    const db = await getDB();
    const key = `${collectionName}::${id}`;
    await db.delete('documents', key);
  } catch (err) {
    console.warn(`[OfflineStorage] Failed to delete doc locally ${collectionName}/${id}:`, err);
  }
}

export async function getAllDocsInCollection(collectionName: string): Promise<Array<{ id: string; data: any }>> {
  try {
    const db = await getDB();
    const all = await db.getAllFromIndex('documents', 'by_collection', collectionName);
    return all.map(item => ({ id: item.id, data: item.data }));
  } catch (err) {
    console.warn(`[OfflineStorage] Failed to get collection docs ${collectionName}:`, err);
    return [];
  }
}

// -------------------------------------------------------------
// Full Collection + Scope Hydration & Delta Sync Storage
// -------------------------------------------------------------

export async function getCollectionCacheBundle(collectionName: string): Promise<{
  docs: Array<{ id: string; data: any }>;
  scopes: SyncScopeMeta[];
}> {
  try {
    const db = await getDB();
    const tx = db.transaction(['documents', 'metadata'], 'readonly');
    const [allDocs, allMeta] = await Promise.all([
      tx.objectStore('documents').index('by_collection').getAll(collectionName),
      tx.objectStore('metadata').getAll(),
    ]);
    await tx.done;

    const prefix = `scope::${collectionName}::`;
    const scopes = (allMeta || []).filter(
      (m: any) => m && typeof m.key === 'string' && m.key.startsWith(prefix)
    ) as SyncScopeMeta[];

    return {
      docs: (allDocs || []).map((item: LocalDoc) => ({ id: item.id, data: item.data })),
      scopes,
    };
  } catch (err) {
    console.warn(`[OfflineStorage] Failed to hydrate ${collectionName}:`, err);
    return { docs: [], scopes: [] };
  }
}

export async function getAllHydrationBundle(): Promise<{
  activeScopeKey: string | null;
  docs: LocalDoc[];
  scopes: SyncScopeMeta[];
}> {
  try {
    const db = await getDB();
    const tx = db.transaction(['documents', 'metadata'], 'readonly');
    const [allDocs, allMeta] = await Promise.all([
      tx.objectStore('documents').getAll(),
      tx.objectStore('metadata').getAll(),
    ]);
    await tx.done;

    let activeScopeKey: string | null = null;
    const scopes: SyncScopeMeta[] = [];
    for (const m of allMeta || []) {
      if (m && m.key === '__active_user_scope__') {
        activeScopeKey = m.scopeKey || null;
      } else if (m && typeof m.key === 'string' && m.key.startsWith('scope::')) {
        scopes.push(m as SyncScopeMeta);
      }
    }

    return {
      activeScopeKey,
      docs: (allDocs || []) as LocalDoc[],
      scopes,
    };
  } catch (err) {
    console.warn('[OfflineStorage] Failed to load full hydration bundle:', err);
    return { activeScopeKey: null, docs: [], scopes: [] };
  }
}

export async function setStoredActiveScopeKey(scopeKey: string): Promise<void> {
  try {
    const db = await getDB();
    await db.put('metadata', { key: '__active_user_scope__', scopeKey });
  } catch {}
}

export async function clearLocalCacheStores(): Promise<void> {
  try {
    const db = await getDB();
    const tx = db.transaction(['documents', 'queries', 'metadata'], 'readwrite');
    await Promise.all([
      tx.objectStore('documents').clear(),
      tx.objectStore('queries').clear(),
      tx.objectStore('metadata').clear(),
    ]);
    await tx.done;
  } catch (err) {
    console.warn('[OfflineStorage] Failed to clear local cache stores:', err);
  }
}

export async function saveFullScopeLocally(
  collectionName: string,
  scopeId: string,
  scopeFilters: Array<{ field: string; op: string; val: any }>,
  docs: Array<{ id: string; data: any }>,
  version: number
): Promise<void> {
  try {
    const db = await getDB();
    const tx = db.transaction(['documents', 'metadata'], 'readwrite');
    const docStore = tx.objectStore('documents');
    const existingForCol: LocalDoc[] = await docStore.index('by_collection').getAll(collectionName);
    const incomingIds = new Set(docs.map(d => String(d.id)));
    const now = Date.now();

    // Remove deleted docs that previously belonged to this scope
    for (const existing of existingForCol) {
      if (!incomingIds.has(String(existing.id))) {
        const belongsToScope =
          scopeId === 'ALL' ||
          scopeFilters.every(f => matchFilter(existing.data, f));
        if (belongsToScope) {
          await docStore.delete(existing.key);
        }
      }
    }

    // Put all fresh docs in this scope
    for (const d of docs) {
      await docStore.put({
        key: `${collectionName}::${d.id}`,
        collection: collectionName,
        id: d.id,
        data: sanitizeForLocalCache(collectionName, d.data),
        updatedAt: now,
      });
    }

    const metaEntry: SyncScopeMeta = {
      key: `scope::${collectionName}::${scopeId}`,
      collection: collectionName,
      scopeId,
      isFullScope: true,
      version,
      lastCheckedAt: now,
      lastSyncedAt: now,
    };
    await tx.objectStore('metadata').put(metaEntry);
    await tx.done;
  } catch (err) {
    console.warn(`[OfflineStorage] Failed to save full scope ${collectionName}/${scopeId}:`, err);
  }
}

export async function applyDeltasLocally(
  collectionName: string,
  changes: Array<{ id: string; op: 'upsert' | 'delete'; data?: any }>,
  newVersion: number
): Promise<void> {
  try {
    const db = await getDB();
    const tx = db.transaction(['documents', 'metadata'], 'readwrite');
    const docStore = tx.objectStore('documents');
    const metaStore = tx.objectStore('metadata');
    const now = Date.now();

    for (const ch of changes) {
      const key = `${collectionName}::${ch.id}`;
      if (ch.op === 'delete') {
        await docStore.delete(key);
      } else {
        await docStore.put({
          key,
          collection: collectionName,
          id: ch.id,
          data: sanitizeForLocalCache(collectionName, ch.data),
          updatedAt: now,
        });
      }
    }

    const allMeta = await metaStore.getAll();
    const prefix = `scope::${collectionName}::`;
    for (const m of allMeta) {
      if (m && typeof m.key === 'string' && m.key.startsWith(prefix)) {
        await metaStore.put({
          ...m,
          version: newVersion,
          lastCheckedAt: now,
          lastSyncedAt: now,
        });
      }
    }
    await tx.done;
  } catch (err) {
    console.warn(`[OfflineStorage] Failed to apply deltas locally for ${collectionName}:`, err);
  }
}

export async function touchScopesCheckedLocally(
  updates: Array<{ collection: string; version?: number }>
): Promise<void> {
  if (!updates || updates.length === 0) return;
  try {
    const db = await getDB();
    const tx = db.transaction(['metadata', 'queries'], 'readwrite');
    const metaStore = tx.objectStore('metadata');
    const queryStore = tx.objectStore('queries');
    const [allMeta, allQueries] = await Promise.all([metaStore.getAll(), queryStore.getAll()]);
    const updateMap = new Map(updates.map(u => [u.collection, u.version]));
    const now = Date.now();

    for (const m of allMeta) {
      if (m && typeof m.collection === 'string' && updateMap.has(m.collection)) {
        const ver = updateMap.get(m.collection);
        await metaStore.put({
          ...m,
          ...(ver !== undefined ? { version: ver } : {}),
          lastCheckedAt: now,
        });
      }
    }
    for (const q of allQueries) {
      if (q && typeof q.collection === 'string' && updateMap.has(q.collection)) {
        const ver = updateMap.get(q.collection);
        await queryStore.put({
          ...q,
          ...(ver !== undefined ? { version: ver } : {}),
          timestamp: now,
        });
      }
    }
    await tx.done;
  } catch (err) {
    // Best-effort metadata timestamp update
  }
}

export async function getAllStoredScopeVersions(): Promise<Record<string, number>> {
  try {
    const db = await getDB();
    const allMeta = await db.getAll('metadata');
    const result: Record<string, number> = {};
    for (const m of allMeta) {
      if (m && typeof m.key === 'string' && m.key.startsWith('scope::') && m.collection) {
        result[m.collection] = Math.max(result[m.collection] || 0, Number(m.version) || 0);
      }
    }
    return result;
  } catch {
    return {};
  }
}

// -------------------------------------------------------------
// Query Storage & Local Query Engine
// -------------------------------------------------------------

export async function saveQueryLocally(
  collectionName: string,
  cacheKey: string,
  docs: Array<{ id: string; data: any }>,
  version?: number
): Promise<void> {
  try {
    const db = await getDB();
    const tx = db.transaction(['documents', 'queries'], 'readwrite');
    const now = Date.now();

    for (const doc of docs) {
      const key = `${collectionName}::${doc.id}`;
      await tx.objectStore('documents').put({
        key,
        collection: collectionName,
        id: doc.id,
        data: sanitizeForLocalCache(collectionName, doc.data),
        updatedAt: now
      });
    }

    await tx.objectStore('queries').put({
      cacheKey,
      collection: collectionName,
      docs: docs.map(d => ({ id: d.id, data: sanitizeForLocalCache(collectionName, d.data) })),
      ...(version !== undefined ? { version } : {}),
      timestamp: now
    });

    await tx.done;
  } catch (err) {
    console.warn(`[OfflineStorage] Failed to save query locally ${collectionName}:`, err);
  }
}

export async function getQueryCacheEntry(cacheKey: string): Promise<CachedQuery | null> {
  try {
    const db = await getDB();
    const entry = await db.get('queries', cacheKey);
    return entry || null;
  } catch {
    return null;
  }
}

function toComparable(v: any): any {
  if (v && typeof v === 'object') {
    if (typeof v.toMillis === 'function') return v.toMillis();
    if (typeof v.seconds === 'number') return v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1000000);
    if (v instanceof Date) return v.getTime();
  }
  return v;
}

export function matchFilter(docData: any, filter: { field: string; op: string; val: any }): boolean {
  if (!docData) return false;
  const { field, op, val } = filter;
  const rawActual = docData[field];
  const actual = toComparable(rawActual);
  const expected = toComparable(val);

  switch (op) {
    case '==':
    case '===':
      if (expected === null || expected === undefined) {
        return actual === null || actual === undefined;
      }
      if (typeof expected === 'boolean') {
        return Boolean(actual) === expected || String(actual).toLowerCase() === String(expected);
      }
      return actual == expected;
    case '!=':
    case '!==':
      if (expected === null || expected === undefined) {
        return actual !== null && actual !== undefined;
      }
      return actual != expected;
    case '>':
    case '>=':
    case '<':
    case '<=': {
      if (actual === undefined || actual === null) return false;
      if (typeof expected === 'number') {
        const numA = Number(actual);
        if (isNaN(numA)) return false;
        if (op === '>') return numA > expected;
        if (op === '>=') return numA >= expected;
        if (op === '<') return numA < expected;
        return numA <= expected;
      }
      const strA = String(actual);
      const strB = String(expected);
      if (op === '>') return strA > strB;
      if (op === '>=') return strA >= strB;
      if (op === '<') return strA < strB;
      return strA <= strB;
    }
    case 'in':
      return Array.isArray(val) && val.map(String).includes(String(actual));
    case 'array-contains':
      return Array.isArray(rawActual) && rawActual.includes(val);
    default:
      return actual == expected;
  }
}

export async function getQueryLocally(
  collectionName: string,
  filters: any[] = [],
  orderByField?: string,
  orderByDirection?: 'asc' | 'desc',
  limitVal?: number,
  cacheKey?: string
): Promise<Array<{ id: string; data: any }>> {
  try {
    const db = await getDB();

    if (cacheKey) {
      const cached = await db.get('queries', cacheKey);
      if (cached && Array.isArray(cached.docs)) {
        return cached.docs;
      }
    }

    const all = await getAllDocsInCollection(collectionName);
    let matched = all.filter(item => {
      for (const f of filters) {
        if (!matchFilter(item.data, f)) {
          return false;
        }
      }
      return true;
    });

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
      matched = matched.slice(0, limitVal);
    }

    return matched;
  } catch (err) {
    console.warn(`[OfflineStorage] Failed to query locally ${collectionName}:`, err);
    return [];
  }
}

// -------------------------------------------------------------
// Offline Sync Queue Operations
// -------------------------------------------------------------

export async function enqueueSyncOp(op: Omit<SyncQueueItem, 'queueId'>): Promise<number> {
  try {
    const db = await getDB();
    const id = await db.add('syncQueue', {
      ...op,
      timestamp: op.timestamp || Date.now(),
      retryCount: 0
    });
    return id as number;
  } catch (err) {
    console.error("[OfflineStorage] Failed to enqueue sync op:", err);
    throw err;
  }
}

export async function getPendingSyncQueue(scopeKey?: string): Promise<SyncQueueItem[]> {
  try {
    const db = await getDB();
    const all = await db.getAll('syncQueue');
    const targetScope = scopeKey !== undefined ? scopeKey : currentStorageScope;
    const filtered = targetScope
      ? all.filter((item: SyncQueueItem) => !item.scopeKey || item.scopeKey === targetScope)
      : all;
    return filtered.sort((a, b) => (a.queueId || 0) - (b.queueId || 0));
  } catch (err) {
    console.warn("[OfflineStorage] Failed to get sync queue:", err);
    return [];
  }
}

export async function removeSyncOp(queueId: number): Promise<void> {
  try {
    const db = await getDB();
    await db.delete('syncQueue', queueId);
  } catch (err) {
    console.warn(`[OfflineStorage] Failed to remove sync op ${queueId}:`, err);
  }
}

export async function removeSyncOps(queueIds: number[]): Promise<void> {
  if (!queueIds || queueIds.length === 0) return;
  try {
    const db = await getDB();
    const tx = db.transaction('syncQueue', 'readwrite');
    for (const id of queueIds) {
      await tx.store.delete(id);
    }
    await tx.done;
  } catch (err) {
    console.warn("[OfflineStorage] Failed to remove batch sync ops:", err);
  }
}

export async function updateSyncOp(item: SyncQueueItem): Promise<void> {
  try {
    const db = await getDB();
    await db.put('syncQueue', item);
  } catch (err) {
    console.warn(`[OfflineStorage] Failed to update sync op ${item.queueId}:`, err);
  }
}

export async function getPendingQueueCount(scopeKey?: string): Promise<number> {
  try {
    const targetScope = scopeKey !== undefined ? scopeKey : currentStorageScope;
    if (!targetScope) {
      const db = await getDB();
      return await db.count('syncQueue');
    }
    const items = await getPendingSyncQueue(targetScope);
    return items.length;
  } catch (err) {
    return 0;
  }
}

export async function clearSyncQueue(): Promise<void> {
  try {
    const db = await getDB();
    await db.clear('syncQueue');
  } catch (err) {
    console.warn("[OfflineStorage] Failed to clear sync queue:", err);
  }
}
