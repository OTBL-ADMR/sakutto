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

function quadRect(quad: OcrQuad): Rect {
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
  const minSize = Math.max(6, options.minSize ?? Math.min(12, sourceSize * 0.5));
  let size = Math.max(minSize, Math.min(sourceSize * 1.05, box.height / spacing));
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
 * Paints the translated image: the base pixels (text already removed, or the original), a
 * flat cover over each source line when nothing removed it, then the fitted translation.
 */
export function drawOverlay(
  context: Context2D,
  base: ImageData,
  original: ImageDataLike,
  drawing: OverlayDrawing,
): void {
  context.putImageData(base, 0, 0);
  const font = (size: number): string =>
    `${String(drawing.fontWeight ?? 600)} ${String(size)}px ${drawing.fontFamily}`;
  const measure: MeasureText = (text, size) => {
    context.font = font(size);
    return context.measureText(text).width;
  };
  for (const block of drawing.blocks) {
    const translation = drawing.translations.get(block.id)?.trim();
    if (!translation) continue;
    const box = textBox(block, original.width, original.height);
    const background = ringColor(original, block.box);
    const fitted = fitText(translation, box, block.lineSize, measure);
    if (!drawing.cleaned || block.cover) {
      context.fillStyle = cssColor(background);
      const pad = Math.max(1, Math.round(block.lineSize * 0.15));
      for (const line of block.lineBoxes) {
        context.fillRect(line.x - pad, line.y - pad, line.width + pad * 2, line.height + pad * 2);
      }
    }
    const textHeight = fitted.lines.length * fitted.lineHeight;
    if (fitted.overflow) {
      // Overflowing text spills past the cover; give it its own backing so it stays legible.
      context.fillStyle = cssColor(background);
      context.fillRect(box.x, box.y, box.width, Math.max(box.height, textHeight));
    }
    const top = box.y + Math.max(0, (box.height - textHeight) / 2);
    const ink = inkFor(background);
    context.font = font(fitted.fontSize);
    context.textBaseline = 'middle';
    context.textAlign = 'center';
    context.lineJoin = 'round';
    context.strokeStyle = cssColor(background);
    context.lineWidth = Math.max(1, fitted.fontSize * 0.16);
    context.fillStyle = ink;
    fitted.lines.forEach((line, index) => {
      const cx = box.x + box.width / 2;
      const cy = top + fitted.lineHeight * (index + 0.5);
      // A halo in the background color keeps text readable over inpainted texture.
      context.strokeText(line, cx, cy);
      context.fillText(line, cx, cy);
    });
  }
}
