import { browser } from 'wxt/browser';
import type { AssetStatus } from '@/engine/model/asset';
import { isOcrTier, type OcrAssetId, type OcrTier } from '@/engine/ocr/catalog';
import { isInpaintModelId, type InpaintModelId } from '@/engine/inpaint/catalog';
import { dilatedTextBox } from '@/engine/inpaint/plan';
import { copyTextToClipboard } from '@/shared/clipboard-copy';
import { decodeOcrImage, encodeOcrImage } from '@/engine/ocr/codec';
import type { OcrQuad, OcrResult, ImageDataLike } from '@/engine/ocr/types';
import { abortError, isAbortError } from '@/engine/errors';
import type { TranslationChunk, TranslateOptions, TranslateSegment } from '@/engine/types';
import {
  MAX_OCR_PIXELS,
  ocrRecognitionTimeoutMs,
  type OcrImagePayload,
} from '@/engine/offscreen/protocol';
import { requestOcrDownload, requestOcrRecognizeDetailed } from '@/shared/messages';
import { loadSettings, saveSettings } from '@/shared/storage';
import {
  normalizeTranslationPopupWidth,
  TRANSLATION_POPUP_WIDTH_AUTO,
  TRANSLATION_POPUP_WIDTH_MIN_EM,
  type Settings,
} from '@/shared/settings';
import { translateViaBackground } from '@/shared/translation-client';
import {
  isImageInpaintResponse,
  isImageVlmResponse,
  type ImageCaptureRect,
  type ImageInpaintRequest,
  type ImageCaptureRequest,
  type ImageVlmBlock,
  type ImageVlmRequest,
} from '@/shared/image';
import { ocrDownloadLabel, ocrDownloadProgressLabel, ocrTierOf } from '@/ui/ocr-download';
import { BUBBLE_STYLE, appendCopyIcons, attachUiShadow, uiShadow } from './overlay';
import {
  groupBlocks,
  layoutOverlay,
  paintOverlay,
  type OverlayBlock,
  type OverlayLayout,
  type OverlayOffset,
  type Rect,
} from './image-overlay';
import { snapVlmBlocks } from './vlm-snap';

const MAX_IMAGE_SIDE = 2048;
const POPUP_MARGIN_PX = 8;
const POPUP_GAP_PX = 8;
const FALLBACK_CARD_WIDTH_PX = 280;
const FALLBACK_CARD_HEIGHT_PX = 120;

class ImageCapturePermissionError extends Error {}
class OcrModelMissingError extends Error {}

interface ImageCaptureGeometry {
  rect: ImageCaptureRect | null;
  viewportWidth: number;
  viewportHeight: number;
}

export interface ImageTranslationLabels {
  heading: string;
  pending: string;
  failed: string;
  empty: string;
  close: string;
  original: string;
  permission: string;
  /** Copy control label, shared with the selection popup's wording. */
  copy: string;
  copied: string;
  copyFailed: string;
  resize: string;
  /** Optional actionable message when OCR models have not been downloaded. */
  ocrMissing?: string;
  ocrDownloadFailed?: string;
  /** In-place translation: toggle between the translated and the original image. */
  showOriginal?: string;
  showTranslation?: string;
  /** In-place translation fell back to a flat cover because the eraser model is missing. */
  inpaintMissing?: string;
  inpaintFailed?: string;
  /** The local text-removal server is not running, not granted, or failed. */
  inpaintServerFailed?: string;
  /** Tooltip on a drawn translation: drag to move, double-click to put back. */
  moveTranslation?: string;
  /** Tooltip on the panel heading: drag to move the panel. */
  movePanel?: string;
}

/** Where the OCR pixels sit inside the image element, as fractions of its box. */
interface PixelPlacement {
  element: HTMLImageElement;
  left: number;
  top: number;
  width: number;
  height: number;
}

const OVERLAY_FONT_FAMILY =
  '"Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", "Noto Sans CJK KR", ' +
  '"Hiragino Sans", "Yu Gothic", "Noto Sans CJK JP", system-ui, sans-serif';

interface ImageTranslationOptions {
  labels: ImageTranslationLabels;
  loadSettings?: () => Promise<Settings>;
  recognize?: (
    payload: OcrImagePayload,
    inpaint?: InpaintModelId,
    detectOnly?: boolean,
    erase?: OcrQuad[],
  ) => Promise<OcrResult | null>;
  /** Text removal on the reader's local server; resolves to the cleaned pixels. */
  inpaintOnServer?: (
    pixels: ImageDataLike,
    boxes: Array<[number, number, number, number]>,
  ) => Promise<ImageDataLike | 'permission' | 'failed'>;
  /**
   * Reads and translates the whole image with the local server's vision model. Returns null
   * when it is unavailable, so the OCR + translation path runs instead.
   */
  vlmTranslate?: (
    imageDataUrl: string,
    tgt: string,
    signal: AbortSignal,
  ) => Promise<ImageVlmBlock[] | null>;
  translate?: (
    segments: readonly TranslateSegment[],
    options: TranslateOptions,
  ) => AsyncIterable<TranslationChunk>;
  /** Persists a drag/keyboard width change; defaults to Settings storage. */
  onWidthChange?: (widthEm: number) => void;
  /** Starts the inline download on click; defaults to the background request. */
  requestOcrDownload?: (tier: OcrTier) => Promise<boolean> | boolean;
  /** Copy for the inline prompt, built from the same tier the request will use. */
  ocrDownloadLabel?: (tier: OcrTier) => string;
  ocrDownloadProgress?: (status: AssetStatus<OcrTier>) => string;
}

type Box = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

export function imageTranslationSegments(result: OcrResult): TranslateSegment[] {
  const segments =
    result.lines.length > 0
      ? result.lines.map((line, index) => ({
          id: 'line-' + String(index),
          text: line.items
            .map((region) => region.text)
            .filter((text) => text.length > 0)
            .join(line.orientation === 'vertical' ? '' : ' '),
        }))
      : result.text.split('\n').map((text, index) => ({ id: 'line-' + String(index), text }));
  return segments.filter((segment) => segment.text.trim().length > 0);
}

export function visibleImageRect(
  rect: Pick<ImageCaptureRect, 'x' | 'y' | 'width' | 'height'>,
  viewportWidth: number,
  viewportHeight: number,
): ImageCaptureRect | null {
  const left = Math.max(0, Math.min(viewportWidth, rect.x));
  const top = Math.max(0, Math.min(viewportHeight, rect.y));
  const right = Math.max(0, Math.min(viewportWidth, rect.x + rect.width));
  const bottom = Math.max(0, Math.min(viewportHeight, rect.y + rect.height));
  return right - left >= 2 && bottom - top >= 2
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : null;
}

/** Convert frame-local crop coordinates to the top-level visible-tab screenshot. */
export function topLevelImageCaptureGeometry(
  rect: ImageCaptureRect,
  sourceWindow: Window = window,
): ImageCaptureGeometry | null {
  let x = rect.x;
  let y = rect.y;
  let current = sourceWindow;
  const seen = new Set<Window>();

  while (current !== current.top) {
    if (seen.has(current)) return null;
    seen.add(current);
    const frame = current.frameElement;
    // Cross-origin frames cannot expose frameElement. Failing the fallback is safer than
    // cropping an unrelated part of the top-level tab with frame-local coordinates.
    if (!frame) return null;
    const bounds = frame.getBoundingClientRect();
    x += bounds.x;
    y += bounds.y;
    current = current.parent;
  }

  const viewportWidth = current.innerWidth;
  const viewportHeight = current.innerHeight;
  return {
    rect: visibleImageRect({ ...rect, x, y }, viewportWidth, viewportHeight),
    viewportWidth,
    viewportHeight,
  };
}

function normalizedUrl(value: string): string {
  try {
    return new URL(value, document.baseURI).href;
  } catch {
    return value;
  }
}

/** Locate the right-clicked image so the popup can sit directly under it. */
export function findTargetImage(sourceUrl: string): HTMLImageElement | null {
  const wanted = normalizedUrl(sourceUrl);
  let first: HTMLImageElement | null = null;
  for (const image of document.querySelectorAll('img')) {
    const matches = [image.currentSrc, image.src].some(
      (candidate) =>
        candidate.length > 0 && (candidate === sourceUrl || normalizedUrl(candidate) === wanted),
    );
    if (!matches) continue;
    first ??= image;
    const rect = image.getBoundingClientRect();
    const view = image.ownerDocument.defaultView;
    if (
      rect.width >= 2 &&
      rect.height >= 2 &&
      rect.bottom > 0 &&
      rect.top < (view?.innerHeight ?? 600) &&
      rect.right > 0 &&
      rect.left < (view?.innerWidth ?? 800)
    ) {
      return image;
    }
  }
  return first;
}

/** The anchor we can actually see; an image scrolled fully out of view is not a target. */
export function imageAnchorRect(image: HTMLImageElement | null): DOMRect | null {
  if (!image) return null;
  const rect = image.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return null;
  const view = image.ownerDocument.defaultView;
  if (rect.bottom <= 0 || rect.top >= (view?.innerHeight ?? 600)) return null;
  return rect;
}

/**
 * Position the popup just below its anchor, flipping above only when the lower edge
 * would leave the viewport. Both axes are clamped to the margin; a card taller than the
 * viewport stays at the top margin and scrolls inside its capped text area.
 */
export function anchoredPopupBox(
  anchor: Pick<Box, 'left' | 'top' | 'right' | 'bottom'>,
  card: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = POPUP_MARGIN_PX,
  gap = POPUP_GAP_PX,
): { left: number; top: number } {
  const width = Math.max(1, Math.min(card.width, viewport.width - margin * 2));
  const height = Math.max(1, Math.min(card.height, viewport.height - margin * 2));
  const maxLeft = Math.max(margin, viewport.width - width - margin);
  const left = Math.max(margin, Math.min(maxLeft, anchor.left));
  const below = anchor.bottom + gap;
  let top = below;
  if (top + height > viewport.height - margin) {
    const above = anchor.top - height - gap;
    top = above >= margin ? above : Math.max(margin, viewport.height - height - margin);
  }
  return { left, top };
}

async function waitForImage(image: HTMLImageElement): Promise<void> {
  if (image.complete && image.naturalWidth > 0) return;
  await image.decode();
}

function canvasPixels(
  source: CanvasImageSource,
  width: number,
  height: number,
  sourceRect?: ImageCaptureRect,
): ImageDataLike {
  const scale = Math.min(
    1,
    MAX_IMAGE_SIDE / Math.max(width, height, 1),
    Math.sqrt(MAX_OCR_PIXELS / Math.max(1, width * height)),
  );
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(width * scale));
  canvas.height = Math.max(1, Math.floor(height * scale));
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Canvas is unavailable');
  if (sourceRect) {
    context.drawImage(
      source,
      sourceRect.x,
      sourceRect.y,
      sourceRect.width,
      sourceRect.height,
      0,
      0,
      canvas.width,
      canvas.height,
    );
  } else {
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
  }
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

async function corsPixels(sourceUrl: string): Promise<ImageDataLike> {
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.src = sourceUrl;
  await waitForImage(image);
  return canvasPixels(image, image.naturalWidth, image.naturalHeight);
}

export async function capturedPixels(
  dataUrl: string,
  geometry: ImageCaptureGeometry,
): Promise<ImageDataLike> {
  const screenshot = new Image();
  screenshot.src = dataUrl;
  await waitForImage(screenshot);
  const { rect } = geometry;
  if (!rect)
    throw new ImageCapturePermissionError('Selected image has no visible capture rectangle');
  const scaleX = screenshot.naturalWidth / Math.max(1, geometry.viewportWidth);
  const scaleY = screenshot.naturalHeight / Math.max(1, geometry.viewportHeight);
  const width = Math.max(1, Math.round(rect.width * scaleX));
  const height = Math.max(1, Math.round(rect.height * scaleY));
  return canvasPixels(screenshot, width, height, {
    x: Math.round(rect.x * scaleX),
    y: Math.round(rect.y * scaleY),
    width,
    height,
  });
}

const IMAGE_BUBBLE_STYLE =
  BUBBLE_STYLE +
  [
    '.card.image { overscroll-behavior: contain; }',
    '.card.image .body.error { color: #a12828; }',
    '.card.image details { margin-top: 0.5em; color: #5b6675; }',
    '.card.image summary { cursor: pointer; }',
    '.card.image .source { margin-top: 0.4em; white-space: pre-wrap; overflow-wrap: anywhere; }',
    '.card.image .copy-note[hidden], .card.image .in-place-note[hidden], .card.image .toggle-original[hidden] { display: none; }',
    '.card.image .toggle-original { white-space: nowrap; }',
    '.card.image .body[hidden], .card.image .ocr-prompt[hidden], .card.image .ocr-progress[hidden] { display: none; }',
    '.card.image .ocr-message { margin: 0; }',
    '.card.image .ocr-download { white-space: nowrap; }',
    '.card.image .ocr-progress { display: block; margin-top: 0.333em; color: #5b6675; font-variant-numeric: tabular-nums; }',
    '@media (prefers-color-scheme: dark) {',
    '  .card.image details { color: #b7c2cf; }',
    '  .card.image .body.error { color: #fca5a5; }',
    '}',
  ].join('\n');

interface PanelParts {
  host: HTMLElement;
  card: HTMLElement;
  body: HTMLElement;
  ocrPrompt: HTMLElement;
  ocrMessage: HTMLElement;
  ocrDownload: HTMLButtonElement;
  ocrProgress: HTMLElement;
  details: HTMLDetailsElement;
  source: HTMLElement;
  copy: HTMLButtonElement;
  copyNote: HTMLElement;
  resizeLeft: HTMLButtonElement;
  resizeRight: HTMLButtonElement;
  /** In-place mode: shows the original image under the drawn translation. */
  toggle: HTMLButtonElement;
  inPlaceNote: HTMLElement;
}

interface ResizeState {
  edge: 'left' | 'right';
  pointerId: number;
  startX: number;
  startWidthEm: number;
  fontSize: number;
  changed: boolean;
}

/** One image at a time: direct/CORS pixels, activeTab capture fallback, OCR, then translation. */
export class ImageTranslationController {
  private host: HTMLElement | null = null;
  private parts: PanelParts | null = null;
  private controller: AbortController | null = null;
  private generation = 0;
  private anchorElement: HTMLImageElement | null = null;
  private anchorRect: Pick<Box, 'left' | 'top' | 'right' | 'bottom'> | null = null;
  private width = TRANSLATION_POPUP_WIDTH_AUTO;
  private copyText = '';
  private copyTimer: ReturnType<typeof setTimeout> | null = null;
  private resize: ResizeState | null = null;
  private ocrTier: OcrTier | null = null;
  private ocrDownloadBusy = false;
  /** The last image is kept so a completed download can retry that exact translation. */
  private lastSourceUrl: string | null = null;
  private lastAnchor: Pick<Box, 'left' | 'top' | 'right' | 'bottom'> | null = null;
  /** In-place translation layer drawn over the image itself. */
  private overlayHost: HTMLElement | null = null;
  /** Where the reader dragged the panel, relative to where it would sit by the image. */
  private panelOffset = { dx: 0, dy: 0 };
  /** What the overlay canvas shows, to redraw it over the text-removed image. */
  private overlayDrawing: {
    context: CanvasRenderingContext2D;
    pixels: ImageDataLike;
    layouts: OverlayLayout[];
    base: ImageData;
    cleaned: boolean;
    /** Where the reader dragged translations, in image pixels. */
    offsets: Map<string, OverlayOffset>;
    hits: Map<string, HTMLElement>;
    frame: number | null;
  } | null = null;
  private placement: PixelPlacement | null = null;
  private overlayShown = true;

  constructor(private readonly options: ImageTranslationOptions) {}

  close(): void {
    this.generation += 1;
    this.controller?.abort();
    this.controller = null;
    this.stopViewportListening();
    this.endResize();
    if (this.copyTimer !== null) clearTimeout(this.copyTimer);
    this.copyTimer = null;
    this.host?.remove();
    this.host = null;
    this.parts = null;
    this.overlayHost?.remove();
    this.overlayHost = null;
    if (this.overlayDrawing?.frame != null) {
      document.defaultView?.cancelAnimationFrame?.(this.overlayDrawing.frame);
    }
    this.overlayDrawing = null;
    this.panelOffset = { dx: 0, dy: 0 };
    this.placement = null;
    this.overlayShown = true;
    this.anchorElement = null;
    this.anchorRect = null;
    this.copyText = '';
  }

  async start(
    sourceUrl: string,
    anchor?: Pick<Box, 'left' | 'top' | 'right' | 'bottom'> | null,
  ): Promise<void> {
    this.close();
    this.lastSourceUrl = sourceUrl;
    this.lastAnchor = anchor ?? null;
    this.ocrDownloadBusy = false;
    const generation = this.generation;
    const controller = new AbortController();
    this.controller = controller;
    this.anchorElement = anchor ? null : findTargetImage(sourceUrl);
    this.anchorRect = anchor ?? imageAnchorRect(this.anchorElement) ?? this.fallbackAnchor();
    const { host, parts } = this.buildPanel();
    this.host = host;
    this.parts = parts;
    document.documentElement.append(host);
    this.paintPending();
    this.startViewportListening();
    this.reposition();

    try {
      const settings = await (this.options.loadSettings ?? loadSettings)();
      if (generation !== this.generation) return;
      this.ocrTier = ocrTierOf(settings.selectedOcrTier);
      this.applyWidth(settings.imagePopupWidth);
      const { pixels, placement } = await this.readPixels(sourceUrl);
      this.throwIfStale(generation, controller.signal);
      const inPlace = settings.imageInPlace === true;
      // Text removal runs after the translation is drawn, on the areas actually translated.
      const eraser = inPlace ? settings.imageInpaint : 'off';
      const recognize =
        this.options.recognize ??
        (async (
          payload: OcrImagePayload,
          model?: InpaintModelId,
          detectOnly?: boolean,
          erase?: OcrQuad[],
        ) => {
          const outcome = await requestOcrRecognizeDetailed(
            settings.selectedOcrTier,
            payload,
            controller.signal,
            model,
            detectOnly === true,
            erase,
          );
          if (outcome.error === 'model-missing') throw new OcrModelMissingError();
          return outcome.result;
        });
      const payload = encodeOcrImage(pixels);
      // A silent recognizer must never leave the panel at "translating" forever.
      const recognizeTimed = async (detectOnly: boolean): Promise<OcrResult | null> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => {
              controller.abort();
              reject(new Error('OCR timed out'));
            },
            ocrRecognitionTimeoutMs(settings.selectedOcrTier) + 2_000,
          );
        });
        try {
          return await Promise.race([recognize(payload, undefined, detectOnly), timeout]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };

      const erase = async (blocks: readonly OverlayBlock[]): Promise<void> => {
        if (eraser === 'off') return;
        const quads = blocks.flatMap((block) => block.lineBoxes.map(rectQuad));
        if (quads.length === 0) return;
        let cleaned: ImageDataLike | null = null;
        let failure: OcrResult['inpaintError'] | 'server' | undefined;
        if (eraser === 'server') {
          const boxes = quads
            .map((quad) => dilatedTextBox(quad, pixels.width, pixels.height))
            .filter((box) => box !== null)
            .map((box): [number, number, number, number] => [box.x, box.y, box.width, box.height]);
          const reply = await (this.options.inpaintOnServer ?? requestServerInpaint)(pixels, boxes);
          if (typeof reply === 'string') failure = 'server';
          else cleaned = reply;
        } else if (isInpaintModelId(eraser)) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<null>((resolve) => {
            timer = setTimeout(
              () => resolve(null),
              ocrRecognitionTimeoutMs(settings.selectedOcrTier, eraser) + 2_000,
            );
          });
          try {
            const result = await Promise.race([recognize(payload, eraser, false, quads), timeout]);
            if (result?.cleaned) cleaned = decodeOcrImage(result.cleaned);
            else failure = result?.inpaintError ?? 'failed';
          } catch {
            failure = 'failed';
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        }
        this.throwIfStale(generation, controller.signal);
        if (cleaned) this.redrawOverlay(cleaned);
        else this.paintInPlaceNote(failure);
      };

      if (settings.imageVlm === true) {
        const painted = await this.translateWithVlm({
          pixels,
          placement,
          inPlace,
          target: settings.targetLanguage,
          // Placing by source text needs the lines read, not only found.
          detect: () => recognizeTimed(settings.imageVlmMatchSource !== true),
          generation,
          signal: controller.signal,
          erase,
        });
        if (painted) return;
        // The vision model is off, unreachable or answered nothing usable: read with OCR.
      }

      const result = await recognizeTimed(false);
      this.throwIfStale(generation, controller.signal);
      if (!result) throw new Error('OCR failed');
      const blocks = inPlace ? groupBlocks(result) : null;
      const segments = blocks
        ? blocks
            .filter((block) => block.text.trim().length > 0)
            .map((block) => ({ id: block.id, text: block.text }))
        : imageTranslationSegments(result);
      if (segments.length === 0) {
        this.paintText(this.options.labels.empty, false, result.text);
        return;
      }

      const translations = new Map<string, string>();
      const translate = this.options.translate ?? translateViaBackground;
      for await (const chunk of translate(segments, {
        tgt: settings.targetLanguage,
        form: settings.form,
        glossary: settings.glossary,
        priority: 0,
        signal: controller.signal,
      })) {
        this.throwIfStale(generation, controller.signal);
        if (chunk.error === true) {
          // An error final carries the source bytes so the caller can leave a block in
          // place. It is not a translation: fail the popup instead of painting the
          // recognized source as if OCR and translation had both succeeded.
          throw new Error('Translation failed');
        }
        const previous = translations.get(chunk.id) ?? '';
        if (chunk.textDelta !== undefined) {
          translations.set(
            chunk.id,
            chunk.restart === true ? chunk.textDelta : previous + chunk.textDelta,
          );
        }
        if (chunk.final !== undefined) translations.set(chunk.id, chunk.final);
      }
      const text = segments
        .map((segment) => translations.get(segment.id) ?? '')
        .join('\n')
        .trim();
      if (!text) throw new Error('Translation failed');
      this.paintText(text, false, result.text);
      if (blocks && placement) {
        try {
          this.showOverlay(pixels, blocks, translations, placement);
        } catch (error) {
          // The popup already holds the translation; a drawing failure must not hide it.
          (globalThis as { console: Console }).console.warn('In-place drawing failed:', error);
        }
        if (this.overlayDrawing) {
          await erase(blocks.filter((block) => translations.get(block.id)?.trim()));
        }
      }
    } catch (error) {
      if (generation !== this.generation) return;
      if (controller.signal.aborted) {
        this.paintText(this.options.labels.failed, true);
        return;
      }
      const ocrMissing = error instanceof OcrModelMissingError && this.options.labels.ocrMissing;
      if (ocrMissing) {
        this.paintOcrMissing(ocrMissing);
        return;
      }
      this.paintText(
        error instanceof ImageCapturePermissionError
          ? this.options.labels.permission
          : this.options.labels.failed,
        true,
      );
    } finally {
      if (this.controller === controller) this.controller = null;
    }
  }

  /** Mirrors an `ocr:progress` message on the popup and retries this image when it is ready. */
  updateOcrDownload(assetStatus: AssetStatus<OcrAssetId> | null): void {
    const parts = this.parts;
    // Text-removal model progress shares this channel; only OCR tiers drive the prompt.
    if (!assetStatus || !isOcrTier(assetStatus.id) || !parts || parts.ocrPrompt.hidden) return;
    const status = assetStatus as AssetStatus<OcrTier>;
    if (status.id !== (this.ocrTier ?? ocrTierOf(undefined))) return;
    const busy = status.state === 'downloading' || status.state === 'verifying';
    const finished = status.state === 'ready' || status.state === 'loaded';
    this.ocrDownloadBusy = busy;
    parts.ocrDownload.disabled = busy || finished;
    if (status.state === 'error' && this.options.labels.ocrDownloadFailed) {
      parts.ocrMessage.textContent = this.options.labels.ocrDownloadFailed;
    }
    const progress = this.options.ocrDownloadProgress ?? ocrDownloadProgressLabel;
    parts.ocrProgress.hidden = !busy;
    if (!parts.ocrProgress.hidden) parts.ocrProgress.textContent = progress(status);
    this.reposition();
    if (finished) this.retryImage();
  }

  private retryImage(): void {
    const url = this.lastSourceUrl;
    if (url !== null) void this.start(url, this.lastAnchor ?? null);
  }

  private async startOcrDownload(): Promise<void> {
    const parts = this.parts;
    if (!parts || this.ocrDownloadBusy || this.ocrTier === null) return;
    const generation = this.generation;
    const tier = this.ocrTier;
    this.ocrDownloadBusy = true;
    parts.ocrDownload.disabled = true;
    parts.ocrProgress.hidden = true;
    let started: boolean;
    try {
      const request = this.options.requestOcrDownload ?? requestOcrDownload;
      started = (await request(tier)) !== false;
    } catch {
      started = false;
    }
    if (generation !== this.generation || this.parts !== parts) return;
    if (started) return;
    this.ocrDownloadBusy = false;
    parts.ocrDownload.disabled = false;
    const failed = this.options.labels.ocrDownloadFailed;
    if (failed) parts.ocrMessage.textContent = failed;
  }

  private paintOcrMissing(message: string): void {
    const parts = this.parts;
    if (!parts) return;
    this.copyText = '';
    parts.card.setAttribute('aria-busy', 'false');
    parts.body.hidden = true;
    parts.body.textContent = '';
    parts.details.hidden = true;
    parts.copy.disabled = true;
    parts.ocrPrompt.hidden = false;
    parts.ocrMessage.textContent = message;
    const label = this.options.ocrDownloadLabel ?? ocrDownloadLabel;
    parts.ocrDownload.textContent = label(this.ocrTier ?? ocrTierOf(undefined));
    parts.ocrDownload.disabled = false;
    parts.ocrProgress.hidden = true;
    parts.ocrProgress.textContent = '';
    this.resetCopyFeedback();
    this.reposition();
  }

  private throwIfStale(generation: number, signal: AbortSignal): void {
    if (generation !== this.generation || signal.aborted) throw abortError();
  }

  private fallbackAnchor(): Pick<Box, 'left' | 'top' | 'right' | 'bottom'> {
    const view = document.defaultView;
    const width = Math.min(320, Math.max(64, (view?.innerWidth ?? 800) / 3));
    const left = Math.max(POPUP_MARGIN_PX, ((view?.innerWidth ?? 800) - width) / 2);
    return { left, right: left + width, top: 16, bottom: 16 };
  }

  private currentAnchor(): Pick<Box, 'left' | 'top' | 'right' | 'bottom'> | null {
    if (!this.anchorElement) return this.anchorRect;
    const rect = imageAnchorRect(this.anchorElement);
    // A scrolled-away or resized image is no longer a target. Keeping the last rect would
    // pin the popup to a spot the reader cannot see.
    if (!rect) return null;
    this.anchorRect = rect;
    return rect;
  }

  private readonly onViewportChange = (): void => this.reposition();

  private startViewportListening(): void {
    window.addEventListener('scroll', this.onViewportChange, { passive: true, capture: true });
    window.addEventListener('resize', this.onViewportChange, { passive: true });
  }

  private stopViewportListening(): void {
    window.removeEventListener('scroll', this.onViewportChange, true);
    window.removeEventListener('resize', this.onViewportChange);
  }

  private reposition(): void {
    this.positionOverlay();
    if (!this.host || !this.parts) return;
    const anchor = this.currentAnchor();
    const view = this.host.ownerDocument.defaultView;
    const viewport = { width: view?.innerWidth ?? 800, height: view?.innerHeight ?? 600 };
    const offscreen =
      !anchor ||
      anchor.bottom <= 0 ||
      anchor.top >= viewport.height ||
      anchor.right <= 0 ||
      anchor.left >= viewport.width;
    if (offscreen) {
      // Match PageOverlay: hidden alone can still leave a fixed element painting in some
      // hosts. Take it out of layout until the image scrolls back into view.
      this.host.hidden = true;
      this.host.style.display = 'none';
      return;
    }
    this.host.hidden = false;
    this.host.style.display = 'block';
    const box = anchoredPopupBox(
      anchor,
      {
        width: this.parts.card.offsetWidth || FALLBACK_CARD_WIDTH_PX,
        height: this.parts.card.offsetHeight || FALLBACK_CARD_HEIGHT_PX,
      },
      viewport,
    );
    // The reader may have dragged the panel off the image; keep it on screen.
    const cardWidth = this.parts.card.offsetWidth || FALLBACK_CARD_WIDTH_PX;
    const cardHeight = this.parts.card.offsetHeight || FALLBACK_CARD_HEIGHT_PX;
    const left = Math.min(
      Math.max(0, box.left + this.panelOffset.dx),
      Math.max(0, viewport.width - Math.min(cardWidth, viewport.width)),
    );
    const top = Math.min(
      Math.max(0, box.top + this.panelOffset.dy),
      Math.max(0, viewport.height - Math.min(cardHeight, viewport.height)),
    );
    this.host.style.left = String(Math.round(left)) + 'px';
    this.host.style.top = String(Math.round(top)) + 'px';
    if (this.width > 0) {
      const rightAnchored = anchor.right > viewport.width * 0.5 || box.left < anchor.left;
      this.parts.resizeLeft.hidden = !rightAnchored;
      this.parts.resizeLeft.tabIndex = rightAnchored ? 0 : -1;
    }
  }

  /**
   * The heading moves the panel, for when it hides the image. The offset is kept relative
   * to the image, so the panel still follows it on scroll. Double-click puts it back.
   */
  private bindPanelDrag(handle: HTMLElement): void {
    handle.style.cursor = 'move';
    handle.style.userSelect = 'none';
    handle.style.touchAction = 'none';
    if (this.options.labels.movePanel) handle.title = this.options.labels.movePanel;
    let start: { x: number; y: number; dx: number; dy: number; pointer: number } | null = null;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      start = { x: event.clientX, y: event.clientY, ...this.panelOffset, pointer: event.pointerId };
      handle.setPointerCapture?.(event.pointerId);
    });
    handle.addEventListener('pointermove', (event) => {
      if (!start || event.pointerId !== start.pointer) return;
      event.preventDefault();
      this.panelOffset = {
        dx: start.dx + event.clientX - start.x,
        dy: start.dy + event.clientY - start.y,
      };
      this.reposition();
    });
    const end = (event: PointerEvent): void => {
      if (!start || event.pointerId !== start.pointer) return;
      start = null;
      handle.releasePointerCapture?.(event.pointerId);
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
    handle.addEventListener('dblclick', (event) => {
      event.preventDefault();
      this.panelOffset = { dx: 0, dy: 0 };
      this.reposition();
    });
  }

  private applyWidth(widthEm: number): void {
    const next = normalizeTranslationPopupWidth(widthEm);
    this.width = next;
    if (!this.parts) return;
    if (next === TRANSLATION_POPUP_WIDTH_AUTO) {
      this.parts.card.style.removeProperty('width');
      this.parts.card.style.removeProperty('max-width');
      delete this.parts.card.dataset.resized;
      this.parts.resizeLeft.hidden = true;
    } else {
      this.parts.card.style.width = String(next) + 'em';
      this.parts.card.style.maxWidth = 'calc(100vw - 16px)';
      this.parts.card.dataset.resized = '1';
    }
    this.parts.resizeRight.hidden = false;
    this.reposition();
  }

  private commitWidth(): void {
    (this.options.onWidthChange ?? ((width) => void saveSettings({ imagePopupWidth: width })))(
      this.width,
    );
  }

  private readonly onResizeMove = (event: PointerEvent): void => {
    const state = this.resize;
    if (!state) return;
    event.preventDefault();
    event.stopPropagation();
    const view = this.host?.ownerDocument.defaultView;
    const maximum = Math.max(
      TRANSLATION_POPUP_WIDTH_MIN_EM,
      ((view?.innerWidth ?? 800) - 16) / state.fontSize,
    );
    const deltaEm = (event.clientX - state.startX) / state.fontSize;
    const raw = state.startWidthEm + (state.edge === 'right' ? deltaEm : -deltaEm);
    this.applyWidth(Math.min(maximum, Math.max(TRANSLATION_POPUP_WIDTH_MIN_EM, raw)));
    state.changed = true;
  };

  private readonly onResizeEnd = (event: PointerEvent): void => {
    const state = this.resize;
    if (!state) return;
    event.preventDefault();
    event.stopPropagation();
    this.endResize();
    if (state.changed) this.commitWidth();
  };

  private endResize(): void {
    const doc = this.host?.ownerDocument;
    this.resize = null;
    if (!doc) return;
    doc.removeEventListener('pointermove', this.onResizeMove, true);
    doc.removeEventListener('pointerup', this.onResizeEnd, true);
    doc.removeEventListener('pointercancel', this.onResizeEnd, true);
  }

  private startResize(event: PointerEvent, edge: 'left' | 'right'): void {
    if (event.button !== 0 || !this.parts || !this.host) return;
    event.preventDefault();
    event.stopPropagation();
    const view = this.host.ownerDocument.defaultView;
    const fontSize =
      Number.parseFloat(view?.getComputedStyle(this.parts.card).fontSize ?? '') ||
      Number.parseFloat(this.parts.card.style.fontSize) ||
      12;
    this.resize = {
      edge,
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidthEm:
        this.width > 0
          ? this.width
          : Math.max(
              TRANSLATION_POPUP_WIDTH_MIN_EM,
              (this.parts.card.offsetWidth || FALLBACK_CARD_WIDTH_PX) / fontSize,
            ),
      fontSize,
      changed: false,
    };
    const capture = event.currentTarget;
    try {
      (capture as Element | null)?.setPointerCapture?.(event.pointerId);
    } catch {
      // happy-dom and some hosts have no capture; document listeners still resize.
    }
    const doc = this.host.ownerDocument;
    doc.addEventListener('pointermove', this.onResizeMove, true);
    doc.addEventListener('pointerup', this.onResizeEnd, true);
    doc.addEventListener('pointercancel', this.onResizeEnd, true);
  }

  private resizeWithKey(event: KeyboardEvent, edge: 'left' | 'right'): void {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    const view = this.host?.ownerDocument.defaultView;
    const card = this.parts?.card;
    const fontSize = (card && Number.parseFloat(view?.getComputedStyle(card).fontSize ?? '')) || 12;
    const step = event.shiftKey ? 2 : 1;
    const direction = event.key === 'ArrowRight' ? 1 : -1;
    const current =
      this.width > 0
        ? this.width
        : Math.max(
            TRANSLATION_POPUP_WIDTH_MIN_EM,
            (this.parts?.card.offsetWidth ?? FALLBACK_CARD_WIDTH_PX) / fontSize,
          );
    const maximum = Math.max(
      TRANSLATION_POPUP_WIDTH_MIN_EM,
      ((view?.innerWidth ?? 800) - 16) / fontSize,
    );
    const next = Math.min(
      maximum,
      Math.max(
        TRANSLATION_POPUP_WIDTH_MIN_EM,
        current + direction * (edge === 'right' ? step : -step),
      ),
    );
    if (Math.abs(next - current) < 0.01) return;
    this.applyWidth(next);
    this.commitWidth();
  }

  private buildPanel(): { host: HTMLElement; parts: PanelParts } {
    const doc = document;
    const host = doc.createElement('div');
    host.dataset.sakuttoImageTranslation = '';
    host.setAttribute('translate', 'no');
    host.style.position = 'fixed';
    host.style.zIndex = '2147483646';
    // Match the selection bubble and status bar: a closed root keeps the page from reading
    // or rewriting the popup. The content script retains it through uiShadow().
    attachUiShadow(host);
    const shadow = uiShadow(host);
    if (!shadow) throw new Error('image translation shadow root is unavailable');
    const style = doc.createElement('style');
    style.textContent = IMAGE_BUBBLE_STYLE;

    const card = doc.createElement('div');
    card.className = 'card selection image';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', this.options.labels.heading);
    card.setAttribute('aria-live', 'polite');
    const kicker = doc.createElement('p');
    kicker.className = 'kicker';
    kicker.textContent = this.options.labels.heading;
    this.bindPanelDrag(kicker);
    const body = doc.createElement('p');
    body.className = 'body translation';
    body.setAttribute('aria-live', 'polite');
    const ocrPrompt = doc.createElement('div');
    ocrPrompt.className = 'ocr-prompt';
    ocrPrompt.hidden = true;
    const ocrMessage = doc.createElement('p');
    ocrMessage.className = 'ocr-message';
    ocrMessage.setAttribute('role', 'status');
    const ocrDownload = doc.createElement('button');
    ocrDownload.type = 'button';
    ocrDownload.className = 'ocr-download';
    ocrDownload.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.startOcrDownload();
    });
    const ocrProgress = doc.createElement('span');
    ocrProgress.className = 'ocr-progress';
    ocrProgress.hidden = true;
    ocrProgress.setAttribute('role', 'status');
    ocrPrompt.append(ocrMessage, ocrDownload, ocrProgress);
    const details = doc.createElement('details');
    details.hidden = true;
    const summary = doc.createElement('summary');
    summary.textContent = this.options.labels.original;
    const source = doc.createElement('div');
    source.className = 'source';
    details.append(summary, source);
    const copyNote = doc.createElement('p');
    copyNote.className = 'note copy-note';
    copyNote.setAttribute('role', 'status');
    copyNote.setAttribute('aria-live', 'polite');
    copyNote.hidden = true;

    const copy = doc.createElement('button');
    copy.type = 'button';
    copy.className = 'copy';
    copy.disabled = true;
    copy.title = this.options.labels.copy;
    copy.setAttribute('aria-label', this.options.labels.copy);
    appendCopyIcons(doc, copy);
    copy.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.copyTranslatedText();
    });
    const close = doc.createElement('button');
    close.type = 'button';
    close.textContent = this.options.labels.close;
    close.setAttribute('aria-label', this.options.labels.close);
    close.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.close();
    });
    const toggle = doc.createElement('button');
    toggle.type = 'button';
    toggle.className = 'toggle-original';
    toggle.hidden = true;
    toggle.setAttribute('aria-pressed', 'false');
    toggle.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.toggleOverlay();
    });
    const inPlaceNote = doc.createElement('p');
    inPlaceNote.className = 'note in-place-note';
    inPlaceNote.setAttribute('role', 'status');
    inPlaceNote.hidden = true;
    const controls = doc.createElement('div');
    controls.className = 'controls';
    controls.append(toggle, copy, close);

    const makeHandle = (edge: 'left' | 'right'): HTMLButtonElement => {
      const handle = doc.createElement('button');
      handle.type = 'button';
      handle.className = 'resize-handle ' + edge;
      handle.hidden = edge === 'left';
      handle.tabIndex = edge === 'left' ? -1 : 0;
      handle.title = this.options.labels.resize;
      handle.setAttribute('aria-label', this.options.labels.resize);
      handle.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight');
      handle.addEventListener('pointerdown', (event) => this.startResize(event, edge));
      handle.addEventListener('keydown', (event) => this.resizeWithKey(event, edge));
      handle.addEventListener('dblclick', (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.applyWidth(TRANSLATION_POPUP_WIDTH_AUTO);
        this.commitWidth();
      });
      return handle;
    };
    const resizeLeft = makeHandle('left');
    const resizeRight = makeHandle('right');
    card.append(
      kicker,
      body,
      ocrPrompt,
      inPlaceNote,
      details,
      copyNote,
      controls,
      resizeLeft,
      resizeRight,
    );
    shadow.append(style, card);
    return {
      host,
      parts: {
        host,
        card,
        body,
        ocrPrompt,
        ocrMessage,
        ocrDownload,
        ocrProgress,
        details,
        source,
        copy,
        copyNote,
        resizeLeft,
        resizeRight,
        toggle,
        inPlaceNote,
      },
    };
  }

  private resetCopyFeedback(): void {
    if (this.copyTimer !== null) clearTimeout(this.copyTimer);
    this.copyTimer = null;
    const parts = this.parts;
    if (!parts) return;
    parts.copyNote.hidden = true;
    parts.copyNote.textContent = '';
    delete parts.copy.dataset.state;
    parts.copy.setAttribute('aria-label', this.options.labels.copy);
    parts.copy.title = this.options.labels.copy;
  }

  private async copyTranslatedText(): Promise<void> {
    const parts = this.parts;
    const text = this.copyText;
    if (!text || !parts) return;
    const view = this.host?.ownerDocument.defaultView;
    const ok = await copyTextToClipboard(text, view?.navigator.clipboard ?? null, document);
    // The panel can be closed (or replaced by a newer image) while the clipboard promise is
    // pending. Do not paint feedback into detached controls or start a new timer for them.
    if (this.parts !== parts) return;
    const message = ok ? this.options.labels.copied : this.options.labels.copyFailed;
    parts.copyNote.textContent = message;
    parts.copyNote.hidden = false;
    if (ok) parts.copy.dataset.state = 'copied';
    else delete parts.copy.dataset.state;
    parts.copy.setAttribute('aria-label', message);
    parts.copy.title = message;
    if (this.copyTimer !== null) clearTimeout(this.copyTimer);
    this.copyTimer = setTimeout(() => this.resetCopyFeedback(), 2600);
  }

  private paintPending(): void {
    const parts = this.parts;
    if (!parts) return;
    this.copyText = '';
    parts.card.setAttribute('aria-busy', 'true');
    parts.body.hidden = false;
    parts.body.className = 'body translation';
    parts.body.textContent = this.options.labels.pending;
    parts.ocrPrompt.hidden = true;
    parts.details.hidden = true;
    parts.copy.disabled = true;
    this.resetCopyFeedback();
  }

  private paintText(text: string, error: boolean, source?: string): void {
    const parts = this.parts;
    if (!parts) return;
    this.copyText = error ? '' : text;
    parts.card.setAttribute('aria-busy', 'false');
    parts.body.hidden = false;
    parts.body.className = error ? 'body translation error' : 'body translation';
    parts.body.textContent = text;
    parts.ocrPrompt.hidden = true;
    parts.copy.disabled = error || text.trim().length === 0;
    parts.details.hidden = !source;
    if (source) parts.source.textContent = source;
    this.resetCopyFeedback();
    this.reposition();
  }

  /**
   * Vision-model path: OCR finds where text is (detection only, no recognizer runs) while the
   * local server's vision model reads and translates the image; both run at once. Returns
   * false when the model gave nothing usable, so the caller falls back to OCR + translation.
   */
  private async translateWithVlm(job: {
    pixels: ImageDataLike;
    placement: PixelPlacement | null;
    inPlace: boolean;
    target: string;
    detect: () => Promise<OcrResult | null>;
    generation: number;
    signal: AbortSignal;
    erase: (blocks: readonly OverlayBlock[]) => Promise<void>;
  }): Promise<boolean> {
    const vlm = this.options.vlmTranslate ?? requestVlmTranslate;
    let imageUrl: string;
    try {
      imageUrl = pixelsDataUrl(job.pixels);
    } catch {
      return false;
    }
    const [detected, read] = await Promise.allSettled([
      job.detect(),
      vlm(imageUrl, job.target, job.signal),
    ]);
    this.throwIfStale(job.generation, job.signal);
    if (read.status !== 'fulfilled' || !read.value || read.value.length === 0) return false;
    const blocks = read.value;
    const detection = detected.status === 'fulfilled' ? detected.value : null;
    const text = blocks
      .map((block) => block.translation)
      .join('\n')
      .trim();
    if (!text) return false;
    const source = blocks
      .map((block) => block.text ?? '')
      .filter((line) => line.trim().length > 0)
      .join('\n');
    this.paintText(text, false, source || undefined);
    if (job.inPlace && job.placement) {
      try {
        const snapped = snapVlmBlocks(blocks, detection, job.pixels.width, job.pixels.height);
        const covers = snapped.blocks.filter((block) => block.cover === true).length;
        // For anyone checking why a translation landed where it did.
        (globalThis as { console: Console }).console.info(
          `[Sakutto] vision model: ${String(blocks.length)} blocks, detector ` +
            `${detection ? String(detection.regions.length) + ' areas' : 'failed'}, ` +
            `${String(snapped.blocks.length - covers)} snapped ` +
            `(${String(snapped.matchedByText)} lines by text), ${String(covers)} without ` +
            `detector support, box fit y*${snapped.fit.y.scale.toFixed(2)}` +
            `${snapped.fit.y.offset >= 0 ? '+' : ''}${snapped.fit.y.offset.toFixed(0)} ` +
            `x*${snapped.fit.x.scale.toFixed(2)}` +
            `${snapped.fit.x.offset >= 0 ? '+' : ''}${snapped.fit.x.offset.toFixed(0)}`,
        );
        (globalThis as { console: Console }).console.info(
          '[Sakutto] vision model boxes [y0,x0,y1,x1]/1000:',
          JSON.stringify({
            width: job.pixels.width,
            height: job.pixels.height,
            boxes: blocks.map((block) => block.box),
            detected: detection?.regions.map((region) => [
              Math.round(Math.min(...region.quad.map((point) => point.x))),
              Math.round(Math.min(...region.quad.map((point) => point.y))),
              Math.round(Math.max(...region.quad.map((point) => point.x))),
              Math.round(Math.max(...region.quad.map((point) => point.y))),
            ]),
          }),
        );
        if (snapped.blocks.length > 0) {
          this.showOverlay(job.pixels, snapped.blocks, snapped.translations, job.placement);
        }
        if (this.overlayDrawing) {
          // Model-only blocks have rough boxes: they keep the flat cover, never the eraser.
          await job.erase(snapped.blocks.filter((block) => block.cover !== true));
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        (globalThis as { console: Console }).console.warn('In-place drawing failed:', error);
      }
    }
    return true;
  }

  private async readPixels(
    sourceUrl: string,
  ): Promise<{ pixels: ImageDataLike; placement: PixelPlacement | null }> {
    const image = findTargetImage(sourceUrl);
    const whole = (pixels: ImageDataLike) => ({
      pixels,
      placement: image ? { element: image, left: 0, top: 0, width: 1, height: 1 } : null,
    });
    if (image) {
      try {
        await waitForImage(image);
        return whole(canvasPixels(image, image.naturalWidth, image.naturalHeight));
      } catch {
        // A cross-origin image without CORS taints the canvas; try an anonymous CORS read next.
      }
    }
    try {
      return whole(await corsPixels(sourceUrl));
    } catch {
      // Fall through to the visible-tab bitmap granted by the image context-menu click.
    }

    const bounds = image?.getBoundingClientRect();
    if (!bounds) throw new ImageCapturePermissionError();
    const geometry = topLevelImageCaptureGeometry(bounds);
    if (!geometry?.rect) throw new ImageCapturePermissionError();
    const response: unknown = await browser.runtime.sendMessage({
      type: 'image:capture',
      rect: geometry.rect,
    } satisfies ImageCaptureRequest);
    if (typeof response !== 'string' || !response.startsWith('data:image/')) {
      throw new ImageCapturePermissionError();
    }
    // The capture only holds the visible part of the image; remember which part.
    const view = image?.ownerDocument.defaultView ?? window;
    const visible = visibleImageRect(bounds, view.innerWidth, view.innerHeight);
    const placement =
      image && visible && bounds.width > 0 && bounds.height > 0
        ? {
            element: image,
            left: (visible.x - bounds.x) / bounds.width,
            top: (visible.y - bounds.y) / bounds.height,
            width: visible.width / bounds.width,
            height: visible.height / bounds.height,
          }
        : null;
    return { pixels: await capturedPixels(response, geometry), placement };
  }

  /**
   * Draws the translation over the original right away, with a flat cover under each block.
   * `redrawOverlay` swaps in the text-removed image once it arrives.
   */
  private showOverlay(
    pixels: ImageDataLike,
    blocks: readonly OverlayBlock[],
    translations: ReadonlyMap<string, string>,
    placement: PixelPlacement,
  ): void {
    const doc = document;
    const canvas = doc.createElement('canvas');
    canvas.width = pixels.width;
    canvas.height = pixels.height;
    const context = canvas.getContext('2d');
    if (!context) return;
    const layouts = layoutOverlay(context, pixels, {
      blocks,
      translations,
      fontFamily: OVERLAY_FONT_FAMILY,
    });
    const drawing = {
      context,
      pixels,
      layouts,
      base: new ImageData(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height),
      cleaned: false,
      offsets: new Map<string, OverlayOffset>(),
      hits: new Map<string, HTMLElement>(),
      frame: null,
    };
    this.overlayDrawing = drawing;
    this.paintOverlayNow();

    const host = doc.createElement('div');
    host.dataset.sakuttoImageOverlay = '';
    host.setAttribute('translate', 'no');
    host.setAttribute('aria-hidden', 'true');
    host.style.position = 'fixed';
    host.style.zIndex = '2147483645';
    host.style.pointerEvents = 'none';
    host.style.margin = '0';
    host.style.padding = '0';
    attachUiShadow(host);
    const shadow = uiShadow(host);
    if (!shadow) return;
    const style = doc.createElement('style');
    style.textContent =
      ':host{all:initial}canvas{display:block;width:100%;height:100%}' +
      '.hit{position:absolute;pointer-events:auto;cursor:move;touch-action:none;' +
      'border-radius:4px}.hit:hover,.hit.dragging{outline:1px dashed rgba(37,99,235,.85);' +
      'outline-offset:2px}';
    shadow.append(style, canvas);
    for (const layout of layouts) {
      const hit = doc.createElement('div');
      hit.className = 'hit';
      hit.title = this.options.labels.moveTranslation ?? '';
      this.bindDrag(hit, layout.block.id, host);
      drawing.hits.set(layout.block.id, hit);
      shadow.append(hit);
    }
    this.placeHits();
    doc.documentElement.append(host);
    this.overlayHost = host;
    this.placement = placement;
    this.overlayShown = true;
    if (this.parts) {
      this.parts.toggle.hidden = false;
      this.parts.toggle.textContent = this.options.labels.showOriginal ?? 'Original';
    }
    this.reposition();
  }

  private redrawOverlay(cleaned: ImageDataLike): void {
    const drawing = this.overlayDrawing;
    if (!drawing) return;
    if (cleaned.width !== drawing.pixels.width || cleaned.height !== drawing.pixels.height) return;
    drawing.base = new ImageData(
      new Uint8ClampedArray(cleaned.data),
      cleaned.width,
      cleaned.height,
    );
    drawing.cleaned = true;
    this.paintOverlayNow();
  }

  private paintOverlayNow(): void {
    const drawing = this.overlayDrawing;
    if (!drawing) return;
    paintOverlay(drawing.context, drawing.base, drawing.layouts, {
      cleaned: drawing.cleaned,
      fontFamily: OVERLAY_FONT_FAMILY,
      offsets: drawing.offsets,
    });
  }

  /** Puts each drag handle over its translation, in percent of the image. */
  private placeHits(): void {
    const drawing = this.overlayDrawing;
    if (!drawing) return;
    const { width, height } = drawing.pixels;
    for (const layout of drawing.layouts) {
      const hit = drawing.hits.get(layout.block.id);
      if (!hit) continue;
      const offset = drawing.offsets.get(layout.block.id);
      // Grab a little around the glyphs: thin text would be hard to hit.
      const pad = Math.max(2, layout.fitted.fontSize * 0.3);
      const x = layout.text.x + (offset?.dx ?? 0) - pad;
      const y = layout.text.y + (offset?.dy ?? 0) - pad;
      hit.style.left = String((x / width) * 100) + '%';
      hit.style.top = String((y / height) * 100) + '%';
      hit.style.width = String(((layout.text.width + pad * 2) / width) * 100) + '%';
      hit.style.height = String(((layout.text.height + pad * 2) / height) * 100) + '%';
    }
  }

  /**
   * Lets the reader drag a translation off something it hides. The cover or the erased
   * source stays where the text was; only the translation moves. Double-click puts it back.
   */
  private bindDrag(hit: HTMLElement, id: string, host: HTMLElement): void {
    let start: { x: number; y: number; dx: number; dy: number; pointer: number } | null = null;
    const repaint = (): void => {
      const drawing = this.overlayDrawing;
      if (!drawing || drawing.frame !== null) return;
      const view = host.ownerDocument.defaultView;
      const run = (): void => {
        drawing.frame = null;
        this.paintOverlayNow();
        this.placeHits();
      };
      if (view?.requestAnimationFrame) drawing.frame = view.requestAnimationFrame(run);
      else run();
    };
    const stop = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    hit.addEventListener('pointerdown', (event) => {
      const drawing = this.overlayDrawing;
      if (!drawing || event.button !== 0) return;
      stop(event);
      const offset = drawing.offsets.get(id) ?? { dx: 0, dy: 0 };
      start = { x: event.clientX, y: event.clientY, ...offset, pointer: event.pointerId };
      hit.classList.add('dragging');
      hit.setPointerCapture?.(event.pointerId);
    });
    hit.addEventListener('pointermove', (event) => {
      const drawing = this.overlayDrawing;
      if (!drawing || !start || event.pointerId !== start.pointer) return;
      stop(event);
      const shown = host.getBoundingClientRect();
      const scaleX = shown.width > 0 ? drawing.pixels.width / shown.width : 1;
      const scaleY = shown.height > 0 ? drawing.pixels.height / shown.height : 1;
      drawing.offsets.set(id, {
        dx: start.dx + (event.clientX - start.x) * scaleX,
        dy: start.dy + (event.clientY - start.y) * scaleY,
      });
      repaint();
    });
    const end = (event: PointerEvent): void => {
      if (!start || event.pointerId !== start.pointer) return;
      stop(event);
      start = null;
      hit.classList.remove('dragging');
      hit.releasePointerCapture?.(event.pointerId);
    };
    hit.addEventListener('pointerup', end);
    hit.addEventListener('pointercancel', end);
    // The image may sit inside a link: a drag must not open it.
    hit.addEventListener('click', stop);
    hit.addEventListener('dblclick', (event) => {
      stop(event);
      if (this.overlayDrawing?.offsets.delete(id)) repaint();
    });
  }

  private toggleOverlay(): void {
    if (!this.overlayHost || !this.parts) return;
    this.overlayShown = !this.overlayShown;
    this.parts.toggle.textContent = this.overlayShown
      ? (this.options.labels.showOriginal ?? 'Original')
      : (this.options.labels.showTranslation ?? 'Translation');
    this.parts.toggle.setAttribute('aria-pressed', String(!this.overlayShown));
    this.reposition();
  }

  private paintInPlaceNote(reason: OcrResult['inpaintError'] | 'server'): void {
    const parts = this.parts;
    if (!parts) return;
    const message =
      reason === 'model-missing'
        ? this.options.labels.inpaintMissing
        : reason === 'server'
          ? (this.options.labels.inpaintServerFailed ?? this.options.labels.inpaintFailed)
          : reason === 'failed' || reason === 'too-many-lines'
            ? this.options.labels.inpaintFailed
            : undefined;
    parts.inPlaceNote.hidden = !message;
    parts.inPlaceNote.textContent = message ?? '';
    this.reposition();
  }

  private positionOverlay(): void {
    const host = this.overlayHost;
    const placement = this.placement;
    if (!host || !placement) return;
    const rect: Rect | null = placement.element.isConnected
      ? (() => {
          const bounds = placement.element.getBoundingClientRect();
          return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
        })()
      : null;
    const view = host.ownerDocument.defaultView;
    const visible =
      rect !== null &&
      this.overlayShown &&
      rect.width >= 2 &&
      rect.height >= 2 &&
      rect.y + rect.height > 0 &&
      rect.y < (view?.innerHeight ?? 600) &&
      rect.x + rect.width > 0 &&
      rect.x < (view?.innerWidth ?? 800);
    if (!visible) {
      host.style.display = 'none';
      return;
    }
    host.style.display = 'block';
    host.style.left = String(rect.x + rect.width * placement.left) + 'px';
    host.style.top = String(rect.y + rect.height * placement.top) + 'px';
    host.style.width = String(rect.width * placement.width) + 'px';
    host.style.height = String(rect.height * placement.height) + 'px';
  }
}

function rectQuad(rect: Rect): OcrQuad {
  return [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.width, y: rect.y },
    { x: rect.x + rect.width, y: rect.y + rect.height },
    { x: rect.x, y: rect.y + rect.height },
  ];
}

async function requestServerInpaint(
  pixels: ImageDataLike,
  boxes: Array<[number, number, number, number]>,
): Promise<ImageDataLike | 'permission' | 'failed'> {
  if (boxes.length === 0) return 'failed';
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'image:inpaint',
      image: pixelsDataUrl(pixels, 'image/png'),
      boxes,
    } satisfies ImageInpaintRequest);
    if (!isImageInpaintResponse(response)) return 'failed';
    if (!response.ok) {
      if (response.detail) {
        (globalThis as { console: Console }).console.warn('Text removal server:', response.detail);
      }
      return response.error === 'permission' ? 'permission' : 'failed';
    }
    // Decode the data URL by hand: no network sink outside the local-server client.
    const binary = atob(response.image.slice(response.image.indexOf(',') + 1));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    try {
      return canvasPixels(bitmap, bitmap.width, bitmap.height);
    } finally {
      bitmap.close();
    }
  } catch (error) {
    (globalThis as { console: Console }).console.warn('Text removal server failed:', error);
    return 'failed';
  }
}

/** Data URL of pixels the content script already read: JPEG for the vision model. */
function pixelsDataUrl(pixels: ImageDataLike, type = 'image/jpeg'): string {
  const canvas = document.createElement('canvas');
  canvas.width = pixels.width;
  canvas.height = pixels.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is unavailable');
  context.putImageData(
    new ImageData(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height),
    0,
    0,
  );
  return type === 'image/jpeg' ? canvas.toDataURL(type, 0.92) : canvas.toDataURL(type);
}

async function requestVlmTranslate(
  image: string,
  tgt: string,
  signal: AbortSignal,
): Promise<ImageVlmBlock[] | null> {
  if (signal.aborted) return null;
  try {
    const response: unknown = await browser.runtime.sendMessage({
      type: 'image:vlm',
      image,
      tgt,
    } satisfies ImageVlmRequest);
    if (!isImageVlmResponse(response) || !response.ok) return null;
    return response.blocks;
  } catch {
    return null;
  }
}
