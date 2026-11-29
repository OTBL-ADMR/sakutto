import { assetBundleSize, type AssetBundle, type AssetFile } from '../model/asset.ts';

/**
 * Optional text-removal models for in-place image translation. Both run on the same
 * onnxruntime-web build as PP-OCRv6, from extension-origin runtime files only.
 *
 * - MI-GAN (Picsart AI Research, MIT): the official ONNX pipeline v2. It takes uint8 RGB
 *   [1,3,H,W] and a uint8 mask [1,1,H,W] (255 = keep, 0 = fill), crops a square of at least
 *   512 px with 128 px of context around the mask, runs the 512 px generator and blends the
 *   result back. Over a whole image that one crop would squeeze spread-out text into 512 px,
 *   so the runtime feeds it one window per text line instead.
 * - LaMa big-lama (Apache-2.0, trained on Places2), int4/int8 weight-only copy of
 *   Carve/LaMa-ONNX. The `_r4` export keeps every tensor at rank <= 4, which Firefox's WebGPU
 *   (wgpu/Naga) needs; it needs the `session.disable_quant_qdq = "1"` session option.
 *
 * Digests are Hugging Face LFS sha256 values at the pinned commits.
 */
export type InpaintModelId = 'migan' | 'lama';
/** `server`: the reader's loopback text-removal helper (`tools/inpaint-server`). */
export type InpaintChoice = 'off' | InpaintModelId | 'server';

export interface InpaintModelSpec {
  id: InpaintModelId;
  /** Square model input edge. */
  resolution: 512;
  file: AssetFile;
  /** ORT `SessionOptions.extra` entries (`extra.session.x` becomes config key `session.x`). */
  extra: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface InpaintBundle extends AssetBundle<InpaintModelId> {
  spec: InpaintModelSpec;
}

const HUGGING_FACE = 'https://huggingface.co';

function file(
  repository: string,
  commit: string,
  name: string,
  path: string,
  size: number,
  sha256: string,
): AssetFile {
  return {
    path,
    commit,
    size,
    sha256,
    url: `${HUGGING_FACE}/${repository}/resolve/${commit}/${name}`,
  };
}

const MIGAN: InpaintModelSpec = {
  id: 'migan',
  resolution: 512,
  file: file(
    'andraniksargsyan/migan',
    '406830d0fa60666da0071c342ad2fbc8f30c5c64',
    'migan_pipeline_v2.onnx',
    'migan.onnx',
    28_079_181,
    '6f1f3530a1a2324b19752018ce756088b07973cda8d7d890034ace5c8a48c40b',
  ),
  extra: {},
};

const LAMA: InpaintModelSpec = {
  id: 'lama',
  resolution: 512,
  file: file(
    'othytenk/lama-int4-int8',
    'b52ebb642126086fe3da1524a3b1d7629ae4c6a9',
    'lama_int4_int8_r4.onnx',
    'lama.onnx',
    36_931_151,
    '4e3b78a253eb4abf21896811c928ffa91214b916e5d6ced24cecdd7999b4aaa1',
  ),
  extra: { session: { disable_quant_qdq: '1' } },
};

function bundle(spec: InpaintModelSpec): InpaintBundle {
  const files = [spec.file];
  return { id: spec.id, files, size: assetBundleSize(files), spec };
}

export const INPAINT_CATALOG: Readonly<Record<InpaintModelId, InpaintBundle>> = Object.freeze({
  migan: bundle(MIGAN),
  lama: bundle(LAMA),
});

export const INPAINT_MODEL_IDS: readonly InpaintModelId[] = ['migan', 'lama'];
export const INPAINT_CHOICES: readonly InpaintChoice[] = ['off', 'migan', 'lama', 'server'];

export function isInpaintModelId(value: unknown): value is InpaintModelId {
  return value === 'migan' || value === 'lama';
}

export function isInpaintChoice(value: unknown): value is InpaintChoice {
  return value === 'off' || value === 'server' || isInpaintModelId(value);
}

/**
 * Extra time one recognition may take when it also removes text. LaMa on the single-thread
 * WASM fallback is roughly 1-3 s per 512 px tile; the planner caps the tile count.
 */
export const INPAINT_EXTRA_TIMEOUT_MS = 120_000;
