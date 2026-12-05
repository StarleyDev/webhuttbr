/**
 * Janela "Exportar como código de teste": escolhe as regras (pré-marcadas pela origem: a regra
 * aberta, um grupo ou todas), uma aba por ferramenta (MSW, Playwright, Cypress, Puppeteer) com o
 * código gerado, copiar e baixar o arquivo. A geração fica em shared/test-code (módulo puro).
 */
import { runInDialogQueue } from '../shared/app-dialog';
import { createElement, showToast } from '../shared/dom';
import { createIcon } from '../shared/icons';
import { t } from '../shared/i18n';
import { getGroups, getRules } from '../shared/storage';
import { generateTestCode, TEST_CODE_TOOL_NAMES, TEST_CODE_TOOLS, type TestCodeTool } from '../shared/test-code';
import type { Rule, RuleGroup } from '../shared/types';

export interface TestCodeDialogOptions {
  /** Regras marcadas ao abrir (ids). Vazio = todas. */
  selectedRuleIds: string[];
  /** Regra em edição (pode não estar salva): entra no lugar da versão salva. */
  draftRule?: Rule;
}

/** Baixa um texto como arquivo (o código gerado). */
export function downloadTextFile(text: string, fileName: string, mimeType = 'text/plain'): void {
  const blob = new Blob([text], { type: `${mimeType};charset=utf-8` });
  const link = createElement('a', { href: URL.createObjectURL(blob), download: fileName });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function openTestCodeDialog(options: TestCodeDialogOptions): Promise<void> {
  return runInDialogQueue(async () => {
    const [storedRules, groups] = await Promise.all([getRules(), getGroups()]);
    const draft = options.draftRule;
    const rules = draft
      ? (storedRules.some((rule) => rule.id === draft.id) ? storedRules.map((rule) => (rule.id === draft.id ? draft : rule)) : [...storedRules, draft])
      : storedRules;
    await showTestCodeDialog(rules, groups, options.selectedRuleIds);
  });
}

function showTestCodeDialog(rules: Rule[], groups: RuleGroup[], selectedRuleIds: string[]): Promise<void> {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const selected = new Set(selectedRuleIds.length ? selectedRuleIds.filter((id) => rules.some((rule) => rule.id === id)) : rules.map((rule) => rule.id));
    let tool: TestCodeTool = 'msw';
    let current = { code: '', fileName: '' };

    const dialog = createElement('dialog', { class: 'test-code-dialog', 'aria-labelledby': 'test-code-title', 'data-dialog': 'test-code' });
    const selectionSummary = createElement('summary', {});
    const status = createElement('div', { class: 'small muted test-code-status', role: 'status', 'data-test-code-status': '' });
    const output = createElement('code', {});
    const pre = createElement('pre', {
      class: 'test-code-output mono', tabindex: '0', id: 'test-code-panel', role: 'tabpanel', 'aria-label': t('testCode.outputLabel'),
    }, output);

    const tabs = TEST_CODE_TOOLS.map((value) => createElement('button', {
      type: 'button', role: 'tab', id: `test-code-tab-${value}`, 'aria-controls': 'test-code-panel', 'data-tool': value,
      onclick: () => selectTool(value, false),
    }, TEST_CODE_TOOL_NAMES[value]));
    const tabList = createElement('div', {
      class: 'segmented test-code-tabs', role: 'tablist', 'aria-label': t('testCode.toolsLabel'),
      onkeydown: (e: Event) => {
        const key = (e as KeyboardEvent).key;
        if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') return;
        e.preventDefault();
        const index = TEST_CODE_TOOLS.indexOf(tool);
        const next = key === 'Home' ? 0 : key === 'End' ? TEST_CODE_TOOLS.length - 1
          : (index + (key === 'ArrowRight' ? 1 : -1) + TEST_CODE_TOOLS.length) % TEST_CODE_TOOLS.length;
        selectTool(TEST_CODE_TOOLS[next], true);
      },
    }, ...tabs);

    const refreshCode = () => {
      const chosen = rules.filter((rule) => selected.has(rule.id));
      selectionSummary.textContent = t('testCode.selection', { selected: chosen.length, total: rules.length });
      const generated = generateTestCode(tool, chosen, { groups });
      current = { code: generated.code, fileName: generated.fileName };
      output.textContent = generated.code;
      pre.setAttribute('aria-labelledby', `test-code-tab-${tool}`);
      const parts = [t('testCode.statusRules', { count: generated.ruleCount, file: generated.fileName })];
      if (generated.noteCount) parts.push(t('testCode.statusNotes', { count: generated.noteCount }));
      if (generated.skipped.length) {
        parts.push(t('testCode.statusSkipped', { list: generated.skipped.map((item) => `${item.name} (${item.reason})`).join('; ') }));
      }
      status.textContent = parts.join(' · ');
    };
    const selectTool = (value: TestCodeTool, isFocusMoved: boolean) => {
      tool = value;
      for (const tab of tabs) {
        const isActive = tab.dataset.tool === value;
        tab.classList.toggle('active', isActive);
        tab.setAttribute('aria-selected', String(isActive));
        tab.tabIndex = isActive ? 0 : -1;
        if (isActive && isFocusMoved) tab.focus();
      }
      refreshCode();
    };

    // Lista de regras por grupo (sem grupo por último), com marcar/desmarcar todas.
    const checkboxes: HTMLInputElement[] = [];
    const renderRuleCheckbox = (rule: Rule) => {
      const checkbox = createElement('input', { type: 'checkbox', checked: selected.has(rule.id), 'data-rule-id': rule.id });
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(rule.id);
        else selected.delete(rule.id);
        refreshCode();
      });
      checkboxes.push(checkbox);
      return createElement('label', { class: 'test-code-rule' }, checkbox,
        createElement('span', { class: 'test-code-rule-name' }, rule.name || t('testCode.unnamedRule')),
        createElement('span', { class: 'muted mono test-code-rule-url' }, rule.match.url));
    };
    const sections = [...groups, undefined].map((group) => {
      const groupRules = rules.filter((rule) => (group ? rule.groupId === group.id : !rule.groupId || !groups.some((g) => g.id === rule.groupId)));
      if (groupRules.length === 0) return null;
      return createElement('fieldset', { class: 'test-code-group' },
        createElement('legend', {}, group ? group.name : t('testCode.noGroup')),
        ...groupRules.map(renderRuleCheckbox));
    });
    const setAll = (isChecked: boolean) => {
      for (const checkbox of checkboxes) {
        checkbox.checked = isChecked;
        const id = checkbox.dataset.ruleId!;
        if (isChecked) selected.add(id);
        else selected.delete(id);
      }
      refreshCode();
    };

    const closeButton = createElement('button', { type: 'button', class: 'btn', 'data-action': 'close-test-code', onclick: () => dialog.close() },
      t('testCode.close'));
    dialog.append(createElement('div', { class: 'stack' },
      createElement('h3', { id: 'test-code-title' }, createIcon('code', { tone: 'outgoing' }), ` ${t('testCode.title')}`),
      createElement('p', { class: 'help' }, t('testCode.help')),
      createElement('details', { class: 'test-code-selection' }, selectionSummary,
        createElement('div', { class: 'row test-code-selection-actions' },
          createElement('button', { type: 'button', class: 'btn btn-sm', onclick: () => setAll(true) }, t('testCode.selectAll')),
          createElement('button', { type: 'button', class: 'btn btn-sm', onclick: () => setAll(false) }, t('testCode.selectNone'))),
        createElement('div', { class: 'test-code-rule-list' }, ...sections)),
      tabList,
      status,
      pre,
      createElement('div', { class: 'row app-dialog-actions' },
        closeButton,
        createElement('button', {
          type: 'button', class: 'btn', 'data-action': 'download-test-code',
          onclick: () => {
            downloadTextFile(current.code, current.fileName, 'text/typescript');
            showToast(t('testCode.downloaded', { file: current.fileName }));
          },
        }, createIcon('download', { tone: 'outgoing' }), ` ${t('testCode.download')}`),
        createElement('button', {
          type: 'button', class: 'btn btn-primary', 'data-action': 'copy-test-code',
          onclick: async () => {
            try {
              await navigator.clipboard.writeText(current.code);
              showToast(t('testCode.copied', { tool: TEST_CODE_TOOL_NAMES[tool] }));
            } catch {
              showToast(t('testCode.copyFailed'), 'error');
            }
          },
        }, createIcon('copy'), ` ${t('testCode.copy')}`),
      ),
    ));
    dialog.addEventListener('keydown', (e) => e.stopPropagation());
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
      resolve();
    });
    document.body.append(dialog);
    selectTool('msw', false);
    dialog.showModal();
    tabs[0].focus();
  });
}
