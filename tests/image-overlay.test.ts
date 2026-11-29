import { describe, expect, it, vi } from 'vitest';
import {
  drawOverlay,
  fitText,
  groupBlocks,
  inkFor,
  joinLines,
  ringColor,
  textBox,
  type MeasureText,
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
    expect(roomy.fontSize).toBeCloseTo(21, 0);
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
});
