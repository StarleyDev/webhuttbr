// Gera o .zip para enviar à Chrome Web Store a partir do dist/ já construído.
// Uso: npm run package  (faz o build antes)
// Saída: release/webhuttbr-<versão>.zip, com o manifest.json na raiz do zip, como a loja exige.
import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';

const distDir = path.resolve('dist');
const releaseDir = path.resolve('release');

const manifest = JSON.parse(await readFile(path.join(distDir, 'manifest.json'), 'utf8'));

// Tudo que o manifest referencia precisa estar no pacote; a loja recusa o envio se faltar algo.
const referencedFiles = [
  manifest.background.service_worker,
  manifest.action.default_popup,
  manifest.options_ui.page,
  ...Object.values(manifest.icons),
  ...manifest.content_scripts.flatMap((script) => script.js),
  // Código JS das regras: a sandbox do manifest e o documento offscreen que a embute.
  ...(manifest.sandbox?.pages ?? []),
  'offscreen.html',
  `_locales/${manifest.default_locale}/messages.json`,
  'LICENSE',
  'NOTICE',
];
for (const file of referencedFiles) {
  await access(path.join(distDir, file)).catch(() => {
    throw new Error(`Falta no dist/: ${file}. Rode npm run build.`);
  });
}

const zipPath = path.join(releaseDir, `webhuttbr-${manifest.version}.zip`);
await mkdir(releaseDir, { recursive: true });
await rm(zipPath, { force: true });
// -X: sem atributos extras do sistema de arquivos; o zip sai igual em qualquer máquina.
execFileSync('zip', ['-r', '-X', '-q', zipPath, '.'], { cwd: distDir, stdio: 'inherit' });

const { size } = await stat(zipPath);
console.log(`📦 ${path.relative(process.cwd(), zipPath)} (${(size / 1024).toFixed(1)} KB) — versão ${manifest.version}`);
