/**
 * Contrato de JSON na Escuta: "Salvar como referência de contrato" e "Gerar tipos" no inspetor,
 * a tabela de diferenças (campo / esperado / obtido) no cartão de asserções e a janela de tipos
 * (TypeScript, Zod, JSON Schema). A inferência e a comparação ficam em src/shared/json-shape.ts;
 * a avaliação, no check `jsonShape` de traffic-assertions.ts.
 */
import { runInDialogQueue } from '../shared/app-dialog';
import { createElement, showToast } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';
import { countJsonShapeFields } from '../shared/json-shape';
import {
  GENERATED_TYPE_LANGUAGES, generateTypes, getSuggestedTypeName, getValidTypeName, type GeneratedTypeLanguage,
} from '../shared/json-type-generator';
import { updateTrafficAssertions } from '../shared/storage';
import { getExchangeResponseJson, getJsonShapeForTypes, saveContractSampleInAssertions } from '../shared/traffic-assertions';
import type { AssertionCheck, CapturedExchange, CapturedExchangeBodies, JsonShape, JsonShapeDiff, TrafficAssertion } from '../shared/types';

const LANGUAGE_LABELS: Record<GeneratedTypeLanguage, string> = { typescript: 'TypeScript', zod: 'Zod', jsonSchema: 'JSON Schema' };
const DIFF_KIND_LABELS: Record<JsonShapeDiff['kind'], TranslationKey> = {
  missing: 'contract.diffMissing',
  added: 'contract.diffAdded',
  typeChanged: 'contract.diffTypeChanged',
  unexpectedNull: 'contract.diffUnexpectedNull',
};

/** Última linguagem escolhida na janela (só nesta sessão do painel). */
let lastLanguage: GeneratedTypeLanguage = 'typescript';

// ───────────────────────────── frases ─────────────────────────────

/** "Contrato de GET /users/:id — 12 campos, 3 amostras" (lista do editor e cartão do inspetor). */
export function describeJsonShapeCheck(check: Extract<AssertionCheck, { type: 'jsonShape' }>): string {
  return t('contract.describe', { fields: countJsonShapeFields(check.shape), samples: check.sampleCount });
}

// ───────────────────────────── tabela de diferenças ─────────────────────────────

/** Tabela "campo / esperado / obtido" das diferenças de um check de contrato. */
export function renderJsonShapeDiffTable(diffs: JsonShapeDiff[]): HTMLElement {
  return createElement('table', { class: 'contract-diff-table', 'data-contract-diffs': String(diffs.length) },
    createElement('caption', { class: 'contract-diff-caption' }, t('contract.diffCaption')),
    createElement('thead', {},
      createElement('tr', {},
        createElement('th', { scope: 'col' }, t('contract.diffField')),
        createElement('th', { scope: 'col' }, t('contract.diffChange')),
        createElement('th', { scope: 'col' }, t('contract.diffExpected')),
        createElement('th', { scope: 'col' }, t('contract.diffActual')),
      ),
    ),
    createElement('tbody', {},
      ...diffs.map((diff) => createElement('tr', { class: `is-${diff.kind}`, 'data-diff-kind': diff.kind, 'data-diff-path': diff.path },
        createElement('td', { class: 'mono' }, diff.path || t('contract.rootPath')),
        createElement('td', {}, t(DIFF_KIND_LABELS[diff.kind])),
        createElement('td', { class: 'mono' }, diff.kind === 'added' ? '—' : diff.expected ?? ''),
        createElement('td', { class: 'mono' }, diff.kind === 'missing' ? '—' : diff.actual ?? ''),
      )),
    ),
  );
}

// ───────────────────────────── janela "Gerar tipos" ─────────────────────────────

/** Abre a janela com o código gerado; nome do tipo editável, linguagem em abas, Copiar. */
export function openGenerateTypesDialog(shape: JsonShape, suggestedName: string, referenceSampleCount: number): Promise<void> {
  return runInDialogQueue(() => new Promise<void>((resolve) => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    let language = lastLanguage;
    const nameInput = createElement('input', {
      type: 'text', value: getValidTypeName(suggestedName), 'data-field': 'type-name', spellcheck: 'false', autocomplete: 'off',
    });
    const output = createElement('pre', {
      class: 'code json-types-output', tabindex: '0', 'data-field': 'generated-types', 'aria-label': t('contract.typesOutputLabel'),
    });
    const languageButtons = GENERATED_TYPE_LANGUAGES.map((item) => createElement('button', {
      type: 'button', role: 'radio', 'data-language': item,
      onclick: () => { language = item; lastLanguage = item; renderOutput(); },
      onkeydown: (e: Event) => {
        if (!(e instanceof KeyboardEvent) || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return;
        e.preventDefault();
        const index = GENERATED_TYPE_LANGUAGES.indexOf(language);
        const next = GENERATED_TYPE_LANGUAGES[(index + (e.key === 'ArrowRight' ? 1 : GENERATED_TYPE_LANGUAGES.length - 1)) % GENERATED_TYPE_LANGUAGES.length];
        language = next;
        lastLanguage = next;
        renderOutput();
        languageButtons[GENERATED_TYPE_LANGUAGES.indexOf(next)].focus();
      },
    }, LANGUAGE_LABELS[item]));
    function renderOutput(): void {
      output.textContent = generateTypes(shape, nameInput.value, language);
      for (const button of languageButtons) {
        const isActive = button.dataset.language === language;
        button.classList.toggle('active', isActive);
        button.setAttribute('aria-checked', String(isActive));
        button.tabIndex = isActive ? 0 : -1;
      }
    }
    nameInput.addEventListener('input', renderOutput);

    const titleId = `json-types-title-${Date.now()}`;
    const dialog = createElement('dialog', { class: 'json-types-dialog', 'aria-labelledby': titleId, 'data-dialog': 'json-types' },
      createElement('div', { class: 'stack json-types-content' },
        createElement('div', { class: 'row' },
          createElement('h3', { class: 'grow json-types-title', id: titleId }, t('contract.typesTitle')),
          createElement('button', {
            type: 'button', class: 'icon-button', title: t('contract.close'), 'aria-label': t('contract.close'), onclick: () => dialog.close(),
          }, createIcon('x', { size: 16 })),
        ),
        createElement('p', { class: 'help json-types-source' }, referenceSampleCount > 0
          ? t('contract.typesFromReference', { count: referenceSampleCount })
          : t('contract.typesFromResponse')),
        createElement('div', { class: 'row json-types-controls' },
          createElement('label', { class: 'field grow' }, t('contract.typeName'), nameInput),
          createElement('div', { class: 'segmented', role: 'radiogroup', 'aria-label': t('contract.typesLanguage') }, ...languageButtons),
        ),
        output,
        createElement('div', { class: 'app-dialog-actions' },
          createElement('button', { type: 'button', class: 'btn', onclick: () => dialog.close() }, t('contract.close')),
          createElement('button', {
            type: 'button', class: 'btn btn-primary', 'data-action': 'copy-types',
            onclick: async () => {
              await navigator.clipboard.writeText(output.textContent ?? '');
              showToast(t('contract.typesCopied', { language: LANGUAGE_LABELS[language] }));
            },
          }, createIcon('copy'), ` ${t('contract.copyTypes')}`),
        ),
      ),
    );
    // Atalhos do painel (Ctrl+S…) não valem com a janela aberta.
    dialog.addEventListener('keydown', (e) => e.stopPropagation());
    dialog.addEventListener('keyup', (e) => e.stopPropagation());
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
      resolve();
    });
    renderOutput();
    document.body.append(dialog);
    dialog.showModal();
    nameInput.focus();
    nameInput.select();
  }));
}

// ───────────────────────────── inspetor ─────────────────────────────

export interface ContractActionsOptions {
  /** Asserções atuais (para achar a referência da rota ao gerar tipos). */
  getAssertions: () => TrafficAssertion[];
  /** Referência nova: o painel de asserções abre e a seleciona. */
  onReferenceCreated: (assertion: TrafficAssertion) => void;
}

async function saveExchangeAsContractReference(exchange: CapturedExchange, json: unknown, options: ContractActionsOptions): Promise<void> {
  // Combina dentro da trava das asserções: lê e grava a versão atual (com o que o editor já salvou).
  let result: ReturnType<typeof saveContractSampleInAssertions> | undefined;
  await updateTrafficAssertions((current) => {
    result = saveContractSampleInAssertions(current, exchange, json);
    // Referência nova: quem grava é o painel de asserções (que também a abre no editor).
    return result.isNew ? current : result.assertions;
  });
  if (!result) return;
  if (result.isNew) {
    options.onReferenceCreated(result.assertion);
    return;
  }
  const check = result.assertion.checks.find((item) => item.type === 'jsonShape');
  showToast(t('contract.sampleMerged', { name: result.assertion.name, count: check?.type === 'jsonShape' ? check.sampleCount : 1 }));
}

/** Botões do inspetor: "Salvar como referência de contrato" e "Gerar tipos" (só com resposta JSON completa). */
export function renderContractActionButtons(
  exchange: CapturedExchange,
  bodies: CapturedExchangeBodies | undefined,
  options: ContractActionsOptions,
): HTMLElement[] {
  const json = getExchangeResponseJson(exchange, bodies);
  const disabledTitle = exchange.response?.bodyTruncated ? t('contract.truncatedHint') : t('contract.notJsonHint');
  return [
    createElement('button', {
      type: 'button', class: 'listen-action-button', 'data-action': 'save-contract-reference', disabled: !json,
      title: json ? t('contract.saveReferenceTitle') : disabledTitle,
      onclick: () => { if (json) void saveExchangeAsContractReference(exchange, json.value, options); },
    }, createIcon('file-json', { tone: 'guard' }), ` ${t('contract.saveReference')}`),
    createElement('button', {
      type: 'button', class: 'listen-action-button', 'data-action': 'generate-types', disabled: !json,
      title: json ? t('contract.generateTypesTitle') : disabledTitle,
      onclick: () => {
        if (!json) return;
        const { shape, referenceSampleCount } = getJsonShapeForTypes(options.getAssertions(), exchange, json.value);
        void openGenerateTypesDialog(shape, getSuggestedTypeName(exchange.request.url), referenceSampleCount);
      },
    }, createIcon('braces', { tone: 'outgoing' }), ` ${t('contract.generateTypes')}`),
  ];
}

// ───────────────────────────── editor de asserções ─────────────────────────────

/** Campos do check de contrato no editor: o resumo (rota, campos, amostras) e "Gerar tipos". */
export function renderJsonShapeCheckFields(check: Extract<AssertionCheck, { type: 'jsonShape' }>, assertionName: string): HTMLElement[] {
  if (check.shape.types.length === 0) {
    return [createElement('span', { class: 'muted small' }, t('contract.emptyCheckHint'))];
  }
  return [
    createElement('span', { class: 'small contract-check-summary', title: check.urlPattern }, describeJsonShapeCheck(check)),
    createElement('button', {
      type: 'button', class: 'btn contract-types-button', 'data-action': 'generate-types-from-reference',
      onclick: () => void openGenerateTypesDialog(check.shape, getSuggestedTypeName(check.urlPattern) || assertionName, check.sampleCount),
    }, createIcon('braces', { tone: 'outgoing' }), ` ${t('contract.generateTypes')}`),
  ];
}
