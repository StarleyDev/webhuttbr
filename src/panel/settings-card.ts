/** Cartão das Configurações no estilo do mockup (usado pela aba e pela seção de ambientes). */
import { createElement } from '../shared/dom';

/**
 * Cartão das Configurações (o do mockup): título em negrito, descrição abaixo e, à direita,
 * um selo opcional (ex.: "Ativa" da Máscara LGPD).
 */
export function createSettingsCard(
  header: { title: string | Node; description?: string; aside?: Node | null; id?: string },
  ...children: Array<Node | null | false | undefined>
): HTMLElement {
  return createElement('section', { class: 'settings-card', id: header.id },
    createElement('div', { class: 'settings-card-head' },
      createElement('div', { class: 'settings-card-heading' },
        createElement('h3', { class: 'settings-card-title' }, header.title),
        header.description && createElement('p', { class: 'settings-card-description' }, header.description),
      ),
      header.aside,
    ),
    ...children,
  );
}

