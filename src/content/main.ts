import { isAlreadyInjected } from './bridge-events';
import { installPageEngine } from './page-engine';
import { installTimeTravelInMainWorld } from './time-travel-main';

if (!isAlreadyInjected('main')) {
  // Viagem no tempo primeiro: o relógio precisa estar trocado antes de qualquer script do site.
  installTimeTravelInMainWorld();
  installPageEngine();
}
