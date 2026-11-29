import type { OcrQuad } from '../ocr/types';

export interface PixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface InpaintPlan {
  /** One byte per pixel; 1 marks text to remove. */
  mask: Uint8Array;
  tiles: PixelBox[];
}

export interface InpaintPlanOptions {
  /** Upper bound on model runs for one image. */
  maxTiles?: number;
  minTile?: number;
  maxTile?: number;
}

const DEFAULT_MAX_TILES = 48;
const DEFAULT_MIN_TILE = 96;
const DEFAULT_MAX_TILE = 768;

function quadBox(quad: OcrQuad): PixelBox {
  const xs = quad.map((point) => point.x);
  const ys = quad.map((point) => point.y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return { x: left, y: top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
}

/**
 * Detected boxes hug the glyphs. Anti-aliased edges and descenders sit just outside, and a
 * thin ring of text left in the hole is what makes inpainting look like a smudge.
 */
export function dilatedTextBox(quad: OcrQuad, width: number, height: number): PixelBox | null {
  const box = quadBox(quad);
  const thickness = Math.min(box.width, box.height);
  if (!Number.isFinite(thickness) || thickness <= 0) return null;
  const pad = Math.max(2, Math.round(thickness * 0.15));
  const left = Math.max(0, Math.floor(box.x - pad));
  const top = Math.max(0, Math.floor(box.y - pad));
  const right = Math.min(width, Math.ceil(box.x + box.width + pad));
  const bottom = Math.min(height, Math.ceil(box.y + box.height + pad));
  if (right - left < 1 || bottom - top < 1) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function clampTile(start: number, size: number, limit: number): { start: number; size: number } {
  const clamped = Math.min(size, limit);
  return { start: Math.max(0, Math.min(limit - clamped, Math.round(start))), size: clamped };
}

/** Square windows along one text line, each with surrounding context for the model. */
export function lineTiles(
  box: PixelBox,
  width: number,
  height: number,
  scale: number,
  minTile: number,
  maxTile: number,
): PixelBox[] {
  const horizontal = box.width >= box.height;
  const short = horizontal ? box.height : box.width;
  const long = horizontal ? box.width : box.height;
  const side = Math.round(Math.min(maxTile * scale, Math.max(minTile, short * 3.5 * scale)));
  // Context on each side of the hole, capped so consecutive windows still advance by at
  // least half a window along the line.
  const context = Math.max(
    4,
    Math.round(Math.min((side - Math.min(short, side)) / 2, side * 0.25)),
  );
  const along = Math.max(8, side - context * 2);
  const longStart = horizontal ? box.x : box.y;
  const crossCenter = horizontal ? box.y + box.height / 2 : box.x + box.width / 2;
  const count = Math.max(1, Math.ceil(long / along));
  const span = count * along;
  const first = longStart + long / 2 - span / 2 - context;
  const tiles: PixelBox[] = [];
  for (let index = 0; index < count; index++) {
    const a = clampTile(first + index * along, side, horizontal ? width : height);
    const b = clampTile(crossCenter - side / 2, side, horizontal ? height : width);
    tiles.push(
      horizontal
        ? { x: a.start, y: b.start, width: a.size, height: b.size }
        : { x: b.start, y: a.start, width: b.size, height: a.size },
    );
  }
  return tiles;
}

function contains(outer: PixelBox, inner: PixelBox): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

function intersects(a: PixelBox, b: PixelBox): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** Overlapping square cells over the whole image, keeping only cells that hold text. */
export function gridTiles(
  width: number,
  height: number,
  boxes: readonly PixelBox[],
  side: number,
): PixelBox[] {
  const cellWidth = Math.min(side, width);
  const cellHeight = Math.min(side, height);
  // Neighbouring cells overlap so a hole on a cell border is regenerated with context.
  const stepX = Math.max(1, Math.round(cellWidth * 0.85));
  const stepY = Math.max(1, Math.round(cellHeight * 0.85));
  const tiles: PixelBox[] = [];
  for (let y = 0; ; y += stepY) {
    const top = Math.min(y, height - cellHeight);
    for (let x = 0; ; x += stepX) {
      const left = Math.min(x, width - cellWidth);
      const tile = { x: left, y: top, width: cellWidth, height: cellHeight };
      if (boxes.some((box) => intersects(tile, box))) tiles.push(tile);
      if (left + cellWidth >= width) break;
    }
    if (top + cellHeight >= height) break;
  }
  return tiles;
}

function gapBetween(a: PixelBox, b: PixelBox): number {
  const dx = Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width));
  const dy = Math.max(0, Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height));
  return Math.max(dx, dy);
}

/**
 * Joins lines of one paragraph or speech bubble into one box. Windows then follow the block
 * rather than each line: a two-column bubble needs one or two model runs instead of one or
 * two per column, and each run sees the whole hole with its surroundings.
 */
export function blockBoxes(boxes: readonly PixelBox[]): PixelBox[] {
  const blocks = boxes.map((box) => ({ ...box, thickness: Math.min(box.width, box.height) }));
  for (let merged = true; merged;) {
    merged = false;
    outer: for (let i = 0; i < blocks.length; i++) {
      for (let j = i + 1; j < blocks.length; j++) {
        const a = blocks[i]!;
        const b = blocks[j]!;
        if (gapBetween(a, b) > Math.min(a.thickness, b.thickness) * 0.75) continue;
        const left = Math.min(a.x, b.x);
        const top = Math.min(a.y, b.y);
        blocks[i] = {
          x: left,
          y: top,
          width: Math.max(a.x + a.width, b.x + b.width) - left,
          height: Math.max(a.y + a.height, b.y + b.height) - top,
          thickness: Math.min(a.thickness, b.thickness),
        };
        blocks.splice(j, 1);
        merged = true;
        break outer;
      }
    }
  }
  return blocks.map(({ x, y, width, height }) => ({ x, y, width, height }));
}

/**
 * Mask every recognized line and lay out model windows over them. Each line first gets its
 * own windows, sized from the glyph height. An image with more lines than the tile budget
 * falls back to a coarser grid: less detail per model pixel, but no text left behind. The
 * coarsest grid is one window over the whole image, so only an image without text returns
 * null.
 */
export function planInpaint(
  width: number,
  height: number,
  quads: readonly OcrQuad[],
  options: InpaintPlanOptions = {},
): InpaintPlan | null {
  const maxTiles = Math.max(1, options.maxTiles ?? DEFAULT_MAX_TILES);
  const minTile = options.minTile ?? DEFAULT_MIN_TILE;
  const maxTile = options.maxTile ?? DEFAULT_MAX_TILE;
  const boxes = quads
    .map((quad) => dilatedTextBox(quad, width, height))
    .filter((box): box is PixelBox => box !== null);
  if (boxes.length === 0) return null;

  const mask = new Uint8Array(width * height);
  for (const box of boxes) {
    for (let y = box.y; y < box.y + box.height; y++) {
      mask.fill(1, y * width + box.x, y * width + box.x + box.width);
    }
  }

  const blocks = blockBoxes(boxes);
  for (const scale of [1, 1.5]) {
    const tiles: PixelBox[] = [];
    for (const box of blocks) {
      for (const tile of lineTiles(box, width, height, scale, minTile, maxTile)) {
        // A window already inside a kept one adds nothing; its hole is regenerated there.
        if (tiles.some((kept) => contains(kept, tile))) continue;
        for (let index = tiles.length - 1; index >= 0; index--) {
          if (contains(tile, tiles[index]!)) tiles.splice(index, 1);
        }
        tiles.push(tile);
      }
    }
    if (tiles.length <= maxTiles) return { mask, tiles };
  }
  const longest = Math.max(width, height);
  for (const side of [256, 384, 512, 768, 1024, 1536, 2048]) {
    if (side >= longest) break;
    const tiles = gridTiles(width, height, boxes, side);
    if (tiles.length <= maxTiles) return { mask, tiles };
  }
  return { mask, tiles: gridTiles(width, height, boxes, longest) };
}
