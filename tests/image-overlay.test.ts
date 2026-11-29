import { describe, expect, it, vi } from 'vitest';
import {
  avoid,
  bubbleBoxes,
  drawOverlay,
  layoutOverlay,
  paintOverlay,
  fitText,
  groupBlocks,
  inkFor,
  joinLines,
  ringColor,
  textBox,
  type MeasureText,
  type OverlayBlock,
} from '@/dom/image-overlay';
import type { OcrQuad, OcrRegion, OcrResult } from '@/engine/ocr/types';

function quad(x: number, y: number, width: number, height: number): OcrQuad {
  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
}

function region(
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
  vertical = false,
): OcrRegion {
  return {
    text,
    quad: quad(x, y, width, height),
    confidence: 1,
    recognitionConfidence: 1,
    symbolScores: [],
    vertical,
  };
}

function result(regions: OcrRegion[], vertical = false): OcrResult {
  return {
    text: regions.map((item) => item.text).join('\n'),
    regions,
    lines: regions.map((item, index) => ({
      orientation: vertical ? 'vertical' : 'horizontal',
      items: [item],
      indices: [index],
    })),
  };
}

/** Every character is `size * 0.6` wide, like a monospace font. */
const mono: MeasureText = (text, size) => [...text].length * size * 0.6;

describe('groupBlocks', () => {
  it('joins the lines of one paragraph and keeps a distant caption apart', () => {
    const blocks = groupBlocks(
      result([
        region('The quick brown fox', 10, 10, 200, 20),
        region('jumps over the dog.', 10, 34, 190, 20),
        region('Figure 1', 10, 200, 80, 14),
      ]),
    );
    expect(blocks.map((block) => block.text)).toEqual([
      'The quick brown fox jumps over the dog.',
      'Figure 1',
    ]);
    expect(blocks[0]!.box).toEqual({ x: 10, y: 10, width: 200, height: 44 });
    expect(blocks[0]!.lineBoxes).toHaveLength(2);
    expect(blocks[0]!.lineSize).toBe(20);
  });

  it('does not merge a heading into body text of a much smaller size', () => {
    const blocks = groupBlocks(
      result([region('BIG TITLE', 10, 10, 300, 60), region('small body text', 10, 75, 200, 14)]),
    );
    expect(blocks).toHaveLength(2);
  });

  it('groups vertical columns right to left and joins CJK without spaces', () => {
    const blocks = groupBlocks(
      result(
        [region('今日は', 100, 10, 20, 90, true), region('晴れです', 76, 10, 20, 110, true)],
        true,
      ),
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.orientation).toBe('vertical');
    expect(blocks[0]!.text).toBe('今日は晴れです');
  });

  it('falls back to regions when OCR returned no reading lines', () => {
    const recognized = result([region('A', 0, 0, 10, 10), region('B', 0, 300, 10, 10)]);
    expect(groupBlocks({ ...recognized, lines: [] })).toHaveLength(2);
  });
});

describe('text fitting', () => {
  it('joins hyphenated Latin words and CJK line breaks', () => {
    expect(joinLines(['inter-', 'national law'])).toBe('international law');
    expect(joinLines(['日本', '語'])).toBe('日本語');
    expect(joinLines(['Hello', 'world'])).toBe('Hello world');
  });

  it('keeps the source size when the translation fits, and shrinks when it does not', () => {
    const roomy = fitText('짧다', { width: 300, height: 40 }, 20, mono);
    expect(roomy.fontSize).toBe(20);
    expect(roomy.lines).toEqual(['짧다']);

    const tight = fitText(
      '아주 긴 번역문이 들어갑니다 여러 줄로',
      { width: 120, height: 60 },
      24,
      mono,
    );
    expect(tight.overflow).toBe(false);
    expect(tight.fontSize).toBeLessThan(24);
    expect(tight.lines.length * tight.lineHeight).toBeLessThanOrEqual(60 + tight.fontSize * 0.1);
    for (const line of tight.lines) expect(mono(line, tight.fontSize)).toBeLessThanOrEqual(120.5);
  });

  it('breaks a word wider than the box and reports overflow at the minimum size', () => {
    const fitted = fitText('Donaudampfschifffahrt', { width: 30, height: 10 }, 20, mono);
    expect(fitted.overflow).toBe(true);
    expect(fitted.lines.length).toBeGreaterThan(1);
  });

  it('widens a vertical column so horizontal text has room', () => {
    const [block] = groupBlocks(result([region('縦書き', 50, 0, 20, 200, true)], true));
    const box = textBox(block!, 400, 400);
    expect(box.width).toBeGreaterThan(100);
    expect(box.x).toBeGreaterThanOrEqual(0);
  });
});

describe('background sampling', () => {
  it('takes the median ring color, ignoring glyph pixels inside the box', () => {
    const width = 40;
    const height = 30;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let index = 0; index < width * height; index++) data.set([20, 40, 200, 255], index * 4);
    // Black "glyphs" inside the box must not affect the color.
    for (let y = 10; y < 20; y++)
      for (let x = 10; x < 30; x++) data.set([0, 0, 0, 255], (y * width + x) * 4);
    expect(ringColor({ width, height, data }, { x: 10, y: 10, width: 20, height: 10 })).toEqual({
      r: 20,
      g: 40,
      b: 200,
    });
    expect(inkFor({ r: 250, g: 250, b: 240 })).toBe('#111111');
    expect(inkFor({ r: 20, g: 40, b: 120 })).toBe('#ffffff');
  });
});

/**
 * A white ellipse bubble with a dark outline on a mid-gray page, a thin dark line (a fork)
 * crossing its inside, and a dark "glyph" column in the middle.
 */
function bubbleImage() {
  const width = 200;
  const height = 200;
  const data = new Uint8ClampedArray(width * height * 4);
  const cx = 100;
  const cy = 100;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d = ((x - cx) / 80) ** 2 + ((y - cy) / 60) ** 2;
      let color = d < 0.9 ? 250 : d < 1.05 ? 20 : 140;
      if (d < 0.9 && Math.abs(x - y) <= 1) color = 30;
      if (x >= 94 && x < 106 && y >= 70 && y < 130 && y % 12 < 8) color = 10;
      data.set([color, color, color, 255], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

describe('speech bubble bounds', () => {
  const image = bubbleImage();
  const [block] = groupBlocks(result([region('縦', 94, 70, 12, 60, true)], true));

  it('grows past the source text and a thin inner line but stays inside the outline', () => {
    const { grown, widest } = bubbleBoxes(image, block!, ringColor(image, block!.box));
    for (const rect of [grown, widest!]) {
      // Every corner lies inside the ellipse.
      for (const [x, y] of [
        [rect.x, rect.y],
        [rect.x + rect.width, rect.y],
        [rect.x, rect.y + rect.height],
        [rect.x + rect.width, rect.y + rect.height],
      ]) {
        expect(((x! - 100) / 80) ** 2 + ((y! - 100) / 60) ** 2).toBeLessThan(0.9);
      }
    }
    expect(widest!.width).toBeGreaterThan(60);
    expect(grown.width).toBeGreaterThan(30);
  });

  it('shrinks or cuts a long translation rather than drawing past the bubble', () => {
    const fillText = vi.fn();
    const ctx = {
      putImageData: vi.fn(),
      fillRect: vi.fn(),
      fillText,
      strokeText: vi.fn(),
      measureText: vi.fn((text: string) => ({ width: [...text].length * 6 })),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineJoin: 'miter',
      font: '',
      textBaseline: 'alphabetic',
      textAlign: 'start',
    };
    let size = 0;
    Object.defineProperty(ctx, 'font', {
      set(value: string) {
        size = Number(/([\d.]+)px/.exec(value)?.[1] ?? 0);
      },
      get: () => `${String(size)}px sans-serif`,
    });
    ctx.measureText = vi.fn((text: string) => ({ width: [...text].length * size * 0.6 }));
    drawOverlay(ctx as never, {} as ImageData, image, {
      blocks: [block!],
      translations: new Map([[block!.id, '아주 긴 번역문 '.repeat(60)]]),
      cleaned: true,
      fontFamily: 'sans-serif',
    });
    expect(fillText).toHaveBeenCalled();
    for (const [text, x, y] of fillText.mock.calls as [string, number, number][]) {
      const half = (([...text].length * size * 0.6) as number) / 2;
      for (const px of [x - half, x + half]) {
        expect(((px - 100) / 80) ** 2 + ((y - 100) / 60) ** 2).toBeLessThan(1);
      }
    }
    const last = fillText.mock.calls.at(-1)![0] as string;
    expect(last.endsWith('…')).toBe(true);
  });
});

describe('drawOverlay', () => {
  function context() {
    return {
      putImageData: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      strokeText: vi.fn(),
      measureText: vi.fn((text: string) => ({ width: [...text].length * 6 })),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineJoin: 'miter',
      font: '',
      textBaseline: 'alphabetic',
      textAlign: 'start',
    };
  }
  const image = { width: 300, height: 100, data: new Uint8ClampedArray(300 * 100 * 4).fill(255) };
  const blocks = groupBlocks(result([region('Hello world', 10, 10, 200, 20)]));

  it('covers the source lines with the background and draws the translation', () => {
    const ctx = context();
    drawOverlay(ctx as never, {} as ImageData, image, {
      blocks,
      translations: new Map([['block-0', '안녕 세계']]),
      cleaned: false,
      fontFamily: 'sans-serif',
    });
    expect(ctx.putImageData).toHaveBeenCalledOnce();
    expect(ctx.fillRect).toHaveBeenCalled();
    expect(ctx.fillText).toHaveBeenCalledWith('안녕 세계', expect.any(Number), expect.any(Number));
  });

  it('skips the flat cover when the text was already removed', () => {
    const ctx = context();
    drawOverlay(ctx as never, {} as ImageData, image, {
      blocks,
      translations: new Map([['block-0', '안녕']]),
      cleaned: true,
      fontFamily: 'sans-serif',
    });
    expect(ctx.fillRect).not.toHaveBeenCalled();
    expect(ctx.fillText).toHaveBeenCalledOnce();
  });

  it('moves only the translation: the cover stays and a backdrop follows the text', () => {
    const ctx = context();
    const drawing = {
      blocks,
      translations: new Map([['block-0', '안녕']]),
      fontFamily: 'sans-serif',
    };
    const layouts = layoutOverlay(ctx as never, image, drawing);
    expect(layouts).toHaveLength(1);
    const [{ text }] = layouts as [(typeof layouts)[0]];
    paintOverlay(ctx as never, {} as ImageData, layouts, {
      cleaned: false,
      fontFamily: 'sans-serif',
      offsets: new Map([['block-0', { dx: 40, dy: 30 }]]),
    });
    const rects = ctx.fillRect.mock.calls as number[][];
    // First the cover at the source line, then the backdrop at the moved text.
    expect(rects[0]![0]).toBeLessThan(15);
    expect(rects.at(-1)![1]).toBeGreaterThan(text.y + 20);
    const [, x, y] = ctx.fillText.mock.calls[0] as [string, number, number];
    expect(x).toBeCloseTo(text.x + text.width / 2 + 40);
    expect(y).toBeGreaterThan(text.y + 30);
  });

  it('keeps two translations from overlapping on an open background', () => {
    const ctx = context();
    // A caption right above a list: on plain white each box would grow over the other.
    const wide = { width: 300, height: 200, data: new Uint8ClampedArray(300 * 200 * 4).fill(255) };
    const caption: OverlayBlock = {
      id: 'caption',
      orientation: 'horizontal',
      box: { x: 20, y: 20, width: 200, height: 90 },
      lineBoxes: [{ x: 40, y: 30, width: 160, height: 20 }],
      lineSize: 20,
      text: '',
    };
    const list: OverlayBlock = {
      id: 'list',
      orientation: 'horizontal',
      box: { x: 20, y: 60, width: 200, height: 120 },
      lineBoxes: [
        { x: 40, y: 80, width: 160, height: 20 },
        { x: 40, y: 104, width: 160, height: 20 },
      ],
      lineSize: 20,
      text: '',
    };
    const layouts = layoutOverlay(ctx as never, wide, {
      blocks: [caption, list],
      translations: new Map([
        ['caption', '프로그램을 작성 (어셈블리 언어 또는 C 언어) 그리고 저장하기'],
        ['list', '에디터를 사용하여 작성 MOV LW X X X MOV WF X X X VTF SS X X X GOTO X X X'],
      ]),
      fontFamily: 'sans-serif',
    });
    const [a, b] = layouts as [(typeof layouts)[0], (typeof layouts)[0]];
    const overlapX =
      Math.min(a.text.x + a.text.width, b.text.x + b.text.width) - Math.max(a.text.x, b.text.x);
    const overlapY =
      Math.min(a.text.y + a.text.height, b.text.y + b.text.height) - Math.max(a.text.y, b.text.y);
    expect(overlapX <= 0 || overlapY <= 0).toBe(true);
  });

  it('gives up the side of a box another translation occupies', () => {
    const box = { x: 0, y: 0, width: 100, height: 100 };
    expect(
      avoid(box, { x: 0, y: 60, width: 100, height: 40 }, { x: 40, y: 20, width: 20, height: 10 }),
    ).toEqual({ x: 0, y: 0, width: 100, height: 60 });
    // No side holds the source text: nothing to do.
    expect(
      avoid(box, { x: 30, y: 30, width: 40, height: 40 }, { x: 45, y: 45, width: 10, height: 10 }),
    ).toBe(box);
  });
});
