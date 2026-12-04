// Gera os ícones da extensão (barra do navegador, chrome://extensions) a partir do ícone com fundo
// laranja (assets/webhuttbr-icon.png) e a marca do README a partir do mascote transparente
// (assets/webhuttbr-mascot.png). Precisa do ImageMagick 7 (`magick`).
// Rodar depois de trocar a arte: npm run icons
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mascotSource = path.join(root, 'assets/webhuttbr-mascot.png');
const iconSource = path.join(root, 'assets/webhuttbr-icon.png');

/**
 * Corta a borda transparente e centraliza num quadrado: o mascote ocupa o ícone inteiro.
 * Em 16/32 px um pouco de nitidez extra compensa a redução grande.
 */
function writeSquareImage(source, size, target, { trim = true } = {}) {
  mkdirSync(path.dirname(target), { recursive: true });
  execFileSync('magick', [
    source,
    // O ícone já é quadrado com fundo laranja: recortar a borda "uniforme" comeria o fundo.
    ...(trim ? ['-trim', '+repage'] : []),
    '-background', 'none', '-gravity', 'center',
    '-resize', `${size}x${size}`,
    '-extent', `${size}x${size}`,
    ...(size <= 32 ? ['-unsharp', '0x0.6+0.8+0'] : []),
    '-strip',
    `PNG32:${target}`,
  ]);
  console.log(`  ${path.relative(root, target)} (${size}px)`);
}

for (const size of [16, 32, 48, 128]) {
  writeSquareImage(iconSource, size, path.join(root, `src/static/icons/icon-${size}.png`), { trim: false });
}
writeSquareImage(mascotSource, 256, path.join(root, 'docs/webhuttbr-mark.png'));
