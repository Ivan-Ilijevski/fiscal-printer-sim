'use client';

import { useEffect } from 'react';

/**
 * Registers the root service worker (`/sw.js`) so the app is installable as a PWA and can
 * receive incoming images via the Web Share Target API (`POST /share-target`).
 */
export default function PwaRegistrar() {
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err) => {
      console.warn('Service worker registration failed:', err);
    });
  }, []);

  return null;
}
