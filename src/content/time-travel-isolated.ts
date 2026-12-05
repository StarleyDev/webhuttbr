/** Viagem no tempo no ISOLATED: repassa ao MAIN a configuração que o service worker mandou. */
import type { PageTimeTravelConfig } from '../shared/time-travel';
import { BRIDGE_EVENTS, dispatchBridgeEvent } from './bridge-events';

/** null = desligada (o MAIN que nunca ligou ignora sem instalar nada). */
export function sendTimeTravelToMainWorld(config: PageTimeTravelConfig | null | undefined): void {
  dispatchBridgeEvent(BRIDGE_EVENTS.timeTravelUpdated, { config: config ?? null });
}
