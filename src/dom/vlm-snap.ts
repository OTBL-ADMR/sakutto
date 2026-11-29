import type { ImageVlmBlock } from '@/shared/image';
import type { OcrResult } from '@/engine/ocr/types';
import { quadRect, unionRect, type OverlayBlock, type Rect } from './image-overlay';

/**
 * Joins a vision model's reading of an image with the OCR detector's geometry.
 *
 * The model reads and translates well but its boxes are rough: on vertical Japanese they stop
 * well short of the end of a column. The detector finds exactly where text is but cannot read
 * stylized text reliably. Each model block claims the detector blocks its (padded) box
 * overlaps most; the claimed geometry becomes the block's box. A model block with no detector
 * support keeps its own box, padded, and is covered with a flat color when drawn.
 */

export interface SnappedBlocks {
  blocks: OverlayBlock[];
  translations: Map<string, string>;
  /** Detector blocks no model block claimed (signatures, stray marks). */
  unclaimed: Rect[];
  /** Correction applied to the model's boxes (identity when they already fit). */
  fit: { x: AxisMap; y: AxisMap };
}

function intersection(a: Rect, b: Rect): number {
  const dx = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const dy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return Math.max(0, dx) * Math.max(0, dy);
}

/** Empty space between two rectangles (0 when they touch or overlap). */
function gap(a: Rect, b: Rect): number {
  const dx = Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width));
  const dy = Math.max(0, Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height));
  return Math.hypot(dx, dy);
}

/**
 * Keeps the claimed detector blocks that sit together: a model box generously reaching down a
 * column also reaches marks well below the bubble (a signature). Grows a cluster from the
 * largest block, adding blocks within a line or so of it.
 */
function cluster<T extends { box: Rect; lineSize: number }>(claimed: T[]): T[] {
  if (claimed.length < 2) return claimed;
  const sizes = claimed.map((entry) => entry.lineSize).sort((a, b) => a - b);
  const reach = sizes[Math.floor(sizes.length / 2)]! * 1.5;
  const area = (rect: Rect): number => rect.width * rect.height;
  let seed = 0;
  claimed.forEach((entry, index) => {
    if (area(entry.box) > area(claimed[seed]!.box)) seed = index;
  });
  const kept = new Set([seed]);
  for (let added = true; added;) {
    added = false;
    claimed.forEach((entry, index) => {
      if (kept.has(index)) return;
      for (const other of kept) {
        if (gap(entry.box, claimed[other]!.box) <= reach) {
          kept.add(index);
          added = true;
          return;
        }
      }
    });
  }
  return claimed.filter((_, index) => kept.has(index));
}

function clampRect(rect: Rect, width: number, height: number): Rect {
  const x0 = Math.min(width, Math.max(0, rect.x));
  const y0 = Math.min(height, Math.max(0, rect.y));
  const x1 = Math.min(width, rect.x + rect.width);
  const y1 = Math.min(height, rect.y + rect.height);
  return { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
}

function pad(rect: Rect, px: number, py: number, width: number, height: number): Rect {
  return clampRect(
    { x: rect.x - px, y: rect.y - py, width: rect.width + px * 2, height: rect.height + py * 2 },
    width,
    height,
  );
}

/** [y0, x0, y1, x1] in 0-1000 → image pixels. */
export function vlmBoxToRect(
  box: readonly [number, number, number, number],
  width: number,
  height: number,
): Rect | null {
  const [y0, x0, y1, x1] = box;
  const left = (Math.min(x0, x1) * width) / 1000;
  const top = (Math.min(y0, y1) * height) / 1000;
  const rect = clampRect(
    {
      x: left,
      y: top,
      width: (Math.abs(x1 - x0) * width) / 1000,
      height: (Math.abs(y1 - y0) * height) / 1000,
    },
    width,
    height,
  );
  return rect.width > 1 && rect.height > 1 ? rect : null;
}

/** `value * scale + offset` along one axis, in image pixels. */
export interface AxisMap {
  scale: number;
  offset: number;
}

function mapRect(rect: Rect, x: AxisMap, y: AxisMap): Rect {
  return {
    x: rect.x * x.scale + x.offset,
    y: rect.y * y.scale + y.offset,
    width: rect.width * x.scale,
    height: rect.height * y.scale,
  };
}

/**
 * Corrects a systematic skew of the model's boxes against the detector. On some images
 * (wide diagrams) the model's coordinates come back squeezed or shifted along one axis,
 * so every box sits above its text and claims the wrong blocks. Searches a scale and an
 * offset per axis that best line the boxes up with detected blocks, and keeps the identity
 * unless the fit is clearly better.
 */
export function alignVlmBoxes(
  boxes: readonly (Rect | null)[],
  detected: readonly Rect[],
  width: number,
  height: number,
): { x: AxisMap; y: AxisMap } {
  const identity = { x: { scale: 1, offset: 0 }, y: { scale: 1, offset: 0 } };
  const present = boxes.filter((box): box is Rect => box !== null);
  if (present.length < 2 || detected.length < 2 || width < 2 || height < 2) return identity;
  // Compare where text is, not box against box: one model box often spans several
  // detected lines. Both sides are painted on a coarse grid and scored by Dice overlap.
  const grid = 96;
  const cellW = width / grid;
  const cellH = height / grid;
  const paint = (mask: Uint8Array, rect: Rect): void => {
    const x0 = Math.max(0, Math.floor(rect.x / cellW));
    const y0 = Math.max(0, Math.floor(rect.y / cellH));
    const x1 = Math.min(grid, Math.ceil((rect.x + rect.width) / cellW));
    const y1 = Math.min(grid, Math.ceil((rect.y + rect.height) / cellH));
    for (let y = y0; y < y1; y++) mask.fill(1, y * grid + x0, y * grid + Math.max(x0, x1));
  };
  const text = new Uint8Array(grid * grid);
  for (const rect of detected) paint(text, rect);
  let textCells = 0;
  for (const cell of text) textCells += cell;
  const mask = new Uint8Array(grid * grid);
  const score = (x: AxisMap, y: AxisMap): number => {
    mask.fill(0);
    for (const box of present) paint(mask, mapRect(box, x, y));
    let shared = 0;
    let cells = 0;
    for (let index = 0; index < mask.length; index++) {
      if (!mask[index]) continue;
      cells += 1;
      shared += text[index]!;
    }
    return cells + textCells > 0 ? (2 * shared) / (cells + textCells) : 0;
  };
  const search = (fixed: AxisMap, axis: 'x' | 'y', size: number, start: AxisMap): AxisMap => {
    const value = (candidate: AxisMap): number =>
      axis === 'x' ? score(candidate, fixed) : score(fixed, candidate);
    let best = start;
    let bestScore = value(start);
    const sweep = (scales: number[], shifts: number[]): void => {
      for (const scale of scales) {
        for (const shift of shifts) {
          const candidate = { scale, offset: shift * size };
          const result = value(candidate);
          if (result > bestScore + 1e-9) {
            best = candidate;
            bestScore = result;
          }
        }
      }
    };
    const range = (from: number, to: number, step: number): number[] => {
      const values: number[] = [];
      for (let v = from; v <= to + 1e-9; v += step) values.push(Math.round(v * 1e4) / 1e4);
      return values;
    };
    sweep(range(0.8, 1.26, 0.02), range(-0.2, 0.2, 0.01));
    const coarse = best;
    sweep(
      range(coarse.scale - 0.04, coarse.scale + 0.04, 0.01),
      range(coarse.offset / size - 0.02, coarse.offset / size + 0.02, 0.0025),
    );
    return best;
  };
  let y = search(identity.x, 'y', height, identity.y);
  const x = search(y, 'x', width, identity.x);
  y = search(x, 'y', height, y);
  const before = score(identity.x, identity.y);
  const after = score(x, y);
  // Only a clear improvement: a well-placed reading must not drift.
  return after >= before + 0.08 && after >= before * 1.15 ? { x, y } : identity;
}

export function snapVlmBlocks(
  vlm: readonly ImageVlmBlock[],
  detection: OcrResult | null,
  width: number,
  height: number,
): SnappedBlocks {
  // Claim line by line: grouping first would join text the model reads as separate
  // blocks (a box's caption and the list under it) and hand both to one of them.
  const detected: OverlayBlock[] = (detection?.regions ?? []).flatMap((region, index) => {
    const box = quadRect(region.quad);
    if (!(box.width > 0 && box.height > 0)) return [];
    const vertical = region.vertical === true;
    return [
      {
        id: 'line-' + String(index),
        orientation: vertical ? ('vertical' as const) : ('horizontal' as const),
        box,
        lineBoxes: [box],
        lineSize: vertical ? box.width : box.height,
        text: '',
      },
    ];
  });
  const raw = vlm.map((block) => (block.box ? vlmBoxToRect(block.box, width, height) : null));
  const identity = { x: { scale: 1, offset: 0 }, y: { scale: 1, offset: 0 } };
  const claim = (fit: { x: AxisMap; y: AxisMap }) => {
    const boxes = raw.map((box) =>
      box ? clampRect(mapRect(box, fit.x, fit.y), width, height) : null,
    );
    // Model boxes come out short, mostly along a vertical column: reach further down there.
    const reach = boxes.map((box) =>
      box
        ? clampRect(
            {
              x: box.x - box.width * 0.15,
              y: box.y - box.height * 0.1,
              width: box.width * 1.3,
              height: box.height * (box.height > box.width ? 1.55 : 1.25),
            },
            width,
            height,
          )
        : null,
    );
    const owner = new Map<number, number>();
    detected.forEach((block, index) => {
      const near = pad(
        block.box,
        Math.min(block.box.width, block.box.height) * 0.5,
        Math.min(block.box.width, block.box.height) * 0.5,
        width,
        height,
      );
      const area = Math.max(1, near.width * near.height);
      let best = -1;
      let bestScore = 0;
      reach.forEach((candidate, vlmIndex) => {
        if (!candidate) return;
        const score = intersection(candidate, near) / area;
        // A block barely grazed by the reach (a signature under a bubble) is not this one's.
        if (score >= 0.3 && score > bestScore) {
          best = vlmIndex;
          bestScore = score;
        }
      });
      if (best >= 0) owner.set(index, best);
    });
    return { fit, boxes, owner, supported: new Set(owner.values()).size };
  };
  const plain = claim(identity);
  const corrected = claim(
    alignVlmBoxes(
      raw,
      detected.map((block) => block.box),
      width,
      height,
    ),
  );
  // The correction (already a clearly better text overlap) must not cost detector support.
  const { fit, boxes, owner } = corrected.supported >= plain.supported ? corrected : plain;

  // Second pass: a line no reach covered well enough joins the nearest model block when it
  // sits right next to it (the last lines of a list, a caption the model placed a little
  // off). Distance counts to the corrected box, the box as read, and the lines it claimed.
  const claimedGeometry = raw.map((_, vlmIndex) => {
    const lines = detected.filter((_, index) => owner.get(index) === vlmIndex);
    return lines.length > 0 ? unionRect(lines.map((line) => line.box)) : null;
  });
  detected.forEach((line, index) => {
    if (owner.has(index)) return;
    let best = -1;
    let bestGap = Number.POSITIVE_INFINITY;
    raw.forEach((box, vlmIndex) => {
      const candidates = [box, boxes[vlmIndex], claimedGeometry[vlmIndex]].filter(
        (rect): rect is Rect => rect !== null && rect !== undefined && rect.height > 0,
      );
      for (const rect of candidates) {
        const distance = gap(line.box, rect);
        if (distance < bestGap) {
          bestGap = distance;
          best = vlmIndex;
        }
      }
    });
    if (best >= 0 && bestGap <= line.lineSize * 1.2) owner.set(index, best);
  });

  const thickness = detected.map((block) => block.lineSize).sort((a, b) => a - b);
  const typicalLine =
    thickness.length > 0 ? thickness[Math.floor(thickness.length / 2)]! : Number.POSITIVE_INFINITY;
  const blocks: OverlayBlock[] = [];
  const translations = new Map<string, string>();
  vlm.forEach((item, vlmIndex) => {
    const claimed = detected.filter((_, index) => owner.get(index) === vlmIndex);
    const mine = cluster(claimed);
    for (const stray of claimed) {
      if (!mine.includes(stray)) owner.delete(detected.indexOf(stray));
    }
    const box = boxes[vlmIndex] ?? null;
    const id = 'vlm-' + String(vlmIndex);
    let block: OverlayBlock | null = null;
    if (mine.length > 0) {
      const geometry = unionRect(mine.map((entry) => entry.box));
      const sizes = mine.map((entry) => entry.lineSize).sort((a, b) => a - b);
      block = {
        id,
        orientation: mine[0]!.orientation,
        // Keep the model's box too: the detector can miss decorative glyphs of a title.
        box: box && box.width > 1 && box.height > 1 ? unionRect([geometry, box]) : geometry,
        lineBoxes: mine.flatMap((entry) => entry.lineBoxes),
        lineSize: sizes[Math.floor(sizes.length / 2)]!,
        text: item.text ?? '',
      };
    } else if (box) {
      // A little padding: model boxes hug loosely, but a wide cover hides the neighbours.
      const padded = pad(box, box.width * 0.08, box.height * 0.08, width, height);
      const vertical = box.height > box.width * 1.5;
      // The source's line count sets the glyph size; the box alone would make one giant line.
      const lines = Math.max(
        1,
        (item.text ?? '').split('\n').filter((line) => line.trim().length > 0).length,
      );
      block = {
        id,
        orientation: vertical ? 'vertical' : 'horizontal',
        box: padded,
        lineBoxes: [padded],
        // Text elsewhere in the image is the better guide to size: model boxes are loose.
        lineSize: Math.max(
          8,
          Math.min(((vertical ? box.width : box.height) / lines) * 0.85, typicalLine),
        ),
        text: item.text ?? '',
        cover: true,
      };
    }
    if (block) {
      blocks.push(block);
      translations.set(id, item.translation);
    }
  });
  const unclaimed = detected.filter((_, index) => !owner.has(index)).map((entry) => entry.box);
  return { blocks, translations, unclaimed, fit };
}
