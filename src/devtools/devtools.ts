/**
 * Página do DevTools (`devtools_page` do manifest): roda a cada DevTools aberto e cria a aba
 * "WebHuttBr", que é o panel.html em modo compacto preso à aba inspecionada (panel/devtools-mode.ts).
 * Não precisa de permissão nova: a API chrome.devtools vem com o `devtools_page`.
 */
const tabId = chrome.devtools.inspectedWindow.tabId;
const theme = chrome.devtools.panels.themeName === 'dark' ? 'dark' : 'default';
chrome.devtools.panels.create('WebHuttBr', 'icons/icon-32.png', `panel.html?devtools=1&devtoolsTab=${tabId}&devtoolsTheme=${theme}&view=listen`);
