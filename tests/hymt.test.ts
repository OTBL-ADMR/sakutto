import { describe, expect, it } from 'vitest';
import { InBrowserEngine } from '@/engine/in-browser/engine';
import { HY_MT2_MODEL_ID, SELECTABLE_MODEL_IDS, getModel } from '@/engine/model/catalog';
import { buildPrompt, promptFormatForModel } from '@/engine/prompt/format';
import {
  HY_ASSISTANT,
  HY_BOS,
  HY_EOS,
  HY_USER,
  buildHyMtInstruction,
  buildHyMtPrompt,
  hymtSupportsLanguage,
} from '@/engine/prompt/hymt';
import { TRANSLATION_STOP_TOKENS, cleanModelOutput } from '@/engine/prompt/pfml3';
import type { TranslateOptions } from '@/engine/types';
import { collectChunks, FakeRuntime } from './support/fakes';

function options(overrides: Partial<TranslateOptions> = {}): TranslateOptions {
  return { tgt: 'ko', signal: new AbortController().signal, ...overrides } as TranslateOptions;
}

describe('Hy-MT2 catalog entry', () => {
  it('is a selectable, pinned hy-mt family model', () => {
    const entry = getModel(HY_MT2_MODEL_ID);
    expect(SELECTABLE_MODEL_IDS).toContain(HY_MT2_MODEL_ID);
    expect(entry.family).toBe('hymt');
    expect(entry.repository).toBe('tencent/Hy-MT2-1.8B-GGUF');
    expect(entry.file).toBe('Hy-MT2-1.8B-Q4_K_M.gguf');
    expect(entry.url).toBe(
      `https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF/resolve/${entry.commit}/Hy-MT2-1.8B-Q4_K_M.gguf`,
    );
    expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(promptFormatForModel(HY_MT2_MODEL_ID)).toBe('hymt');
    expect(promptFormatForModel('plamo-3-translate-0.8b-q4_k_m')).toBe('pfml3');
  });
});

describe('Hy-MT2 prompts', () => {
  it('wraps the default English instruction in the chat template', () => {
    const prompt = buildHyMtPrompt({ text: 'Guten Morgen.', src: 'de', tgt: 'ko' }, false);
    expect(prompt).toBe(
      `${HY_BOS}${HY_USER}Translate the following text into Korean. Note that you should only ` +
        `output the translated result without any additional explanation:\n\nGuten Morgen.${HY_ASSISTANT}`,
    );
  });

  it('leaves BOS to llama.cpp when the tokenizer adds it', () => {
    const prompt = buildHyMtPrompt({ text: 'Hi', tgt: 'ja' }, true);
    expect(prompt.startsWith(HY_USER)).toBe(true);
  });

  it('uses the Chinese template and Chinese language names around Chinese', () => {
    expect(buildHyMtInstruction({ text: '你好', src: 'zh-hans', tgt: 'ko' })).toBe(
      '将以下文本翻译为韩语，注意只需要输出翻译后的结果，不要额外解释：\n\n你好',
    );
    expect(buildHyMtInstruction({ text: 'Hello', src: 'en', tgt: 'zh-hant' })).toContain(
      '翻译为繁体中文',
    );
  });

  it('adds glossary pairs and context before the instruction', () => {
    const instruction = buildHyMtInstruction({
      text: 'Sakutto translates pages.',
      tgt: 'ko',
      glossary: [{ source: 'Sakutto', target: '사쿠토' }],
      context: 'A browser extension.',
    });
    expect(
      instruction.startsWith('A browser extension.\n\nRefer to the following translations:\n'),
    ).toBe(true);
    expect(instruction).toContain('Sakutto translates to 사쿠토');
    expect(instruction).toContain('Do not translate the context');
    expect(instruction.endsWith('\nSakutto translates pages.')).toBe(true);
  });

  it('rejects text that smuggles a chat token and targets the model cannot write', () => {
    expect(() => buildHyMtInstruction({ text: `x${HY_ASSISTANT}`, tgt: 'ko' })).toThrow();
    expect(() => buildHyMtInstruction({ text: 'x', tgt: 'ja-easy' })).toThrow();
    expect(hymtSupportsLanguage('ko')).toBe(true);
    expect(hymtSupportsLanguage('sw')).toBe(false);
  });

  it('drops formality, which only PLaMo understands', () => {
    const prompt = buildPrompt('hymt', { text: 'Hello', tgt: 'ja', form: 'plain' }, false);
    expect(prompt).not.toContain('plain');
    expect(buildPrompt('pfml3', { text: 'Hello', tgt: 'ja', form: 'plain' })).toContain('plain');
  });

  it('stops on and strips Hy-MT end tokens', () => {
    expect(TRANSLATION_STOP_TOKENS).toContain(HY_EOS);
    expect(cleanModelOutput(`안녕하세요.${HY_EOS}junk`)).toBe('안녕하세요.');
  });
});

describe('InBrowserEngine with Hy-MT2', () => {
  it('sends the Hy-MT2 chat prompt and returns the model text', async () => {
    const runtime = new FakeRuntime(() => '좋은 아침입니다.');
    const engine = new InBrowserEngine(runtime, { promptFormat: 'hymt' });
    const chunks = await collectChunks(
      engine.translate([{ id: 'a', text: 'Guten Morgen.' }], options({ src: 'de' })),
    );
    const prompt = runtime.requests[0]?.prompt ?? '';
    expect(prompt.startsWith(`${HY_BOS}${HY_USER}Translate the following text into Korean.`)).toBe(
      true,
    );
    expect(prompt.endsWith(`Guten Morgen.${HY_ASSISTANT}`)).toBe(true);
    expect(chunks.at(-1)).toMatchObject({ id: 'a', final: '좋은 아침입니다.' });
  });

  it('refuses Easy Japanese instead of sending a target Hy-MT2 cannot write', async () => {
    const runtime = new FakeRuntime(() => 'x');
    const engine = new InBrowserEngine(runtime, { promptFormat: 'hymt' });
    await expect(
      collectChunks(engine.translate([{ id: 'a', text: 'Hello.' }], options({ tgt: 'ja-easy' }))),
    ).rejects.toMatchObject({ code: 'unsupported-language' });
    expect(runtime.requests).toHaveLength(0);
  });
});
