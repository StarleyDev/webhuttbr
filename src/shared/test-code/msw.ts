/**
 * Regras → handlers do MSW v2 (`http.get(…)` + `HttpResponse`). A ordem do array é a de
 * prioridade (o primeiro handler que responde vence), como no WebHuttBr.
 */
import { t } from '../i18n';
import {
  CodeWriter, buildRulePlans, isCallCounterNeeded, getMockHeaders, getTransformExpression, isResponseChangedByModify, toLiteral, toRegexLiteral,
  writeConditions, writeFileHeader, writeHelpers, writeRuleHeader, writeVariants,
  type GeneratedTestCode, type HelperName, type RequestAccessors, type RequestPlan, type ResponseVariant, type RulePlan, type TestCodeOptions,
} from './core';
import type { Rule } from '../types';

const MSW_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

const ACCESS: RequestAccessors = {
  method: 'request.method',
  url: 'request.url',
  header: (name) => `request.headers.get(${toLiteral(name)})`,
  bodyText: 'await request.clone().text()',
  skip: 'return;',
};

function writeRequestRewrite(writer: CodeWriter, plan: RequestPlan, helpers: Set<HelperName>): void {
  writer.line(`${plan.redirectUrl ? 'let' : 'const'} targetUrl = request.url;`);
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
  writer.line('const requestHeaders = new Headers(request.headers);');
  for (const op of plan.headers) {
    writer.line(op.op === 'set' ? `requestHeaders.set(${toLiteral(op.name)}, ${toLiteral(op.value)});` : `requestHeaders.delete(${toLiteral(op.name)});`);
  }
  writer.line(`${plan.bodyTransform ? 'let' : 'const'} outgoingBody = await request.clone().text();`);
  if (plan.bodyTransform) writer.line(`outgoingBody = ${getTransformExpression(plan.bodyTransform, 'outgoingBody', helpers)};`);
  writer.line('const outgoing = new Request(outgoingUrl, {');
  writer.indent(() => {
    writer.line('method: request.method,');
    writer.line('headers: requestHeaders,');
    writer.line("body: ['GET', 'HEAD'].includes(request.method) ? undefined : outgoingBody,");
  });
  writer.line('});');
}

function writeVariant(writer: CodeWriter, plan: RulePlan, variant: ResponseVariant, helpers: Set<HelperName>): void {
  if (variant.kind === 'fail') {
    if (variant.reason === 'hang') {
      writer.comment(t('testCode.comment.hang'));
      writer.line("await delay('infinite');");
    } else if (variant.delayMs) {
      writer.line(`await delay(${variant.delayMs});`);
    }
    if (variant.reason !== 'failed' && variant.reason !== 'hang') writer.comment(t('testCode.comment.mswFailReason', { reason: variant.reason }));
    writer.line('return HttpResponse.error();');
    return;
  }
  if (variant.kind === 'mock') {
    if (variant.delayMs) writer.line(`await delay(${variant.delayMs});`);
    const body = variant.body.kind === 'text' ? toLiteral(variant.body.text)
      : variant.body.kind === 'base64' ? `Uint8Array.from(atob(${toLiteral(variant.body.base64)}), (char) => char.charCodeAt(0))` : 'null';
    writer.line(`return new HttpResponse(${body}, { status: ${variant.status}, headers: ${toLiteral(getMockHeaders(plan, variant.body))} });`);
    return;
  }
  if (plan.request) writeRequestRewrite(writer, plan.request, helpers);
  writer.line(`const response = await fetch(bypass(${plan.request ? 'outgoing' : 'request'}));`);
  if (plan.whenStatus) {
    helpers.add('isStatusAccepted');
    writer.line(`if (!isStatusAccepted(response.status, ${toLiteral(plan.whenStatus)})) return response;`);
  }
  if (variant.delayMs) writer.line(`await delay(${variant.delayMs});`);
  if (!isResponseChangedByModify(plan, variant)) {
    writer.line('return response;');
    return;
  }
  writer.line('let body = await response.text();');
  if (variant.bodyTransform) writer.line(`body = ${getTransformExpression(variant.bodyTransform, 'body', helpers)};`);
  writer.line('const responseHeaders = new Headers(response.headers);');
  writer.line("responseHeaders.delete('content-length');");
  for (const header of plan.responseHeaders) writer.line(`responseHeaders.set(${toLiteral(header.name)}, ${toLiteral(header.value)});`);
  writer.line(`return new HttpResponse(body, { status: ${variant.status ?? 'response.status'}, headers: responseHeaders });`);
}

export function generateMswHandlers(rules: Rule[], options: TestCodeOptions = {}): GeneratedTestCode {
  const { plans, skipped } = buildRulePlans(rules, options.groups ?? []);
  const helpers = new Set<HelperName>();
  const body = new CodeWriter();
  const handlerLines: string[] = [];
  let noteCount = 0;
  for (const plan of plans) {
    writeRuleHeader(body, plan);
    noteCount += plan.notes.length;
    const counter = `rule${plan.index}Calls`;
    if (isCallCounterNeeded(plan)) body.line(`let ${counter} = 0;`);
    const unsupportedMethods = plan.methods.filter((method) => !MSW_METHODS.has(method));
    body.block(`const rule${plan.index}: HttpResponseResolver = async ({ request }) => {`, () => {
      writeConditions(body, plan, ACCESS, helpers, { callCounter: counter, isMethodChecked: unsupportedMethods.length > 0 });
      writeVariants(body, plan, (variant) => writeVariant(body, plan, variant, helpers));
    }, '};');
    const regex = toRegexLiteral(plan.urlRegexSource);
    if (plan.methods.length === 0 || unsupportedMethods.length > 0) handlerLines.push(`http.all(${regex}, rule${plan.index}),`);
    else for (const method of plan.methods) handlerLines.push(`http.${method.toLowerCase()}(${regex}, rule${plan.index}),`);
  }
  const writer = new CodeWriter();
  writeFileHeader(writer, 'msw', plans.length, options.generatedAt ?? new Date().toISOString());
  // Só importa o que o código usa (sem avisos de import não usado).
  const bodyText = body.toString();
  const imports = ['bypass', 'delay'].filter((name) => bodyText.includes(`${name}(`));
  writer.line(`import { ${[...imports, 'http', 'HttpResponse', 'type HttpResponseResolver'].join(', ')} } from 'msw';`);
  for (const line of body.toString().trimEnd().split('\n')) writer.line(line);
  writer.line();
  writer.comment(t('testCode.comment.mswUsage'));
  writer.block('export const handlers = [', () => handlerLines.forEach((line) => writer.line(line)), '];');
  writeHelpers(writer, helpers);
  return { tool: 'msw', fileName: 'webhuttbr-handlers.ts', code: writer.toString(), ruleCount: plans.length, skipped, noteCount };
}
