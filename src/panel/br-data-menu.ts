/**
 * "Inserir dado brasileiro" no editor do body: lista recolhível das variáveis de br-data.ts
 * ({{cpf}}, {{cnpj.formatado}}, {{celular}}…), agrupadas, com um campo de rótulo opcional
 * (`#cliente` repete o mesmo valor na resposta). Cada botão insere a variável no cursor.
 */
import { BRAZILIAN_VARIABLE_NAMES, resolveBrazilianVariable } from '../shared/br-data';
import { createElement } from '../shared/dom';
import { t, type TranslationKey } from '../shared/i18n';
import { createIcon } from '../shared/icons';

/** Grupos do menu: prefixo da variável → título. A ordem é a de BRAZILIAN_VARIABLE_NAMES. */
const MENU_GROUPS: Array<{ titleKey: TranslationKey; names: string[] }> = [
  { titleKey: 'brData.groupDocuments', names: ['cpf', 'cpf.formatado', 'cnpj', 'cnpj.formatado', 'cnpj.alfanumerico', 'cnpj.alfanumerico.formatado', 'rg', 'rg.formatado'] },
  { titleKey: 'brData.groupPerson', names: ['nome', 'nome.completo', 'sobrenome', 'email', 'dataNascimento', 'dataNascimento.br'] },
  { titleKey: 'brData.groupContact', names: ['telefone', 'telefone.formatado', 'celular', 'celular.formatado'] },
  { titleKey: 'brData.groupAddress', names: ['endereco', 'logradouro', 'bairro', 'cidade', 'uf', 'cep', 'cep.formatado'] },
  { titleKey: 'brData.groupPix', names: ['pix', 'pix.email', 'pix.cpf', 'pix.cnpj', 'pix.telefone'] },
  { titleKey: 'brData.groupDates', names: ['data', 'data.br'] },
];

/** Rótulo digitado → sufixo `#rótulo` (só letras, números, `_` e `-`; vazio = sem sufixo). */
export function getBrazilianVariableLabelSuffix(label: string): string {
  const clean = label.trim().replace(/[^\w-]/g, '');
  return clean ? `#${clean}` : '';
}

/** Abertura do menu entre redesenhos do editor (o autosave redesenha a tela). */
let isMenuOpen = false;

/**
 * Menu recolhível com as variáveis. `insertText` põe o texto no cursor do textarea do body.
 * Variáveis que não estiverem em nenhum grupo (versões futuras) vão num grupo "Outros".
 */
export function renderBrazilianDataMenu(insertText: (text: string) => void): HTMLElement {
  const labelInput = createElement('input', {
    type: 'text', class: 'mono br-data-label', placeholder: t('brData.labelPlaceholder'), spellcheck: 'false',
    'aria-describedby': 'br-data-label-help', maxlength: 30,
  });
  const grouped = new Set(MENU_GROUPS.flatMap((group) => group.names));
  const others = BRAZILIAN_VARIABLE_NAMES.filter((name) => !grouped.has(name));
  const groups = others.length ? [...MENU_GROUPS, { titleKey: 'brData.groupOthers' as TranslationKey, names: others }] : MENU_GROUPS;

  const renderVariableButton = (name: string) => createElement('button', {
    type: 'button', class: 'template-chip mono br-data-chip', 'data-br-variable': name,
    // Exemplo sorteado na hora, para mostrar o formato sem precisar de um texto por variável.
    title: t('brData.chipTitle', { example: resolveBrazilianVariable(name) ?? '' }),
    // mousedown sem foco: o textarea não perde a posição do cursor antes do clique.
    onmousedown: (e: Event) => e.preventDefault(),
    onclick: () => insertText(`{{${name}${getBrazilianVariableLabelSuffix(labelInput.value)}}}`),
  }, `{{${name}}}`);

  const details = createElement('details', { class: 'br-data-menu' },
    createElement('summary', { class: 'small' }, createIcon('dices', { size: 14 }), ` ${t('brData.title')}`),
    createElement('div', { class: 'stack br-data-body' },
      createElement('div', { class: 'help' }, t('brData.help')),
      createElement('label', { class: 'field br-data-label-field' },
        createElement('span', { class: 'small' }, t('brData.labelLabel')),
        labelInput,
        createElement('span', { class: 'help', id: 'br-data-label-help' }, t('brData.labelHelp')),
      ),
      ...groups.map((group) => createElement('div', { class: 'br-data-group', role: 'group', 'aria-label': t(group.titleKey) },
        createElement('div', { class: 'br-data-group-title' }, t(group.titleKey)),
        createElement('div', { class: 'row wrap template-chips' }, ...group.names.map(renderVariableButton)),
      )),
    ),
  );
  details.open = isMenuOpen;
  details.addEventListener('toggle', () => { isMenuOpen = details.open; });
  return details;
}
