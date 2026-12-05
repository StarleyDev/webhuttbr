/**
 * Viagem no tempo pelo motor CDP: este arquivo vira `time-travel-page.js`, que o service worker
 * embrulha com a configuração e manda no Page.addScriptToEvaluateOnNewDocument (roda antes de
 * qualquer script do documento, inclusive em http sem contexto seguro).
 */
import type { PageTimeTravelConfig } from '../shared/time-travel';
import { applyTimeTravelConfig } from './time-travel-patch';

declare const __webhuttbrTimeTravelConfig: PageTimeTravelConfig | null;

applyTimeTravelConfig(__webhuttbrTimeTravelConfig);
