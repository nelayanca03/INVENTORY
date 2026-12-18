import type { AppSnapshot } from '../types';

export interface OfflineQueuedOp {
  id: string;
  method: 'POST' | 'PATCH' | 'DELETE';
  endpoint: string;
  body: Record<string, unknown>;
  createdAt: string;
  label: string;
}

const DB_NAME = 'stoklintas-offline-db';
const DB_VERSION = 1;
const SNAPSHOT_STORE = 'snapshot';
const QUEUE_STORE = 'sync_queue';

function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SNAPSHOT_STORE)) {
        db.createObjectStore(SNAPSHOT_STORE);
      }
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        db.createObjectStore(QUEUE_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCachedSnapshot(snapshot: AppSnapshot): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SNAPSHOT_STORE, 'readwrite');
      tx.objectStore(SNAPSHOT_STORE).put(snapshot, 'latest');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore storage quota errors gracefully
  }
}

export async function loadCachedSnapshot(): Promise<AppSnapshot | null> {
  try {
    const db = await openOfflineDb();
    const res = await new Promise<AppSnapshot | null>((resolve, reject) => {
      const tx = db.transaction(SNAPSHOT_STORE, 'readonly');
      const req = tx.objectStore(SNAPSHOT_STORE).get('latest');
      req.onsuccess = () => resolve((req.result as AppSnapshot) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return res;
  } catch {
    return null;
  }
}

const queueListeners = new Set<() => void>();

export function subscribeOfflineQueue(listener: () => void): () => void {
  queueListeners.add(listener);
  return () => {
    queueListeners.delete(listener);
  };
}

function notifyQueueChanged(): void {
  for (const listener of queueListeners) {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  }
}

export async function enqueueOfflineOp(
  op: Omit<OfflineQueuedOp, 'id' | 'createdAt'> & { id?: string; createdAt?: string }
): Promise<OfflineQueuedOp> {
  const entry: OfflineQueuedOp = {
    method: op.method,
    endpoint: op.endpoint,
    body: op.body,
    label: op.label,
    id: op.id || `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: op.createdAt || new Date().toISOString(),
  };
  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, 'readwrite');
    tx.objectStore(QUEUE_STORE).put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  notifyQueueChanged();
  return entry;
}

export async function listOfflineOps(): Promise<OfflineQueuedOp[]> {
  try {
    const db = await openOfflineDb();
    const items = await new Promise<OfflineQueuedOp[]>((resolve, reject) => {
      const tx = db.transaction(QUEUE_STORE, 'readonly');
      const req = tx.objectStore(QUEUE_STORE).getAll();
      req.onsuccess = () => resolve((req.result as OfflineQueuedOp[]) || []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  } catch {
    return [];
  }
}

export async function removeOfflineOp(id: string): Promise<void> {
  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, 'readwrite');
    tx.objectStore(QUEUE_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  notifyQueueChanged();
}
