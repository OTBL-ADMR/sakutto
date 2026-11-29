import type { PixelBox } from './plan';

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** Bilinear sample of one RGBA window into a size x size RGB float buffer, 0..255. */
export function sampleWindowRgb(image: RgbaImage, tile: PixelBox, size: number): Float32Array {
  const out = new Float32Array(size * size * 3);
  const sx = tile.width / size;
  const sy = tile.height / size;
  const maxX = tile.x + tile.width - 1;
  const maxY = tile.y + tile.height - 1;
  for (let y = 0; y < size; y++) {
    const fy = Math.min(maxY, Math.max(tile.y, tile.y + (y + 0.5) * sy - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(maxY, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < size; x++) {
      const fx = Math.min(maxX, Math.max(tile.x, tile.x + (x + 0.5) * sx - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(maxX, x0 + 1);
      const wx = fx - x0;
      const a = (y0 * image.width + x0) * 4;
      const b = (y0 * image.width + x1) * 4;
      const c = (y1 * image.width + x0) * 4;
      const d = (y1 * image.width + x1) * 4;
      const o = (y * size + x) * 3;
      for (let ch = 0; ch < 3; ch++) {
        const top = image.data[a + ch]! * (1 - wx) + image.data[b + ch]! * wx;
        const bottom = image.data[c + ch]! * (1 - wx) + image.data[d + ch]! * wx;
        out[o + ch] = top * (1 - wy) + bottom * wy;
      }
    }
  }
  return out;
}

/**
 * Resample the hole mask into the model grid. Any hole pixel under a model pixel makes it a
 * hole: LaMa leaves a ghost of the removed edge when soft edges count as known.
 */
export function sampleWindowMask(
  mask: Uint8Array,
  imageWidth: number,
  tile: PixelBox,
  size: number,
): Uint8Array {
  const out = new Uint8Array(size * size);
  const sx = tile.width / size;
  const sy = tile.height / size;
  for (let y = 0; y < size; y++) {
    const top = tile.y + Math.floor(y * sy);
    const bottom = Math.max(top + 1, tile.y + Math.ceil((y + 1) * sy));
    for (let x = 0; x < size; x++) {
      const left = tile.x + Math.floor(x * sx);
      const right = Math.max(left + 1, tile.x + Math.ceil((x + 1) * sx));
      let hole = 0;
      for (let yy = top; yy < bottom && !hole; yy++) {
        const row = yy * imageWidth;
        for (let xx = left; xx < right; xx++) {
          if (mask[row + xx]) {
            hole = 1;
            break;
          }
        }
      }
      out[y * size + x] = hole;
    }
  }
  return out;
}

export interface ModelInput {
  type: 'float32' | 'uint8';
  data: Float32Array | Uint8Array;
  dims: readonly number[];
}

/** LaMa: image [1,3,S,S] in 0..1 and mask [1,1,S,S] with 1 = remove. */
export function lamaInputs(rgb: Float32Array, hole: Uint8Array, size: number): ModelInput[] {
  const plane = size * size;
  const image = new Float32Array(plane * 3);
  const mask = new Float32Array(plane);
  for (let index = 0; index < plane; index++) {
    for (let ch = 0; ch < 3; ch++) image[ch * plane + index] = rgb[index * 3 + ch]! / 255;
    mask[index] = hole[index]!;
  }
  return [
    { type: 'float32', data: image, dims: [1, 3, size, size] },
    { type: 'float32', data: mask, dims: [1, 1, size, size] },
  ];
}

/** LaMa output: planar RGB already in 0..255, to interleaved RGB. */
export function lamaOutputRgb(output: Float32Array, size: number): Float32Array {
  const plane = size * size;
  if (output.length < plane * 3) throw new Error('Inpaint model returned a short tensor');
  const rgb = new Float32Array(plane * 3);
  for (let index = 0; index < plane; index++) {
    for (let ch = 0; ch < 3; ch++) {
      rgb[index * 3 + ch] = Math.max(0, Math.min(255, output[ch * plane + index]!));
    }
  }
  return rgb;
}

/**
 * MI-GAN pipeline: the window at native resolution as uint8 planar RGB [1,3,h,w] and a uint8
 * mask [1,1,h,w] where 255 keeps a pixel and 0 asks the model to fill it.
 */
export function miganInputs(image: RgbaImage, mask: Uint8Array, tile: PixelBox): ModelInput[] {
  const plane = tile.width * tile.height;
  const rgb = new Uint8Array(plane * 3);
  const keep = new Uint8Array(plane);
  for (let y = 0; y < tile.height; y++) {
    for (let x = 0; x < tile.width; x++) {
      const pixel = (tile.y + y) * image.width + tile.x + x;
      const index = y * tile.width + x;
      for (let ch = 0; ch < 3; ch++) rgb[ch * plane + index] = image.data[pixel * 4 + ch]!;
      keep[index] = mask[pixel] ? 0 : 255;
    }
  }
  return [
    { type: 'uint8', data: rgb, dims: [1, 3, tile.height, tile.width] },
    { type: 'uint8', data: keep, dims: [1, 1, tile.height, tile.width] },
  ];
}

/** Copies hole pixels from a planar uint8 window result back into the image. */
export function compositePlanarWindow(
  image: RgbaImage,
  mask: Uint8Array,
  tile: PixelBox,
  output: ArrayLike<number>,
): void {
  const plane = tile.width * tile.height;
  if (output.length < plane * 3) throw new Error('Inpaint model returned a short tensor');
  for (let y = 0; y < tile.height; y++) {
    for (let x = 0; x < tile.width; x++) {
      const pixel = (tile.y + y) * image.width + tile.x + x;
      if (!mask[pixel]) continue;
      const index = y * tile.width + x;
      for (let ch = 0; ch < 3; ch++) image.data[pixel * 4 + ch] = output[ch * plane + index]!;
    }
  }
}

/** Bilinear upsample of the model RGB back into the window; only hole pixels change. */
export function compositeWindow(
  image: RgbaImage,
  mask: Uint8Array,
  tile: PixelBox,
  rgb: Float32Array,
  size: number,
): void {
  const sx = size / tile.width;
  const sy = size / tile.height;
  for (let y = tile.y; y < tile.y + tile.height; y++) {
    const fy = Math.min(size - 1, Math.max(0, (y - tile.y + 0.5) * sy - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(size - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = tile.x; x < tile.x + tile.width; x++) {
      const pixel = y * image.width + x;
      if (!mask[pixel]) continue;
      const fx = Math.min(size - 1, Math.max(0, (x - tile.x + 0.5) * sx - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(size - 1, x0 + 1);
      const wx = fx - x0;
      const a = (y0 * size + x0) * 3;
      const b = (y0 * size + x1) * 3;
      const c = (y1 * size + x0) * 3;
      const d = (y1 * size + x1) * 3;
      for (let ch = 0; ch < 3; ch++) {
        const top = rgb[a + ch]! * (1 - wx) + rgb[b + ch]! * wx;
        const bottom = rgb[c + ch]! * (1 - wx) + rgb[d + ch]! * wx;
        image.data[pixel * 4 + ch] = Math.round(top * (1 - wy) + bottom * wy);
      }
    }
  }
}
