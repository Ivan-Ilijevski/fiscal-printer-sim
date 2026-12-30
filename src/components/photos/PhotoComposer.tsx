'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import Section, { FieldGrid } from '@/components/form/Section';
import {
  COLLAGE_LAYOUTS,
  CollageLayoutId,
  DEFAULT_PHOTO_SETTINGS,
  ExportFormat,
  MT53_HEIGHT,
  MT53_WIDTH,
  PhotoComposeSettings,
  PhotoFitMode,
  PhotoRotation,
  RenderedTile,
  getCollageLayout,
  loadImageFromBlob,
  renderCollagePreview,
  renderCollageTiles,
} from '@/lib/mt53-photo';
import { downloadQueueItems } from '@/lib/mt53-printer';

export interface LoadedSourcePhoto {
  id: string;
  name: string;
  blob: Blob;
  thumbUrl: string;
}

interface PhotoComposerProps {
  sources: LoadedSourcePhoto[];
  activeSourceId: string | null;
  onSelectSource: (id: string) => void;
  onRemoveSource: (id: string) => void;
  onAddFiles: (files: Array<{ blob: Blob; name: string }>) => void;
  onEnqueueTiles: (tiles: RenderedTile[], sourceName: string) => void;
  onEnqueueAllSources: (settings: PhotoComposeSettings) => Promise<void>;
  isBatchQueuing: boolean;
}

/** Tiny visual glyph showing how a collage layout splits 2×3" sheets. */
function LayoutGlyph({ cols, rows, active }: { cols: number; rows: number; active: boolean }) {
  return (
    <div
      className="grid gap-[2px]"
      style={{
        gridTemplateColumns: `repeat(${cols}, ${cols === 3 ? 8 : 10}px)`,
        gridTemplateRows: `repeat(${rows}, ${rows === 2 ? 12 : 15}px)`,
      }}
      aria-hidden="true"
    >
      {Array.from({ length: cols * rows }).map((_, i) => (
        <span
          key={i}
          className={`block border ${active ? 'border-paper/80 bg-paper/20' : 'border-rule-2 bg-sheet'}`}
        />
      ))}
    </div>
  );
}

export default function PhotoComposer({
  sources,
  activeSourceId,
  onSelectSource,
  onRemoveSource,
  onAddFiles,
  onEnqueueTiles,
  onEnqueueAllSources,
  isBatchQueuing,
}: PhotoComposerProps) {
  const t = useTranslations('photos');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const dragStateRef = useRef<{ startX: number; startY: number; panX: number; panY: number } | null>(null);

  const [settings, setSettings] = useState<PhotoComposeSettings>(DEFAULT_PHOTO_SETTINGS);
  const [loadedImage, setLoadedImage] = useState<HTMLImageElement | null>(null);
  const [imageDims, setImageDims] = useState<{ w: number; h: number } | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [isRendering, setIsRendering] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const activeSource = sources.find((s) => s.id === activeSourceId) ?? sources[0] ?? null;
  const activeLayout = getCollageLayout(settings.layout);
  const tileCount = activeLayout.cols * activeLayout.rows;

  // Decode the active source blob into an HTMLImageElement
  useEffect(() => {
    if (!activeSource) {
      setLoadedImage(null);
      setImageDims(null);
      return;
    }

    let revoked = false;
    let currentUrl = '';

    loadImageFromBlob(activeSource.blob)
      .then(({ image, objectUrl }) => {
        if (revoked) {
          URL.revokeObjectURL(objectUrl);
          return;
        }
        currentUrl = objectUrl;
        setLoadedImage(image);
        setImageDims({ w: image.naturalWidth, h: image.naturalHeight });
      })
      .catch(() => {
        if (!revoked) {
          setLoadedImage(null);
          setImageDims(null);
        }
      });

    return () => {
      revoked = true;
      if (currentUrl) URL.revokeObjectURL(currentUrl);
    };
  }, [activeSource]);

  // Repaint the interactive collage preview whenever the image or framing settings change
  useEffect(() => {
    const canvas = previewCanvasRef.current;
    if (!canvas || !loadedImage) return;
    renderCollagePreview(loadedImage, settings, canvas);
  }, [loadedImage, settings]);

  const updateSettings = useCallback(<K extends keyof PhotoComposeSettings>(key: K, value: PhotoComposeSettings[K]) => {
    setSettings((prev) => ({ ...prev, [key]: value }));
  }, []);

  function handleFileList(list: FileList | null) {
    if (!list || list.length === 0) return;
    const files: Array<{ blob: Blob; name: string }> = [];
    for (let i = 0; i < list.length; i++) {
      const file = list[i];
      if (file.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/i.test(file.name)) {
        files.push({ blob: file, name: file.name });
      }
    }
    if (files.length > 0) {
      onAddFiles(files);
      setFeedback(null);
    }
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setIsDraggingFile(false);
    handleFileList(e.dataTransfer.files);
  }

  function handleRotate() {
    const next = (((settings.rotation + 90) % 360) as PhotoRotation);
    updateSettings('rotation', next);
  }

  function handleResetFraming() {
    setSettings((prev) => ({
      ...prev,
      rotation: 0,
      zoom: 1,
      panX: 0,
      panY: 0,
    }));
  }

  function handleResetTone() {
    setSettings((prev) => ({
      ...prev,
      brightness: DEFAULT_PHOTO_SETTINGS.brightness,
      contrast: DEFAULT_PHOTO_SETTINGS.contrast,
      saturation: DEFAULT_PHOTO_SETTINGS.saturation,
    }));
  }

  // Pointer drag-to-pan directly on the stitched preview canvas
  function handleCanvasPointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStateRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      panX: settings.panX,
      panY: settings.panY,
    };
  }

  function handleCanvasPointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    const drag = dragStateRef.current;
    const canvas = previewCanvasRef.current;
    if (!drag || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const dx = ((e.clientX - drag.startX) / rect.width) * 2.2;
    const dy = ((e.clientY - drag.startY) / rect.height) * 2.2;
    setSettings((prev) => ({
      ...prev,
      panX: Math.max(-1, Math.min(1, Number((drag.panX + dx).toFixed(2)))),
      panY: Math.max(-1, Math.min(1, Number((drag.panY + dy).toFixed(2)))),
    }));
  }

  function handleCanvasPointerUp(e: React.PointerEvent<HTMLCanvasElement>) {
    if (dragStateRef.current) {
      e.currentTarget.releasePointerCapture(e.pointerId);
      dragStateRef.current = null;
    }
  }

  async function handleAddToQueue() {
    if (!loadedImage || !activeSource || isRendering) return;
    setIsRendering(true);
    setFeedback(null);
    try {
      const tiles = await renderCollageTiles(loadedImage, settings, activeSource.name);
      onEnqueueTiles(tiles, activeSource.name);
      setFeedback(t('composer.queuedFeedback', { count: tiles.length }));
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : t('composer.renderFailed'));
    } finally {
      setIsRendering(false);
    }
  }

  async function handleDownloadTilesNow() {
    if (!loadedImage || !activeSource || isRendering) return;
    setIsRendering(true);
    setFeedback(null);
    try {
      const tiles = await renderCollageTiles(loadedImage, settings, activeSource.name);
      await downloadQueueItems(
        tiles.map((tile, i) => ({
          id: `dl-${i}`,
          name: activeSource.name,
          fileName: tile.fileName,
          blob: tile.blob,
          width: tile.width,
          height: tile.height,
          createdAt: Date.now(),
          order: i,
          status: 'queued',
        }))
      );
      tiles.forEach((tile) => URL.revokeObjectURL(tile.previewUrl));
      setFeedback(t('composer.downloadedFeedback', { count: tiles.length }));
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : t('composer.renderFailed'));
    } finally {
      setIsRendering(false);
    }
  }

  return (
    <div className="space-y-9">
      {/* Hidden multi-file picker */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          handleFileList(e.target.files);
          e.target.value = '';
        }}
      />

      {/* 01 — Photo Source & Interactive Stitch Preview */}
      <Section
        index="01"
        title={t('composer.sourceAndPreview')}
        action={
          <div className="flex items-center gap-2">
            {sources.length > 1 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isBatchQueuing}
                onClick={() => onEnqueueAllSources(settings)}
              >
                {isBatchQueuing
                  ? t('composer.queuingBatch')
                  : t('composer.queueAllSources', { count: sources.length })}
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" onClick={() => fileInputRef.current?.click()}>
              {t('composer.addPhotos')}
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          {/* Filmstrip when multiple photos are loaded */}
          {sources.length > 1 && (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {sources.map((src) => {
                const isActive = activeSource?.id === src.id;
                return (
                  <div
                    key={src.id}
                    className={`group relative shrink-0 border p-1 transition-colors ${
                      isActive ? 'border-stamp bg-stamp-wash' : 'border-rule bg-sheet hover:border-ink'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectSource(src.id)}
                      className="block h-14 w-14 overflow-hidden bg-paper-2"
                      title={src.name}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={src.thumbUrl} alt={src.name} className="h-full w-full object-cover" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onRemoveSource(src.id)}
                      aria-label={t('composer.removeSource')}
                      className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center border border-rule bg-ink font-mono text-[10px] text-paper opacity-0 transition-opacity group-hover:opacity-100"
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Drop zone / live stitched canvas */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingFile(true);
            }}
            onDragLeave={() => setIsDraggingFile(false)}
            onDrop={handleDrop}
            className={`relative flex min-h-[300px] flex-col items-center justify-center border-2 border-dashed p-5 transition-colors ${
              isDraggingFile ? 'border-stamp bg-stamp-wash/60' : 'border-rule-2 bg-paper-2/70'
            }`}
          >
            {loadedImage ? (
              <div className="flex w-full flex-col items-center gap-3">
                <canvas
                  ref={previewCanvasRef}
                  onPointerDown={handleCanvasPointerDown}
                  onPointerMove={handleCanvasPointerMove}
                  onPointerUp={handleCanvasPointerUp}
                  onPointerCancel={handleCanvasPointerUp}
                  className="max-h-[460px] max-w-full cursor-grab border border-ink/25 bg-sheet shadow-sm active:cursor-grabbing"
                  style={{ touchAction: 'none' }}
                />
                <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
                  <span className="label-mono tabular">
                    {activeLayout.inchesLabel} · {activeLayout.mmLabel}
                  </span>
                  <span className="label-mono tabular">
                    {tileCount === 1
                      ? `${MT53_WIDTH}×${MT53_HEIGHT} px`
                      : `${tileCount} × (${MT53_WIDTH}×${MT53_HEIGHT} px)`}
                  </span>
                  {imageDims && (
                    <span className="label-mono tabular">
                      {t('composer.sourceDims', { w: imageDims.w, h: imageDims.h })}
                    </span>
                  )}
                </div>
                <p className="label-mono text-ink-3">{t('composer.dragToPanHint')}</p>
              </div>
            ) : (
              <div className="flex max-w-sm flex-col items-center gap-3 py-8 text-center">
                <p className="font-display text-lg font-semibold text-ink">{t('composer.emptyTitle')}</p>
                <p className="font-mono text-[12px] leading-relaxed text-ink-3">{t('composer.emptyHint')}</p>
                <Button type="button" onClick={() => fileInputRef.current?.click()}>
                  {t('composer.choosePhotos')}
                </Button>
              </div>
            )}
          </div>

          {/* Primary action buttons */}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" disabled={!loadedImage || isRendering} onClick={handleAddToQueue}>
              {isRendering
                ? t('composer.rendering')
                : tileCount === 1
                  ? t('composer.addSingleToQueue')
                  : t('composer.addTilesToQueue', { count: tileCount })}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!loadedImage || isRendering}
              onClick={handleDownloadTilesNow}
            >
              {tileCount === 1 ? t('composer.downloadSingle') : t('composer.downloadTiles', { count: tileCount })}
            </Button>
            {feedback && (
              <span className="label-mono text-seal" role="status">
                {feedback}
              </span>
            )}
          </div>
        </div>
      </Section>

      {/* 02 — Stitchable Collage Layout */}
      <Section index="02" title={t('composer.collageSection')} delay={40}>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          {COLLAGE_LAYOUTS.map((layout) => {
            const active = settings.layout === layout.id;
            const sheets = layout.cols * layout.rows;
            return (
              <button
                key={layout.id}
                type="button"
                onClick={() => updateSettings('layout', layout.id as CollageLayoutId)}
                className={`flex items-center gap-3 border p-3 text-left transition-colors ${
                  active
                    ? 'border-ink bg-ink text-paper'
                    : 'border-rule bg-sheet text-ink hover:border-ink'
                }`}
              >
                <LayoutGlyph cols={layout.cols} rows={layout.rows} active={active} />
                <div className="min-w-0">
                  <p className="font-mono text-[11px] font-semibold tracking-[0.07em] uppercase">
                    {t(`layouts.${layout.id}`)}
                  </p>
                  <p
                    className={`mt-0.5 font-mono text-[10px] tabular ${
                      active ? 'text-paper/75' : 'text-ink-3'
                    }`}
                  >
                    {sheets === 1
                      ? t('composer.oneSheet', { size: layout.inchesLabel })
                      : t('composer.multiSheets', { count: sheets, size: layout.inchesLabel })}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      </Section>

      {/* 03 — Framing, Overlap & Stitching Guides */}
      <Section
        index="03"
        title={t('composer.framingSection')}
        delay={80}
        action={
          <button
            type="button"
            onClick={handleResetFraming}
            className="label-mono text-ink-2 transition-colors hover:text-stamp"
          >
            {t('composer.reset')}
          </button>
        }
      >
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-2">
            {(['cover', 'contain'] as PhotoFitMode[]).map((mode) => (
              <Button
                key={mode}
                type="button"
                size="sm"
                variant={settings.fitMode === mode ? 'default' : 'outline'}
                onClick={() => updateSettings('fitMode', mode)}
              >
                {t(`composer.fit_${mode}`)}
              </Button>
            ))}

            <Button type="button" size="sm" variant="outline" onClick={handleRotate}>
              {t('composer.rotate90', { deg: settings.rotation })}
            </Button>

            <div className="ml-auto flex border border-rule bg-paper-2">
              {(['image/jpeg', 'image/png'] as ExportFormat[]).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => updateSettings('format', fmt)}
                  className={`h-8 px-3 font-mono text-[10px] font-medium tracking-[0.09em] uppercase transition-colors ${
                    settings.format === fmt ? 'bg-ink text-paper' : 'text-ink-3 hover:text-ink'
                  }`}
                >
                  {fmt === 'image/jpeg' ? 'JPG' : 'PNG'}
                </button>
              ))}
            </div>
          </div>

          <FieldGrid>
            <label className="space-y-1.5">
              <div className="flex items-baseline justify-between">
                <span className="label-mono">{t('composer.zoom')}</span>
                <span className="label-mono tabular text-ink">{Math.round(settings.zoom * 100)}%</span>
              </div>
              <input
                type="range"
                min={1}
                max={2.5}
                step={0.05}
                value={settings.zoom}
                onChange={(e) => updateSettings('zoom', Number(e.target.value))}
              />
            </label>

            <label className="space-y-1.5">
              <div className="flex items-baseline justify-between">
                <span className="label-mono">{t('composer.outerBorder')}</span>
                <span className="label-mono tabular text-ink">{settings.borderMm} mm</span>
              </div>
              <input
                type="range"
                min={0}
                max={4}
                step={0.5}
                value={settings.borderMm}
                onChange={(e) => updateSettings('borderMm', Number(e.target.value))}
              />
            </label>

            {tileCount > 1 && (
              <label className="space-y-1.5">
                <div className="flex items-baseline justify-between">
                  <span className="label-mono">{t('composer.seamOverlap')}</span>
                  <span className="label-mono tabular text-ink">{settings.overlapMm} mm</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={3}
                  step={0.5}
                  value={settings.overlapMm}
                  onChange={(e) => updateSettings('overlapMm', Number(e.target.value))}
                />
              </label>
            )}

            {tileCount > 1 && (
              <label className="flex items-center gap-3 self-end pb-1">
                <input
                  type="checkbox"
                  checked={settings.showCutGuides}
                  onChange={(e) => updateSettings('showCutGuides', e.target.checked)}
                />
                <span className="font-mono text-[12px] text-ink">{t('composer.showCutGuides')}</span>
              </label>
            )}
          </FieldGrid>
        </div>
      </Section>

      {/* 04 — ZINK Tone Compensation */}
      <Section index="04" title={t('composer.toneSection')} collapsible defaultOpen={false} delay={120}>
        <div className="space-y-4">
          <p className="font-mono text-[12px] text-ink-3">{t('composer.toneHint')}</p>
          <FieldGrid>
            <label className="space-y-1.5">
              <div className="flex items-baseline justify-between">
                <span className="label-mono">{t('composer.brightness')}</span>
                <span className="label-mono tabular text-ink">{settings.brightness}%</span>
              </div>
              <input
                type="range"
                min={80}
                max={125}
                step={1}
                value={settings.brightness}
                onChange={(e) => updateSettings('brightness', Number(e.target.value))}
              />
            </label>

            <label className="space-y-1.5">
              <div className="flex items-baseline justify-between">
                <span className="label-mono">{t('composer.contrast')}</span>
                <span className="label-mono tabular text-ink">{settings.contrast}%</span>
              </div>
              <input
                type="range"
                min={80}
                max={130}
                step={1}
                value={settings.contrast}
                onChange={(e) => updateSettings('contrast', Number(e.target.value))}
              />
            </label>

            <label className="space-y-1.5">
              <div className="flex items-baseline justify-between">
                <span className="label-mono">{t('composer.saturation')}</span>
                <span className="label-mono tabular text-ink">{settings.saturation}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={140}
                step={2}
                value={settings.saturation}
                onChange={(e) => updateSettings('saturation', Number(e.target.value))}
              />
            </label>

            <div className="flex items-end">
              <Button type="button" size="sm" variant="outline" onClick={handleResetTone}>
                {t('composer.resetTone')}
              </Button>
            </div>
          </FieldGrid>
        </div>
      </Section>
    </div>
  );
}
