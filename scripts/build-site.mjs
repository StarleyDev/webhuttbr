// Gera o site estático do WebHuttBr em dist-site/, no mesmo modelo do site do GitHuttBr.
// Uso: npm run site   (depois: npx serve dist-site, para ver no navegador)
//
// Páginas, em inglês na raiz e em português em pt-BR/:
//   index.html    página inicial
//   help.html     ajuda — o MESMO texto da aba Ajuda da extensão (src/shared/help-sections.ts + help.*)
//   privacy.html  política de privacidade (a Chrome Web Store pede o endereço dela)
//   importar.html recebe o link de cenário compartilhado (#1.…): com a extensão instalada, o content
//                 script dela (src/content/share-import.ts) mostra o botão de importar; sem ela, instruções
import { build } from 'esbuild';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import siteEn from './site-i18n/en.mjs';
import sitePt from './site-i18n/pt-BR.mjs';

/** Endereço público do site: vai nas tags og:image e hreflang. Troque se publicar em outro domínio. */
const SITE_URL = 'https://web.huttbr.com';
/** Link da extensão na Chrome Web Store. Enquanto for null, o site mostra "Em breve" e aponta para a instalação pelo código. */
const STORE_URL = null;
const REPO_URL = 'https://github.com/StarleyDev/webhuttbr';
const SPONSOR_URL = 'https://github.com/sponsors/StarleyDev';
const AUTHOR_URL = 'https://github.com/StarleyDev';
const AUTHOR_NAME = 'Starley - Mestre Jedi';
/** Data da política de privacidade: mude quando o texto dela mudar. */
const PRIVACY_UPDATED = '2026-12-04';

const OUT = path.resolve('dist-site');
const { version } = JSON.parse(await readFile('package.json', 'utf8'));

// ── Conteúdo da extensão (TypeScript) ───────────────────────────────────────
// O esbuild empacota os dicionários e as seções da Ajuda num módulo só, importado daqui.
const bundled = await build({
  stdin: {
    contents: `export { ptBR } from './src/shared/i18n/pt-BR';
export { en } from './src/shared/i18n/en';
export { HELP_SECTIONS } from './src/shared/help-sections';`,
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
});
const extension = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);

/**
 * Cada idioma: textos do site, dicionário da extensão, pasta de saída e o sufixo das capturas.
 * O primeiro é o padrão (raiz do site).
 */
const LANGUAGES = [
  { code: 'en', dir: '', site: siteEn, dict: extension.en, shot: 'en', dictFile: 'en.ts' },
  { code: 'pt-BR', dir: 'pt-BR/', site: sitePt, dict: extension.ptBR, shot: 'pt', dictFile: 'pt-BR.ts' },
];

/** Os dois arquivos de textos do site precisam ter as mesmas chaves (e listas do mesmo tamanho). */
function assertSameShape(a, b, where = 'site-i18n') {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) throw new Error(`${where}: listas de tamanhos diferentes`);
    a.forEach((item, i) => assertSameShape(item, b[i], `${where}[${i}]`));
    return;
  }
  if (typeof a === 'object' && a !== null) {
    const keysA = Object.keys(a).sort().join();
    const keysB = Object.keys(b ?? {}).sort().join();
    if (keysA !== keysB) throw new Error(`${where}: chaves diferentes entre en.mjs e pt-BR.mjs`);
    for (const key of Object.keys(a)) assertSameShape(a[key], b[key], `${where}.${key}`);
  }
}
assertSameShape(siteEn, sitePt);

// ── Ajudantes ──────────────────────────────────────────────────────────────
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fill = (text, values) => text.replace(/\{(\w+)\}/g, (match, name) => (name in values ? values[name] : match));

/** Largura × altura de um .webp (VP8, VP8L ou VP8X), para as tags <img> não pularem ao carregar. */
function readWebpSize(buffer) {
  const chunk = buffer.toString('ascii', 12, 16);
  if (chunk === 'VP8X') return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  if (chunk === 'VP8 ') return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  const bits = buffer.readUInt32LE(21);
  return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
}

const ICON = {
  globe: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>',
  github: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M12 .5a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-6 0-1.2.5-2.3 1.2-3.1-.1-.4-.5-1.6.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17.3 4.6 18.3 5 18.3 5c.7 1.6.2 2.8.1 3.2.8.8 1.2 1.9 1.2 3.1 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 .5Z"/></svg>',
  puzzle: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19.4 14.9c-.3.3-.8.4-1.2.2a2.5 2.5 0 1 0 0-4.2c.4-.2.9-.1 1.2.2l1.6 1.6c.6.6.6 1.6 0 2.2l-1.6 1.6c-.3.3-.4.8-.2 1.2a2.5 2.5 0 1 1-4.2 0c.2-.4.1-.9-.2-1.2L13.2 15c-.6-.6-1.6-.6-2.2 0l-1.6 1.6c-.3.3-.8.4-1.2.2a2.5 2.5 0 1 0 0 4.2"/><path d="M4.6 9.1c.3-.3.8-.4 1.2-.2a2.5 2.5 0 1 0 0-4.2c-.4.2-.9.1-1.2-.2L3 3"/></svg>',
  check: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
};

// ── Peças comuns ───────────────────────────────────────────────────────────
function renderHead(lang, page, { title, description, forceDark = false }) {
  const alternates = LANGUAGES.map((l) =>
    `<link rel="alternate" hreflang="${l.code}" href="${SITE_URL}/${l.dir}${page === 'index' ? '' : `${page}.html`}" />`).join('\n');
  const ogImage = existsSync(path.join(OUT, `assets/og-image-${lang.shot}.jpg`))
    ? `<meta property="og:image" content="${SITE_URL}/assets/og-image-${lang.shot}.jpg" />\n<meta name="twitter:card" content="summary_large_image" />`
    : '';
  const themeColor = forceDark
    ? '<meta name="color-scheme" content="dark" />\n<meta name="theme-color" content="#121110" />'
    : '<meta name="color-scheme" content="light dark" />\n<meta name="theme-color" content="#fbf8f4" media="(prefers-color-scheme: light)" />\n<meta name="theme-color" content="#121110" media="(prefers-color-scheme: dark)" />';
  return `<!doctype html>
<html lang="${lang.code}" dir="ltr"${forceDark ? ' class="dark"' : ''}>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}" />
<meta property="og:title" content="${escapeHtml(title)}" />
<meta property="og:description" content="${escapeHtml(description)}" />
<meta property="og:type" content="website" />
${ogImage}
${themeColor}
<link rel="icon" href="${lang.base}assets/webhuttbr-mark.png" />
<link rel="stylesheet" href="${lang.base}styles.css" />
${alternates}
<link rel="alternate" hreflang="x-default" href="${SITE_URL}/${page === 'index' ? '' : `${page}.html`}" />
</head>`;
}

function renderLanguageMenu(lang, page) {
  return `<details class="nav-lang">
      <summary aria-label="${escapeHtml(lang.site.languageLabel)}" title="${escapeHtml(lang.site.languageLabel)}">
        ${ICON.globe}
        <span>${lang.site.languageShort}</span>
      </summary>
      <div class="nav-lang-list">
${LANGUAGES.map((l) => `          <a${l === lang ? ' aria-current="true"' : ''} href="${lang.base}${l.dir}${page}.html" lang="${l.code}" hreflang="${l.code}">${l.site.languageName}</a>`).join('\n')}
      </div>
    </details>`;
}

function renderNav(lang, page) {
  const s = lang.site;
  const installHref = STORE_URL ?? `${lang.base}${lang.dir}index.html#install`;
  return `<header class="nav">
  <div class="nav-inner">
    <a class="brand" href="${lang.base}${lang.dir}index.html">
      <img src="${lang.base}assets/webhuttbr-mark.png" alt="" width="28" height="28" />
      <span class="brand-name">Web<span>HuttBr</span></span>
    </a>
    <nav>
      <a href="${lang.base}${lang.dir}help.html">${s.navHelp}</a>
      <a class="nav-extra" href="${REPO_URL}">${s.navGitHub}</a>
      <a class="nav-extra" href="${SPONSOR_URL}">${s.navSponsor}</a>
    ${renderLanguageMenu(lang, page)}
      <a class="btn small primary" href="${installHref}">${s.navInstall}</a>
    </nav>
  </div>
</header>`;
}

function renderFooter(lang, page) {
  const s = lang.site;
  const author = `<a href="${AUTHOR_URL}">${AUTHOR_NAME}</a>`;
  return `<footer class="foot">
  <nav class="lang-bar wrap">
${LANGUAGES.map((l) => `      <a${l === lang ? ' aria-current="true"' : ''} href="${lang.base}${l.dir}${page}.html" lang="${l.code}">${l.site.languageName}</a>`).join('\n')}
  </nav>
  <div class="foot-inner wrap">
    <p class="foot-brand"><img src="${lang.base}assets/webhuttbr-mark.png" alt="" width="20" height="20" /> <span>${fill(s.footLicense, { author })}</span></p>
    <nav class="foot-links">
      <a href="${REPO_URL}">${s.footSource}</a>
      <a href="${lang.base}${lang.dir}help.html">${s.footHelp}</a>
      <a href="${lang.base}${lang.dir}privacy.html">${s.footPrivacy}</a>
      <a href="${REPO_URL}/issues/new">${s.footIssue}</a>
      <a href="${SPONSOR_URL}">${s.footSponsor}</a>
    </nav>
  </div>
</footer>`;
}

/** Menu de idioma fecha ao clicar fora; seções aparecem ao rolar (sem JS, ficam simplesmente lá). */
const PAGE_SCRIPT = `<script>
  (function () {
    var els = document.querySelectorAll('.reveal')
    if ('IntersectionObserver' in window) {
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target) } })
      }, { rootMargin: '0px 0px -60px 0px' })
      els.forEach(function (el) { io.observe(el) })
    } else {
      els.forEach(function (el) { el.classList.add('in') })
    }
    var menu = document.querySelector('.nav-lang')
    document.addEventListener('click', function (e) { if (menu && menu.open && !menu.contains(e.target)) menu.open = false })
  })()
</script>`;

function renderShot(lang, name, alt, extraClass = 'shot') {
  const { width, height } = lang.shotSizes[name];
  return `<figure class="${extraClass} reveal"><img src="${lang.base}assets/${name}-${lang.shot}.webp" width="${width}" height="${height}" alt="${escapeHtml(alt)}" loading="lazy" decoding="async" /></figure>`;
}

// ── Página inicial ─────────────────────────────────────────────────────────
function renderHome(lang) {
  const s = lang.site;
  const d = lang.dict;
  const hero = lang.shotSizes.rules;
  const primaryCta = STORE_URL
    ? `<a class="btn primary large" href="${STORE_URL}">${ICON.puzzle}<span>${s.ctaStore}</span></a>`
    : `<a class="btn primary large" href="#install">${ICON.puzzle}<span>${s.ctaInstall}</span></a>`;
  const storeCard = STORE_URL
    ? `<div class="dl-files"><a class="btn primary dl-file" href="${STORE_URL}">${s.ctaStore}</a></div>`
    : `<div class="dl-files"><span class="btn ghost dl-file" aria-disabled="true">${s.installStoreSoon}</span></div>`;
  const helpLinks = extension.HELP_SECTIONS.map((section) =>
    `        <a href="help.html#${section.id}">${escapeHtml(d[section.titleKey])}</a>`).join('\n');

  return `${renderHead(lang, 'index', { title: s.metaTitle, description: s.metaDescription, forceDark: true })}
<body class="home">
<script>document.documentElement.classList.add('js')</script>
${renderNav(lang, 'index')}
<main>
  <section class="hero">
    <div class="wrap hero-copy">
      <img class="hero-mascot" src="${lang.base}assets/webhuttbr-mark.png" alt="" width="148" height="148" />
      <p class="pill"><span class="dot" aria-hidden="true"></span>${fill(s.heroPill, { version })}</p>
      <h1>${s.heroTitle}</h1>
      <p class="lede">${s.heroLede}</p>
      <div class="cta">
        ${primaryCta}
        <a class="btn ghost large" href="${REPO_URL}">${ICON.github}<span>${s.ctaSource}</span></a>
      </div>
    </div>
    <figure class="window hero-shot reveal">
      <div class="window-bar" aria-hidden="true"><i></i><i></i><i></i><span>${s.heroWindowTitle}</span></div>
      <img src="${lang.base}assets/rules-${lang.shot}.webp" width="${hero.width}" height="${hero.height}" alt="${escapeHtml(s.heroAlt)}" fetchpriority="high" decoding="async" />
    </figure>
    <div class="wrap">
      <div class="stats reveal">
        <div class="stat"><b>2</b><span>${s.statEngines}</span></div>
        <div class="stat"><b>2</b><span>${s.statLanguages}</span></div>
        <div class="stat"><b>2000</b><span>${s.statRecordings}</span></div>
        <div class="stat"><b>0</b><span>${s.statServers}</span></div>
      </div>
    </div>
  </section>

  <section class="section">
    <div class="wrap">
      <header class="section-head">
        <h2>${s.whatTitle}</h2>
        <p class="sub">${s.whatSub}</p>
      </header>
      <div class="two">
        <ul class="ticks">
${s.whatLeft.map((item) => `        <li>${item}</li>`).join('\n')}
        </ul>
        <ul class="ticks">
${s.whatRight.map((item) => `        <li>${item}</li>`).join('\n')}
        </ul>
      </div>
    </div>
  </section>

  <section class="section alt">
    <div class="wrap">
      <header class="section-head">
        <h2>${s.featuresTitle}</h2>
        <p class="sub">${s.featuresSub}</p>
      </header>
${s.features.map((feature, i) => `      <div class="feature${i % 2 ? ' flip' : ''} reveal">
        <div class="feature-copy">
          <h3>${feature.title}</h3>
          <p>${feature.text}</p>
          <a class="more" href="help.html#${feature.more}">${s.readMore}</a>
        </div>
        ${renderShot(lang, feature.image, feature.title, `shot${feature.image === 'popup' ? ' shot-tall' : ''}`)}
      </div>`).join('\n')}
    </div>
  </section>

  <section class="section">
    <div class="wrap">
      <header class="section-head center">
        <h2>${s.enginesTitle}</h2>
      </header>
      <div class="grid engines">
        <article class="card reveal"><div class="card-body"><span class="card-icon" aria-hidden="true">⚡</span><h3>${s.enginesPageTitle}</h3><p>${s.enginesPageText}</p></div></article>
        <article class="card reveal"><div class="card-body"><span class="card-icon" aria-hidden="true">🛠️</span><h3>${s.enginesCdpTitle}</h3><p>${s.enginesCdpText}</p></div></article>
      </div>
    </div>
  </section>

  <section class="section alt">
    <div class="wrap split">
      <div>
        <h2 class="split-title">${s.privacyTitle}</h2>
        <p class="sub">${s.privacySub}</p>
        <a class="more" href="privacy.html">${s.privacyMore}</a>
      </div>
      <ul class="checks">
${s.privacyChecks.map((c) => `        <li>${ICON.check}<div><b>${c.title}</b><span>${c.text}</span></div></li>`).join('\n')}
      </ul>
    </div>
  </section>

  <section class="section" id="install">
    <div class="wrap">
      <div class="honest reveal">
        <img src="${lang.base}assets/webhuttbr-mark.png" alt="" width="52" height="52" />
        <div>
          <h3>${s.honestTitle}</h3>
          <p>${s.honestText}</p>
        </div>
      </div>
      <header class="section-head center">
        <h2>${s.installTitle}</h2>
        <p class="sub">${s.installSub}</p>
      </header>
      <div class="downloads">
      <div class="dl">
        <div class="dl-os">${ICON.puzzle}<h3>${s.installStoreTitle}</h3></div>
        <p>${s.installStoreText}</p>
        ${storeCard}
      </div>
      <div class="dl">
        <div class="dl-os">${ICON.github}<h3>${s.installSourceTitle}</h3></div>
        <pre class="terminal" dir="ltr"><span>$</span> git clone ${REPO_URL}.git
<span>$</span> cd webhuttbr && npm install && npm run build</pre>
        <ol class="steps">
${s.installSourceSteps.map((step) => `          <li>${step}</li>`).join('\n')}
        </ol>
      </div>
      </div>
    </div>
  </section>

  <section class="section alt">
    <div class="wrap split middle">
      ${renderShot(lang, 'help', s.helpTeaserTitle)}
      <div>
        <h2 class="split-title">${s.helpTeaserTitle}</h2>
        <p class="sub">${s.helpTeaserSub}</p>
        <div class="handbook help-links">
${helpLinks}
        </div>
      </div>
    </div>
  </section>

  <section class="section">
    <div class="wrap">
      <div class="sponsor">
        <img src="${lang.base}assets/webhuttbr-mark.png" alt="" width="104" height="104" />
        <h2>${s.sponsorTitle}</h2>
        <p class="sub">${s.sponsorText}</p>
        <p><a class="btn primary" href="${SPONSOR_URL}">${s.sponsorButton}</a></p>
      </div>
    </div>
  </section>
</main>
${renderFooter(lang, 'index')}
${PAGE_SCRIPT}
</body>
</html>
`;
}

// ── Páginas de texto (ajuda e privacidade) ─────────────────────────────────
/** Layout de documento do GitHuttBr: índice lateral + artigo. */
function renderDocPage(lang, page, { title, description, indexTitle, index, article, editUrl }) {
  const s = lang.site;
  return `${renderHead(lang, page, { title, description })}
<body>
${renderNav(lang, page)}
<div class="doc wrap">
  <aside class="side">
    <details class="side-nav" open>
      <summary>${escapeHtml(indexTitle)}</summary>
      <div class="side-inner">
    <div class="side-group">
${index.map((item) => `      <a href="#${item.id}">${escapeHtml(item.title)}</a>`).join('\n')}
    </div>
      </div>
    </details>
    <script>
      (function () {
        var nav = document.querySelector('.side-nav')
        var narrow = window.matchMedia('(max-width: 899px)')
        var sync = function () { nav.open = !narrow.matches }
        sync()
        narrow.addEventListener('change', sync)
      })()
    </script>
  </aside>
  <main class="doc-body">
    <p class="crumb"><a href="index.html">${s.helpBack}</a></p>
    <article class="prose">
${article}
    </article>
${editUrl ? `    <p class="edit"><a href="${editUrl}">${s.helpEdit}</a></p>` : ''}
  </main>
</div>
${renderFooter(lang, page)}
${PAGE_SCRIPT}
</body>
</html>
`;
}

/** Capturas que ilustram cada seção da ajuda. */
const HELP_SECTION_SHOTS = { listen: 'listen', groups: 'rules', popup: 'popup', data: 'settings' };

function renderHelp(lang) {
  const d = lang.dict;
  const sections = extension.HELP_SECTIONS.map((section) => {
    const list = section.itemKeys?.length
      ? `<${section.isOrdered ? 'ol' : 'ul'}>\n${section.itemKeys.map((key) => `<li>${escapeHtml(d[key])}</li>`).join('\n')}\n</${section.isOrdered ? 'ol' : 'ul'}>`
      : '';
    const shot = HELP_SECTION_SHOTS[section.id];
    const image = shot
      ? `<p><img src="${lang.base}assets/${shot}-${lang.shot}.webp" width="${lang.shotSizes[shot].width}" height="${lang.shotSizes[shot].height}" alt="${escapeHtml(d[section.titleKey])}" loading="lazy" decoding="async"${shot === 'popup' ? ' class="img-narrow"' : ''}></p>`
      : '';
    return `<h2 id="${section.id}">${escapeHtml(d[section.titleKey])}</h2>
${section.paragraphKeys.map((key) => `<p>${escapeHtml(d[key])}</p>`).join('\n')}
${list}
${image}`;
  }).join('\n');
  return renderDocPage(lang, 'help', {
    title: lang.site.helpMetaTitle,
    description: d['help.subtitle'],
    indexTitle: d['help.indexTitle'],
    index: extension.HELP_SECTIONS.map((section) => ({ id: section.id, title: d[section.titleKey] })),
    article: `<h1>${escapeHtml(d['help.title'])}</h1>\n<p>${escapeHtml(d['help.subtitle'])}</p>\n${sections}`,
    editUrl: `${REPO_URL}/blob/main/src/shared/i18n/${lang.dictFile}`,
  });
}

function renderPrivacy(lang) {
  const s = lang.site;
  const date = new Intl.DateTimeFormat(lang.code, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${PRIVACY_UPDATED}T00:00:00Z`));
  const slug = (i) => `privacy-${i + 1}`;
  const article = s.privacyPolicy.map((block, i) => `<h2 id="${slug(i)}">${block.title}</h2>
${(block.paragraphs ?? []).map((p) => `<p>${fill(p, { issues: `${REPO_URL}/issues` })}</p>`).join('\n')}
${block.items ? `<ul>\n${block.items.map((item) => `<li>${item}</li>`).join('\n')}\n</ul>` : ''}`).join('\n');
  return renderDocPage(lang, 'privacy', {
    title: s.privacyMetaTitle,
    description: s.privacySub,
    indexTitle: s.privacyPageTitle,
    index: s.privacyPolicy.map((block, i) => ({ id: slug(i), title: block.title })),
    article: `<h1>${s.privacyPageTitle}</h1>\n<p class="version">${fill(s.privacyUpdated, { date })}</p>\n${article}`,
  });
}

/**
 * Página do link de cenário compartilhado (`/importar#1.…`). O cenário fica no fragmento (não vem ao
 * servidor) e esta página não o lê: o content script da extensão mostra o botão `[data-webhuttbr-import]`
 * e esconde `[data-webhuttbr-missing]`. Sem a extensão, ficam as instruções de instalação.
 */
function renderImport(lang) {
  const s = lang.site;
  const installHref = STORE_URL ?? `${lang.base}${lang.dir}index.html#install`;
  return `${renderHead(lang, 'importar', { title: s.importMetaTitle, description: s.importMetaDescription })}
<body>
${renderNav(lang, 'importar')}
<main class="wrap import-page">
  <article class="prose">
    <h1>${s.importTitle}</h1>
    <p>${s.importLede}</p>
    <p data-import-empty hidden><strong>${s.importNoPayload}</strong></p>
    <div data-import-ready>
      <p><button type="button" class="btn primary large" data-webhuttbr-import hidden>${s.importButton}</button></p>
      <p data-webhuttbr-import hidden>${s.importButtonHint}</p>
      <div data-webhuttbr-missing>
        <h2>${s.importMissingTitle}</h2>
        <p>${s.importMissingText}</p>
        <p><a class="btn primary" href="${installHref}">${s.importMissingInstall}</a></p>
      </div>
    </div>
    <p class="version">${s.importPrivacy}</p>
  </article>
</main>
${renderFooter(lang, 'importar')}
<script>
  (function () {
    var hash = location.hash
    var isScenario = /^#1\.[A-Za-z0-9_-]+$/.test(hash)
    // Link aberto na página em inglês por quem usa o navegador em português: mesma página em pt-BR (o fragmento vai junto).
    if (isScenario && ${lang.dir ? 'false' : 'true'} && /^pt\b/i.test(navigator.language || '')) {
      location.replace('/pt-BR/importar' + hash)
      return
    }
    document.querySelector('[data-import-empty]').hidden = isScenario
    document.querySelector('[data-import-ready]').hidden = !isScenario
    // Trocar de idioma mantém o cenário no endereço.
    document.querySelectorAll('.nav-lang-list a, .lang-bar a').forEach(function (a) { if (isScenario) a.href = a.href.split('#')[0] + hash })
  })()
</script>
${PAGE_SCRIPT}
</body>
</html>
`;
}

// ── Montagem ───────────────────────────────────────────────────────────────
await rm(OUT, { recursive: true, force: true });
await mkdir(path.join(OUT, 'assets'), { recursive: true });

await copyFile('site/styles.css', path.join(OUT, 'styles.css'));
await copyFile('docs/webhuttbr-mark.png', path.join(OUT, 'assets/webhuttbr-mark.png'));
const shotFiles = (await readdir('docs/screenshots')).filter((f) => f.endsWith('.webp'));
for (const file of shotFiles) await copyFile(path.join('docs/screenshots', file), path.join(OUT, 'assets', file));
for (const file of (await readdir('docs')).filter((f) => /^og-image-.*\.jpg$/.test(f))) {
  await copyFile(path.join('docs', file), path.join(OUT, 'assets', file));
}

for (const lang of LANGUAGES) {
  lang.base = lang.dir ? '../' : '';
  lang.shotSizes = {};
  for (const name of ['rules', 'listen', 'settings', 'help', 'popup']) {
    const file = path.join('docs/screenshots', `${name}-${lang.shot}.webp`);
    if (!existsSync(file)) throw new Error(`Falta ${file}. Rode npm run screenshots.`);
    lang.shotSizes[name] = readWebpSize(await readFile(file));
  }
  const dir = path.join(OUT, lang.dir);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'index.html'), renderHome(lang));
  await writeFile(path.join(dir, 'help.html'), renderHelp(lang));
  await writeFile(path.join(dir, 'privacy.html'), renderPrivacy(lang));
  await writeFile(path.join(dir, 'importar.html'), renderImport(lang));
}
// Sem isso, o GitHub Pages passa os arquivos pelo Jekyll.
await writeFile(path.join(OUT, '.nojekyll'), '');

console.log(`🌐 dist-site/ — ${LANGUAGES.length} idiomas × 4 páginas, v${version}${STORE_URL ? '' : ' (sem link da loja ainda)'}`);
