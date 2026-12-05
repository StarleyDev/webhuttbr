/**
 * Pseudo-localização e placeholder de imagem (Testes da página). Sem imports: este arquivo entra no
 * script injetado nas abas (`page-tests.js`), que precisa ficar pequeno.
 *
 * "Salvar" → "[Šåļṽåŕ~~~~]": letras acentuadas (acha fonte sem o glifo e texto que não passou pela
 * tradução), colchetes (acha corte no começo ou no fim) e til para esticar (acha layout que quebra
 * quando a tradução é mais longa, como do inglês para o alemão).
 */

const ACCENTED_LETTERS: Record<string, string> = {
  a: 'å', b: 'ƀ', c: 'ç', d: 'ð', e: 'é', f: 'ƒ', g: 'ĝ', h: 'ĥ', i: 'î', j: 'ĵ', k: 'ķ', l: 'ļ', m: 'ɱ',
  n: 'ñ', o: 'ö', p: 'þ', q: 'ǫ', r: 'ŕ', s: 'š', t: 'ţ', u: 'û', v: 'ṽ', w: 'ŵ', x: 'ẋ', y: 'ý', z: 'ž',
  A: 'Å', B: 'Ɓ', C: 'Ç', D: 'Ð', E: 'É', F: 'Ƒ', G: 'Ĝ', H: 'Ĥ', I: 'Î', J: 'Ĵ', K: 'Ķ', L: 'Ļ', M: 'Ṁ',
  N: 'Ñ', O: 'Ö', P: 'Þ', Q: 'Ǫ', R: 'Ŕ', S: 'Š', T: 'Ţ', U: 'Û', V: 'Ṽ', W: 'Ŵ', X: 'Ẋ', Y: 'Ý', Z: 'Ž',
};

/**
 * Quantos `~` acrescentar: textos curtos crescem mais na tradução (botão "OK" vira "Aceptar"). Até 10
 * caracteres, +60%; até 20, +40%; acima, +30% (arredondado para cima).
 */
export function getPseudoPaddingLength(length: number): number {
  if (length <= 0) return 0;
  if (length <= 10) return Math.ceil(length * 0.6);
  if (length <= 20) return Math.ceil(length * 0.4);
  return Math.ceil(length * 0.3);
}

/** O texto tem alguma letra (número, pontuação e espaço sozinhos ficam como estão). */
export function hasTextLetters(text: string): boolean {
  return /\p{L}/u.test(text);
}

/**
 * Versão pseudo-localizada do texto, com os espaços das pontas preservados (o espaço entre dois
 * nós de texto faz parte do layout). Texto sem letras volta igual.
 */
export function pseudoLocalizeText(text: string): string {
  if (!hasTextLetters(text)) return text;
  const leading = /^\s*/.exec(text)![0];
  const trailing = /\s*$/.exec(text.slice(leading.length))![0];
  const core = text.slice(leading.length, text.length - trailing.length);
  const accented = [...core].map((char) => ACCENTED_LETTERS[char] ?? char).join('');
  return `${leading}[${accented}${'~'.repeat(getPseudoPaddingLength([...core].length))}]${trailing}`;
}

/** Marca nas imagens trocadas pelo placeholder (para reconhecer as próprias trocas). */
export const PLACEHOLDER_IMAGE_MARKER = 'webhuttbr-placeholder';

/**
 * SVG cinza com as dimensões escritas no meio (`320×180`), como data URL. Largura/altura inválidas
 * viram 1 (o navegador ainda desenha o retângulo no tamanho do layout).
 */
export function buildPlaceholderImageUrl(width: number, height: number): string {
  const w = Math.max(1, Math.round(Number.isFinite(width) ? width : 1));
  const h = Math.max(1, Math.round(Number.isFinite(height) ? height : 1));
  const fontSize = Math.max(8, Math.min(32, Math.round(Math.min(w, h) / 5)));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" data-${PLACEHOLDER_IMAGE_MARKER}="1">`
    + `<rect width="100%" height="100%" fill="#d4d4d8"/>`
    + `<path d="M0 0L${w} ${h}M${w} 0L0 ${h}" stroke="#a1a1aa" stroke-width="1"/>`
    + `<text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" font-family="system-ui,sans-serif" font-size="${fontSize}" fill="#3f3f46">${w}×${h}</text>`
    + '</svg>';
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** A URL é um placeholder gerado aqui. */
export function isPlaceholderImageUrl(url: string | null | undefined): boolean {
  return !!url && url.startsWith('data:image/svg+xml') && url.includes(PLACEHOLDER_IMAGE_MARKER);
}
