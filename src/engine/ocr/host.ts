import { abortError, isAbortError } from '@/engine/errors';
import { ocrRecognitionTimeoutMs } from '@/engine/offscreen/protocol';
import { AssetManager } from '@/engine/model/asset-manager';
import type { AssetStatus } from '@/engine/model/asset';
import { OpfsModelFileStore, type ModelFileStore } from '@/engine/model/file-store';
import {
  DEFAULT_OCR_TIER,
  OCR_ASSET_BUNDLES,
  OCR_TIER_CATALOG,
  SELECTABLE_OCR_TIERS,
  isOcrTier,
  type OcrAssetId,
  type OcrTier,
} from './catalog';
import {
  INPAINT_CATALOG,
  INPAINT_EXTRA_TIMEOUT_MS,
  INPAINT_MODEL_IDS,
  type InpaintModelId,
} from '../inpaint/catalog';
import type { InpaintRuntimeLike } from '../inpaint/runtime';
import type { OcrQuad, OcrResult } from './types';
import type { DecodedOcrImage } from './codec';

export interface OcrRuntimeLike {
  recognize(
    image: DecodedOcrImage,
    signal: AbortSignal,
    options?: { detectOnly?: boolean },
  ): Promise<unknown>;
  release(): void | Promise<void>;
}

export interface OcrHostOptions {
  hasConsent?: () => boolean;
  onStatus?: (status: AssetStatus<OcrAssetId>) => void;
  createAssetManager?: () => Promise<AssetManager<OcrAssetId>>;
  /** Resolves the current shared folder or browser storage when the host is first used. */
  createAssetStore?: () => Promise<ModelFileStore>;
  createRuntime?: (
    assets: AssetManager<OcrAssetId>,
    tier: OcrTier,
    signal: AbortSignal,
  ) => Promise<OcrRuntimeLike>;
  createInpaintRuntime?: (
    assets: AssetManager<OcrAssetId>,
    model: InpaintModelId,
    signal: AbortSignal,
  ) => Promise<InpaintRuntimeLike>;
  /** Host-side bound for one recognition, including a stalled runtime load. */
  timeoutMs?: number | ((tier: OcrTier) => number);
}

interface OcrRequest {
  tier: OcrAssetId;
  kind: 'recognize' | 'download';
  controller: AbortController;
}

/**
 * Lets a cancelled or timed-out caller settle without waiting on a task that may never finish.
 * The task is still observed, so a late rejection cannot become an unhandled error.
 */
function withinSignal<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    void task.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Lazy OCR owner. Constructing it does not initialize translation or ONNX Runtime. */
export class OcrHost {
  private readonly options: OcrHostOptions;
  private assetsTask: Promise<AssetManager<OcrAssetId>> | null = null;
  /** Text-removal session; loaded on the first request that asks for it. */
  private inpaintRuntime: InpaintRuntimeLike | null = null;
  private runtimeTask: Promise<OcrRuntimeLike> | null = null;
  private runtimeTier: OcrTier | null = null;
  private runtime: OcrRuntimeLike | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly requests = new Map<string, OcrRequest>();
  /** Native runs that may still outlive a cancelled caller; their session is released late. */
  private readonly pendingRecognitions = new Set<Promise<unknown>>();
  /** Loads whose session must be released by a handler when they eventually settle. */
  private readonly discardedLoads = new WeakSet<Promise<OcrRuntimeLike>>();
  /** A folder change arrived while requests were still bound to the previous store. */
  private pendingRefresh = false;
  /** Folder adoption moves verified browser bundles; switching back only copies them. */
  private pendingRemoveSource = false;
  private refreshing = false;
  private readonly refreshWaiters: Array<() => void> = [];

  constructor(options: OcrHostOptions = {}) {
    this.options = options;
  }

  async status(tier: OcrAssetId = DEFAULT_OCR_TIER): Promise<AssetStatus<OcrAssetId>> {
    if ((this.runtime || this.runtimeTask) && isOcrTier(tier) && this.runtimeTier === tier) {
      const entry = OCR_TIER_CATALOG[tier];
      return {
        id: tier,
        state: this.runtime ? 'loaded' : 'loading',
        received: entry.size,
        total: entry.size,
        progress: 1,
      };
    }
    return (await this.assets()).status(tier);
  }

  recognize(
    requestId: string,
    tier: OcrTier,
    image: DecodedOcrImage,
    signal?: AbortSignal,
    inpaint?: InpaintModelId,
    detectOnly = false,
    erase?: readonly OcrQuad[],
  ): Promise<unknown> {
    const controller = this.track(requestId, 'recognize', tier, signal);
    const timeoutMs = this.options.timeoutMs;
    const boundMs =
      (typeof timeoutMs === 'function'
        ? timeoutMs(tier)
        : (timeoutMs ?? ocrRecognitionTimeoutMs(tier))) + (inpaint ? INPAINT_EXTRA_TIMEOUT_MS : 0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const operation = this.queue.then(async () => {
      if (controller.signal.aborted) throw abortError();
      timer = setTimeout(() => {
        if (this.requests.get(requestId)?.controller === controller) this.cancel(requestId);
        else controller.abort();
      }, boundMs);
      try {
        if (erase && inpaint) {
          // Text removal alone: the page already knows where the text is.
          return await this.withInpaint(
            { text: '', lines: [], regions: [] } satisfies OcrResult,
            image,
            inpaint,
            controller.signal,
            erase,
          );
        }
        const runtime = await this.loadRuntime(tier, controller.signal);
        if (controller.signal.aborted) throw abortError();
        const recognition = (async () => {
          const result = detectOnly
            ? await runtime.recognize(image, controller.signal, { detectOnly: true })
            : await runtime.recognize(image, controller.signal);
          return inpaint ? this.withInpaint(result, image, inpaint, controller.signal) : result;
        })();
        const forget = (): void => {
          this.pendingRecognitions.delete(recognition);
        };
        this.pendingRecognitions.add(recognition);
        void recognition.then(forget, forget);
        // A native run that ignores abort must not wedge the queue or a later delete().
        return await withinSignal(recognition, controller.signal);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    });
    this.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation
      .catch((error: unknown) => {
        if (isAbortError(error) || controller.signal.aborted) throw abortError();
        throw error;
      })
      .finally(() => {
        this.untrack(requestId, controller);
        this.settleRefresh();
      });
  }

  async download(requestId: string, tier: OcrAssetId): Promise<AssetStatus<OcrAssetId>> {
    const controller = this.track(requestId, 'download', tier);
    try {
      const assets = await this.assets();
      await assets.download(tier, { signal: controller.signal });
      return this.status(tier);
    } finally {
      this.untrack(requestId, controller);
      this.settleRefresh();
    }
  }

  async delete(tier: OcrAssetId): Promise<AssetStatus<OcrAssetId>> {
    // The inference queue is shared by all tiers. Abort every pending request, not just this
    // tier's: a slow high-tier recognition queued ahead of the delete would otherwise hold the
    // queue (and its ORT session) until its own timeout.
    for (const [id, request] of this.requests) {
      request.controller.abort();
      this.requests.delete(id);
    }
    // The serialized queue always settles, including cancelled inference. Do not release an
    // ORT session while its native run is still using the session handle.
    await this.queue;
    if (this.runtimeTier === tier) await this.releaseRuntime();
    if (this.inpaintRuntime?.model === tier) await this.releaseInpaint();
    const assets = await this.assets();
    await assets.delete(tier);
    return assets.status(tier);
  }

  cancel(requestId: string): void {
    const request = this.requests.get(requestId);
    if (!request) return;
    request.controller.abort();
    this.requests.delete(requestId);
    // Aborting a recognition must only abort the load that request started: its controller is
    // already passed to the runtime (and therefore to asset reads). Calling AssetManager.cancel
    // here would kill a user-initiated tier download that merely shares the same tier.
    if (request.kind === 'download') {
      void this.assetsTask?.then((assets) => assets.cancel(request.tier));
    }
  }

  /**
   * Re-resolve storage after the shared folder changed. An active download/recognition is
   * left on its original store: swapping files underneath an ORT session or a ranged
   * transfer would be worse than letting it finish. The refresh is deferred until the last
   * request settles, and callers wait for it so no stale manager survives the folder switch.
   *
   * Verified bundles follow the folder: adopting it moves the browser copies into it, while
   * switching back copies the folder files into OPFS and leaves the shared files in place
   * (see PRIVACY.md and docs/design/shared-model-folder.md).
   */
  async refreshStore(options: { removeSource?: boolean } = {}): Promise<void> {
    this.pendingRemoveSource ||= options.removeSource === true;
    if (this.requests.size === 0 && !this.refreshing) {
      await this.applyRefresh();
      return;
    }
    this.pendingRefresh = true;
    await new Promise<void>((resolve) => {
      this.refreshWaiters.push(resolve);
    });
  }

  /** Applies a refresh queued while requests were still using the previous store. */
  private settleRefresh(): void {
    if (!this.pendingRefresh || this.refreshing || this.requests.size > 0) return;
    void this.applyRefresh();
  }

  private async applyRefresh(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    this.pendingRefresh = false;
    const stale = this.assetsTask;
    const removeSource = this.pendingRemoveSource;
    this.pendingRemoveSource = false;
    try {
      // Wait for queued inference first: releasing an ORT session while its native run is
      // still using the handle is worse than finishing the run on the old store.
      await this.queue;
      await this.releaseRuntime();
      await this.releaseInpaint();
      // A newer request may have re-created the manager while the runtime was releasing.
      // Only touch the manager that predates this refresh.
      if (this.assetsTask === stale) {
        if (stale) {
          try {
            const previous = await stale;
            const current = await this.createAssets();
            for (const tier of [...SELECTABLE_OCR_TIERS, ...INPAINT_MODEL_IDS]) {
              try {
                await previous.copyToStore(tier, current.fileStore, { removeSource });
              } catch {
                // Keep a tier in its old store when its copy cannot be verified. It can be
                // downloaded again; deleting it here could lose the only working bundle.
              }
            }
          } catch {
            // The new store may be blocked (a linked folder without a grant). The old files
            // stay put, and status() surfaces the storage error on the next request.
          }
        }
        this.assetsTask = null;
      }
    } finally {
      this.refreshing = false;
      this.pendingRefresh = false;
      const waiters = this.refreshWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }

  private track(
    requestId: string,
    kind: OcrRequest['kind'],
    tier: OcrAssetId,
    signal?: AbortSignal,
  ): AbortController {
    this.cancel(requestId);
    const controller = new AbortController();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', () => controller.abort(), { once: true });
    this.requests.set(requestId, { tier, kind, controller });
    return controller;
  }

  private untrack(requestId: string, controller: AbortController): void {
    if (this.requests.get(requestId)?.controller === controller) this.requests.delete(requestId);
  }

  private assets(): Promise<AssetManager<OcrAssetId>> {
    if (!this.assetsTask) this.assetsTask = this.createAssets();
    return this.assetsTask;
  }

  /** Resolves the current store without caching, so a refresh can migrate into it. */
  private createAssets(): Promise<AssetManager<OcrAssetId>> {
    return this.options.createAssetManager
      ? this.options.createAssetManager()
      : (this.options.createAssetStore?.() ?? OpfsModelFileStore.open()).then(
          (store) =>
            new AssetManager<OcrAssetId>({
              store,
              bundles: OCR_ASSET_BUNDLES,
              ...(this.options.hasConsent ? { hasConsent: this.options.hasConsent } : {}),
              ...(this.options.onStatus ? { onStatus: this.options.onStatus } : {}),
            }),
        );
  }

  private async loadRuntime(tier: OcrTier, signal: AbortSignal): Promise<OcrRuntimeLike> {
    if (this.runtime && this.runtimeTier === tier) return this.runtime;
    if (this.runtimeTask && this.runtimeTier === tier)
      return this.awaitRuntime(this.runtimeTask, signal);
    await this.releaseRuntime();
    this.runtimeTier = tier;
    const task = (async () => {
      const assets = await this.assets();
      if (!this.options.createRuntime) {
        const { OcrRuntime } = await import('./runtime');
        return OcrRuntime.create(assets, tier, signal);
      }
      return this.options.createRuntime(assets, tier, signal);
    })();
    this.runtimeTask = task;
    return this.awaitRuntime(task, signal);
  }

  private async awaitRuntime(
    task: Promise<OcrRuntimeLike>,
    signal: AbortSignal,
  ): Promise<OcrRuntimeLike> {
    try {
      const runtime = await withinSignal(task, signal);
      if (this.runtimeTask !== task) {
        // A refresh, delete or tier change discarded this load while it was still running.
        throw abortError('The OCR runtime changed while loading.');
      }
      this.runtime = runtime;
      this.runtimeTask = null;
      return runtime;
    } catch (error) {
      // A stalled load must not wedge the queue or make delete() wait forever.
      this.discardRuntimeTask(task);
      throw error;
    }
  }

  /** Drops ownership of a load and releases a session it may still create later. */
  private discardRuntimeTask(task: Promise<OcrRuntimeLike>): void {
    if (this.runtimeTask !== task) return;
    this.runtimeTask = null;
    this.runtimeTier = null;
    if (this.discardedLoads.has(task)) return;
    this.discardedLoads.add(task);
    void task.then(
      (runtime) => void Promise.resolve(runtime.release()).catch(() => undefined),
      () => undefined,
    );
  }

  /**
   * Text removal never fails the recognition: OCR text is still useful in the panel, and the
   * page falls back to a flat-color cover. The reason travels with the result instead.
   */
  private async withInpaint(
    result: unknown,
    image: DecodedOcrImage,
    model: InpaintModelId,
    signal: AbortSignal,
    erase?: readonly OcrQuad[],
  ): Promise<unknown> {
    const recognized = result as OcrResult;
    if (!recognized || !Array.isArray(recognized.regions)) return result;
    const quads = erase ?? recognized.regions.map((region) => region.quad);
    if (quads.length === 0) return result;
    try {
      const assets = await this.assets();
      const status = await assets.status(model);
      if (status.state !== 'ready' && status.state !== 'loaded') {
        return { ...recognized, inpaintError: 'model-missing' } satisfies OcrResult;
      }
      const runtime = await this.loadInpaint(assets, model, signal);
      const cleaned = await runtime.inpaint(image, quads, signal);
      if (!cleaned) return { ...recognized, inpaintError: 'too-many-lines' } satisfies OcrResult;
      const { encodeOcrImage } = await import('./codec');
      return { ...recognized, cleaned: encodeOcrImage(cleaned) } satisfies OcrResult;
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw abortError();
      (globalThis as { console: Console }).console.warn('Text removal failed:', error);
      return { ...recognized, inpaintError: 'failed' } satisfies OcrResult;
    }
  }

  private async loadInpaint(
    assets: AssetManager<OcrAssetId>,
    model: InpaintModelId,
    signal: AbortSignal,
  ): Promise<InpaintRuntimeLike> {
    if (this.inpaintRuntime?.model === model) return this.inpaintRuntime;
    await this.releaseInpaint();
    let runtime: InpaintRuntimeLike;
    if (this.options.createInpaintRuntime) {
      runtime = await this.options.createInpaintRuntime(assets, model, signal);
    } else {
      const spec = INPAINT_CATALOG[model].spec;
      const blob = await assets.readFile(model, spec.file.path, signal);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const { InpaintRuntime } = await import('../inpaint/runtime');
      runtime = await InpaintRuntime.create(model, bytes, signal);
    }
    this.inpaintRuntime = runtime;
    return runtime;
  }

  private async releaseInpaint(): Promise<void> {
    const runtime = this.inpaintRuntime;
    this.inpaintRuntime = null;
    if (runtime) await Promise.resolve(runtime.release()).catch(() => undefined);
  }

  private async releaseRuntime(): Promise<void> {
    const runtime = this.runtime;
    if (this.runtimeTask) this.discardRuntimeTask(this.runtimeTask);
    this.runtime = null;
    if (!runtime) return;
    if (this.pendingRecognitions.size > 0) {
      // Releasing an ORT session under a live native run is worse than a late release. Queue
      // callers and delete() do not wait on a run that may never settle.
      void Promise.allSettled([...this.pendingRecognitions]).then(() =>
        Promise.resolve(runtime.release()).catch(() => undefined),
      );
      return;
    }
    await runtime.release();
  }
}
