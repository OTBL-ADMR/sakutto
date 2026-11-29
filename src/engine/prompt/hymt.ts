import { EngineError } from '../errors';
import type { PromptInput } from './pfml3';

/**
 * Tencent Hy-MT2 prompts. The model has no system prompt and was tuned on plain-language
 * instructions wrapped in its chat template:
 *
 *   <｜hy_begin▁of▁sentence｜><｜hy_User｜>{instruction}<｜hy_Assistant｜>
 *
 * Instructions follow the templates in the Hy-MT2 model card. Language names are written
 * out in full: Chinese names in the Chinese template (used whenever Chinese is the source or
 * target, as the card's ZH<=>XX examples do) and English names otherwise.
 */

export const HY_BOS = '<｜hy_begin▁of▁sentence｜>';
export const HY_USER = '<｜hy_User｜>';
export const HY_ASSISTANT = '<｜hy_Assistant｜>';
/** `eos_token` in the tokenizer config, also closing each assistant turn in the template. */
export const HY_EOS = '<｜hy_place▁holder▁no▁2｜>';
export const HY_EOT = '<｜hy_EOT｜>';
export const HY_END = '<｜hy_end▁of▁sentence｜>';
export const HY_STOP_TOKENS: readonly string[] = [HY_EOS, HY_EOT, HY_END, HY_USER];

/** Any Hy special token; user text containing one could hijack the chat turn. */
const RESERVED = '<｜hy_';

/** Sakutto language codes Hy-MT2 lists, with the names its templates expect. */
const NAMES: Readonly<Record<string, { en: string; zh: string }>> = {
  ja: { en: 'Japanese', zh: '日语' },
  en: { en: 'English', zh: '英语' },
  'zh-hans': { en: 'Chinese', zh: '中文' },
  'zh-hant': { en: 'Traditional Chinese', zh: '繁体中文' },
  ko: { en: 'Korean', zh: '韩语' },
  ar: { en: 'Arabic', zh: '阿拉伯语' },
  bn: { en: 'Bengali', zh: '孟加拉语' },
  de: { en: 'German', zh: '德语' },
  es: { en: 'Spanish', zh: '西班牙语' },
  fa: { en: 'Persian', zh: '波斯语' },
  fr: { en: 'French', zh: '法语' },
  gu: { en: 'Gujarati', zh: '古吉拉特语' },
  he: { en: 'Hebrew', zh: '希伯来语' },
  hi: { en: 'Hindi', zh: '印地语' },
  id: { en: 'Indonesian', zh: '印尼语' },
  it: { en: 'Italian', zh: '意大利语' },
  kk: { en: 'Kazakh', zh: '哈萨克语' },
  km: { en: 'Khmer', zh: '高棉语' },
  mr: { en: 'Marathi', zh: '马拉地语' },
  ms: { en: 'Malay', zh: '马来语' },
  my: { en: 'Burmese', zh: '缅甸语' },
  nl: { en: 'Dutch', zh: '荷兰语' },
  pl: { en: 'Polish', zh: '波兰语' },
  ru: { en: 'Russian', zh: '俄语' },
  ta: { en: 'Tamil', zh: '泰米尔语' },
  te: { en: 'Telugu', zh: '泰卢固语' },
  th: { en: 'Thai', zh: '泰语' },
  tl: { en: 'Filipino', zh: '菲律宾语' },
  ur: { en: 'Urdu', zh: '乌尔都语' },
  vi: { en: 'Vietnamese', zh: '越南语' },
};

export function hymtSupportsLanguage(code: string): boolean {
  return Object.hasOwn(NAMES, code);
}

function isChinese(code: string | undefined): boolean {
  return code === 'zh-hans' || code === 'zh-hant';
}

function checked(value: string, field: string): string {
  if (value.trim().length === 0) {
    throw new EngineError('invalid-input', `${field} must not be empty.`);
  }
  if (value.includes(RESERVED)) {
    throw new EngineError('invalid-input', `${field} must not contain Hy-MT special tokens.`);
  }
  return value;
}

/** The instruction alone, without the chat template. */
export function buildHyMtInstruction(input: PromptInput): string {
  const text = checked(input.text, 'text');
  const name = NAMES[input.tgt];
  if (!name) {
    throw new EngineError('unsupported-language', 'Hy-MT2 does not support the target language.');
  }
  const chinese = isChinese(input.tgt) || isChinese(input.src);
  const parts: string[] = [];

  if (input.context && input.context.trim().length > 0) {
    parts.push(checked(input.context, 'context'));
  }
  const glossary = (input.glossary ?? []).filter(
    (entry) => !entry.source.includes(RESERVED) && !entry.target.includes(RESERVED),
  );
  if (glossary.length > 0) {
    const pairs = glossary.map((entry) =>
      chinese
        ? `${entry.source} 翻译成 ${entry.target}`
        : `${entry.source} translates to ${entry.target}`,
    );
    parts.push(
      (chinese ? '参考下面的翻译：\n' : 'Refer to the following translations:\n') +
        pairs.join('\n'),
    );
  }

  const hasContext = Boolean(input.context && input.context.trim().length > 0);
  if (chinese) {
    parts.push(
      hasContext
        ? `参考上面的信息，把下面的文本翻译成${name.zh}，注意不需要翻译上文，也不要额外解释：\n${text}`
        : `将以下文本翻译为${name.zh}，注意只需要输出翻译后的结果，不要额外解释：\n\n${text}`,
    );
  } else {
    parts.push(
      hasContext
        ? `Using the information above as context, translate the following text into ${name.en}. ` +
            `Do not translate the context and do not add any explanation:\n${text}`
        : `Translate the following text into ${name.en}. Note that you should only output the ` +
            `translated result without any additional explanation:\n\n${text}`,
    );
  }
  return parts.join('\n\n');
}

/**
 * Full completion prompt. `addsBos` is the runtime's own tokenizer setting: when llama.cpp
 * already prepends BOS, writing it here too would put two BOS tokens in front of the turn.
 */
export function buildHyMtPrompt(input: PromptInput, addsBos: boolean): string {
  return `${addsBos ? '' : HY_BOS}${HY_USER}${buildHyMtInstruction(input)}${HY_ASSISTANT}`;
}
