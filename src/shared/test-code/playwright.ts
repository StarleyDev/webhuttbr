/**
 * Regras → `page.route` do Playwright (`route.fulfill`, `route.abort`, `route.continue` e
 * `route.fetch` + fulfill para alterar a resposta real). No Playwright a rota registrada por
 * último é a primeira a tentar: o código registra na ordem inversa para a 1ª regra vencer.
 */
import { t } from '../i18n';
import {
  CHROMIUM_ABORT_REASONS, CodeWriter, buildRulePlans, getMockHeaders, getTransformExpression, isCallCounterNeeded, isResponseChangedByModify,
  toLiteral, toRegexLiteral, writeConditions, writeFileHeader, writeHelpers, writeRuleHeader, writeVariants,
  type GeneratedTestCode, type HelperName, type RequestAccessors, type RequestPlan, type ResponseVariant, type RulePlan, type TestCodeOptions,
} from './core';
import type { Rule } from '../types';

const ACCESS: RequestAccessors = {
  method: 'request.method()',
  url: 'request.url()',
  header: (name) => `request.headers()[${toLiteral(name)}]`,
  bodyText: "request.postData() ?? ''",
  skip: 'return route.fallback();',
};

/** Escreve `overrides` (url, headers, postData) com as alterações da requisição. */
function writeRequestOverrides(writer: CodeWriter, plan: RequestPlan, helpers: Set<HelperName>): void {
  writer.line(`${plan.redirectUrl ? 'let' : 'const'} targetUrl = request.url();`);
  if (plan.redirectUrl) {
    writer.line(plan.redirectPattern
      ? `targetUrl = targetUrl.replace(new RegExp(${toLiteral(plan.redirectPattern)}), ${toLiteral(plan.redirectUrl)});`
      : `targetUrl = ${toLiteral(plan.redirectUrl)};`);
  }
  writer.line('const outgoingUrl = new URL(targetUrl);');
  for (const op of plan.queryParams) {
    writer.line(op.op === 'set'
      ? `outgoingUrl.searchParams.set(${toLiteral(op.name)}, ${toLiteral(op.value)});`
      : `outgoingUrl.searchParams.delete(${toLiteral(op.name)});`);
  }
  writer.line('const requestHeaders: Record<string, string> = { ...request.headers() };');
  for (const op of plan.headers) {
    const name = toLiteral(op.name.toLowerCase());
    writer.line(op.op === 'set' ? `requestHeaders[${name}] = ${toLiteral(op.value)};` : `delete requestHeaders[${name}];`);
  }
  if (plan.bodyTransform) {
    writer.line("let postData = request.postData() ?? '';");
    writer.line(`postData = ${getTransformExpression(plan.bodyTransform, 'postData', helpers)};`);
  }
  writer.line(`const overrides = { url: outgoingUrl.toString(), headers: requestHeaders${plan.bodyTransform ? ', postData' : ''} };`);
}

function writeVariant(writer: CodeWriter, plan: RulePlan, variant: ResponseVariant, helpers: Set<HelperName>): void {
  const writeDelay = (ms: number) => {
    if (!ms) return;
    helpers.add('wait');
    writer.line(`await wait(${ms});`);
  };
  if (variant.kind === 'fail') {
    writeDelay(variant.delayMs);
    if (variant.reason === 'hang') {
      writer.comment(t('testCode.comment.hang'));
      writer.line('return new Promise<void>(() => {});');
    } else {
      writer.line(`return route.abort(${toLiteral(CHROMIUM_ABORT_REASONS[variant.reason])});`);
    }
    return;
  }
  if (variant.kind === 'mock') {
    writeDelay(variant.delayMs);
    const body = variant.body.kind === 'text' ? toLiteral(variant.body.text)
      : variant.body.kind === 'base64' ? `Buffer.from(${toLiteral(variant.body.base64)}, 'base64')` : "''";
    writer.line(`return route.fulfill({ status: ${variant.status}, headers: ${toLiteral(getMockHeaders(plan, variant.body))}, body: ${body} });`);
    return;
  }
  if (plan.request) writeRequestOverrides(writer, plan.request, helpers);
  const overrides = plan.request ? 'overrides' : '';
  if (!isResponseChangedByModify(plan, variant) && !plan.whenStatus) {
    writeDelay(variant.delayMs);
    writer.line(`return route.continue(${overrides});`);
    return;
  }
  writer.line(`const response = await route.fetch(${overrides});`);
  if (plan.whenStatus) {
    helpers.add('isStatusAccepted');
    writer.line(`if (!isStatusAccepted(response.status(), ${toLiteral(plan.whenStatus)})) return route.fulfill({ response });`);
  }
  writeDelay(variant.delayMs);
  if (!isResponseChangedByModify(plan, variant)) {
    writer.line('return route.fulfill({ response });');
    return;
  }
  const headers = Object.fromEntries(plan.responseHeaders.map((header) => [header.name.toLowerCase(), header.value]));
  if (variant.bodyTransform) {
    writer.line('let body = await response.text();');
    writer.line(`body = ${getTransformExpression(variant.bodyTransform, 'body', helpers)};`);
  }
  const parts = [
    'response',
    ...(variant.status !== undefined ? [`status: ${variant.status}`] : []),
    ...(plan.responseHeaders.length ? [`headers: { ...response.headers(), ...${toLiteral(headers)} }`] : []),
    ...(variant.bodyTransform ? ['body'] : []),
  ];
  writer.line(`return route.fulfill({ ${parts.join(', ')} });`);
}

export function generatePlaywrightRoutes(rules: Rule[], options: TestCodeOptions = {}): GeneratedTestCode {
  const { plans, skipped } = buildRulePlans(rules, options.groups ?? []);
  const helpers = new Set<HelperName>();
  const writer = new CodeWriter();
  writeFileHeader(writer, 'playwright', plans.length, options.generatedAt ?? new Date().toISOString());
  writer.line("import type { Page, Route } from '@playwright/test';");
  let noteCount = 0;
  for (const plan of plans) {
    writeRuleHeader(writer, plan);
    noteCount += plan.notes.length;
    const counter = `rule${plan.index}Calls`;
    if (isCallCounterNeeded(plan)) writer.line(`let ${counter} = 0;`);
    writer.block(`async function rule${plan.index}(route: Route): Promise<void> {`, () => {
      writer.line('const request = route.request();');
      writeConditions(writer, plan, ACCESS, helpers, { callCounter: counter, isMethodChecked: true });
      writeVariants(writer, plan, (variant) => writeVariant(writer, plan, variant, helpers));
    });
  }
  writer.line();
  writer.block('const ROUTES: Array<[RegExp, (route: Route) => Promise<void>]> = [', () => {
    for (const plan of plans) writer.line(`[${toRegexLiteral(plan.urlRegexSource)}, rule${plan.index}],`);
  }, '];');
  writer.line();
  writer.comment(t('testCode.comment.playwrightUsage'));
  writer.block('export async function mockWebHuttBrRules(page: Page): Promise<void> {', () => {
    writer.comment(t('testCode.comment.reverseOrder'));
    writer.line('for (const [pattern, handler] of [...ROUTES].reverse()) await page.route(pattern, handler);');
  });
  writeHelpers(writer, helpers);
  return { tool: 'playwright', fileName: 'webhuttbr-routes.ts', code: writer.toString(), ruleCount: plans.length, skipped, noteCount };
}
