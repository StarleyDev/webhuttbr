/**
 * Testes da página na aba (`page-tests.js`): injetado pelo service worker com chrome.scripting só nas
 * abas com teste ligado (não pesa no content script que roda em toda página). Roda no mundo ISOLATED:
 * mexe no DOM, mas o JS do site não vê nem chama esta API.
 *
 * - Pseudo-localização: troca o texto dos nós de texto visíveis e guarda o original para desfazer;
 *   segue os textos que o site muda ou acrescenta depois (MutationObserver). Não mexe em campos
 *   (input, textarea, select), scripts, estilos, código, atributos nem em conteúdo editável.
 * - RTL: `dir="rtl"` no <html> (o valor anterior volta ao desligar).
 * - Placeholder: cada <img> mostra um SVG cinza com as dimensões dela; o src/srcset original volta ao desligar.
 * - Indicador: pílula fixa no canto (só no frame principal), num shadow root fechado.
 */
import type { PageDomTestsConfig } from '../shared/page-tests';
import { buildPlaceholderImageUrl, isPlaceholderImageUrl, pseudoLocalizeText } from '../shared/pseudo-locale';

interface PageTestsDomApi {
  applyPageTests(config: PageDomTestsConfig): void;
}

const API_KEY = '__webhuttbrPageTests';

/** Onde o texto não é trocado: campos, scripts, código e o que o usuário edita. */
const SKIPPED_TEXT_PARENTS = 'script, style, noscript, template, textarea, select, option, optgroup, code, pre, kbd, samp, iframe, object, canvas, [contenteditable]:not([contenteditable="false"])';

function createPageTestsDom(): PageTestsDomApi {
  let config: PageDomTestsConfig = { pseudoLocale: false, isRtl: false, isImagePlaceholder: false, indicatorText: '' };
  /** Nó de texto trocado → o texto original e o que foi escrito (se o site mudou depois, vale o do site). */
  const changedTexts = new Map<Text, { original: string; pseudo: string }>();
  /** <img> trocada → atributos originais (null = não tinha). */
  const changedImages = new Map<HTMLImageElement, { src: string | null; srcset: string | null; placeholder: string }>();
  /** <source srcset> do <picture> tirado (senão ele ganha do src do placeholder). */
  const removedSourceSets = new Map<HTMLSourceElement, string>();
  /** `dir` do <html> antes do RTL (undefined = RTL não aplicado). */
  let originalDir: string | null | undefined;
  let observer: MutationObserver | undefined;
  let indicatorHost: HTMLElement | undefined;

  // ───── textos ─────

  function isTextNodeSkipped(node: Text): boolean {
    const parent = node.parentElement;
    // Só o que aparece na página (o <title> e o resto do <head> ficam).
    return !parent || !document.body?.contains(parent) || !!parent.closest(SKIPPED_TEXT_PARENTS);
  }

  function pseudoLocalizeTextNode(node: Text): void {
    const known = changedTexts.get(node);
    if (known && node.data === known.pseudo) return;
    if (isTextNodeSkipped(node)) return;
    const original = node.data;
    const pseudo = pseudoLocalizeText(original);
    if (pseudo === original) return;
    changedTexts.set(node, { original, pseudo });
    node.data = pseudo;
  }

  function pseudoLocalizeTree(root: Node): void {
    if (root.nodeType === Node.TEXT_NODE) {
      pseudoLocalizeTextNode(root as Text);
      return;
    }
    if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) pseudoLocalizeTextNode(node as Text);
  }

  function restoreTexts(): void {
    for (const [node, { original, pseudo }] of changedTexts) {
      if (node.data === pseudo) node.data = original;
    }
    changedTexts.clear();
  }

  // ───── imagens ─────

  function replaceImageWithPlaceholder(image: HTMLImageElement): void {
    const current = image.getAttribute('src');
    if (isPlaceholderImageUrl(current) && changedImages.has(image)) return;
    // Ainda carregando: espera o tamanho real (a dimensão é o que o placeholder mostra).
    if (!image.complete) {
      image.addEventListener('load', () => config.isImagePlaceholder && replaceImageWithPlaceholder(image), { once: true });
      image.addEventListener('error', () => config.isImagePlaceholder && replaceImageWithPlaceholder(image), { once: true });
      return;
    }
    const rect = image.getBoundingClientRect();
    const width = image.naturalWidth || Number(image.getAttribute('width')) || rect.width || 150;
    const height = image.naturalHeight || Number(image.getAttribute('height')) || rect.height || 150;
    const placeholder = buildPlaceholderImageUrl(width, height);
    if (!changedImages.has(image)) changedImages.set(image, { src: current, srcset: image.getAttribute('srcset'), placeholder });
    else changedImages.get(image)!.placeholder = placeholder;
    const picture = image.parentElement?.tagName === 'PICTURE' ? image.parentElement : undefined;
    picture?.querySelectorAll('source[srcset]').forEach((source) => {
      removedSourceSets.set(source as HTMLSourceElement, source.getAttribute('srcset')!);
      source.removeAttribute('srcset');
    });
    image.removeAttribute('srcset');
    image.setAttribute('src', placeholder);
  }

  /** O site trocou o src de uma imagem já trocada: o novo vira o original e o placeholder volta. */
  function updateChangedImageSource(image: HTMLImageElement): void {
    const saved = changedImages.get(image);
    const src = image.getAttribute('src');
    if (!saved || isPlaceholderImageUrl(src)) return;
    saved.src = src;
    saved.srcset = image.getAttribute('srcset') ?? saved.srcset;
    replaceImageWithPlaceholder(image);
  }

  function replaceImagesInTree(root: ParentNode): void {
    if (root instanceof HTMLImageElement) replaceImageWithPlaceholder(root);
    root.querySelectorAll?.('img').forEach((image) => replaceImageWithPlaceholder(image));
  }

  function restoreImages(): void {
    for (const [image, saved] of changedImages) {
      if (image.getAttribute('src') !== saved.placeholder) continue;
      if (saved.srcset !== null) image.setAttribute('srcset', saved.srcset);
      if (saved.src !== null) image.setAttribute('src', saved.src);
      else image.removeAttribute('src');
    }
    for (const [source, srcset] of removedSourceSets) source.setAttribute('srcset', srcset);
    changedImages.clear();
    removedSourceSets.clear();
  }

  // ───── observação e indicador ─────

  function handleMutations(mutations: MutationRecord[]): void {
    for (const mutation of mutations) {
      if (mutation.type === 'characterData') {
        if (config.pseudoLocale) pseudoLocalizeTextNode(mutation.target as Text);
      } else if (mutation.type === 'attributes') {
        if (config.isImagePlaceholder && mutation.target instanceof HTMLImageElement) {
          if (changedImages.has(mutation.target)) updateChangedImageSource(mutation.target);
          else replaceImageWithPlaceholder(mutation.target);
        }
      } else {
        for (const node of mutation.addedNodes) {
          if (node === indicatorHost) continue;
          if (config.pseudoLocale) pseudoLocalizeTree(node);
          if (config.isImagePlaceholder && node.nodeType === Node.ELEMENT_NODE) replaceImagesInTree(node as Element);
        }
      }
    }
  }

  function updateObserver(): void {
    const isNeeded = config.pseudoLocale || config.isImagePlaceholder;
    if (!isNeeded) {
      observer?.disconnect();
      observer = undefined;
      return;
    }
    observer ??= new MutationObserver(handleMutations);
    observer.disconnect();
    observer.observe(document.documentElement, {
      subtree: true, childList: true, characterData: config.pseudoLocale,
      ...(config.isImagePlaceholder ? { attributes: true, attributeFilter: ['src', 'srcset'] } : {}),
    });
  }

  function updateIndicator(): void {
    // Só no frame principal: um indicador por aba.
    if (window !== window.top) return;
    if (!config.indicatorText) {
      indicatorHost?.remove();
      indicatorHost = undefined;
      return;
    }
    if (!indicatorHost) {
      indicatorHost = document.createElement('webhuttbr-page-tests');
      indicatorHost.setAttribute('aria-hidden', 'true');
      const shadow = indicatorHost.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = ':host{all:initial;position:fixed;left:8px;bottom:8px;z-index:2147483647;pointer-events:none}'
        + 'div{font:600 11px/1.4 system-ui,sans-serif;color:#fff;background:rgba(124,58,237,.92);padding:3px 9px;border-radius:999px;'
        + 'box-shadow:0 1px 4px rgba(0,0,0,.3);direction:ltr;white-space:nowrap}';
      const pill = document.createElement('div');
      shadow.append(style, pill);
      (indicatorHost as HTMLElement & { pill?: HTMLElement }).pill = pill;
    }
    (indicatorHost as HTMLElement & { pill?: HTMLElement }).pill!.textContent = config.indicatorText;
    if (!indicatorHost.isConnected) document.documentElement.append(indicatorHost);
  }

  function updateDirection(): void {
    const root = document.documentElement;
    if (config.isRtl) {
      if (originalDir === undefined) originalDir = root.getAttribute('dir');
      root.setAttribute('dir', 'rtl');
    } else if (originalDir !== undefined) {
      if (originalDir === null) root.removeAttribute('dir');
      else root.setAttribute('dir', originalDir);
      originalDir = undefined;
    }
  }

  return {
    applyPageTests(next: PageDomTestsConfig): void {
      const previous = config;
      config = { ...next };
      try {
        if (previous.pseudoLocale && !config.pseudoLocale) restoreTexts();
        if (previous.isImagePlaceholder && !config.isImagePlaceholder) restoreImages();
        updateObserver();
        if (config.pseudoLocale) pseudoLocalizeTree(document.body ?? document.documentElement);
        if (config.isImagePlaceholder) replaceImagesInTree(document);
        updateDirection();
        updateIndicator();
      } catch (error) {
        // Teste da página é ajuda visual: nunca pode quebrar o site.
        console.warn('[WebHuttBr] testes da página:', error);
      }
    },
  };
}

const scope = globalThis as typeof globalThis & { [API_KEY]?: PageTestsDomApi };
scope[API_KEY] ??= createPageTestsDom();
