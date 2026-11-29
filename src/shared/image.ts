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

export function isImageVlmResponse(value: unknown): value is ImageVlmResponse {
  if (!isRecord(value)) return false;
  if (value.ok === false) return typeof value.error === 'string';
  return value.ok === true && Array.isArray(value.blocks);
}
