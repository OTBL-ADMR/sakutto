import { DEFAULT_MODEL_ID, type ModelId } from '@/engine/model/catalog';
import { normalizeSelectedModelId } from '@/engine/model/selection';
import { DEFAULT_OCR_TIER, isOcrTier, type OcrTier } from '@/engine/ocr/catalog';
import { isInpaintChoice, type InpaintChoice } from '@/engine/inpaint/catalog';
import type { GlossaryEntry } from '@/engine/types';
import {
  DEFAULT_LOCAL_SERVER_PARALLEL,
  DEFAULT_LOCAL_SERVER_TIMEOUT_MS,
  DEFAULT_LOCAL_SERVER_URL,
  DEFAULT_INPAINT_SERVER_URL,
  inpaintServerOrigin,
  normalizeApiKey,
  normalizeModelName,
  normalizeParallel,
  normalizeServerUrl,
  normalizeTimeoutMs,
} from '@/engine/local-server/url';
import type { EngineSource } from './engine-status';
import { normalizeCaptionCustomHosts } from '@/captions/custom-hosts';
import { normalizeGlossary } from './glossary';
import {
  DEFAULT_TARGET_LANGUAGE,
  canonicalChromeLanguage,
  canonicalLanguage,
  isChromeOnlyLanguage,
  isTargetLanguage,
  resolveTargetLanguage,
  type TargetLanguage,
} from './languages';
import { isRecord } from './object';
import {
  defaultShortcutEnabled,
  normalizeShortcutEnabled,
  type ShortcutEnabled,
} from './shortcuts';

/** How Sakutto writes requests for a local server; see `Settings.localServerProtocol`. */
export type LocalServerProtocol = 'pfml3' | 'chat';

export const SETTINGS_SCHEMA_VERSION = 1;

/**
 * How line breaks in pasted/selected plain text are reflected in the translation. `wider`
 * formats the translation like `keep` and adds break marks on the typed page's source box.
 */
export const PLAIN_TEXT_LINE_BREAK_MODES = ['none', 'keep', 'blank', 'wider'] as const;
export type PlainTextLineBreakMode = (typeof PLAIN_TEXT_LINE_BREAK_MODES)[number];

/** Normalizes a stored value; anything unrecognised keeps the historical default. */
export function normalizePlainTextLineBreaks(value: unknown): PlainTextLineBreakMode {
  return value === 'keep' || value === 'blank' || value === 'wider' ? value : 'none';
}

/**
 * How a finished page translation appears. `sentence` (the default) writes each finished
 * sentence as it is decoded and settles the block once at the end; `smooth` keeps a block's
 * source until its translation is finished and swaps it once; `stream` writes the text as it
 * is decoded.
 */
export const TRANSLATION_REVEALS = ['sentence', 'smooth', 'stream'] as const;
export type TranslationReveal = (typeof TRANSLATION_REVEALS)[number];

/** Normalizes a stored value; anything unrecognised gets the default. */
export function normalizeTranslationReveal(value: unknown): TranslationReveal {
  return value === 'smooth' || value === 'stream' || value === 'sentence' ? value : 'sentence';
}

export const VIDEO_CAPTION_SIZE_MIN = 50;
export const VIDEO_CAPTION_SIZE_MAX = 150;
export const VIDEO_CAPTION_SIZE_DEFAULT = 80;

export function normalizeVideoCaptionSize(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return VIDEO_CAPTION_SIZE_DEFAULT;
  return Math.round(Math.min(VIDEO_CAPTION_SIZE_MAX, Math.max(VIDEO_CAPTION_SIZE_MIN, n)));
}

/** Percent of the current text size for in-page translation popups. */
export const TRANSLATION_POPUP_SIZE_MIN = 80;
export const TRANSLATION_POPUP_SIZE_MAX = 200;
export const TRANSLATION_POPUP_SIZE_DEFAULT = 100;

export function normalizeTranslationPopupSize(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return TRANSLATION_POPUP_SIZE_DEFAULT;
  return Math.round(Math.min(TRANSLATION_POPUP_SIZE_MAX, Math.max(TRANSLATION_POPUP_SIZE_MIN, n)));
}

/**
 * Chosen selection-popup width in em at 100% text scale. `0` keeps the default
 * `width: max-content` behaviour. Storing em rather than px makes a saved width grow and
 * shrink with `translationPopupSize`, and the CSS max-width keeps it inside the viewport.
 */
export const TRANSLATION_POPUP_WIDTH_AUTO = 0;
export const TRANSLATION_POPUP_WIDTH_MIN_EM = 14;

export function normalizeTranslationPopupWidth(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= TRANSLATION_POPUP_WIDTH_AUTO) {
    return TRANSLATION_POPUP_WIDTH_AUTO;
  }
  return Math.round(Math.max(TRANSLATION_POPUP_WIDTH_MIN_EM, n) * 100) / 100;
}

/** Player families that remember their own caption overlay spot. */
export const VIDEO_CAPTION_POSITION_SITES = ['youtube', 'x', 'other'] as const;
export type VideoCaptionPositionSite = (typeof VIDEO_CAPTION_POSITION_SITES)[number];
/** Centre of the overlay as a percent of the player box. */
export type VideoCaptionPosition = { x: number; y: number };
export type VideoCaptionPositions = Partial<Record<VideoCaptionPositionSite, VideoCaptionPosition>>;

export function normalizeVideoCaptionPosition(value: unknown): VideoCaptionPosition | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.x !== 'number' || typeof value.y !== 'number') return undefined;
  if (!Number.isFinite(value.x) || !Number.isFinite(value.y)) return undefined;
  return {
    x: Math.round(Math.min(100, Math.max(0, value.x)) * 10) / 10,
    y: Math.round(Math.min(100, Math.max(0, value.y)) * 10) / 10,
  };
}

export function normalizeVideoCaptionPositions(value: unknown): VideoCaptionPositions {
  if (!isRecord(value)) return {};
  const next: VideoCaptionPositions = {};
  for (const site of VIDEO_CAPTION_POSITION_SITES) {
    const point = normalizeVideoCaptionPosition(value[site]);
    if (point) next[site] = point;
  }
  return next;
}

/** Date the bundled PLaMo Community License text was copied into this repository. */
export const PLAMO_LICENSE_VERSION = '2026-11-05';

/**
 * Version of the consent notice — the explanation shown beside the agree button — not of
 * the license text itself.
 *
 * It is stored in the same record as the license version because the two answer different
 * questions. `PLAMO_LICENSE_VERSION` says which legal text the user agreed to.
 * `PLAMO_NOTICE_VERSION` says which explanation of the terms they read before agreeing. A
 * user who agreed to the older, denser commercial summary has technically accepted the same
 * license, but they have not seen the clearer three-part one, so the record has to be able to
 * say "this agreement predates the clearer notice" without invalidating the license itself.
 */
export const PLAMO_NOTICE_VERSION = '2026-11-06';

export type Formality = 'polite' | 'plain';
export type DisplayMode = 'replace' | 'bilingual';
export type TierPreference = 'auto' | 'g' | 'c8' | 'c4' | 'c1';
export type TranslationPace = 'fast' | 'quality';
export type IdleMinutes = 0 | 1 | 5 | 15;
export const COMPOSE_PLACEMENTS = ['above', 'below', 'corner', 'free'] as const;
export type ComposePlacement = (typeof COMPOSE_PLACEMENTS)[number];
export type ComposeFreePoint = { x: number; y: number };

/** Source-language rules the Gmail and Outlook banners share across messages. */
export interface GmailTranslateLanguages {
  auto: string[];
  never: string[];
}

function canonicalGmailLanguage(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return canonicalLanguage(value) ?? canonicalChromeLanguage(value);
}

/**
 * Reads a stored list of source languages. Duplicates and unsupported tags are dropped so
 * a menu toggle only has to compare canonical codes.
 */
export function normalizeGmailLanguageList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const languages: string[] = [];
  for (const entry of value) {
    const language = canonicalGmailLanguage(entry);
    if (language !== null && !languages.includes(language)) languages.push(language);
  }
  return languages;
}

/** Never wins when a broken or hand-edited record has the same language in both lists. */
export function normalizeGmailTranslateLanguages(value: unknown): GmailTranslateLanguages {
  if (!isRecord(value)) return { auto: [], never: [] };
  const never = normalizeGmailLanguageList(value.gmailNeverTranslateLangs);
  const auto = normalizeGmailLanguageList(value.gmailAutoTranslateLangs).filter(
    (language) => !never.includes(language),
  );
  return { auto, never };
}

export function isGmailAutoTranslateLanguage(
  language: string | null | undefined,
  autoLanguages: readonly string[],
): boolean {
  const canonical = canonicalGmailLanguage(language);
  return canonical !== null && autoLanguages.includes(canonical);
}

export function isGmailNeverTranslateLanguage(
  language: string | null | undefined,
  neverLanguages: readonly string[],
): boolean {
  const canonical = canonicalGmailLanguage(language);
  return canonical !== null && neverLanguages.includes(canonical);
}

export function gmailTranslateLanguagePreference(
  language: string | null | undefined,
  languages: { auto: readonly string[]; never: readonly string[] },
): 'auto' | 'never' | null {
  if (isGmailNeverTranslateLanguage(language, languages.never)) return 'never';
  if (isGmailAutoTranslateLanguage(language, languages.auto)) return 'auto';
  return null;
}

/**
 * Turns "Always translate this language" on or off. A language can be in the auto list or
 * the never list, never both, so enabling one side removes the other.
 */
export function toggleGmailAutoTranslateLanguage(
  language: string | null | undefined,
  languages: { auto: readonly string[]; never: readonly string[] },
): GmailTranslateLanguages {
  const canonical = canonicalGmailLanguage(language);
  const auto = [...languages.auto];
  const never = [...languages.never];
  if (canonical === null) return { auto, never };
  const index = auto.indexOf(canonical);
  if (index >= 0) auto.splice(index, 1);
  else auto.push(canonical);
  return {
    auto,
    never: never.filter((entry) => entry !== canonical),
  };
}

/** Turns "Never translate this language" on or off, clearing the auto rule for it. */
export function toggleGmailNeverTranslateLanguage(
  language: string | null | undefined,
  languages: { auto: readonly string[]; never: readonly string[] },
): GmailTranslateLanguages {
  const canonical = canonicalGmailLanguage(language);
  const auto = [...languages.auto];
  const never = [...languages.never];
  if (canonical === null) return { auto, never };
  const index = never.indexOf(canonical);
  if (index >= 0) never.splice(index, 1);
  else never.push(canonical);
  return {
    auto: auto.filter((entry) => entry !== canonical),
    never,
  };
}

/** Removes a language from whichever list it is in. */
export function removeGmailTranslateLanguage(
  language: string | null | undefined,
  languages: { auto: readonly string[]; never: readonly string[] },
): GmailTranslateLanguages {
  const canonical = canonicalGmailLanguage(language);
  if (canonical === null) return { auto: [...languages.auto], never: [...languages.never] };
  return {
    auto: languages.auto.filter((entry) => entry !== canonical),
    never: languages.never.filter((entry) => entry !== canonical),
  };
}

export interface LicenseConsent {
  license: 'plamo-community';
  version: typeof PLAMO_LICENSE_VERSION;
  /**
   * Which onboarding notice was on screen when the button was pressed. `legacy` for a record
   * written before this field existed; see `LEGACY_NOTICE_VERSION`.
   */
  notice: string;
  acceptedAt: string;
  /**
   * True when the onboarding click happened with the age notice on screen. It records that
   * the notice was shown, not that a guardian was asked or that the user's age was checked.
   */
  ageNoticeShown: true;
}

export interface Settings {
  schemaVersion: number;
  targetLanguage: TargetLanguage;
  form: Formality;
  display: DisplayMode;
  /** Percent text size for hover, selection, status, and compose translation popups. */
  translationPopupSize: number;
  /** Chosen selection-popup width in em at 100% scale; `0` means automatic width. */
  translationPopupWidth: number;
  /** Width of the anchored image-translation popup, in em at 100% scale. */
  imagePopupWidth: number;
  /**
   * How line breaks in typed, selected, or pasted plain text appear in the translation.
   * `none` keeps the historical joined-paragraph output; `wider` formats the translation
   * like `keep` and additionally marks each break in the typed page's source box.
   */
  plainTextLineBreaks: PlainTextLineBreakMode;
  translationReveal: TranslationReveal;
  consent: LicenseConsent | null;
  highQualityDismissed: boolean;
  /**
   * Kept so stored profiles still load. The popup no longer offers a move to a
   * shared folder; Settings is the only place to opt in.
   */
  sharedFolderOfferDismissed: boolean;
  glossary: GlossaryEntry[];
  idleMinutes: IdleMinutes;
  tier: TierPreference;
  pace: TranslationPace;
  /** False hides the あA button on message boxes. The shortcut and context menu stay. */
  composeIcon: boolean;
  /**
   * Per-command on/off in Sakutto. Unchecking disables the browser command. Clearing a key
   * in the browser's editor also stops it until another key is assigned.
   */
  shortcutsEnabled: ShortcutEnabled;
  /**
   * When set, compose translation always uses this target. `null` keeps the heuristic:
   * Japanese drafts go to the other side of the pair, everything else to the page target.
   */
  composeTargetLanguage: TargetLanguage | null;
  /** One shortcut press translates and replaces, skipping the preview confirmation. */
  composeInstantReplace: boolean;
  /** Where the compose preview bar sits. Sites may override this from the bar menu. */
  composePlacement: ComposePlacement;
  /** Which PLaMo GGUF the engine should load. Survives service-worker and offscreen restarts. */
  selectedModelId: ModelId;
  /** PP-OCRv6 detector/recognizer pair used by scanned PDF and image translation. */
  selectedOcrTier: OcrTier;
  /** Draw image translations over the recognized text, not only in the popup. */
  imageInPlace: boolean;
  /** Model that erases recognized text under in-place translations; `off` uses a flat cover. */
  imageInpaint: InpaintChoice;
  /** Origin of the loopback text-removal server used when `imageInpaint` is `server`. */
  imageInpaintServerUrl: string;
  /**
   * Where PLaMo requests run. `in-browser` is the packaged wllama engine. `local-server` is
   * an OpenAI-compatible process the user started (mlx_lm.server, LM Studio, …).
   */
  engineSource: EngineSource;
  localServerUrl: string;
  localServerModel: string;
  localServerApiKey: string;
  localServerTimeoutMs: number;
  /** False keeps non-loopback URLs from receiving page text. */
  localServerAllowRemote: boolean;
  /** How many completions the local server may run at once. */
  localServerParallel: number;
  /** Set after the reader accepts the experimental-engine warning once. */
  localServerExperimentalAck: boolean;
  /**
   * How requests are written for the local server. `pfml3` sends PLaMo's raw prompt to
   * /v1/completions; `chat` sends a plain translation instruction to /v1/chat/completions,
   * for general chat models (Gemma, Qwen, …) the server already runs.
   */
  localServerProtocol: LocalServerProtocol;
  /**
   * Image translation asks the local server's vision model (chat protocol, mmproj loaded) for
   * block boxes and translations, and snaps the boxes onto the OCR detector's text regions.
   */
  imageVlm: boolean;
  /**
   * With `imageVlm`: the model also returns each block's source text and OCR reads the lines,
   * so translations are placed by matching text rather than trusting the model's boxes.
   * Slower (longer reply, full OCR) but placement no longer depends on the model's geometry.
   */
  imageVlmMatchSource: boolean;
  /**
   * When true, captions on the current page are translated on the device after the
   * content script is present. Off by default: this is the first slice (YouTube
   * on-demand tracks and HTML5 `textTracks`).
   */
  translateVideoCaptions: boolean;
  /** How translated captions are shown over the player. */
  videoCaptionDisplay: DisplayMode;
  /**
   * Percent of the auto caption size (native or ~5% of player height). 80 is a bit
   * smaller than the previous fixed size; 100 matches native.
   */
  videoCaptionSize: number;
  /**
   * When true, a small hide-original control appears on the player after mouse
   * movement (then auto-hides). Off: use this page or the popup instead.
   */
  videoCaptionOriginalToggle: boolean;
  /**
   * Per-site overlay centre, in percent of the player. Missing keys keep the
   * default bottom-centre placement. YouTube and X are stored separately.
   */
  videoCaptionPositions: VideoCaptionPositions;
  /** Extra hosts that run the generic HTML5 caption adapter. YouTube and X stay built-in. */
  captionCustomHosts: string[];
  /**
   * When true, an opened Gmail or Outlook message whose body is not in the target language
   * gets a small translate banner. The message body is translated only after the reader
   * clicks.
   */
  gmailTranslateBanner: boolean;
  /** Source languages the mail banner translates without offering first. */
  gmailAutoTranslateLangs: string[];
  /** Source languages the mail banner leaves alone. */
  gmailNeverTranslateLangs: string[];
}

export type SettingsPatch = Partial<
  Pick<
    Settings,
    | 'targetLanguage'
    | 'form'
    | 'display'
    | 'translationPopupSize'
    | 'translationPopupWidth'
    | 'imagePopupWidth'
    | 'plainTextLineBreaks'
    | 'translationReveal'
    | 'consent'
    | 'highQualityDismissed'
    | 'sharedFolderOfferDismissed'
    | 'glossary'
    | 'idleMinutes'
    | 'tier'
    | 'pace'
    | 'composeIcon'
    | 'composeTargetLanguage'
    | 'composeInstantReplace'
    | 'composePlacement'
    | 'selectedModelId'
    | 'selectedOcrTier'
    | 'imageInPlace'
    | 'imageInpaint'
    | 'imageInpaintServerUrl'
    | 'engineSource'
    | 'localServerUrl'
    | 'localServerModel'
    | 'localServerApiKey'
    | 'localServerTimeoutMs'
    | 'localServerAllowRemote'
    | 'localServerParallel'
    | 'localServerExperimentalAck'
    | 'localServerProtocol'
    | 'imageVlm'
    | 'imageVlmMatchSource'
    | 'translateVideoCaptions'
    | 'videoCaptionDisplay'
    | 'videoCaptionSize'
    | 'videoCaptionOriginalToggle'
    | 'videoCaptionPositions'
    | 'captionCustomHosts'
    | 'gmailTranslateBanner'
    | 'gmailAutoTranslateLangs'
    | 'gmailNeverTranslateLangs'
  >
> & {
  shortcutsEnabled?: Partial<ShortcutEnabled>;
};

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  schemaVersion: SETTINGS_SCHEMA_VERSION,
  targetLanguage: DEFAULT_TARGET_LANGUAGE,
  form: 'polite',
  display: 'replace',
  translationPopupSize: TRANSLATION_POPUP_SIZE_DEFAULT,
  translationPopupWidth: TRANSLATION_POPUP_WIDTH_AUTO,
  imagePopupWidth: TRANSLATION_POPUP_WIDTH_AUTO,
  plainTextLineBreaks: 'none',
  translationReveal: 'sentence',
  consent: null,
  highQualityDismissed: false,
  sharedFolderOfferDismissed: false,
  glossary: [],
  idleMinutes: 5,
  tier: 'auto',
  pace: 'quality',
  composeIcon: true,
  shortcutsEnabled: defaultShortcutEnabled(),
  composeTargetLanguage: null,
  composeInstantReplace: false,
  composePlacement: 'above',
  selectedModelId: DEFAULT_MODEL_ID,
  selectedOcrTier: DEFAULT_OCR_TIER,
  imageInPlace: false,
  imageInpaint: 'off',
  imageInpaintServerUrl: DEFAULT_INPAINT_SERVER_URL,
  engineSource: 'in-browser',
  localServerUrl: DEFAULT_LOCAL_SERVER_URL,
  localServerModel: '',
  localServerApiKey: '',
  localServerTimeoutMs: DEFAULT_LOCAL_SERVER_TIMEOUT_MS,
  localServerAllowRemote: false,
  localServerParallel: DEFAULT_LOCAL_SERVER_PARALLEL,
  localServerProtocol: 'pfml3',
  imageVlm: false,
  imageVlmMatchSource: false,
  localServerExperimentalAck: false,
  translateVideoCaptions: false,
  videoCaptionDisplay: 'bilingual',
  videoCaptionSize: VIDEO_CAPTION_SIZE_DEFAULT,
  videoCaptionOriginalToggle: true,
  videoCaptionPositions: {},
  captionCustomHosts: [],
  gmailTranslateBanner: true,
  gmailAutoTranslateLangs: [],
  gmailNeverTranslateLangs: [],
});

export function createDefaultSettings(uiLanguage: string): Settings {
  return {
    ...DEFAULT_SETTINGS,
    glossary: [],
    shortcutsEnabled: defaultShortcutEnabled(),
    targetLanguage: resolveTargetLanguage(uiLanguage),
  };
}

export function isTranslationPace(value: unknown): value is TranslationPace {
  return value === 'fast' || value === 'quality';
}

export function isTierPreference(value: unknown): value is TierPreference {
  return value === 'auto' || value === 'g' || value === 'c8' || value === 'c4' || value === 'c1';
}

export function isIdleMinutes(value: unknown): value is IdleMinutes {
  return value === 0 || value === 1 || value === 5 || value === 15;
}

export function normalizeSettings(value: unknown, uiLanguage: string): Settings {
  const defaults = createDefaultSettings(uiLanguage);
  if (!isRecord(value) || value.schemaVersion !== SETTINGS_SCHEMA_VERSION) return defaults;

  const gmailLanguages = normalizeGmailTranslateLanguages(value);
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    targetLanguage: isTargetLanguage(value.targetLanguage)
      ? value.targetLanguage
      : defaults.targetLanguage,
    form: value.form === 'plain' ? 'plain' : 'polite',
    display: value.display === 'bilingual' ? 'bilingual' : 'replace',
    translationPopupSize: normalizeTranslationPopupSize(value.translationPopupSize),
    translationPopupWidth: normalizeTranslationPopupWidth(value.translationPopupWidth),
    imagePopupWidth: normalizeTranslationPopupWidth(value.imagePopupWidth),
    plainTextLineBreaks: normalizePlainTextLineBreaks(value.plainTextLineBreaks),
    translationReveal: normalizeTranslationReveal(value.translationReveal),
    consent: normalizeConsent(value.consent),
    highQualityDismissed: value.highQualityDismissed === true,
    sharedFolderOfferDismissed: value.sharedFolderOfferDismissed === true,
    glossary: normalizeGlossary(value.glossary),
    idleMinutes: isIdleMinutes(value.idleMinutes) ? value.idleMinutes : defaults.idleMinutes,
    tier: isTierPreference(value.tier) ? value.tier : defaults.tier,
    pace: isTranslationPace(value.pace) ? value.pace : defaults.pace,
    composeIcon: value.composeIcon !== false,
    shortcutsEnabled: normalizeShortcutEnabled(value.shortcutsEnabled),
    composeTargetLanguage: normalizeComposeTarget(value.composeTargetLanguage),
    composeInstantReplace: value.composeInstantReplace === true,
    composePlacement: isComposePlacement(value.composePlacement) ? value.composePlacement : 'above',
    selectedModelId: normalizeSelectedModelId(value.selectedModelId),
    selectedOcrTier: isOcrTier(value.selectedOcrTier) ? value.selectedOcrTier : DEFAULT_OCR_TIER,
    imageInPlace: value.imageInPlace === true,
    imageInpaint: isInpaintChoice(value.imageInpaint) ? value.imageInpaint : 'off',
    imageInpaintServerUrl:
      (typeof value.imageInpaintServerUrl === 'string'
        ? inpaintServerOrigin(value.imageInpaintServerUrl)
        : null) ?? DEFAULT_INPAINT_SERVER_URL,
    engineSource: isEngineSource(value.engineSource) ? value.engineSource : 'in-browser',
    localServerUrl: normalizeServerUrl(
      typeof value.localServerUrl === 'string' ? value.localServerUrl : DEFAULT_LOCAL_SERVER_URL,
    ),
    localServerModel: normalizeModelName(value.localServerModel),
    localServerApiKey: normalizeApiKey(value.localServerApiKey),
    localServerTimeoutMs: normalizeTimeoutMs(value.localServerTimeoutMs),
    localServerAllowRemote: value.localServerAllowRemote === true,
    localServerParallel: normalizeParallel(value.localServerParallel),
    localServerExperimentalAck: value.localServerExperimentalAck === true,
    localServerProtocol: value.localServerProtocol === 'chat' ? 'chat' : 'pfml3',
    imageVlm: value.imageVlm === true,
    imageVlmMatchSource: value.imageVlmMatchSource === true,
    translateVideoCaptions: value.translateVideoCaptions === true,
    videoCaptionDisplay: value.videoCaptionDisplay === 'replace' ? 'replace' : 'bilingual',
    videoCaptionSize: normalizeVideoCaptionSize(value.videoCaptionSize),
    videoCaptionOriginalToggle: value.videoCaptionOriginalToggle !== false,
    videoCaptionPositions: normalizeVideoCaptionPositions(value.videoCaptionPositions),
    captionCustomHosts: normalizeCaptionCustomHosts(value.captionCustomHosts),
    gmailTranslateBanner: value.gmailTranslateBanner !== false,
    gmailAutoTranslateLangs: gmailLanguages.auto,
    gmailNeverTranslateLangs: gmailLanguages.never,
  };
}

export function isEngineSource(value: unknown): value is EngineSource {
  return value === 'in-browser' || value === 'local-server';
}

export function isComposePlacement(value: unknown): value is ComposePlacement {
  return value === 'above' || value === 'below' || value === 'corner' || value === 'free';
}

export function normalizeComposeFreePoint(value: unknown): ComposeFreePoint | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.x !== 'number' || typeof value.y !== 'number') return undefined;
  if (!Number.isFinite(value.x) || !Number.isFinite(value.y)) return undefined;
  return { x: value.x, y: value.y };
}

function normalizeComposeTarget(value: unknown): TargetLanguage | null {
  if (!isTargetLanguage(value) || isChromeOnlyLanguage(value)) return null;
  return value;
}

function isAcceptedAt(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value);
}

/**
 * Reads a stored consent record.
 *
 * Three shapes exist in the wild:
 *
 * 1. `licenses/` text plus the current notice — the record this build writes.
 * 2. The same license with an earlier notice, or with no notice field at all. These are
 *    kept, because the license text really was agreed to and dropping the record would send
 *    every existing user back through onboarding. They are marked with the notice version
 *    they were written under, so the UI can show the clearer explanation once.
 * 3. Records written before the age notice was renamed, which stored `guardian: true` from
 *    the same click. They describe the same license text, so they keep counting; the
 *    rewritten record stores only that the notice was shown, never that a guardian agreed.
 */
function normalizeConsent(value: unknown): LicenseConsent | null {
  if (!isRecord(value)) return null;
  if (value.license !== 'plamo-community') return null;
  if (value.version !== PLAMO_LICENSE_VERSION) return null;
  if (value.ageNoticeShown !== true && value.guardian !== true) return null;
  if (!isAcceptedAt(value.acceptedAt)) return null;
  return {
    license: 'plamo-community',
    version: PLAMO_LICENSE_VERSION,
    notice: isNoticeVersion(value.notice) ? value.notice : LEGACY_NOTICE_VERSION,
    acceptedAt: value.acceptedAt,
    ageNoticeShown: true,
  };
}

/**
 * A user who agreed before the clearer commercial summary has a valid license record but has
 * never seen the new explanation. Showing it once more must not throw away the model file, so
 * this asks for the overlay rather than a fresh download.
 */
export function needsLicenseReconsent(settings: { consent: unknown } | null | undefined): boolean {
  const consent = settings === null || settings === undefined ? null : settings.consent;
  if (!isRecord(consent)) return false;
  return !isNoticeVersion(consent.notice);
}

/** A notice version string this build recognises. */
export function isNoticeVersion(value: unknown): value is typeof PLAMO_NOTICE_VERSION {
  return value === PLAMO_NOTICE_VERSION;
}

/**
 * The notice version assigned to a record that predates the field. It is not a real version
 * and never matches `PLAMO_NOTICE_VERSION`, which is what makes `needsLicenseReconsent` true
 * for those records exactly once.
 */
export const LEGACY_NOTICE_VERSION = 'legacy';
