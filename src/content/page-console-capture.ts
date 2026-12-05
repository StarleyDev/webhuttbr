/**
 * Console da página para a gravação de sessão (mundo MAIN): console.log/info/warn/error e erros
 * não tratados, com o horário, mandados ao content script ISOLATED pela ponte. Só é instalado
 * quando uma gravação começa nesta aba; depois disso, cada chamada confere se ainda está gravando.
 */
import type { SessionConsoleEntry, SessionConsoleLevel } from '../shared/session-recording';
import { BRIDGE_EVENTS, dispatchBridgeEvent } from './bridge-events';

const CONSOLE_LEVELS: SessionConsoleLevel[] = ['log', 'info', 'warn', 'error'];
/** Corte de cada argumento antes de juntar (o content script corta o texto final de novo). */
const ARGUMENT_TEXT_LIMIT = 2000;

/** Um argumento do console em texto: erros com a pilha, objetos em JSON (quando dá). */
export function describeConsoleArgument(value: unknown): string {
  try {
    if (typeof value === 'string') return value.slice(0, ARGUMENT_TEXT_LIMIT);
    if (value instanceof Error) {
      const headline = `${value.name}: ${value.message}`;
      // A pilha do V8 já começa com "Nome: mensagem"; não repete.
      const text = value.stack?.startsWith(headline) ? value.stack : `${headline}${value.stack ? `\n${value.stack}` : ''}`;
      return text.slice(0, ARGUMENT_TEXT_LIMIT);
    }
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return String(value);
    if (typeof Node !== 'undefined' && value instanceof Node) return `<${value.nodeName.toLowerCase()}>`;
    if (value !== null && typeof value === 'object') return (JSON.stringify(value) ?? String(value)).slice(0, ARGUMENT_TEXT_LIMIT);
    return String(value);
  } catch {
    // Objeto circular ou getter que lança: fica só o tipo.
    return Object.prototype.toString.call(value);
  }
}

function sendConsoleEntry(entry: SessionConsoleEntry): void {
  try {
    dispatchBridgeEvent(BRIDGE_EVENTS.consoleCaptured, entry);
  } catch {
    // Gravação é melhor-esforço: nunca pode quebrar a página.
  }
}

let isInstalled = false;

/** Instala uma vez; `isRecording` diz a cada chamada se ainda deve gravar. */
export function installConsoleCapture(isRecording: () => boolean): void {
  if (isInstalled) return;
  isInstalled = true;

  for (const level of CONSOLE_LEVELS) {
    const original = console[level];
    if (typeof original !== 'function') continue;
    console[level] = function (this: unknown, ...args: unknown[]) {
      if (isRecording()) {
        sendConsoleEntry({ at: Date.now(), level, source: 'console', text: args.map(describeConsoleArgument).join(' ') });
      }
      return Reflect.apply(original, this ?? console, args);
    };
  }

  window.addEventListener('error', (event) => {
    if (!isRecording()) return;
    const location = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : '';
    const text = event.error !== undefined && event.error !== null ? describeConsoleArgument(event.error) : `${event.message}${location}`;
    sendConsoleEntry({ at: Date.now(), level: 'error', source: 'error', text });
  });

  window.addEventListener('unhandledrejection', (event) => {
    if (!isRecording()) return;
    sendConsoleEntry({ at: Date.now(), level: 'error', source: 'rejection', text: describeConsoleArgument(event.reason) });
  });
}
