import type { AssetStatus } from '@/engine/model/asset';
import type { ModelState, ModelStatus } from '@/shared/engine-status';
import { isOcrAssetId, isOcrTier, type OcrAssetId, type OcrTier } from '@/engine/ocr/catalog';
import { isInpaintModelId, type InpaintModelId } from '@/engine/inpaint/catalog';
import type { OcrQuad, OcrResult } from '@/engine/ocr/types';
import { isRecord } from './object';

const OCR_STATES: ReadonlySet<string> = new Set<ModelState>([
  'absent',
  'partial',
  'downloading',
  'verifying',
  'ready',
  'loading',
  'loaded',
  'error',
]);

/** Status of an OCR tier only. */
export function isOcrStatus(value: unknown): value is AssetStatus<OcrTier> {
  return isOcrAssetStatus(value) && isOcrTier(value.id);
}

/** Status of a text-removal model kept in the OCR asset store. */
export function isInpaintStatus(value: unknown): value is AssetStatus<InpaintModelId> {
  return isOcrAssetStatus(value) && isInpaintModelId(value.id);
}

/** Status of anything the OCR host stores: a tier or a text-removal model. */
export function isOcrAssetStatus(value: unknown): value is AssetStatus<OcrAssetId> {
  return (
    isRecord(value) &&
    isOcrAssetId(value.id) &&
    typeof value.state === 'string' &&
    OCR_STATES.has(value.state) &&
    typeof value.received === 'number' &&
    Number.isFinite(value.received) &&
    typeof value.total === 'number' &&
    Number.isFinite(value.total) &&
    typeof value.progress === 'number' &&
    Number.isFinite(value.progress) &&
    (value.error === undefined || typeof value.error === 'string')
  );
}

/** Most text areas one text-removal request may name. */
export const MAX_ERASE_QUADS = 1024;

/** Quads of text to remove, as the content script sends them for text removal alone. */
export function isEraseQuads(value: unknown): value is OcrQuad[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_ERASE_QUADS &&
    value.every(
      (quad) =>
        Array.isArray(quad) &&
        quad.length === 4 &&
        quad.every(
          (point) =>
            isRecord(point) &&
            typeof point.x === 'number' &&
            Number.isFinite(point.x) &&
            typeof point.y === 'number' &&
            Number.isFinite(point.y),
        ),
    )
  );
}

export function isOcrResult(value: unknown): value is OcrResult {
  return (
    isRecord(value) &&
    typeof value.text === 'string' &&
    Array.isArray(value.regions) &&
    value.regions.every(
      (region) =>
        isRecord(region) &&
        typeof region.text === 'string' &&
        typeof region.recognitionConfidence === 'number' &&
        Array.isArray(region.quad),
    ) &&
    Array.isArray(value.lines) &&
    value.lines.every(
      (line) =>
        isRecord(line) &&
        (line.orientation === 'horizontal' || line.orientation === 'vertical') &&
        Array.isArray(line.items),
    )
  );
}

export interface CombinedSetupProgress {
  received: number;
  total: number;
  progress: number;
  state: ModelState;
}

/** Byte-weighted PLaMo + OCR onboarding progress, with readiness requiring both bundles. */
export function combinedSetupProgress(
  plamo: Pick<ModelStatus, 'received' | 'total' | 'state'>,
  ocr: Pick<AssetStatus<OcrTier>, 'received' | 'total' | 'state'>,
): CombinedSetupProgress {
  const received = plamo.received + ocr.received;
  const total = plamo.total + ocr.total;
  const ready = (state: ModelState): boolean => state === 'ready' || state === 'loaded';
  const state: ModelState =
    plamo.state === 'error' || ocr.state === 'error'
      ? 'error'
      : ready(plamo.state) && ready(ocr.state)
        ? 'ready'
        : plamo.state === 'loading' || ocr.state === 'loading'
          ? 'loading'
          : plamo.state === 'verifying' || ocr.state === 'verifying'
            ? 'verifying'
            : plamo.state === 'downloading' || ocr.state === 'downloading'
              ? 'downloading'
              : received > 0
                ? 'partial'
                : 'absent';
  return { received, total, progress: total > 0 ? Math.min(1, received / total) : 0, state };
}
