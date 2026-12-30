/**
 * Client-side IndexedDB persistence for the photo print queue and PWA Share Target inbox.
 *
 * Uses the exact same database name and object store names as `public/sw.js` so images shared
 * into the PWA via `POST /share-target` are picked up seamlessly when `/[locale]/photos` loads.
 */

export const STUDIO_DB_NAME = 'mt53-photo-studio-v1';
export const STUDIO_DB_VERSION = 1;
const QUEUE_STORE = 'queue';
const INCOMING_STORE = 'incoming';

export type QueueItemStatus = 'queued' | 'printing' | 'sent' | 'failed';
export type QueueTargetPrinter = 'mt53' | 'x5';

export interface QueuedPrintItem {
  id: string;
  name: string;
  fileName: string;
  blob: Blob;
  width: number;
  height: number;
  createdAt: number;
  order: number;
  status: QueueItemStatus;
  /** Target printer this queued asset was prepared for (`mt53` 640×960 color or `x5` 384px 1-bit). */
  targetPrinter?: QueueTargetPrinter;
  /** Optional X5/X5h print blackening depth (1–5). */
  blackening?: number;
  /** Shared group id for tiles belonging to the same split collage. */
  groupId?: string;
  /** Human-readable badge such as `R1·C2 (2/3)`, `2×3"`, or `X5h · Fiscal · Bayer`. */
  tileLabel?: string;
  tileIndex?: number;
  tileTotal?: number;
  errorMessage?: string;
}

export interface IncomingSharedPhoto {
  id: string;
  name: string;
  type: string;
  blob: Blob;
  receivedAt: number;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable'));
      return;
    }

    const req = indexedDB.open(STUDIO_DB_NAME, STUDIO_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        db.createObjectStore(QUEUE_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(INCOMING_STORE)) {
        db.createObjectStore(INCOMING_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function loadPrintQueue(): Promise<QueuedPrintItem[]> {
  try {
    const db = await openDb();
    const items = await new Promise<QueuedPrintItem[]>((resolve, reject) => {
      const tx = db.transaction(QUEUE_STORE, 'readonly');
      const req = tx.objectStore(QUEUE_STORE).getAll();
      req.onsuccess = () => resolve((req.result as QueuedPrintItem[]) ?? []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return items.sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
  } catch {
    return [];
  }
}

export async function savePrintQueueItems(items: QueuedPrintItem[]): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(QUEUE_STORE, 'readwrite');
      const store = tx.objectStore(QUEUE_STORE);
      store.clear();
      for (const item of items) {
        store.put(item);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('Failed to persist print queue:', err);
  }
}

/**
 * Reads and clears any images placed into IndexedDB by the PWA Share Target service worker.
 */
export async function consumeIncomingSharedPhotos(): Promise<IncomingSharedPhoto[]> {
  try {
    const db = await openDb();
    const items = await new Promise<IncomingSharedPhoto[]>((resolve, reject) => {
      const tx = db.transaction(INCOMING_STORE, 'readwrite');
      const store = tx.objectStore(INCOMING_STORE);
      const getReq = store.getAll();
      getReq.onsuccess = () => {
        const result = (getReq.result as IncomingSharedPhoto[]) ?? [];
        if (result.length > 0) {
          store.clear();
        }
        resolve(result);
      };
      getReq.onerror = () => reject(getReq.error);
    });
    db.close();
    return items.sort((a, b) => a.receivedAt - b.receivedAt);
  } catch {
    return [];
  }
}
