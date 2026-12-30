'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { TiMiniPrinter, bluetoothAvailability, preparePngImage } from 'web-timini-print';
import { Button } from '@/components/ui/button';
import { MT53_PACK_SHEETS } from '@/lib/mt53-photo';
import { QueueItemStatus, QueueTargetPrinter, QueuedPrintItem } from '@/lib/photo-queue-db';
import { blobToExactThermalRaster } from '@/lib/thermal-photo';
import {
  MT53_BLE_CHANNELS,
  Mt53BleChannel,
  Mt53BlePrinter,
  Mt53DeviceInfo,
  blobToMt53JpegBytes,
} from '@/lib/mt53-ble';
import {
  BleGattInspection,
  blobToPngFile,
  canSharePhotoFiles,
  downloadBlobFile,
  downloadQueueItems,
  inspectMt53BluetoothDevice,
  shareQueueItems,
} from '@/lib/mt53-printer';
import { FEED_STEPS, PRINT_BLACKENING, PRINTER_OPTIONS, describePrinterError } from '@/lib/printer';

interface PhotoPrintQueueProps {
  printerMode: QueueTargetPrinter;
  items: QueuedPrintItem[];
  open: boolean;
  onClose: () => void;
  onMoveItem: (id: string, direction: -1 | 1) => void;
  onDuplicateItem: (id: string) => void;
  onRemoveItem: (id: string) => void;
  onUpdateStatus: (ids: string[], status: QueueItemStatus, errorMessage?: string) => void;
  onClearSent: () => void;
  onClearAll: () => void;
}

type BleState = 'checking' | 'unsupported' | 'idle' | 'connecting' | 'ready' | 'printing';

export default function PhotoPrintQueue({
  printerMode,
  items,
  open,
  onClose,
  onMoveItem,
  onDuplicateItem,
  onRemoveItem,
  onUpdateStatus,
  onClearSent,
  onClearAll,
}: PhotoPrintQueueProps) {
  const t = useTranslations('photos.queue');
  const tPrinter = useTranslations();

  const [shareSupported, setShareSupported] = useState(false);
  const [actionNote, setActionNote] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);

  // HPRT MT53 direct BLE printer
  const mt53Ref = useRef<Mt53BlePrinter | null>(null);
  const mt53UnsubRef = useRef<(() => void) | null>(null);
  const mt53LogUnsubRef = useRef<(() => void) | null>(null);
  const mt53SkipWaitRef = useRef<AbortController | null>(null);
  const [mt53State, setMt53State] = useState<BleState>('checking');
  const [mt53Info, setMt53Info] = useState<Mt53DeviceInfo | null>(null);
  const [mt53Progress, setMt53Progress] = useState<{
    current: number;
    total: number;
    percent: number;
    phase: 'sending' | 'printing';
    printerStatusLabel?: string;
  } | null>(null);
  const [mt53Message, setMt53Message] = useState<string | null>(null);
  const [mt53Logs, setMt53Logs] = useState<string[]>([]);

  // X5 / X5h direct BLE queue runner
  const x5Ref = useRef<TiMiniPrinter | null>(null);
  const x5UnsubRef = useRef<(() => void) | null>(null);
  const [x5State, setX5State] = useState<BleState>('checking');
  const [x5DeviceName, setX5DeviceName] = useState('');
  const [x5Progress, setX5Progress] = useState<{ current: number; total: number; percent: number } | null>(null);
  const [x5Message, setX5Message] = useState<string | null>(null);

  // Optional MT53 BLE GATT inspector
  const [inspectingMt53, setInspectingMt53] = useState(false);
  const [mt53Report, setMt53Report] = useState<BleGattInspection | null>(null);
  const [mt53InspectError, setMt53InspectError] = useState<string | null>(null);

  // Maintain object URLs for thumbnails cleanly
  const thumbUrls = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      map.set(item.id, URL.createObjectURL(item.blob));
    }
    return map;
  }, [items]);

  useEffect(() => {
    return () => {
      thumbUrls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [thumbUrls]);

  useEffect(() => {
    setShareSupported(canSharePhotoFiles());
    const reason = bluetoothAvailability();
    const initial: BleState = reason ? 'unsupported' : 'idle';
    setMt53State(initial);
    setX5State(initial);
  }, []);

  useEffect(() => {
    return () => {
      mt53UnsubRef.current?.();
      mt53UnsubRef.current = null;
      mt53LogUnsubRef.current?.();
      mt53LogUnsubRef.current = null;
      mt53Ref.current?.disconnect().catch(() => {});
      mt53Ref.current = null;

      x5UnsubRef.current?.();
      x5UnsubRef.current = null;
      x5Ref.current?.disconnect().catch(() => {});
      x5Ref.current = null;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const pendingItems = items.filter((item) => item.status === 'queued' || item.status === 'failed');
  const mt53PendingItems = pendingItems.filter((item) => (item.targetPrinter ?? 'mt53') === 'mt53');
  const x5PendingItems = pendingItems.filter((item) => item.targetPrinter === 'x5');
  const effectiveX5Pending = x5PendingItems.length > 0 ? x5PendingItems : pendingItems;
  const sentCount = items.filter((item) => item.status === 'sent').length;
  const packsNeeded = mt53PendingItems.length > 0 ? (mt53PendingItems.length / MT53_PACK_SHEETS).toFixed(1) : '0';

  // --- MT53 Direct BLE handlers ---
  async function releaseMt53() {
    mt53UnsubRef.current?.();
    mt53UnsubRef.current = null;
    mt53LogUnsubRef.current?.();
    mt53LogUnsubRef.current = null;
    const printer = mt53Ref.current;
    mt53Ref.current = null;
    await printer?.disconnect().catch(() => {});
  }

  async function handleConnectMt53() {
    if (mt53State === 'connecting' || mt53State === 'printing') return;
    setMt53State('connecting');
    setMt53Message(null);
    setMt53Logs([]);
    try {
      const printer = await Mt53BlePrinter.requestPrinter();
      mt53LogUnsubRef.current = printer.onLog((entry) => {
        setMt53Logs((prev) => [...prev.slice(-7), entry]);
      });
      const info = await printer.connect();
      mt53UnsubRef.current = printer.onDisconnected(() => {
        mt53UnsubRef.current = null;
        mt53LogUnsubRef.current?.();
        mt53LogUnsubRef.current = null;
        mt53Ref.current = null;
        setMt53State('idle');
        setMt53Info(null);
        setMt53Message(tPrinter('printer.errorDisconnected'));
      });
      mt53Ref.current = printer;
      setMt53Info(info);
      setMt53State('ready');
    } catch (err) {
      setMt53Message(err instanceof Error ? err.message : String(err));
      setMt53State('idle');
    }
  }

  async function handleDisconnectMt53() {
    if (mt53State === 'printing') return;
    await releaseMt53();
    setMt53State('idle');
    setMt53Info(null);
    setMt53Message(null);
    setMt53Logs([]);
  }

  async function handleSwitchMt53Channel(channelId: Mt53BleChannel['id']) {
    const printer = mt53Ref.current;
    if (!printer || mt53State !== 'ready') return;
    try {
      const updated = await printer.selectChannel(channelId);
      setMt53Info(updated);
      setMt53Message(null);
    } catch (err) {
      setMt53Message(err instanceof Error ? err.message : String(err));
    }
  }

  async function handlePrintQueueToMt53() {
    const printer = mt53Ref.current;
    const batch = mt53PendingItems.length > 0 ? mt53PendingItems : pendingItems;
    if (mt53State !== 'ready' || !printer || batch.length === 0) return;

    setMt53State('printing');
    setMt53Message(null);

    for (let i = 0; i < batch.length; i++) {
      const item = batch[i];
      onUpdateStatus([item.id], 'printing');
      setMt53Progress({ current: i + 1, total: batch.length, percent: 0, phase: 'sending' });

      const skipController = new AbortController();
      mt53SkipWaitRef.current = skipController;

      try {
        const jpegBytes = await blobToMt53JpegBytes(item.blob);
        await printer.printJpeg(jpegBytes, {
          waitForCompletion: true,
          skipWaitSignal: skipController.signal,
          onProgress: (sent, total) => {
            const percent = total > 0 ? Math.round((sent / total) * 100) : 0;
            setMt53Progress((prev) => ({
              current: i + 1,
              total: batch.length,
              percent,
              phase: percent >= 100 ? 'printing' : 'sending',
              printerStatusLabel: prev?.printerStatusLabel,
            }));
          },
          onAutoStatus: (_code, label) => {
            setMt53Progress((prev) =>
              prev
                ? { ...prev, phase: 'printing', printerStatusLabel: label }
                : { current: i + 1, total: batch.length, percent: 100, phase: 'printing', printerStatusLabel: label }
            );
          },
        });
        onUpdateStatus([item.id], 'sent');
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        onUpdateStatus([item.id], 'failed', text);
        mt53SkipWaitRef.current = null;
        setMt53Progress(null);
        setMt53State('ready');
        setMt53Message(text);
        return;
      } finally {
        mt53SkipWaitRef.current = null;
      }
    }

    setMt53Progress(null);
    setMt53State('ready');
    setMt53Message(t('mt53QueueFinished', { count: batch.length }));
  }

  // --- Share / Download handlers ---
  async function handleSharePending() {
    if (pendingItems.length === 0 || isExporting) return;
    setIsExporting(true);
    setActionNote(null);
    try {
      const result = await shareQueueItems(pendingItems);
      if (result === 'shared') {
        onUpdateStatus(
          pendingItems.map((i) => i.id),
          'sent'
        );
        setActionNote(t('sharedSuccess', { count: pendingItems.length }));
      }
    } catch (err) {
      setActionNote(err instanceof Error ? err.message : t('shareFailed'));
    } finally {
      setIsExporting(false);
    }
  }

  async function handleDownloadPending() {
    if (pendingItems.length === 0 || isExporting) return;
    setIsExporting(true);
    setActionNote(null);
    try {
      await downloadQueueItems(pendingItems);
      onUpdateStatus(
        pendingItems.map((i) => i.id),
        'sent'
      );
      setActionNote(t('downloadedSuccess', { count: pendingItems.length }));
    } catch (err) {
      setActionNote(err instanceof Error ? err.message : t('downloadFailed'));
    } finally {
      setIsExporting(false);
    }
  }

  async function handleShareOrDownloadSingle(item: QueuedPrintItem) {
    setActionNote(null);
    if (shareSupported) {
      try {
        const result = await shareQueueItems([item]);
        if (result === 'shared') {
          onUpdateStatus([item.id], 'sent');
        }
        return;
      } catch {
        // Fall through to direct download
      }
    }
    downloadBlobFile(item.blob, item.fileName);
    onUpdateStatus([item.id], 'sent');
  }

  // --- X5 / X5h Direct BLE handlers ---
  async function releaseX5() {
    x5UnsubRef.current?.();
    x5UnsubRef.current = null;
    const printer = x5Ref.current;
    x5Ref.current = null;
    await printer?.disconnect().catch(() => {});
  }

  async function handleConnectX5() {
    if (x5State === 'connecting' || x5State === 'printing') return;
    setX5State('connecting');
    setX5Message(null);
    try {
      const printer = await TiMiniPrinter.requestPrinter(PRINTER_OPTIONS);
      await printer.connect();
      x5UnsubRef.current = printer.onDisconnected(() => {
        x5UnsubRef.current = null;
        x5Ref.current = null;
        setX5State('idle');
        setX5DeviceName('');
        setX5Message(tPrinter('printer.errorDisconnected'));
      });
      x5Ref.current = printer;
      setX5DeviceName(printer.device.name ?? 'X5h');
      setX5State('ready');
    } catch (err) {
      const msg = describePrinterError(err);
      setX5Message(tPrinter(msg.key, msg.values));
      setX5State('idle');
    }
  }

  async function handleDisconnectX5() {
    if (x5State === 'printing') return;
    await releaseX5();
    setX5State('idle');
    setX5DeviceName('');
    setX5Message(null);
  }

  async function handlePrintQueueToX5() {
    const printer = x5Ref.current;
    const batch = effectiveX5Pending;
    if (x5State !== 'ready' || !printer || batch.length === 0) return;

    setX5State('printing');
    setX5Message(null);

    for (let i = 0; i < batch.length; i++) {
      const item = batch[i];
      onUpdateStatus([item.id], 'printing');
      setX5Progress({ current: i + 1, total: batch.length, percent: 0 });

      try {
        // Use bit-exact MonoRaster for 384px pre-dithered thermal photos so the user's chosen
        // dithering algorithm (Floyd-Steinberg, Bayer, Stucki, etc.) prints pixel-for-pixel.
        const exactRaster = await blobToExactThermalRaster(item.blob);
        const raster = exactRaster ?? (await preparePngImage(await blobToPngFile(item.blob, item.fileName))).raster;

        await printer.printRasterImage(raster, {
          blackening: item.blackening ?? PRINT_BLACKENING,
          progress: (sent, total) =>
            setX5Progress({
              current: i + 1,
              total: batch.length,
              percent: total > 0 ? Math.round((sent / total) * 100) : 0,
            }),
        });
        await printer.feed(FEED_STEPS);
        onUpdateStatus([item.id], 'sent');
      } catch (err) {
        const desc = describePrinterError(err);
        const text = tPrinter(desc.key, desc.values);
        onUpdateStatus([item.id], 'failed', text);
        await releaseX5();
        setX5State('idle');
        setX5DeviceName('');
        setX5Progress(null);
        setX5Message(text);
        return;
      }
    }

    setX5Progress(null);
    setX5State('ready');
    setX5Message(t('x5QueueFinished', { count: batch.length }));
  }

  async function handleInspectMt53() {
    setInspectingMt53(true);
    setMt53InspectError(null);
    setMt53Report(null);
    try {
      const report = await inspectMt53BluetoothDevice();
      setMt53Report(report);
    } catch (err) {
      setMt53InspectError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspectingMt53(false);
    }
  }

  return (
    <>
      {/* Mobile backdrop */}
      <div
        onClick={onClose}
        aria-hidden="true"
        className={`fixed inset-0 z-40 bg-ink/25 transition-opacity duration-300 xl:hidden ${
          open ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      />

      <div
        className={`fixed inset-0 z-50 flex flex-col bg-paper transition-transform duration-300 ease-out xl:static xl:z-auto xl:h-full xl:min-h-0 xl:translate-y-0 xl:bg-transparent xl:transition-none ${
          open ? 'translate-y-0' : 'translate-y-full'
        }`}
      >
        {/* Header */}
        <div className="flex shrink-0 items-baseline justify-between border-b border-rule px-5 py-4 xl:border-b-2 xl:border-ink xl:px-0 xl:pt-0 xl:pb-3">
          <div>
            <h2 className="font-display text-[17px] font-semibold tracking-tight text-ink">
              {t('heading')}
            </h2>
            <p className="label-mono tabular mt-1">
              {t('sheetSummary', { pending: pendingItems.length, total: items.length, packs: packsNeeded })}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('closeQueue')}
            className="label-mono -mr-2 px-2 py-1 text-ink transition-colors hover:text-stamp xl:hidden"
          >
            ✕
          </button>
        </div>

        {/* Scrollable queue list */}
        <div className="native-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto px-5 py-4 xl:px-0">
          {items.length === 0 ? (
            <div className="border border-dashed border-rule-2 bg-paper-2/60 p-6 text-center">
              <p className="font-mono text-[12px] text-ink-2">{t('emptyTitle')}</p>
              <p className="label-mono mt-1.5">{t('emptyHint')}</p>
            </div>
          ) : (
            items.map((item, idx) => {
              const thumb = thumbUrls.get(item.id);
              return (
                <div
                  key={item.id}
                  className="flex items-center gap-3 border border-rule bg-sheet p-2.5 transition-colors hover:border-rule-2"
                >
                  <div className="relative h-16 w-11 shrink-0 overflow-hidden border border-rule bg-paper-2">
                    {thumb && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={thumb} alt={item.fileName} className="h-full w-full object-cover" />
                    )}
                    <span className="absolute right-0 bottom-0 bg-ink/80 px-1 font-mono text-[9px] text-paper tabular">
                      {idx + 1}
                    </span>
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="truncate font-mono text-[12px] font-medium text-ink">{item.fileName}</p>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      {item.tileLabel && (
                        <span className="border border-rule bg-paper-2 px-1.5 py-0.5 font-mono text-[10px] text-ink-2">
                          {item.tileLabel}
                        </span>
                      )}
                      <span
                        className={`font-mono text-[10px] font-medium tracking-[0.06em] uppercase ${
                          item.status === 'sent'
                            ? 'text-seal'
                            : item.status === 'failed'
                              ? 'text-stamp'
                              : item.status === 'printing'
                                ? 'text-stamp'
                                : 'text-ink-3'
                        }`}
                      >
                        {t(`status_${item.status}`)}
                      </span>
                    </div>
                    {item.errorMessage && (
                      <p className="mt-1 font-mono text-[10px] text-stamp">{item.errorMessage}</p>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => onMoveItem(item.id, -1)}
                        title={t('moveUp')}
                        className="h-6 w-6 border border-rule bg-paper-2 font-mono text-[11px] text-ink disabled:opacity-30 hover:border-ink"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        disabled={idx === items.length - 1}
                        onClick={() => onMoveItem(item.id, 1)}
                        title={t('moveDown')}
                        className="h-6 w-6 border border-rule bg-paper-2 font-mono text-[11px] text-ink disabled:opacity-30 hover:border-ink"
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        onClick={() => onRemoveItem(item.id)}
                        title={t('remove')}
                        className="h-6 w-6 border border-rule bg-paper-2 font-mono text-[11px] text-stamp hover:border-stamp hover:bg-stamp-wash"
                      >
                        ×
                      </button>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleShareOrDownloadSingle(item)}
                        className="label-mono text-ink-2 hover:text-ink"
                      >
                        {shareSupported ? t('shareOne') : t('saveOne')}
                      </button>
                      <button
                        type="button"
                        onClick={() => onDuplicateItem(item.id)}
                        className="label-mono text-ink-3 hover:text-ink"
                      >
                        {t('copyOne')}
                      </button>
                      {item.status === 'sent' && (
                        <button
                          type="button"
                          onClick={() => onUpdateStatus([item.id], 'queued')}
                          className="label-mono text-ink-3 hover:text-stamp"
                        >
                          {t('requeue')}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Footer output controls */}
        <div className="pb-safe shrink-0 space-y-3 border-t border-rule bg-paper px-5 pt-4 xl:bg-transparent xl:px-0 xl:pb-0">
          {/* Primary X5 / X5h BLE block when in Thermal mode */}
          {printerMode === 'x5' && (
            <div className="space-y-2">
              <p className="label-mono">{t('x5BleTitle')}</p>
              {x5State === 'unsupported' || x5State === 'checking' ? (
                <p className="label-mono">
                  {x5State === 'unsupported' ? tPrinter('printer.unsupported') : tPrinter('printer.heading')}
                </p>
              ) : x5State === 'ready' || x5State === 'printing' ? (
                <div className="space-y-2 border border-ink bg-sheet p-3">
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      type="button"
                      disabled={x5State === 'printing' || effectiveX5Pending.length === 0}
                      onClick={handlePrintQueueToX5}
                    >
                      {t('x5PrintQueue', { count: effectiveX5Pending.length })}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={x5State === 'printing'}
                      onClick={handleDisconnectX5}
                    >
                      {tPrinter('printer.disconnect')}
                    </Button>
                  </div>
                  <p className="label-mono">{tPrinter('printer.connectedTo', { device: x5DeviceName })}</p>
                  {x5Progress && (
                    <p className="label-mono tabular text-stamp">
                      {t('x5Progress', {
                        current: x5Progress.current,
                        total: x5Progress.total,
                        percent: x5Progress.percent,
                      })}
                    </p>
                  )}
                </div>
              ) : (
                <Button
                  type="button"
                  className="w-full"
                  disabled={x5State === 'connecting'}
                  onClick={handleConnectX5}
                >
                  {x5State === 'connecting' ? tPrinter('printer.connecting') : t('x5Connect')}
                </Button>
              )}
              {x5Message && (
                <p className="label-mono text-ink-2" role="status">
                  {x5Message}
                </p>
              )}
            </div>
          )}

          {/* Direct HPRT MT53 BLE Print (primary in MT53 mode) */}
          <div className="space-y-2">
            {printerMode === 'mt53' && (
              <>
                <p className="label-mono">{t('mt53OutputHeading')}</p>

                {mt53State === 'ready' || mt53State === 'printing' ? (
                  <div className="space-y-2 border border-ink bg-sheet p-3">
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        type="button"
                        disabled={mt53State === 'printing' || (mt53PendingItems.length === 0 && pendingItems.length === 0)}
                        onClick={handlePrintQueueToMt53}
                      >
                        {t('mt53PrintQueue', {
                          count: mt53PendingItems.length > 0 ? mt53PendingItems.length : pendingItems.length,
                        })}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={mt53State === 'printing'}
                        onClick={handleDisconnectMt53}
                      >
                        {tPrinter('printer.disconnect')}
                      </Button>
                    </div>

                    {mt53Info && (
                      <div className="space-y-1.5">
                        <p className="label-mono text-ink">
                          {mt53Info.name}
                          {mt53Info.battery !== null ? ` · ${mt53Info.battery}%` : ''}
                          {mt53Info.firmware ? ` · FW ${mt53Info.firmware}` : ''}
                        </p>
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="label-mono">{t('mt53ChannelLabel')}:</span>
                          {MT53_BLE_CHANNELS.map((ch) => (
                            <button
                              key={ch.id}
                              type="button"
                              disabled={mt53State === 'printing'}
                              onClick={() => handleSwitchMt53Channel(ch.id)}
                              className={`border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                                mt53Info.channelId === ch.id
                                  ? 'border-ink bg-ink text-paper'
                                  : 'border-rule bg-paper-2 text-ink-3 hover:text-ink'
                              }`}
                            >
                              {ch.id.toUpperCase()}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {mt53Progress && (
                      <div className="flex items-center justify-between gap-2">
                        <p className="label-mono tabular text-stamp">
                          {mt53Progress.phase === 'printing'
                            ? t('mt53PrintingWait', {
                                current: mt53Progress.current,
                                total: mt53Progress.total,
                                status: mt53Progress.printerStatusLabel ?? t('mt53PrintingDefault'),
                              })
                            : t('mt53Progress', {
                                current: mt53Progress.current,
                                total: mt53Progress.total,
                                percent: mt53Progress.percent,
                              })}
                        </p>
                        {mt53Progress.phase === 'printing' && (
                          <button
                            type="button"
                            onClick={() => mt53SkipWaitRef.current?.abort()}
                            className="label-mono shrink-0 text-ink-2 underline hover:text-ink"
                          >
                            {t('mt53SkipWait')}
                          </button>
                        )}
                      </div>
                    )}

                    {mt53Logs.length > 0 && (
                      <pre className="max-h-24 overflow-auto border border-rule bg-paper-2 p-2 font-mono text-[10px] leading-snug text-ink-2">
                        {mt53Logs.join('\n')}
                      </pre>
                    )}
                  </div>
                ) : mt53State !== 'unsupported' && mt53State !== 'checking' ? (
                  <Button
                    type="button"
                    className="w-full"
                    disabled={mt53State === 'connecting'}
                    onClick={handleConnectMt53}
                  >
                    {mt53State === 'connecting' ? tPrinter('printer.connecting') : t('mt53Connect')}
                  </Button>
                ) : null}

                {mt53Message && (
                  <p className="label-mono text-ink-2" role="status">
                    {mt53Message}
                  </p>
                )}
              </>
            )}

            {/* Share to HeyPhoto / Download fallback */}
            {shareSupported ? (
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={pendingItems.length === 0 || isExporting}
                  onClick={handleSharePending}
                >
                  {t('shareToHeyPhoto', { count: pendingItems.length })}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pendingItems.length === 0 || isExporting}
                  onClick={handleDownloadPending}
                >
                  {t('downloadAll', { count: pendingItems.length })}
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                variant="outline"
                className="w-full"
                disabled={pendingItems.length === 0 || isExporting}
                onClick={handleDownloadPending}
              >
                {t('downloadAll', { count: pendingItems.length })}
              </Button>
            )}

            <div className="flex items-center justify-between gap-2">
              {sentCount > 0 ? (
                <button
                  type="button"
                  onClick={onClearSent}
                  className="label-mono text-ink-2 hover:text-ink"
                >
                  {t('clearSent', { count: sentCount })}
                </button>
              ) : (
                <span />
              )}
              {items.length > 0 && (
                <button
                  type="button"
                  onClick={onClearAll}
                  className="label-mono text-stamp hover:underline"
                >
                  {t('clearAll')}
                </button>
              )}
            </div>

            {actionNote && (
              <p className="label-mono text-ink-2" role="status">
                {actionNote}
              </p>
            )}
          </div>

          {/* Advanced BLE tools (X5h + GATT inspector) */}
          <details className="border-t border-rule pt-3">
            <summary className="flex cursor-pointer list-none items-center justify-between [&::-webkit-details-marker]:hidden">
              <span className="label-mono text-ink">{t('directBleHeading')}</span>
              <span className="label-mono">+</span>
            </summary>

            <div className="mt-3 space-y-3">
              {/* X5 / X5h BLE direct queue printing */}
              <div className="space-y-2 border border-rule bg-paper-2 p-3">
                <p className="font-mono text-[11px] font-semibold text-ink">{t('x5BleTitle')}</p>
                {x5State === 'unsupported' || x5State === 'checking' ? (
                  <p className="label-mono">
                    {x5State === 'unsupported' ? tPrinter('printer.unsupported') : tPrinter('printer.heading')}
                  </p>
                ) : x5State === 'ready' || x5State === 'printing' ? (
                  <div className="space-y-2">
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={x5State === 'printing' || pendingItems.length === 0}
                        onClick={handlePrintQueueToX5}
                      >
                        {t('x5PrintQueue', { count: pendingItems.length })}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={x5State === 'printing'}
                        onClick={handleDisconnectX5}
                      >
                        {tPrinter('printer.disconnect')}
                      </Button>
                    </div>
                    <p className="label-mono">{tPrinter('printer.connectedTo', { device: x5DeviceName })}</p>
                  </div>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={x5State === 'connecting'}
                    onClick={handleConnectX5}
                  >
                    {x5State === 'connecting' ? tPrinter('printer.connecting') : t('x5Connect')}
                  </Button>
                )}

                {x5Progress && (
                  <p className="label-mono tabular text-stamp">
                    {t('x5Progress', {
                      current: x5Progress.current,
                      total: x5Progress.total,
                      percent: x5Progress.percent,
                    })}
                  </p>
                )}
                {x5Message && <p className="label-mono text-ink-2">{x5Message}</p>}
              </div>

              {/* MT53 GATT inspector */}
              <div className="space-y-2 border border-rule bg-paper-2 p-3">
                <p className="font-mono text-[11px] font-semibold text-ink">{t('mt53BleTitle')}</p>
                {mt53State !== 'unsupported' && mt53State !== 'checking' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={inspectingMt53}
                    onClick={handleInspectMt53}
                  >
                    {inspectingMt53 ? t('mt53Inspecting') : t('mt53InspectBtn')}
                  </Button>
                )}
                {mt53InspectError && <p className="font-mono text-[11px] text-stamp">{mt53InspectError}</p>}
                {mt53Report && (
                  <pre className="max-h-36 overflow-auto border border-rule bg-sheet p-2 font-mono text-[10px] text-ink">
                    {JSON.stringify(mt53Report, null, 2)}
                  </pre>
                )}
              </div>
            </div>
          </details>

          {/* Mobile close bar */}
          <div className="pt-1 xl:hidden">
            <button
              type="button"
              onClick={onClose}
              className="flex h-11 w-full items-center justify-between bg-ink px-4 text-paper transition-colors hover:bg-stamp"
            >
              <span className="font-mono text-[11px] font-medium tracking-[0.09em] uppercase">
                {t('closeQueue')}
              </span>
              <span className="tabular font-mono text-[12px]">
                {pendingItems.length} / {items.length}
              </span>
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
