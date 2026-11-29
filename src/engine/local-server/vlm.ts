import { chatLanguageName } from '../prompt/chat';
import { isRecord } from '@/shared/object';
import { postChatOnServer, type LocalServerConfig, type LocalServerFetch } from './client';

/**
 * Image translation through a local server's vision model (llama-server with --mmproj, or any
 * OpenAI-compatible server that accepts `image_url` parts). One request returns every text
 * block's rough box and its translation; the content script snaps the boxes onto the OCR
 * detector's regions, which are exact.
 *
 * Boxes are asked for Gemini-style, `box_2d: [y0, x0, y1, x1]` normalized to 0-1000, which is
 * what Gemma answers with even under another key.
 */

export interface VlmBlock {
  /** [y0, x0, y1, x1], 0-1000. */
  box: [number, number, number, number] | null;
  translation: string;
  /** Original text, when the model was asked for it. */
  text?: string;
}

/** Image requests run far longer than a sentence: vision encoding plus every block. */
export const VLM_MIN_TIMEOUT_MS = 180_000;

export function vlmPrompt(target: string, withSource: boolean): string {
  return (
    'Find every block of text in the image (speech bubbles, captions, titles, sound effects, ' +
    'signs, watermarks), in reading order. For each block return "box_2d": [y0, x0, y1, x1] ' +
    'normalized to 0-1000 covering the whole block,' +
    (withSource ? ' "text": the exact original text,' : '') +
    ` and "translation": the block translated into ${chatLanguageName(target)}. ` +
    'Do not invent text. Reply with only a JSON array.'
  );
}

function numbers4(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  if (!value.every((item) => typeof item === 'number' && Number.isFinite(item))) return null;
  const [a, b, c, d] = value as number[];
  return [a!, b!, c!, d!];
}

/** Pulls the JSON array out of a reply that may carry code fences or a little prose. */
export function parseVlmBlocks(reply: string): VlmBlock[] {
  const cleaned = reply.replace(/<think>[\s\S]*?<\/think>/gu, '').replace(/```(?:json)?/gu, '');
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const blocks: VlmBlock[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    const translation = typeof item.translation === 'string' ? item.translation.trim() : '';
    if (!translation) continue;
    const box = numbers4(item.box_2d ?? item.box ?? item.bbox);
    blocks.push({
      box,
      translation,
      ...(typeof item.text === 'string' ? { text: item.text } : {}),
    });
  }
  return blocks;
}

export async function translateImageOnServer(
  config: LocalServerConfig,
  imageDataUrl: string,
  target: string,
  signal: AbortSignal,
  fetchImpl: LocalServerFetch = fetch,
  withSource = false,
): Promise<VlmBlock[]> {
  const content = await postChatOnServer(
    config,
    {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: imageDataUrl } },
            { type: 'text', text: vlmPrompt(target, withSource) },
          ],
        },
      ],
      temperature: 0,
      max_tokens: 4096,
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    },
    Math.max(config.timeoutMs, VLM_MIN_TIMEOUT_MS),
    signal,
    fetchImpl,
  );
  return parseVlmBlocks(content);
}
