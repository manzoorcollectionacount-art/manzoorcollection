import { useEffect, useState } from 'react';
import { apiFetch, getApiUrl, getMemoryAccessToken } from './apiUrl';
import {
  enqueueSyncOp,
  getPendingQueueCount,
  getPendingSyncQueue,
  getStorageUserScope,
  removeSyncOps,
  SyncQueueItem,
  SyncWriteOp,
  updateSyncOp,
} from './offlineStorage';

export interface SyncStatus {
  isOnline: boolean;
  isSyncing: boolean;
  pendingCount: number;
  lastSyncTime: number | null;
  syncError: string | null;
}

const listeners = new Set<(status: SyncStatus) => void>();
let currentStatus: SyncStatus = {
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  isSyncing: false,
  pendingCount: 0,
  lastSyncTime: null,
  syncError: null,
};

let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let activeFlushPromise: Promise<void> | null = null;
let cachedPendingWritesForUnload: SyncWriteOp[] = [];
let refreshServerCallback: (() => Promise<void>) | null = null;
let initializedListeners = false;

function emitStatus(patch?: Partial<SyncStatus>) {
  if (patch) {
    currentStatus = { ...currentStatus, ...patch };
  }
  const snapshot = { ...currentStatus };
  listeners.forEach((fn) => {
    try {
      fn(snapshot);
    } catch {}
  });
}

function generateOpId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isTransientSyncError(err: any): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return true;
  const msg = String(err?.message || err || '');
  return (
    err?.name === 'TypeError' ||
    err?.name === 'AuthSessionError' ||
    msg.includes('Failed to fetch') ||
    msg.includes('NetworkError') ||
    msg.includes('Load failed') ||
    msg.includes('status 429') ||
    msg.includes('status 500') ||
    msg.includes('status 502') ||
    msg.includes('status 503') ||
    msg.includes('status 504') ||
    msg.includes('timeout')
  );
}

async function syncPendingCacheForUnload() {
  try {
    const queue = await getPendingSyncQueue();
    const writes: SyncWriteOp[] = [];
    for (const item of queue) {
      if (item.writes && item.writes.length > 0) {
        writes.push(...item.writes);
      } else if (item.collection && item.docId && item.opType !== 'batch') {
        writes.push({
          type: item.opType === 'add' ? 'set' : item.opType,
          collection: item.collection,
          id: item.docId,
          data: item.data,
          merge: item.merge,
        });
      }
    }
    cachedPendingWritesForUnload = writes;
  } catch {}
}

function initBrowserListeners() {
  if (initializedListeners || typeof window === 'undefined') return;
  initializedListeners = true;

  window.addEventListener('online', () => {
    emitStatus({ isOnline: true, syncError: null });
    flushSyncQueue(true).catch(() => {});
  });

  window.addEventListener('offline', () => {
    emitStatus({ isOnline: false });
  });

  window.addEventListener('beforeunload', () => {
    const token = getMemoryAccessToken();
    if (
      token &&
      typeof navigator !== 'undefined' &&
      navigator.onLine &&
      typeof fetch === 'function' &&
      cachedPendingWritesForUnload.length > 0
    ) {
      try {
        const chunk = cachedPendingWritesForUnload.slice(0, 50);
        fetch(getApiUrl('/api/db-batch/transaction'), {
          method: 'POST',
          keepalive: true,
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
            'Authorization': `Bearer ${token}`,
          },
          body: JSON.stringify({ writes: chunk }),
        }).catch(() => {});
      } catch {}
    }
  });
}

initBrowserListeners();

export function registerServerRefreshHandler(fn: (() => Promise<void>) | null) {
  refreshServerCallback = fn;
}

export function getSyncStatus(): SyncStatus {
  return { ...currentStatus };
}

export function subscribeToSyncStatus(listener: (status: SyncStatus) => void): () => void {
  listeners.add(listener);
  listener({ ...currentStatus });
  return () => {
    listeners.delete(listener);
  };
}

export async function updatePendingCount(): Promise<number> {
  const count = await getPendingQueueCount();
  await syncPendingCacheForUnload();
  emitStatus({ pendingCount: count });
  return count;
}

export async function checkServerConnectivity(): Promise<boolean> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    emitStatus({ isOnline: false });
    return false;
  }
  emitStatus({ isOnline: true });
  return true;
}

export async function enqueueWrites(
  writes: SyncWriteOp[],
  description?: string
): Promise<void> {
  if (!writes || writes.length === 0) return;

  const scopeKey = getStorageUserScope();
  const opType: SyncQueueItem['opType'] =
    writes.length === 1 ? writes[0].type : 'batch';

  await enqueueSyncOp({
    scopeKey,
    opId: generateOpId(),
    opType,
    collection: writes[0].collection,
    docId: writes[0].id,
    data: writes.length === 1 ? writes[0].data : undefined,
    merge: writes.length === 1 ? writes[0].merge : undefined,
    writes: writes.length > 1 ? writes : undefined,
    description,
    timestamp: Date.now(),
  });

  await updatePendingCount();

  if (typeof navigator === 'undefined' || navigator.onLine) {
    if (coalesceTimer) {
      clearTimeout(coalesceTimer);
    }
    coalesceTimer = setTimeout(() => {
      coalesceTimer = null;
      flushSyncQueue(false).catch(() => {});
    }, 120);
  }
}

export async function flushSyncQueue(force = false): Promise<void> {
  if (activeFlushPromise) {
    return activeFlushPromise;
  }

  activeFlushPromise = (async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      emitStatus({ isOnline: false, isSyncing: false });
      return;
    }

    const scopeAtStart = getStorageUserScope();
    let queue = await getPendingSyncQueue(scopeAtStart);
    if (queue.length === 0) {
      cachedPendingWritesForUnload = [];
      emitStatus({ pendingCount: 0, isSyncing: false });
      return;
    }

    emitStatus({ isSyncing: true, syncError: null });

    try {
      while (true) {
        // Stop if user logged out / switched mid-flush
        if (getStorageUserScope() !== scopeAtStart) break;
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          emitStatus({ isOnline: false });
          break;
        }

        const now = Date.now();
        queue = await getPendingSyncQueue(scopeAtStart);
        const eligible = force
          ? queue
          : queue.filter((q) => (q.nextRetryAt || 0) <= now);

        if (eligible.length === 0) {
          // Schedule next backoff retry if any items remain delayed
          if (queue.length > 0) {
            const earliestNext = Math.min(
              ...queue.map((q) => q.nextRetryAt || now + 5000)
            );
            const delay = Math.max(1500, Math.min(60000, earliestNext - now));
            if (retryTimer) clearTimeout(retryTimer);
            retryTimer = setTimeout(() => {
              retryTimer = null;
              flushSyncQueue(false).catch(() => {});
            }, delay);
          }
          break;
        }

        // Pack up to 50 writes chronologically into a single batch transaction
        const batchItems: SyncQueueItem[] = [];
        const combinedWrites: SyncWriteOp[] = [];
        for (const item of eligible) {
          const itemWrites: SyncWriteOp[] =
            item.writes && item.writes.length > 0
              ? item.writes
              : [
                  {
                    type: item.opType === 'add' ? 'set' : (item.opType as any),
                    collection: item.collection,
                    id: item.docId,
                    data: item.data,
                    merge: item.merge,
                  },
                ];

          if (combinedWrites.length > 0 && combinedWrites.length + itemWrites.length > 50) {
            break;
          }
          batchItems.push(item);
          combinedWrites.push(...itemWrites);
          if (combinedWrites.length >= 50) break;
        }

        if (combinedWrites.length === 0) break;

        try {
          await apiFetch(
            '/api/db-batch/transaction',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ writes: combinedWrites }),
            },
            1
          );

          const doneIds = batchItems
            .map((i) => i.queueId)
            .filter((id): id is number => typeof id === 'number');
          await removeSyncOps(doneIds);
          await updatePendingCount();
          emitStatus({
            isOnline: true,
            lastSyncTime: Date.now(),
            syncError: null,
          });
        } catch (err: any) {
          const transient = isTransientSyncError(err);
          const errMsg = err?.message || 'Sync failed';

          for (const item of batchItems) {
            const nextRetry = (item.retryCount || 0) + 1;
            const backoffMs = transient
              ? Math.min(60000, 2000 * Math.pow(2, Math.min(nextRetry - 1, 4)))
              : 5 * 60 * 1000;
            await updateSyncOp({
              ...item,
              retryCount: nextRetry,
              nextRetryAt: Date.now() + backoffMs,
              lastError: errMsg,
            });
          }

          const networkDown =
            (typeof navigator !== 'undefined' && !navigator.onLine) ||
            err?.name === 'TypeError' ||
            String(errMsg).includes('Failed to fetch');

          emitStatus({
            isOnline: !networkDown,
            syncError: networkDown ? null : errMsg,
          });

          if (!networkDown && transient) {
            if (retryTimer) clearTimeout(retryTimer);
            retryTimer = setTimeout(() => {
              retryTimer = null;
              flushSyncQueue(false).catch(() => {});
            }, 3000);
          }
          break;
        }
      }
    } finally {
      await updatePendingCount();
      emitStatus({ isSyncing: false });
      activeFlushPromise = null;
    }
  })();

  return activeFlushPromise;
}

export async function triggerSync(): Promise<void> {
  await flushSyncQueue(true);
  if (
    refreshServerCallback &&
    (typeof navigator === 'undefined' || navigator.onLine)
  ) {
    emitStatus({ isSyncing: true });
    try {
      await refreshServerCallback();
      emitStatus({ lastSyncTime: Date.now(), syncError: null });
    } catch (err: any) {
      emitStatus({ syncError: err?.message || 'Refresh failed' });
    } finally {
      emitStatus({ isSyncing: false });
    }
  }
}

export function resetSyncTimersAndStatus() {
  if (coalesceTimer) {
    clearTimeout(coalesceTimer);
    coalesceTimer = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  cachedPendingWritesForUnload = [];
  emitStatus({
    isSyncing: false,
    pendingCount: 0,
    syncError: null,
  });
}

export function useSyncStatus(): SyncStatus & { triggerSync: () => Promise<void> } {
  const [status, setStatus] = useState<SyncStatus>(() => getSyncStatus());

  useEffect(() => {
    updatePendingCount().catch(() => {});
    return subscribeToSyncStatus(setStatus);
  }, []);

  return {
    ...status,
    triggerSync,
  };
}
