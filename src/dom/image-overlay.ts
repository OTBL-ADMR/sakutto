import type { ImageDataLike, OcrQuad, OcrRegion, OcrResult } from '@/engine/ocr/types';

/**
 * In-place image translation: group OCR lines into blocks, translate a block as one segment,
 * and draw the translation back inside the block's box. Everything here is pure geometry and
 * canvas drawing so it runs under unit tests without a page.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OverlayBlock {
  id: string;
  orientation: 'horizontal' | 'vertical';
  /** Union of the line boxes, image pixels. */
  box: Rect;
  /** One box per recognized line, used for the flat-color cover. */
  lineBoxes: Rect[];
  /** Typical glyph size of the source line, image pixels. */
  lineSize: number;
  text: string;
  /**
   * Cover the source lines with a flat color even when the image was inpainted: the eraser
   * only removed what the OCR detector found, and this block came from elsewhere.
   */
  cover?: boolean;
}

const CJK = /[぀-ヿ㐀-鿿豈-﫿＀-￯가-힯]/u;

export function quadRect(quad: OcrQuad): Rect {
  const xs = quad.map((point) => point.x);
  const ys = quad.map((point) => point.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

export function unionRect(rects: readonly Rect[]): Rect {
  const left = Math.min(...rects.map((rect) => rect.x));
  const top = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function overlap(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

/** Joins line texts the way the script expects: no space between CJK line breaks. */
export function joinLines(texts: readonly string[]): string {
  let out = '';
  for (const raw of texts) {
    const text = raw.trim();
    if (!text) continue;
    if (!out) {
      out = text;
      continue;
    }
    const glue = CJK.test(out.at(-1) ?? '') && CJK.test(text[0] ?? '') ? '' : ' ';
    // A hyphen at a Latin line end usually splits one word.
    if (glue === ' ' && /[A-Za-z]-$/u.test(out) && /^[a-z]/u.test(text)) {
      out = out.slice(0, -1) + text;
    } else {
      out += glue + text;
    }
  }
  return out;
}

interface Line {
  orientation: 'horizontal' | 'vertical';
  rect: Rect;
  text: string;
  /** Glyph size: height for horizontal lines, width for vertical columns. */
  size: number;
}

function linesOf(result: OcrResult, requireText: boolean): Line[] {
  const make = (
    items: readonly OcrRegion[],
    orientation: 'horizontal' | 'vertical',
  ): Line | null => {
    const kept = requireText ? items.filter((region) => region.text.trim().length > 0) : items;
    if (kept.length === 0) return null;
    const rect = unionRect(kept.map((region) => quadRect(region.quad)));
    const text = kept
      .map((region) => region.text)
      .join(orientation === 'vertical' ? '' : ' ')
      .trim();
    return {
      orientation,
      rect,
      text,
      size: orientation === 'vertical' ? rect.width : rect.height,
    };
  };
  const lines =
    result.lines.length > 0
      ? result.lines.map((line) => make(line.items, line.orientation))
      : result.regions.map((region) => make([region], region.vertical ? 'vertical' : 'horizontal'));
  return lines.filter((line): line is Line => line !== null && line.size > 0);
}

/**
 * Lines join a block when they sit in the same column (or row, for vertical text), are of
 * a similar size, and the gap between them is under one line. That keeps a paragraph or a
 * speech bubble as one translation segment, so a sentence broken across lines is translated
 * whole, while separate captions stay separate.
 */
export function groupBlocks(
  result: OcrResult,
  options: { requireText?: boolean } = {},
): OverlayBlock[] {
  const blocks: Array<{ lines: Line[]; box: Rect }> = [];
  // Detection-only results carry geometry without text; keep their regions.
  for (const line of linesOf(result, options.requireText ?? true)) {
    const vertical = line.orientation === 'vertical';
    const target = blocks.find((block) => {
      const last = block.lines.at(-1)!;
      if (last.orientation !== line.orientation) return false;
      const ratio = Math.max(last.size, line.size) / Math.max(1, Math.min(last.size, line.size));
      if (ratio > 1.6) return false;
      const size = (last.size + line.size) / 2;
      if (vertical) {
        // Columns run right to left: the next column sits to the left of the last one.
        const gap = Math.max(
          last.rect.x - (line.rect.x + line.rect.width),
          line.rect.x - (last.rect.x + last.rect.width),
        );
        const shared = overlap(
          block.box.y,
          block.box.y + block.box.height,
          line.rect.y,
          line.rect.y + line.rect.height,
        );
        return gap <= size * 0.9 && shared >= Math.min(block.box.height, line.rect.height) * 0.3;
      }
      const gap = line.rect.y - (last.rect.y + last.rect.height);
      const shared = overlap(
        block.box.x,
        block.box.x + block.box.width,
        line.rect.x,
        line.rect.x + line.rect.width,
      );
      return (
        gap >= -size * 0.5 &&
        gap <= size * 0.9 &&
        shared >= Math.min(block.box.width, line.rect.width) * 0.3
      );
    });
    if (target) {
      target.lines.push(line);
      target.box = unionRect([target.box, line.rect]);
    } else {
      blocks.push({ lines: [line], box: line.rect });
    }
  }
  return blocks.map((block, index) => {
    const sizes = block.lines.map((line) => line.size).sort((a, b) => a - b);
    return {
      id: 'block-' + String(index),
      orientation: block.lines[0]!.orientation,
      box: block.box,
      lineBoxes: block.lines.map((line) => line.rect),
      lineSize: sizes[Math.floor(sizes.length / 2)]!,
      text: joinLines(block.lines.map((line) => line.text)),
    };
  });
}

/** Width of `text` at `fontSize` px. Canvas measureText scales linearly with size. */
export type MeasureText = (text: string, fontSize: number) => number;

export interface FittedText {
  fontSize: number;
  lines: string[];
  lineHeight: number;
  /** True when even the minimum size needed more room than the box offers. */
  overflow: boolean;
}

function wrap(text: string, fontSize: number, width: number, measure: MeasureText): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let current = '';
    for (const word of paragraph.split(/(\s+)/u).filter((part) => part.length > 0)) {
      const candidate = current + word;
      if (measure(candidate.trimEnd(), fontSize) <= width) {
        current = candidate;
        continue;
      }
      if (current.trim()) lines.push(current.trimEnd());
      current = '';
      if (!word.trim()) continue;
      if (measure(word, fontSize) <= width) {
        current = word;
        continue;
      }
      // One word wider than the box: break it by characters.
      for (const char of word) {
        if (current && measure(current + char, fontSize) > width) {
          lines.push(current);
          current = char;
        } else {
          current += char;
        }
      }
    }
    if (current.trim()) lines.push(current.trimEnd());
  }
  return lines;
}

/**
 * Largest font that fits the wrapped translation in the box. Starts near the source glyph
 * size: a translation drawn far larger than the original text reads as a different layer.
 */
export function fitText(
  text: string,
  box: Pick<Rect, 'width' | 'height'>,
  sourceSize: number,
  measure: MeasureText,
  options: { minSize?: number; lineHeight?: number } = {},
): FittedText {
  const spacing = options.lineHeight ?? 1.18;
  const minSize = Math.max(5, options.minSize ?? Math.min(12, sourceSize * 0.5));
  // Never larger than the source text: a translation should read like the original.
  let size = Math.max(minSize, Math.min(sourceSize, box.height / spacing));
  for (;;) {
    const lines = wrap(text, size, box.width, measure);
    const fits =
      lines.length * size * spacing <= box.height + size * 0.1 &&
      lines.every((line) => measure(line, size) <= box.width + 0.5);
    if (fits) return { fontSize: size, lines, lineHeight: size * spacing, overflow: false };
    const next = size * 0.92;
    if (next < minSize) {
      const fallback = wrap(text, minSize, box.width, measure);
      return {
        fontSize: minSize,
        lines: fallback,
        lineHeight: minSize * spacing,
        overflow: true,
      };
    }
    size = next;
  }
}

/** The box text is drawn in. Vertical columns are widened: Korean/English is set horizontally. */
export function textBox(block: OverlayBlock, imageWidth: number, imageHeight: number): Rect {
  const pad = Math.max(1, Math.round(block.lineSize * 0.12));
  let { x, y, width, height } = block.box;
  if (block.orientation === 'vertical') {
    const wanted = Math.max(width, height * 0.6);
    x -= (wanted - width) / 2;
    width = wanted;
  }
  x -= pad;
  y -= pad;
  width += pad * 2;
  height += pad * 2;
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  return {
    x: left,
    y: top,
    width: Math.min(imageWidth, x + width) - left,
    height: Math.min(imageHeight, y + height) - top,
  };
}

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

/** Morphological closing of a 0/1 mask with a square of the given radius, in place. */
function close(mask: Uint8Array, width: number, height: number, radius: number): void {
  const stride = width + 1;
  const sum = new Uint32Array(stride * (height + 1));
  const integrate = (): void => {
    for (let y = 0; y < height; y++) {
      let row = 0;
      for (let x = 0; x < width; x++) {
        row += mask[y * width + x]!;
        sum[(y + 1) * stride + (x + 1)] = sum[y * stride + (x + 1)]! + row;
      }
    }
  };
  const count = (x: number, y: number): [number, number] => {
    const ax = Math.max(0, x - radius);
    const ay = Math.max(0, y - radius);
    const bx = Math.min(width, x + radius + 1);
    const by = Math.min(height, y + radius + 1);
    const total =
      sum[by * stride + bx]! -
      sum[ay * stride + bx]! -
      sum[by * stride + ax]! +
      sum[ay * stride + ax]!;
    return [total, (bx - ax) * (by - ay)];
  };
  integrate();
  const grown = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) grown[y * width + x] = count(x, y)[0] > 0 ? 1 : 0;
  }
  mask.set(grown);
  integrate();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [total, area] = count(x, y);
      grown[y * width + x] = total === area ? 1 : 0;
    }
  }
  mask.set(grown);
}

/**
 * Where a translation may be drawn without leaving its speech bubble.
 *
 * Pixels close to the background color sampled right around the source glyphs count as
 * "inside". A flood fill from those pixels within the source lines stops at the bubble's
 * outline. Two candidate boxes come out of that region: the source text area grown one strip at
 * a time while each strip stays inside, and the largest rectangle inside the region that still
 * covers the centre of the text. The caller keeps whichever lets the translation be larger.
 * Text on an open background (no outline) only grows within a bounded window.
 */
export interface BubbleBoxes {
  grown: Rect;
  widest: Rect | null;
}

export function bubbleBoxes(
  image: ImageDataLike,
  block: OverlayBlock,
  background: Rgb,
  tolerance = 30,
): BubbleBoxes {
  const W = image.width;
  const H = image.height;
  const limit = textBox(block, W, H);
  const span = Math.max(block.box.width, block.box.height);
  const x0 = Math.max(0, Math.floor(Math.min(limit.x, block.box.x) - span * 0.25));
  const y0 = Math.max(0, Math.floor(Math.min(limit.y, block.box.y) - span * 0.25));
  const x1 = Math.min(
    W,
    Math.ceil(Math.max(limit.x + limit.width, block.box.x + block.box.width) + span * 0.25),
  );
  const y1 = Math.min(
    H,
    Math.ceil(Math.max(limit.y + limit.height, block.box.y + block.box.height) + span * 0.25),
  );
  const ww = x1 - x0;
  const wh = y1 - y0;
  if (ww < 2 || wh < 2 || block.lineBoxes.length === 0) return { grown: limit, widest: null };

  const pad = Math.max(1, Math.round(block.lineSize * 0.15));
  const lines = block.lineBoxes.map((line) => ({
    x0: Math.max(x0, Math.floor(line.x - pad)),
    y0: Math.max(y0, Math.floor(line.y - pad)),
    x1: Math.min(x1, Math.ceil(line.x + line.width + pad)),
    y1: Math.min(y1, Math.ceil(line.y + line.height + pad)),
  }));
  const passable = new Uint8Array(ww * wh);
  for (let y = 0; y < wh; y++) {
    for (let x = 0; x < ww; x++) {
      const o = ((y + y0) * W + (x + x0)) * 4;
      const d = Math.max(
        Math.abs(image.data[o]! - background.r),
        Math.abs(image.data[o + 1]! - background.g),
        Math.abs(image.data[o + 2]! - background.b),
      );
      if (d <= tolerance) passable[y * ww + x] = 1;
    }
  }
  // Glyph strokes stay walls: marking whole line boxes passable would cut a door in an
  // outline that a line box touches. The fill flows around glyphs instead.
  const region = new Uint8Array(ww * wh);
  const queue = new Int32Array(ww * wh);
  let head = 0;
  let tail = 0;
  for (const line of lines) {
    for (let y = line.y0; y < line.y1; y++) {
      for (let x = line.x0; x < line.x1; x++) {
        const i = (y - y0) * ww + (x - x0);
        if (passable[i] && !region[i]) {
          region[i] = 1;
          queue[tail++] = i;
        }
      }
    }
  }
  while (head < tail) {
    const i = queue[head++]!;
    const x = i % ww;
    const y = (i - x) / ww;
    if (x > 0 && passable[i - 1] && !region[i - 1]) {
      region[i - 1] = 1;
      queue[tail++] = i - 1;
    }
    if (x < ww - 1 && passable[i + 1] && !region[i + 1]) {
      region[i + 1] = 1;
      queue[tail++] = i + 1;
    }
    if (y > 0 && passable[i - ww] && !region[i - ww]) {
      region[i - ww] = 1;
      queue[tail++] = i - ww;
    }
    if (y < wh - 1 && passable[i + ww] && !region[i + ww]) {
      region[i + ww] = 1;
      queue[tail++] = i + ww;
    }
  }
  // The source text itself is drawn over (covered or erased): count it as inside.
  for (const line of lines) {
    for (let y = line.y0; y < line.y1; y++) {
      region.fill(1, (y - y0) * ww + (line.x0 - x0), (y - y0) * ww + (line.x1 - x0));
    }
  }

  // Thin lines drawn inside a bubble (a hand, a fork, speed lines) would stop the box
  // short. A closing fills gaps narrower than a few pixels without crossing the outline:
  // what lies beyond it was never reached by the fill, so erosion takes it back.
  close(region, ww, wh, Math.max(1, Math.round(block.lineSize * 0.08)));

  const stride = ww + 1;
  const sum = new Uint32Array(stride * (wh + 1));
  for (let y = 0; y < wh; y++) {
    let row = 0;
    for (let x = 0; x < ww; x++) {
      row += region[y * ww + x]!;
      sum[(y + 1) * stride + (x + 1)] = sum[y * stride + (x + 1)]! + row;
    }
  }
  const filled = (ax: number, ay: number, bx: number, by: number): number => {
    const area = (bx - ax) * (by - ay);
    if (area <= 0) return 1;
    const total =
      sum[by * stride + bx]! -
      sum[ay * stride + bx]! -
      sum[by * stride + ax]! +
      sum[ay * stride + ax]!;
    return total / area;
  };

  let left = Math.min(...lines.map((l) => l.x0)) - x0;
  let top = Math.min(...lines.map((l) => l.y0)) - y0;
  let right = Math.max(...lines.map((l) => l.x1)) - x0;
  let bottom = Math.max(...lines.map((l) => l.y1)) - y0;
  const cx = Math.floor((left + right) / 2);
  const cy = Math.floor((top + bottom) / 2);
  const step = Math.max(1, Math.round(span / 120));
  const enough = 0.97;
  for (let grew = true; grew;) {
    grew = false;
    if (left - step >= 0 && filled(left - step, top, left, bottom) >= enough) {
      left -= step;
      grew = true;
    }
    if (right + step <= ww && filled(right, top, right + step, bottom) >= enough) {
      right += step;
      grew = true;
    }
    if (top - step >= 0 && filled(left, top - step, right, top) >= enough) {
      top -= step;
      grew = true;
    }
    if (bottom + step <= wh && filled(left, bottom, right, bottom + step) >= enough) {
      bottom += step;
      grew = true;
    }
  }
  // Keep a little air between the text and the outline.
  const inset = (r: { left: number; top: number; right: number; bottom: number }): Rect => {
    const margin = Math.max(1, Math.round(Math.min(r.right - r.left, r.bottom - r.top) * 0.04));
    return {
      x: x0 + r.left + margin,
      y: y0 + r.top + margin,
      width: Math.max(1, r.right - r.left - margin * 2),
      height: Math.max(1, r.bottom - r.top - margin * 2),
    };
  };
  const grown = inset({ left, top, right, bottom });

  // Largest all-inside rectangle covering the text centre (largest rectangle in a histogram,
  // one histogram per row).
  const heights = new Int32Array(ww);
  const stack = new Int32Array(ww + 1);
  let best: { left: number; top: number; right: number; bottom: number } | null = null;
  let bestArea = 0;
  for (let y = 0; y < wh; y++) {
    for (let x = 0; x < ww; x++) heights[x] = region[y * ww + x] ? heights[x]! + 1 : 0;
    if (y < cy) continue;
    let depth = 0;
    for (let x = 0; x <= ww; x++) {
      const h = x < ww ? heights[x]! : 0;
      while (depth > 0 && heights[stack[depth - 1]!]! >= h) {
        const height = heights[stack[--depth]!]!;
        const start = depth > 0 ? stack[depth - 1]! + 1 : 0;
        const area = height * (x - start);
        if (area > bestArea && start <= cx && cx < x && y - height + 1 <= cy) {
          bestArea = area;
          best = { left: start, top: y - height + 1, right: x, bottom: y + 1 };
        }
      }
      stack[depth++] = x;
    }
  }
  return { grown, widest: best ? inset(best) : null };
}

/** The grown box alone; see `bubbleBoxes`. */
export function bubbleBox(
  image: ImageDataLike,
  block: OverlayBlock,
  background: Rgb,
  tolerance = 30,
): Rect {
  return bubbleBoxes(image, block, background, tolerance).grown;
}

/** Drops lines that do not fit the box height, ending the last kept one with an ellipsis. */
function truncateToHeight(fitted: FittedText, height: number): FittedText {
  const maxLines = Math.max(1, Math.floor(height / fitted.lineHeight));
  if (fitted.lines.length <= maxLines) return fitted;
  const lines = fitted.lines.slice(0, maxLines);
  lines[maxLines - 1] = lines[maxLines - 1]!.replace(/.?$/u, '…');
  return { ...fitted, lines };
}

function median(values: number[]): number {
  if (values.length === 0) return 255;
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)]!;
}

/**
 * Background color around a box: the per-channel median of a thin ring just outside it.
 * Glyph pixels inside the box would skew any mean toward the ink color.
 */
export function ringColor(image: ImageDataLike, box: Rect, thickness = 3): Rgb {
  const r: number[] = [];
  const g: number[] = [];
  const b: number[] = [];
  const left = Math.max(0, Math.floor(box.x) - thickness);
  const top = Math.max(0, Math.floor(box.y) - thickness);
  const right = Math.min(image.width - 1, Math.ceil(box.x + box.width) + thickness);
  const bottom = Math.min(image.height - 1, Math.ceil(box.y + box.height) + thickness);
  const step = Math.max(1, Math.floor(((right - left) * 2 + (bottom - top) * 2) / 400));
  const take = (x: number, y: number): void => {
    const offset = (y * image.width + x) * 4;
    r.push(image.data[offset]!);
    g.push(image.data[offset + 1]!);
    b.push(image.data[offset + 2]!);
  };
  for (let t = 0; t < thickness; t++) {
    for (let x = left; x <= right; x += step) {
      if (top + t <= bottom) take(x, top + t);
      if (bottom - t >= top) take(x, bottom - t);
    }
    for (let y = top; y <= bottom; y += step) {
      if (left + t <= right) take(left + t, y);
      if (right - t >= left) take(right - t, y);
    }
  }
  return { r: median(r), g: median(g), b: median(b) };
}

/** Relative luminance (sRGB, WCAG) of a color in 0..1. */
export function luminance({ r, g, b }: Rgb): number {
  const channel = (value: number): number => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function inkFor(background: Rgb): string {
  // Contrast with black is higher than with white above ~0.18 luminance.
  return luminance(background) > 0.18 ? '#111111' : '#ffffff';
}

export function cssColor({ r, g, b }: Rgb): string {
  return `rgb(${String(r)}, ${String(g)}, ${String(b)})`;
}

export interface OverlayDrawing {
  blocks: readonly OverlayBlock[];
  translations: ReadonlyMap<string, string>;
  /** True when `base` already has the source text removed. */
  cleaned: boolean;
  fontFamily: string;
  fontWeight?: number;
}

type Context2D = Pick<
  CanvasRenderingContext2D,
  | 'putImageData'
  | 'fillRect'
  | 'fillText'
  | 'strokeText'
  | 'measureText'
  | 'fillStyle'
  | 'strokeStyle'
  | 'lineWidth'
  | 'lineJoin'
  | 'font'
  | 'textBaseline'
  | 'textAlign'
>;

/**
 * Font size matching the source glyphs. Detector boxes are grown around the ink (the DB
 * unclip), so a line box is about a quarter taller than the glyphs in it.
 */
export const GLYPH_TO_LINE_BOX = 0.78;

function glyphSize(block: OverlayBlock): number {
  return block.lineSize * GLYPH_TO_LINE_BOX;
}

/** Where and how one block's translation is drawn, worked out once per image. */
export interface OverlayLayout {
  block: OverlayBlock;
  background: Rgb;
  /** Box the text is centred in, before any move by the reader. */
  box: Rect;
  fitted: FittedText;
  /** Extent of the drawn text, before any move by the reader. */
  text: Rect;
}

/** How far the reader dragged a block's translation, in image pixels. */
export interface OverlayOffset {
  dx: number;
  dy: number;
}

function fontFor(drawing: Pick<OverlayDrawing, 'fontFamily' | 'fontWeight'>, size: number): string {
  return `${String(drawing.fontWeight ?? 600)} ${String(size)}px ${drawing.fontFamily}`;
}

function fitTranslation(
  translation: string,
  rect: Rect,
  block: OverlayBlock,
  measure: MeasureText,
): FittedText {
  const first = fitText(translation, rect, glyphSize(block), measure);
  return first.overflow
    ? fitText(translation, rect, glyphSize(block), measure, { minSize: 5 })
    : first;
}

function textExtent(box: Rect, fitted: FittedText, measure: MeasureText): Rect {
  const height = fitted.lines.length * fitted.lineHeight;
  const width = Math.max(0, ...fitted.lines.map((line) => measure(line, fitted.fontSize)));
  return {
    x: box.x + (box.width - width) / 2,
    y: box.y + Math.max(0, (box.height - height) / 2),
    width,
    height,
  };
}

function intersectionArea(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

/**
 * The largest part of `box` on one side of `obstacle` that still holds the centre of the
 * block's own source text; `box` itself when no side does.
 */
export function avoid(box: Rect, obstacle: Rect, anchor: Rect): Rect {
  const right = box.x + box.width;
  const bottom = box.y + box.height;
  const cx = anchor.x + anchor.width / 2;
  const cy = anchor.y + anchor.height / 2;
  const sides: Rect[] = [
    { x: box.x, y: box.y, width: obstacle.x - box.x, height: box.height },
    {
      x: obstacle.x + obstacle.width,
      y: box.y,
      width: right - (obstacle.x + obstacle.width),
      height: box.height,
    },
    { x: box.x, y: box.y, width: box.width, height: obstacle.y - box.y },
    {
      x: box.x,
      y: obstacle.y + obstacle.height,
      width: box.width,
      height: bottom - (obstacle.y + obstacle.height),
    },
  ].filter(
    (side) =>
      side.width >= 4 &&
      side.height >= 4 &&
      cx >= side.x &&
      cx <= side.x + side.width &&
      cy >= side.y &&
      cy <= side.y + side.height,
  );
  if (sides.length === 0) return box;
  return sides.reduce((best, side) =>
    side.width * side.height > best.width * best.height ? side : best,
  );
}

/**
 * Fits every translation inside its speech bubble. Separate from painting so that moving a
 * block only repaints: the bubble search runs once per image.
 */
export function layoutOverlay(
  context: Pick<Context2D, 'font' | 'measureText'>,
  original: ImageDataLike,
  drawing: Omit<OverlayDrawing, 'cleaned'>,
): OverlayLayout[] {
  const measure: MeasureText = (text, size) => {
    context.font = fontFor(drawing, size);
    return context.measureText(text).width;
  };
  const layouts: OverlayLayout[] = [];
  for (const block of drawing.blocks) {
    const translation = drawing.translations.get(block.id)?.trim();
    if (!translation) continue;
    // Sample the background right around the glyphs: around the whole block it can fall
    // outside the bubble (a dark shirt under a pale bubble).
    const background = ringColor(
      original,
      block.lineBoxes.length > 0 ? unionRect(block.lineBoxes) : block.box,
    );
    // Stay inside the speech bubble: shrink before spilling over its outline.
    // A model-only block has no glyph geometry to grow from: keep to its own box.
    const candidates = block.cover
      ? { grown: block.box, widest: null }
      : bubbleBoxes(original, block, background);
    const fitIn = (rect: Rect): FittedText => fitTranslation(translation, rect, block, measure);
    const size = (fit: FittedText): number => (fit.overflow ? 0 : fit.fontSize);
    let box = candidates.grown;
    let fitted = fitIn(box);
    if (candidates.widest) {
      const other = fitIn(candidates.widest);
      if (size(other) > size(fitted)) {
        box = candidates.widest;
        fitted = other;
      }
    }
    if (fitted.overflow) fitted = truncateToHeight(fitted, box.height);
    layouts.push({ block, background, box, fitted, text: textExtent(box, fitted, measure) });
  }

  // Keep translations apart: where two drawn texts overlap, each gives up the side of its
  // box the other one occupies and is fitted again (smaller if it must).
  for (let pass = 0; pass < 2; pass++) {
    for (const layout of layouts) {
      for (const other of layouts) {
        if (other === layout || intersectionArea(layout.text, other.text) <= 0) continue;
        const anchor = unionRect(
          layout.block.lineBoxes.length > 0 ? layout.block.lineBoxes : [layout.box],
        );
        const box = avoid(layout.box, other.text, anchor);
        if (box === layout.box) continue;
        const translation = drawing.translations.get(layout.block.id)!.trim();
        let fitted = fitTranslation(translation, box, layout.block, measure);
        if (fitted.overflow) fitted = truncateToHeight(fitted, box.height);
        layout.box = box;
        layout.fitted = fitted;
        layout.text = textExtent(box, fitted, measure);
      }
    }
  }
  return layouts;
}

/**
 * Paints laid-out translations: the base pixels (text already removed, or the original), a
 * flat cover over each source line when nothing removed it, then each translation, moved by
 * the reader's offset if any. A moved translation gets a backdrop in its bubble's color, as
 * it may now sit over artwork.
 */
export function paintOverlay(
  context: Context2D,
  base: ImageData,
  layouts: readonly OverlayLayout[],
  drawing: Pick<OverlayDrawing, 'cleaned' | 'fontFamily' | 'fontWeight'> & {
    offsets?: ReadonlyMap<string, OverlayOffset>;
  },
): void {
  context.putImageData(base, 0, 0);
  for (const { block, background } of layouts) {
    if (drawing.cleaned && !block.cover) continue;
    context.fillStyle = cssColor(background);
    const pad = Math.max(1, Math.round(block.lineSize * 0.15));
    for (const line of block.lineBoxes) {
      context.fillRect(line.x - pad, line.y - pad, line.width + pad * 2, line.height + pad * 2);
    }
  }
  for (const { block, background, fitted, text } of layouts) {
    const offset = drawing.offsets?.get(block.id);
    const dx = offset?.dx ?? 0;
    const dy = offset?.dy ?? 0;
    if (dx !== 0 || dy !== 0) {
      const pad = Math.max(2, Math.round(fitted.fontSize * 0.3));
      context.fillStyle = cssColor(background);
      context.fillRect(
        text.x + dx - pad,
        text.y + dy - pad,
        text.width + pad * 2,
        text.height + pad * 2,
      );
    }
    context.font = fontFor(drawing, fitted.fontSize);
    context.textBaseline = 'middle';
    context.textAlign = 'center';
    context.lineJoin = 'round';
    context.strokeStyle = cssColor(background);
    context.lineWidth = Math.max(1, fitted.fontSize * 0.16);
    context.fillStyle = inkFor(background);
    fitted.lines.forEach((line, index) => {
      const cx = text.x + text.width / 2 + dx;
      const cy = text.y + fitted.lineHeight * (index + 0.5) + dy;
      // A halo in the background color keeps text readable over inpainted texture.
      context.strokeText(line, cx, cy);
      context.fillText(line, cx, cy);
    });
  }
}

/** `layoutOverlay` and `paintOverlay` in one go; returns the layouts. */
export function drawOverlay(
  context: Context2D,
  base: ImageData,
  original: ImageDataLike,
  drawing: OverlayDrawing,
): OverlayLayout[] {
  const layouts = layoutOverlay(context, original, drawing);
  paintOverlay(context, base, layouts, drawing);
  return layouts;
}
