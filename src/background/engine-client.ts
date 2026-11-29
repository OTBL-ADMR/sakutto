import { browser, type Browser } from 'wxt/browser';
import { bindPortDisconnectCleanup, readRuntimeLastError } from '@/shared/runtime-last-error';
import { abortError, EngineError, isAbortError } from '@/engine/errors';
import type { ModelId } from '@/engine/model/catalog';
import type { OcrAssetId, OcrTier } from '@/engine/ocr/catalog';
import type { InpaintModelId } from '@/engine/inpaint/catalog';
import type { OcrResult } from '@/engine/ocr/types';
import type { AssetStatus } from '@/engine/model/asset';
import { isOcrAssetStatus, isOcrResult } from '@/shared/ocr';
import {
  ENGINE_HOST_PORT,
  MODEL_STATUS_PROGRESS_ID,
  OCR_DELETE_TIMEOUT_MS,
  OCR_PAGE_TIMEOUT_MS,
  ocrRecognitionTimeoutMs,
  errorFromPayload,
  isEngineHostMessage,
  serializeTranslateOptions,
  type EngineHostRequest,
  type BenchmarkRequest,
  type CacheClearRequest,
  type FolderAdoptRequest,
  type FolderDeleteOpfsRequest,
  type FolderReloadRequest,
  type FolderToBrowserRequest,
  type ModelDeleteRequest,
  type ModelDownloadRequest,
  type ModelStatusRequest,
  type ModelUseRequest,
  type ModelWarmRequest,
  type OcrDeleteRequest,
  type OcrDownloadRequest,
  type OcrRecognizeRequest,
  type OcrStatusRequest,
  type PingRequest,
  type RuntimeSetRequest,
  type SourceSetRequest,
  type StatusRequest,
  type TierSetRequest,
  type TranslateRequest,
} from '@/engine/offscreen/protocol';
import { ChunkStream } from '@/engine/queue/chunk-stream';
import type { TranslateOptions, TranslateSegment, TranslationChunk } from '@/engine/types';
import { advanceModelStatus } from '@/shared/model-progress';
import { isSharedFolderStatus, type SharedFolderStatus } from '@/engine/model/folder-status';
import {
  isEngineStatus,
  isModelStatus,
  type EngineStatus,
  type ModelStatus,
} from '@/shared/engine-status';
import { hasLicenseConsent } from '@/shared/agreement';
import type { Settings, TierPreference } from '@/shared/settings';
import { loadSettings, saveSettings } from '@/shared/storage';
import { isModelFolderToBrowserResult, type ModelFolderToBrowserResult } from '@/shared/messages';
import type { OffscreenController } from './offscreen-lifecycle';

type RequestWithoutId =
  | Omit<StatusRequest, 'requestId'>
  | Omit<PingRequest, 'requestId'>
  | Omit<ModelDownloadRequest, 'requestId'>
  | Omit<ModelDeleteRequest, 'requestId'>
  | Omit<ModelUseRequest, 'requestId'>
  | Omit<ModelWarmRequest, 'requestId'>
  | Omit<ModelStatusRequest, 'requestId'>
  | Omit<OcrStatusRequest, 'requestId'>
  | Omit<OcrDeleteRequest, 'requestId'>
  | Omit<CacheClearRequest, 'requestId'>
  | Omit<TierSetRequest, 'requestId'>
  | Omit<SourceSetRequest, 'requestId'>
  | Omit<BenchmarkRequest, 'requestId'>
  | Omit<FolderReloadRequest, 'requestId'>
  | Omit<FolderDeleteOpfsRequest, 'requestId'>
  | Omit<FolderAdoptRequest, 'requestId'>
  | Omit<FolderToBrowserRequest, 'requestId'>;

const FOLDER_TRANSFER_TIMEOUT_MS = 15 * 60 * 1000;
const DOWNLOAD_ATTACH_ATTEMPTS = 3;
const DOWNLOAD_ATTACH_DELAY_MS = 500;

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: unknown): void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface RequestOptions {
  timeoutMs?: number;
  retry?: boolean;
  /** Recreate the offscreen document when a host-gone response leaves attempts unused. */
  recover?: boolean;
  /** Keep the port attached when a slow host response is mistaken for a host-gone error. */
  keepPort?: boolean;
}

function createRequestId(): string {
  return crypto.randomUUID();
}

function isMilliseconds(value: unknown): value is { milliseconds: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'milliseconds' in value &&
    typeof value.milliseconds === 'number' &&
    Number.isFinite(value.milliseconds)
  );
}

function hostError(message: string, cause?: unknown): EngineError {
  return new EngineError(
    'offscreen-unavailable',
    message,
    cause === undefined ? undefined : { cause },
  );
}

/**
 * A host that did not answer in time is not the same as a host that went away. Callers still
 * see the public offscreen-unavailable code, but the client can keep the port and the offscreen
 * document attached instead of treating a slow OCR run as a dead host.
 */
class HostTimeoutError extends EngineError {
  readonly timedOut = true;
}

function hostTimeoutError(): HostTimeoutError {
  return new HostTimeoutError(
    'offscreen-unavailable',
    'The translation host did not respond in time.',
  );
}

function isHostTimeout(error: unknown): boolean {
  return error instanceof HostTimeoutError;
}

export class EngineClient {
  private port: Browser.runtime.Port | null = null;
  private connecting: Promise<Browser.runtime.Port> | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly streams = new Map<string, ChunkStream<TranslationChunk>>();
  private readonly progress = new Map<string, (status: ModelStatus) => void>();
  private readonly ocrProgress = new Map<string, (status: AssetStatus<OcrAssetId>) => void>();
  private readonly ocrStatusListeners = new Set<(status: AssetStatus<OcrAssetId>) => void>();
  private readonly modelMarks = new Map<string, ModelStatus>();
  private readonly modelStatusListeners = new Set<(status: ModelStatus) => void>();
  private sourceKey = '';
  private runtimeKey = '';
  private pushedModelId: ModelId | null = null;
  private inbox: Promise<void> = Promise.resolve();
  /** Recognitions whose result the host has not posted yet. */
  private activeRecognitions = 0;

  constructor(private readonly controller: OffscreenController) {}

  async status(): Promise<EngineStatus> {
    await this.ensureSource();
    const value = await this.request({ type: 'status' }, { timeoutMs: 15_000 });
    if (!isEngineStatus(value)) throw hostError('The engine host returned an invalid status.');
    return value;
  }

  async ensureHost(): Promise<void> {
    await this.controller.ensure();
  }

  async ping(): Promise<void> {
    await this.ensureSource();
    await this.request({ type: 'ping' }, { timeoutMs: 2_000, retry: false, recover: false });
  }

  async deleteModel(modelId: ModelId): Promise<ModelStatus> {
    const value = await this.request({ type: 'model-delete', modelId }, { timeoutMs: 30_000 });
    if (!isModelStatus(value)) throw hostError('The engine host returned an invalid status.');
    return value;
  }

  async useModel(modelId: ModelId): Promise<ModelStatus> {
    const value = await this.request({ type: 'model-use', modelId }, { timeoutMs: 30_000 });
    if (!isModelStatus(value)) throw hostError('The engine host returned an invalid status.');
    return value;
  }

  async warmModel(): Promise<ModelStatus> {
    await this.ensureSource();
    const value = await this.request({ type: 'model-warm' }, { timeoutMs: 120_000, retry: false });
    if (!isModelStatus(value)) throw hostError('The engine host returned an invalid status.');
    return value;
  }

  async modelStatus(modelId: ModelId): Promise<ModelStatus> {
    await this.ensureSource();
    const value = await this.request({ type: 'model-status', modelId }, { timeoutMs: 15_000 });
    if (!isModelStatus(value)) throw hostError('The engine host returned an invalid status.');
    return value;
  }

  async ocrStatus(tier: OcrAssetId): Promise<AssetStatus<OcrAssetId>> {
    await this.ensureSource();
    // A status poll is cheap, but an OCR run owns the host's main thread between pipeline
    // yields. While one is in flight, wait for the page bound instead of racing it; the
    // OCR-busy timeout guard in request() keeps the port attached in either case.
    const timeoutMs = this.activeRecognitions > 0 ? OCR_PAGE_TIMEOUT_MS : 15_000;
    const value = await this.request({ type: 'ocr-status', tier }, { timeoutMs });
    if (!isOcrAssetStatus(value)) throw hostError('The OCR host returned an invalid status.');
    return value;
  }

  async deleteOcr(tier: OcrAssetId): Promise<AssetStatus<OcrAssetId>> {
    // The host cancels the shared queue before deleting, but a native run can still take the
    // high-tier bound to settle. Retrying or dropping the port here would disconnect every
    // other caller from a host that is still alive and still deleting.
    const value = await this.request(
      { type: 'ocr-delete', tier },
      { timeoutMs: OCR_DELETE_TIMEOUT_MS, retry: false, recover: false, keepPort: true },
    );
    if (!isOcrAssetStatus(value)) throw hostError('The OCR host returned an invalid status.');
    return value;
  }

  onOcrStatus(listener: (status: AssetStatus<OcrAssetId>) => void): () => void {
    this.ocrStatusListeners.add(listener);
    return () => this.ocrStatusListeners.delete(listener);
  }

  /** Cancel by model ID so a new service worker can stop an older worker's attachment. */
  async cancelModel(modelId: ModelId): Promise<void> {
    const port = await this.connect();
    port.postMessage({ type: 'model-cancel', requestId: createRequestId(), modelId });
    readRuntimeLastError();
  }

  async reloadModelFolder(): Promise<SharedFolderStatus> {
    await this.ensureSource();
    const value = await this.request({ type: 'folder-reload' }, { timeoutMs: 180_000 });
    if (!isSharedFolderStatus(value)) {
      throw hostError('The engine host returned an invalid folder status.');
    }
    return value;
  }

  async deleteOpfsCopy(modelId: ModelId): Promise<SharedFolderStatus> {
    await this.ensureSource();
    const value = await this.request(
      { type: 'folder-delete-opfs', modelId },
      { timeoutMs: 30_000 },
    );
    if (!isSharedFolderStatus(value)) {
      throw hostError('The engine host returned an invalid folder status.');
    }
    return value;
  }

  async adoptModelFolder(): Promise<SharedFolderStatus> {
    await this.ensureSource();
    const value = await this.request(
      { type: 'folder-adopt' },
      { timeoutMs: FOLDER_TRANSFER_TIMEOUT_MS },
    );
    if (!isSharedFolderStatus(value)) {
      throw hostError('The engine host returned an invalid folder status.');
    }
    return value;
  }

  async moveModelFolderToBrowser(): Promise<ModelFolderToBrowserResult> {
    await this.ensureSource();
    const value = await this.request(
      { type: 'folder-to-browser' },
      { timeoutMs: FOLDER_TRANSFER_TIMEOUT_MS },
    );
    if (!isModelFolderToBrowserResult(value)) {
      throw hostError('The engine host returned an invalid folder result.');
    }
    return value;
  }

  async clearCache(): Promise<void> {
    await this.request({ type: 'cache-clear' }, { timeoutMs: 15_000 });
  }

  async setTier(tier: TierPreference): Promise<void> {
    await this.ensureSource();
    await this.request({ type: 'tier-set', tier }, { timeoutMs: 30_000 });
  }

  async setSource(settings: Settings): Promise<void> {
    const port = await this.connect();
    await this.pushSource(port, settings);
  }

  /**
   * Chrome's offscreen document cannot read chrome.storage. Push the current source
   * before any status, warm, or translate so local-server actually takes effect.
   */
  private async ensureSource(): Promise<void> {
    const settings = await loadSettings().catch(() => null);
    if (!settings) return;
    await this.setSource(settings);
  }

  /**
   * Apply a settings change to a host that is already open. Deferred so a save
   * triggered by `model-persist` cannot wait on the same port inbox that is
   * still processing that event.
   */
  syncStoredSettings(settings: Settings): void {
    setTimeout(() => {
      const port = this.port;
      if (!port) return;
      void this.pushLive(port, settings).catch(() => undefined);
    }, 0);
  }

  /** Host load transitions, so the service worker can broadcast them to every surface. */
  onModelStatus(listener: (status: ModelStatus) => void): () => void {
    this.modelStatusListeners.add(listener);
    return () => this.modelStatusListeners.delete(listener);
  }

  /**
   * Close a leftover offscreen document from a previous build, then push the stored
   * engineSource. An upgraded profile can keep an old host that does not understand
   * source-set, so `engine:status` would stay in-browser.
   */
  async bootSource(): Promise<void> {
    this.dropPort();
    try {
      await this.controller.close();
    } catch {
      // No document yet.
    }
    const settings = await loadSettings().catch(() => null);
    if (!settings) return;
    await this.setSource(settings);
  }

  async benchmark(): Promise<number | null> {
    const value: unknown = await this.request(
      { type: 'benchmark' },
      { timeoutMs: 60_000, retry: false },
    );
    if (value === null) return null;
    if (!isMilliseconds(value)) throw hostError('The engine host returned an invalid benchmark.');
    return value.milliseconds;
  }

  async downloadModel(
    modelId: ModelId,
    options: {
      signal: AbortSignal;
      onProgress?: (status: ModelStatus) => void;
      attachOnly?: boolean;
    },
  ): Promise<ModelStatus> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= DOWNLOAD_ATTACH_ATTEMPTS; attempt += 1) {
      const requestId = createRequestId();
      if (options.onProgress) this.progress.set(requestId, options.onProgress);

      const cancel = (): void => {
        this.sendRaw({ type: 'model-cancel', requestId });
      };
      options.signal.addEventListener('abort', cancel, { once: true });

      try {
        const port = await raceWithAbort(this.connect(), options.signal);
        if (options.signal.aborted) throw abortError();
        const value = await this.roundTrip(
          port,
          {
            type: 'model-download',
            requestId,
            modelId,
            ...(options.attachOnly ? { attachOnly: true } : {}),
          },
          0,
          options.signal,
        );
        if (!isModelStatus(value)) throw hostError('The engine host returned an invalid status.');
        return value;
      } catch (error) {
        if (options.signal.aborted || isAbortError(error)) throw abortError();
        lastError = error;

        if (!isHostGone(error) || attempt === DOWNLOAD_ATTACH_ATTEMPTS) {
          throw error instanceof EngineError
            ? error
            : hostError('The model download failed.', error);
        }

        // The download keeps running in the offscreen document; reconnect and attach again.
        this.dropPort();
        await raceWithAbort(
          new Promise((resolve) => setTimeout(resolve, DOWNLOAD_ATTACH_DELAY_MS)),
          options.signal,
        );
      } finally {
        options.signal.removeEventListener('abort', cancel);
        this.progress.delete(requestId);
      }
    }

    throw lastError instanceof EngineError
      ? lastError
      : hostError('The model download failed.', lastError);
  }

  async downloadOcr(
    tier: OcrAssetId,
    options: { signal: AbortSignal; onProgress?: (status: AssetStatus<OcrAssetId>) => void },
  ): Promise<AssetStatus<OcrAssetId>> {
    const requestId = createRequestId();
    if (options.onProgress) this.ocrProgress.set(requestId, options.onProgress);
    const cancel = (): void => this.sendRaw({ type: 'ocr-cancel', requestId });
    options.signal.addEventListener('abort', cancel, { once: true });
    try {
      await raceWithAbort(this.ensureSource(), options.signal);
      const port = await raceWithAbort(this.connect(), options.signal);
      if (options.signal.aborted) throw abortError();
      const value = await this.roundTrip(
        port,
        { type: 'ocr-download', requestId, tier } satisfies OcrDownloadRequest,
        0,
        options.signal,
      );
      if (!isOcrAssetStatus(value)) throw hostError('The OCR host returned an invalid status.');
      return value;
    } catch (error) {
      if (options.signal.aborted || isAbortError(error)) throw abortError();
      throw error instanceof EngineError ? error : hostError('The OCR download failed.', error);
    } finally {
      options.signal.removeEventListener('abort', cancel);
      this.ocrProgress.delete(requestId);
    }
  }

  async recognizeOcr(
    tier: OcrTier,
    image: OcrRecognizeRequest['image'],
    signal: AbortSignal,
    inpaint?: InpaintModelId,
    detectOnly = false,
    erase?: OcrRecognizeRequest['erase'],
  ): Promise<OcrResult> {
    const requestId = createRequestId();
    const cancel = (): void => this.sendRaw({ type: 'ocr-cancel', requestId });
    // Count from the start, including the source push: a status poll that races a slow
    // connect must not drop the port underneath a recognition that is about to run.
    this.activeRecognitions += 1;
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await this.ensureSource();
      const port = await this.connect();
      if (signal.aborted) throw abortError();
      const value = await this.roundTrip(
        port,
        {
          type: 'ocr-recognize',
          requestId,
          tier,
          image,
          ...(inpaint ? { inpaint } : {}),
          ...(detectOnly ? { detectOnly: true } : {}),
          ...(erase ? { erase } : {}),
        } satisfies OcrRecognizeRequest,
        ocrRecognitionTimeoutMs(tier, inpaint),
      );
      if (!isOcrResult(value)) throw hostError('The OCR host returned an invalid result.');
      return value;
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw abortError();
      throw error instanceof EngineError ? error : hostError('OCR recognition failed.', error);
    } finally {
      this.activeRecognitions -= 1;
      signal.removeEventListener('abort', cancel);
    }
  }

  async *translate(
    segments: readonly TranslateSegment[],
    options: TranslateOptions,
  ): AsyncGenerator<TranslationChunk> {
    const requestId = createRequestId();
    const stream = new ChunkStream<TranslationChunk>();
    this.streams.set(requestId, stream);

    let cancelled = false;
    const cancel = (): void => {
      cancelled = true;
      this.sendRaw({ type: 'cancel', requestId });
      stream.end();
    };
    options.signal.addEventListener('abort', cancel, { once: true });

    try {
      const port = await this.connect();
      if (cancelled || options.signal.aborted) return;
      await this.ensureSource();
      if (cancelled || options.signal.aborted) return;

      port.postMessage({
        type: 'translate',
        requestId,
        segments: segments.map((segment) => ({ ...segment })),
        options: serializeTranslateOptions(options),
      } satisfies TranslateRequest);
      readRuntimeLastError();

      for await (const chunk of stream) yield chunk;
    } catch (error) {
      if (cancelled || options.signal.aborted) return;
      throw error instanceof EngineError ? error : hostError('The translation host failed.', error);
    } finally {
      options.signal.removeEventListener('abort', cancel);
      this.streams.delete(requestId);
      this.sendRaw({ type: 'cancel', requestId });
    }
  }

  private async request<T>(message: RequestWithoutId, options: RequestOptions = {}): Promise<T> {
    const attempts = options.retry === false ? 1 : 2;
    let lastError: unknown;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const requestId = createRequestId();

      try {
        const port = await this.connect();
        return (await this.roundTrip(
          port,
          { ...message, requestId } as EngineHostRequest,
          options.timeoutMs ?? 10_000,
        )) as T;
      } catch (error) {
        lastError = error;
        if (!isHostGone(error)) throw error;

        // A timeout while OCR is running means the WASM main thread has not yielded yet,
        // not that the host died. Dropping the port or recreating the document here would
        // abort the page in flight, so keep the live connection and surface the timeout.
        if (this.activeRecognitions > 0 && isHostTimeout(error)) throw error;

        if (!options.keepPort) this.dropPort();
        if (attempt + 1 >= attempts) throw error;
        if (options.recover !== false) await this.controller.recreate();
      }
    }

    throw lastError instanceof Error ? lastError : hostError('The translation host failed.');
  }

  private connect(): Promise<Browser.runtime.Port> {
    if (this.port) return Promise.resolve(this.port);

    this.connecting ??= (async () => {
      await this.controller.ensure();
      const port = this.openPort();
      this.port = port;
      try {
        await this.pushStoredSource(port);
        return port;
      } catch (error) {
        // A settings/model push can time out while OCR owns the host thread. Keep the
        // live port: reconnecting here would close the document running the page.
        if (this.activeRecognitions > 0 && isHostTimeout(error)) return port;
        this.dropPort();
        if (!isHostGone(error)) throw error;
        await this.controller.recreate();
        const retry = this.openPort();
        this.port = retry;
        await this.pushStoredSource(retry);
        return retry;
      }
    })().finally(() => {
      this.connecting = null;
    });

    return this.connecting;
  }

  private openPort(): Browser.runtime.Port {
    let port: Browser.runtime.Port;
    try {
      port = browser.runtime.connect({ name: ENGINE_HOST_PORT });
    } catch (error) {
      throw hostError('The translation host could not be opened.', error);
    }
    port.onMessage.addListener((message: unknown) => {
      this.inbox = this.inbox.then(() => this.handleMessage(message)).catch(() => undefined);
    });
    bindPortDisconnectCleanup(port, () => {
      if (this.port === port) this.handleDisconnect();
    });
    return port;
  }

  /**
   * Chrome's offscreen document cannot read chrome.storage. Push the source, the
   * idle/prewarm snapshot, and the saved model before any other host message.
   * Runtime settings go out before the model so the first service open sees them.
   */
  private async pushStoredSource(port: Browser.runtime.Port): Promise<void> {
    const settings = await loadSettings().catch(() => null);
    if (!settings) return;
    await this.pushSource(port, settings);
    await this.pushRuntime(port, settings);
    await this.pushModel(port, settings);
  }

  private async pushLive(port: Browser.runtime.Port, settings: Settings): Promise<void> {
    if (this.port !== port) return;
    await this.pushSource(port, settings);
    await this.pushRuntime(port, settings);
  }

  private async pushSource(port: Browser.runtime.Port, settings: Settings): Promise<void> {
    const payload = sourceSetPayload(settings);
    const key = sourceKeyOf(payload);
    if (key === this.sourceKey && this.port === port) return;
    await this.roundTrip(port, { ...payload, requestId: createRequestId() }, 2_000);
    this.sourceKey = key;
  }

  private async pushRuntime(port: Browser.runtime.Port, settings: Settings): Promise<void> {
    const payload = runtimeSetPayload(settings);
    const key = runtimeKeyOf(settings);
    if (key === this.runtimeKey && this.port === port) return;
    await this.roundTrip(port, { ...payload, requestId: createRequestId() }, 2_000);
    this.runtimeKey = key;
  }

  private async pushModel(port: Browser.runtime.Port, settings: Settings): Promise<void> {
    if (settings.selectedModelId === this.pushedModelId && this.port === port) return;
    // Re-applying on a document that is already open reads both model files.
    await this.roundTrip(
      port,
      { type: 'model-set', requestId: createRequestId(), modelId: settings.selectedModelId },
      15_000,
    );
    this.pushedModelId = settings.selectedModelId;
  }

  private roundTrip(
    port: Browser.runtime.Port,
    message: EngineHostRequest,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }

      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        this.pending.delete(message.requestId);
        cleanup();
        reject(abortError());
      };
      const settle = (callback: () => void): void => {
        cleanup();
        callback();
      };

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(message.requestId);
          settle(() => reject(hostTimeoutError()));
        }, timeoutMs);
      }

      this.pending.set(message.requestId, {
        resolve: (value) => settle(() => resolve(value)),
        reject: (error) => settle(() => reject(error)),
        timer,
      });
      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        port.postMessage(message);
        readRuntimeLastError();
      } catch (error) {
        this.pending.delete(message.requestId);
        settle(() => reject(hostError('The translation host is not reachable.', error)));
      }
    });
  }

  private async handleMessage(message: unknown): Promise<void> {
    if (!isEngineHostMessage(message)) return;

    if (message.type === 'model-persist') {
      await saveSettings({ selectedModelId: message.modelId }).catch(() => undefined);
      return;
    }

    switch (message.type) {
      case 'chunk': {
        this.streams.get(message.requestId)?.push(message.chunk);
        return;
      }
      case 'done': {
        const stream = this.streams.get(message.requestId);
        if (stream) {
          this.streams.delete(message.requestId);
          stream.end();
        }
        return;
      }
      case 'error': {
        const stream = this.streams.get(message.requestId);
        if (stream) {
          this.streams.delete(message.requestId);
          stream.fail(errorFromPayload(message.error));
        }
        return;
      }
      case 'model-progress': {
        const next = advanceModelStatus(
          this.modelMarks.get(message.status.id) ?? null,
          message.status,
        );
        this.modelMarks.set(next.id, next);
        this.progress.get(message.requestId)?.(next);
        if (message.requestId === MODEL_STATUS_PROGRESS_ID) {
          for (const listener of this.modelStatusListeners) {
            try {
              listener(next);
            } catch {
              // A status subscriber must not break the host inbox.
            }
          }
        }
        return;
      }
      case 'ocr-progress': {
        this.ocrProgress.get(message.requestId)?.(message.status);
        if (message.requestId === `ocr:${message.status.id}`) {
          for (const listener of this.ocrStatusListeners) {
            try {
              listener(message.status);
            } catch {
              // A status subscriber must not break the host inbox.
            }
          }
        }
        return;
      }
      case 'response': {
        const pending = this.pending.get(message.requestId);
        if (!pending) return;
        this.pending.delete(message.requestId);
        if (pending.timer) clearTimeout(pending.timer);
        if (message.ok) pending.resolve(message.value);
        else pending.reject(errorFromPayload(message.error));
        return;
      }
    }
  }

  private handleDisconnect(): void {
    this.port = null;
    this.clearPushedSettings();
    this.failAll(hostError('The translation host was closed.'));
  }

  private dropPort(): void {
    const port = this.port;
    this.port = null;
    this.clearPushedSettings();
    // The disconnect handler ignores a port that is no longer current, so settle every
    // pending request here. Otherwise an unresponsive host can wedge a download forever.
    this.failAll(hostError('The translation host was closed.'));
    try {
      port?.disconnect();
    } catch {
      // Already disconnected.
    }
  }

  private clearPushedSettings(): void {
    this.sourceKey = '';
    this.runtimeKey = '';
    this.pushedModelId = null;
  }

  private failAll(error: EngineError): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();

    for (const stream of this.streams.values()) stream.fail(error);
    this.streams.clear();
    this.progress.clear();
    this.ocrProgress.clear();
  }

  private sendRaw(message: EngineHostRequest): void {
    try {
      this.port?.postMessage(message);
    } catch {
      // The port is gone; the disconnect handler settles the streams.
    }
    readRuntimeLastError();
  }
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortError();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function isHostGone(error: unknown): boolean {
  return error instanceof EngineError && error.code === 'offscreen-unavailable';
}

function runtimeSetPayload(settings: Settings): Omit<RuntimeSetRequest, 'requestId'> {
  return {
    type: 'runtime-set',
    idleMinutes: settings.idleMinutes,
    tier: settings.tier,
    targetLanguage: settings.targetLanguage,
    form: settings.form,
    glossary: settings.glossary.map((entry) => ({ source: entry.source, target: entry.target })),
    consented: hasLicenseConsent(settings),
  };
}

function runtimeKeyOf(settings: Settings): string {
  return [
    String(settings.idleMinutes),
    settings.tier,
    settings.targetLanguage,
    settings.form,
    hasLicenseConsent(settings) ? '1' : '0',
    settings.glossary.map((entry) => `${entry.source}\u0000${entry.target}`).join('\u0001'),
  ].join('\u0002');
}

function sourceSetPayload(settings: Settings): Omit<SourceSetRequest, 'requestId'> {
  return {
    type: 'source-set',
    engineSource: settings.engineSource,
    localServer: {
      url: settings.localServerUrl,
      model: settings.localServerModel,
      apiKey: settings.localServerApiKey,
      timeoutMs: settings.localServerTimeoutMs,
      allowRemote: settings.localServerAllowRemote,
      parallel: settings.localServerParallel,
      protocol: settings.localServerProtocol,
    },
  };
}

function sourceKeyOf(payload: Omit<SourceSetRequest, 'requestId'>): string {
  const local = payload.localServer;
  return [
    payload.engineSource,
    local.url,
    local.model,
    local.apiKey,
    String(local.timeoutMs),
    local.allowRemote ? '1' : '0',
    String(local.parallel),
  ].join('\0');
}
