# Changelog

All notable changes to WebHuttBr. Versions follow the `version` in `src/static/manifest.json`.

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
