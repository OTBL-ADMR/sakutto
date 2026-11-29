import { abortError } from '@/engine/errors';
import { INPAINT_CATALOG, type InpaintModelId } from './catalog';
import { planInpaint, type InpaintPlanOptions } from './plan';
import {
  compositePlanarWindow,
  compositeWindow,
  lamaInputs,
  lamaOutputRgb,
  miganInputs,
  sampleWindowMask,
  sampleWindowRgb,
  type ModelInput,
  type RgbaImage,
} from './tensor';
import type { OcrQuad } from '../ocr/types';

type OrtSession = import('onnxruntime-web/wasm').InferenceSession;

/** One forward pass: inputs in model order, first output's data back. */
export type InpaintForward = (inputs: readonly ModelInput[]) => Promise<ArrayLike<number>>;

export interface InpaintRuntimeLike {
  readonly model: InpaintModelId;
  inpaint(
    image: RgbaImage,
    quads: readonly OcrQuad[],
    signal: AbortSignal,
  ): Promise<RgbaImage | null>;
  release(): void | Promise<void>;
}

function yieldTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Removes recognized text from a copy of the image. Pure apart from `forward`, so the whole
 * crop/resize/composite path runs under unit tests with a fake model.
 */
export async function inpaintImage(
  model: InpaintModelId,
  forward: InpaintForward,
  image: RgbaImage,
  quads: readonly OcrQuad[],
  signal: AbortSignal,
  options?: InpaintPlanOptions & { onTile?: (milliseconds: number) => void },
): Promise<RgbaImage | null> {
  const plan = planInpaint(image.width, image.height, quads, options);
  if (!plan) return null;
  const size = INPAINT_CATALOG[model].spec.resolution;
  const out: RgbaImage = {
    width: image.width,
    height: image.height,
    data: new Uint8ClampedArray(image.data),
  };
  for (const tile of plan.tiles) {
    if (signal.aborted) throw abortError();
    const started = performance.now();
    if (model === 'lama') {
      const rgb = sampleWindowRgb(out, tile, size);
      const hole = sampleWindowMask(plan.mask, image.width, tile, size);
      const result = await forward(lamaInputs(rgb, hole, size));
      if (signal.aborted) throw abortError();
      if (!(result instanceof Float32Array)) throw new Error('LaMa returned a non-float tensor');
      compositeWindow(out, plan.mask, tile, lamaOutputRgb(result, size), size);
    } else {
      // The pipeline resizes to its 512 px generator and back by itself.
      const result = await forward(miganInputs(out, plan.mask, tile));
      if (signal.aborted) throw abortError();
      compositePlanarWindow(out, plan.mask, tile, result);
    }
    options?.onTile?.(performance.now() - started);
    // Keep the host port responsive between tiles, as OCR recognition does.
    await yieldTask();
  }
  return out;
}

export class InpaintRuntime implements InpaintRuntimeLike {
  private constructor(
    readonly model: InpaintModelId,
    /** The ORT backend the session runs on: WebGPU, or single-thread WASM on the CPU. */
    readonly provider: 'webgpu' | 'wasm',
    private readonly session: OrtSession,
    private readonly forward: InpaintForward,
  ) {}

  static async create(
    model: InpaintModelId,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<InpaintRuntime> {
    const { loadOrt, supportsWebGpu } = await import('../ocr/runtime');
    const spec = INPAINT_CATALOG[model].spec;
    const providers = (await supportsWebGpu())
      ? (['webgpu', 'wasm'] as const)
      : (['wasm'] as const);
    let lastError: unknown;
    for (const provider of providers) {
      if (signal.aborted) throw abortError();
      try {
        const ort = await loadOrt(provider);
        const session = await ort.InferenceSession.create(bytes, {
          executionProviders: provider === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm'],
          graphOptimizationLevel: 'all',
          ...(Object.keys(spec.extra).length > 0 ? { extra: spec.extra } : {}),
        });
        const names = session.inputNames;
        const forward: InpaintForward = async (inputs) => {
          const feeds: Record<string, InstanceType<typeof ort.Tensor>> = {};
          inputs.forEach((input, index) => {
            // Both exports name their inputs image/mask; fall back to position otherwise.
            const wanted = index === 0 ? 'image' : 'mask';
            const name = names.includes(wanted) ? wanted : (names[index] ?? wanted);
            feeds[name] =
              input.type === 'uint8'
                ? new ort.Tensor('uint8', input.data as Uint8Array, [...input.dims])
                : new ort.Tensor('float32', input.data as Float32Array, [...input.dims]);
          });
          const output = await session.run(feeds);
          const tensor = output[session.outputNames[0] ?? 'output'];
          const data = tensor?.data;
          if (!(data instanceof Float32Array) && !(data instanceof Uint8Array)) {
            throw new Error('Inpaint model returned no image tensor');
          }
          return data;
        };
        (globalThis as { console: Console }).console.info(
          `[Sakutto] text removal: ${model} on ${provider}`,
        );
        return new InpaintRuntime(model, provider, session, forward);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  async inpaint(
    image: RgbaImage,
    quads: readonly OcrQuad[],
    signal: AbortSignal,
  ): Promise<RgbaImage | null> {
    const tiles: number[] = [];
    const started = performance.now();
    const result = await inpaintImage(this.model, this.forward, image, quads, signal, {
      onTile: (milliseconds) => tiles.push(milliseconds),
    });
    const total = performance.now() - started;
    const slowest = tiles.length > 0 ? Math.max(...tiles) : 0;
    // Where the time goes, for anyone comparing backends or machines in the console.
    (globalThis as { console: Console }).console.info(
      `[Sakutto] text removal: ${this.model}/${this.provider}, ${String(image.width)}x${String(image.height)}, ` +
        `${String(quads.length)} areas, ${String(tiles.length)} windows, ` +
        `${total.toFixed(0)} ms (slowest window ${slowest.toFixed(0)} ms)`,
    );
    return result;
  }

  async release(): Promise<void> {
    await this.session.release();
  }
}
