import { EngineError } from '../errors';
import type { PromptInput } from './pfml3';

/**
 * A plain translation instruction for general chat models behind a local OpenAI-compatible
 * server (`/v1/chat/completions`): Gemma, Qwen, Llama and the like. The server applies the
 * model's own chat template, so this is only the user message.
 */

const EASY_JAPANESE =
  'Easy Japanese (yasashii nihongo: everyday words, short sentences, no difficult kanji)';

const displayNames = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' });
  } catch {
    return null;
  }
})();

/** English name of a Sakutto language code, e.g. ko → Korean, zh-hant → Traditional Chinese. */
export function chatLanguageName(code: string): string {
  if (code === 'ja-easy') return EASY_JAPANESE;
  const tag = code
    .split('-')
    .map((part, index) => (index === 0 ? part : part[0]!.toUpperCase() + part.slice(1)))
    .join('-');
  try {
    return displayNames?.of(tag) ?? code;
  } catch {
    return code;
  }
}

export function buildChatInstruction(input: PromptInput): string {
  if (input.text.trim().length === 0) {
    throw new EngineError('invalid-input', 'text must not be empty.');
  }
  const target = chatLanguageName(input.tgt);
  const parts: string[] = [];
  if (input.context && input.context.trim().length > 0) {
    parts.push(`Context from the same page (do not translate it):\n${input.context.trim()}`);
  }
  if (input.glossary && input.glossary.length > 0) {
    parts.push(
      'Use these translations for the following terms:\n' +
        input.glossary.map((entry) => `- ${entry.source} → ${entry.target}`).join('\n'),
    );
  }
  const from = input.src ? ` from ${chatLanguageName(input.src)}` : '';
  const style =
    input.form === 'polite'
      ? ' Use polite Japanese (desu/masu).'
      : input.form === 'plain'
        ? ' Use plain Japanese (da/dearu).'
        : '';
  parts.push(
    `Translate the following text${from} into ${target}.${style} Keep the line breaks. ` +
      `Output only the translation, with no explanation, notes or quotation marks.\n\n${input.text}`,
  );
  return parts.join('\n\n');
}
