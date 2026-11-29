import { EngineError, isEngineErrorCode, type EngineErrorCode } from '../errors';
import { isModelId, type ModelId } from '../model/catalog';
import { isOcrAssetId, isOcrTier, type OcrAssetId, type OcrTier } from '../ocr/catalog';
import {
  INPAINT_EXTRA_TIMEOUT_MS,
  isInpaintModelId,
  type InpaintModelId,
} from '../inpaint/catalog';
import type { AssetStatus } from '../model/asset';
import { isTranslationChunk } from '../types';
import type { OcrQuad } from '../ocr/types';
import { isEraseQuads } from '../../shared/ocr';
import type {
  Formality,
  GlossaryEntry,
  TranslateOptions,
  TranslateSegment,
  TranslationChunk,
} from '../types';
import { isModelStatus, type EngineSource, type ModelStatus } from '../../shared/engine-status';
import {
  MAX_GLOSSARY_ENTRIES,
  MAX_GLOSSARY_MESSAGE_ENTRIES,
  MAX_GLOSSARY_TEXT,
} from '../../shared/glossary';
import { isTargetLanguage, type TargetLanguage } from '../../shared/languages';
import {
  isEngineSource,
  isIdleMinutes,
  isTierPreference,
  type IdleMinutes,
  type TierPreference,
} from '../../shared/settings';

export const ENGINE_HOST_PORT = 'sakutto:engine-host';
export const TRANSLATION_PORT = 'sakutto:translate';
/**
 * A model-progress event that is not tied to one request. The host uses it to publish
 * loading/loaded transitions so every open surface can refresh itself.
 */
export const MODEL_STATUS_PROGRESS_ID = 'sakutto:model-status';

/**
 * OCR is the only host operation with no streaming progress. A recognition that never posts a
 * result (stalled WASM init, a lost port, a wedged session) must not leave the reader pending
 * forever. Standard tier measures ~35.5 s/page on the committed real scan (2x render, maxSide 1600), so a
 * bound below that aborts a healthy recognition before it can produce an overlay. Leave
 * headroom for slower devices but keep a hard stop for a wedged WASM session.
 */
export const OCR_RECOGNITION_TIMEOUT_MS = 60_000;
/** High tier measures ~214 s/page on the same scan with the larger detector/recognizer. */
export const OCR_HIGH_RECOGNITION_TIMEOUT_MS = 240_000;
/** The caller's bound must follow the tier it actually asked the host to run. */
export function ocrRecognitionTimeoutMs(tier: OcrTier, inpaint?: InpaintModelId): number {
  const base = tier === 'high' ? OCR_HIGH_RECOGNITION_TIMEOUT_MS : OCR_RECOGNITION_TIMEOUT_MS;
  return inpaint ? base + INPAINT_EXTRA_TIMEOUT_MS : base;
}
/**
 * Local page/UI safety net for the tier actually requested. It sits above the matching host
 * bound, so the typed host timeout arrives first; it only fires when the host timer is lost.
 * Defaulting every page to the high-tier bound would leave a standard-tier scan 'reading' for
 * about four minutes when that fallback is the only timer left.
 */
export function ocrPageTimeoutMs(tier: OcrTier): number {
  return ocrRecognitionTimeoutMs(tier) + 2_000;
}
/** High-tier alias for callers that do not track the requested tier. */
export const OCR_PAGE_TIMEOUT_MS = ocrPageTimeoutMs('high');
/**
 * A delete waits for the host's shared recognition queue, so its client bound has to outlast
 * even a high-tier run that is only cancelled after the delete request arrives.
 */
export const OCR_DELETE_TIMEOUT_MS = OCR_PAGE_TIMEOUT_MS;

export type OcrFailureCode = 'model-missing' | 'timeout' | 'failed';

export interface OcrFailureResponse {
  __ocrError: OcrFailureCode;
}

export function isOcrFailureResponse(value: unknown): value is OcrFailureResponse {
  return (
    isRecord(value) &&
    (value.__ocrError === 'model-missing' ||
      value.__ocrError === 'timeout' ||
      value.__ocrError === 'failed')
  );
}

export interface SerializedTranslateOptions {
  src?: string;
  tgt: string;
  form: Formality;
  glossary?: GlossaryEntry[];
  context?: string;
  priority: number;
  eager?: boolean;
  preempt?: boolean;
  bypassCache?: boolean;
}

export function serializeTranslateOptions(options: TranslateOptions): SerializedTranslateOptions {
  return {
    tgt: options.tgt,
    form: options.form,
    priority: options.priority,
    ...(options.src !== undefined ? { src: options.src } : {}),
    ...(options.glossary && options.glossary.length > 0
      ? { glossary: options.glossary.map((entry) => ({ ...entry })) }
      : {}),
    ...(options.context !== undefined ? { context: options.context } : {}),
    ...(options.eager ? { eager: true } : {}),
    ...(options.preempt ? { preempt: true } : {}),
    ...(options.bypassCache ? { bypassCache: true } : {}),
  };
}

export function deserializeTranslateOptions(
  serialized: SerializedTranslateOptions,
  signal: AbortSignal,
): TranslateOptions {
  return {
    tgt: serialized.tgt,
    form: serialized.form,
    priority: serialized.priority,
    signal,
    ...(serialized.src !== undefined ? { src: serialized.src } : {}),
    ...(serialized.glossary ? { glossary: serialized.glossary } : {}),
    ...(serialized.context !== undefined ? { context: serialized.context } : {}),
    ...(serialized.eager ? { eager: true } : {}),
    ...(serialized.preempt ? { preempt: true } : {}),
    ...(serialized.bypassCache ? { bypassCache: true } : {}),
  };
}

export interface EngineErrorPayload {
  code: EngineErrorCode;
  message: string;
}

export function errorPayload(error: unknown): EngineErrorPayload {
  if (error instanceof EngineError) return { code: error.code, message: error.message };
  if (error instanceof Error) return { code: 'unknown', message: error.message };
  return { code: 'unknown', message: String(error) };
}

export function errorFromPayload(payload: EngineErrorPayload): EngineError {
  return new EngineError(payload.code, payload.message);
}

export interface TranslateRequest {
  type: 'translate';
  requestId: string;
  segments: TranslateSegment[];
  options: SerializedTranslateOptions;
}

export interface CancelRequest {
  type: 'cancel';
  requestId: string;
}

export interface StatusRequest {
  type: 'status';
  requestId: string;
}

export interface PingRequest {
  type: 'ping';
  requestId: string;
}

export interface ModelDownloadRequest {
  type: 'model-download';
  requestId: string;
  modelId: ModelId;
  /** Re-attach to an already running, non-aborted download without starting a new one. */
  attachOnly?: boolean;
}

export interface ModelCancelRequest {
  type: 'model-cancel';
  requestId: string;
  /** Cancel the model operation even when its request ID lived in an earlier worker. */
  modelId?: ModelId;
}

export interface ModelDeleteRequest {
  type: 'model-delete';
  requestId: string;
  modelId: ModelId;
}

export interface ModelUseRequest {
  type: 'model-use';
  requestId: string;
  modelId: ModelId;
}

export interface ModelWarmRequest {
  type: 'model-warm';
  requestId: string;
}

export interface ModelStatusRequest {
  type: 'model-status';
  requestId: string;
  modelId: ModelId;
}

export interface OcrImagePayload {
  width: number;
  height: number;
  /** Base64-encoded RGBA bytes, row-major with no stride. */
  data: string;
}

export interface OcrRecognizeRequest {
  type: 'ocr-recognize';
  requestId: string;
  tier: OcrTier;
  image: OcrImagePayload;
  /** Also return the image with the recognized text removed by this model. */
  inpaint?: InpaintModelId;
  /** Only find text regions; skip recognition (a vision model reads the text). */
  detectOnly?: boolean;
  /** Skip OCR; only remove the text in these areas with `inpaint`. */
  erase?: OcrQuad[];
}

export interface OcrCancelRequest {
  type: 'ocr-cancel';
  /** Request id of the recognition or model download to abort. */
  requestId: string;
}

export interface OcrStatusRequest {
  type: 'ocr-status';
  requestId: string;
  tier: OcrAssetId;
}

export interface OcrDownloadRequest {
  type: 'ocr-download';
  requestId: string;
  tier: OcrAssetId;
}

export interface OcrDeleteRequest {
  type: 'ocr-delete';
  requestId: string;
  tier: OcrAssetId;
}

export interface CacheClearRequest {
  type: 'cache-clear';
  requestId: string;
}

export interface TierSetRequest {
  type: 'tier-set';
  requestId: string;
  tier: TierPreference;
}

export interface LocalServerHostConfig {
  url: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
  allowRemote: boolean;
  parallel: number;
  /** Absent from older callers; treated as `pfml3`. */
  protocol?: 'pfml3' | 'chat';
}

export interface SourceSetRequest {
  type: 'source-set';
  requestId: string;
  engineSource: EngineSource;
  localServer: LocalServerHostConfig;
}

export interface BenchmarkRequest {
  type: 'benchmark';
  requestId: string;
}

/**
 * The service worker's copy of `selectedModelId`. Chrome's offscreen document cannot
 * read `chrome.storage`, so the worker sends the saved choice whenever it opens a port.
 */
export interface ModelSetRequest {
  type: 'model-set';
  requestId: string;
  modelId: ModelId;
}

/**
 * Settings the offscreen document otherwise reads from storage: idle unload, the
 * performance tier, and the inputs for cache prewarm. Pushed with `model-set`.
 */
export interface RuntimeSetRequest {
  type: 'runtime-set';
  requestId: string;
  idleMinutes: IdleMinutes;
  tier: TierPreference;
  targetLanguage: TargetLanguage;
  form: Formality;
  glossary: GlossaryEntry[];
  consented: boolean;
}

export interface FolderReloadRequest {
  type: 'folder-reload';
  requestId: string;
}

export interface FolderDeleteOpfsRequest {
  type: 'folder-delete-opfs';
  requestId: string;
  modelId: ModelId;
}

export interface FolderAdoptRequest {
  type: 'folder-adopt';
  requestId: string;
}

export interface FolderToBrowserRequest {
  type: 'folder-to-browser';
  requestId: string;
}

export type EngineHostRequest =
  | TranslateRequest
  | CancelRequest
  | StatusRequest
  | PingRequest
  | ModelDownloadRequest
  | ModelCancelRequest
  | ModelDeleteRequest
  | ModelUseRequest
  | ModelWarmRequest
  | ModelStatusRequest
  | OcrRecognizeRequest
  | OcrCancelRequest
  | OcrStatusRequest
  | OcrDownloadRequest
  | OcrDeleteRequest
  | CacheClearRequest
  | TierSetRequest
  | SourceSetRequest
  | BenchmarkRequest
  | ModelSetRequest
  | RuntimeSetRequest
  | FolderReloadRequest
  | FolderDeleteOpfsRequest
  | FolderAdoptRequest
  | FolderToBrowserRequest;

export interface ChunkEvent {
  type: 'chunk';
  requestId: string;
  chunk: TranslationChunk;
}

export interface DoneEvent {
  type: 'done';
  requestId: string;
}

export interface ErrorEvent {
  type: 'error';
  requestId: string;
  error: EngineErrorPayload;
}

export interface ModelProgressEvent {
  type: 'model-progress';
  requestId: string;
  status: ModelStatus;
}

export interface OcrProgressEvent {
  type: 'ocr-progress';
  requestId: string;
  status: AssetStatus<OcrAssetId>;
}

export interface ResponseEvent {
  type: 'response';
  requestId: string;
  ok: true;
  value: unknown;
}

export interface ResponseErrorEvent {
  type: 'response';
  requestId: string;
  ok: false;
  error: EngineErrorPayload;
}

/**
 * The host picked a model (an explicit Use, or a fallback because the saved one is
 * not on disk) and cannot write `chrome.storage` itself. The service worker saves it.
 * Posted on the engine port, ahead of the response for the request that caused it,
 * so the save finishes before that request resolves.
 */
export interface ModelPersistEvent {
  type: 'model-persist';
  modelId: ModelId;
}

export type EngineHostMessage =
  | ChunkEvent
  | DoneEvent
  | ErrorEvent
  | ModelProgressEvent
  | OcrProgressEvent
  | ResponseEvent
  | ResponseErrorEvent
  | ModelPersistEvent;

export interface TranslationStartRequest {
  type: 'start';
  requestId: string;
  segments: TranslateSegment[];
  options: SerializedTranslateOptions;
}

export interface TranslationCancelRequest {
  type: 'cancel';
  requestId: string;
}

export interface TranslationChunkEvent {
  type: 'chunk';
  requestId: string;
  chunk: TranslationChunk;
}

export interface TranslationDoneEvent {
  type: 'done';
  requestId: string;
}

export interface TranslationErrorEvent {
  type: 'error';
  requestId: string;
  error: EngineErrorPayload;
}

export type TranslationClientMessage = TranslationStartRequest | TranslationCancelRequest;

export type TranslationServerMessage =
  TranslationChunkEvent | TranslationDoneEvent | TranslationErrorEvent;

export const MAX_OCR_PIXELS = 16_777_216;
export const MAX_OCR_DIMENSION = 16_384;
const MAX_SEGMENTS = 2000;
const MAX_SEGMENT_ID = 200;
/**
 * Per-segment text in an offscreen message. Typed input is one segment, so this is also
 * the typed-box ceiling. 100_000 is a sanity bound for one chrome.runtime message, not a
 * billing quota: local translation has no per-character cost. The model still splits the
 * text into prompt-sized pieces. chrome.runtime messages can be tens of MB; 100k
 * characters is far below that.
 */
export const MAX_SEGMENT_TEXT = 100_000;
const MAX_CONTEXT_TEXT = 20_000;
const MAX_LANGUAGE_TAG = 35;
/** Offscreen translate requests outside ± this value are dropped. */
export const MAX_PRIORITY = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedText(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length <= maximum;
}

function isGlossary(
  value: unknown,
  maximum = MAX_GLOSSARY_MESSAGE_ENTRIES,
): value is GlossaryEntry[] {
  return (
    Array.isArray(value) &&
    value.length <= maximum &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        isBoundedText(entry.source, MAX_GLOSSARY_TEXT) &&
        isBoundedText(entry.target, MAX_GLOSSARY_TEXT),
    )
  );
}

export function isSerializedTranslateOptions(value: unknown): value is SerializedTranslateOptions {
  if (!isRecord(value)) return false;
  if (!isTargetLanguage(value.tgt)) return false;
  if (value.form !== 'polite' && value.form !== 'plain') return false;
  if (typeof value.priority !== 'number' || !Number.isFinite(value.priority)) return false;
  if (value.priority < -MAX_PRIORITY || value.priority > MAX_PRIORITY) return false;
  if (value.src !== undefined && !isBoundedText(value.src, MAX_LANGUAGE_TAG)) return false;
  if (value.context !== undefined && !isBoundedText(value.context, MAX_CONTEXT_TEXT)) return false;
  if (value.glossary !== undefined && !isGlossary(value.glossary)) return false;
  if (value.eager !== undefined && typeof value.eager !== 'boolean') return false;
  if (value.preempt !== undefined && typeof value.preempt !== 'boolean') return false;
  if (value.bypassCache !== undefined && typeof value.bypassCache !== 'boolean') return false;
  return true;
}

function isLocalServerHostConfig(value: unknown): value is LocalServerHostConfig {
  return (
    isRecord(value) &&
    typeof value.url === 'string' &&
    typeof value.model === 'string' &&
    typeof value.apiKey === 'string' &&
    typeof value.timeoutMs === 'number' &&
    Number.isFinite(value.timeoutMs) &&
    typeof value.allowRemote === 'boolean' &&
    (value.protocol === undefined || value.protocol === 'pfml3' || value.protocol === 'chat') &&
    typeof value.parallel === 'number' &&
    Number.isFinite(value.parallel)
  );
}

function isRequestId(value: Record<string, unknown>): boolean {
  return typeof value.requestId === 'string' && value.requestId.length > 0;
}

function isSegments(value: unknown): value is TranslateSegment[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_SEGMENTS &&
    value.every(
      (segment) =>
        isRecord(segment) &&
        isBoundedText(segment.id, MAX_SEGMENT_ID) &&
        segment.id.length > 0 &&
        isBoundedText(segment.text, MAX_SEGMENT_TEXT),
    )
  );
}

function isOcrImagePayload(value: unknown): value is OcrImagePayload {
  if (!isRecord(value)) return false;
  if (!Number.isSafeInteger(value.width) || !Number.isSafeInteger(value.height)) return false;
  const width = value.width as number;
  const height = value.height as number;
  if (width < 1 || height < 1 || width > MAX_OCR_DIMENSION || height > MAX_OCR_DIMENSION) {
    return false;
  }
  const pixels = width * height;
  if (pixels > MAX_OCR_PIXELS || typeof value.data !== 'string') return false;
  const bytes = pixels * 4;
  const expectedLength = Math.ceil(bytes / 3) * 4;
  return (
    value.data.length === expectedLength &&
    /^[A-Za-z0-9+/]*={0,2}$/u.test(value.data) &&
    !value.data.slice(0, -2).includes('=')
  );
}

function isAssetStatus(value: unknown): value is AssetStatus<OcrAssetId> {
  if (!isRecord(value) || !isOcrAssetId(value.id)) return false;
  if (
    typeof value.state !== 'string' ||
    ![
      'absent',
      'partial',
      'downloading',
      'verifying',
      'ready',
      'loading',
      'loaded',
      'error',
    ].includes(value.state)
  ) {
    return false;
  }
  return (
    typeof value.received === 'number' &&
    Number.isFinite(value.received) &&
    typeof value.total === 'number' &&
    Number.isFinite(value.total) &&
    typeof value.progress === 'number' &&
    Number.isFinite(value.progress) &&
    (value.error === undefined || typeof value.error === 'string')
  );
}

export function isEngineHostRequest(value: unknown): value is EngineHostRequest {
  if (!isRecord(value) || !isRequestId(value)) return false;

  switch (value.type) {
    case 'translate':
      return isSegments(value.segments) && isSerializedTranslateOptions(value.options);
    case 'status':
    case 'ping':
    case 'cancel':
    case 'ocr-cancel':
    case 'model-warm':
      return true;
    case 'model-cancel':
      return value.modelId === undefined || isModelId(value.modelId);
    case 'model-download':
      return (
        isModelId(value.modelId) &&
        (value.attachOnly === undefined || typeof value.attachOnly === 'boolean')
      );
    case 'model-delete':
    case 'model-use':
    case 'model-status':
      return isModelId(value.modelId);
    case 'ocr-recognize':
      return (
        isOcrTier(value.tier) &&
        isOcrImagePayload(value.image) &&
        (value.inpaint === undefined || isInpaintModelId(value.inpaint)) &&
        (value.detectOnly === undefined || typeof value.detectOnly === 'boolean') &&
        (value.erase === undefined || (isEraseQuads(value.erase) && value.inpaint !== undefined))
      );
    case 'ocr-status':
    case 'ocr-download':
    case 'ocr-delete':
      return isOcrAssetId(value.tier);
    case 'cache-clear':
    case 'benchmark':
      return true;
    case 'tier-set':
      return isTierPreference(value.tier);
    case 'source-set':
      return isEngineSource(value.engineSource) && isLocalServerHostConfig(value.localServer);
    case 'model-set':
      return isModelId(value.modelId);
    case 'folder-reload':
    case 'folder-adopt':
    case 'folder-to-browser':
      return true;
    case 'folder-delete-opfs':
      return isModelId(value.modelId);
    case 'runtime-set':
      return (
        isIdleMinutes(value.idleMinutes) &&
        isTierPreference(value.tier) &&
        isTargetLanguage(value.targetLanguage) &&
        (value.form === 'polite' || value.form === 'plain') &&
        isGlossary(value.glossary, MAX_GLOSSARY_ENTRIES) &&
        typeof value.consented === 'boolean'
      );
    default:
      return false;
  }
}

export function isTranslationStartRequest(value: unknown): value is TranslationStartRequest {
  return (
    isRecord(value) &&
    value.type === 'start' &&
    isRequestId(value) &&
    isSegments(value.segments) &&
    isSerializedTranslateOptions(value.options)
  );
}

export function isTranslationCancelRequest(value: unknown): value is TranslationCancelRequest {
  return isRecord(value) && value.type === 'cancel' && isRequestId(value);
}

function isErrorPayload(value: unknown): value is EngineErrorPayload {
  return isRecord(value) && isEngineErrorCode(value.code) && typeof value.message === 'string';
}

export function isEngineHostMessage(value: unknown): value is EngineHostMessage {
  if (!isRecord(value)) return false;
  if (value.type === 'model-persist') return isModelId(value.modelId);
  if (!isRequestId(value)) return false;

  switch (value.type) {
    case 'chunk':
      return isTranslationChunk(value.chunk);
    case 'done':
      return true;
    case 'error':
      return isErrorPayload(value.error);
    case 'model-progress':
      return isModelStatus(value.status);
    case 'ocr-progress':
      return isAssetStatus(value.status);
    case 'response':
      return (
        typeof value.ok === 'boolean' && (value.ok ? 'value' in value : isErrorPayload(value.error))
      );
    default:
      return false;
  }
}

export function isTranslationServerMessage(value: unknown): value is TranslationServerMessage {
  if (!isRecord(value) || !isRequestId(value)) return false;

  switch (value.type) {
    case 'chunk':
      return isTranslationChunk(value.chunk);
    case 'done':
      return true;
    case 'error':
      return isErrorPayload(value.error);
    default:
      return false;
  }
}
