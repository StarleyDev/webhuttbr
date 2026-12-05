// Site text in English. Same keys as pt-BR.mjs (build-site.mjs checks it).
// The handbook text is not here: it comes from the extension's own dictionaries (help.*).
export default {
  htmlLang: 'en',
  languageName: 'English',
  languageShort: 'EN',
  languageLabel: 'Language',

  metaTitle: 'WebHuttBr — change what the server answers',
  metaDescription: 'A free Chrome and Brave extension that changes the status, headers and body of responses — or answers with a mock — to test the screens that are hard to reproduce.',

  navHelp: 'Help',
  navGitHub: 'GitHub',
  navSponsor: 'Sponsor',
  navInstall: 'Install',

  heroPill: 'Free · Apache 2.0 · v{version}',
  heroTitle: 'Change what the server answers,<br /><em>without touching the server</em>',
  heroLede: 'The 500, the declined card, the empty list, the slow API.<br />Test the screens that are hard to reproduce — right in Chrome or Brave.',
  ctaStore: 'Add to Chrome',
  ctaInstall: 'How to install',
  ctaSource: 'View source',
  heroWindowTitle: 'WebHuttBr — Panel',
  heroAlt: 'The WebHuttBr panel: rules grouped by scenario on the left, the rule editor on the right',

  statEngines: 'engines — the page, or the whole tab through DevTools',
  statLanguages: 'languages, help included',
  statRecordings: 'requests kept per recording',
  statServers: 'servers of ours in between',

  whatTitle: 'What you get',
  whatSub: 'Everything below is built, tested end to end in a real browser, and in the extension today.',
  whatLeft: [
    'URL that <em>contains</em>, <em>equals</em>, a <em>wildcard</em> or a <em>regex</em>, plus the method',
    'Change the real response, or answer with a mock without calling the server',
    'Change JSON fields by path — <code>data.items[0].price</code> — or swap with a regex',
    'Status, headers and delay: turn a 200 into a 401, or hold the response 3 seconds',
    'A preview of exactly what the page will receive, before saving',
    'A rule that fails lets the original response through — it never breaks the site',
  ],
  whatRight: [
    'Listening: record the traffic, then make a rule in one click',
    'Import a cURL from DevTools, send it, and use the real answer as the rule body',
    'Groups for each scenario, turned on and off at once — priority by order',
    'Rules for every tab, or only for the tab you picked',
    'Export and import everything as one JSON file',
    'English and Portuguese, seven palettes, and a Help tab that explains each part',
  ],

  featuresTitle: 'From a real request to a rule, in one click',
  featuresSub: 'No URL to type, no response to copy by hand: the rule starts from what the site really got back.',
  features: [
    { image: 'listen', title: 'Listen, then click', text: 'Start listening on a tab and use the site as usual. Pick a request and <strong>Create rule</strong> brings the URL, the method and the <strong>real response body</strong> into the editor — you only change what matters.', more: 'listen' },
    { image: 'rules', title: 'Scenarios, not loose rules', text: 'Group the rules of one test — <em>Payment declined</em>, <em>Empty cart</em> — and switch the whole scenario on and off. Drag a rule onto a group, reorder by priority, and widen the list as much as you like.', more: 'groups' },
    { image: 'popup', title: 'The popup knows your tab', text: 'The rules that apply to the tab you are on, inside their groups, each with its own switch. The latest changed responses, which engine is active, listening in one click — and the panel opened at the right place.', more: 'popup' },
    { image: 'settings', title: 'Make it yours', text: 'English or Portuguese — or <em>Automatic</em>, following the browser — switched live. Seven color palettes, with <em>Capybara</em>, the mascot\'s orange, as the default.', more: 'data' },
  ],
  readMore: 'Read in the help',

  enginesTitle: 'Two engines, pick per rule',
  enginesPageTitle: 'Page (fetch/XHR)',
  enginesPageText: 'Swaps the site\'s JavaScript calls inside the page. No warning bar, nothing to attach — the right choice for APIs.',
  enginesCdpTitle: 'Full (CDP)',
  enginesCdpText: 'Uses the DevTools protocol, so it also changes HTML, scripts, CSS and images. The browser shows its debugging bar while it is on.',

  privacyTitle: 'Your data stays yours',
  privacySub: 'No backend, no account, no analytics. Rules, recordings and the log live in this browser and are never sent anywhere.',
  privacyChecks: [
    { title: 'Nothing leaves the browser', text: 'The only request the extension makes itself is the one you ask for: <em>Send</em> on a request card.' },
    { title: 'The site sees only what a rule needs', text: 'The page gets the match and the response to deliver. The cURL saved with a rule — which can hold Cookie and Authorization — stays inside the extension.' },
    { title: 'A bridge that cannot be listened to', text: 'Messages inside the page use names generated on every build, and keep their own copies of the browser functions they rely on.' },
    { title: 'The debugger only when you ask', text: 'DevTools is attached to a tab only while a Full-engine rule or Full listening applies to it.' },
  ],
  privacyMore: 'Read the privacy policy',

  installTitle: 'Install',
  installSub: 'Chrome and Brave 116+, on the desktop.',
  installStoreTitle: 'Chrome Web Store',
  installStoreText: 'One click, and updates come on their own.',
  installStoreSoon: 'Coming soon',
  installSourceTitle: 'From source',
  installSourceSteps: [
    'Open <code>chrome://extensions</code> (Brave: <code>brave://extensions</code>).',
    'Turn on <strong>Developer mode</strong>.',
    'Click <strong>Load unpacked</strong> and pick the <code>dist/</code> folder.',
  ],
  honestTitle: 'An honest disclaimer',
  honestText: 'WebHuttBr is young. It is tested on <strong>Brave and Chrome</strong>; other Chromium browsers should work but are not tested, and Firefox is not supported. The <strong>Page</strong> engine only sees calls the site makes from JavaScript; the <strong>Full</strong> engine sees everything, at the price of the debugging bar. If it breaks: well, <em>it works on my machine</em>. Issues and PRs welcome. 🧡',

  helpTeaserTitle: 'A help tab, one click from the popup',
  helpTeaserSub: 'Each part explained — and what it does not do. The same text as in the extension.',

  sponsorTitle: 'Sponsor WebHuttBr',
  sponsorText: 'Free, Apache 2.0, no backend, nothing to upsell. If it saves you an afternoon of faking a backend, sponsorship keeps it going. Bug reports are worth just as much.',
  sponsorButton: 'Sponsor on GitHub',

  footLicense: 'Apache 2.0 licensed · Made by {author} with 🧡',
  footSource: 'Source',
  footHelp: 'Help',
  footPrivacy: 'Privacy',
  footIssue: 'Report an issue',
  footSponsor: 'Sponsor',

  helpMetaTitle: 'Help — WebHuttBr',
  helpEdit: 'Edit this text on GitHub',
  helpBack: 'Back to the home page',

  privacyMetaTitle: 'Privacy policy — WebHuttBr',
  privacyPageTitle: 'Privacy policy',
  privacyUpdated: 'Last updated: {date}',
  privacyPolicy: [
    { title: 'In short', paragraphs: ['WebHuttBr does not collect, sell or send your data anywhere. It has no server, no account and no analytics. Everything it keeps stays in your browser, on your computer.'] },
    { title: 'What is stored, and where', items: [
      '<strong>Rules, groups and settings</strong> (palette, language, list width): in the extension\'s local storage (<code>chrome.storage.local</code>), until you delete them or remove the extension.',
      '<strong>Recorded requests</strong> (Listen): in the extension\'s IndexedDB, up to 2000 requests and 1 MB per body, until you clear them or remove the extension.',
      '<strong>The log of changed responses and the listening state</strong>: in session storage (<code>chrome.storage.session</code>), erased when the browser closes.',
      '<strong>Optional sync</strong>, only if you turn it on: "Sync between computers" copies rules, groups, environments (without secret variables) and the palette to <code>chrome.storage.sync</code>, which your browser syncs through your own browser account (Google, Brave Sync); "Project folder" writes them as JSON files in a folder you pick. Neither goes to a WebHuttBr server.',
      '<strong>A cURL saved with a rule</strong> can include Cookie and Authorization headers you pasted. It stays inside the extension and is never handed to the pages you visit.',
    ] },
    { title: 'Network requests', paragraphs: ['The extension makes a network request of its own only when you click <strong>Send</strong> on a request card, to the address you typed, with the headers you gave. It does not contact any WebHuttBr server — there is none.'] },
    { title: 'Why each permission', items: [
      '<strong>Access to all sites</strong>: you choose which sites your rules apply to, so the extension\'s scripts run on pages to apply them. They do nothing with a page unless a rule matches it or you are listening to it.',
      '<strong>debugger</strong>: used only by the Full (CDP) engine, attached to a tab only while a Full rule or Full listening applies to it. The browser shows its debugging bar meanwhile.',
      '<strong>declarativeNetRequestWithHostAccess</strong>: lets <em>Send</em> use headers the browser would otherwise block (such as Cookie and User-Agent), through a temporary rule removed right after.',
      '<strong>scripting</strong>: puts the extension into tabs that were already open when it was installed or updated, so you do not have to reload them.',
      '<strong>storage</strong>: keeps your rules and settings.',
    ] },
    { title: 'Exports', paragraphs: ['<strong>Export</strong> saves your rules to a JSON file on your computer. A rule\'s saved cURL can carry credentials, so review the file before sharing it.'] },
    { title: 'Contact', paragraphs: ['Questions or concerns: open an issue at <a href="{issues}">github.com/StarleyDev/webhuttbr</a>.'] },
  ],

  // Página /importar (link de cenário compartilhado)
  importMetaTitle: 'Import scenario — WebHuttBr',
  importMetaDescription: 'Open a WebHuttBr rule scenario shared by link.',
  importTitle: 'Import a WebHuttBr scenario',
  importLede: 'Someone shared a group of WebHuttBr rules with you. The scenario travels inside the link itself, after the <code>#</code>.',
  importButton: 'Open in WebHuttBr',
  importButtonHint: 'The extension panel opens and shows every rule in the link. Nothing is imported without your confirmation, and the rules go into a group that starts turned off.',
  importMissingTitle: 'Install WebHuttBr to import',
  importMissingText: 'We could not find the extension in this browser. Install WebHuttBr (Chrome or Brave 116+) and then open this same link again.',
  importMissingInstall: 'How to install',
  importNoPayload: 'This link has no scenario. Ask whoever shared it for the link again (it may have been cut).',
  importPrivacy: 'The part after the <code>#</code> is never sent to any server: this page does not even read the scenario. Only the extension, in your browser, decodes and shows what comes.',
};
