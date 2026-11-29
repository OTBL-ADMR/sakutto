import { describe, expect, it, vi } from 'vitest';
import { alignVlmBoxes, containment, snapVlmBlocks, vlmBoxToRect } from '@/dom/vlm-snap';
import {
  chatBody,
  completeOnServer,
  postInpaintOnServer,
  type LocalServerConfig,
} from '@/engine/local-server/client';
import { inpaintServerOrigin, inpaintServerPattern } from '@/engine/local-server/url';
import { isEraseQuads } from '@/shared/ocr';
import { isOcrRecognizeRequest } from '@/shared/messages';
import { isEngineHostRequest } from '@/engine/offscreen/protocol';
import { parseVlmBlocks, translateImageOnServer, vlmPrompt } from '@/engine/local-server/vlm';
import { buildChatInstruction, chatLanguageName } from '@/engine/prompt/chat';
import { buildPrompt } from '@/engine/prompt/format';
import type { OcrQuad, OcrRegion, OcrResult } from '@/engine/ocr/types';
import { isImageInpaintRequest, isImageInpaintResponse, isImageVlmRequest } from '@/shared/image';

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

function detection(
  rects: Array<[number, number, number, number]>,
  texts: readonly string[] = [],
): OcrResult {
  const regions: OcrRegion[] = rects.map(([x, y, w, h], index) => ({
    text: texts[index] ?? '',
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

  it('corrects model boxes squeezed along one axis before snapping', () => {
    const width = 1300;
    const height = 460;
    const rects: Array<[number, number, number, number]> = [
      [220, 130, 210, 30],
      [490, 150, 130, 30],
      [770, 150, 150, 30],
      [1060, 150, 200, 30],
      [220, 270, 220, 25],
      [490, 270, 220, 25],
      [770, 270, 220, 25],
      [650, 360, 180, 25],
      [930, 425, 300, 25],
    ];
    // The model reports y * 0.82 + 10: everything sits too high, more so further down.
    const vlm = rects.map(([x, y, w, h], index) => ({
      box: [
        ((y * 0.82 + 10) / height) * 1000,
        (x / width) * 1000,
        (((y + h) * 0.82 + 10) / height) * 1000,
        ((x + w) / width) * 1000,
      ] as [number, number, number, number],
      translation: String(index),
    }));
    const fit = alignVlmBoxes(
      vlm.map((item) => vlmBoxToRect(item.box, width, height)),
      rects.map(([x, y, w, h]) => ({ x, y, width: w, height: h })),
      width,
      height,
    );
    expect(fit.y.scale).toBeCloseTo(1 / 0.82, 1);
    expect(fit.x.scale).toBe(1);
    const snapped = snapVlmBlocks(vlm, detection(rects), width, height);
    expect(snapped.blocks.every((block) => block.cover !== true)).toBe(true);
    expect(snapped.unclaimed).toHaveLength(0);
    // A well-placed reading stays as it is.
    const exact = rects.map(([x, y, w, h]) => ({ x, y, width: w, height: h }));
    expect(alignVlmBoxes(exact, exact, width, height).y).toEqual({ scale: 1, offset: 0 });
  });

  it('snaps a real diagram reading whose boxes drift and whose lists the detector joins', () => {
    // Gemma 4 on a 754x247 flow chart: rows of boxes too high and squeezed, and a box
    // caption sitting right above its list (the detector reads them as one paragraph).
    const boxes: Array<[number, number, number, number]> = [
      [11, 413, 73, 633],
      [175, 244, 315, 415],
      [175, 437, 315, 584],
      [175, 633, 315, 781],
      [175, 804, 315, 952],
      [175, 11, 315, 188],
      [343, 244, 483, 415],
      [343, 437, 483, 584],
      [343, 633, 483, 781],
      [511, 437, 551, 584],
      [835, 744, 875, 988],
    ];
    const snapped = snapVlmBlocks(
      boxes.map((box, index) => ({ box, translation: String(index) })),
      detection(CHART_LINES.map(([x0, y0, x1, y1]) => [x0, y0, x1 - x0, y1 - y0])),
      754,
      247,
    );
    expect(snapped.blocks.filter((block) => block.cover === true)).toHaveLength(0);
    expect(snapped.unclaimed).toHaveLength(0);
    const byId = new Map(snapped.blocks.map((block) => [block.id, block]));
    // The box caption and the list under it stay apart.
    expect(byId.get('vlm-1')!.lineBoxes).toHaveLength(3);
    expect(byId.get('vlm-6')!.lineBoxes).toHaveLength(5);
    for (const block of snapped.blocks) {
      expect(block.box.y + block.box.height).toBeLessThanOrEqual(247);
    }
  });

  it('maps a reading whose grid of boxes sits right of and above the chart', () => {
    // A second Gemma 4 reading of the same chart: every box about 55px right, rows squeezed.
    // Without the correction each translation landed in the next box over.
    const boxes: Array<[number, number, number, number]> = [
      [11, 413, 73, 633],
      [175, 24, 354, 194],
      [175, 244, 354, 414],
      [175, 444, 354, 614],
      [175, 644, 354, 814],
      [175, 844, 354, 1000],
      [375, 244, 554, 414],
      [375, 444, 554, 614],
      [375, 644, 554, 814],
      [575, 444, 654, 614],
      [845, 744, 924, 1000],
    ];
    const snapped = snapVlmBlocks(
      boxes.map((box, index) => ({ box, translation: String(index) })),
      detection(CHART_LINES.map(([x0, y0, x1, y1]) => [x0, y0, x1 - x0, y1 - y0])),
      754,
      247,
    );
    const byId = new Map(snapped.blocks.map((block) => [block.id, block]));
    const left = (id: string) => Math.min(...byId.get(id)!.lineBoxes.map((line) => line.x));
    // MPLAB circle, program box, assemble box, PIC box, breadboard box.
    expect(left('vlm-1')).toBeLessThan(20);
    expect(left('vlm-2')).toBeGreaterThan(120);
    expect(left('vlm-2')).toBeLessThan(140);
    expect(left('vlm-3')).toBeGreaterThan(300);
    expect(left('vlm-3')).toBeLessThan(320);
    expect(left('vlm-4')).toBeGreaterThan(460);
    expect(left('vlm-5')).toBeGreaterThan(600);
    expect(byId.get('vlm-6')!.lineBoxes).toHaveLength(5);
  });

  it('places by source text when the model pairs a box with the wrong block', () => {
    // OCR readings of the chart lines (one slip: 選訳 for 選択), in CHART_LINES order.
    const texts = [
      'MPLAB IDE',
      'を起動',
      '図13',
      '開発手順',
      'プログラムを書く',
      'アセンブル',
      'PICライタで',
      'ブレッドボードで',
      '(アセンブリ言語',
      '(ビルド)',
      '書き込み',
      '動作テスト',
      'またはC言語)',
      'エディタを用いて書く',
      'MPLAB IDEのメニュー',
      'MPLAB IDEのメニュー',
      'MOVLW ×××',
      'から選訳してボタンを',
      'から選択してボタンを',
      'MOVWF ×××',
      '押す',
      '押す',
      'VTFSS ×××',
      'エラーが出た場合',
      'GOTO ×××',
      'プログラムの変更修正の場合',
    ];
    // The list's box sits where the assemble menu is, and the other way round.
    const vlm = [
      {
        box: [175, 165, 315, 345] as [number, number, number, number],
        text: 'プログラムを書く(アセンブリ言語またはC言語)',
        translation: '프로그램',
      },
      {
        box: [560, 370, 900, 555] as [number, number, number, number],
        text: 'エディタを用いて書く MOVLW ××× MOVWF ××× VTFSS ××× GOTO ×××',
        translation: '에디터',
      },
      {
        box: [560, 165, 760, 345] as [number, number, number, number],
        text: 'MPLAB IDEのメニューから選択してボタンを押す',
        translation: '메뉴',
      },
      {
        box: [560, 600, 760, 780] as [number, number, number, number],
        text: 'MPLAB IDEのメニューから選択してボタンを押す',
        translation: '메뉴',
      },
    ];
    const snapped = snapVlmBlocks(
      vlm,
      detection(
        CHART_LINES.map(([x0, y0, x1, y1]) => [x0, y0, x1 - x0, y1 - y0]),
        texts,
      ),
      754,
      247,
    );
    const lefts = (id: string) =>
      snapped.blocks.find((block) => block.id === id)!.lineBoxes.map((line) => line.x);
    // The list is in the left column (x≈126), the menu in the middle one (x≈279).
    expect(lefts('vlm-1')).toHaveLength(5);
    expect(Math.max(...lefts('vlm-1'))).toBeLessThan(140);
    expect(lefts('vlm-2').every((x) => x > 270 && x < 300)).toBe(true);
    expect(lefts('vlm-0')).toHaveLength(3);
    expect(
      containment('から選訳してボタンを', 'MPLAB IDEのメニューから選択してボタンを押す'),
    ).toBeGreaterThan(0.6);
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

describe('text removal on a local server', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo=';

  it('only talks to this computer', async () => {
    expect(inpaintServerOrigin('http://127.0.0.1:8765/anything')).toBe('http://127.0.0.1:8765');
    expect(inpaintServerOrigin('http://[::1]:8765')).toBe('http://[::1]:8765');
    expect(inpaintServerOrigin('http://192.0.2.10:8765')).toBeNull();
    expect(inpaintServerOrigin('file:///tmp/x')).toBeNull();
    expect(inpaintServerPattern('http://localhost:8765')).toBe('http://localhost/*');
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      postInpaintOnServer(
        'http://192.0.2.10:8765',
        { image: png, boxes: [[0, 0, 4, 4]] },
        1_000,
        new AbortController().signal,
        fetchImpl,
      ),
    ).rejects.toMatchObject({ code: 'server-remote-unconfirmed' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('posts the image and boxes and returns the cleaned PNG', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ image: png, provider: 'DmlExecutionProvider', milliseconds: 812 }),
        ),
    );
    const reply = await postInpaintOnServer(
      'http://127.0.0.1:8765',
      { image: png, boxes: [[1, 2, 3, 4]] },
      1_000,
      new AbortController().signal,
      fetchImpl,
    );
    expect(reply).toEqual({ image: png, provider: 'DmlExecutionProvider', milliseconds: 812 });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://127.0.0.1:8765/v1/inpaint');
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({
      image: png,
      boxes: [[1, 2, 3, 4]],
    });
    await expect(
      postInpaintOnServer(
        'http://127.0.0.1:8765',
        { image: png, boxes: [[1, 2, 3, 4]] },
        1_000,
        new AbortController().signal,
        vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ image: 'nope' }))),
      ),
    ).rejects.toMatchObject({ code: 'server-failed' });
  });

  it('validates the messages that carry the image and the areas', () => {
    expect(
      isImageInpaintRequest({ type: 'image:inpaint', image: png, boxes: [[0, 0, 4, 4]] }),
    ).toBe(true);
    expect(isImageInpaintRequest({ type: 'image:inpaint', image: png, boxes: [] })).toBe(false);
    expect(
      isImageInpaintRequest({ type: 'image:inpaint', image: png, boxes: [[0, 0, Number.NaN, 4]] }),
    ).toBe(false);
    expect(
      isImageInpaintRequest({
        type: 'image:inpaint',
        image: 'data:image/jpeg;base64,AA',
        boxes: [[0, 0, 4, 4]],
      }),
    ).toBe(false);
    expect(isImageInpaintResponse({ ok: true, image: png })).toBe(true);
    expect(isImageInpaintResponse({ ok: false, error: 'permission' })).toBe(true);
    expect(isImageInpaintResponse({ ok: false, error: 'other' })).toBe(false);

    const erase = [quad(0, 0, 10, 10)];
    expect(isEraseQuads(erase)).toBe(true);
    expect(isEraseQuads([[{ x: 0, y: 0 }]])).toBe(false);
    const image = { width: 1, height: 1, data: 'AAAAAA==' };
    const base = { type: 'ocr:recognize', tier: 'standard', requestId: 'r', image };
    expect(isOcrRecognizeRequest({ ...base, inpaint: 'lama', erase })).toBe(true);
    // Erasing needs a model to erase with.
    expect(isOcrRecognizeRequest({ ...base, erase })).toBe(false);
    expect(
      isEngineHostRequest({
        type: 'ocr-recognize',
        requestId: 'r',
        tier: 'standard',
        image,
        inpaint: 'migan',
        erase,
      }),
    ).toBe(true);
  });
});

/** Detector lines of a 754x247 flow chart (PP-OCRv6), from a reader's console. */
const CHART_LINES: Array<[number, number, number, number]> = [
  [14, 73, 98, 94],
  [13, 94, 67, 118],
  [300, 3, 379, 28],
  [370, 3, 466, 29],
  [134, 59, 252, 84],
  [315, 71, 392, 93],
  [468, 71, 555, 93],
  [609, 71, 726, 92],
  [135, 83, 250, 105],
  [314, 93, 382, 116],
  [468, 93, 535, 115],
  [608, 93, 684, 115],
  [135, 105, 241, 127],
  [127, 140, 258, 158],
  [279, 140, 411, 157],
  [437, 140, 563, 157],
  [126, 154, 223, 174],
  [280, 155, 414, 173],
  [437, 155, 572, 173],
  [126, 170, 220, 190],
  [278, 170, 310, 190],
  [434, 170, 470, 190],
  [126, 187, 208, 205],
  [370, 192, 479, 213],
  [126, 202, 208, 220],
  [532, 229, 705, 247],
];
