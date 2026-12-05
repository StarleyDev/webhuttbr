# Contributing to WebHuttBr

Thanks for helping. This page is the working agreement: how to build and test, how the
code is laid out, where data lives, and the translation rule.

## Build and load

```bash
npm install
npm run build        # writes dist/
```

1. Open `chrome://extensions` (Brave: `brave://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and pick the `dist/` folder.

While developing, run `npm run watch` and press ↻ on the extension card after each change.
Open tabs do not need a reload: on install and update the extension injects its scripts into
them. If the popup says **"Page engine inactive on this tab"**, use its *Reload tab* link.

## Scripts

| Command | What it does |
|---|---|
| `npm run build` / `watch` | Builds `dist/` |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Unit tests (vitest) |
| `npm run e2e` | Build + end-to-end test in a real browser (`BROWSER_PATH`, default `/usr/bin/brave`; `SCREENSHOT_DIR` for its screenshots) |
| `npm run check` | typecheck + tests + build — run it before every change you hand in |
| `npm run bench` / `bench:browser` | Matching and body-transform microbenchmarks in Node / per-request overhead and panel timings in a real browser (see [docs/performance.md](docs/performance.md)) |
| `npm run screenshots` | Regenerates the README screenshots (`docs/screenshots/*-pt.webp` and `*-en.webp`) with demo data |
| `npm run icons` | Generates the icons (16–128 px) and `docs/webhuttbr-mark.png` from `assets/webhuttbr-mascot.png` (needs ImageMagick) |

A change that touches a visible screen should run `npm run screenshots` so the README does not
show an older interface.

## Layout

```
src/
  background/          service worker
    index.ts             messages, tab events, injection into open tabs
    cdp-engine.ts        CDP engine (attach/detach, Fetch.requestPaused → fulfill)
    capture-recorder.ts  listening: records exchanges from the page engine and CDP (Network)
    curl-executor.ts     runs the request (forbidden headers through a temporary DNR rule)
    hit-log.ts           session log + per-tab badge
    rules-cache.ts       in-memory rule cache (with the group state applied)
    panel-opener.ts      opens the panel or focuses the open one (asked by the popup)
  content/
    isolated.ts          bridge to the extension (chrome.*)
    main.ts              MAIN world entry
    page-engine.ts       page engine: fetch/XHR patch
    page-capture.ts      listening through the page engine
  shared/                types, URL matching, body transforms, cURL parser, storage,
                         listening IndexedDB, listening → rule, groups, icons (Lucide,
                         with tones as in GitHuttBr) and the author credit
    i18n/                languages: pt-BR.ts (reference) and en.ts, typed from it
  panel/                 panel: list/groups (resizable), editor, Postman-style request card,
                         listening, settings and help
  popup/                 popup
  static/                manifest, _locales, HTML, CSS, icons
tests/                   unit tests (vitest)
assets/                  original mascot art (source of the icons)
docs/                    README mark and screenshots (generated)
scripts/                 build (esbuild), e2e and screenshots (puppeteer + Brave), icon generator
```

## Storage

Each piece of data has its own key. Never write a different kind of data into an existing key,
and never read with a fallback between two keys.

| Key / database | Area | Content |
|---|---|---|
| `webhutt.rules` | storage local | `Rule[]` (order = priority) |
| `webhutt.groups` | storage local | `RuleGroup[]` |
| `webhutt.settings` | storage local | `{ enabled }` |
| `webhutt.appearance` | storage local | `{ palette }` (color palette) |
| `webhutt.language` | storage local | `'pt-BR'` or `'en'` (absent = "Automatic", the browser language) |
| `webhutt.panelLayout` | storage local | `{ sidebarWidth }` (rule list width) |
| `webhutt.hitLog` | storage session | last 300 changed responses |
| `webhutt.cdpStatus` | storage session | tabs with the debugger attached, pause by the user, last error |
| `webhutt.listenState` | storage session | active listening, scope and engine (content scripts get it by message) |
| `webhutt-capture` | IndexedDB | recorded requests (`exchanges`, up to 2000) and bodies (`bodies`, up to 1 MB each) |

The internal `webhutt.` prefixes are kept on purpose: renaming the keys would wipe saved rules.
Writes to rules and groups go through `updateRules` / `updateGroups`, which hold a Web Lock
shared by the service worker, the panel and the popup — a plain read-then-write would let two
contexts overwrite each other.

## Translations — every string a user reads is translated

Every user-visible string comes from `src/shared/i18n/`:

- `t('key', { value })` in code; `data-i18n`, `data-i18n-title`, `data-i18n-placeholder`,
  `data-i18n-aria-label` and `data-i18n-alt` in static HTML.
- `pt-BR.ts` is the reference. `en.ts` is typed from it, so a missing translation breaks `tsc`;
  `tests/i18n.test.ts` also checks that both have the same `{placeholders}` and that no English
  string was left in Portuguese by mistake.
- **Interpolate, never concatenate.** Word order differs between languages, so a sentence is one
  key with `{placeholder}` tokens.
- **Module-level lists store the key, not the string.** The language can change while the panel
  is open; a translated string in a top-level array would stay in the old language.
- **The page world and the service worker do not produce text.** They do not know the chosen
  language: the page world writes codes (e.g. `NETWORK_FAILURE_ERROR`), the service worker writes
  data (`CdpErrorInfo`, `isTruncated`, `totalBytes`), and the panel/popup build the sentence.
- The extension name and description (store, `chrome://extensions`, debugging bar) live in
  `src/static/_locales/`, which Chrome picks by browser language.

## Security notes

- The page world (where the site's own JavaScript runs) only receives `PageEngineRule`: what is
  needed to apply a rule. The saved cURL — which can hold another site's Cookie and Authorization —
  never leaves the extension.
- The bridge between content-script worlds uses event names with a random part per build, and
  keeps the original `dispatchEvent`, `CustomEvent` and `JSON` functions, so a site cannot listen
  in or tamper with them.
- A rule that fails to apply falls back to the original request: a broken rule must never break
  the site.

## Commits

[Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `chore:`…
One concern per change.
