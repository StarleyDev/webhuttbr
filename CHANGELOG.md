# Changelog

All notable changes to WebHuttBr. Versions follow the `version` in `src/static/manifest.json`.

## 0.5.0 — 2026-12-05

- **Inspection:** WebHuttBr tab inside DevTools (Listen and rules bound to the inspected tab), analytics inspector in Listen (GA4, Universal Analytics, GTM, Meta Pixel, Segment, TikTok, LinkedIn, Mixpanel, Amplitude) and JWT decoding with expired / other-claim / unsigned token rules.
- **Rules as code and sync:** connect the project folder (Settings → Project folder) to keep rules, groups and environments as stable JSON in `.webhutt/` (one file per group, pull/write with preview, conflicts, auto-write and periodic re-read), and sync between your computers through the browser account (`chrome.storage.sync`, off by default, quota-aware, last change per group wins). Secrets stay out: credential-like variables are not synced and secret rule headers and cookies (Authorization, Cookie…) go as a `[secret not synced]` placeholder, keeping each computer's own value.
- **Proxy:** per-domain proxy (SwitchyOmega style) in a new *Proxy* screen: HTTP/HTTPS/SOCKS4/SOCKS5 profiles, ordered routing rules with wildcards, default rule, bypass list, "everything through this profile", optional HTTP/HTTPS credentials (optional `webRequestAuthProvider` permission), *Where does this URL go?* tester, export/import without passwords, warning when another extension or a policy controls the proxy, footer item and a one-line popup notice with *Turn off*. Map Remote swaps a host for another server keeping path and query (browser/DNR, CDP and Page engines; keep `Host` and fix CORS options). New required permission `proxy` (no new install warning).
- **Recordings:** save the Listen traffic as a named recording, turn it into an offline replay (mock group with recorded status/headers/body, call sequences, body matching and strict offline mode) or compare two recordings (only in one, status, timing, JSON shape and headers; Markdown export); compare environments side by side for a Listen or Collections request.
- Export rules as test code (MSW, Playwright, Cypress, Puppeteer), Postman v2.1 and Insomnia v4 collections in both directions (folders, variables, auth, bodies) and sharing a scenario by link (`web.huttbr.com/importar#…`, compressed in the fragment, confirmation before importing).
- **Code editor, response library and always up-to-date file:** body, JS code, regex, injections and request body fields use a bundled CodeMirror editor (highlighting, folding, search, JSON lint, `{{…}}` autocomplete; loaded only when a code field appears), a new **Responses** area keeps reusable bodies that rules can copy or reference, and a file rule can follow a file on disk, re-read on every request.
- **Test scripts (QA):** new *Test scripts* screen — one-click steps with ✓/✕ (groups/scenarios, environment, time travel preset, persona, open/reload URL, wait, wait for/check a request, Listen assertions, manual step), progress with cancel, run history, Markdown result for Jira/Azure DevOps, previous state restored at the end, command palette "Run test script" and included in the general export/import.
- **Local AI (Gemini Nano):** "Explain this failure" in the Listen inspector for 4xx/5xx/network errors (masked request data, suggestion and "create mock to reproduce") and "Summarize session" in Sessions (summary and steps to reproduce, sent to the bug report). Runs on the computer; without the built-in AI the buttons explain how to enable it.
- **CORS and page tests:** "Why did CORS fail?" in Listen (exact browser reason on CDP, page-engine limit explained) with a "Create a fixing rule" button; "Fix CORS" and "Block trackers" shortcuts (scenario gallery and command palette); new *Page tests* screen with pseudo-localization, RTL, broken/placeholder/delayed images and fonts that fail, per tab.
- **Chaos mode, auto-off timers and assertion notifications:** random network failures, 5xx, 429, truncated responses and delays on calls no rule handles (one tab or chosen domains, both engines, optional seed to reproduce, exceptions, counter and "chaos" badge in the Log); rules, groups and chaos mode can be turned on for 5/15/30/60 min or a custom time and turn off by themselves (⏱ badge, optional `alarms`); optional system notification when a Listen assertion fails (grouped, at most one per N seconds per assertion, click opens the request; optional `notifications`).

## 0.4.0 — 2026-12-05

- **New layout:** icon side rail (collapsible), rule editor in steps (When / Request / Response / Sequence / Advanced) with actions in its header, fixed live preview, Mode in a single compact row, status bar footer, and every side pane resizable (drag, keyboard, double-click resets; widths remembered).
- **Popup:** slimmer (about 44% shorter); Record session and Listen side by side; Personas and Time travel open in the panel, with a one-line notice while time travel is on.
- **Mocks:** Brazilian fake data (`{{cpf}}`, `{{cnpj}}`, `{{cep}}`, `{{pix}}`… with valid check digits), mock from a sentence with Chrome's on-device AI (Gemini Nano), stateful CRUD mock, 429 rate limit with `Retry-After`, GraphQL mocks from a schema and OpenAPI/Swagger import.
- **Listen:** assertions with failure badges, JSON contract drift against a recorded response, TypeScript/Zod/JSON Schema generation, WebSocket/SSE recording with "create mock", gRPC-web/Protobuf decoding, full-text search across captured traffic and feature-flag overrides (LaunchDarkly, Unleash, ConfigCat, custom JSON).
- **QA:** one-click bug report (.zip with HAR, screenshot, console and active rules, or Markdown for Jira/Azure DevOps), Personas (save and restore a site's cookies and storage) and time travel per tab (date, time zone and language).
- **Productivity:** command palette (`Ctrl/⌘+Shift+P` or `>` in the search), paste a cURL to create a rule or collection request, "Copy as" cURL/fetch/axios/HTTPie/PowerShell, global shortcuts, rule history with trash and undo, per-rule usage counter, onboarding with ready-made scenarios and "What's new" banner.
- **Quality:** in-app dialogs instead of native alerts, accessibility pass (keyboard, ARIA, contrast; the primary button uses a darker orange for white text), optional permissions (`offscreen`, `userScripts`, `cookies` asked only when used) and faster rule matching with many rules.
- **GitHuttBr:** the Git client from the same author is featured in the help page and the status bar.

## 0.3.2 — 2026-12-04

- **i18n:** English is the manifest's `default_locale` (the store listing and the extension name show in English outside Portuguese browsers).
- **CI:** the GitHub Pages workflow was removed; the site (web.huttbr.com) is deployed by Cloudflare.

## 0.3.1 — 2026-12-04

- **Brand:** share button and clickable wordmark open web.huttbr.com; the site's wordmark is in two colors.
- **Icons:** toolbar and extension icons are back to the transparent mascot.
- **Docs:** screenshots refreshed with the new icon.

## 0.3.0 — 2026-12-04

First public release.

- **Rules:** modify or mock the response (status, headers, body with replace, JSON operations or regex) and delay it; GraphQL `operationName` matching, simulated network failure, request changes (redirect, headers, query, body), dynamic mocks with `{{now}}`, `{{uuid}}`, `{{query.x}}` and HAR import.
- **Rules, advanced:** response sequences, header/query conditions, "only when the server answers" status filter, group variables and the before × after log.
- **Environments:** configurable environments with `{{env.*}}` variables, picked in the panel or the popup, auto-saved.
- **Panel:** risky rules warning, deeper rule search and filters, tab counters, `Ctrl/⌘+K` and log export.
- **Privacy:** LGPD mask (CPF, Bearer/JWT tokens and credential headers) for copies, exports, Listen and Log.
- **Editor:** "starts with" matching, template variable chips, live JSON badge, before × after preview and auto-save of valid changes.
- **Popup:** redesigned with the environment pill, LGPD toggle, hazard banner and quick tab rule.
- **Design:** stone/orange default palette, Inter and JetBrains Mono bundled locally, every screen matched to the mockup.
- **Brand and docs:** "☕ Coffee?" button, Chrome Web Store listing text, project documentation and Apache 2.0 license.
