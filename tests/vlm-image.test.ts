import { describe, expect, it, vi } from 'vitest';
import { snapVlmBlocks, vlmBoxToRect } from '@/dom/vlm-snap';
import { chatBody, completeOnServer, type LocalServerConfig } from '@/engine/local-server/client';
import { parseVlmBlocks, translateImageOnServer, vlmPrompt } from '@/engine/local-server/vlm';
import { buildChatInstruction, chatLanguageName } from '@/engine/prompt/chat';
import { buildPrompt } from '@/engine/prompt/format';
import type { OcrQuad, OcrRegion, OcrResult } from '@/engine/ocr/types';
import { isImageVlmRequest } from '@/shared/image';

function config(overrides: Partial<LocalServerConfig> = {}): LocalServerConfig {
  return {
    baseUrl: 'http://127.0.0.1:8080',
    model: 'gemma-4-26b',
    apiKey: '',
    timeoutMs: 5_000,
    allowRemote: false,
    parallel: 1,
    protocol: 'chat',
    ...overrides,
  };
}

function quad(x: number, y: number, width: number, height: number): OcrQuad {
  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
}

function detection(rects: Array<[number, number, number, number]>): OcrResult {
  const regions: OcrRegion[] = rects.map(([x, y, w, h]) => ({
    text: '',
    quad: quad(x, y, w, h),
    confidence: 1,
    recognitionConfidence: 0,
    symbolScores: [],
    vertical: h > w * 1.5,
  }));
  return { text: '', regions, lines: [] };
}

describe('chat prompts', () => {
  it('names languages in English and handles Easy Japanese and formality', () => {
    expect(chatLanguageName('ko')).toBe('Korean');
    expect(chatLanguageName('zh-hant')).toBe('Traditional Chinese');
    expect(chatLanguageName('ja-easy')).toMatch(/^Easy Japanese/u);
    const prompt = buildChatInstruction({
      text: 'こんにちは',
      src: 'ja',
      tgt: 'ko',
      glossary: [{ source: 'Sakutto', target: '사쿠토' }],
      context: 'A menu page.',
    });
    expect(prompt).toContain('Context from the same page (do not translate it):\nA menu page.');
    expect(prompt).toContain('- Sakutto → 사쿠토');
    expect(prompt).toContain('Translate the following text from Japanese into Korean.');
    expect(prompt.endsWith('\n\nこんにちは')).toBe(true);
    expect(buildPrompt('chat', { text: 'Hi', tgt: 'ja', form: 'plain' })).toContain(
      'Use plain Japanese',
    );
  });

  it('sends a chat request with thinking off and streams the deltas', async () => {
    const request = { prompt: 'Translate…', maxTokens: 64, signal: new AbortController().signal };
    expect(chatBody(config(), { ...request, onToken: () => undefined })).toMatchObject({
      model: 'gemma-4-26b',
      messages: [{ role: 'user', content: 'Translate…' }],
      chat_template_kwargs: { enable_thinking: false },
      stream: true,
    });
    const sse = [
      'data: {"choices":[{"delta":{"content":"안녕"}}]}',
      'data: {"choices":[{"delta":{"content":"하세요"},"finish_reason":"stop"}]}',
      'data: [DONE]',
      '',
    ].join('\n\n');
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } }),
    );
    let text = '';
    await completeOnServer(config(), { ...request, onToken: (t) => (text += t) }, fetchImpl);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe('http://127.0.0.1:8080/v1/chat/completions');
    expect(text).toBe('안녕하세요');
  });
});

describe('vision model request', () => {
  it('parses fenced JSON, any box key, and drops empty translations', () => {
    const blocks = parseVlmBlocks(
      '```json\n[{"box_2d":[33,253,95,564],"translation":"짠!"},' +
        '{"box":[1,2,3,4],"translation":"  ","text":"x"},{"translation":"상자 없음"}]\n```',
    );
    expect(blocks).toEqual([
      { box: [33, 253, 95, 564], translation: '짠!' },
      { box: null, translation: '상자 없음' },
    ]);
    expect(parseVlmBlocks('no json here')).toEqual([]);
    expect(vlmPrompt('ko', false)).toContain('translated into Korean');
    expect(vlmPrompt('ko', false)).not.toContain('"text"');
  });

  it('posts the image to chat completions and returns the blocks', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              { message: { content: '[{"box_2d":[0,0,500,500],"translation":"맛있어!!"}]' } },
            ],
          }),
        ),
    );
    const blocks = await translateImageOnServer(
      config(),
      'data:image/jpeg;base64,AAAA',
      'ko',
      new AbortController().signal,
      fetchImpl,
    );
    expect(blocks).toEqual([{ box: [0, 0, 500, 500], translation: '맛있어!!' }]);
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as {
      messages: Array<{ content: Array<{ type: string }> }>;
    };
    expect(body.messages[0]?.content.map((part) => part.type)).toEqual(['image_url', 'text']);
  });

  it('refuses a remote server the reader has not confirmed', async () => {
    await expect(
      translateImageOnServer(
        config({ baseUrl: 'http://192.0.2.10:8080' }),
        'data:image/jpeg;base64,AAAA',
        'ko',
        new AbortController().signal,
        vi.fn(),
      ),
    ).rejects.toMatchObject({ code: 'server-remote-unconfirmed' });
  });

  it('accepts only image data URLs from the content script', () => {
    expect(
      isImageVlmRequest({ type: 'image:vlm', image: 'data:image/jpeg;base64,AA', tgt: 'ko' }),
    ).toBe(true);
    expect(
      isImageVlmRequest({ type: 'image:vlm', image: 'https://example.test/a.jpg', tgt: 'ko' }),
    ).toBe(false);
  });
});

describe('snapVlmBlocks', () => {
  const W = 1000;
  const H = 2000;

  it('converts Gemini-style [y0, x0, y1, x1] boxes', () => {
    expect(vlmBoxToRect([100, 200, 300, 400], W, H)).toEqual({
      x: 200,
      y: 200,
      width: 200,
      height: 400,
    });
  });

  it('extends a short model box to the full detected column and ignores a far signature', () => {
    // The model says the column ends at y=600; the detector sees it running to y=900.
    const vlm = [
      { box: [100, 100, 300, 160] as [number, number, number, number], translation: '세로 문장' },
    ];
    const det = detection([
      [110, 210, 40, 690], // the column
      [700, 1900, 120, 30], // a signature far away
    ]);
    const snapped = snapVlmBlocks(vlm, det, W, H);
    expect(snapped.blocks).toHaveLength(1);
    const box = snapped.blocks[0]!.box;
    expect(box.y + box.height).toBeGreaterThanOrEqual(900);
    expect(snapped.blocks[0]!.cover).toBeUndefined();
    expect(snapped.translations.get('vlm-0')).toBe('세로 문장');
    expect(snapped.unclaimed).toHaveLength(1);
  });

  it('leaves out a small mark the reach catches well below the column', () => {
    const vlm = [
      { box: [100, 100, 450, 160] as [number, number, number, number], translation: '세로' },
    ];
    const det = detection([
      [110, 210, 40, 690], // the column, ending at y=900
      [120, 1150, 30, 15], // a mark under the bubble, still inside the model's reach
    ]);
    const snapped = snapVlmBlocks(vlm, det, W, H);
    expect(snapped.blocks[0]!.lineBoxes).toHaveLength(1);
    expect(snapped.unclaimed).toEqual([{ x: 120, y: 1150, width: 30, height: 15 }]);
  });

  it('keeps a model-only block with padding and a flat cover', () => {
    const vlm = [
      { box: [10, 300, 50, 600] as [number, number, number, number], translation: '짠!' },
    ];
    const snapped = snapVlmBlocks(vlm, null, W, H);
    expect(snapped.blocks[0]!.cover).toBe(true);
    expect(snapped.blocks[0]!.box.width).toBeGreaterThan(300);
  });
});
