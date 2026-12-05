/**
 * Janela "Corrigir CORS": a origem/domínio da API, quem pode chamar, credenciais, preflight e
 * headers nas respostas → grupo de regras do motor CDP (cors-fix.ts). Aberta pela galeria de
 * cenários, pela paleta de comandos e pelo diagnóstico de CORS da Escuta (já preenchida).
 */
import { type CorsFixOptions, buildCorsFixRules, getCorsFixGroupName, getCorsFixOptionsErrors } from '../shared/cors-fix';
import { createElement } from '../shared/dom';
import { t } from '../shared/i18n';
import { getRecentPageUrl, getSitePatternForScope, openQuickFixDialog, renderScopeSelect } from './quick-fix-dialog';

export interface CorsFixDialogInput {
  /** Valores iniciais (diagnóstico); ausentes = padrão. */
  options?: Partial<CorsFixOptions>;
  /** Página de quem chama (sugestão de "Só neste site"); ausente = a aba usada por último. */
  pageUrl?: string;
}

function createCheckbox(id: string, label: string, help: string, checked: boolean): { element: HTMLElement; input: HTMLInputElement } {
  const input = createElement('input', { type: 'checkbox', id, checked, 'aria-describedby': `${id}-help` });
  return {
    input,
    element: createElement('div', { class: 'quick-fix-check' },
      createElement('label', { class: 'row', for: id }, input, createElement('span', {}, label)),
      createElement('div', { class: 'help', id: `${id}-help` }, help)),
  };
}

export async function openCorsFixDialog(input: CorsFixDialogInput = {}): Promise<void> {
  const pageUrl = input.pageUrl ?? await getRecentPageUrl();
  const initial = input.options ?? {};
  const targetInput = createElement('input', {
    id: 'cors-fix-target', type: 'text', value: initial.target ?? '', placeholder: 'https://api.exemplo.com', spellcheck: 'false',
    'aria-describedby': 'cors-fix-target-help', autocomplete: 'off',
  });
  const originMode = createElement('select', { id: 'cors-fix-origin-mode' },
    createElement('option', { value: 'reflect' }, t('corsFix.originReflect')),
    createElement('option', { value: 'fixed' }, t('corsFix.originFixed')));
  const fixedOrigin = createElement('input', {
    id: 'cors-fix-origin', type: 'text', spellcheck: 'false', autocomplete: 'off', 'aria-label': t('corsFix.originFixedLabel'),
    value: initial.allowedOrigin || (pageUrl ? safeOrigin(pageUrl) : ''), placeholder: 'https://app.exemplo.com',
  });
  originMode.value = initial.allowedOrigin ? 'fixed' : 'reflect';
  const syncFixedOrigin = () => { fixedOrigin.hidden = originMode.value !== 'fixed'; };
  originMode.addEventListener('change', syncFixedOrigin);
  syncFixedOrigin();
  const credentials = createCheckbox('cors-fix-credentials', t('corsFix.credentials'), t('corsFix.credentialsHelp'), initial.allowCredentials ?? true);
  const preflight = createCheckbox('cors-fix-preflight', t('corsFix.preflight'), t('corsFix.preflightHelp'), initial.answerPreflight ?? true);
  const responses = createCheckbox('cors-fix-responses', t('corsFix.responses'), t('corsFix.responsesHelp'), initial.addResponseHeaders ?? true);
  const scope = renderScopeSelect('cors-fix-scope', getSitePatternForScope(pageUrl), initial.scope);

  const readOptions = (): CorsFixOptions => ({
    target: targetInput.value,
    allowedOrigin: originMode.value === 'fixed' ? fixedOrigin.value : '',
    allowCredentials: credentials.input.checked,
    answerPreflight: preflight.input.checked,
    addResponseHeaders: responses.input.checked,
    scope: scope.getScope(),
  });

  await openQuickFixDialog({
    id: 'cors-fix-dialog',
    title: t('corsFix.title'),
    subtitle: t('corsFix.subtitle'),
    initialFocus: targetInput,
    createLabel: t('corsFix.create'),
    createdToast: t('corsFix.created'),
    body: [
      createElement('label', { class: 'field' },
        createElement('span', {}, t('corsFix.targetLabel')),
        targetInput,
        createElement('span', { class: 'help', id: 'cors-fix-target-help' }, t('corsFix.targetHelp'))),
      createElement('div', { class: 'field' },
        createElement('label', { for: 'cors-fix-origin-mode' }, t('corsFix.originLabel')),
        createElement('div', { class: 'row wrap' }, originMode, fixedOrigin)),
      credentials.element,
      preflight.element,
      responses.element,
      scope.element,
      createElement('p', { class: 'help quick-fix-engine-note' }, t('corsFix.engineNote')),
    ],
    getPlan: () => {
      const options = readOptions();
      return {
        groupName: getCorsFixGroupName(options.target),
        buildRules: (groupId) => buildCorsFixRules(options, groupId),
        errors: getCorsFixOptionsErrors(options),
      };
    },
  });
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}
