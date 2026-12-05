// Build da extensão: cada entrada vira um IIFE único (sem chunks compartilhados),
// requisito para o content script do mundo MAIN e para o service worker.
import * as esbuild from 'esbuild';
import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const isWatch = process.argv.includes('--watch');
const outdir = 'dist';

const entryPoints = {
  background: 'src/background/index.ts',
  'content-isolated': 'src/content/isolated.ts',
  'content-main': 'src/content/main.ts',
  popup: 'src/popup/popup.ts',
  panel: 'src/panel/panel.ts',
  // Gravação de sessão: o gravador (rrweb) só é injetado na aba durante a gravação, e o player
  // (rrweb-player) só é carregado pelo painel na aba Sessões e embutido no HTML exportado.
  'session-recorder': 'src/content/session-recorder.ts',
  'session-player': 'src/session-player/standalone.ts',
  // Código JS das regras: documento offscreen (embute a sandbox) e a página sandbox.
  offscreen: 'src/offscreen/offscreen.ts',
  sandbox: 'src/sandbox/sandbox.ts',
  // Relatório de bug (janela própria, aberta pelo popup e pelo painel) e o worker da busca no
  // conteúdo da Escuta (lê o IndexedDB fora da tela do painel).
  'bug-report': 'src/bug-report/bug-report.ts',
  'traffic-search-worker': 'src/traffic-search/traffic-search-worker.ts',
  // Viagem no tempo pelo motor CDP: o service worker embrulha com a configuração (Page.addScriptToEvaluateOnNewDocument).
  'time-travel-page': 'src/content/time-travel-cdp.ts',
  // Aba "WebHuttBr" no DevTools: a página do devtools_page só cria o painel (panel.html preso à aba).
  devtools: 'src/devtools/devtools.ts',
  // Link de cenário compartilhado: só na página /importar do site (web.huttbr.com).
  'content-share-import': 'src/content/share-import.ts',
  // Testes da página (pseudo-localização, RTL, placeholder de imagem): injetado só nas abas com teste ligado.
  'page-tests': 'src/content/page-tests-dom.ts',
};

/** @type {esbuild.BuildOptions} */
const options = {
  entryPoints,
  outdir,
  bundle: true,
  format: 'iife',
  target: 'chrome111',
  // Id único por build: os eventos entre content scripts levam esse id, então scripts
  // órfãos de uma versão anterior (extensão recarregada) não conversam com os novos.
  // Parte aleatória: o nome dos eventos da ponte não pode ser adivinhado pelo site a partir da data.
  define: { __BUILD_ID__: JSON.stringify(`${Date.now().toString(36)}${randomBytes(6).toString('hex')}`) },
  // O código da extensão usa sempre o Date real, mesmo com a viagem no tempo trocando window.Date.
  inject: ['src/content/real-date.ts'],
  sourcemap: isWatch ? 'inline' : false,
  logLevel: 'info',
};

/**
 * Editor de código (CodeMirror 6): bundle à parte, minificado (o CodeMirror sem minificar passa de
 * 1 MB), que o painel só carrega quando um campo de código aparece (src/panel/code-field.ts).
 */
/** @type {esbuild.BuildOptions} */
const codeEditorOptions = { ...options, entryPoints: { 'code-editor': 'src/code-editor/code-editor.ts' }, minify: !isWatch };

/**
 * Acrescenta `?v=<hash do arquivo>` às imagens de icons/ referenciadas nos HTML.
 * O navegador guarda o favicon pelo endereço: sem isso, trocar a arte do ícone deixava
 * a aba do painel com o favicon antigo mesmo depois de recarregar a extensão.
 */
async function addVersionToIconUrls() {
  const htmlFiles = (await readdir(outdir)).filter((name) => name.endsWith('.html'));
  for (const name of htmlFiles) {
    const file = path.join(outdir, name);
    const html = await readFile(file, 'utf8');
    const iconPaths = [...new Set([...html.matchAll(/(?:src|href)="(icons\/[^"?]+)"/g)].map((m) => m[1]))];
    let versioned = html;
    for (const iconPath of iconPaths) {
      const hash = createHash('sha256').update(await readFile(path.join(outdir, iconPath))).digest('hex').slice(0, 10);
      versioned = versioned.replaceAll(`"${iconPath}"`, `"${iconPath}?v=${hash}"`);
    }
    await writeFile(file, versioned);
  }
}

async function copyStaticFiles() {
  await cp('src/static', outdir, { recursive: true });
  // A extensão empacotada leva a licença e os avisos de terceiros (Lucide) junto.
  await cp('LICENSE', path.join(outdir, 'LICENSE'));
  await cp('NOTICE', path.join(outdir, 'NOTICE'));
  // CSS do rrweb-player (controles e cursor do vídeo da sessão), sem CDN.
  await mkdir(path.join(outdir, 'vendor'), { recursive: true });
  await cp('node_modules/rrweb-player/dist/style.css', path.join(outdir, 'vendor', 'rrweb-player.css'));
  await addVersionToIconUrls();
}

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await copyStaticFiles();

if (isWatch) {
  const ctx = await esbuild.context({
    ...options,
    plugins: [{ name: 'copy-static', setup: (b) => b.onEnd(copyStaticFiles) }],
  });
  await ctx.watch();
  const codeEditorContext = await esbuild.context(codeEditorOptions);
  await codeEditorContext.watch();
} else {
  await esbuild.build(options);
  await esbuild.build(codeEditorOptions);
}
