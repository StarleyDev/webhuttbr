/**
 * Compartilhar um cenário por link (gerar o link e importar um link recebido). O formato, a
 * máscara LGPD e a conferência ficam em shared/scenario-share.ts; aqui só as janelas.
 *
 * - Gerar: avisa o tamanho (apps cortam links longos), a máscara e o código JS que vai junto.
 * - Importar: mostra o grupo, cada regra e destaca as com código JS (só entram se marcadas);
 *   tudo entra num grupo novo DESLIGADO. Nada é importado sem a confirmação.
 */
import { runInDialogQueue, showAlertDialog, showPromptDialog } from '../shared/app-dialog';
import { createElement, showToast } from '../shared/dom';
import { createIcon } from '../shared/icons';
import { t, type TranslationKey } from '../shared/i18n';
import { createRuleBehaviorBadges } from '../shared/rule-badges';
import {
  buildShareLink, buildSharedScenario, buildSharedScenarioImport, convertSharedDataToPreview, decodeSharePayload, encodeSharedScenario,
  getSharePayloadFromText, SHARE_LINK_MAX_LENGTH, SHARE_LINK_WARN_LENGTH, SharedScenarioError, type SharedScenarioErrorCode,
  type SharedScenarioPreview,
} from '../shared/scenario-share';
import { STORAGE_KEYS, getGraphqlSchemas, updateGraphqlSchemas, updateGroups, updateRules } from '../shared/storage';
import type { HeaderEntry, Rule } from '../shared/types';
import { isSensitiveDataMaskEnabled } from './privacy-mask';

const ERROR_KEYS: Record<SharedScenarioErrorCode, TranslationKey> = {
  notShareLink: 'share.errorNotShareLink',
  tooLarge: 'share.errorTooLarge',
  corrupted: 'share.errorCorrupted',
  notScenario: 'share.errorNotScenario',
  empty: 'share.errorEmpty',
};

function getShareErrorText(error: unknown): string {
  return error instanceof SharedScenarioError ? t(ERROR_KEYS[error.code]) : String((error as Error)?.message ?? error);
}

function formatKilobytes(length: number): string {
  return (length / 1024).toFixed(1);
}

/** Janela de uma tela só (cartão, foco que volta, Esc fecha). `build` recebe a função de fechar. */
function openShareDialog<T>(className: string, titleId: string, build: (close: (value: T) => void) => Array<Node | null>, fallback: T): Promise<T> {
  return runInDialogQueue(() => new Promise<T>((resolve) => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    let result = fallback;
    const dialog = createElement('dialog', { class: `share-dialog ${className}`, 'aria-labelledby': titleId, 'data-dialog': className });
    const close = (value: T) => {
      result = value;
      dialog.close();
    };
    dialog.append(createElement('div', { class: 'stack' }, ...build(close)));
    dialog.addEventListener('keydown', (e) => e.stopPropagation());
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
      resolve(result);
    });
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus();
  }));
}

// ───────────────────────────── gerar o link ─────────────────────────────

/** Gera o link de um grupo ou de uma regra avulsa e mostra para copiar. */
export async function openShareLinkDialog(options: { rules: Rule[]; name: string; variables?: HeaderEntry[] }): Promise<void> {
  if (options.rules.length === 0) {
    showToast(t('share.nothingToShare'), 'error');
    return;
  }
  const isMasked = isSensitiveDataMaskEnabled();
  const scenario = buildSharedScenario({
    rules: options.rules, name: options.name, variables: options.variables, graphqlSchemas: await getGraphqlSchemas(), isMaskEnabled: isMasked,
  });
  const link = buildShareLink(await encodeSharedScenario(scenario));
  if (link.length > SHARE_LINK_MAX_LENGTH) {
    await showAlertDialog({
      title: t('share.createTitle'),
      message: t('share.tooLargeToCreate', { size: formatKilobytes(link.length), max: formatKilobytes(SHARE_LINK_MAX_LENGTH) }),
    });
    return;
  }
  const scriptCount = scenario.rules.filter((rule) => rule.response.body.type === 'script'
    || rule.sequence?.steps.some((step) => step.body.type === 'script')).length;
  await openShareDialog<void>('share-link-dialog', 'share-link-title', (close) => {
    const input = createElement('input', {
      type: 'text', readonly: true, value: link, class: 'mono share-link-input', 'aria-label': t('share.linkLabel'), 'data-share-link': '',
      onfocus: (e: Event) => (e.target as HTMLInputElement).select(),
    });
    return [
      createElement('h3', { id: 'share-link-title' }, createIcon('share', { tone: 'outgoing' }), ` ${t('share.createTitle')}`),
      createElement('p', { class: 'help' }, t('share.createHelp', { name: scenario.group.name, count: scenario.rules.length })),
      createElement('label', { class: 'field' }, t('share.linkLabel'), input),
      createElement('div', { class: 'small muted', 'data-share-size': String(link.length) }, t('share.size', { size: formatKilobytes(link.length) })),
      link.length > SHARE_LINK_WARN_LENGTH
        ? createElement('div', { class: 'share-warning', role: 'note' }, createIcon('warning', { tone: 'shelf' }), ` ${t('share.longLinkWarning')}`)
        : null,
      createElement('div', { class: isMasked ? 'small muted' : 'share-warning', role: 'note' },
        isMasked ? t('share.maskedNote') : t('share.unmaskedWarning')),
      scriptCount
        ? createElement('div', { class: 'share-warning', role: 'note' }, createIcon('warning', { tone: 'shelf' }), ` ${t('share.scriptIncluded', { count: scriptCount })}`)
        : null,
      createElement('div', { class: 'row app-dialog-actions' },
        createElement('button', { type: 'button', class: 'btn', 'data-action': 'close-share-link', onclick: () => close() }, t('share.close')),
        createElement('button', {
          type: 'button', class: 'btn btn-primary', 'data-action': 'copy-share-link', 'data-autofocus': '',
          onclick: async () => {
            try {
              await navigator.clipboard.writeText(link);
              showToast(t('share.copied'));
            } catch {
              input.select();
              showToast(t('share.copyFailed'), 'error');
            }
          },
        }, createIcon('link'), ` ${t('share.copy')}`),
      ),
    ];
  }, undefined);
}

// ───────────────────────────── importar um link ─────────────────────────────

function renderSharedRuleRow(rule: Rule, hasScript: boolean): HTMLElement {
  const methods = rule.match.methods.length ? rule.match.methods.join(', ') : t('share.anyMethod');
  return createElement('li', { class: `share-rule ${hasScript ? 'share-rule-script' : ''}`, 'data-shared-rule': rule.name },
    createElement('div', { class: 'share-rule-title' },
      createElement('strong', {}, rule.name),
      ...createRuleBehaviorBadges(rule),
      hasScript ? createElement('span', { class: 'badge badge-script', 'data-has-script': '' }, createIcon('warning'), ` ${t('share.scriptBadge')}`) : null),
    createElement('div', { class: 'small muted mono share-rule-url' }, `${methods} · ${rule.match.url}`));
}

/** Mostra o que vem no link e pergunta. Resolve as escolhas ou undefined (cancelou). */
function confirmSharedScenarioImport(preview: SharedScenarioPreview): Promise<{ isScriptIncluded: boolean; groupName: string } | undefined> {
  const scriptCount = preview.rules.filter((item) => item.hasScript).length;
  return openShareDialog<{ isScriptIncluded: boolean; groupName: string } | undefined>('share-import-dialog', 'share-import-title', (close) => {
    const groupName = t('share.importGroupName', { name: preview.groupName });
    const scriptCheckbox = createElement('input', { type: 'checkbox', 'data-action': 'include-shared-scripts' });
    const confirmButton = createElement('button', {
      type: 'button', class: 'btn btn-primary', 'data-action': 'confirm-shared-import', 'data-autofocus': '',
      onclick: () => close({ isScriptIncluded: scriptCheckbox.checked, groupName }),
    });
    const refreshConfirmLabel = () => {
      const count = preview.rules.length - (scriptCheckbox.checked ? 0 : scriptCount);
      confirmButton.textContent = t('share.importConfirm', { count });
      confirmButton.disabled = count === 0;
    };
    scriptCheckbox.addEventListener('change', refreshConfirmLabel);
    refreshConfirmLabel();
    return [
      createElement('h3', { id: 'share-import-title' }, createIcon('link', { tone: 'incoming' }), ` ${t('share.importTitle')}`),
      createElement('p', { class: 'help' }, t('share.importHelp', { group: groupName })),
      createElement('div', { class: 'small' },
        createElement('strong', {}, preview.groupName),
        ` · ${t('share.importRuleCount', { count: preview.rules.length })}`,
        preview.variables.length ? ` · ${t('share.importVariables', { names: preview.variables.map((v) => v.name).join(', ') })}` : '',
        preview.graphqlSchemas.length ? ` · ${t('share.importSchemas', { count: preview.graphqlSchemas.length })}` : ''),
      createElement('ul', { class: 'share-rule-list', 'aria-label': t('share.importRulesLabel') },
        ...preview.rules.map((item) => renderSharedRuleRow(item.rule, item.hasScript))),
      scriptCount ? createElement('div', { class: 'share-warning share-script-warning', role: 'alert' },
        createElement('div', {}, createIcon('warning', { tone: 'shelf' }), ' ', createElement('strong', {}, t('share.scriptWarningTitle', { count: scriptCount }))),
        createElement('div', { class: 'small' }, t('share.scriptWarningText')),
        createElement('label', { class: 'check' }, scriptCheckbox, ` ${t('share.includeScripts', { count: scriptCount })}`)) : null,
      preview.invalidCount ? createElement('div', { class: 'small status-error' }, t('share.importInvalid', { count: preview.invalidCount })) : null,
      createElement('div', { class: 'small muted' }, preview.isMasked ? t('share.importMasked') : t('share.importNotMasked')),
      createElement('div', { class: 'row app-dialog-actions' },
        createElement('button', { type: 'button', class: 'btn', 'data-action': 'cancel-shared-import', onclick: () => close(undefined) }, t('common.cancel')),
        confirmButton),
    ];
  }, undefined);
}

/** Decodifica, confere, pergunta e importa. */
export async function importSharedScenarioPayload(payload: string): Promise<void> {
  let preview: SharedScenarioPreview;
  try {
    preview = convertSharedDataToPreview(await decodeSharePayload(payload));
  } catch (error) {
    await showAlertDialog({ title: t('share.importTitle'), message: t('share.importFailed', { error: getShareErrorText(error) }) });
    return;
  }
  const choice = await confirmSharedScenarioImport(preview);
  if (!choice) return;
  const { group, rules, skippedScriptCount } = buildSharedScenarioImport(preview, choice);
  await updateGroups((current) => [...current, group]);
  await updateRules((current) => [...current, ...rules]);
  if (preview.graphqlSchemas.length) {
    await updateGraphqlSchemas((current) => {
      const existingIds = new Set(current.map((schema) => schema.id));
      const added = preview.graphqlSchemas.filter((schema) => !existingIds.has(schema.id));
      return added.length ? [...current, ...added] : current;
    });
  }
  showToast(t('share.imported', { count: rules.length, group: group.name })
    + (skippedScriptCount ? ` ${t('share.importedWithoutScripts', { count: skippedScriptCount })}` : ''));
}

/** O painel abriu por um link do site (`?sharedImport=1`): pega o payload guardado pelo service worker. */
export async function openPendingSharedScenarioImport(): Promise<void> {
  const stored = await chrome.storage.session.get(STORAGE_KEYS.sharedScenarioImport);
  const payload = stored[STORAGE_KEYS.sharedScenarioImport];
  await chrome.storage.session.remove(STORAGE_KEYS.sharedScenarioImport);
  if (typeof payload !== 'string' || !payload) return;
  await importSharedScenarioPayload(payload);
}

/** Colar um link recebido (sem passar pelo site). */
export async function importSharedScenarioFromPrompt(): Promise<void> {
  const text = await showPromptDialog({
    title: t('share.importTitle'), label: t('share.pasteLabel'), placeholder: 'https://web.huttbr.com/importar#1.…', confirmLabel: t('share.pasteConfirm'),
  });
  if (!text) return;
  await importSharedScenarioPayload(getSharePayloadFromText(text));
}
