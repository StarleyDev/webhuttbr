<div align="center">

<img src="docs/webhuttbr-mark.png" alt="WebHuttBr" width="120" />

# WebHuttBr

**Um interceptador de respostas para Chrome e Brave.**

_Mude o status, os headers e o body que o site recebe — ou responda com um mock — para testar as
telas difíceis de reproduzir: o 500, o cartão recusado, a lista vazia, a API lenta._

[![Licença](https://img.shields.io/badge/licen%C3%A7a-Apache%202.0-ea580c?style=flat-square)](LICENSE)
![Manifest V3](https://img.shields.io/badge/Manifest-V3-ea580c?style=flat-square)
![Navegadores](https://img.shields.io/badge/Chrome%20·%20Brave-116%2B-ea580c?style=flat-square)
![Idiomas](https://img.shields.io/badge/Português%20·%20English-ea580c?style=flat-square)

[English](README.md) · **Português (Brasil)**

<img src="docs/screenshots/rules-pt.webp" alt="O painel do WebHuttBr: regras agrupadas por cenário à esquerda, o editor da regra à direita" width="820" />

</div>

---

> [!WARNING]
> **Aviso honesto.** O WebHuttBr é novo. Ele é testado no **Brave e no Chrome 116+, no desktop**;
> outros navegadores Chromium devem funcionar, mas não são testados, e o Firefox não é suportado.
> Ele **ainda não está na Chrome Web Store**, então a instalação é pelo código-fonte. O motor
> **Página** só vê as chamadas que o site faz por JavaScript; o **Completo** vê tudo, ao custo da
> barra "está depurando este navegador". Se quebrar: bom, **na minha máquina funciona**.
> PRs são bem-vindos. 🧡

## Instalação

```bash
git clone https://github.com/StarleyDev/webhuttbr.git
cd webhuttbr
npm install
npm run build
```

1. Abra `chrome://extensions` (Brave: `brave://extensions`).
2. Ative o **Modo do desenvolvedor**.
3. Clique em **Carregar sem compactação** e escolha a pasta `dist/`.

Para atualizar: `git pull && npm run build` e ↻ no cartão da extensão. As abas já abertas
continuam funcionando — a extensão entra nelas sozinha.

## O que tem

Tudo abaixo está pronto, testado de ponta a ponta num navegador de verdade, e na extensão hoje.

### Regras

| | |
|---|---|
| **Casar a requisição** | URL que *contém*, *começa com*, *é igual*, casa com *curinga* (`*`) ou *regex*, mais o método. **Testar padrão** diz se uma URL seria interceptada antes de salvar. |
| **Mais condições** | Casar só uma **operação GraphQL** (`operationName`) no mesmo `/graphql`, só quando o body da requisição contém um texto, só com certos **headers ou query params** (`X-Tenant: acme*`, `page=2`), só nas **N primeiras chamadas** ou só numa **parte delas** (*30% de falha*) — quando não casa, vale a próxima regra. |
| **Respostas em sequência** | A 1ª chamada recebe uma resposta, a 2ª outra, a 3ª outra: *falha, falha, sucesso* numa regra só, repetindo a última ou recomeçando. |
| **Só quando o servidor responder** | No modo alterar, mexa só nas respostas `5xx` (ou `500, 502-504`) e troque o erro por uma mensagem amigável; o resto chega como veio. |
| **Alterar, mockar ou derrubar** | *Alterar a resposta real*: a requisição vai ao servidor e o que volta é alterado. *Mock*: a requisição nem sai do navegador e a regra é a resposta. *Falha de rede*: offline, timeout, conexão recusada ou uma requisição que nunca responde. |
| **WebSocket / SSE** | Modo *WebSocket / SSE* (motor Página): simula um WebSocket ou EventSource sem servidor (mensagens com atraso, eventos SSE nomeados, loop, fechar no fim) ou conecta de verdade e altera cada mensagem recebida (substituir, campos JSON, regex). |
| **Alterar a requisição** | Antes de sair: **redirecionar** para outra URL (produção → `localhost`; com *começa com* só o prefixo é trocado, com regex os grupos mantêm o caminho), definir ou remover headers e query params, reescrever o body. |
| **Mocks dinâmicos** | Ligue as variáveis e a regra preenche `{{now}}`, `{{date +1d}}`, `{{uuid}}`, `{{randomName}}`, `{{randomEmail}}`, `{{query.id}}`, `{{header.authorization}}`, `{{body.user.id}}`, `{{hit}}` ou `{{vars.baseUrl}}` (do grupo) a cada requisição. |
| **Dados brasileiros e mock com IA** | `{{cpf}}`, `{{cnpj}}` (inclusive o CNPJ alfanumérico de 2026), `{{rg}}`, `{{cep}}`, `{{telefone}}`, `{{celular}}` (com `.formatado` para a máscara), `{{nome.completo}}`, `{{email}}`, `{{pix}}`, `{{uf}}`, `{{cidade}}`, `{{endereco}}`, `{{dataNascimento}}`: CPF/CNPJ com **dígitos verificadores válidos**, DDD real e CEP da cidade, novos a cada resposta; `{{cpf#cliente}}` repete o mesmo valor na resposta. O mock GraphQL e a importação OpenAPI usam esses dados em campos chamados `cpf`, `cep`, `telefone`… **Gerar com IA**: descreva o body ("5 pedidos com cliente brasileiro") e o Gemini Nano embutido no Chrome monta o JSON no seu computador, com prévia antes de entrar — nada sai da máquina. |
| **Body** | Manter, trocar tudo, **alterar campos do JSON pelo caminho** (`data.items[0].price`, `$` para o documento inteiro) ou substituir por regex. Com a resposta do *Enviar*, o regex mostra as ocorrências e o resultado ao vivo, e **Escolher campo** monta o caminho JSON com um clique. Ir e voltar entre as opções não perde nada. Em *Substituir*, atalhos inserem variáveis `{{…}}` no cursor e um selo diz ao vivo se o JSON é válido. |
| **Editor de código, biblioteca de respostas, arquivo sempre atualizado** | Body, código JS, regex, injeções e o body da requisição usam um **editor de código** de verdade (CodeMirror, empacotado e carregado só quando precisa): destaque de sintaxe, numeração, dobrar, indentação automática, busca (`Ctrl+F`), erro de JSON sublinhado na linha e autocompletar das `{{…}}` (dados BR e `{{env.*}}` inclusos); `Tab` indenta e `Esc` seguido de `Tab` sai do campo. A área **Respostas** guarda bodies reutilizáveis (com status e headers opcionais) com nome e etiquetas — insira uma cópia ou use **por referência**, e mudar na biblioteca muda em todas as regras que a usam ("usada em N regras"). **Arquivo sempre atualizado**: ligue uma regra de arquivo a um arquivo do disco e cada requisição lê o conteúdo atual dele (com *Reautorizar* quando o navegador pedir de novo). |
| **Código JS na resposta** | Opção do body em que você escreve uma função `async (request, response, context)` que devolve o novo body (ou `{ status, headers, body }`), para paginar, filtrar, somar ou gerar dados com lógica. Roda numa sandbox da extensão (documento offscreen), nunca na página: sem rede, sem DOM do site e sem `chrome.*`; erro ou mais de 2 s mantém a resposta original e registra o erro no Log. **Testar com a resposta do Enviar** mostra o resultado antes de salvar. |
| **Mock GraphQL a partir do schema** | Cole um SDL ou o JSON de introspecção (ou carregue um `.graphql`/`.json`) e uma regra de mock responde **qualquer** operação do mesmo `/graphql` com dados falsos coerentes com o schema, montados só com os campos pedidos (aliases, fragments, variáveis, lotes e `GET ?query=`): `id` vira UUID, `email` vira e-mail, `name` vira nome, `createdAt` vira data, listas com 2 a 3 itens; a mesma query com as mesmas variáveis dá sempre a mesma resposta, e campo desconhecido responde `{ errors: [...] }`. **Valores fixos** por caminho (`Query.user.name = "Ana"`) e um teste de query no próprio editor. Nos dois motores. |
| **Mock com memória (CRUD) e 429 de verdade** | Uma regra de mock pode virar um **recurso REST que guarda os dados** num caminho base (`/api/users`): `GET` lista (filtros `?status=ativo`, paginação `_page`/`_limit` com `X-Total-Count`), `GET /:id`, `POST` cria (201, id incremental ou UUID), `PUT`/`PATCH` alteram, `DELETE` remove (204), 404 para id inexistente. Os dados ficam no service worker — sobrevivem a recarregar a página e são os mesmos nos dois motores — e o editor mostra, deixa editar e **resetar para o seed**. Qualquer regra também pode ter **limite de chamadas**: depois de N chamadas em X segundos responde **429 com `Retry-After`** até a janela liberar (janela deslizante, contada no service worker, opcionalmente por origem da página), e o Log marca esses 429. |
| **Status, headers, atraso** | Transforme um 200 em 401, adicione ou sobrescreva headers, ou segure a resposta alguns segundos para ver os loadings. |
| **Pausar para editar, conexão lenta** | *Pausar para editar* (motor CDP) para a requisição na ida e/ou na volta para você mudar método, URL, headers, body ou status ao vivo na aba **Pausas** — e continuar, continuar sem mudar ou abortar (segue sozinha depois de 60 s). O **limite de banda** (3G lento 50 kbps, 3G 200, 4G 1500) faz o body chegar aos poucos. |
| **Cookies, User-Agent, arquivo local** | Defina ou remova os **cookies enviados** e grave **cookies na resposta** (path, validade, SameSite); troque o **User-Agent** por um preset (iPhone, Android, Googlebot, IE11) ou um seu; sirva um **arquivo do disco** (até 2 MB) como resposta, com o Content-Type dele — um `.js` ou `.json` local no lugar do de produção. No motor Completo tudo vira header de verdade e vale para script, imagem e fonte; no Página o navegador só deixa `document.cookie` (mesmo host, sem HttpOnly), não deixa trocar o User-Agent, e o arquivo vale para fetch/XHR. |
| **Prévia antes de salvar** | *Com a regra aplicada* compara a resposta real com o que a página vai receber: status original → novo, atraso e o body linha a linha (respeita a sequência e o *Só alterar quando*). Fechou o painel sem salvar? O rascunho volta ao reabrir. `Ctrl+S` salva, `Ctrl+Enter` envia. |
| **Painel em etapas** | Áreas numa barra de ícones à esquerda, busca de regras no topo (`Ctrl+K`), editor em cinco etapas (*Quando*, *Requisição*, *Resposta*, *Sequência*, *Avançado*) com as ações no cabeçalho e a **Prévia ao vivo** fixa à direita, que refaz o antes × depois a cada alteração. No rodapé, regras ativas, CDP, pausas e respostas alteradas. |
| **Painéis ajustáveis** | Toda coluna lateral (lista de regras, prévia ao vivo, Escuta, Coleções, Sessões, Pausas, índice da Ajuda) tem um divisor: arraste, use ←/→ ou dê duplo clique para voltar ao padrão. As larguras ficam salvas; a barra de ícones recolhe para só ícones. |
| **Regras que falham com segurança** | Uma regra que não consegue ser aplicada deixa passar a resposta original — regra quebrada nunca quebra o site. |
| **Personas** | Salve o estado de um site (cookies, inclusive HttpOnly, mais localStorage e sessionStorage) como "admin", "cliente novo", "carrinho cheio" e troque num clique no painel (o atalho *Personas* do popup abre já no site da aba): o estado atual é apagado, o salvo aplicado e a aba recarregada. Tudo fica no navegador; a exportação avisa que o arquivo leva sessões e tokens reais. |
| **Injetar JS e CSS nas páginas** | Trechos que rodam em toda página cuja URL casa com um padrão — ligar uma feature flag no `localStorage`, esconder um banner, preencher um formulário de teste. O CSS entra nas abas abertas na hora e sai ao desligar; o JavaScript roda na página pela API de scripts de usuário do Chrome (ligue *Permitir scripts de usuário* nos detalhes da extensão — o editor mostra como). Mesmos grupos, exportadas junto com as regras. |
| **Modo caos, tempo e alertas** | Área *Caos*: falhas de rede, 5xx, 429, respostas truncadas e atraso aleatórios nas chamadas sem regra, numa aba (padrão) ou em domínios escolhidos, nos dois motores, com semente opcional para reproduzir e exceções (ex.: `/auth`); indicador forte na barra de status e uma linha com *Desligar* no popup. Regras, grupos e o modo caos podem ser ligados *por 5/15/30/60 min* e desligam sozinhos (selo ⏱). Asserções da Escuta podem gerar notificação do sistema quando falham (agrupadas; clicar abre a requisição). |
| **Viagem no tempo por aba** | Força outra **data e hora** (congelada ou andando a partir de um instante; atalhos *+1 dia*, *+30 dias*, *fim do mês*, *véspera do horário de verão*), outro **fuso** (IANA, ex.: `America/Manaus`) e outro **idioma** (`navigator.language`, padrão do `Intl`, `Accept-Language`) só numa aba — pela aba *Tempo* do painel (o atalho do popup abre já na aba atual), com presets salvos; ligada, o popup mostra um aviso de uma linha com *Desligar*. O badge mostra ⏱; some quando a aba fecha. O motor Completo garante desde antes de qualquer script em qualquer página; o Página, em https/localhost. |
| **Proxy por domínio e Map Remote** | Estilo SwitchyOmega: perfis de proxy (HTTP, HTTPS, SOCKS4, SOCKS5) e regras de roteamento em ordem (`*.empresa.com.br` → perfil ou DIRETO) viram um script PAC, com exceções, regra padrão, "tudo por um perfil", senha opcional para HTTP/HTTPS, teste *Para onde vai esta URL?* e exportar/importar. O Map Remote manda um host para outro servidor (ex.: `www.loja.com` → `http://localhost:3000`) mantendo caminho e query, pelo motor navegador (inclusive navegações, pode manter o `Host`), CDP (invisível para a página) ou Página (fetch/XHR, com correção de CORS). O rodapé e o popup mostram quando o proxy está ligado. |
| **Roteiros de teste (QA) e IA local** | Tela *Roteiros*: passos que rodam com um clique e dão ✓/✕ (ligar/desligar grupo ou cenário, trocar ambiente, preset de viagem no tempo, persona, abrir/recarregar URL, esperar uma requisição, conferir que uma requisição aconteceu ou não, asserções da Escuta, passo manual "Passou/Falhou"), com progresso passo a passo, cancelar, histórico e resultado em Markdown para Jira/Azure DevOps; no fim, grupos, ambiente e viagem no tempo voltam como estavam. Com o Gemini Nano embutido no Chrome: **Explicar esta falha** no inspetor da Escuta (4xx/5xx/erro de rede, dados mascarados) e **Resumir sessão** em passos para reproduzir no Relatório de bug — nada sai da máquina. |
| **CORS e testes da página** | A Escuta explica *por que deu erro de CORS* (falta `Access-Control-Allow-Origin`, origem diferente, `*` com credenciais, método/header não liberado, preflight com erro ou redirecionado, rede privada) — o motivo exato do navegador no motor Completo, e o limite do motor Página explicado — e *Criar regra que corrige* abre o **Corrigir CORS** (grupo CDP que responde o preflight com 204 e acrescenta os headers CORS). **Bloquear rastreadores** transforma uma lista curta e editável (Google Analytics, GTM, Meta Pixel, Hotjar, Clarity, Segment, TikTok, LinkedIn, Mixpanel, Amplitude…) em regras de falha de rede ou 204. A tela *Página* testa a própria página numa aba: **pseudo-localização** ("Salvar" → "[Šåļṽåŕ~~~~]"), **RTL**, imagens quebradas, placeholder SVG com as dimensões, imagens atrasadas e fontes que não carregam. |

### Dois motores, três escopos

| | |
|---|---|
| **Página (fetch/XHR)** | Troca as chamadas JavaScript do site dentro da própria página. Sem aviso, nada a anexar. |
| **Completo (CDP)** | Usa o protocolo do DevTools: HTML, scripts, CSS, imagens e fetch/XHR. O navegador mostra a barra de depuração enquanto ele está ligado; fechar a barra pausa, e o popup oferece *Retomar*. |
| **Global ou uma aba** | A regra vale para todas as abas ou só para a aba escolhida. Quando essa aba fecha, a regra se desliga e pode ser ligada a outra aba. |
| **Domínio da página** | A regra vale só enquanto a página aberta na aba é de um host como `*.meusite.com` ou `localhost:3000`, em qualquer aba, seja qual for o host da requisição. |

### Escute e clique

<div align="center">
<img src="docs/screenshots/listen-pt.webp" alt="Aba Escutar: requisições gravadas à esquerda, a resposta escolhida à direita com os botões Criar regra" width="720" />
</div>

| | |
|---|---|
| **Gravar o tráfego** | Comece a escutar uma aba (ou todas) e use o site normalmente: as requisições aparecem com headers e bodies. Respostas que uma regra já alterou ficam marcadas. |
| **Uma regra num clique** | *Criar regra: alterar resposta* ou *mock* abre o editor com URL, método, padrão e o **body real da resposta** preenchidos — você só edita o que importa. |
| **Direto num cenário** | Escolha o grupo onde as novas regras entram, e um cenário de teste inteiro sai de uma gravação. |
| **Copiar como cURL** | Qualquer requisição gravada, pronta para o terminal ou para um colega. |
| **Asserções e WebSocket/SSE** | *Asserções* confere cada requisição gravada contra o seu contrato (status, tempo, header, campo JSON, texto no body): falhas ganham ✕ na lista, um cartão no inspetor e um badge vermelho no ícone; *Criar asserção desta requisição* sugere uma a partir do tráfego real. Conexões WebSocket e SSE também são gravadas, com a linha do tempo das mensagens e *Criar mock desta conexão*, que repete as mensagens recebidas com os atrasos reais. |
| **gRPC-web e Protobuf** | A Escuta reconhece gRPC-web (binário e texto) e Protobuf puro: o cartão *gRPC-web · Protobuf* do inspetor separa os frames, mostra o status gRPC dos trailers e decodifica cada mensagem crua (número do campo e wire type) ou, com os `.proto` importados, em JSON com nomes de campos e enums (o tipo vem do caminho `/pacote.Servico/Metodo`). *Criar mock desta chamada* reencoda o JSON editado num mock com frames e trailers. Filtro *gRPC / Protobuf* na lista. |
| **Contrato de JSON e geração de tipos** | *Salvar como referência de contrato* guarda o formato do JSON de uma resposta gravada (campos, tipos, opcionais, itens de arrays; sem valores) para a rota, com ids no caminho generalizados (`/users/123` → `/users/:id`); cada resposta seguinte é comparada e campo que sumiu, campo novo, tipo trocado e null inesperado aparecem numa tabela campo / esperado / obtido, com o ✕ e o badge das asserções. *Gerar tipos* transforma uma resposta (ou todas as amostras da referência) em interfaces TypeScript, schema Zod ou JSON Schema, prontos para copiar. |
| **Forçar feature flags** | *Feature flags* na Escuta lista as flags que o SDK do site buscou (LaunchDarkly, inclusive o streaming SSE; Unleash; ConfigCat; ou um JSON próprio com URL e caminho) e força um valor com um switch ou um campo. Por baixo são regras comuns de JSON Patch num grupo *Feature flags*, nos dois motores. |
| **Aba no DevTools, analytics e JWT** | Uma aba *WebHuttBr* dentro do DevTools (F12) com a Escuta e as regras presas à aba inspecionada, no tema claro/escuro do DevTools. *Analytics* na Escuta decodifica disparos de GA4 (`/g/collect`, `ep.*`/`epn.*`/`up.*`, batches), Universal Analytics, GTM, Meta Pixel, Segment, TikTok, LinkedIn, Mixpanel e Amplitude — evento, parâmetros, página, ids (com a Máscara LGPD) e falhas. O inspetor decodifica JWT (datas, "vence em", papéis) e cria regras que trocam o `Authorization`/cookie por um token vencido, com outro claim ou sem assinatura; a assinatura não é verificada nem recriada, então serve para testar o tratamento de 401/403. |
| **Filtrar e exportar** | Por texto, tipo (inclusive **GraphQL**, marcado com o selo GQL), faixa de status ou só as alteradas por regra; o que está na tela sai como **HAR**, que abre no DevTools e volta pelo Importar. A aba mostra quantas requisições foram gravadas. |
| **Gravar sessão para bug report** | *Gravar sessão* no popup filma a aba — vídeo do DOM (rrweb) com as requisições e o console — e a aba **Sessões** reproduz tudo com as duas listas sincronizadas na linha do tempo; exporte em JSON ou num **HTML com o player**, que abre em qualquer navegador. Senha nunca é gravada, e a Máscara LGPD também cobre os campos de texto, CPF e tokens. |
| **Relatório de bug em um clique** | *Relatório de bug* no popup (aba atual) ou no painel (Escuta, Sessões) abre uma janela com prévia e caixas do que incluir e gera um **.zip** (RELATORIO.md, HAR, print, console, regras ativas) e o **Markdown** pronto para colar no Jira ou no Azure DevOps — Resumo, Passos (da sessão gravada), Esperado, Obtido, Ambiente, requisições com erro e regras ativas, tudo sob a Máscara LGPD. A Escuta ganha também **Buscar no conteúdo** (Ctrl+Shift+F): texto ou regex em URL, headers e bodies de todas as gravações, com o trecho marcado no inspetor. |
| **Gravações: replay offline e comparar** | *Salvar gravação* na Escuta guarda com nome o que a lista mostra. Na aba **Gravações**, cada uma vira um **replay offline** (grupo de mocks que devolve cada resposta gravada pela URL, método e body, com chamadas repetidas em sequência e a opção de falhar o que não foi gravado; motor página ou completo) ou é **comparada** com outra (só numa, status, tempo, formato do JSON e headers, com filtro e Markdown). *Comparar ambientes* (Escuta ou Coleções) envia a mesma requisição para 2 a 4 ambientes e mostra as respostas lado a lado, com o diff por campo. |

### Um card de requisição, estilo Postman

| | |
|---|---|
| **Importar cURL** | Cole o *Copy as cURL* do DevTools: método, URL, headers e body são preenchidos. |
| **Enviar** | Faz a chamada de verdade — com Cookie e User-Agent — e mostra status, tempo, tamanho e headers. |
| **Usar como body da regra** | A resposta real vira o ponto de partida da regra. |

### Organização

| | |
|---|---|
| **Cenários prontos** | Galeria de **Cenários** (lista de regras, popup e a boas-vindas da instalação): *API fora do ar*, *erro 500*, *sessão expirada 401*, *sem permissão 403*, *lista vazia*, *API lenta*, *conexão 3G*, *falha intermitente*, *retry (falha 2× e depois funciona)* e *rate limit 429*. Informe a URL (a da aba atual vem sugerida) e ele vira um grupo já ligado, no topo da lista. |
| **Grupos** | Um cenário por grupo (*Pagamento recusado*, *Carrinho vazio*), ligado e desligado de uma vez. **Arraste** uma regra para um grupo para movê-la. |
| **Prioridade** | A ordem é a prioridade: vence a primeira regra ativa que casar. As setas sobem e descem a regra. |
| **Uma lista que se ajusta** | A busca vai fundo: nome, URL, headers da resposta, conteúdo do body, operação GraphQL e condições de header/query. Filtro por escopo, *só ativas*, *mock ou falha de rede* ou *com atraso*, e a borda da lista pode ser arrastada para alargá-la. `Ctrl/⌘+K` leva à busca da aba atual. |
| **Aviso de regras arriscadas** | Com a extensão ligada, uma faixa âmbar abaixo do cabeçalho lista as regras ativas com atraso de 1 s ou mais ou falha de rede simulada — clique no nome para abrir a regra, ou oculte até a lista mudar. |
| **Confirmações no visual da extensão** | Excluir, descartar e nome de grupo/coleção perguntam numa janela da própria extensão (também no popup), não na caixa cinza do navegador: `Enter` confirma, `Esc` cancela e, quando algo vai ser apagado, o foco começa em *Cancelar*. |
| **Variáveis do grupo** | `{{vars.baseUrl}}`, `{{vars.token}}`: um conjunto por grupo. Troque o valor e todas as regras do grupo mudam juntas (dev → homologação). |
| **Ambientes** | Cadastre quantos quiser (Dev, Homologação, Localhost…) com variáveis como `{{env.baseUrl}}` e escolha o ativo no topo do painel: todas as regras com variáveis mudam na hora, sem salvar nenhuma. |
| **Regras como código e sincronização** | Configurações → Pasta do projeto grava regras, grupos e ambientes como JSON estável na pasta `.webhutt/` do repositório (puxar/enviar com prévia e conflitos); Sincronizar entre computadores usa a conta do navegador (`chrome.storage.sync`, desligado por padrão). Segredos nunca saem do navegador. |
| **Exportar / importar** | Todas as regras e grupos num JSON, ou **só um grupo** para mandar um cenário a um colega. A importação confere campo a campo; regras incompletas são ignoradas e contadas. **Importe um HAR** do DevTools e cada chamada fetch/XHR vira um mock, num grupo novo que começa desligado. |
| **Importar de outros apps** | Regras do **Requestly** (Redirect, Headers, Modify Response/Request Body, Query Param, Delay, Cancel, User-Agent), perfis do **ModHeader** (headers e cookies), **Map Remote** e **Rewrite** do **Charles** (.xml/.config) e coleções do **Postman v2.1** (requisição com exemplo de resposta vira mock). Entram em grupos novos desligados; o que não tiver equivalente é listado num relatório. |
| **Mocks a partir de OpenAPI / Swagger** | Importe um contrato **OpenAPI 3.0/3.1** ou **Swagger 2.0** (JSON ou YAML), escolha as operações numa lista (tag, método, caminho, "selecionar todas") e cada uma vira um mock: caminho com `{parâmetro}` vira regex, status 2xx, `Content-Type` e o body de exemplo (ou um gerado do schema, com `{{uuid}}`/`{{date}}`). Grupo novo desligado com o nome e a versão da API; host do contrato ou qualquer host. |
| **Coleções de API** | Aba **Coleções** com requisições salvas fora das regras: mesmo card de requisição (Params, Headers, Body, Enviar), "Criar regra a partir desta requisição", "Salvar na coleção…" pelo card da regra ou pela Escuta, importação (formato próprio ou Postman v2.1) e exportação com a Máscara LGPD. |
| **Código de teste, link, Postman/Insomnia** | **Exporte regras como código de teste** para MSW, Playwright, Cypress e Puppeteer (mock, atraso, falha de rede, sequência, JSON patch sobre a resposta real; o que não tem equivalente vira comentário). **Compartilhe um grupo por link** (`web.huttbr.com/importar#…`, comprimido no fragmento, máscara LGPD, confirmação e código JS destacado antes de importar). As coleções **importam e exportam Postman v2.1 e Insomnia v4** com pastas, variáveis e auth. |
| **Listas longas ficam curtas** | Headers, params e operações JSON mostram seis linhas e rolam o resto: uma requisição com vinte headers não empurra o editor para longe. |
| **Log** | Toda resposta alterada nesta sessão do navegador, com a regra que agiu. Clique para ver o **antes × depois**: status original, redirecionamento e o body linha a linha. **Exportar log (JSON)** baixa as entradas; a aba mostra quantas são. |
| **Histórico, lixeira, uso, atalhos** | Cada salvamento guarda a versão anterior (até 20 por regra): **Histórico** no editor compara qualquer versão com a atual e restaura. Regra excluída fica **7 dias na lixeira** (*Desfazer* logo depois, ou *Lixeira* no fim da lista). Cada regra mostra quantas vezes agiu (`37×`: hoje, total, última vez) e o filtro **Nunca agiram** acha regras esquecidas. Atalhos globais: `Alt+Shift+W` liga/desliga a extensão, `Alt+Shift+P` abre o painel, e um (sem tecla padrão) para o último grupo usado. |
| **Paleta de comandos** | `Ctrl+Shift+P` (`⌘⇧P` no Mac) busca qualquer ação pelo nome, aproximado e sem ligar para acento: ir para uma tela, nova regra/grupo/injeção, abrir regra, grupo ou coleção, ligar/desligar a extensão, um grupo, uma regra ou a Escuta, trocar ambiente, paleta ou idioma. Recentes primeiro, com o atalho ao lado de cada ação. |
| **cURL ↔ regra** | Cole um cURL (formato bash ou cmd do Chrome) e ganhe uma regra que casa pela URL e método, um mock com o body que você digitar ou uma requisição de coleção. No caminho de volta, **Copiar como** cURL (bash/cmd), fetch, axios, HTTPie ou PowerShell — mascarado com a Máscara LGPD ligada. |

### O popup

<div align="center">
<img src="docs/screenshots/popup-pt.webp" alt="O popup: grupos, as regras que valem para a aba atual e as últimas respostas alteradas" width="300" />
</div>

O que vale para a aba em que você está, sem excesso: título, URL e motor numa linha, *Gravar sessão*
e *Escutar esta aba* lado a lado, as regras dela dentro dos seus grupos (cada regra e cada grupo com
seu próprio switch), as últimas respostas alteradas e o painel aberto no lugar certo — *Personas* e
*Viagem no tempo* abrem o painel já nesta aba, e o painel que já estiver aberto é reaproveitado.

### Do seu jeito

<div align="center">
<img src="docs/screenshots/settings-pt.webp" alt="Configurações: idioma e paletas de cores" width="720" />
</div>

**Português (Brasil) ou inglês** — ou *Automático*, seguindo o navegador — trocado na hora no
painel e no popup · **sete paletas de cores**, com a *Capivara*, o laranja do mascote, como
padrão · uma aba **Ajuda** que explica cada parte e seus limites, a um clique do **?** do popup.

**Teclado e contraste:** toda ação é alcançável pelo Tab com anel de foco visível, ↑/↓ andam pela
lista de regras, Enter abre a regra, Esc fecha os menus, e as sete paletas passam no contraste
WCAG AA (conferido por `scripts/contrast-check.mjs` a cada `npm run check`).

## Seus dados ficam com você

O WebHuttBr não tem backend. Regras, gravações e o log ficam no armazenamento da extensão neste
navegador e não são enviados a lugar nenhum. As únicas requisições que ele faz são as que você
pede (*Enviar* no card de requisição).

- **O site só vê o que a regra precisa.** A página recebe o casamento e a resposta a entregar; o
  cURL salvo com a regra — que pode ter Cookie e Authorization de outro site — fica dentro da extensão.
- **A ponte não pode ser escutada.** As mensagens da extensão dentro da página usam nomes gerados
  a cada build e guardam suas próprias cópias das funções do navegador de que dependem.
- **A exportação é JSON puro.** O cURL salvo numa regra pode levar credenciais; revise o arquivo
  antes de compartilhar.
- **Máscara LGPD (ligada por padrão).** CPF, tokens Bearer/JWT e headers de credencial saem
  mascarados no cURL copiado, no HAR da Escuta, no cURL das regras exportadas e no Log. A página
  continua recebendo os dados originais. Liga e desliga no botão **LGPD** do cabeçalho, em
  Configurações ou com `Alt+L`.
- **Permissões só quando usadas.** *Código JS* (`offscreen`), injeções JS (`userScripts`) e personas (`cookies`) são permissões opcionais: o navegador pede na primeira vez que você clica em **Permitir** no editor, e **Configurações → Permissões** mostra, concede ou revoga cada uma.

## Ajuda

A aba **Ajuda** do painel cobre cada parte da extensão — regras, motores, escopo, grupos, escuta,
cURL, popup, importação e exportação — e **o que ela não faz**.

## Contribuindo

O **[CONTRIBUTING.md](CONTRIBUTING.md)** (em inglês) tem o combinado de trabalho: comandos de build
e teste, a organização do código, onde os dados ficam e a regra de tradução — todo texto que o
usuário lê existe nos dois idiomas.

## Apoie

Se o WebHuttBr te poupou uma tarde fingindo um backend, considere
[apoiar o desenvolvimento](https://github.com/sponsors/StarleyDev). 🧡

## Licença

Apache 2.0 — veja [LICENSE](LICENSE) e [NOTICE](NOTICE).

---

<div align="center">

Feito por **[Starley - Mestre Jedi](https://github.com/StarleyDev)** com 🧡

</div>
