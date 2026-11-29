import type { OcrAssetId } from '@/engine/ocr/catalog';

interface OcrRecognition {
  tier: OcrAssetId;
  controller: AbortController;
}

/** Recognition ownership is per caller request, never global to a model tier. */
export class OcrRecognitionRequests {
  private readonly requests = new Map<string, OcrRecognition>();

  start(requestId: string, tier: OcrAssetId): AbortController | null {
    if (this.requests.has(requestId)) return null;
    const controller = new AbortController();
    this.requests.set(requestId, { tier, controller });
    return controller;
  }

  cancel(tier: OcrAssetId, requestId: string): void {
    const request = this.requests.get(requestId);
    if (!request || request.tier !== tier) return;
    request.controller.abort();
    this.requests.delete(requestId);
  }

  cancelTier(tier: OcrAssetId): void {
    for (const [requestId, request] of this.requests) {
      if (request.tier !== tier) continue;
      request.controller.abort();
      this.requests.delete(requestId);
    }
  }

  /** A tier deletion frees the shared host queue, so callers on every tier must settle. */
  cancelAll(): void {
    for (const [requestId, request] of this.requests) {
      request.controller.abort();
      this.requests.delete(requestId);
    }
  }

  finish(requestId: string, controller: AbortController): void {
    if (this.requests.get(requestId)?.controller === controller) {
      this.requests.delete(requestId);
    }
  }
}
