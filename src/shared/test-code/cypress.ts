/**
 * Regras → `cy.intercept` do Cypress (`req.reply`, `forceNetworkError`, `req.continue` para
 * alterar a resposta real). No Cypress o intercept definido por último é o primeiro a tentar:
 * o código registra na ordem inversa para a 1ª regra vencer.
 */
import { t } from '../i18n';
import {
  CodeWriter, buildRulePlans, getMockHeaders, getTransformExpression, isCallCounterNeeded, isResponseChangedByModify,
  toLiteral, toRegexLiteral, writeConditions, writeFileHeader, writeHelpers, writeRuleHeader, writeVariants,
  type GeneratedTestCode, type HelperName, type RequestAccessors, type RequestPlan, type ResponseVariant, type RulePlan, type TestCodeOptions,
} from './core';
import type { Rule } from '../types';

const ACCESS: RequestAccessors = {
  method: 'req.method',
  url: 'req.url',
  header: (name) => `getHeaderText(req.headers[${toLiteral(name)}])`,
  bodyText: "typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? '')",
  skip: 'return;',
};

function writeRequestChanges(writer: CodeWriter, plan: RequestPlan, helpers: Set<HelperName>): void {
  if (plan.redirectUrl || plan.queryParams.length) {
    writer.line(`${plan.redirectUrl ? 'let' : 'const'} targetUrl = req.url;`);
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
    writer.line('req.url = outgoingUrl.toString();');
  }
  for (const op of plan.headers) {
    const name = toLiteral(op.name.toLowerCase());
    writer.line(op.op === 'set' ? `req.headers[${name}] = ${toLiteral(op.value)};` : `delete req.headers[${name}];`);
  }
  if (plan.bodyTransform) {
    writer.line(`let outgoingBody: string = ${ACCESS.bodyText};`);
    writer.line(`outgoingBody = ${getTransformExpression(plan.bodyTransform, 'outgoingBody', helpers)};`);
    writer.line('req.body = outgoingBody;');
  }
}

function writeVariant(writer: CodeWriter, plan: RulePlan, variant: ResponseVariant, helpers: Set<HelperName>): void {
  if (variant.kind === 'fail') {
    if (variant.reason === 'hang') {
      writer.comment(t('testCode.comment.cypressHang'));
      writer.line('req.reply({ statusCode: 504, delay: 2147483647 });');
    } else {
      if (variant.reason !== 'failed') writer.comment(t('testCode.comment.cypressFailReason', { reason: variant.reason }));
      writer.line(`req.reply({ forceNetworkError: true${variant.delayMs ? `, delay: ${variant.delayMs}` : ''} });`);
    }
    writer.line('return;');
    return;
  }
  if (variant.kind === 'mock') {
    const body = variant.body.kind === 'text' ? toLiteral(variant.body.text)
      : variant.body.kind === 'base64' ? `Cypress.Buffer.from(${toLiteral(variant.body.base64)}, 'base64')` : "''";
    const delay = variant.delayMs ? `, delay: ${variant.delayMs}` : '';
    writer.line(`req.reply({ statusCode: ${variant.status}, headers: ${toLiteral(getMockHeaders(plan, variant.body))}, body: ${body}${delay} });`);
    writer.line('return;');
    return;
  }
  if (plan.request) writeRequestChanges(writer, plan.request, helpers);
  if (!isResponseChangedByModify(plan, variant) && !variant.delayMs) {
    writer.line('return;');
    return;
  }
  writer.block('req.continue((res) => {', () => {
    if (plan.whenStatus) {
      helpers.add('isStatusAccepted');
      writer.line(`if (!isStatusAccepted(res.statusCode, ${toLiteral(plan.whenStatus)})) return;`);
    }
    if (variant.delayMs) writer.line(`res.setDelay(${variant.delayMs});`);
    if (variant.status !== undefined) writer.line(`res.statusCode = ${variant.status};`);
    for (const header of plan.responseHeaders) writer.line(`res.headers[${toLiteral(header.name.toLowerCase())}] = ${toLiteral(header.value)};`);
    if (variant.bodyTransform) {
      writer.line("let body: string = typeof res.body === 'string' ? res.body : JSON.stringify(res.body);");
      writer.line(`body = ${getTransformExpression(variant.bodyTransform, 'body', helpers)};`);
      writer.line('res.body = body;');
    }
  }, '});');
  writer.line('return;');
}

export function generateCypressIntercepts(rules: Rule[], options: TestCodeOptions = {}): GeneratedTestCode {
  const { plans, skipped } = buildRulePlans(rules, options.groups ?? []);
  const helpers = new Set<HelperName>();
  const writer = new CodeWriter();
  writeFileHeader(writer, 'cypress', plans.length, options.generatedAt ?? new Date().toISOString());
  writer.line('/// <reference types="cypress" />');
  writer.line("import type { CyHttpMessages } from 'cypress/types/net-stubbing';");
  writer.line();
  writer.block('function getHeaderText(value: string | string[] | undefined): string | undefined {', () => {
    writer.line("return Array.isArray(value) ? value.join(', ') : value;");
  });
  let noteCount = 0;
  for (const plan of plans) {
    writeRuleHeader(writer, plan);
    noteCount += plan.notes.length;
    const counter = `rule${plan.index}Calls`;
    if (isCallCounterNeeded(plan)) writer.line(`let ${counter} = 0;`);
    writer.block(`function rule${plan.index}(req: CyHttpMessages.IncomingHttpRequest): void {`, () => {
      writeConditions(writer, plan, ACCESS, helpers, { callCounter: counter, isMethodChecked: false });
      writeVariants(writer, plan, (variant) => writeVariant(writer, plan, variant, helpers));
    });
    const regex = toRegexLiteral(plan.urlRegexSource);
    writer.block(`function interceptRule${plan.index}(): void {`, () => {
      if (plan.methods.length === 0) writer.line(`cy.intercept({ url: ${regex} }, rule${plan.index});`);
      for (const method of plan.methods) writer.line(`cy.intercept({ method: ${toLiteral(method)}, url: ${regex} }, rule${plan.index});`);
    });
  }
  writer.line();
  writer.comment(t('testCode.comment.cypressUsage'));
  writer.block('export function interceptWebHuttBrRules(): void {', () => {
    writer.comment(t('testCode.comment.reverseOrder'));
    for (const plan of [...plans].reverse()) writer.line(`interceptRule${plan.index}();`);
  });
  writeHelpers(writer, helpers);
  return { tool: 'cypress', fileName: 'webhuttbr-intercepts.ts', code: writer.toString(), ruleCount: plans.length, skipped, noteCount };
}
