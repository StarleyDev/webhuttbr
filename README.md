<div align="center">

<img src="docs/webhuttbr-mark.png" alt="WebHuttBr" width="120" />

# WebHuttBr

**A response interceptor for Chrome and Brave.**

_Change the status, headers and body the site gets back — or answer with a mock — to test the
screens that are hard to reproduce: the 500, the declined card, the empty list, the slow API._

[![License](https://img.shields.io/badge/license-Apache%202.0-ea580c?style=flat-square)](LICENSE)
![Manifest V3](https://img.shields.io/badge/Manifest-V3-ea580c?style=flat-square)
![Browsers](https://img.shields.io/badge/Chrome%20·%20Brave-116%2B-ea580c?style=flat-square)
![Languages](https://img.shields.io/badge/English%20·%20Português-ea580c?style=flat-square)

**English** · [Português (Brasil)](README.pt-BR.md)

<img src="docs/screenshots/rules-en.webp" alt="The WebHuttBr panel: rules grouped by scenario on the left, the rule editor on the right" width="820" />

</div>

---

> [!WARNING]
> **Honest disclaimer.** WebHuttBr is young. It is tested on **Brave and Chrome 116+, on the
> desktop**; other Chromium browsers should work but are not tested, and Firefox is not supported.
> It is **not in the Chrome Web Store yet**, so you install it from source. The **Page** engine only
> sees calls the site makes from JavaScript; the **Full** engine sees everything, at the price of the
> browser's "is debugging this browser" bar. If it breaks: well, **it works on my machine**.
> PRs welcome. 🧡

## Install

```bash
git clone https://github.com/StarleyDev/webhuttbr.git
cd webhuttbr
npm install
npm run build
```

1. Open `chrome://extensions` (Brave: `brave://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and pick the `dist/` folder.

To update: `git pull && npm run build`, then ↻ on the extension card. Tabs that are already open
keep working — the extension enters them on its own.

## What you get

Everything below is built, tested end to end in a real browser, and in the extension today.

### Rules

| | |
|---|---|
| **Match a request** | URL that *contains*, *starts with*, *equals*, matches a *wildcard* (`*`) or a *regex*, plus the method. **Test pattern** tells you whether a URL would be intercepted before you save. |
| **More conditions** | Match only one **GraphQL operation** (`operationName`) on a shared `/graphql`, only when the request body contains some text, only with certain **headers or query params** (`X-Tenant: acme*`, `page=2`), only on the **first N calls** or only on **part of them** (*30% failure*) — when it does not match, the next rule applies. |
| **Responses in sequence** | The 1st call gets one response, the 2nd another, the 3rd another: *fail, fail, succeed* in a single rule, repeating the last one or starting over. |
| **Only when the server responds** | In change mode, touch only `5xx` responses (or `500, 502-504`) and swap the error for a friendly message; everything else arrives as it came. |
| **Change, mock or fail** | *Change the real response*: the request goes to the server and what comes back is changed. *Mock*: the request never leaves the browser and the rule is the answer. *Network failure*: offline, timeout, connection refused, or a request that never answers. |
| **WebSocket / SSE** | *WebSocket / SSE* mode (Page engine): simulate a WebSocket or EventSource with no server (messages with delays, named SSE events, loop, close at the end) or connect for real and change each incoming message (replace, JSON fields, regex). |
| **Change the request** | Before it leaves: **redirect** to another URL (production → `localhost`; with *starts with* only the prefix is swapped, regex groups keep the path), set or remove headers and query params, rewrite the body. |
| **Dynamic mocks** | Turn on variables and the rule fills `{{now}}`, `{{date +1d}}`, `{{uuid}}`, `{{randomName}}`, `{{randomEmail}}`, `{{query.id}}`, `{{header.authorization}}`, `{{body.user.id}}`, `{{hit}}` or `{{vars.baseUrl}}` (from the group) on every request. |
| **Brazilian data and AI mocks** | `{{cpf}}`, `{{cnpj}}` (also the 2026 alphanumeric CNPJ), `{{rg}}`, `{{cep}}`, `{{telefone}}`, `{{celular}}` (add `.formatado` for the mask), `{{nome.completo}}`, `{{email}}`, `{{pix}}`, `{{uf}}`, `{{cidade}}`, `{{endereco}}`, `{{dataNascimento}}`: CPF/CNPJ with **valid check digits**, real area codes and the city's CEP, new on every response; `{{cpf#customer}}` repeats the same value across the response. The GraphQL mock and the OpenAPI import use them for fields named `cpf`, `cep`, `telefone`… **Generate with AI**: describe the body ("5 orders with a Brazilian customer") and Chrome's built-in Gemini Nano writes the JSON locally, with a preview before it goes in — nothing leaves the machine. |
| **Body** | Keep it, replace it all, **change JSON fields by path** (`data.items[0].price`, `$` for the whole document), or swap with a regex. With the *Send* response, the regex shows its matches and the result live, and **Pick a field** builds the JSON path in one click. Switching between the options keeps what you typed. In *Replace*, shortcuts insert `{{…}}` variables at the cursor and a badge tells you live whether the JSON is valid. |
| **Code editor, response library, live file** | Body, JS code, regex, injections and the request body use a real **code editor** (CodeMirror, bundled and loaded only when needed): syntax highlighting, line numbers, folding, auto-indent, search (`Ctrl+F`), JSON errors underlined on their line and autocomplete for `{{…}}` (Brazilian data and `{{env.*}}` included); `Tab` indents and `Esc` then `Tab` leaves the field. The **Responses** area keeps reusable bodies (with optional status and headers) with name and tags — insert a copy or use one **by reference**, so changing it changes every rule that uses it ("used by N rules"). **Always up-to-date file**: link a Replace-by-file rule to a file on disk and every request reads its current content (with *Reauthorize* when the browser asks again). |
| **JS code on the response** | A body option where you write a function `async (request, response, context)` that returns the new body (or `{ status, headers, body }`), to paginate, filter, sum or generate data with logic. It runs in an extension sandbox (offscreen document), never in the page: no network, no site DOM and no `chrome.*`; an error or more than 2 s keeps the original response and logs the error. **Test with the Send response** shows the result before saving. |
| **GraphQL mock from the schema** | Paste an SDL or an introspection JSON (or load a `.graphql`/`.json` file) and a mock rule answers **any** operation on the same `/graphql` with fake data that fits the schema, built only from the requested fields (aliases, fragments, variables, batches and `GET ?query=`): `id` becomes a UUID, `email` an e-mail, `name` a name, `createdAt` a date, lists with 2–3 items; the same query and variables always get the same response, and an unknown field answers `{ errors: [...] }`. **Fixed values** by path (`Query.user.name = "Ana"`) and a query tester right in the editor. Both engines. |
| **In-memory mock (CRUD) and real 429** | A mock rule can become a **REST resource that keeps its data** at a base path (`/api/users`): `GET` lists (filters `?status=active`, pagination `_page`/`_limit` with `X-Total-Count`), `GET /:id`, `POST` creates (201, incremental or UUID id), `PUT`/`PATCH` update, `DELETE` removes (204), 404 for a missing id. The data lives in the service worker — it survives a page reload and is the same in both engines — and the editor shows it, lets you edit it and **reset to the seed**. Any rule can also **rate limit**: after N calls within X seconds it answers **429 with `Retry-After`** until the window frees up (sliding window, counted in the service worker, optionally per page origin), and the Log tags those 429s. |
| **Status, headers, delay** | Turn a 200 into a 401, add or override headers, or hold the response for a few seconds to see your spinners. |
| **Pause to edit, slow connection** | *Pause to edit* (CDP engine) stops the request on the way out and/or back so you change method, URL, headers, body or status live in the **Paused** tab — then continue, continue unchanged or abort (it continues by itself after 60 s). A **bandwidth limit** (slow 3G 50 kbps, 3G 200, 4G 1500) makes the body arrive bit by bit. |
| **Cookies, User-Agent, local file** | Set or remove the **cookies sent** and set **cookies on the response** (path, max-age, SameSite); swap the **User-Agent** with a preset (iPhone, Android, Googlebot, IE11) or your own; serve a **file from disk** (up to 2 MB) as the response, with its Content-Type — a local `.js` or `.json` in place of production. With the Full engine all of it is real headers and works for scripts, images and fonts; with Page the browser only allows `document.cookie` (same host, no HttpOnly), no User-Agent, and files on fetch/XHR. |
| **Preview before saving** | *With the rule applied* compares the real response with what the page will receive: original status → new, delay and the body line by line (honors the sequence and *Only when the server responds*). Closed the panel without saving? The draft comes back when you reopen it. `Ctrl+S` saves, `Ctrl+Enter` sends. |
| **Step-by-step panel** | Areas in an icon bar on the left, rules search at the top (`Ctrl+K`), a five-step editor (*When*, *Request*, *Response*, *Sequence*, *Advanced*) with the actions in its header and the **Live preview** pinned to the right, redoing the before × after on every change. The footer shows active rules, CDP, paused requests and changed responses. |
| **Adjustable panels** | Every side column (rule list, live preview, Listen, Collections, Sessions, Pauses, Help index) has a divider: drag it, use ←/→ or double-click to restore the default. Widths are saved; the icon bar collapses to icons only. |
| **Rules that fail safe** | A rule that cannot be applied lets the original response through — a broken rule never breaks the site. |
| **Personas** | Save a site's state (cookies, HttpOnly included, plus localStorage and sessionStorage) as "admin", "new customer", "full cart", and switch in one click in the panel (the popup's *Personas* shortcut opens it on the tab's site): the current state is wiped, the saved one applied and the tab reloaded. Everything stays in the browser; exporting warns that the file carries real sessions and tokens. |
| **Inject JS and CSS into pages** | Snippets that run on every page whose URL matches a pattern — turn on a `localStorage` feature flag, hide a banner, fill in a test form. CSS applies to open tabs right away and leaves when turned off; JavaScript runs in the page through Chrome's user scripts API (turn on *Allow User Scripts* in the extension details — the editor shows how). Same groups, exported with the rules. |
| **Chaos mode, timers and alerts** | *Chaos* area: random network failures, 5xx, 429, truncated responses and delays on calls no rule handles, on one tab (default) or chosen domains, in either engine, with an optional seed to reproduce and exceptions (e.g. `/auth`); a strong indicator in the status bar and a one-line *Turn off* in the popup. Rules, groups and chaos mode can be turned on *for 5/15/30/60 min* and turn off by themselves (⏱ badge). Listen assertions can raise a system notification when they fail (grouped; click opens the request). |
| **Time travel per tab** | Force another **date and time** (frozen or running from an instant; shortcuts *+1 day*, *+30 days*, *end of month*, *eve of a DST change*), **time zone** (IANA, e.g. `America/Manaus`) and **language** (`navigator.language`, `Intl` defaults, `Accept-Language`) on one tab only — from the panel's *Time* tab (the popup shortcut opens it on the current tab), with saved presets; while it is on, the popup shows a one-line notice with *Turn off*. The badge shows ⏱; it goes away when the tab closes. The Full engine guarantees it before any script on any page; Page does so on https/localhost. |
| **Per-domain proxy and Map Remote** | SwitchyOmega-style: proxy profiles (HTTP, HTTPS, SOCKS4, SOCKS5) and ordered routing rules (`*.company.com` → profile or DIRECT) turned into a PAC script, with a bypass list, a default rule, "everything through one profile", optional saved credentials for HTTP/HTTPS, a *Where does this URL go?* tester and export/import. Map Remote sends a host to another server (e.g. `www.shop.com` → `http://localhost:3000`) keeping path and query, by the browser (navigations too, can keep the `Host`), CDP (invisible to the page) or Page engine (fetch/XHR, with CORS fix). The footer and the popup show when the proxy is on. |
| **Test scripts (QA) and local AI** | A *Test scripts* screen: steps that run with one click and give ✓/✕ (turn a group/scenario on or off, switch environment, time travel preset, persona, open/reload a URL, wait for a request, check that a request did or did not happen, Listen assertions, manual "Passed/Failed" step), with step-by-step progress, cancel, history and a Markdown result for Jira/Azure DevOps; groups, environment and time travel go back to how they were at the end. With Chrome's on-device Gemini Nano: **Explain this failure** in the Listen inspector (4xx/5xx/network error, masked data) and **Summarize session** into steps to reproduce for the bug report — nothing leaves the machine. |
| **CORS and page tests** | Listen explains *why CORS failed* (missing `Access-Control-Allow-Origin`, origin mismatch, `*` with credentials, method/header not allowed, failed or redirected preflight, private network) — the exact browser reason on the Full engine, the page-engine limit spelled out — and *Create a fixing rule* opens **Fix CORS** (CDP group that answers the preflight with 204 and adds the CORS headers). **Block trackers** turns a short editable list (Google Analytics, GTM, Meta Pixel, Hotjar, Clarity, Segment, TikTok, LinkedIn, Mixpanel, Amplitude…) into a group of network-failure or 204 rules. The *Page* screen tests the page itself on one tab: **pseudo-localization** ("Save" → "[Šåṽé~~~]"), **RTL**, broken images, SVG placeholders with the dimensions, delayed images and fonts that fail. |

### Two engines, three scopes

| | |
|---|---|
| **Page (fetch/XHR)** | Swaps the site's JavaScript calls inside the page. No warning, nothing to attach. |
| **Full (CDP)** | Uses the DevTools protocol: HTML, scripts, CSS, images and fetch/XHR. The browser shows its debugging bar while it is on; closing the bar pauses it, and the popup offers *Resume*. |
| **Global or one tab** | A rule applies to every tab, or only to the tab you picked. When that tab closes, the rule turns itself off and can be linked to another tab. |
| **Page domain** | A rule applies only while the tab's open page is on a host such as `*.mysite.com` or `localhost:3000`, in any tab, whatever host the request goes to. |

### Listen, then click

<div align="center">
<img src="docs/screenshots/listen-en.webp" alt="Listen tab: recorded requests on the left, the chosen response on the right with Create rule buttons" width="720" />
</div>

| | |
|---|---|
| **Record the traffic** | Start listening on a tab (or all of them) and use the site as usual: requests show up with headers and bodies. Responses a rule already changed are marked. |
| **A rule in one click** | *Create rule: change response* or *mock* opens the editor with the URL, method, pattern and the **real response body** filled in — you only edit what matters. |
| **Straight into a scenario** | Pick the group new rules go into, and a whole test scenario comes out of one recording. |
| **Copy as cURL** | Any recorded request, ready for the terminal or a teammate. |
| **Assertions and WebSocket/SSE** | *Assertions* checks every recorded request against your contract (status, time, header, JSON field, text in the body): failures get a ✕ in the list, a card in the inspector and a red badge on the icon; *Create assertion from this request* suggests one from real traffic. WebSocket and SSE connections are recorded too, with a message timeline and *Create mock from this connection*, which replays the received messages with the real delays. |
| **gRPC-web and Protobuf** | Listen recognizes gRPC-web (binary and text) and plain Protobuf: the inspector's *gRPC-web · Protobuf* card splits the frames, shows the gRPC status from the trailers and decodes each message raw (field number and wire type) or, with imported `.proto` files, as JSON with field and enum names (the type comes from the `/package.Service/Method` path). *Create mock from this call* re-encodes the edited JSON into a mock with frames and trailers. *gRPC / Protobuf* filter in the list. |
| **JSON contract and type generation** | *Save as contract reference* stores the JSON shape of a recorded response (fields, types, optionals, array items; no values) for its route, with ids in the path generalized (`/users/123` → `/users/:id`); every later response is compared and missing fields, new fields, changed types and unexpected nulls show up in a field / expected / actual table, with the assertion ✕ and badge. *Generate types* turns a response (or all samples of the reference) into TypeScript interfaces, a Zod schema or JSON Schema, ready to copy. |
| **Force feature flags** | *Feature flags* in Listen lists the flags the site's SDK fetched (LaunchDarkly, including its SSE stream; Unleash; ConfigCat; or your own JSON with a URL and path) and forces a value with a switch or a field. Under the hood they are regular JSON Patch rules in a *Feature flags* group, in both engines. |
| **DevTools tab, analytics and JWT** | A *WebHuttBr* tab inside DevTools (F12) with Listen and the rules bound to the inspected tab, in DevTools' light/dark theme. *Analytics* in Listen decodes GA4 (`/g/collect`, `ep.*`/`epn.*`/`up.*`, batches), Universal Analytics, GTM, Meta Pixel, Segment, TikTok, LinkedIn, Mixpanel and Amplitude hits — event, parameters, page, ids (privacy-masked) and failures. The inspector decodes JWTs (dates, "expires in", roles) and creates rules that swap the `Authorization`/cookie for an expired, re-claimed or unsigned token; the signature is not verified or recreated, so it tests 401/403 handling. |
| **Filter and export** | By text, type (including **GraphQL**, marked with a GQL badge), status range or only those changed by a rule; what is on screen goes out as **HAR**, which opens in DevTools and comes back through Import. The tab shows how many requests were recorded. |
| **Record a session for a bug report** | *Record session* in the popup films the tab — a DOM video (rrweb) with its network calls and console messages — and the **Sessions** tab plays it back with both lists synced to the timeline; export it as JSON or as a self-contained **HTML player** that opens in any browser. Passwords are never recorded and the LGPD mask also covers text fields, CPF and tokens. |
| **One-click bug report** | *Bug report* in the popup (current tab) or in the panel (Listen, Sessions) opens a window with a preview and checkboxes and builds a **.zip** (RELATORIO.md, HAR, screenshot, console, active rules) plus **Markdown** ready to paste into Jira or Azure DevOps — Summary, Steps (from the recorded session), Expected, Actual, Environment, failed requests and active rules, all under the LGPD mask. Listen also gets **Search content** (Ctrl+Shift+F): a text or regex across URLs, headers and bodies of every recording, with the match highlighted in the inspector. |
| **Recordings: offline replay and diff** | *Save recording* in Listen stores what the list shows under a name. In the **Recordings** tab, each one becomes an **offline replay** (a group of mocks returning every recorded response by URL, method and body, repeated calls in sequence and the option to fail what was not recorded; page or full engine) or is **compared** with another (only in one, status, timing, JSON shape and headers, with filters and Markdown). *Compare environments* (Listen or Collections) sends the same request to 2 to 4 environments and shows the responses side by side, with a field-by-field diff. |

### A request card, Postman-style

| | |
|---|---|
| **Import cURL** | Paste *Copy as cURL* from DevTools: method, URL, headers and body are filled in. |
| **Send** | Makes the real call — Cookie and User-Agent included — and shows status, time, size and headers. |
| **Use as rule body** | The real response becomes the starting point of the rule. |

### Organize

| | |
|---|---|
| **Ready-made scenarios** | A **Scenarios** gallery (rule list, popup and the welcome screen on install): *API down*, *error 500*, *expired session 401*, *no permission 403*, *empty list*, *slow API*, *3G connection*, *intermittent failure*, *retry (fails twice, then works)* and *rate limit 429*. Enter the URL (the current tab is suggested) and it becomes a group, already on, at the top of the list. |
| **Groups** | One scenario per group (*Payment declined*, *Empty cart*), turned on and off at once. **Drag** a rule onto a group to move it there. |
| **Priority** | Order is priority: the first active rule that matches wins. Arrows move a rule up and down. |
| **A list that fits** | Search goes deep: name, URL, response headers, body content, GraphQL operation and header/query conditions. Filter by scope, *active only*, *mock or network failure* or *with delay*, and drag the list's edge to make it wider. `Ctrl/⌘+K` jumps to the search of the current tab. |
| **Risky rules warning** | With the extension on, an amber strip below the header lists active rules with a delay of 1 s or more or a simulated network failure — click a name to open the rule, or hide it until the list changes. |
| **Confirmations in the extension's look** | Delete, discard and group/collection names ask in a window of the extension itself (also in the popup), not the browser's grey box: `Enter` confirms, `Esc` cancels, and when something gets deleted the focus starts on *Cancel*. |
| **Group variables** | `{{vars.baseUrl}}`, `{{vars.token}}`: one set per group. Change a value and every rule in the group follows (dev → staging). |
| **Environments** | Create as many as you want (Dev, Staging, Localhost…) with variables like `{{env.baseUrl}}` and pick the active one at the top of the panel: every rule with variables switches right away, without saving any. |
| **Rules as code and sync** | Settings → Project folder writes rules, groups and environments as stable JSON in the repository's `.webhutt/` folder (pull/write with preview and conflicts); Sync between computers uses the browser account (`chrome.storage.sync`, off by default). Secrets never leave the browser. |
| **Export / import** | Every rule and group in one JSON file, or **just one group** to send a scenario to a teammate. Imports are checked field by field; incomplete rules are skipped and counted. **Import a HAR** from DevTools and every fetch/XHR call becomes a mock, in a new group that starts off. |
| **Import from other apps** | **Requestly** rules (Redirect, Headers, Modify Response/Request Body, Query Param, Delay, Cancel, User-Agent), **ModHeader** profiles (headers and cookies), **Charles** **Map Remote** and **Rewrite** (.xml/.config) and **Postman v2.1** collections (a request with a response example becomes a mock). They come into new groups that start off; what has no match is listed in a report. |
| **Mocks from OpenAPI / Swagger** | Import an **OpenAPI 3.0/3.1** or **Swagger 2.0** contract (JSON or YAML), pick the operations from a list (tag, method, path, "select all") and each one becomes a mock: a path with `{parameter}` becomes a regex, 2xx status, `Content-Type` and the example body (or one generated from the schema, with `{{uuid}}`/`{{date}}`). A new group that starts off, named after the API and its version; contract host or any host. |
| **API collections** | A **Collections** tab with saved requests outside the rules: the same request card (Params, Headers, Body, Send), "Create rule from this request", "Save to collection…" from a rule card or from Listen, import (own format or Postman v2.1) and export with the LGPD Mask. |
| **Test code, links, Postman/Insomnia** | **Export rules as test code** for MSW, Playwright, Cypress and Puppeteer (mock, delay, network failure, sequence, JSON patch over the real response; what has no equivalent becomes a comment). **Share a group by link** (`web.huttbr.com/importar#…`, compressed in the fragment, privacy mask, confirmation and JS code highlighted before importing). Collections **import and export Postman v2.1 and Insomnia v4** with folders, variables and auth. |
| **Long lists stay short** | Headers, params and JSON operations show six rows and scroll the rest, so a request with twenty headers does not push the editor away. |
| **Log** | Every response changed in this browser session, with the rule that acted. Click to see **before × after**: original status, redirect and the body line by line. **Export log (JSON)** downloads the entries; the tab shows how many there are. |
| **History, trash, usage, shortcuts** | Every save keeps the previous version (up to 20 per rule): **History** in the editor compares any version with the current one and restores it. Deleted rules stay **7 days in the trash** (*Undo* right after, or *Trash* at the end of the list). Each rule shows how many times it acted (`37×`: today, total, last time) and the **Never acted** filter finds forgotten rules. Global shortcuts: `Alt+Shift+W` turns the extension on/off, `Alt+Shift+P` opens the panel, plus one (no default key) for the last used group. |
| **Command palette** | `Ctrl+Shift+P` (`⌘⇧P` on Mac) searches every action by name, fuzzy and accent-insensitive: go to a screen, new rule/group/injection, open a rule, group or collection, turn the extension, a group, a rule or Listen on/off, switch environment, palette or language. Recent first, shortcut shown next to each one. |
| **cURL ↔ rule** | Paste a cURL (Chrome's bash or cmd format) and get a rule matching its URL and method, a mock with the body you type, or a collection request. Back the other way, **Copy as** cURL (bash/cmd), fetch, axios, HTTPie or PowerShell — masked when the LGPD Mask is on. |

### The popup

<div align="center">
<img src="docs/screenshots/popup-en.webp" alt="The popup: groups, the rules that apply to the current tab and the latest changed responses" width="300" />
</div>

What applies to the tab you are on, without clutter: title, URL and engine on one line, *Record
session* and *Listen to this tab* side by side, its rules inside their groups (each rule and each
group with its own switch), the latest changed responses and the panel opened at the right place —
*Personas* and *Time travel* open the panel already on this tab, and an open panel is reused.

### Make it yours

<div align="center">
<img src="docs/screenshots/settings-en.webp" alt="Settings: language and color palettes" width="720" />
</div>

**English or Portuguese (Brazil)** — or *Automatic*, following the browser — switched live in
the panel and popup · **seven color palettes**, with *Capybara*, the mascot's orange, as the
default · a **Help** tab that explains every part and its limits, one click from the **?** in the popup.

**Keyboard and contrast:** every action is reachable with Tab and a visible focus ring, ↑/↓ walk the
rule list, Enter opens a rule, Esc closes menus, and all seven palettes pass WCAG AA contrast
(checked by `scripts/contrast-check.mjs` on every `npm run check`).

## Your data stays yours

WebHuttBr has no backend. Rules, recordings and the log live in this browser's extension storage
and are never sent anywhere. The only requests it makes are the ones you ask for (*Send* on a
request card).

- **The site sees only what a rule needs.** The page receives the match and the response to
  deliver; the cURL saved with a rule — which can hold another site's Cookie and Authorization —
  stays inside the extension.
- **The bridge cannot be listened to.** The extension's messages inside the page use names
  generated anew on every build and keep their own copies of the browser functions they rely on.
- **Exports are plain JSON.** A rule's saved cURL can carry credentials; review the file before
  sharing it.
- **LGPD mask (on by default).** CPF numbers, Bearer/JWT tokens and credential headers are masked in
  copied cURL, the Listen HAR, exported rules' cURL and the Log. The page still receives the original
  data. Toggle it with the **LGPD** button in the header, in Settings or with `Alt+L`.
- **Permissions only when used.** *JS code* (`offscreen`), JS injections (`userScripts`) and personas (`cookies`) are optional permissions: the browser asks the first time you click **Allow** in the editor, and **Settings → Permissions** shows, grants or revokes each one.

## Help

The **Help** tab in the panel covers each part of the extension — rules, engines, scope, groups,
listening, cURL, the popup, import and export — and **what it does not do**.

## Contributing

**[CONTRIBUTING.md](CONTRIBUTING.md)** has the working agreement: build and test commands, the
code layout, where data is stored, and the translation rule — every string a user reads exists in
both languages.

## Sponsor

If WebHuttBr saves you an afternoon of faking a backend, consider
[sponsoring its development](https://github.com/sponsors/StarleyDev). 🧡

## License

Apache 2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE).

---

<div align="center">

Made by **[Starley - Mestre Jedi](https://github.com/StarleyDev)** with 🧡

</div>
