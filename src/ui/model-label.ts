import { HIGH_QUALITY_MODEL_ID, HY_MT2_MODEL_ID, type ModelId } from '@/engine/model/catalog';
import { t } from '@/shared/i18n';

/** User-facing name of a translation model. */
export function modelLabel(id: ModelId): string {
  if (id === HY_MT2_MODEL_ID) return t('modelHyMt2');
  return id === HIGH_QUALITY_MODEL_ID ? t('modelHigh') : t('modelStandard');
}
