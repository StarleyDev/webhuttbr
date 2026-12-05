# Chrome Web Store — textos para o painel do desenvolvedor

Textos prontos para copiar em cada campo. A loja não lê Markdown: o conteúdo dos blocos de
código vai como está (as listas usam `•`, que a loja mostra direito).

Versão a que estes textos se referem: **0.2.0**. Ao enviar uma versão com funcionalidades novas,
atualize a descrição e as justificativas daqui.

---

## Aba "Ficha da loja" (Store listing)

### Resumo (summary)

Vem do `manifest.json` (`src/static/_locales/*/messages.json`, chave `extensionDescription`, até
132 caracteres). Não se edita no painel.

### Descrição — inglês (padrão)

```
Test the screens that are hard to reproduce — the 500, the declined card, the empty list, the slow API — by changing what the server answers, right in Chrome or Brave. No backend changes, no proxy to install.

WebHuttBr intercepts the HTTP responses a site receives in your browser and lets you change the status, headers and body, or answer with a mock without calling the server at all.

RULES
• Match a request by URL (contains, equals, wildcard or regex) and method. "Test pattern" tells you whether a URL would be intercepted before you save.
• Change the real response, or answer with a mock.
• Body: keep it, replace it, change JSON fields by path (data.items[0].price), or swap with a regex.
• Status, headers and delay: turn a 200 into a 401, or hold the response a few seconds to see your loading states.
• A preview shows exactly what the page will receive.
• A rule that fails lets the original response through — a broken rule never breaks the site.

LISTEN, THEN CLICK
• Record a tab's traffic and use the site as usual.
• Pick a request and "Create rule" fills in the URL, the method and the real response body. You only change what matters.
• Copy any recorded request as cURL.

REQUEST CARD
• Paste "Copy as cURL" from DevTools, send it, and use the real response as the rule body.

ORGANIZED BY SCENARIO
• Groups such as "Payment declined" or "Empty cart", switched on and off at once.
• Rules for every tab, or only for the tab you picked.
• The popup shows the rules that apply to your current tab, inside their groups, each with its own switch.
• Export and import everything as one JSON file.

TWO ENGINES
• Page (fetch/XHR): changes the site's JavaScript calls, with no warning bar.
• Full (DevTools protocol): also changes HTML, scripts, CSS and images. The browser shows its debugging bar while it is on.

YOUR DATA STAYS YOURS
No server, no account, no analytics. Rules, recordings and the log stay in your browser. The only request the extension makes on its own is the one you ask for: "Send" on a request card.

English and Portuguese (Brazil), seven color palettes, and a Help tab that explains every part.

Free and open source (Apache 2.0): https://github.com/StarleyDev/webhuttbr
```

### Descrição — português (Brasil), em "Idiomas" → adicionar pt-BR

```
Teste as telas difíceis de reproduzir — o 500, o cartão recusado, a lista vazia, a API lenta — mudando o que o servidor responde, direto no Chrome ou no Brave. Sem mexer no backend, sem proxy para instalar.

O WebHuttBr intercepta as respostas HTTP que um site recebe no seu navegador e deixa você mudar o status, os headers e o body, ou responder com um mock sem nem chamar o servidor.

REGRAS
• Case a requisição pela URL (contém, igual, curinga ou regex) e pelo método. "Testar padrão" diz se uma URL seria interceptada antes de salvar.
• Altere a resposta real, ou responda com um mock.
• Body: mantenha, troque tudo, altere campos do JSON pelo caminho (data.items[0].price) ou substitua por regex.
• Status, headers e atraso: transforme um 200 em 401, ou segure a resposta alguns segundos para ver os loadings.
• Uma prévia mostra exatamente o que a página vai receber.
• Regra que falha deixa passar a resposta original — regra quebrada nunca quebra o site.

ESCUTE E CLIQUE
• Grave o tráfego de uma aba e use o site normalmente.
• Escolha uma requisição e o "Criar regra" preenche a URL, o método e o body real da resposta. Você só muda o que importa.
• Copie qualquer requisição gravada como cURL.

CARD DE REQUISIÇÃO
• Cole o "Copy as cURL" do DevTools, envie e use a resposta real como body da regra.

ORGANIZADO POR CENÁRIO
• Grupos como "Pagamento recusado" ou "Carrinho vazio", ligados e desligados de uma vez.
• Regras para todas as abas, ou só para a aba escolhida.
• O popup mostra as regras que valem na aba atual, dentro dos seus grupos, cada uma com seu switch.
• Exporte e importe tudo num único JSON.

DOIS MOTORES
• Página (fetch/XHR): altera as chamadas JavaScript do site, sem barra de aviso.
• Completo (protocolo do DevTools): também altera HTML, scripts, CSS e imagens. O navegador mostra a barra de depuração enquanto ele está ligado.

SEUS DADOS FICAM COM VOCÊ
Sem servidor, sem conta, sem analytics. Regras, gravações e o log ficam no seu navegador. A única requisição que a extensão faz por conta própria é a que você pede: "Enviar" no card de requisição.

Português (Brasil) e inglês, sete paletas de cores e uma aba Ajuda que explica cada parte.

Gratuito e de código aberto (Apache 2.0): https://github.com/StarleyDev/webhuttbr
```

### Outros campos

| Campo | Valor |
|---|---|
| Categoria | **Ferramentas do desenvolvedor** (Developer Tools) |
| Idioma padrão | Inglês; adicionar Português (Brasil) |
| Ícone da loja | `src/static/icons/icon-128.png` (128×128) |
| Capturas globais (inglês) | `docs/store/en/screenshot-1…5.jpg` (1280×800, JPEG) |
| Capturas localizadas (pt-BR) | `docs/store/pt/screenshot-1…5.jpg` |
| Bloco promocional pequeno | `docs/store/en/promo-small-440x280.jpg` (e `pt/` na ficha em português) |
| URL oficial / página inicial | o domínio do site (o mesmo de `SITE_URL` em `scripts/build-site.mjs`) |
| URL de suporte | `https://github.com/StarleyDev/webhuttbr/issues` |
| Conteúdo adulto | Não |

---

## Aba "Práticas de privacidade" (Privacy practices)

### Descrição do único propósito

```
WebHuttBr lets web developers and testers change the HTTP responses a website receives in their own browser — status code, headers and body, or a fully mocked response — to test how the site behaves with errors, empty data, declined payments or slow APIs, without changing the server. Every feature serves this one purpose: rules define which request to intercept and what response to deliver; recording requests ("Listen") and sending a request from a cURL command exist only to create and check those rules from real traffic.
```

### Justificativas das permissões

| Permissão | Justificativa |
|---|---|
| storage | `Stores the user's rules, rule groups and settings (language, color palette, list width) locally in the browser. Nothing is sent to any server. Only if the user turns on "Sync between computers" (off by default), rules, groups, environments (without secret variables) and the color palette are also kept in chrome.storage.sync, which the browser syncs through the user's own browser account; the extension has no server.` |
| debugger | `Used only by the optional "Full" engine, which the user picks per rule. It attaches the Chrome DevTools Protocol (Fetch domain) to a tab to change responses that page scripts cannot reach, such as HTML, CSS, scripts and images. It is attached only while a Full-engine rule or Full listening applies to that tab, and the browser shows its debugging bar meanwhile.` |
| declarativeNetRequestWithHostAccess | `When the user clicks "Send" on a request imported from cURL, a temporary session rule adds headers the browser does not allow fetch() to set (such as Cookie and User-Agent), so the request matches the one the user copied. The rule is removed right after the request.` |
| scripting | `On install and update, injects the extension's content scripts into tabs that were already open, so rules work there without the user reloading each tab.` |
| Permissão de host (`<all_urls>`) | `The user decides which sites their rules apply to, so the content scripts must be able to run on any site to change the responses that site receives. They do nothing with a page unless one of the user's rules matches it or the user is recording that tab.` |
| offscreen (opcional) | `Optional, requested only when the user turns on the "JS code" option in a rule's response body. Manifest V3 forbids eval in the service worker, so the code the user wrote for that rule runs in the extension's own sandboxed page (sandbox.html: no network, no chrome.* APIs, no access to the website), embedded in an offscreen document created on demand (reason IFRAME_SCRIPTING). Without this permission the rule is still saved but its code does not run: the original response goes through and the log says the permission is required.` |
| userScripts (opcional) | `Optional, requested only when the user creates or turns on a JavaScript injection. The user writes a snippet that should run on pages whose URL matches a pattern they chose; chrome.userScripts is the Manifest V3 way to run user-provided code, registered in the page's MAIN world and removed as soon as the injection is turned off or deleted. Without this permission JavaScript injections are saved but do not run (CSS injections do not need it).` |
| cookies (opcional) | `Optional, requested only when the user saves or switches to a "persona" (a saved test-user state for a site they chose). The extension reads the cookies sent to that site, including HttpOnly session cookies that page scripts cannot see, stores them locally in chrome.storage together with the site's localStorage/sessionStorage, and writes them back when the user switches to that persona. Nothing is sent anywhere. Without this permission personas cannot be saved or applied; everything else works.` |
| proxy | `Used only when the user sets up the per-domain proxy in the extension's Proxy screen: the extension builds a PAC script from the user's proxy profiles and routing rules (which sites go through which proxy, or direct) and applies it with chrome.proxy. While the proxy mode is off, the extension does not touch the browser proxy and clears what it had set. Chrome does not allow this permission to be optional; it adds no new install warning (it is covered by the existing host access).` |
| webRequest + webRequestAuthProvider (opcionais) | `Optional, requested only when the user saves a username and password for an HTTP/HTTPS proxy profile. chrome.webRequest.onAuthRequired answers the proxy's authentication prompt (only proxy challenges from the user's own profiles, once per request) with the credentials the user saved locally. Nothing is sent anywhere else. Without this permission the browser asks for the proxy password as usual.` |
| alarms (opcional) | `Optional, requested when the user turns a rule, rule group or "chaos mode" on "for X minutes". chrome.alarms wakes the service worker at the end of that time so the item is turned off even if the browser was idle. Chrome grants it without a prompt. Without it the timer still works while the extension is awake and is applied as soon as it wakes up.` |
| notifications (opcional) | `Optional, requested only when the user turns on "Notify failures" for Listen assertions. Shows a local system notification when an assertion the user marked fails (at most one per assertion every N seconds) and when an "on for X minutes" timer ends. Clicking opens the request in the extension's panel. Nothing is sent anywhere.` |
| Código remoto | **Não** ("No, I am not using remote code"): todo o código vai no pacote. |

`offscreen`, `userScripts`, `cookies`, `webRequest`/`webRequestAuthProvider`, `alarms` e `notifications` estão em `optional_permissions` no manifest (`cookies` desde as personas; `alarms` e `notifications` desde o modo caos/ligar por X min/notificação de asserção): não aparecem na instalação
nem numa atualização (que, por isso, não desativa a extensão esperando aceite). Quem já tinha as duas
como obrigatórias (até a v0.3.2) continua com elas concedidas. A
extensão pede cada uma só no clique em que a pessoa usa o recurso, depois de explicar no editor para
que serve (aviso com o botão **Permitir**); **Configurações → Permissões** mostra o status de cada uma
e concede ou revoga a qualquer momento. Se o formulário da loja pedir justificativa para as opcionais,
use os textos acima.

### Uso de dados

- Tipos de dados coletados: **nenhum** (nada sai do navegador).
- Marcar as três declarações: não vende nem transfere dados; não usa para fins sem relação com o
  propósito único; não usa para avaliar crédito.
- URL da política de privacidade: `<domínio do site>/privacy.html`.

---

## Pacote

`npm run package` gera `release/webhuttbr-<versão>.zip`, com o `manifest.json` na raiz.
Gere de novo antes de cada envio: o zip precisa conter o código que esta descrição promete.
