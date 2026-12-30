/**
 * 384px 1-bit monochrome thermal photo engine for the X5 / X5h printer.
 *
 * Supports:
 * - 6 selectable dithering algorithms (Atkinson, Floyd-Steinberg, Stucki, Burkes, Bayer 4x4, Threshold)
 * - 3 presentation styles:
 *     1. `standalone` — full-bleed 384px dithered photo
 *     2. `frame`      — Polaroid-style instant frame with hairline border, caption, and date
 *     3. `fiscal`     — Macedonian fiscal receipt header on top + dithered photo in place of items + fiscal footer
 */

import type { MonoRaster } from 'web-timini-print/core';
import type { PhotoRotation } from '@/lib/mt53-photo';

export const THERMAL_WIDTH = 384;

export type DitheringAlgorithm =
  | 'atkinson'
  | 'floyd-steinberg'
  | 'stucki'
  | 'burkes'
  | 'bayer-4x4'
  | 'threshold';

export type ThermalPhotoStyle = 'standalone' | 'frame' | 'fiscal';

export const DITHERING_ALGORITHMS: readonly DitheringAlgorithm[] = [
  'atkinson',
  'floyd-steinberg',
  'stucki',
  'burkes',
  'bayer-4x4',
  'threshold',
] as const;

export interface ThermalPhotoSettings {
  style: ThermalPhotoStyle;
  dithering: DitheringAlgorithm;
  rotation: PhotoRotation;
  zoom: number;
  panX: number;
  panY: number;
  /** Photo aspect crop height ratio relative to photo width (`0` = preserve original aspect). */
  aspectRatio: 'auto' | '1:1' | '4:5' | '3:4' | '16:9';
  /** Tone controls applied before dithering. */
  brightness: number; // 50..150 (100 neutral)
  contrast: number; // 50..160 (100 neutral)
  threshold: number; // 60..200 (128 neutral)
  invert: boolean;
  /** Print blackening 1..5 for X5/X5h. */
  blackening: number;
  /** Frame / Polaroid fields */
  frameCaption: string;
  frameDate: string;
  /** Fiscal header & footer fields */
  fiscalTagline: string;
  fiscalStoreName: string;
  fiscalAddress: string;
  fiscalReceiptNumber: string;
  fiscalTaxNumber: string;
  fiscalVatNumber: string;
  fiscalFooterNote: string;
  fiscalDate: string;
  fiscalTime: string;
  showFiscalLogo: boolean;
}

function todayFormatted(): { date: string; time: string } {
  const now = new Date();
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const yyyy = now.getFullYear();
  const hh = String(now.getHours()).padStart(2, '0');
  const min = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return { date: `${dd}-${mm}-${yyyy}`, time: `${hh}:${min}:${ss}` };
}

export function createDefaultThermalSettings(): ThermalPhotoSettings {
  const { date, time } = todayFormatted();
  return {
    style: 'fiscal',
    dithering: 'atkinson',
    rotation: 0,
    zoom: 1,
    panX: 0,
    panY: 0,
    aspectRatio: 'auto',
    brightness: 102,
    contrast: 108,
    threshold: 128,
    invert: false,
    blackening: 5,
    frameCaption: 'CAPTURED ON THERMAL',
    frameDate: date,
    fiscalTagline: 'ФИСКАЛНА СМЕТКА',
    fiscalStoreName: 'ФОТО СТУДИО ДООЕЛ',
    fiscalAddress: 'УЛ. МАКЕДОНИЈА БР. 12, СКОПЈЕ',
    fiscalReceiptNumber: '0042',
    fiscalTaxNumber: '4030000123456',
    fiscalVatNumber: 'МК4030000123456',
    fiscalFooterNote: 'ВИ БЛАГОДАРИМЕ!',
    fiscalDate: date,
    fiscalTime: time,
    showFiscalLogo: true,
  };
}

// 4x4 Bayer ordered dithering matrix normalized to [0..15]
const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

/**
 * Applies the selected 1-bit dithering algorithm in-place to an RGBA `ImageData` buffer,
 * writing pure `#000000` or `#FFFFFF` pixels.
 */
export function ditherImageData(
  imageData: ImageData,
  algorithm: DitheringAlgorithm,
  options: { brightness: number; contrast: number; threshold: number; invert: boolean }
): void {
  const { width, height, data } = imageData;
  const lum = new Float32Array(width * height);

  const brightOffset = (options.brightness - 100) * 1.8;
  const contrastFactor = options.contrast / 100;
  const thresh = options.threshold;

  // Composite on white, convert to luma, apply brightness/contrast/invert
  for (let i = 0, p = 0; p < lum.length; i += 4, p++) {
    const a = data[i + 3] / 255;
    const r = data[i] * a + 255 * (1 - a);
    const g = data[i + 1] * a + 255 * (1 - a);
    const b = data[i + 2] * a + 255 * (1 - a);
    let y = 0.299 * r + 0.587 * g + 0.114 * b;
    y = (y - 128) * contrastFactor + 128 + brightOffset;
    if (options.invert) y = 255 - y;
    lum[p] = Math.max(0, Math.min(255, y));
  }

  const out = new Uint8Array(width * height); // 0 = black, 255 = white

  if (algorithm === 'threshold') {
    for (let p = 0; p < lum.length; p++) {
      out[p] = lum[p] < thresh ? 0 : 255;
    }
  } else if (algorithm === 'bayer-4x4') {
    const bias = thresh - 128;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        const bayerVal = ((BAYER_4X4[y & 3][x & 3] + 0.5) / 16) * 255;
        out[p] = lum[p] - bias < bayerVal ? 0 : 255;
      }
    }
  } else {
    // Error-diffusion kernels
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        const oldVal = lum[p];
        const newVal = oldVal < thresh ? 0 : 255;
        out[p] = newVal;
        const err = oldVal - newVal;

        if (algorithm === 'atkinson') {
          const e = err / 8;
          if (x + 1 < width) lum[p + 1] += e;
          if (x + 2 < width) lum[p + 2] += e;
          if (y + 1 < height) {
            if (x > 0) lum[p + width - 1] += e;
            lum[p + width] += e;
            if (x + 1 < width) lum[p + width + 1] += e;
          }
          if (y + 2 < height) {
            lum[p + width * 2] += e;
          }
        } else if (algorithm === 'floyd-steinberg') {
          if (x + 1 < width) lum[p + 1] += (err * 7) / 16;
          if (y + 1 < height) {
            if (x > 0) lum[p + width - 1] += (err * 3) / 16;
            lum[p + width] += (err * 5) / 16;
            if (x + 1 < width) lum[p + width + 1] += (err * 1) / 16;
          }
        } else if (algorithm === 'burkes') {
          if (x + 1 < width) lum[p + 1] += (err * 8) / 32;
          if (x + 2 < width) lum[p + 2] += (err * 4) / 32;
          if (y + 1 < height) {
            if (x > 1) lum[p + width - 2] += (err * 2) / 32;
            if (x > 0) lum[p + width - 1] += (err * 4) / 32;
            lum[p + width] += (err * 8) / 32;
            if (x + 1 < width) lum[p + width + 1] += (err * 4) / 32;
            if (x + 2 < width) lum[p + width + 2] += (err * 2) / 32;
          }
        } else if (algorithm === 'stucki') {
          if (x + 1 < width) lum[p + 1] += (err * 8) / 42;
          if (x + 2 < width) lum[p + 2] += (err * 4) / 42;
          if (y + 1 < height) {
            if (x > 1) lum[p + width - 2] += (err * 2) / 42;
            if (x > 0) lum[p + width - 1] += (err * 4) / 42;
            lum[p + width] += (err * 8) / 42;
            if (x + 1 < width) lum[p + width + 1] += (err * 4) / 42;
            if (x + 2 < width) lum[p + width + 2] += (err * 2) / 42;
          }
          if (y + 2 < height) {
            if (x > 1) lum[p + width * 2 - 2] += (err * 1) / 42;
            if (x > 0) lum[p + width * 2 - 1] += (err * 2) / 42;
            lum[p + width * 2] += (err * 4) / 42;
            if (x + 1 < width) lum[p + width * 2 + 1] += (err * 2) / 42;
            if (x + 2 < width) lum[p + width * 2 + 2] += (err * 1) / 42;
          }
        }
      }
    }
  }

  for (let i = 0, p = 0; p < out.length; i += 4, p++) {
    const v = out[p];
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
    data[i + 3] = 255;
  }
}

function computePhotoBoxHeight(
  photoWidth: number,
  srcW: number,
  srcH: number,
  settings: ThermalPhotoSettings
): number {
  const isQuarter = settings.rotation === 90 || settings.rotation === 270;
  const effW = isQuarter ? srcH : srcW;
  const effH = isQuarter ? srcW : srcH;

  let h: number;
  switch (settings.aspectRatio) {
    case '1:1':
      h = photoWidth;
      break;
    case '4:5':
      h = Math.round((photoWidth * 5) / 4);
      break;
    case '3:4':
      h = Math.round((photoWidth * 4) / 3);
      break;
    case '16:9':
      h = Math.round((photoWidth * 9) / 16);
      break;
    case 'auto':
    default:
      h = effW > 0 ? Math.round((photoWidth * effH) / effW) : photoWidth;
      break;
  }
  return Math.max(80, Math.min(960, h));
}

function renderDitheredPhotoBlock(
  image: HTMLImageElement | ImageBitmap,
  boxW: number,
  boxH: number,
  settings: ThermalPhotoSettings
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = boxW;
  canvas.height = boxH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, boxW, boxH);

  const srcW = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
  const srcH = image instanceof HTMLImageElement ? image.naturalHeight : image.height;
  if (!srcW || !srcH) return canvas;

  const isQuarter = settings.rotation === 90 || settings.rotation === 270;
  const effW = isQuarter ? srcH : srcW;
  const effH = isQuarter ? srcW : srcH;

  const baseScale = Math.max(boxW / effW, boxH / effH);
  const finalScale = baseScale * settings.zoom;
  const drawW = effW * finalScale;
  const drawH = effH * finalScale;

  const maxShiftX = Math.max(0, (drawW - boxW) / 2);
  const maxShiftY = Math.max(0, (drawH - boxH) / 2);
  const cx = boxW / 2 + settings.panX * maxShiftX;
  const cy = boxH / 2 + settings.panY * maxShiftY;

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.translate(cx, cy);
  ctx.rotate((settings.rotation * Math.PI) / 180);
  ctx.drawImage(image, -(srcW * finalScale) / 2, -(srcH * finalScale) / 2, srcW * finalScale, srcH * finalScale);
  ctx.restore();

  const imgData = ctx.getImageData(0, 0, boxW, boxH);
  ditherImageData(imgData, settings.dithering, {
    brightness: settings.brightness,
    contrast: settings.contrast,
    threshold: settings.threshold,
    invert: settings.invert,
  });
  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

function wrapMonoText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const words = trimmed.split(/\s+/);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Thresholds anti-aliased canvas text/graphics cleanly to pure 1-bit `#000000` / `#FFFFFF`
 * so the rendered canvas matches what the thermal print head puts on paper 1:1.
 */
function binarizeCanvas(canvas: HTMLCanvasElement, cutoff = 160): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const v = lum < cutoff ? 0 : 255;
    d[i] = v;
    d[i + 1] = v;
    d[i + 2] = v;
    d[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

/**
 * Renders the complete 384px-wide 1-bit thermal photo (standalone, Polaroid frame, or fiscal
 * receipt wrapper) onto an offscreen canvas.
 */
export function renderThermalPhotoCanvas(
  image: HTMLImageElement | ImageBitmap,
  settings: ThermalPhotoSettings,
  fiscalLogo?: HTMLImageElement | null
): HTMLCanvasElement {
  const srcW = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
  const srcH = image instanceof HTMLImageElement ? image.naturalHeight : image.height;

  // 1. Standalone full-bleed 384px photo
  if (settings.style === 'standalone') {
    const h = computePhotoBoxHeight(THERMAL_WIDTH, srcW, srcH, settings);
    return renderDitheredPhotoBlock(image, THERMAL_WIDTH, h, settings);
  }

  // 2. Polaroid / Instant Frame
  if (settings.style === 'frame') {
    const sidePad = 18;
    const topPad = 18;
    const photoW = THERMAL_WIDTH - sidePad * 2;
    const photoH = computePhotoBoxHeight(photoW, srcW, srcH, settings);
    const hasCaption = Boolean(settings.frameCaption.trim());
    const hasDate = Boolean(settings.frameDate.trim());
    const chinH = hasCaption || hasDate ? 86 : 56;
    const totalH = topPad + photoH + chinH;

    const canvas = document.createElement('canvas');
    canvas.width = THERMAL_WIDTH;
    canvas.height = totalH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return canvas;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, THERMAL_WIDTH, totalH);

    // Outer frame border
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 2;
    ctx.strokeRect(2, 2, THERMAL_WIDTH - 4, totalH - 4);

    // Draw caption/date before pasting dithered photo, then binarize text cleanly
    ctx.fillStyle = '#000000';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    let textY = topPad + photoH + 18;
    if (hasCaption) {
      ctx.font = 'bold 18px "PixelFont", "Courier New", monospace';
      ctx.fillText(settings.frameCaption.trim().slice(0, 34), THERMAL_WIDTH / 2, textY);
      textY += 26;
    }
    if (hasDate) {
      ctx.font = '14px "PixelFont", "Courier New", monospace';
      ctx.fillText(settings.frameDate.trim(), THERMAL_WIDTH / 2, textY);
    }

    binarizeCanvas(canvas, 175);

    // Paste crisp dithered photo + inner hairline border
    const photoBlock = renderDitheredPhotoBlock(image, photoW, photoH, settings);
    ctx.drawImage(photoBlock, sidePad, topPad);
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 2;
    ctx.strokeRect(sidePad - 1, topPad - 1, photoW + 2, photoH + 2);

    return canvas;
  }

  // 3. Fiscal Receipt Wrapper (header + dithered photo in place of items + footer)
  const padX = 12;
  const photoW = THERMAL_WIDTH - padX * 2;
  const photoH = computePhotoBoxHeight(photoW, srcW, srcH, settings);

  // Measure text lines first
  const measureCanvas = document.createElement('canvas');
  measureCanvas.width = THERMAL_WIDTH;
  measureCanvas.height = 10;
  const mctx = measureCanvas.getContext('2d');

  const headerLines: Array<{ text: string; bold?: boolean; size?: number }> = [];
  if (settings.fiscalTagline.trim()) {
    headerLines.push({ text: settings.fiscalTagline.trim(), bold: true, size: 22 });
  }
  if (settings.fiscalReceiptNumber.trim()) {
    headerLines.push({ text: `#${settings.fiscalReceiptNumber.trim()}`, bold: true, size: 18 });
  }
  if (mctx) {
    mctx.font = '16px "PixelFont", "Courier New", monospace';
    for (const line of wrapMonoText(mctx, settings.fiscalStoreName, THERMAL_WIDTH - padX * 2)) {
      headerLines.push({ text: line, bold: true, size: 16 });
    }
    for (const line of wrapMonoText(mctx, settings.fiscalAddress, THERMAL_WIDTH - padX * 2)) {
      headerLines.push({ text: line, size: 15 });
    }
  }
  if (settings.fiscalTaxNumber.trim()) {
    headerLines.push({ text: `ДАНОЧЕН БРОЈ: ${settings.fiscalTaxNumber.trim()}`, size: 15 });
  }
  if (settings.fiscalVatNumber.trim()) {
    headerLines.push({ text: `ДДВ БРОЈ: ${settings.fiscalVatNumber.trim()}`, size: 15 });
  }

  const footerLines: Array<{ text: string; bold?: boolean; size?: number }> = [];
  if (mctx && settings.fiscalFooterNote.trim()) {
    mctx.font = 'bold 16px "PixelFont", "Courier New", monospace';
    for (const line of wrapMonoText(mctx, settings.fiscalFooterNote, THERMAL_WIDTH - padX * 2)) {
      footerLines.push({ text: line, bold: true, size: 16 });
    }
  }
  const dateTimeStr = [settings.fiscalDate.trim(), settings.fiscalTime.trim()].filter(Boolean).join('   ');
  if (dateTimeStr) {
    footerLines.push({ text: `ДАТУМ ${dateTimeStr}`, size: 15 });
  }

  const lineGap = 6;
  const headerBlockH =
    18 +
    headerLines.reduce((sum, l) => sum + (l.size ?? 16) + lineGap, 0) +
    22; // dash divider + spacing
  const logoDrawW = settings.showFiscalLogo && fiscalLogo ? 120 : 0;
  const logoDrawH =
    logoDrawW > 0 && fiscalLogo && fiscalLogo.naturalWidth > 0
      ? Math.round((logoDrawW * fiscalLogo.naturalHeight) / fiscalLogo.naturalWidth)
      : 0;
  const footerBlockH =
    26 + // dash divider + spacing
    footerLines.reduce((sum, l) => sum + (l.size ?? 16) + lineGap, 0) +
    (logoDrawH > 0 ? logoDrawH + 16 : 0) +
    24;

  const totalH = headerBlockH + photoH + footerBlockH;
  const canvas = document.createElement('canvas');
  canvas.width = THERMAL_WIDTH;
  canvas.height = totalH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, THERMAL_WIDTH, totalH);
  ctx.fillStyle = '#000000';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';

  const dashes = '----------------------------------------';

  // Top fiscal header
  let y = 16;
  for (const line of headerLines) {
    const size = line.size ?? 16;
    ctx.font = `${line.bold ? 'bold ' : ''}${size}px "PixelFont", "Courier New", monospace`;
    ctx.fillText(line.text, THERMAL_WIDTH / 2, y);
    y += size + lineGap;
  }
  ctx.font = '15px "PixelFont", "Courier New", monospace';
  ctx.fillText(dashes, THERMAL_WIDTH / 2, y + 2);
  const photoTopY = headerBlockH;

  // Bottom fiscal footer
  let fy = photoTopY + photoH + 10;
  ctx.font = '15px "PixelFont", "Courier New", monospace';
  ctx.fillText(dashes, THERMAL_WIDTH / 2, fy);
  fy += 22;

  for (const line of footerLines) {
    const size = line.size ?? 16;
    ctx.font = `${line.bold ? 'bold ' : ''}${size}px "PixelFont", "Courier New", monospace`;
    ctx.fillText(line.text, THERMAL_WIDTH / 2, fy);
    fy += size + lineGap;
  }

  if (logoDrawW > 0 && logoDrawH > 0 && fiscalLogo) {
    ctx.drawImage(fiscalLogo, Math.round((THERMAL_WIDTH - logoDrawW) / 2), fy + 8, logoDrawW, logoDrawH);
  }

  // Binarize all header/footer text & logo crisply to 1-bit
  binarizeCanvas(canvas, 170);

  // Paste the dithered photo cleanly into the center slot
  const photoBlock = renderDitheredPhotoBlock(image, photoW, photoH, settings);
  ctx.drawImage(photoBlock, padX, photoTopY);

  return canvas;
}

export function thermalCanvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to encode thermal PNG'));
    }, 'image/png');
  });
}

/**
 * Converts a pre-dithered 384px-wide PNG Blob into a bit-exact `MonoRaster` (1 = black, 0 = white)
 * so `web-timini-print` prints the user's chosen dithering algorithm pixel-for-pixel without
 * re-applying Atkinson dithering.
 */
export async function blobToExactThermalRaster(blob: Blob): Promise<MonoRaster | null> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode thermal PNG'));
      el.src = url;
    });

    if (img.naturalWidth !== THERMAL_WIDTH) {
      return null;
    }

    const canvas = document.createElement('canvas');
    canvas.width = THERMAL_WIDTH;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);

    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = new Uint8Array(canvas.width * canvas.height);
    for (let i = 0, p = 0; p < pixels.length; i += 4, p++) {
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      pixels[p] = lum < 128 ? 1 : 0;
    }

    return { width: canvas.width, height: canvas.height, pixels };
  } finally {
    URL.revokeObjectURL(url);
  }
}
