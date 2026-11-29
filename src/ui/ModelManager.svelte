<script lang="ts">
  import { onMount } from 'svelte';
  import { browser } from 'wxt/browser';
  import { SELECTABLE_MODEL_IDS, getModel, type ModelId } from '@/engine/model/catalog';
  import {
    DEFAULT_OCR_TIER,
    OCR_ASSET_BUNDLES,
    OCR_TIER_CATALOG,
    SELECTABLE_OCR_TIERS,
    type OcrAssetId,
    type OcrTier,
  } from '@/engine/ocr/catalog';
  import {
    INPAINT_CATALOG,
    INPAINT_CHOICES,
    INPAINT_MODEL_IDS,
    type InpaintChoice,
  } from '@/engine/inpaint/catalog';
  import type { AssetStatus } from '@/engine/model/asset';
  import { FOLDER_PERMISSION_ERROR } from '@/engine/model/folder-permission';
  import {
    canDeleteBrowserCopy,
    folderRecordsModel,
    sharedFolderNeedsPermission,
    sharedFolderStorageActive,
    shouldOfferRecordedFolderModel,
    type SharedFolderStatus,
  } from '@/engine/model/folder-status';
  import { SHARED_FOLDER_CHANGED_EVENT } from '@/engine/model/folder-offer';
  import { isFolderStorageRefreshedMessage } from '@/shared/folder-grant-messages';
  import { isModelIntegrityError } from '@/engine/model/manager';
  import { ensureStoredFolderPermission } from '@/engine/model/shared-folder';
  import { modelCanTranslate, type ModelStatus } from '@/shared/engine-status';
  import { hasLicenseConsent } from '@/shared/agreement';
  import { openOrFocusExtensionTab } from '@/shared/extension-tabs';
  import { integrityMessageKey, t } from '@/shared/i18n';
  import {
    isModelProgressMessage,
    requestEngineStatus,
    requestModelCancel,
    requestModelDelete,
    requestModelFolderDeleteOpfs,
    requestModelDownload,
    requestModelFolderReload,
    requestModelAttach,
    requestModelUse,
    isOcrProgressMessage,
    requestOcrCancel,
    requestOcrDelete,
    requestOcrDownload,
    requestOcrInspect,
  } from '@/shared/messages';
  import { loadSettings, saveSettings } from '@/shared/storage';
  import { DEFAULT_INPAINT_SERVER_URL, inpaintServerOrigin } from '@/engine/local-server/url';
  import { requestServerPermission } from '@/engine/local-server/permissions';
  import { formatByteSize } from './format';
  import { modelLabel } from './model-label';

  const models: readonly ModelId[] = SELECTABLE_MODEL_IDS;
  const ocrTiers = SELECTABLE_OCR_TIERS;
  type AssetTarget = { kind: 'plamo'; id: ModelId } | { kind: 'ocr'; id: OcrAssetId };

  let statuses = $state<Partial<Record<ModelId, ModelStatus>>>({});
  let ocrStatuses = $state<Partial<Record<OcrAssetId, AssetStatus<OcrAssetId>>>>({});
  let selectedOcrTier = $state<OcrTier>(DEFAULT_OCR_TIER);
  let imageInPlace = $state(false);
  let imageInpaint = $state<InpaintChoice>('off');
  let inpaintServerUrl = $state(DEFAULT_INPAINT_SERVER_URL);
  let inpaintServerInvalid = $state(false);
  let activeId = $state<ModelId | null>(null);
  let fallback = $state(false);
  let busy = $state<string | null>(null);
  let folderIntegrity = $state<ReadonlySet<ModelId>>(new Set());
  let folderBlocked = $state(false);
  let sharedFolder = $state<SharedFolderStatus | null>(null);
  let sharedFolderDelete = $derived(sharedFolderStorageActive(sharedFolder));
  let anyRecordedInFolder = $derived(models.some((id) => folderRecordsModel(sharedFolder, id)));
  let anyInstalled = $derived(
    models.some((id) => {
      const state = statuses[id]?.state;
      return state !== undefined && (modelCanTranslate({ state }) || state === 'loading');
    }),
  );

  function label(id: ModelId): string {
    return modelLabel(id);
  }

  function ocrLabel(tier: OcrAssetId): string {
    if (tier === 'migan') return t('imageInpaintMigan');
    if (tier === 'lama') return t('imageInpaintLama');
    return tier === 'high' ? t('ocrTierHigh') : t('ocrTierStandard');
  }

  function inpaintChoiceLabel(choice: InpaintChoice): string {
    if (choice === 'off') return t('imageInpaintOff');
    if (choice === 'server') return t('imageInpaintServer');
    return ocrLabel(choice);
  }

  async function setInPlace(enabled: boolean) {
    imageInPlace = enabled;
    await saveSettings({ imageInPlace: enabled }).catch(() => null);
  }

  async function selectInpaint(choice: InpaintChoice) {
    if (busy !== null) return;
    // Ask for host access first, while the click still counts as a user gesture.
    if (choice === 'server') await requestServerPermission(inpaintServerUrl);
    imageInpaint = choice;
    await saveSettings({ imageInpaint: choice }).catch(() => null);
    if (choice === 'off' || choice === 'server') return;
    const state = ocrStatuses[choice]?.state;
    if (state !== 'ready' && state !== 'loaded') await download({ kind: 'ocr', id: choice });
  }

  async function setInpaintServerUrl(value: string) {
    const origin = inpaintServerOrigin(value);
    inpaintServerInvalid = origin === null;
    if (!origin) return;
    inpaintServerUrl = origin;
    await saveSettings({ imageInpaintServerUrl: origin }).catch(() => null);
  }

  function apply(status: ModelStatus) {
    if (status.error === FOLDER_PERMISSION_ERROR) folderBlocked = true;
    if (isModelIntegrityError(status.error)) {
      void applyIntegrityStatus(status);
      return;
    }
    statuses = { ...statuses, [status.id]: status };
    if (status.state === 'loaded') void syncActive();
  }

  async function applyIntegrityStatus(status: ModelStatus) {
    const engine = await requestEngineStatus();
    folderIntegrity = new Set(
      engine?.sharedFolder?.integrityIssues.map((issue) => issue.modelId) ?? [],
    );
    folderBlocked = sharedFolderNeedsPermission(engine?.sharedFolder);
    sharedFolder = engine?.sharedFolder ?? null;
    statuses = { ...statuses, [status.id]: status };
    if (engine) activeId = engine.model.id;
  }

  function applyOcr(status: AssetStatus<OcrAssetId>) {
    ocrStatuses = { ...ocrStatuses, [status.id]: status };
  }

  function ocrErrorText(error: string): string | null {
    if (error === FOLDER_PERMISSION_ERROR) return null;
    return error;
  }

  function markOcrFolderBlocked(tier: OcrAssetId): void {
    ocrStatuses = {
      ...ocrStatuses,
      [tier]: {
        id: tier,
        state: 'error',
        received: 0,
        total: OCR_ASSET_BUNDLES[tier].size,
        progress: 0,
        error: FOLDER_PERMISSION_ERROR,
      },
    };
  }

  async function syncActive() {
    const engine = await requestEngineStatus();
    if (engine) activeId = engine.model.id;
  }

  function errorText(id: ModelId, error: string): string | null {
    if (error === FOLDER_PERMISSION_ERROR) return null;
    if (isModelIntegrityError(error)) {
      // Shared-folder failures are shown once under the folder settings.
      if (folderIntegrity.has(id)) return null;
      return t(integrityMessageKey(error), [getModel(id).file]);
    }
    return error;
  }

  async function refresh() {
    const next: Partial<Record<ModelId, ModelStatus>> = { ...statuses };
    for (const id of models) {
      const status = await requestModelAttach(id);
      if (status) next[id] = status;
    }
    const engine = await requestEngineStatus();
    if (engine) {
      activeId = engine.model.id;
      fallback = engine.modelFallback === true;
      sharedFolder = engine.sharedFolder ?? null;
      folderIntegrity = new Set(
        engine.sharedFolder?.integrityIssues.map((issue) => issue.modelId) ?? [],
      );
      folderBlocked = sharedFolderNeedsPermission(engine.sharedFolder);
    }
    statuses = next;
    const ocrNext = { ...ocrStatuses };
    for (const tier of [...ocrTiers, ...INPAINT_MODEL_IDS]) {
      const status = await requestOcrInspect(tier);
      if (status) ocrNext[tier] = status;
    }
    ocrStatuses = ocrNext;
    const stored = await loadSettings().catch(() => null);
    if (stored) {
      selectedOcrTier = stored.selectedOcrTier;
      imageInPlace = stored.imageInPlace;
      imageInpaint = stored.imageInpaint;
      inpaintServerUrl = stored.imageInpaintServerUrl;
    }
  }

  /** Returns false when a linked folder still needs a grant; OPFS is not a silent fallback. */
  async function ensureFolderPermissionForAction(): Promise<boolean> {
    const access = await ensureStoredFolderPermission().catch(() => null);
    if (access?.status === 'granted' && access.changed) {
      await requestModelFolderReload();
      await refresh();
    } else if (access && access.status !== 'none') {
      const engine = await requestEngineStatus();
      if (engine) {
        sharedFolder = engine.sharedFolder ?? null;
        folderBlocked = sharedFolderNeedsPermission(engine.sharedFolder);
      }
    }
    return !folderBlocked;
  }

  async function download(target: AssetTarget) {
    const stored = await loadSettings().catch(() => null);
    if (!hasLicenseConsent(stored)) {
      void openOrFocusExtensionTab('/onboarding.html');
      return;
    }
    const key = target.kind === 'ocr' ? `ocr:${target.id}` : target.id;
    busy = key;
    try {
      if (!(await ensureFolderPermissionForAction())) {
        if (target.kind === 'ocr') markOcrFolderBlocked(target.id);
        return;
      }
      if (target.kind === 'plamo') await requestModelDownload(target.id);
      else await requestOcrDownload(target.id);
    } finally {
      busy = null;
    }
  }

  async function selectOcr(tier: OcrTier) {
    if (busy !== null) return;
    selectedOcrTier = tier;
    await saveSettings({ selectedOcrTier: tier }).catch(() => null);
    await download({ kind: 'ocr', id: tier });
  }

  async function use(id: ModelId) {
    busy = id;
    await ensureFolderPermissionForAction();
    const status = await requestModelUse(id);
    if (status) {
      apply(status);
      if (modelCanTranslate(status) || status.state === 'loading') activeId = id;
    }
    busy = null;
  }

  async function remove(target: AssetTarget) {
    const key = target.kind === 'ocr' ? `ocr:${target.id}` : target.id;
    busy = key;
    try {
      if (!(await ensureFolderPermissionForAction())) {
        if (target.kind === 'ocr') markOcrFolderBlocked(target.id);
        return;
      }
      if (target.kind === 'ocr') {
        const status = await requestOcrDelete(target.id);
        if (status) applyOcr(status);
      } else if (sharedFolderStorageActive(sharedFolder)) {
        const folder = await requestModelFolderDeleteOpfs(target.id);
        if (folder) sharedFolder = folder;
      } else {
        const status = await requestModelDelete(target.id);
        if (status) apply(status);
      }
      await refresh();
    } finally {
      busy = null;
    }
  }

  onMount(() => {
    const listener = (message: unknown) => {
      if (isFolderStorageRefreshedMessage(message)) {
        void refresh();
        return;
      }
      if (isOcrProgressMessage(message)) {
        applyOcr(message.status);
        return;
      }
      if (!isModelProgressMessage(message)) return;
      apply(message.status);
    };
    const onFolderChanged = (): void => {
      void refresh();
    };
    const onFocus = (): void => {
      void refresh();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') void refresh();
    };
    browser.runtime.onMessage.addListener(listener);
    window.addEventListener(SHARED_FOLDER_CHANGED_EVENT, onFolderChanged);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    void refresh();
    return () => {
      browser.runtime.onMessage.removeListener(listener);
      window.removeEventListener(SHARED_FOLDER_CHANGED_EVENT, onFolderChanged);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  });
</script>

{#if fallback}
  <p class="muted" role="status">{t('modelSelectionFallback')}</p>
{:else if !folderBlocked && !anyInstalled && !anyRecordedInFolder && Object.keys(statuses).length > 0}
  <p class="error" role="alert">{t('modelSelectionMissing')}</p>
{/if}
{#if sharedFolderDelete}
  <p class="muted delete-note">{t('modelDeleteSharedFolderHint')}</p>
{/if}

<ul class="models">
  {#each models as id (id)}
    {@const status = statuses[id]}
    {@const state = status?.state ?? 'absent'}
    {@const downloading = state === 'downloading'}
    {@const verifying = state === 'verifying'}
    {@const offerRecorded =
      shouldOfferRecordedFolderModel(sharedFolder, id, state) && activeId !== id}
    {@const deleteLabel = sharedFolderDelete ? t('modelDeleteSharedFolder') : t('modelDelete')}
    {@const hasBrowserCopy =
      state !== 'absent' || (sharedFolder?.opfsCopies?.includes(id) ?? false)}
    {@const showDelete =
      hasBrowserCopy && (!sharedFolderDelete || canDeleteBrowserCopy(sharedFolder, id))}
    <li>
      <div class="summary">
        <strong>{label(id)}</strong>
        <span class="muted">{formatByteSize(getModel(id).size)}</span>
        {#if activeId === id && (state === 'ready' || state === 'loaded')}
          <span class="badge">{t('modelInUse')}</span>
        {/if}
      </div>
      {#if status && (downloading || verifying || state === 'partial' || state === 'loading')}
        <p class="muted">
          {formatByteSize(status.received)} / {formatByteSize(status.total)}
        </p>
      {/if}
      {#if status?.error}
        {@const message = errorText(id, status.error)}
        {#if message}
          <p class="error" role="alert">{message}</p>
        {/if}
      {/if}
      <div class="actions">
        {#if downloading || verifying}
          {#if verifying}
            <p class="muted" role="status">{t('modelVerifying')}</p>
          {/if}
          <!-- Verification still reads local bytes and can be cancelled. Keep the same control
               visible instead of replacing it with a status label. -->
          <button
            class="button secondary"
            type="button"
            aria-label={`${label(id)} ${t('downloadCancel')}`}
            onclick={() => requestModelCancel(id)}
          >
            {t('downloadCancel')}
          </button>
        {:else if state === 'ready' || state === 'loaded'}
          {#if activeId !== id}
            <button
              class="button"
              type="button"
              aria-label={`${label(id)} ${t('modelUse')}`}
              disabled={busy === id}
              onclick={() => use(id)}
            >
              {t('modelUse')}
            </button>
          {/if}
        {:else if offerRecorded}
          <button
            class="button"
            type="button"
            aria-label={`${label(id)} ${t('modelUse')}`}
            disabled={busy === id}
            onclick={() => use(id)}
          >
            {t('modelUse')}
          </button>
        {:else if state === 'loading'}
          <!-- The file is here and the runtime is reading it. A Download button in this
               state is a start control for something that is already under way. -->
          <p class="muted">{t('runtimeLoading')}</p>
        {:else if !folderBlocked}
          <button
            class="button"
            type="button"
            aria-label={`${label(id)} ${state === 'partial' ? t('downloadResume') : t('modelDownload')}`}
            disabled={busy === id}
            onclick={() => download({ kind: 'plamo', id })}
          >
            {state === 'partial' ? t('downloadResume') : t('modelDownload')}
          </button>
        {/if}
        {#if showDelete}
          <button
            class="button secondary"
            type="button"
            aria-label={`${label(id)} ${deleteLabel}`}
            disabled={busy === id}
            onclick={() => remove({ kind: 'plamo', id })}
          >
            {deleteLabel}
          </button>
        {/if}
      </div>
    </li>
  {/each}
</ul>

<section class="ocr-models" aria-labelledby="ocr-models-heading">
  <h3 id="ocr-models-heading">{t('ocrModelsHeading')}</h3>
  <p class="muted">{t('ocrModelsDescription')}</p>
  {#if sharedFolderNeedsPermission(sharedFolder)}
    <p class="error" role="alert">{t('modelFolderPermissionNeeded')}</p>
  {/if}
  <div class="ocr-tiers" role="radiogroup" aria-label={t('ocrModelsHeading')}>
    {#each ocrTiers as tier (tier)}
      <label>
        <input
          type="radio"
          name="ocr-tier"
          value={tier}
          checked={selectedOcrTier === tier}
          disabled={busy !== null}
          onchange={() => selectOcr(tier)}
        />
        <span>{ocrLabel(tier)}</span>
        <span class="muted">{formatByteSize(OCR_TIER_CATALOG[tier].size)}</span>
      </label>
    {/each}
  </div>
  <p class="muted">{t('ocrTierSwitchHint')}</p>
  <ul class="models">
    {#each ocrTiers as tier (tier)}
      {@render assetRow(tier, OCR_TIER_CATALOG[tier].size, selectedOcrTier === tier)}
    {/each}
  </ul>
</section>

<section class="ocr-models" aria-labelledby="image-in-place-heading">
  <h3 id="image-in-place-heading">{t('imageInPlaceHeading')}</h3>
  <p class="muted">{t('imageInPlaceDescription')}</p>
  <label class="toggle">
    <input
      type="checkbox"
      checked={imageInPlace}
      onchange={(event) => setInPlace((event.currentTarget as HTMLInputElement).checked)}
    />
    <span>{t('imageInPlaceToggle')}</span>
  </label>
  <div class="ocr-tiers" role="radiogroup" aria-label={t('imageInpaintLabel')}>
    <span>{t('imageInpaintLabel')}</span>
    {#each INPAINT_CHOICES as choice (choice)}
      <label>
        <input
          type="radio"
          name="image-inpaint"
          value={choice}
          checked={imageInpaint === choice}
          disabled={busy !== null || !imageInPlace}
          onchange={() => selectInpaint(choice)}
        />
        <span>{inpaintChoiceLabel(choice)}</span>
        {#if choice !== 'off' && choice !== 'server'}
          <span class="muted">{formatByteSize(INPAINT_CATALOG[choice].size)}</span>
        {/if}
      </label>
    {/each}
  </div>
  {#if imageInpaint === 'server'}
    <div class="inpaint-server">
      <label>
        <span>{t('imageInpaintServerUrlLabel')}</span>
        <input
          type="url"
          value={inpaintServerUrl}
          disabled={!imageInPlace}
          aria-invalid={inpaintServerInvalid}
          onchange={(event) => setInpaintServerUrl((event.currentTarget as HTMLInputElement).value)}
        />
      </label>
      <button
        type="button"
        disabled={!imageInPlace}
        onclick={() => void requestServerPermission(inpaintServerUrl)}
      >
        {t('imageInpaintServerGrant')}
      </button>
      {#if inpaintServerInvalid}
        <p class="error" role="alert">{t('imageInpaintServerInvalid')}</p>
      {/if}
      <p class="muted">{t('imageInpaintServerHint')}</p>
    </div>
  {/if}
  <ul class="models">
    {#each INPAINT_MODEL_IDS as id (id)}
      {@render assetRow(id, INPAINT_CATALOG[id].size, imageInPlace && imageInpaint === id)}
    {/each}
  </ul>
</section>

{#snippet assetRow(tier: OcrAssetId, size: number, inUse: boolean)}
  {@const status = ocrStatuses[tier]}
  {@const state = status?.state ?? 'absent'}
  {@const downloading = state === 'downloading' || state === 'verifying'}
  <li>
    <div class="summary">
      <strong>{ocrLabel(tier)}</strong>
      <span class="muted">{formatByteSize(size)}</span>
      {#if inUse && (state === 'ready' || state === 'loaded')}
        <span class="badge">{t('modelInUse')}</span>
      {/if}
    </div>
    {#if status && (downloading || state === 'partial' || state === 'loading')}
      <p class="muted">{formatByteSize(status.received)} / {formatByteSize(status.total)}</p>
    {/if}
    {#if status?.error}
      {@const message = ocrErrorText(status.error)}
      {#if message}
        <p class="error" role="alert">{message}</p>
      {/if}
    {/if}
    <div class="actions">
      {#if downloading}
        <button class="button secondary" type="button" onclick={() => requestOcrCancel(tier)}>
          {t('downloadCancel')}
        </button>
      {:else if state !== 'ready' && state !== 'loaded' && state !== 'loading'}
        <button
          class="button"
          type="button"
          aria-label={`${ocrLabel(tier)} ${state === 'partial' ? t('downloadResume') : t('modelDownload')}`}
          disabled={busy !== null}
          onclick={() => download({ kind: 'ocr', id: tier })}
        >
          {state === 'partial' ? t('downloadResume') : t('modelDownload')}
        </button>
      {:else if state === 'loading'}
        <p class="muted">{t('runtimeLoading')}</p>
      {/if}
      {#if state !== 'absent'}
        <button
          class="button secondary"
          type="button"
          aria-label={`${ocrLabel(tier)} ${t('modelDelete')}`}
          disabled={busy !== null}
          onclick={() => remove({ kind: 'ocr', id: tier })}
        >
          {t('modelDelete')}
        </button>
      {/if}
    </div>
  </li>
{/snippet}

<style>
  .inpaint-server {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: 0.5rem;
    margin-block: 0.5rem;
  }

  .inpaint-server label {
    display: grid;
    gap: 0.25rem;
  }

  .inpaint-server p {
    flex-basis: 100%;
    margin: 0;
  }

  .ocr-models {
    display: grid;
    gap: var(--space-3);
    margin-top: var(--space-4);
  }

  .ocr-tiers {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-3);
  }

  .toggle {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  .ocr-tiers label {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  .models {
    display: grid;
    gap: var(--space-3);
  }

  li {
    display: grid;
    gap: var(--space-2);
  }

  .summary {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--space-2);
  }

  .badge {
    color: var(--accent-strong);
    font-size: 11px;
    font-weight: 700;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .delete-note {
    margin: 0 0 var(--space-2);
  }
</style>
