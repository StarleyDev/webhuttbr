/**
 * Ícones da interface: Lucide, o mesmo conjunto do GitHuttBr (lá via lucide-react, aqui o
 * pacote sem framework). Só os ícones importados aqui entram no bundle.
 *
 * `tone` segue o GitHuttBr: é o papel do ícone, não uma cor. O CSS mapeia cada papel numa cor
 * do tema ([data-tone] em styles.css); ícone sem tom fica na cor do texto.
 * - `incoming`: o que vem do servidor (escuta, importar, enviar).
 * - `outgoing`: o que cria ou publica (nova regra, exportar).
 * - `ref`: navegação e organização (grupos, painel, escopo).
 * - `shelf`: o que fica em espera (pausado, aviso).
 * - `guard`: o que apaga ou para (excluir, parar).
 */
import {
  Braces, Check, Clipboard, Clock, Ellipsis, Search, ChevronDown, CircleHelp, ChevronRight, ChevronUp, Circle, CircleCheck, CircleDot, CircleX, ClipboardPaste, Copy, Download,
  Eraser, FileJson, Folder, FolderPlus, Globe, Link2, Lock, Palette, PanelsTopLeft, Pause, Pencil, Plus, Radio,
  RotateCw, ScrollText, Send, Settings, Share2, Shield, ShieldCheck, Square, Trash2, TriangleAlert, Upload, Video, WandSparkles, X, createElement,
  CodeXml, History, Keyboard, Undo2, type IconNode,
  // Cenários prontos (scenario-templates.ts)
  Ban, CloudOff, Dices, Gauge, Hourglass, Inbox, KeyRound, LayoutTemplate, Repeat, ServerCrash, SignalMedium,
  // Paleta de comandos e cURL
  Command, SquareTerminal,
  // Relatório de bug e busca no conteúdo da Escuta
  Bug, TextSearch,
  // Personas e feature flags
  Users, Flag,
  // Divulgação do GitHuttBr na Ajuda
  ExternalLink,
  // Barra de ícones recolhível (panel-layout.ts)
  PanelLeftClose, PanelLeftOpen,
  // Inspetor de analytics da Escuta (analytics-panel.ts)
  Activity,
  // Proxy e Map Remote (proxy-view.ts)
  Network,
  // Gravações: replay offline e comparar capturas/ambientes (recordings-view.ts, environment-compare-dialog.ts)
  Archive, GitCompare, Columns2, Play,
  // Biblioteca de respostas e arquivo local sempre atualizado
  LibraryBig, Unlink, RefreshCw, FileSymlink,
  // Roteiros de teste e IA local (routines-view.ts, local-ai-dialog.ts)
  ListChecks, GripVertical, ArrowUp, ArrowDown, Sparkles,
  // Testes da página (page-tests-view.ts)
  ScanEye, Languages,
  // Modo caos, "ligar por X min" e notificação de asserção
  Zap, Timer, Bell,
} from 'lucide';

const ICONS = {
  braces: Braces,
  check: Check,
  'chevron-down': ChevronDown,
  'chevron-right': ChevronRight,
  'chevron-up': ChevronUp,
  circle: Circle,
  clipboard: Clipboard,
  clock: Clock,
  'circle-check': CircleCheck,
  'circle-dot': CircleDot,
  'circle-x': CircleX,
  'clipboard-paste': ClipboardPaste,
  copy: Copy,
  download: Download,
  ellipsis: Ellipsis,
  eraser: Eraser,
  'file-json': FileJson,
  folder: Folder,
  help: CircleHelp,
  'folder-plus': FolderPlus,
  globe: Globe,
  link: Link2,
  lock: Lock,
  palette: Palette,
  panel: PanelsTopLeft,
  pause: Pause,
  pencil: Pencil,
  plus: Plus,
  radio: Radio,
  reload: RotateCw,
  'scroll-text': ScrollText,
  search: Search,
  send: Send,
  settings: Settings,
  share: Share2,
  'external-link': ExternalLink,
  shield: Shield,
  'shield-check': ShieldCheck,
  square: Square,
  trash: Trash2,
  warning: TriangleAlert,
  upload: Upload,
  video: Video,
  wand: WandSparkles,
  x: X,
  code: CodeXml,
  history: History,
  keyboard: Keyboard,
  undo: Undo2,
  ban: Ban,
  'cloud-off': CloudOff,
  dices: Dices,
  gauge: Gauge,
  hourglass: Hourglass,
  inbox: Inbox,
  'key-round': KeyRound,
  'layout-template': LayoutTemplate,
  repeat: Repeat,
  'server-crash': ServerCrash,
  'signal-medium': SignalMedium,
  // Paleta de comandos e cURL (command-palette.ts, curl-import-dialog.ts)
  command: Command,
  terminal: SquareTerminal,
  bug: Bug,
  'text-search': TextSearch,
  users: Users,
  flag: Flag,
  'panel-left-close': PanelLeftClose,
  'panel-left-open': PanelLeftOpen,
  activity: Activity,
  network: Network,
  archive: Archive,
  'git-compare': GitCompare,
  columns: Columns2,
  play: Play,
  'library-big': LibraryBig,
  unlink: Unlink,
  'refresh-cw': RefreshCw,
  'file-symlink': FileSymlink,
  'list-checks': ListChecks,
  'grip-vertical': GripVertical,
  'arrow-up': ArrowUp,
  'arrow-down': ArrowDown,
  sparkles: Sparkles,
  'scan-eye': ScanEye,
  languages: Languages,
  zap: Zap,
  timer: Timer,
  bell: Bell,
} satisfies Record<string, IconNode>;

export type IconName = keyof typeof ICONS;
export type IconTone = 'incoming' | 'outgoing' | 'ref' | 'shelf' | 'guard';

/** Tamanho padrão do GitHuttBr nos botões e menus. */
const DEFAULT_ICON_SIZE = 13;

export function createIcon(name: IconName, options: { size?: number; tone?: IconTone } = {}): SVGElement {
  const size = options.size ?? DEFAULT_ICON_SIZE;
  const icon = createElement(ICONS[name], {
    width: size,
    height: size,
    class: 'icon',
    'aria-hidden': 'true',
    ...(options.tone ? { 'data-tone': options.tone } : {}),
  });
  return icon;
}

function isIconName(value: string): value is IconName {
  return value in ICONS;
}

/**
 * Coloca os ícones declarados no HTML estático: `<button data-icon="plus" data-tone="outgoing">`.
 * O ícone entra antes do texto; chamar de novo não duplica.
 */
export function insertIconsFromDataAttributes(root: ParentNode = document): void {
  for (const element of root.querySelectorAll<HTMLElement>('[data-icon]')) {
    const name = element.dataset.icon ?? '';
    if (!isIconName(name) || element.querySelector(':scope > svg.icon')) continue;
    const tone = element.dataset.tone as IconTone | undefined;
    element.prepend(createIcon(name, { tone }));
  }
}
