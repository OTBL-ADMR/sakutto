import { describe, expect, it, vi } from 'vitest';
import { INPAINT_CATALOG, isInpaintChoice, isInpaintModelId } from '@/engine/inpaint/catalog';
import { blockBoxes, dilatedTextBox, lineTiles, planInpaint } from '@/engine/inpaint/plan';
import { inpaintImage } from '@/engine/inpaint/runtime';
import {
  compositePlanarWindow,
  lamaInputs,
  lamaOutputRgb,
  miganInputs,
  sampleWindowMask,
} from '@/engine/inpaint/tensor';
import { OCR_ASSET_BUNDLES, isOcrAssetId } from '@/engine/ocr/catalog';
import type { OcrQuad } from '@/engine/ocr/types';

function quad(x: number, y: number, width: number, height: number): OcrQuad {
  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
}

function solid(width: number, height: number, value: number) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(value) };
}

describe('inpaint catalog', () => {
  it('pins both models by commit, size and sha256 and stores them with OCR assets', () => {
    for (const id of ['migan', 'lama'] as const) {
      const file = INPAINT_CATALOG[id].spec.file;
      expect(file.url).toContain(`/resolve/${file.commit}/`);
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(INPAINT_CATALOG[id].size).toBe(file.size);
      expect(OCR_ASSET_BUNDLES[id].files).toEqual([file]);
      expect(isOcrAssetId(id)).toBe(true);
    }
    // Firefox WebGPU needs the rank-4 LaMa export and the quantized-weight folding option.
    expect(INPAINT_CATALOG.lama.spec.file.url).toMatch(/lama_int4_int8_r4\.onnx$/u);
    expect(INPAINT_CATALOG.lama.spec.extra).toEqual({ session: { disable_quant_qdq: '1' } });
    expect(isInpaintModelId('off')).toBe(false);
    expect(isInpaintChoice('off')).toBe(true);
    expect(isInpaintChoice('server')).toBe(true);
    expect(isInpaintChoice('sd')).toBe(false);
  });
});

describe('inpaint planning', () => {
  it('pads the detected box and clamps it to the image', () => {
    expect(dilatedTextBox(quad(10, 10, 100, 20), 200, 100)).toEqual({
      x: 7,
      y: 7,
      width: 106,
      height: 26,
    });
    expect(dilatedTextBox(quad(0, 0, 50, 10), 40, 8)).toEqual({ x: 0, y: 0, width: 40, height: 8 });
    expect(dilatedTextBox(quad(5, 5, 0, 10), 40, 40)).toBeNull();
  });

  it('covers a long line with overlapping square windows that hold the whole hole', () => {
    const box = { x: 20, y: 100, width: 900, height: 30 };
    const tiles = lineTiles(box, 1000, 400, 1, 96, 768);
    expect(tiles.length).toBeGreaterThan(1);
    for (const tile of tiles) {
      expect(tile.width).toBe(tile.height);
      expect(tile.y).toBeLessThanOrEqual(box.y);
      expect(tile.y + tile.height).toBeGreaterThanOrEqual(box.y + box.height);
    }
    const left = Math.min(...tiles.map((tile) => tile.x));
    const right = Math.max(...tiles.map((tile) => tile.x + tile.width));
    expect(left).toBeLessThanOrEqual(box.x);
    expect(right).toBeGreaterThanOrEqual(box.x + box.width);
  });

  it('marks every text pixel and grows windows to stay under the tile budget', () => {
    // Lines far enough apart to stay separate blocks.
    const quads = Array.from({ length: 20 }, (_, index) => quad(10, 10 + index * 60, 600, 16));
    const tight = planInpaint(640, 1280, quads, { maxTiles: 1000 });
    const capped = planInpaint(640, 1280, quads, { maxTiles: 12 });
    expect(tight && capped).toBeTruthy();
    expect(capped!.tiles.length).toBeLessThanOrEqual(12);
    expect(capped!.tiles.length).toBeLessThan(tight!.tiles.length);
    expect(capped!.mask[(18 * 640 + 300) | 0]).toBe(1);
    expect(capped!.mask[(5 * 640 + 300) | 0]).toBe(0);
    // The coarsest grid is the whole image in one window.
    expect(planInpaint(640, 1280, quads, { maxTiles: 1 })?.tiles).toEqual([
      { x: 0, y: 0, width: 640, height: 1280 },
    ]);
    expect(planInpaint(640, 640, [])).toBeNull();
  });

  it('lays windows over a whole paragraph instead of line by line', () => {
    const lines = Array.from({ length: 6 }, (_, index) => quad(40, 40 + index * 24, 400, 16));
    expect(blockBoxes(lines.map((line) => dilatedTextBox(line, 640, 640)!))).toHaveLength(1);
    const plan = planInpaint(640, 640, lines, { maxTiles: 1000 })!;
    expect(plan.tiles.length).toBeLessThanOrEqual(3);
    // Every masked pixel sits inside some window.
    for (let index = 0; index < plan.mask.length; index++) {
      if (!plan.mask[index]) continue;
      const x = index % 640;
      const y = (index - x) / 640;
      expect(
        plan.tiles.some(
          (tile) =>
            x >= tile.x && x < tile.x + tile.width && y >= tile.y && y < tile.y + tile.height,
        ),
      ).toBe(true);
    }
    // A caption far below stays its own block.
    const caption = quad(40, 560, 120, 14);
    expect(
      blockBoxes([...lines, caption].map((line) => dilatedTextBox(line, 640, 640)!)),
    ).toHaveLength(2);
  });
});

describe('inpaint tensors', () => {
  it('builds LaMa float planes with 1 = remove and reads its 0..255 output', () => {
    const rgb = new Float32Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
    const hole = new Uint8Array([0, 1, 0, 0]);
    const lama = lamaInputs(rgb, hole, 2);
    expect(lama.map((input) => [input.type, input.dims])).toEqual([
      ['float32', [1, 3, 2, 2]],
      ['float32', [1, 1, 2, 2]],
    ]);
    expect([...lama[0]!.data.slice(0, 4)]).toEqual([1, 0, 0, 1]);
    expect([...lama[1]!.data]).toEqual([0, 1, 0, 0]);
    expect([...lamaOutputRgb(new Float32Array([300, 10, -4]), 1)]).toEqual([255, 10, 0]);
  });

  it('feeds MI-GAN a native-size uint8 window with 255 = keep and copies back only holes', () => {
    const image = { width: 4, height: 2, data: new Uint8ClampedArray(4 * 2 * 4) };
    for (let pixel = 0; pixel < 8; pixel++) image.data.set([pixel * 10, 1, 2, 255], pixel * 4);
    const mask = new Uint8Array([0, 0, 1, 0, 0, 0, 0, 0]);
    const tile = { x: 1, y: 0, width: 2, height: 2 };
    const [rgb, keep] = miganInputs(image, mask, tile);
    expect(rgb!.type).toBe('uint8');
    expect(rgb!.dims).toEqual([1, 3, 2, 2]);
    expect([...rgb!.data.slice(0, 4)]).toEqual([10, 20, 50, 60]);
    expect([...keep!.data]).toEqual([255, 0, 255, 255]);

    const output = new Uint8Array(12).fill(99);
    compositePlanarWindow(image, mask, tile, output);
    expect(image.data[2 * 4]).toBe(99);
    expect(image.data[1 * 4]).toBe(10);
  });

  it('keeps a thin stroke as a hole when the window is downscaled', () => {
    const mask = new Uint8Array(16 * 16);
    mask[5 * 16 + 7] = 1;
    const sampled = sampleWindowMask(mask, 16, { x: 0, y: 0, width: 16, height: 16 }, 4);
    expect(sampled.reduce((sum, value) => sum + value, 0)).toBe(1);
    expect(sampled[1 * 4 + 1]).toBe(1);
  });

  it('only rewrites hole pixels with the model output', async () => {
    const image = solid(200, 120, 255);
    const forward = vi.fn(async () => new Float32Array(512 * 512 * 3).fill(40));
    const cleaned = await inpaintImage(
      'lama',
      forward,
      image,
      [quad(40, 50, 100, 16)],
      new AbortController().signal,
    );
    expect(forward).toHaveBeenCalled();
    expect(cleaned).not.toBeNull();
    const at = (x: number, y: number) => cleaned!.data[(y * 200 + x) * 4]!;
    expect(at(90, 58)).toBe(40);
    expect(at(10, 10)).toBe(255);
    expect(at(90, 90)).toBe(255);
    // The input copy is untouched.
    expect(image.data[(58 * 200 + 90) * 4]).toBe(255);
  });

  it('runs the MI-GAN pipeline per window at native size', async () => {
    const image = solid(300, 200, 255);
    const forward = vi.fn(async (inputs: readonly { data: ArrayLike<number> }[]) =>
      new Uint8Array(inputs[0]!.data.length).fill(77),
    );
    const quads = [quad(20, 20, 60, 12), quad(200, 150, 60, 12)];
    const cleaned = await inpaintImage(
      'migan',
      forward,
      image,
      quads,
      new AbortController().signal,
    );
    const planned = planInpaint(300, 200, quads)!.tiles.length;
    expect(planned).toBeLessThanOrEqual(4);
    expect(forward).toHaveBeenCalledTimes(planned);
    const at = (x: number, y: number) => cleaned!.data[(y * 300 + x) * 4]!;
    expect(at(50, 26)).toBe(77);
    expect(at(230, 156)).toBe(77);
    expect(at(150, 100)).toBe(255);
  });

  it('stops between tiles when the request is cancelled', async () => {
    const controller = new AbortController();
    const forward = vi.fn(async () => {
      controller.abort();
      return new Uint8Array(64 * 64 * 3);
    });
    await expect(
      inpaintImage('migan', forward, solid(64, 64, 0), [quad(4, 4, 40, 10)], controller.signal),
    ).rejects.toThrow();
  });
});
