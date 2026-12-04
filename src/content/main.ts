import { isAlreadyInjected } from './bridge-events';
import { installPageEngine } from './page-engine';

if (!isAlreadyInjected('main')) installPageEngine();
