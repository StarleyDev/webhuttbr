/**
 * Exportar regras como código de teste: uma porta de entrada para as quatro ferramentas.
 */
import type { Rule } from '../types';
import type { GeneratedTestCode, TestCodeOptions, TestCodeTool } from './core';
import { generateCypressIntercepts } from './cypress';
import { generateMswHandlers } from './msw';
import { generatePlaywrightRoutes } from './playwright';
import { generatePuppeteerInterception } from './puppeteer';

export { TEST_CODE_TOOLS, TEST_CODE_TOOL_NAMES, type GeneratedTestCode, type TestCodeOptions, type TestCodeTool } from './core';
export { generateCypressIntercepts, generateMswHandlers, generatePlaywrightRoutes, generatePuppeteerInterception };

export function generateTestCode(tool: TestCodeTool, rules: Rule[], options: TestCodeOptions = {}): GeneratedTestCode {
  switch (tool) {
    case 'msw': return generateMswHandlers(rules, options);
    case 'playwright': return generatePlaywrightRoutes(rules, options);
    case 'cypress': return generateCypressIntercepts(rules, options);
    case 'puppeteer': return generatePuppeteerInterception(rules, options);
  }
}
