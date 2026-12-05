/**
 * Compartilhar cenário por link: codificação (deflate + base64url no fragmento), máscara LGPD,
 * conferência do que chega, código JS destacado/opcional e os limites de tamanho.
 */
import { describe, expect, it } from 'vitest';
import {
  buildShareLink, buildSharedScenario, buildSharedScenarioImport, convertSharedDataToPreview, decodeSharePayload, encodeSharedScenario,
  getSharePayloadFromText, SHARE_IMPORT_PAGE_PATTERN, SHARE_LINK_BASE_URL, SHARE_LINK_MAX_LENGTH, SharedScenarioError,
} from '../src/shared/scenario-share';
import { createEmptyRule } from '../src/shared/storage';
import type { Rule } from '../src/shared/types';

function sampleRules(): Rule[] {
  return [
    createEmptyRule({
      name: 'Perfil', mode: 'mock', groupId: 'g1', scope: { type: 'tab', tabId: 7 },
      match: { url: '/api/me', matchType: 'contains', methods: ['GET'] },
      response: {
        status: 200, headers: [{ name: 'Set-Cookie', value: 'sid=abc' }, { name: 'X-Ok', value: '1' }],
        body: { type: 'replace', content: '{"nome":"Ana","cpf":"123.456.789-09","token":"segredo"}' },
      },
      curl: { url: 'https://api.test/me', method: 'GET', headers: [{ name: 'Cookie', value: 'sid=abc' }] },
    }),
    createEmptyRule({
      name: 'Preço', mode: 'modify', groupId: 'g1',
      match: { url: '/api/price', matchType: 'contains', methods: [] },
      request: { redirectUrl: '', headers: [{ op: 'set', name: 'Authorization', value: 'Bearer abc.def' }], queryParams: [], body: { type: 'none' } },
      response: { headers: [], body: { type: 'script', code: 'return { ...response.json, price: 1 };' } },
    }),
  ];
}

async function encodeJson(data: unknown): Promise<string> {
  const stream = new Blob([JSON.stringify(data)]).stream().pipeThrough(new CompressionStream('deflate'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `1.${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

describe('link de cenário', () => {
  it('ida e volta: o link leva o cenário no fragmento, em base64url', async () => {
    const scenario = buildSharedScenario({
      rules: sampleRules(), name: 'Checkout', variables: [{ name: 'baseUrl', value: 'https://dev.test' }], graphqlSchemas: [], isMaskEnabled: false,
    });
    const payload = await encodeSharedScenario(scenario);
    expect(payload).toMatch(/^1\.[A-Za-z0-9_-]+$/);
    const link = buildShareLink(payload);
    expect(link.startsWith(`${SHARE_LINK_BASE_URL}#1.`)).toBe(true);
    expect(getSharePayloadFromText(`  ${link}  `)).toBe(payload);
    const decoded = await decodeSharePayload(payload) as typeof scenario;
    expect(decoded.group).toEqual({ name: 'Checkout', variables: [{ name: 'baseUrl', value: 'https://dev.test' }] });
    expect(decoded.rules.map((rule) => rule.name)).toEqual(['Perfil', 'Preço']);
    // Nunca leva o cURL guardado nem o vínculo com a aba.
    expect(decoded.rules[0].curl).toBeUndefined();
    expect(decoded.rules[0].scope).toEqual({ type: 'global' });
  });

  it('máscara LGPD: CPF, token, Authorization e cookies mascarados', async () => {
    const scenario = buildSharedScenario({ rules: sampleRules(), name: 'X', graphqlSchemas: [], isMaskEnabled: true });
    const text = JSON.stringify(scenario);
    expect(scenario.isMasked).toBe(true);
    expect(text).not.toContain('123.456.789-09');
    expect(text).not.toContain('segredo');
    expect(text).not.toContain('abc.def');
    expect(text).not.toContain('sid=abc');
    // Em header o valor mascarado é ASCII (o `••••••` quebraria o fetch); no body continua `••••••`.
    expect(scenario.rules[0].response.headers).toEqual([{ name: 'Set-Cookie', value: 'REDACTED' }, { name: 'X-Ok', value: '1' }]);
    expect(scenario.rules[1].request?.headers[0].value).toBe('REDACTED');
    expect(scenario.rules[0].response.body).toMatchObject({ content: expect.stringContaining('••••••') });
  });

  it('só as páginas /importar do site recebem o link', () => {
    expect(SHARE_IMPORT_PAGE_PATTERN.test('https://web.huttbr.com/importar')).toBe(true);
    expect(SHARE_IMPORT_PAGE_PATTERN.test('https://web.huttbr.com/pt-BR/importar.html')).toBe(true);
    expect(SHARE_IMPORT_PAGE_PATTERN.test('https://web.huttbr.com.evil.test/importar')).toBe(false);
    expect(SHARE_IMPORT_PAGE_PATTERN.test('https://web.huttbr.com/outra')).toBe(false);
  });
});

describe('importar o link', () => {
  it('confere cada regra, destaca o código JS e importa num grupo novo desligado', async () => {
    const payload = await encodeSharedScenario(buildSharedScenario({ rules: sampleRules(), name: 'Checkout', graphqlSchemas: [], isMaskEnabled: true }));
    const preview = convertSharedDataToPreview(await decodeSharePayload(payload));
    expect(preview.groupName).toBe('Checkout');
    expect(preview.rules.map((item) => [item.rule.name, item.hasScript])).toEqual([['Perfil', false], ['Preço', true]]);
    expect(preview.isMasked).toBe(true);

    const withoutScripts = buildSharedScenarioImport(preview, { isScriptIncluded: false, groupName: 'Compartilhado — Checkout' });
    expect(withoutScripts.group).toMatchObject({ name: 'Compartilhado — Checkout', enabled: false });
    expect(withoutScripts.rules.map((rule) => rule.name)).toEqual(['Perfil']);
    expect(withoutScripts.skippedScriptCount).toBe(1);
    expect(withoutScripts.rules[0].groupId).toBe(withoutScripts.group.id);
    expect(withoutScripts.rules[0].id).not.toBe(sampleRules()[0].id);

    const withScripts = buildSharedScenarioImport(preview, { isScriptIncluded: true, groupName: 'G' });
    expect(withScripts.rules).toHaveLength(2);
  });

  it('regra malformada fica de fora; aba vira global; cURL é descartado', async () => {
    const payload = await encodeJson({
      format: 'webhuttbr-share', version: 1, group: { name: 'Forjado' }, isMasked: false,
      rules: [
        { name: 'ok', match: { url: '/x', matchType: 'contains', methods: [] }, scope: { type: 'tab', tabId: 3 }, mode: 'mock',
          response: { headers: [], body: { type: 'none' } }, curl: { url: 'https://x', method: 'GET', headers: [] } },
        { name: 'quebrada', match: { url: 1 }, response: {} },
      ],
    });
    const preview = convertSharedDataToPreview(await decodeSharePayload(payload));
    expect(preview.invalidCount).toBe(1);
    expect(preview.rules[0].rule.scope).toEqual({ type: 'global' });
    expect(preview.rules[0].rule.curl).toBeUndefined();
  });

  it('erros: não é link, link cortado, outro JSON, sem regras, grande demais e bomba de compressão', async () => {
    const codeOf = async (promise: Promise<unknown>) => {
      try {
        await promise;
        return 'ok';
      } catch (error) {
        return error instanceof SharedScenarioError ? error.code : String(error);
      }
    };
    expect(await codeOf(decodeSharePayload('nada'))).toBe('notShareLink');
    const payload = await encodeSharedScenario(buildSharedScenario({ rules: sampleRules(), name: 'X', graphqlSchemas: [], isMaskEnabled: false }));
    expect(await codeOf(decodeSharePayload(payload.slice(0, payload.length / 2)))).toBe('corrupted');
    expect(await codeOf(decodeSharePayload(`1.${'A'.repeat(SHARE_LINK_MAX_LENGTH)}`))).toBe('tooLarge');
    expect(await codeOf(decodeSharePayload(await encodeJson({ format: 'outro' })).then(convertSharedDataToPreview))).toBe('notScenario');
    expect(await codeOf(decodeSharePayload(await encodeJson({ format: 'webhuttbr-share', rules: [] })).then(convertSharedDataToPreview))).toBe('empty');
    // 6 MB de espaços comprimem para poucos KB: a leitura para no teto de 5 MB.
    const bomb = await encodeJson({ format: 'webhuttbr-share', rules: [], pad: ' '.repeat(6 * 1024 * 1024) });
    expect(bomb.length).toBeLessThan(SHARE_LINK_MAX_LENGTH);
    expect(await codeOf(decodeSharePayload(bomb))).toBe('tooLarge');
  });
});
