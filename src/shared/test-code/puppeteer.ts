/**
 * Regras → interceptação do Puppeteer (`page.setRequestInterception` + `request.respond`/
 * `abort`/`continue`). Um listener só, que testa as regras na ordem (a 1ª que casa vence). O
 * Puppeteer não altera a resposta real sem CDP: o modify só leva as alterações da requisição.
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
  skip: 'return false;',
};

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
}

function writeVariant(writer: CodeWriter, plan: RulePlan, variant: ResponseVariant, helpers: Set<HelperName>): void {
  if (variant.delayMs) {
    helpers.add('wait');
    writer.line(`await wait(${variant.delayMs});`);
  }
  if (variant.kind === 'fail') {
    if (variant.reason === 'hang') {
      writer.comment(t('testCode.comment.hang'));
      writer.line('return true;');
      return;
    }
    writer.line(`await request.abort(${toLiteral(CHROMIUM_ABORT_REASONS[variant.reason])});`);
    writer.line('return true;');
    return;
  }
  if (variant.kind === 'mock') {
    const body = variant.body.kind === 'text' ? toLiteral(variant.body.text)
      : variant.body.kind === 'base64' ? `Buffer.from(${toLiteral(variant.body.base64)}, 'base64')` : "''";
    writer.line(`await request.respond({ status: ${variant.status}, headers: ${toLiteral(getMockHeaders(plan, variant.body))}, body: ${body} });`);
    writer.line('return true;');
    return;
  }
  if (isResponseChangedByModify(plan, variant) || plan.whenStatus) writer.comment(t('testCode.comment.puppeteerModify'));
  if (plan.request) {
    writeRequestOverrides(writer, plan.request, helpers);
    writer.line(`await request.continue({ url: outgoingUrl.toString(), headers: requestHeaders${plan.request.bodyTransform ? ', postData' : ''} });`);
  } else {
    writer.line('await request.continue();');
  }
  writer.line('return true;');
}

export function generatePuppeteerInterception(rules: Rule[], options: TestCodeOptions = {}): GeneratedTestCode {
  const { plans, skipped } = buildRulePlans(rules, options.groups ?? []);
  const helpers = new Set<HelperName>();
  const writer = new CodeWriter();
  writeFileHeader(writer, 'puppeteer', plans.length, options.generatedAt ?? new Date().toISOString());
  writer.line("import type { HTTPRequest, Page } from 'puppeteer';");
  let noteCount = 0;
  for (const plan of plans) {
    writeRuleHeader(writer, plan);
    noteCount += plan.notes.length;
    const counter = `rule${plan.index}Calls`;
    if (isCallCounterNeeded(plan)) writer.line(`let ${counter} = 0;`);
    writer.block(`async function rule${plan.index}(request: HTTPRequest): Promise<boolean> {`, () => {
      writer.line(`if (!${toRegexLiteral(plan.urlRegexSource)}.test(request.url())) return false;`);
      writeConditions(writer, plan, ACCESS, helpers, { callCounter: counter, isMethodChecked: true });
      writeVariants(writer, plan, (variant) => writeVariant(writer, plan, variant, helpers));
    });
  }
  writer.line();
  writer.line(`const RULES: Array<(request: HTTPRequest) => Promise<boolean>> = [${plans.map((plan) => `rule${plan.index}`).join(', ')}];`);
  writer.line();
  writer.block('async function applyWebHuttBrRules(request: HTTPRequest): Promise<void> {', () => {
    writer.line('if (request.isInterceptResolutionHandled()) return;');
    writer.line('for (const rule of RULES) if (await rule(request)) return;');
    writer.line('await request.continue();');
  });
  writer.line();
  writer.comment(t('testCode.comment.puppeteerUsage'));
  writer.block('export async function mockWebHuttBrRules(page: Page): Promise<void> {', () => {
    writer.line('await page.setRequestInterception(true);');
    writer.line("page.on('request', (request) => void applyWebHuttBrRules(request));");
  });
  writeHelpers(writer, helpers);
  return { tool: 'puppeteer', fileName: 'webhuttbr-interception.ts', code: writer.toString(), ruleCount: plans.length, skipped, noteCount };
}
