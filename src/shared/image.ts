import { isRecord } from './object';

export interface ImageTranslateRequest {
  type: 'image:translate';
  srcUrl: string;
}

export interface ImageCaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ImageCaptureRequest {
  type: 'image:capture';
  rect: ImageCaptureRect | null;
}

export function isImageTranslateRequest(value: unknown): value is ImageTranslateRequest {
  return (
    isRecord(value) &&
    value.type === 'image:translate' &&
    typeof value.srcUrl === 'string' &&
    value.srcUrl.length > 0
  );
}

export function isImageCaptureRequest(value: unknown): value is ImageCaptureRequest {
  if (!isRecord(value) || value.type !== 'image:capture') return false;
  if (value.rect === null) return true;
  return (
    isRecord(value.rect) &&
    typeof value.rect.x === 'number' &&
    Number.isFinite(value.rect.x) &&
    typeof value.rect.y === 'number' &&
    Number.isFinite(value.rect.y) &&
    typeof value.rect.width === 'number' &&
    Number.isFinite(value.rect.width) &&
    value.rect.width > 0 &&
    typeof value.rect.height === 'number' &&
    Number.isFinite(value.rect.height) &&
    value.rect.height > 0
  );
}

/** Content → background: ask the local server's vision model to translate one image. */
export interface ImageVlmRequest {
  type: 'image:vlm';
  /** JPEG/PNG data URL of the pixels the content script already read. */
  image: string;
  /** Sakutto target language code. */
  tgt: string;
}

export interface ImageVlmBlock {
  /** [y0, x0, y1, x1], normalized to 0-1000. */
  box: [number, number, number, number] | null;
  translation: string;
  text?: string;
}

export type ImageVlmResponse = { ok: true; blocks: ImageVlmBlock[] } | { ok: false; error: string };

export function isImageVlmRequest(value: unknown): value is ImageVlmRequest {
  return (
    isRecord(value) &&
    value.type === 'image:vlm' &&
    typeof value.image === 'string' &&
    /^data:image\/(?:jpeg|png|webp);base64,/u.test(value.image) &&
    typeof value.tgt === 'string' &&
    value.tgt.length > 0
  );
}

/** Most areas one text-removal request may name. */
export const MAX_INPAINT_BOXES = 1024;

/**
 * Content → background: remove text from these areas of one image on the reader's local
 * text-removal server. The page has already drawn the translation over a flat cover.
 */
export interface ImageInpaintRequest {
  type: 'image:inpaint';
  /** PNG data URL of the pixels the content script already read. */
  image: string;
  /** [x, y, width, height] in image pixels, already grown around the glyphs. */
  boxes: Array<[number, number, number, number]>;
}

export type ImageInpaintResponse =
  | { ok: true; image: string }
  | { ok: false; error: 'disabled' | 'permission' | 'failed'; detail?: string };

export function isImageInpaintRequest(value: unknown): value is ImageInpaintRequest {
  return (
    isRecord(value) &&
    value.type === 'image:inpaint' &&
    typeof value.image === 'string' &&
    value.image.startsWith('data:image/png;base64,') &&
    Array.isArray(value.boxes) &&
    value.boxes.length > 0 &&
    value.boxes.length <= MAX_INPAINT_BOXES &&
    value.boxes.every(
      (box) =>
        Array.isArray(box) &&
        box.length === 4 &&
        box.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0),
    )
  );
}

export function isImageInpaintResponse(value: unknown): value is ImageInpaintResponse {
  if (!isRecord(value)) return false;
  if (value.ok === true) {
    return typeof value.image === 'string' && value.image.startsWith('data:image/png;base64,');
  }
  return (
    value.ok === false &&
    (value.error === 'disabled' || value.error === 'permission' || value.error === 'failed')
  );
}

export function isImageVlmResponse(value: unknown): value is ImageVlmResponse {
  if (!isRecord(value)) return false;
  if (value.ok === false) return typeof value.error === 'string';
  return value.ok === true && Array.isArray(value.blocks);
}
