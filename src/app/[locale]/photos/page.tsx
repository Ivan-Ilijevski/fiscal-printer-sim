'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import AppHeader from '@/components/AppHeader';
import LightroomImportCard from '@/components/photos/LightroomImportCard';
import PhotoComposer, { EnqueuedThermalPhoto, LoadedSourcePhoto } from '@/components/photos/PhotoComposer';
import PhotoPrintQueue from '@/components/photos/PhotoPrintQueue';
import {
  PhotoComposeSettings,
  RenderedTile,
  loadImageFromBlob,
  renderCollageTiles,
} from '@/lib/mt53-photo';
import {
  QueueItemStatus,
  QueueTargetPrinter,
  QueuedPrintItem,
  consumeIncomingSharedPhotos,
  loadPrintQueue,
  savePrintQueueItems,
} from '@/lib/photo-queue-db';
import {
  ThermalPhotoSettings,
  renderThermalPhotoCanvas,
  thermalCanvasToPngBlob,
} from '@/lib/thermal-photo';

function decodeBase64HashImport(hash: string): { blob: Blob; name: string } | null {
  if (!hash.startsWith('#import=')) return null;
  const raw = decodeURIComponent(hash.slice('#import='.length)).trim();
  if (!raw) return null;

  try {
    let mime = 'image/jpeg';
    let b64 = raw;
    const dataUrlMatch = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (dataUrlMatch) {
      mime = dataUrlMatch[1];
      b64 = dataUrlMatch[2];
    }
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const ext = mime.includes('png') ? 'png' : 'jpg';
    return { blob: new Blob([bytes], { type: mime }), name: `shortcut-import-${Date.now()}.${ext}` };
  } catch {
    return null;
  }
}

export default function PhotosPage() {
  const t = useTranslations('photos');

  const [printerMode, setPrinterMode] = useState<QueueTargetPrinter>('mt53');
  const [sources, setSources] = useState<LoadedSourcePhoto[]>([]);
  const [activeSourceId, setActiveSourceId] = useState<string | null>(null);
  const [queue, setQueue] = useState<QueuedPrintItem[]>([]);
  const [queueLoaded, setQueueLoaded] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [isBatchQueuing, setIsBatchQueuing] = useState(false);
  const [fromShortcut, setFromShortcut] = useState(false);
  const [sharedCount, setSharedCount] = useState(0);

  const sourcesRef = useRef<LoadedSourcePhoto[]>([]);
  sourcesRef.current = sources;

  // Revoke source thumbnails on unmount
  useEffect(() => {
    return () => {
      sourcesRef.current.forEach((s) => URL.revokeObjectURL(s.thumbUrl));
    };
  }, []);

  const addIncomingFiles = useCallback((files: Array<{ blob: Blob; name: string }>) => {
    if (files.length === 0) return;
    const created: LoadedSourcePhoto[] = files.map((file, idx) => ({
      id: `src-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      name: file.name || `photo-${idx + 1}.jpg`,
      blob: file.blob,
      thumbUrl: URL.createObjectURL(file.blob),
    }));

    setSources((prev) => [...created, ...prev]);
    setActiveSourceId(created[0].id);
  }, []);

  // Load persisted print queue + check incoming PWA Share Target / Apple Shortcut handoff
  useEffect(() => {
    let cancelled = false;

    const params = new URLSearchParams(window.location.search);
    if (params.get('from') === 'shortcut') {
      setFromShortcut(true);
    }

    const hashImport = decodeBase64HashImport(window.location.hash);
    if (hashImport) {
      addIncomingFiles([hashImport]);
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }

    loadPrintQueue().then((persisted) => {
      if (!cancelled) {
        setQueue(persisted);
        setQueueLoaded(true);
      }
    });

    consumeIncomingSharedPhotos().then((shared) => {
      if (!cancelled && shared.length > 0) {
        addIncomingFiles(shared.map((item) => ({ blob: item.blob, name: item.name })));
        setSharedCount(shared.length);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [addIncomingFiles]);

  // Persist print queue to IndexedDB whenever it changes after initial hydration
  useEffect(() => {
    if (!queueLoaded) return;
    savePrintQueueItems(queue);
  }, [queue, queueLoaded]);

  const handleRemoveSource = useCallback((id: string) => {
    setSources((prev) => {
      const target = prev.find((s) => s.id === id);
      if (target) URL.revokeObjectURL(target.thumbUrl);
      const next = prev.filter((s) => s.id !== id);
      setActiveSourceId((current) => (current === id ? (next[0]?.id ?? null) : current));
      return next;
    });
  }, []);

  const handleEnqueueTiles = useCallback((tiles: RenderedTile[], sourceName: string) => {
    const groupId = tiles.length > 1 ? `grp-${Date.now()}` : undefined;
    const now = Date.now();

    setQueue((prev) => {
      const baseOrder = prev.length;
      const additions: QueuedPrintItem[] = tiles.map((tile, idx) => {
        URL.revokeObjectURL(tile.previewUrl);
        return {
          id: `q-${now}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
          name: sourceName,
          fileName: tile.fileName,
          blob: tile.blob,
          width: tile.width,
          height: tile.height,
          createdAt: now + idx,
          order: baseOrder + idx,
          status: 'queued',
          targetPrinter: 'mt53',
          groupId,
          tileLabel: tile.label,
          tileIndex: tile.index,
          tileTotal: tile.total,
        };
      });
      return [...prev, ...additions];
    });
  }, []);

  const handleEnqueueThermalPhoto = useCallback((photo: EnqueuedThermalPhoto, sourceName: string) => {
    const now = Date.now();
    setQueue((prev) => [
      ...prev,
      {
        id: `qx-${now}-${Math.random().toString(36).slice(2, 7)}`,
        name: sourceName,
        fileName: photo.fileName,
        blob: photo.blob,
        width: photo.width,
        height: photo.height,
        createdAt: now,
        order: prev.length,
        status: 'queued',
        targetPrinter: 'x5',
        blackening: photo.blackening,
        tileLabel: photo.label,
      },
    ]);
  }, []);

  const handleEnqueueAllThermalSources = useCallback(
    async (settings: ThermalPhotoSettings, fiscalLogo: HTMLImageElement | null) => {
      if (sources.length === 0 || isBatchQueuing) return;
      setIsBatchQueuing(true);
      try {
        for (const src of sources) {
          const { image, objectUrl } = await loadImageFromBlob(src.blob);
          try {
            const canvas = renderThermalPhotoCanvas(image, settings, fiscalLogo);
            const blob = await thermalCanvasToPngBlob(canvas);
            const base = src.name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 32) || 'photo';
            handleEnqueueThermalPhoto(
              {
                blob,
                fileName: `x5h-${settings.style}-${settings.dithering}-${base}.png`,
                width: canvas.width,
                height: canvas.height,
                label: `X5h · ${t(`thermal.style_${settings.style}`)} · ${t(`thermal.dither_${settings.dithering}`)}`,
                blackening: settings.blackening,
              },
              src.name
            );
          } finally {
            URL.revokeObjectURL(objectUrl);
          }
        }
      } finally {
        setIsBatchQueuing(false);
      }
    },
    [sources, isBatchQueuing, handleEnqueueThermalPhoto, t]
  );

  const handleEnqueueAllSources = useCallback(
    async (settings: PhotoComposeSettings) => {
      if (sources.length === 0 || isBatchQueuing) return;
      setIsBatchQueuing(true);
      try {
        for (const src of sources) {
          const { image, objectUrl } = await loadImageFromBlob(src.blob);
          try {
            const tiles = await renderCollageTiles(image, settings, src.name);
            handleEnqueueTiles(tiles, src.name);
          } finally {
            URL.revokeObjectURL(objectUrl);
          }
        }
      } finally {
        setIsBatchQueuing(false);
      }
    },
    [sources, isBatchQueuing, handleEnqueueTiles]
  );

  const handleMoveItem = useCallback((id: string, direction: -1 | 1) => {
    setQueue((prev) => {
      const idx = prev.findIndex((item) => item.id === id);
      const targetIdx = idx + direction;
      if (idx < 0 || targetIdx < 0 || targetIdx >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(targetIdx, 0, moved);
      return next.map((item, i) => ({ ...item, order: i }));
    });
  }, []);

  const handleDuplicateItem = useCallback((id: string) => {
    setQueue((prev) => {
      const idx = prev.findIndex((item) => item.id === id);
      if (idx < 0) return prev;
      const orig = prev[idx];
      const copy: QueuedPrintItem = {
        ...orig,
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        createdAt: Date.now(),
        status: 'queued',
        errorMessage: undefined,
      };
      const next = [...prev];
      next.splice(idx + 1, 0, copy);
      return next.map((item, i) => ({ ...item, order: i }));
    });
  }, []);

  const handleRemoveItem = useCallback((id: string) => {
    setQueue((prev) => prev.filter((item) => item.id !== id).map((item, i) => ({ ...item, order: i })));
  }, []);

  const handleUpdateStatus = useCallback((ids: string[], status: QueueItemStatus, errorMessage?: string) => {
    const idSet = new Set(ids);
    setQueue((prev) =>
      prev.map((item) =>
        idSet.has(item.id)
          ? { ...item, status, errorMessage: status === 'failed' ? errorMessage : undefined }
          : item
      )
    );
  }, []);

  const handleClearSent = useCallback(() => {
    setQueue((prev) => prev.filter((item) => item.status !== 'sent').map((item, i) => ({ ...item, order: i })));
  }, []);

  const handleClearAll = useCallback(() => {
    setQueue([]);
  }, []);

  const pendingCount = queue.filter((i) => i.status === 'queued' || i.status === 'failed').length;

  return (
    <div className="min-h-screen-safe relative z-[2]">
      <div className="mx-auto max-w-[1500px] px-5 pt-8 pb-28 sm:px-8 xl:pb-12">
        <AppHeader activeTab="photos" title={t('title')} specLine={t('specLine')} />

        <div className="mb-8">
          <LightroomImportCard
            fromShortcut={fromShortcut}
            sharedCount={sharedCount}
            onImportBlobs={addIncomingFiles}
          />
        </div>

        <div className="grid grid-cols-1 gap-14 xl:grid-cols-[minmax(0,1fr)_minmax(0,440px)] xl:gap-16">
          <div className="min-w-0">
            <PhotoComposer
              printerMode={printerMode}
              onPrinterModeChange={setPrinterMode}
              sources={sources}
              activeSourceId={activeSourceId}
              onSelectSource={setActiveSourceId}
              onRemoveSource={handleRemoveSource}
              onAddFiles={addIncomingFiles}
              onEnqueueTiles={handleEnqueueTiles}
              onEnqueueThermalPhoto={handleEnqueueThermalPhoto}
              onEnqueueAllSources={handleEnqueueAllSources}
              onEnqueueAllThermalSources={handleEnqueueAllThermalSources}
              isBatchQueuing={isBatchQueuing}
            />
          </div>

          <div className="xl:sticky xl:top-8 xl:h-[calc(100dvh-4rem)] xl:self-start">
            <PhotoPrintQueue
              printerMode={printerMode}
              items={queue}
              open={queueOpen}
              onClose={() => setQueueOpen(false)}
              onMoveItem={handleMoveItem}
              onDuplicateItem={handleDuplicateItem}
              onRemoveItem={handleRemoveItem}
              onUpdateStatus={handleUpdateStatus}
              onClearSent={handleClearSent}
              onClearAll={handleClearAll}
            />
          </div>
        </div>
      </div>

      {/* Mobile bottom queue bar */}
      <div
        className={`pb-safe fixed inset-x-0 bottom-0 z-30 border-t border-rule bg-paper/95 px-5 pt-3 backdrop-blur-sm transition-opacity xl:hidden ${
          queueOpen ? 'pointer-events-none opacity-0' : 'opacity-100'
        }`}
      >
        <button
          type="button"
          onClick={() => setQueueOpen(true)}
          className="flex h-12 w-full items-center justify-between bg-ink px-4 text-paper transition-colors hover:bg-stamp"
        >
          <span className="font-mono text-[11px] font-medium tracking-[0.09em] uppercase">
            {t('queue.openQueueBar')}
          </span>
          <span className="tabular font-mono text-[13px] font-medium">
            {t('queue.pendingBadge', { pending: pendingCount, total: queue.length })}
          </span>
        </button>
      </div>
    </div>
  );
}
