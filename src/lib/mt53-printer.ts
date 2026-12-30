/**
 * HPRT MT53 output helpers (native Share Sheet for HeyPhoto / Photos, batch downloads, and an
 * optional Web Bluetooth GATT inspector for MT53 diagnostics).
 */

import type { QueuedPrintItem } from '@/lib/photo-queue-db';

export function queueItemToFile(item: QueuedPrintItem): File {
  const mime = item.blob.type || (item.fileName.endsWith('.png') ? 'image/png' : 'image/jpeg');
  return new File([item.blob], item.fileName, { type: mime });
}

/**
 * Checks whether the current browser supports sharing image files through the OS Share Sheet
 * (e.g., iPadOS Safari → HeyPhoto / Photos / Files).
 */
export function canSharePhotoFiles(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return false;
  if (typeof navigator.canShare !== 'function') return true;
  try {
    const probe = new File([new Uint8Array([0])], 'probe.jpg', { type: 'image/jpeg' });
    return navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

export async function shareQueueItems(items: QueuedPrintItem[]): Promise<'shared' | 'cancelled'> {
  const files = items.map(queueItemToFile);
  try {
    await navigator.share({
      files,
      title: files.length === 1 ? files[0].name : `MT53 Print Queue (${files.length})`,
    });
    return 'shared';
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return 'cancelled';
    }
    throw err;
  }
}

export function downloadBlobFile(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadQueueItems(items: QueuedPrintItem[]): Promise<void> {
  for (let i = 0; i < items.length; i++) {
    downloadBlobFile(items[i].blob, items[i].fileName);
    if (i < items.length - 1) {
      await new Promise((r) => setTimeout(r, 220));
    }
  }
}

/**
 * Converts any queued image blob into a PNG File so `web-timini-print`'s `preparePngImage`
 * can dither and stream it to an X5/X5h thermal printer if the user picks X5h direct BLE output.
 */
export async function blobToPngFile(blob: Blob, baseFileName: string): Promise<File> {
  const pngName = baseFileName.replace(/\.[^.]+$/, '') + '.png';
  if (blob.type === 'image/png') {
    return new File([blob], pngName, { type: 'image/png' });
  }

  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode queued photo'));
      el.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.drawImage(img, 0, 0);
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG conversion failed'))), 'image/png');
    });
    return new File([pngBlob], pngName, { type: 'image/png' });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface BleGattInspection {
  deviceName: string;
  deviceId: string;
  services: Array<{
    uuid: string;
    characteristics: Array<{
      uuid: string;
      properties: string[];
    }>;
  }>;
}

const MT53_CANDIDATE_SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb',
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000ae30-0000-1000-8000-00805f9b34fb',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
];

/**
 * Diagnostic GATT scanner for HPRT MT53 hardware. Lets the user connect to an advertising
 * `MT53_*` BLE peripheral in Chrome/Bluefy and inspect exposed services & characteristics.
 */
export async function inspectMt53BluetoothDevice(): Promise<BleGattInspection> {
  if (typeof navigator === 'undefined' || !navigator.bluetooth) {
    throw new Error('Web Bluetooth is not available in this browser.');
  }

  const device = await navigator.bluetooth.requestDevice({
    filters: [{ namePrefix: 'MT53' }, { namePrefix: 'HPRT' }],
    optionalServices: MT53_CANDIDATE_SERVICES,
  });

  const server = await device.gatt?.connect();
  if (!server) {
    throw new Error('Could not open GATT connection to the selected device.');
  }

  try {
    const services = await server.getPrimaryServices();
    const report: BleGattInspection = {
      deviceName: device.name ?? 'Unknown',
      deviceId: device.id,
      services: [],
    };

    for (const service of services) {
      const chars = await service.getCharacteristics();
      report.services.push({
        uuid: service.uuid,
        characteristics: chars.map((ch) => {
          const props: string[] = [];
          if (ch.properties.read) props.push('read');
          if (ch.properties.write) props.push('write');
          if (ch.properties.writeWithoutResponse) props.push('writeWithoutResponse');
          if (ch.properties.notify) props.push('notify');
          if (ch.properties.indicate) props.push('indicate');
          return { uuid: ch.uuid, properties: props };
        }),
      });
    }

    return report;
  } finally {
    device.gatt?.disconnect();
  }
}
