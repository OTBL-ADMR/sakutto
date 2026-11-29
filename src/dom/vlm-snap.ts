import type { ImageVlmBlock } from '@/shared/image';
import type { OcrResult } from '@/engine/ocr/types';
import { groupBlocks, unionRect, type OverlayBlock, type Rect } from './image-overlay';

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
  const x0 = Math.max(0, rect.x);
  const y0 = Math.max(0, rect.y);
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

export function snapVlmBlocks(
  vlm: readonly ImageVlmBlock[],
  detection: OcrResult | null,
  width: number,
  height: number,
): SnappedBlocks {
  const detected = detection ? groupBlocks(detection, { requireText: false }) : [];
  const boxes = vlm.map((block) => (block.box ? vlmBoxToRect(block.box, width, height) : null));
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
        box: box ? unionRect([geometry, box]) : geometry,
        lineBoxes: mine.flatMap((entry) => entry.lineBoxes),
        lineSize: sizes[Math.floor(sizes.length / 2)]!,
        text: item.text ?? '',
      };
    } else if (box) {
      const padded = pad(box, box.width * 0.2, box.height * 0.2, width, height);
      block = {
        id,
        orientation: padded.height > padded.width * 1.5 ? 'vertical' : 'horizontal',
        box: padded,
        lineBoxes: [padded],
        lineSize: Math.max(8, Math.min(padded.width, padded.height) * 0.6),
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
  return { blocks, translations, unclaimed };
}
