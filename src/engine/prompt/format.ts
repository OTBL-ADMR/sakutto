import { getModel, type ModelId } from '../model/catalog';
import { buildChatInstruction } from './chat';
import { buildHyMtPrompt } from './hymt';
import { buildTranslationPrompt, type PromptInput } from './pfml3';

/**
 * How a model expects its translation request to be written. `chat` is the plain instruction
 * sent as a chat message to a local server's general model.
 */
export type PromptFormat = 'pfml3' | 'hymt' | 'chat';

export function promptFormatForModel(modelId: ModelId): PromptFormat {
  return getModel(modelId).family === 'hymt' ? 'hymt' : 'pfml3';
}

/**
 * Builds the completion prompt for a format. `addsBos` matters only to Hy-MT, whose chat
 * template starts with BOS; PFML3 always relies on llama.cpp to prepend it.
 */
export function buildPrompt(format: PromptFormat, input: PromptInput, addsBos = false): string {
  if (format === 'chat') return buildChatInstruction(input);
  if (format === 'hymt') {
    // Hy-MT2 has no formality control and no Easy Japanese target.
    const rest: PromptInput = { ...input };
    delete rest.form;
    return buildHyMtPrompt(rest, addsBos);
  }
  return buildTranslationPrompt(input);
}
