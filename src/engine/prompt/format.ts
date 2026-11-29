import { getModel, type ModelId } from '../model/catalog';
import { buildHyMtPrompt } from './hymt';
import { buildTranslationPrompt, type PromptInput } from './pfml3';

/** How a model expects its translation request to be written. */
export type PromptFormat = 'pfml3' | 'hymt';

export function promptFormatForModel(modelId: ModelId): PromptFormat {
  return getModel(modelId).family === 'hymt' ? 'hymt' : 'pfml3';
}

/**
 * Builds the completion prompt for a format. `addsBos` matters only to Hy-MT, whose chat
 * template starts with BOS; PFML3 always relies on llama.cpp to prepend it.
 */
export function buildPrompt(format: PromptFormat, input: PromptInput, addsBos = false): string {
  if (format === 'hymt') {
    // Hy-MT2 has no formality control and no Easy Japanese target.
    const rest: PromptInput = { ...input };
    delete rest.form;
    return buildHyMtPrompt(rest, addsBos);
  }
  return buildTranslationPrompt(input);
}
