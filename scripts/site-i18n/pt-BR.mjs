// Textos do site em português (Brasil). Mesmas chaves do en.mjs (o build-site.mjs confere).
// O texto da ajuda não fica aqui: vem dos dicionários da própria extensão (help.*).
export default {
  htmlLang: 'pt-BR',
  languageName: 'Português (Brasil)',
  languageShort: 'PT',
  languageLabel: 'Idioma',

  metaTitle: 'WebHuttBr — mude o que o servidor responde',
  metaDescription: 'Uma extensão gratuita para Chrome e Brave que muda o status, os headers e o body das respostas — ou responde com um mock — para testar as telas difíceis de reproduzir.',

  navHelp: 'Ajuda',
  navGitHub: 'GitHub',
  navSponsor: 'Apoie',
  navInstall: 'Instalar',

  heroPill: 'Gratuito · Apache 2.0 · v{version}',
  heroTitle: 'Mude o que o servidor responde,<br /><em>sem mexer no servidor</em>',
  heroLede: 'O 500, o cartão recusado, a lista vazia, a API lenta.<br />Teste as telas difíceis de reproduzir — direto no Chrome ou no Brave.',
  ctaStore: 'Adicionar ao Chrome',
  ctaInstall: 'Como instalar',
  ctaSource: 'Ver o código',
  heroWindowTitle: 'WebHuttBr — Painel',
  heroAlt: 'O painel do WebHuttBr: regras agrupadas por cenário à esquerda, o editor da regra à direita',

  statEngines: 'motores — a página, ou a aba inteira pelo DevTools',
  statLanguages: 'idiomas, com a ajuda junto',
  statRecordings: 'requisições guardadas por gravação',
  statServers: 'servidores nossos no meio',

  whatTitle: 'O que tem',
  whatSub: 'Tudo abaixo está pronto, testado de ponta a ponta num navegador de verdade, e na extensão hoje.',
  whatLeft: [
    'URL que <em>contém</em>, <em>é igual</em>, <em>curinga</em> ou <em>regex</em>, mais o método',
    'Altere a resposta real, ou responda com um mock sem chamar o servidor',
    'Altere campos do JSON pelo caminho — <code>data.items[0].price</code> — ou troque por regex',
    'Status, headers e atraso: transforme um 200 em 401, ou segure a resposta 3 segundos',
    'Uma prévia exata do que a página vai receber, antes de salvar',
    'Regra que falha deixa passar a resposta original — nunca quebra o site',
  ],
  whatRight: [
    'Escuta: grave o tráfego e crie a regra num clique',
    'Importe um cURL do DevTools, envie, e use a resposta real como body da regra',
    'Grupos por cenário, ligados e desligados de uma vez — prioridade pela ordem',
    'Regras para todas as abas, ou só para a aba escolhida',
    'Exporte e importe tudo num único JSON',
    'Português e inglês, sete paletas e uma aba Ajuda que explica cada parte',
  ],

  featuresTitle: 'De uma requisição real a uma regra, num clique',
  featuresSub: 'Sem digitar URL, sem copiar resposta na mão: a regra começa do que o site recebeu de verdade.',
  features: [
    { image: 'listen', title: 'Escute e clique', text: 'Comece a escutar uma aba e use o site normalmente. Escolha uma requisição e o <strong>Criar regra</strong> traz a URL, o método e o <strong>body real da resposta</strong> para o editor — você só muda o que importa.', more: 'listen' },
    { image: 'rules', title: 'Cenários, não regras soltas', text: 'Agrupe as regras de um teste — <em>Pagamento recusado</em>, <em>Carrinho vazio</em> — e ligue ou desligue o cenário inteiro. Arraste a regra para um grupo, ordene pela prioridade e alargue a lista quanto quiser.', more: 'groups' },
    { image: 'popup', title: 'O popup conhece sua aba', text: 'As regras que valem na aba em que você está, dentro dos seus grupos, cada uma com seu switch. As últimas respostas alteradas, qual motor está ativo, a escuta num clique — e o painel aberto no lugar certo.', more: 'popup' },
    { image: 'settings', title: 'Do seu jeito', text: 'Português ou inglês — ou <em>Automático</em>, seguindo o navegador — trocado na hora. Sete paletas de cores, com a <em>Capivara</em>, o laranja do mascote, como padrão.', more: 'data' },
  ],
  readMore: 'Ler na ajuda',

  enginesTitle: 'Dois motores, escolhidos por regra',
  enginesPageTitle: 'Página (fetch/XHR)',
  enginesPageText: 'Troca as chamadas JavaScript do site dentro da própria página. Sem barra de aviso, nada a anexar — o certo para APIs.',
  enginesCdpTitle: 'Completo (CDP)',
  enginesCdpText: 'Usa o protocolo do DevTools, então também altera HTML, scripts, CSS e imagens. O navegador mostra a barra de depuração enquanto ele está ligado.',

  privacyTitle: 'Seus dados ficam com você',
  privacySub: 'Sem backend, sem conta, sem analytics. Regras, gravações e o log ficam neste navegador e não são enviados a lugar nenhum.',
  privacyChecks: [
    { title: 'Nada sai do navegador', text: 'A única requisição que a extensão faz por conta própria é a que você pede: <em>Enviar</em> no card de requisição.' },
    { title: 'O site só vê o que a regra precisa', text: 'A página recebe o casamento e a resposta a entregar. O cURL salvo com a regra — que pode ter Cookie e Authorization — fica dentro da extensão.' },
    { title: 'Uma ponte que não pode ser escutada', text: 'As mensagens dentro da página usam nomes gerados a cada build e guardam suas próprias cópias das funções do navegador de que dependem.' },
    { title: 'O depurador só quando você pede', text: 'O DevTools só é anexado a uma aba enquanto uma regra ou uma escuta do motor Completo vale para ela.' },
  ],
  privacyMore: 'Ler a política de privacidade',

  installTitle: 'Instalação',
  installSub: 'Chrome e Brave 116+, no desktop.',
  installStoreTitle: 'Chrome Web Store',
  installStoreText: 'Um clique, e as atualizações chegam sozinhas.',
  installStoreSoon: 'Em breve',
  installSourceTitle: 'Pelo código-fonte',
  installSourceSteps: [
    'Abra <code>chrome://extensions</code> (Brave: <code>brave://extensions</code>).',
    'Ative o <strong>Modo do desenvolvedor</strong>.',
    'Clique em <strong>Carregar sem compactação</strong> e escolha a pasta <code>dist/</code>.',
  ],
  honestTitle: 'Um aviso honesto',
  honestText: 'O WebHuttBr é novo. Ele é testado no <strong>Brave e no Chrome</strong>; outros navegadores Chromium devem funcionar, mas não são testados, e o Firefox não é suportado. O motor <strong>Página</strong> só vê as chamadas que o site faz por JavaScript; o <strong>Completo</strong> vê tudo, ao custo da barra de depuração. Se quebrar: bom, <em>na minha máquina funciona</em>. Issues e PRs são bem-vindos. 🧡',

  helpTeaserTitle: 'Uma aba de ajuda, a um clique do popup',
  helpTeaserSub: 'Cada parte explicada — e o que ela não faz. O mesmo texto da extensão.',

  sponsorTitle: 'Apoie o WebHuttBr',
  sponsorText: 'Gratuito, Apache 2.0, sem backend, nada para vender. Se ele te poupou uma tarde fingindo um backend, o apoio mantém o projeto andando. Relatos de bug valem tanto quanto.',
  sponsorButton: 'Apoiar no GitHub',

  footLicense: 'Licença Apache 2.0 · Feito por {author} com 🧡',
  footSource: 'Código',
  footHelp: 'Ajuda',
  footPrivacy: 'Privacidade',
  footIssue: 'Relatar um problema',
  footSponsor: 'Apoie',

  helpMetaTitle: 'Ajuda — WebHuttBr',
  helpEdit: 'Editar este texto no GitHub',
  helpBack: 'Voltar para a página inicial',

  privacyMetaTitle: 'Política de privacidade — WebHuttBr',
  privacyPageTitle: 'Política de privacidade',
  privacyUpdated: 'Última atualização: {date}',
  privacyPolicy: [
    { title: 'Em resumo', paragraphs: ['O WebHuttBr não coleta, não vende e não envia seus dados a lugar nenhum. Ele não tem servidor, conta nem analytics. Tudo o que ele guarda fica no seu navegador, no seu computador.'] },
    { title: 'O que é guardado, e onde', items: [
      '<strong>Regras, grupos e configurações</strong> (paleta, idioma, largura da lista): no armazenamento local da extensão (<code>chrome.storage.local</code>), até você apagar ou remover a extensão.',
      '<strong>Requisições gravadas</strong> (Escuta): no IndexedDB da extensão, até 2000 requisições e 1 MB por body, até você limpar ou remover a extensão.',
      '<strong>O log de respostas alteradas e o estado da escuta</strong>: no armazenamento da sessão (<code>chrome.storage.session</code>), apagado quando o navegador fecha.',
      '<strong>Sincronização opcional</strong>, só se você ligar: "Sincronizar entre computadores" copia regras, grupos, ambientes (sem variáveis secretas) e a paleta para o <code>chrome.storage.sync</code>, que o navegador sincroniza pela sua própria conta do navegador (Google, Brave Sync); "Pasta do projeto" grava tudo como arquivos JSON numa pasta que você escolhe. Nenhum dos dois passa por servidor do WebHuttBr.',
      '<strong>Um cURL salvo numa regra</strong> pode incluir os headers Cookie e Authorization que você colou. Ele fica dentro da extensão e nunca é entregue às páginas que você visita.',
    ] },
    { title: 'Requisições de rede', paragraphs: ['A extensão só faz uma requisição por conta própria quando você clica em <strong>Enviar</strong> num card de requisição, para o endereço que você digitou, com os headers que você informou. Ela não contata nenhum servidor do WebHuttBr — não existe nenhum.'] },
    { title: 'Por que cada permissão', items: [
      '<strong>Acesso a todos os sites</strong>: você escolhe em quais sites as regras valem, então os scripts da extensão rodam nas páginas para aplicá-las. Eles não fazem nada com uma página a menos que uma regra case com ela ou você esteja escutando.',
      '<strong>debugger</strong>: usado só pelo motor Completo (CDP), anexado a uma aba apenas enquanto uma regra ou escuta do Completo vale para ela. O navegador mostra a barra de depuração nesse tempo.',
      '<strong>declarativeNetRequestWithHostAccess</strong>: permite que o <em>Enviar</em> use headers que o navegador bloquearia (como Cookie e User-Agent), por uma regra temporária removida logo depois.',
      '<strong>scripting</strong>: coloca a extensão nas abas que já estavam abertas quando ela foi instalada ou atualizada, para você não precisar recarregá-las.',
      '<strong>storage</strong>: guarda suas regras e configurações.',
    ] },
    { title: 'Exportação', paragraphs: ['<strong>Exportar</strong> salva suas regras num arquivo JSON no seu computador. O cURL salvo numa regra pode levar credenciais, então revise o arquivo antes de compartilhar.'] },
    { title: 'Contato', paragraphs: ['Dúvidas ou preocupações: abra uma issue em <a href="{issues}">github.com/StarleyDev/webhuttbr</a>.'] },
  ],

  // Página /importar (link de cenário compartilhado)
  importMetaTitle: 'Importar cenário — WebHuttBr',
  importMetaDescription: 'Abra um cenário de regras do WebHuttBr compartilhado por link.',
  importTitle: 'Importar um cenário do WebHuttBr',
  importLede: 'Alguém compartilhou com você um grupo de regras do WebHuttBr. O cenário vem dentro do próprio link, depois do <code>#</code>.',
  importButton: 'Abrir no WebHuttBr',
  importButtonHint: 'O painel da extensão abre e mostra cada regra que vem no link. Nada é importado sem a sua confirmação, e as regras entram num grupo desligado.',
  importMissingTitle: 'Instale o WebHuttBr para importar',
  importMissingText: 'Não encontramos a extensão neste navegador. Instale o WebHuttBr (Chrome ou Brave 116+) e depois abra este mesmo link de novo.',
  importMissingInstall: 'Como instalar',
  importNoPayload: 'Este link não tem um cenário. Peça o link de novo a quem compartilhou (ele pode ter sido cortado).',
  importPrivacy: 'A parte depois do <code>#</code> não é enviada a nenhum servidor: esta página nem lê o cenário. Só a extensão, no seu navegador, decodifica e mostra o que vem.',
};
