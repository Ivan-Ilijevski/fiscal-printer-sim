/* eslint-disable no-restricted-globals */
/**
 * Service Worker for PWA installability and Web Share Target (`POST /share-target`).
 *
 * Incoming shared images are stored directly in IndexedDB on the client device so zero image
 * bytes hit serverless functions and full-resolution photos bypass payload size limits.
 */

const DB_NAME = 'mt53-photo-studio-v1';
const DB_VERSION = 1;
const QUEUE_STORE = 'queue';
const INCOMING_STORE = 'incoming';

function openStudioDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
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

async function saveIncomingFiles(files) {
  if (!files.length) return;
  const db = await openStudioDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(INCOMING_STORE, 'readwrite');
    const store = tx.objectStore(INCOMING_STORE);
    const now = Date.now();
    files.forEach((file, idx) => {
      store.put({
        id: `share-${now}-${idx}-${Math.random().toString(36).slice(2, 8)}`,
        name: file.name || `shared-photo-${idx + 1}.jpg`,
        type: file.type || 'image/jpeg',
        blob: file,
        receivedAt: now + idx,
      });
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  if (event.request.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          const rawFiles = formData.getAll('photos');
          const imageFiles = rawFiles.filter(
            (entry) => typeof entry === 'object' && entry !== null && 'size' in entry && entry.size > 0
          );
          await saveIncomingFiles(imageFiles);
        } catch (err) {
          console.error('Share target failed to store files:', err);
        }
        return Response.redirect('/en/photos?shared=1', 303);
      })()
    );
  }
});
