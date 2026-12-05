/**
 * Viagem no tempo no MAIN: aplica já no document_start a configuração que veio no header
 * Server-Timing (antes do JS do site) e depois segue a que o ISOLATED manda pela ponte.
 */
import type { PageTimeTravelConfig } from '../shared/time-travel';
import { BRIDGE_EVENTS, parseBridgeEventDetail } from './bridge-events';
import { applyTimeTravelConfig, readTimeTravelFromServerTiming } from './time-travel-patch';

export function installTimeTravelInMainWorld(): void {
  const early = readTimeTravelFromServerTiming();
  if (early) applyTimeTravelConfig(early);
  document.addEventListener(BRIDGE_EVENTS.timeTravelUpdated, (event) => {
    const detail = parseBridgeEventDetail<{ config: PageTimeTravelConfig | null }>(event);
    if (detail) applyTimeTravelConfig(detail.config ?? null);
  });
}
