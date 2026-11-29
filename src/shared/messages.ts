import { browser } from 'wxt/browser';
import { readRuntimeLastError } from './runtime-last-error';
import { isModelId, type ModelId } from '@/engine/model/catalog';
import { isSharedFolderStatus, type SharedFolderStatus } from '@/engine/model/folder-status';
import {
  isEngineStatus,
  isModelStatus,
  type EngineStatus,
  type ModelStatus,
} from '@/shared/engine-status';
import { isEngineCapabilities, type EngineCapabilities } from './capabilities';
import type { EngineKind } from '@/engine/types';
import { isOcrAssetId, type OcrAssetId, type OcrTier } from '@/engine/ocr/catalog';
import { isInpaintModelId, type InpaintModelId } from '@/engine/inpaint/catalog';
import {
  isOcrFailureResponse,
  ocrRecognitionTimeoutMs,
  type OcrFailureCode,
  type OcrImagePayload,
} from '@/engine/offscreen/protocol';
import type { OcrResult } from '@/engine/ocr/types';
import type { AssetStatus } from '@/engine/model/asset';
import { isEraseQuads, isOcrAssetStatus, isOcrResult } from './ocr';
import type { OcrQuad } from '@/engine/ocr/types';
import { isSiteHost, type SiteAuto } from '@/dom/sites';
import type { QualitySample } from './quality';
import { isQualitySample } from './quality';
import type { DisplayMode, TierPreference } from './settings';
import { isTierPreference } from './settings';
import { WEBGPU_DEBUG_MESSAGE_TYPE } from './gpu-diagnostic';
import { isRecord } from './object';

export interface PageInfo {
  lang: string;
}

export interface PageInfoRequest {
  type: 'page:info';
}

export type PageCommandName = 'toggle' | 'restore' | 'bilingual' | 'selection' | 'compose';

export interface PageCommandRequest {
  type: 'page:command';
  command: PageCommandName;
}

export interface PageStateRequest {
  type: 'page:state';
}

export interface PageViewState {
  active: boolean;
  display: DisplayMode;
  engine: EngineKind | null;
  pending: number;
  done: number;
  total: number;
  host: string;
  auto: SiteAuto;
  targetLanguage: string;
  pageLanguage: string | null;
  targetAdjusted: boolean;
  sameLanguage: boolean;
  tokensPerSecond: number | null;
  segmentsPerSecond: number | null;
  /** Visible prose that stayed in the source language because no segment could be built. */
  skipped: number;
}

const PAGE_COMMANDS: ReadonlySet<string> = new Set<PageCommandName>([
  'toggle',
  'restore',
  'bilingual',
  'selection',
  'compose',
]);

export interface EngineCapabilitiesRequest {
  type: 'engine:capabilities';
}

export interface EngineProbeRequest {
  type: 'engine:probe';
}

export interface WebGpuDebugQuery {
  type: 'engine:webgpu-debug';
}

export interface EngineProbeResponse {
  source: 'offscreen';
  capabilities: EngineCapabilities;
}

export interface EngineStatusRequest {
  type: 'engine:status';
}

export interface EngineWarmRequest {
  type: 'engine:warm';
}

export interface SiteGrantRequest {
  type: 'site:grant';
  host: string;
}

export interface ShortcutQuery {
  type: 'commands:shortcuts';
}

export interface OpenSetupRequest {
  type: 'ui:open-setup';
}

export interface CaptionTimedtextRequest {
  type: 'captions:timedtext';
  url: string;
}

export interface CaptionPlayerResponseRequest {
  type: 'captions:player-response';
}

/**
 * The key each rebindable command holds right now, as the browser reports it: `Alt+A`,
 * `Ctrl+Shift+A` / `⌃⇧A` on a Mac, or `''` for a command with no key. `null` means the
 * command was not listed.
 */
export interface ShortcutSnapshot {
  'translate-page': string | null;
  'toggle-bilingual': string | null;
  'translate-selection': string | null;
  'translate-compose': string | null;
}

/**
 * Whether the browser has assigned a key to each command at least once since we first
 * observed `commands.getAll()`. `true` means a later empty binding is a user clear.
 */
export interface ShortcutAssigned {
  'translate-page': boolean;
  'toggle-bilingual': boolean;
  'translate-selection': boolean;
  'translate-compose': boolean;
}

/** Live bindings plus the persisted "ever assigned" map used by Firefox restoration. */
export interface ShortcutQueryResult {
  snapshot: ShortcutSnapshot;
  assigned: ShortcutAssigned;
  /**
   * The broad optional-origin grant. Content scripts cannot call `permissions.contains`
   * themselves, so the background includes it with the bindings they already query.
   */
  allSitesAccess?: boolean;
}

export interface ModelDownloadRequest {
  type: 'model:download';
  modelId: ModelId;
}

export interface ModelCancelRequest {
  type: 'model:cancel';
  modelId: ModelId;
}

export interface ModelDeleteRequest {
  type: 'model:delete';
  modelId: ModelId;
}

export interface ModelUseRequest {
  type: 'model:use';
  modelId: ModelId;
}

export interface ModelProgressMessage {
  type: 'model:progress';
  status: ModelStatus;
}

export interface ModelInspectRequest {
  type: 'model:inspect';
  modelId: ModelId;
}

export interface OcrDownloadRequest {
  type: 'ocr:download';
  /** An OCR tier or an optional text-removal model; both live in the OCR asset store. */
  tier: OcrAssetId;
}

export interface OcrCancelRequest {
  type: 'ocr:cancel';
  tier: OcrAssetId;
  /** Present for one recognition; absent to cancel the shared tier download. */
  requestId?: string;
}

export interface OcrDeleteRequest {
  type: 'ocr:delete';
  tier: OcrAssetId;
}

export interface OcrInspectRequest {
  type: 'ocr:inspect';
  tier: OcrAssetId;
}

export interface OcrRecognizeRequest {
  type: 'ocr:recognize';
  tier: OcrTier;
  requestId: string;
  image: OcrImagePayload;
  /** Also return a copy of the image with the recognized text removed by this model. */
  inpaint?: InpaintModelId;
  /** Only find text regions, without recognizing them. */
  detectOnly?: boolean;
  /**
   * Skip OCR and only remove the text in these areas with `inpaint` (the page already drew
   * the translation over a flat cover and swaps in the cleaned image when it arrives).
   */
  erase?: OcrQuad[];
}

export interface OcrProgressMessage {
  type: 'ocr:progress';
  status: AssetStatus<OcrAssetId>;
}

export interface ModelAttachRequest {
  type: 'model:attach';
  modelId: ModelId;
}

export interface ModelFolderReloadRequest {
  type: 'model-folder:reload';
}

export interface ModelFolderDeleteOpfsRequest {
  type: 'model-folder:delete-opfs';
  modelId: ModelId;
}

export interface ModelFolderAdoptRequest {
  type: 'model-folder:adopt';
}

export interface ModelFolderToBrowserRequest {
  type: 'model-folder:to-browser';
}

export interface ModelFolderToBrowserResult {
  folder: SharedFolderStatus;
  copied: readonly ModelId[];
}

export interface CacheClearRequest {
  type: 'cache:clear';
}

export interface EngineTierRequest {
  type: 'engine:tier';
  tier: TierPreference;
}

export interface QualitySampleRequest {
  type: 'quality:sample';
}

export function isPageInfoRequest(value: unknown): value is PageInfoRequest {
  return isRecord(value) && value.type === 'page:info';
}

export function isPageCommandRequest(value: unknown): value is PageCommandRequest {
  return (
    isRecord(value) &&
    value.type === 'page:command' &&
    typeof value.command === 'string' &&
    PAGE_COMMANDS.has(value.command)
  );
}

export function isPageStateRequest(value: unknown): value is PageStateRequest {
  return isRecord(value) && value.type === 'page:state';
}

export function isPageViewState(value: unknown): value is PageViewState {
  return (
    isRecord(value) &&
    typeof value.active === 'boolean' &&
    (value.display === 'replace' || value.display === 'bilingual') &&
    (value.engine === null || value.engine === 'plamo' || value.engine === 'chrome') &&
    typeof value.pending === 'number' &&
    typeof value.done === 'number' &&
    typeof value.total === 'number' &&
    typeof value.host === 'string' &&
    (value.auto === 'ask' || value.auto === 'always' || value.auto === 'never') &&
    typeof value.targetLanguage === 'string' &&
    (value.pageLanguage === null || typeof value.pageLanguage === 'string') &&
    typeof value.targetAdjusted === 'boolean' &&
    typeof value.sameLanguage === 'boolean' &&
    (value.tokensPerSecond === null || typeof value.tokensPerSecond === 'number') &&
    (value.segmentsPerSecond === null || typeof value.segmentsPerSecond === 'number') &&
    (value.skipped === undefined || (typeof value.skipped === 'number' && value.skipped >= 0))
  );
}

export function isEngineCapabilitiesRequest(value: unknown): value is EngineCapabilitiesRequest {
  return isRecord(value) && value.type === 'engine:capabilities';
}

export function isEngineProbeRequest(value: unknown): value is EngineProbeRequest {
  return isRecord(value) && value.type === 'engine:probe';
}

export function isWebGpuDebugQuery(value: unknown): value is WebGpuDebugQuery {
  return isRecord(value) && value.type === WEBGPU_DEBUG_MESSAGE_TYPE;
}

export function isEngineStatusRequest(value: unknown): value is EngineStatusRequest {
  return isRecord(value) && value.type === 'engine:status';
}

export function isEngineWarmRequest(value: unknown): value is EngineWarmRequest {
  return isRecord(value) && value.type === 'engine:warm';
}

export function isSiteGrantRequest(value: unknown): value is SiteGrantRequest {
  return isRecord(value) && value.type === 'site:grant' && isSiteHost(value.host);
}

export function isShortcutQuery(value: unknown): value is ShortcutQuery {
  return isRecord(value) && value.type === 'commands:shortcuts';
}

export function isOpenSetupRequest(value: unknown): value is OpenSetupRequest {
  return isRecord(value) && value.type === 'ui:open-setup';
}

export function isCaptionTimedtextRequest(value: unknown): value is CaptionTimedtextRequest {
  return (
    isRecord(value) &&
    value.type === 'captions:timedtext' &&
    typeof value.url === 'string' &&
    value.url.length > 0
  );
}

export function isCaptionPlayerResponseRequest(
  value: unknown,
): value is CaptionPlayerResponseRequest {
  return isRecord(value) && value.type === 'captions:player-response';
}

function isShortcutBinding(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

export function isShortcutSnapshot(value: unknown): value is ShortcutSnapshot {
  return (
    isRecord(value) &&
    isShortcutBinding(value['translate-page']) &&
    isShortcutBinding(value['toggle-bilingual']) &&
    isShortcutBinding(value['translate-selection']) &&
    isShortcutBinding(value['translate-compose'])
  );
}

function isShortcutAssignedFlag(value: unknown): value is boolean {
  return value === true || value === false;
}

export function isShortcutAssigned(value: unknown): value is ShortcutAssigned {
  return (
    isRecord(value) &&
    isShortcutAssignedFlag(value['translate-page']) &&
    isShortcutAssignedFlag(value['toggle-bilingual']) &&
    isShortcutAssignedFlag(value['translate-selection']) &&
    isShortcutAssignedFlag(value['translate-compose'])
  );
}

export function isShortcutQueryResult(value: unknown): value is ShortcutQueryResult {
  return (
    isRecord(value) &&
    isShortcutSnapshot(value.snapshot) &&
    isShortcutAssigned(value.assigned) &&
    (value.allSitesAccess === undefined || typeof value.allSitesAccess === 'boolean')
  );
}

export function isModelDownloadRequest(value: unknown): value is ModelDownloadRequest {
  return isRecord(value) && value.type === 'model:download' && isModelId(value.modelId);
}

export function isModelCancelRequest(value: unknown): value is ModelCancelRequest {
  return isRecord(value) && value.type === 'model:cancel' && isModelId(value.modelId);
}

export function isModelDeleteRequest(value: unknown): value is ModelDeleteRequest {
  return isRecord(value) && value.type === 'model:delete' && isModelId(value.modelId);
}

export function isModelUseRequest(value: unknown): value is ModelUseRequest {
  return isRecord(value) && value.type === 'model:use' && isModelId(value.modelId);
}

export function isModelProgressMessage(value: unknown): value is ModelProgressMessage {
  return isRecord(value) && value.type === 'model:progress' && isModelStatus(value.status);
}

export function isModelInspectRequest(value: unknown): value is ModelInspectRequest {
  return isRecord(value) && value.type === 'model:inspect' && isModelId(value.modelId);
}

export function isOcrDownloadRequest(value: unknown): value is OcrDownloadRequest {
  return isRecord(value) && value.type === 'ocr:download' && isOcrStatusTier(value.tier);
}

export function isOcrCancelRequest(value: unknown): value is OcrCancelRequest {
  return (
    isRecord(value) &&
    value.type === 'ocr:cancel' &&
    isOcrStatusTier(value.tier) &&
    (value.requestId === undefined ||
      (typeof value.requestId === 'string' && value.requestId.length > 0))
  );
}

export function isOcrDeleteRequest(value: unknown): value is OcrDeleteRequest {
  return isRecord(value) && value.type === 'ocr:delete' && isOcrStatusTier(value.tier);
}

export function isOcrInspectRequest(value: unknown): value is OcrInspectRequest {
  return isRecord(value) && value.type === 'ocr:inspect' && isOcrStatusTier(value.tier);
}

export function isOcrRecognizeRequest(value: unknown): value is OcrRecognizeRequest {
  return (
    isRecord(value) &&
    value.type === 'ocr:recognize' &&
    isOcrRecognizeTier(value.tier) &&
    (value.inpaint === undefined || isInpaintModelId(value.inpaint)) &&
    (value.detectOnly === undefined || typeof value.detectOnly === 'boolean') &&
    (value.erase === undefined || (isEraseQuads(value.erase) && value.inpaint !== undefined)) &&
    typeof value.requestId === 'string' &&
    value.requestId.length > 0 &&
    isRecord(value.image) &&
    typeof value.image.width === 'number' &&
    typeof value.image.height === 'number' &&
    typeof value.image.data === 'string'
  );
}

export function isOcrProgressMessage(value: unknown): value is OcrProgressMessage {
  return isRecord(value) && value.type === 'ocr:progress' && isOcrAssetStatus(value.status);
}

function isOcrRecognizeTier(value: unknown): value is OcrTier {
  return value === 'standard' || value === 'high';
}

function isOcrStatusTier(value: unknown): value is OcrAssetId {
  return isOcrAssetId(value);
}

export function isModelAttachRequest(value: unknown): value is ModelAttachRequest {
  return isRecord(value) && value.type === 'model:attach' && isModelId(value.modelId);
}

export function isModelFolderReloadRequest(value: unknown): value is ModelFolderReloadRequest {
  return isRecord(value) && value.type === 'model-folder:reload';
}

export function isModelFolderDeleteOpfsRequest(
  value: unknown,
): value is ModelFolderDeleteOpfsRequest {
  return isRecord(value) && value.type === 'model-folder:delete-opfs' && isModelId(value.modelId);
}

export function isModelFolderAdoptRequest(value: unknown): value is ModelFolderAdoptRequest {
  return isRecord(value) && value.type === 'model-folder:adopt';
}

export function isModelFolderToBrowserRequest(
  value: unknown,
): value is ModelFolderToBrowserRequest {
  return isRecord(value) && value.type === 'model-folder:to-browser';
}

export function isModelFolderToBrowserResult(value: unknown): value is ModelFolderToBrowserResult {
  return (
    isRecord(value) &&
    isSharedFolderStatus(value.folder) &&
    Array.isArray(value.copied) &&
    value.copied.every((id) => isModelId(id))
  );
}

export function isCacheClearRequest(value: unknown): value is CacheClearRequest {
  return isRecord(value) && value.type === 'cache:clear';
}

export function isEngineTierRequest(value: unknown): value is EngineTierRequest {
  return isRecord(value) && value.type === 'engine:tier' && isTierPreference(value.tier);
}

export function isQualitySampleRequest(value: unknown): value is QualitySampleRequest {
  return isRecord(value) && value.type === 'quality:sample';
}

export function isPageInfo(value: unknown): value is PageInfo {
  return isRecord(value) && typeof value.lang === 'string';
}

export function isEngineProbeResponse(value: unknown): value is EngineProbeResponse {
  return (
    isRecord(value) && value.source === 'offscreen' && isEngineCapabilities(value.capabilities)
  );
}

export async function requestPageState(tabId: number): Promise<PageViewState | null> {
  try {
    const response: unknown = await browser.tabs.sendMessage(tabId, {
      type: 'page:state',
    } satisfies PageStateRequest);
    return isPageViewState(response) ? response : null;
  } catch {
    readRuntimeLastError();
    return null;
  }
}

export async function requestPageCommand(
  tabId: number,
  command: PageCommandName,
  frameId?: number,
): Promise<PageViewState | null> {
  try {
    const response: unknown = await browser.tabs.sendMessage(
      tabId,
      {
        type: 'page:command',
        command,
      } satisfies PageCommandRequest,
      frameId === undefined ? {} : { frameId },
    );
    return isPageViewState(response) ? response : null;
  } catch {
    readRuntimeLastError();
    return null;
  }
}

export async function requestPageInfo(tabId: number, frameId?: number): Promise<PageInfo | null> {
  try {
    const response: unknown = await browser.tabs.sendMessage(
      tabId,
      {
        type: 'page:info',
      } satisfies PageInfoRequest,
      frameId === undefined ? {} : { frameId },
    );
    return isPageInfo(response) ? response : null;
  } catch {
    readRuntimeLastError();
    return null;
  }
}

export async function requestEngineProbe(): Promise<EngineCapabilities | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'engine:probe',
    } satisfies EngineProbeRequest);
    return isEngineProbeResponse(response) ? response.capabilities : null;
  } catch {
    return null;
  }
}

export async function requestEngineCapabilities(): Promise<EngineCapabilities | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'engine:capabilities',
    } satisfies EngineCapabilitiesRequest);
    return isEngineCapabilities(response) ? response : null;
  } catch {
    return null;
  }
}

export async function requestEngineStatus(): Promise<EngineStatus | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'engine:status',
    } satisfies EngineStatusRequest);
    return isEngineStatus(response) ? response : null;
  } catch {
    return null;
  }
}

export async function requestEngineWarm(): Promise<boolean> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'engine:warm',
    } satisfies EngineWarmRequest);
    return response === true;
  } catch {
    return false;
  }
}

export async function requestShortcutSnapshot(): Promise<ShortcutQueryResult | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'commands:shortcuts',
    } satisfies ShortcutQuery);
    return isShortcutQueryResult(response) ? response : null;
  } catch {
    return null;
  }
}

export async function requestModelDownload(modelId: ModelId): Promise<boolean> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'model:download',
      modelId,
    } satisfies ModelDownloadRequest);
    return response === true;
  } catch {
    return false;
  }
}

export async function requestModelCancel(modelId: ModelId): Promise<void> {
  try {
    await browser.runtime.sendMessage({
      type: 'model:cancel',
      modelId,
    } satisfies ModelCancelRequest);
  } catch {
    // Cancelling is best effort.
  }
}

export async function requestModelDelete(modelId: ModelId): Promise<ModelStatus | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'model:delete',
      modelId,
    } satisfies ModelDeleteRequest);
    return isModelStatus(response) ? response : null;
  } catch {
    return null;
  }
}

export async function requestModelInspect(modelId: ModelId): Promise<ModelStatus | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'model:inspect',
      modelId,
    } satisfies ModelInspectRequest);
    return isModelStatus(response) ? response : null;
  } catch {
    return null;
  }
}

export async function requestOcrDownload(tier: OcrAssetId): Promise<boolean> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'ocr:download',
      tier,
    } satisfies OcrDownloadRequest);
    return response === true;
  } catch {
    return false;
  }
}

export async function requestOcrCancel(tier: OcrAssetId, requestId?: string): Promise<void> {
  try {
    await browser.runtime.sendMessage({
      type: 'ocr:cancel',
      tier,
      ...(requestId === undefined ? {} : { requestId }),
    } satisfies OcrCancelRequest);
  } catch {
    // Cancelling is best effort.
  }
}

export async function requestOcrDelete(tier: OcrAssetId): Promise<AssetStatus<OcrAssetId> | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'ocr:delete',
      tier,
    } satisfies OcrDeleteRequest);
    return isOcrAssetStatus(response) ? response : null;
  } catch {
    return null;
  }
}

export async function requestModelAttach(modelId: ModelId): Promise<ModelStatus | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'model:attach',
      modelId,
    } satisfies ModelAttachRequest);
    return isModelStatus(response) ? response : null;
  } catch {
    return null;
  }
}

export async function requestOcrInspect(tier: OcrAssetId): Promise<AssetStatus<OcrAssetId> | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'ocr:inspect',
      tier,
    } satisfies OcrInspectRequest);
    return isOcrAssetStatus(response) ? response : null;
  } catch {
    return null;
  }
}

function createOcrRequestId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `ocr-${String(Date.now())}-${Math.random().toString(36).slice(2)}`;
}

export interface OcrRecognizeOutcome {
  result: OcrResult | null;
  error: OcrFailureCode | null;
  /** Diagnostic detail for a failed request; never shown directly to users. */
  detail?: string;
}

/**
 * Same request as `requestOcrRecognize`, but the caller can tell a model that was never
 * downloaded from a recognition that failed or timed out, so it can show an actionable error
 * instead of leaving a scanned page in the "reading" state forever.
 */
export async function requestOcrRecognizeDetailed(
  tier: OcrTier,
  image: OcrImagePayload,
  signal?: AbortSignal,
  inpaint?: InpaintModelId,
  detectOnly = false,
  erase?: OcrQuad[],
): Promise<OcrRecognizeOutcome> {
  const requestId = createOcrRequestId();
  const cancel = (): void => {
    void requestOcrCancel(tier, requestId);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) {
    signal.removeEventListener('abort', cancel);
    return { result: null, error: null };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<OcrRecognizeOutcome>((resolve) => {
    timer = setTimeout(
      () => {
        void requestOcrCancel(tier, requestId);
        resolve({ result: null, error: 'timeout' });
      },
      ocrRecognitionTimeoutMs(tier, inpaint) + 2_000,
    );
  });
  try {
    const response: unknown = await Promise.race([
      browser.runtime.sendMessage({
        type: 'ocr:recognize',
        tier,
        requestId,
        image,
        ...(inpaint ? { inpaint } : {}),
        ...(detectOnly ? { detectOnly: true } : {}),
        ...(erase ? { erase } : {}),
      } satisfies OcrRecognizeRequest),
      timeout,
    ]);
    if (isOcrFailureResponse(response)) return { result: null, error: response.__ocrError };
    return { result: isOcrResult(response) ? response : null, error: null };
  } catch (error) {
    return {
      result: null,
      error: null,
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

export async function requestOcrRecognize(
  tier: OcrTier,
  image: OcrImagePayload,
  signal?: AbortSignal,
): Promise<OcrResult | null> {
  return (await requestOcrRecognizeDetailed(tier, image, signal)).result;
}

export async function requestCacheClear(): Promise<boolean> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'cache:clear',
    } satisfies CacheClearRequest);
    return response === true;
  } catch {
    return false;
  }
}

export async function requestEngineTier(tier: TierPreference): Promise<boolean> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'engine:tier',
      tier,
    } satisfies EngineTierRequest);
    return response === true;
  } catch {
    return false;
  }
}

export async function requestQualitySample(): Promise<QualitySample | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'quality:sample',
    } satisfies QualitySampleRequest);
    return isQualitySample(response) ? response : null;
  } catch {
    return null;
  }
}

export async function requestModelUse(modelId: ModelId): Promise<ModelStatus | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'model:use',
      modelId,
    } satisfies ModelUseRequest);
    return isModelStatus(response) ? response : null;
  } catch {
    return null;
  }
}

export async function requestModelFolderReload(): Promise<SharedFolderStatus | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'model-folder:reload',
    } satisfies ModelFolderReloadRequest);
    return isSharedFolderStatus(response) ? response : null;
  } catch {
    return null;
  }
}

export async function requestResumeFolderGrantPending(): Promise<boolean> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'folder:resume-pending',
    });
    return response === true;
  } catch {
    return false;
  }
}

export async function requestModelFolderDeleteOpfs(
  modelId: ModelId,
): Promise<SharedFolderStatus | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'model-folder:delete-opfs',
      modelId,
    } satisfies ModelFolderDeleteOpfsRequest);
    return isSharedFolderStatus(response) ? response : null;
  } catch {
    return null;
  }
}

/** Link the persisted folder handle and move verified OPFS models into it. */
export async function requestModelFolderAdopt(): Promise<SharedFolderStatus | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'model-folder:adopt',
    } satisfies ModelFolderAdoptRequest);
    return isSharedFolderStatus(response) ? response : null;
  } catch {
    return null;
  }
}

/** Copy verified folder models into OPFS, then stop using the folder handle. */
export async function requestModelFolderToBrowser(): Promise<ModelFolderToBrowserResult | null> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'model-folder:to-browser',
    } satisfies ModelFolderToBrowserRequest);
    return isModelFolderToBrowserResult(response) ? response : null;
  } catch {
    return null;
  }
}
