/**
 * HPRT MT53 (2×3" / 50×76 mm, 313 DPI ZINK) photo framing & stitchable collage engine.
 *
 * Pure browser-canvas logic with no React state. Every exported tile is rendered at the exact
 * 626×939 px (2:3) aspect ratio matching 313 DPI ZINK 2×3" photo paper.
 */

export const MT53_DPI = 313;
/** Exact native pixel resolution used by HeyPhoto's MT53Printer.kt (Size(640, 960)). */
export const MT53_WIDTH = 640;
export const MT53_HEIGHT = 960;
export const MT53_PAPER_WIDTH_MM = 50;
export const MT53_PAPER_HEIGHT_MM = 76;
export const MT53_PACK_SHEETS = 10;

export type CollageLayoutId = 'single' | 'strip-2h' | 'strip-3h' | 'strip-2v' | 'grid-2x2' | 'grid-3x2';
export type PhotoFitMode = 'cover' | 'contain';
export type PhotoRotation = 0 | 90 | 180 | 270;
export type ExportFormat = 'image/jpeg' | 'image/png';

export interface CollageLayoutSpec {
  id: CollageLayoutId;
  cols: number;
  rows: number;
  /** Physical stitched size in inches, for quick reference. */
  inchesLabel: string;
  /** Physical stitched size in millimetres. */
  mmLabel: string;
}

export const COLLAGE_LAYOUTS: readonly CollageLayoutSpec[] = [
  { id: 'single', cols: 1, rows: 1, inchesLabel: '2×3"', mmLabel: '50×76 mm' },
  { id: 'strip-2h', cols: 2, rows: 1, inchesLabel: '4×3"', mmLabel: '100×76 mm' },
  { id: 'strip-3h', cols: 3, rows: 1, inchesLabel: '6×3"', mmLabel: '150×76 mm' },
  { id: 'strip-2v', cols: 1, rows: 2, inchesLabel: '2×6"', mmLabel: '50×152 mm' },
  { id: 'grid-2x2', cols: 2, rows: 2, inchesLabel: '4×6"', mmLabel: '100×152 mm' },
  { id: 'grid-3x2', cols: 3, rows: 2, inchesLabel: '6×6"', mmLabel: '150×152 mm' },
] as const;

export function getCollageLayout(id: CollageLayoutId): CollageLayoutSpec {
  return COLLAGE_LAYOUTS.find((l) => l.id === id) ?? COLLAGE_LAYOUTS[0];
}

export interface PhotoComposeSettings {
  layout: CollageLayoutId;
  fitMode: PhotoFitMode;
  rotation: PhotoRotation;
  /** 1.0 = base fit, up to 2.5 = zoomed crop. */
  zoom: number;
  /** Normalized pan offset in [-1, 1]. */
  panX: number;
  panY: number;
  /** Outer white border around the whole photo/collage, in mm (0–4). */
  borderMm: number;
  /** Seam overlap between touching tiles, in mm (0–3). */
  overlapMm: number;
  /** Draw subtle seam alignment ticks & tile index stamp on multi-tile prints. */
  showCutGuides: boolean;
  /** ZINK tone adjustments: 100 = neutral. */
  brightness: number;
  contrast: number;
  saturation: number;
  /** Export MIME type for queued tiles. */
  format: ExportFormat;
}

export const DEFAULT_PHOTO_SETTINGS: PhotoComposeSettings = {
  layout: 'single',
  fitMode: 'cover',
  rotation: 0,
  zoom: 1,
  panX: 0,
  panY: 0,
  borderMm: 0,
  overlapMm: 0,
  showCutGuides: true,
  brightness: 100,
  contrast: 104,
  saturation: 104,
  format: 'image/jpeg',
};

export interface RenderedTile {
  index: number;
  total: number;
  row: number;
  col: number;
  label: string;
  fileName: string;
  width: number;
  height: number;
  blob: Blob;
  previewUrl: string;
}

function mmToPx(mm: number): number {
  return Math.round((mm / 25.4) * MT53_DPI);
}

/**
 * Computes the full stitched composite pixel dimensions before slicing into 626×939 tiles.
 */
export function getCompositeDimensions(settings: PhotoComposeSettings): {
  width: number;
  height: number;
  overlapPx: number;
  borderPx: number;
  cols: number;
  rows: number;
} {
  const { cols, rows } = getCollageLayout(settings.layout);
  const overlapPx = cols * rows > 1 ? mmToPx(settings.overlapMm) : 0;
  const borderPx = mmToPx(settings.borderMm);

  const width = cols * MT53_WIDTH - (cols - 1) * overlapPx;
  const height = rows * MT53_HEIGHT - (rows - 1) * overlapPx;

  return { width, height, overlapPx, borderPx, cols, rows };
}

/**
 * Draws the user's photo onto `canvas` using the full composite geometry, rotation, cover/contain
 * scaling, pan/zoom, outer border, and ZINK tone filter.
 */
function renderCompositeCanvas(
  image: HTMLImageElement | ImageBitmap,
  settings: PhotoComposeSettings,
  scaleFactor = 1
): HTMLCanvasElement {
  const { width, height, borderPx } = getCompositeDimensions(settings);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scaleFactor));
  canvas.height = Math.max(1, Math.round(height * scaleFactor));

  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  // ZINK paper base is white.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const inset = Math.round(borderPx * scaleFactor);
  const innerW = Math.max(1, canvas.width - inset * 2);
  const innerH = Math.max(1, canvas.height - inset * 2);

  const srcW = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
  const srcH = image instanceof HTMLImageElement ? image.naturalHeight : image.height;
  if (!srcW || !srcH) return canvas;

  const isQuarterTurn = settings.rotation === 90 || settings.rotation === 270;
  const effW = isQuarterTurn ? srcH : srcW;
  const effH = isQuarterTurn ? srcW : srcH;

  const baseScale =
    settings.fitMode === 'cover'
      ? Math.max(innerW / effW, innerH / effH)
      : Math.min(innerW / effW, innerH / effH);

  const finalScale = baseScale * settings.zoom;
  const drawW = effW * finalScale;
  const drawH = effH * finalScale;

  // Pan range scales with how much the photo overflows the inner frame (or a gentle shift in contain mode).
  const overflowX = Math.max(0, (drawW - innerW) / 2);
  const overflowY = Math.max(0, (drawH - innerH) / 2);
  const maxShiftX = settings.fitMode === 'cover' ? overflowX : innerW * 0.25;
  const maxShiftY = settings.fitMode === 'cover' ? overflowY : innerH * 0.25;

  const centerX = inset + innerW / 2 + settings.panX * maxShiftX;
  const centerY = inset + innerH / 2 + settings.panY * maxShiftY;

  ctx.save();
  ctx.beginPath();
  ctx.rect(inset, inset, innerW, innerH);
  ctx.clip();

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.filter = `brightness(${settings.brightness}%) contrast(${settings.contrast}%) saturate(${settings.saturation}%)`;

  ctx.translate(centerX, centerY);
  ctx.rotate((settings.rotation * Math.PI) / 180);
  ctx.drawImage(image, -(srcW * finalScale) / 2, -(srcH * finalScale) / 2, srcW * finalScale, srcH * finalScale);
  ctx.restore();

  return canvas;
}

/**
 * Paints an interactive preview of the full stitched layout onto `targetCanvas`, with dashed
 * seam guides and numbered tile badges when splitting into multiple prints.
 */
export function renderCollagePreview(
  image: HTMLImageElement | ImageBitmap,
  settings: PhotoComposeSettings,
  targetCanvas: HTMLCanvasElement,
  selectedTileIndex?: number
): void {
  const { width, height, overlapPx, cols, rows } = getCompositeDimensions(settings);

  // Keep preview crisp on retina displays without allocating a huge 4000px backing store.
  const maxPreviewDim = 960;
  const scale = Math.min(1, maxPreviewDim / Math.max(width, height));

  const composite = renderCompositeCanvas(image, settings, scale);
  targetCanvas.width = composite.width;
  targetCanvas.height = composite.height;

  const ctx = targetCanvas.getContext('2d');
  if (!ctx) return;

  ctx.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
  ctx.drawImage(composite, 0, 0);

  const totalTiles = cols * rows;
  if (totalTiles <= 1) return;

  const tileW = MT53_WIDTH * scale;
  const tileH = MT53_HEIGHT * scale;
  const stepX = (MT53_WIDTH - overlapPx) * scale;
  const stepY = (MT53_HEIGHT - overlapPx) * scale;

  // Draw tile boundaries & optional active highlight
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = c * stepX;
      const y = r * stepY;

      if (selectedTileIndex === idx) {
        ctx.save();
        ctx.strokeStyle = '#c8321e';
        ctx.lineWidth = 3;
        ctx.strokeRect(x + 1.5, y + 1.5, tileW - 3, tileH - 3);
        ctx.restore();
      }

      // Tile badge in top-left corner of each tile
      ctx.save();
      const badgeText = `${idx + 1}/${totalTiles}`;
      ctx.font = '600 13px ui-monospace, monospace';
      const tw = ctx.measureText(badgeText).width;
      const bw = tw + 14;
      const bh = 22;
      ctx.fillStyle = selectedTileIndex === idx ? '#c8321e' : 'rgba(26, 23, 20, 0.82)';
      ctx.fillRect(x + 8, y + 8, bw, bh);
      ctx.fillStyle = '#faf7f2';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeText, x + 15, y + 8 + bh / 2);
      ctx.restore();

      idx++;
    }
  }

  // Seam cut lines
  ctx.save();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.lineWidth = 2;
  ctx.setLineDash([7, 5]);
  for (let c = 1; c < cols; c++) {
    const seamX = c * stepX + (overlapPx * scale) / 2;
    ctx.beginPath();
    ctx.moveTo(seamX, 0);
    ctx.lineTo(seamX, targetCanvas.height);
    ctx.stroke();
  }
  for (let r = 1; r < rows; r++) {
    const seamY = r * stepY + (overlapPx * scale) / 2;
    ctx.beginPath();
    ctx.moveTo(0, seamY);
    ctx.lineTo(targetCanvas.width, seamY);
    ctx.stroke();
  }

  ctx.strokeStyle = 'rgba(26, 23, 20, 0.85)';
  ctx.lineWidth = 1;
  ctx.lineDashOffset = 6;
  for (let c = 1; c < cols; c++) {
    const seamX = c * stepX + (overlapPx * scale) / 2;
    ctx.beginPath();
    ctx.moveTo(seamX, 0);
    ctx.lineTo(seamX, targetCanvas.height);
    ctx.stroke();
  }
  for (let r = 1; r < rows; r++) {
    const seamY = r * stepY + (overlapPx * scale) / 2;
    ctx.beginPath();
    ctx.moveTo(0, seamY);
    ctx.lineTo(targetCanvas.width, seamY);
    ctx.stroke();
  }
  ctx.restore();
}

function drawTileAlignmentGuides(
  ctx: CanvasRenderingContext2D,
  row: number,
  col: number,
  rows: number,
  cols: number,
  overlapPx: number,
  index: number,
  total: number
): void {
  ctx.save();
  const markLen = 14;

  // Draw subtle high-contrast tick marks along touching seam edges
  const drawTick = (x1: number, y1: number, x2: number, y2: number) => {
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(26,23,20,0.85)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  };

  if (overlapPx > 0) {
    // Mark exact seam trim line inside the overlap zone at the corners
    if (col > 0) {
      const sx = Math.round(overlapPx / 2);
      drawTick(sx, 0, sx, markLen);
      drawTick(sx, MT53_HEIGHT - markLen, sx, MT53_HEIGHT);
    }
    if (col < cols - 1) {
      const sx = MT53_WIDTH - Math.round(overlapPx / 2);
      drawTick(sx, 0, sx, markLen);
      drawTick(sx, MT53_HEIGHT - markLen, sx, MT53_HEIGHT);
    }
    if (row > 0) {
      const sy = Math.round(overlapPx / 2);
      drawTick(0, sy, markLen, sy);
      drawTick(MT53_WIDTH - markLen, sy, MT53_WIDTH, sy);
    }
    if (row < rows - 1) {
      const sy = MT53_HEIGHT - Math.round(overlapPx / 2);
      drawTick(0, sy, markLen, sy);
      drawTick(MT53_WIDTH - markLen, sy, MT53_WIDTH, sy);
    }
  }

  // Tiny unobtrusive tile index stamp in bottom-right corner so prints never get mixed up
  const stamp = `${index + 1}/${total}`;
  ctx.font = '600 14px ui-monospace, monospace';
  const tw = ctx.measureText(stamp).width;
  const padX = 6;
  const boxW = tw + padX * 2;
  const boxH = 22;
  const bx = MT53_WIDTH - boxW - 10;
  const by = MT53_HEIGHT - boxH - 10;

  ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
  ctx.fillRect(bx, by, boxW, boxH);
  ctx.fillStyle = 'rgba(26, 23, 20, 0.85)';
  ctx.textBaseline = 'middle';
  ctx.fillText(stamp, bx + padX, by + boxH / 2);
  ctx.restore();
}

function canvasToBlob(canvas: HTMLCanvasElement, format: ExportFormat): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Failed to encode print tile'));
      },
      format,
      format === 'image/jpeg' ? 0.84 : undefined
    );
  });
}

function sanitizeBaseName(name: string): string {
  return (
    name
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'photo'
  );
}

/**
 * Renders the full-resolution 626×939 px MT53 print tiles for the current photo and collage settings.
 */
export async function renderCollageTiles(
  image: HTMLImageElement | ImageBitmap,
  settings: PhotoComposeSettings,
  sourceName = 'photo'
): Promise<RenderedTile[]> {
  const { overlapPx, cols, rows } = getCompositeDimensions(settings);
  const total = cols * rows;
  const composite = renderCompositeCanvas(image, settings, 1);

  const stepX = MT53_WIDTH - overlapPx;
  const stepY = MT53_HEIGHT - overlapPx;
  const base = sanitizeBaseName(sourceName);
  const ext = settings.format === 'image/png' ? 'png' : 'jpg';

  const tiles: RenderedTile[] = [];
  let index = 0;

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const tileCanvas = document.createElement('canvas');
      tileCanvas.width = MT53_WIDTH;
      tileCanvas.height = MT53_HEIGHT;
      const ctx = tileCanvas.getContext('2d');
      if (!ctx) continue;

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, MT53_WIDTH, MT53_HEIGHT);
      ctx.drawImage(composite, col * stepX, row * stepY, MT53_WIDTH, MT53_HEIGHT, 0, 0, MT53_WIDTH, MT53_HEIGHT);

      if (settings.showCutGuides && total > 1) {
        drawTileAlignmentGuides(ctx, row, col, rows, cols, overlapPx, index, total);
      }

      const blob = await canvasToBlob(tileCanvas, settings.format);
      const previewUrl = URL.createObjectURL(blob);
      const label = total > 1 ? `R${row + 1}·C${col + 1} (${index + 1}/${total})` : '2×3"';
      const fileName =
        total > 1 ? `mt53-${base}-tile-${index + 1}of${total}.${ext}` : `mt53-${base}.${ext}`;

      tiles.push({
        index,
        total,
        row,
        col,
        label,
        fileName,
        width: MT53_WIDTH,
        height: MT53_HEIGHT,
        blob,
        previewUrl,
      });

      index++;
    }
  }

  return tiles;
}

/**
 * Loads a File or Blob into an HTMLImageElement so we can draw it to canvas reliably across
 * desktop Safari, Chrome, and iPadOS Safari.
 */
export function loadImageFromBlob(blob: Blob): Promise<{ image: HTMLImageElement; objectUrl: string }> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => resolve({ image: img, objectUrl });
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Could not decode image file'));
    };
    img.src = objectUrl;
  });
}
