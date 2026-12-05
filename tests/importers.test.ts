import { describe, expect, it } from 'vitest';
import { applyBodyAction } from '../src/shared/body-transform';
import { convertExternalImport, isXmlImportText } from '../src/shared/importers';
import { convertCharlesExport, parseCharlesXml } from '../src/shared/importers/charles';
import { convertModHeaderExport, isModHeaderExport } from '../src/shared/importers/modheader';
import { convertPostmanCollection, isPostmanCollection } from '../src/shared/importers/postman';
import { convertRequestlyExport, isRequestlyExport } from '../src/shared/importers/requestly';
import { parseXml } from '../src/shared/importers/xml';
import { isUrlMatching } from '../src/shared/match';
import { applyRequestChanges } from '../src/shared/request-transform';
import { getRuleValidationErrors } from '../src/shared/rule-validation';
import type { Rule } from '../src/shared/types';

// ───────────────────────────── fixtures ─────────────────────────────

/** Exportação do Requestly (Share → Download), formato atual com pares de Headers v2. */
const REQUESTLY_EXPORT = [
  {
    creationDate: 1717000000000, description: '', id: 'Group_k3p9', isFavourite: false, name: 'Checkout', objectType: 'group',
    status: 'Active', modificationDate: 1717000000000,
  },
  {
    creationDate: 1717000000001, description: '', groupId: 'Group_k3p9', id: 'Redirect_a1b2c', isSample: false, name: 'API para staging',
    objectType: 'rule', ruleType: 'Redirect', status: 'Active', version: 2,
    pairs: [{
      id: 'p1', destinationType: 'url', destination: 'https://staging.loja.com/$1',
      source: { key: 'Url', operator: 'Wildcard_Matches', value: 'https://api.loja.com/*', filters: [{ requestMethod: ['GET', 'POST'] }] },
    }],
  },
  {
    groupId: '', id: 'Headers_x9y8', name: 'Token de teste', objectType: 'rule', ruleType: 'Headers', status: 'Inactive', version: 2,
    pairs: [{
      id: 'p2', source: { key: 'host', operator: 'Equals', value: 'api.loja.com', filters: [] },
      modifications: {
        Request: [{ header: 'Authorization', value: 'Bearer abc', type: 'Add', id: 'm1' }, { header: 'Cookie', value: '', type: 'Remove', id: 'm2' }],
        Response: [{ header: 'Access-Control-Allow-Origin', value: '*', type: 'Modify', id: 'm3' }, { header: 'Server', value: '', type: 'Remove', id: 'm4' }],
      },
    }],
  },
  {
    groupId: 'Group_k3p9', id: 'Response_r1', name: 'Carrinho vazio', objectType: 'rule', ruleType: 'Response', status: 'Active',
    pairs: [{
      id: 'p3', source: { key: 'Url', operator: 'Contains', value: '/api/cart', filters: [{ requestPayload: { key: 'operationName', value: 'GetCart' } }] },
      response: { type: 'static', value: '{"items":[]}', statusCode: '200', resourceType: 'graphqlApi', serveWithoutRequest: true },
    }],
  },
  {
    id: 'Response_code', name: 'Resposta por código', objectType: 'rule', ruleType: 'Response', status: 'Active',
    pairs: [{ source: { key: 'Url', operator: 'Contains', value: '/x' }, response: { type: 'code', value: 'function modifyResponse(){}' } }],
  },
  {
    id: 'Request_b1', name: 'Body novo', objectType: 'rule', ruleType: 'Request', status: 'Active',
    pairs: [{ source: { key: 'path', operator: 'Equals', value: '/api/order' }, request: { type: 'static', value: '{"coupon":"X"}' } }],
  },
  {
    id: 'QueryParam_q1', name: 'Debug', objectType: 'rule', ruleType: 'QueryParam', status: 'Active',
    pairs: [{
      source: { key: 'Url', operator: 'Matches', value: '/api\\/search/i' },
      modifications: [
        { type: 'Add', param: 'debug', value: '1', actionWhenParamExists: 'Overwrite' },
        { type: 'Remove', param: 'cache' },
        { type: 'Remove All' },
      ],
    }],
  },
  {
    id: 'Delay_d1', name: 'Lento', objectType: 'rule', ruleType: 'Delay', status: 'Active',
    pairs: [{ source: { key: 'Url', operator: 'Contains', value: '/api/slow' }, delay: '3000', delayType: 'clientSide' }],
  },
  {
    id: 'Cancel_c1', name: 'Bloquear analytics', objectType: 'rule', ruleType: 'Cancel', status: 'Active',
    pairs: [{ source: { key: 'host', operator: 'Contains', value: 'analytics' } }],
  },
  {
    id: 'UserAgent_u1', name: 'Celular', objectType: 'rule', ruleType: 'UserAgent', status: 'Active',
    pairs: [{ source: { key: 'Url', operator: 'Contains', value: '/m/' }, userAgent: 'Mozilla/5.0 (iPhone)', envType: 'device' }],
  },
  { id: 'Script_s1', name: 'Injetar JS', objectType: 'rule', ruleType: 'Script', status: 'Active', pairs: [{ source: { key: 'Url', operator: 'Contains', value: 'x' } }] },
  {
    id: 'Headers_old', name: 'Headers v1', objectType: 'rule', ruleType: 'Headers', status: 'Active',
    pairs: [
      { header: 'X-A', value: '1', type: 'Add', target: 'Request', source: { key: 'Url', operator: 'Contains', value: '/v1' } },
      { header: 'X-B', value: '2', type: 'Add', target: 'Request', source: { key: 'Url', operator: 'Contains', value: '/v1' } },
    ],
  },
];

/** Exportação do ModHeader (lista de perfis, formato versão 2). */
const MODHEADER_EXPORT = [
  {
    title: 'Homologação', shortTitle: '1', version: 2, backgroundColor: '#6b5352', textColor: '#ffffff', hideComment: true, appendMode: false,
    headers: [
      { enabled: true, name: 'X-Tenant', value: 'acme', comment: '' },
      { enabled: true, name: 'Accept-Language', value: '', comment: 'remove' },
      { enabled: false, name: 'X-Off', value: '1', comment: '' },
    ],
    respHeaders: [{ enabled: true, name: 'X-Frame-Options', value: 'ALLOWALL', comment: '' }],
    urlFilters: [{ enabled: true, urlRegex: '.*://api\\.loja\\.com/.*', comment: '' }],
    excludeUrlFilters: [{ enabled: true, urlRegex: '.*/health', comment: '' }],
    resFilters: [],
    urlReplacements: [{ enabled: true, name: 'api.loja.com', value: 'localhost:3000', comment: '' }],
  },
  {
    title: 'Sem filtro', shortTitle: '2', version: 2,
    headers: [{ enabled: true, name: 'X-Debug', value: 'true', comment: '' }],
    respHeaders: [], urlFilters: [], cookieHeaders: [{ enabled: true, name: 'session', value: 'x' }, { enabled: true, name: 'old', value: '' }],
    setCookieHeaders: [{ enabled: true, name: 'flag', value: 'on' }],
  },
];

/** Rewrite exportado do Charles 4.x (Tools → Rewrite → Export). */
const CHARLES_REWRITE_XML = `<?xml version='1.0' encoding='UTF-8' ?>
<?charles serialisation-version='2.0' ?>
<rewriteSet-array>
  <rewriteSet>
    <active>true</active>
    <name>Ambiente &amp; CSP</name>
    <hosts>
      <locationPatterns>
        <locationMatch>
          <location>
            <protocol>https</protocol>
            <host>api.loja.com</host>
            <port>443</port>
            <path>/v1/*</path>
          </location>
          <enabled>true</enabled>
        </locationMatch>
      </locationPatterns>
    </hosts>
    <rules>
      <rewriteRule>
        <active>true</active><ruleType>1</ruleType>
        <matchHeader></matchHeader><matchValue></matchValue>
        <matchHeaderRegex>false</matchHeaderRegex><matchValueRegex>false</matchValueRegex>
        <matchRequest>true</matchRequest><matchResponse>false</matchResponse>
        <newHeader>X-Env</newHeader><newValue>qa</newValue>
        <newHeaderRegex>false</newHeaderRegex><newValueRegex>false</newValueRegex>
        <matchWholeValue>false</matchWholeValue><caseSensitive>false</caseSensitive><replaceType>2</replaceType>
      </rewriteRule>
      <rewriteRule>
        <active>true</active><ruleType>3</ruleType>
        <matchHeader>Content-Security-Policy</matchHeader><matchValue>(.*)object-src 'none';(.*)</matchValue>
        <matchHeaderRegex>false</matchHeaderRegex><matchValueRegex>true</matchValueRegex>
        <matchRequest>false</matchRequest><matchResponse>true</matchResponse>
        <newHeader></newHeader><newValue>$1$2</newValue>
        <matchWholeValue>false</matchWholeValue><replaceType>2</replaceType>
      </rewriteRule>
      <rewriteRule>
        <active>true</active><ruleType>7</ruleType>
        <matchHeader></matchHeader><matchValue>"price":10</matchValue>
        <matchValueRegex>false</matchValueRegex>
        <matchRequest>false</matchRequest><matchResponse>true</matchResponse>
        <newValue>"price":99</newValue>
        <matchWholeValue>false</matchWholeValue><caseSensitive>true</caseSensitive>
      </rewriteRule>
      <rewriteRule>
        <active>true</active><ruleType>11</ruleType>
        <matchValue>200</matchValue><matchRequest>false</matchRequest><matchResponse>true</matchResponse>
        <newValue>503 Service Unavailable</newValue>
      </rewriteRule>
      <rewriteRule>
        <active>true</active><ruleType>8</ruleType>
        <matchRequest>true</matchRequest><newHeader>debug</newHeader><newValue>1</newValue>
      </rewriteRule>
      <rewriteRule>
        <active>false</active><ruleType>2</ruleType><matchHeader>X-Ignored</matchHeader><matchRequest>true</matchRequest>
      </rewriteRule>
    </rules>
  </rewriteSet>
  <rewriteSet>
    <active>false</active>
    <name>Trocar host</name>
    <hosts><locationPatterns><locationMatch><location><host>*.loja.com</host></location><enabled>true</enabled></locationMatch></locationPatterns></hosts>
    <rules>
      <rewriteRule><active>true</active><ruleType>4</ruleType><matchValue>loja.com</matchValue><matchRequest>true</matchRequest><newValue>loja.dev</newValue></rewriteRule>
    </rules>
  </rewriteSet>
</rewriteSet-array>`;

/** Map Remote dentro do arquivo de todas as configurações (File → Export Settings, .config). */
const CHARLES_CONFIG_XML = `<?xml version="1.0" encoding="UTF-8"?>
<?charles serialisation-version='2.0' ?>
<configuration>
  <!-- outras ferramentas -->
  <mapRemote>
    <toolEnabled>true</toolEnabled>
    <mappings>
      <mapMapping>
        <sourceLocation><protocol>https</protocol><host>api.loja.com</host><path>/v2/*</path></sourceLocation>
        <destLocation><protocol>http</protocol><host>localhost</host><port>3000</port></destLocation>
        <preserveHostHeader>false</preserveHostHeader>
        <enabled>true</enabled>
      </mapMapping>
    </mappings>
  </mapRemote>
  <mapLocal><mappings><mapLocalMapping><sourceLocation><host>cdn.loja.com</host></sourceLocation><dest>/tmp/x.js</dest></mapLocalMapping></mappings></mapLocal>
</configuration>`;

/** Coleção do Postman v2.1 com pasta, variáveis, auth herdada, exemplos e form-data. */
const POSTMAN_COLLECTION = {
  info: {
    _postman_id: '6f1c9b1e-8d6e-4a77-9b1f-0d7d1e2f3a4b', name: 'Loja API',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}', type: 'string' }] },
  variable: [{ key: 'baseUrl', value: 'https://api.loja.com' }, { key: 'token', value: 'abc123' }],
  item: [
    {
      name: 'Usuários',
      item: [
        {
          name: 'Buscar usuário',
          request: {
            method: 'GET', header: [{ key: 'Accept', value: 'application/json' }, { key: 'X-Off', value: '1', disabled: true }],
            url: { raw: '{{baseUrl}}/users/:id?full=1', host: ['{{baseUrl}}'], path: ['users', ':id'], query: [{ key: 'full', value: '1' }], variable: [{ key: 'id', value: '' }] },
          },
          response: [
            {
              name: 'OK', originalRequest: { method: 'GET', header: [], url: { raw: '{{baseUrl}}/users/7' } }, status: 'OK', code: 200,
              _postman_previewlanguage: 'json', header: [{ key: 'Content-Type', value: 'application/json' }, { key: 'Date', value: 'Mon' }],
              body: '{"id":7,"name":"Ana"}',
            },
            { name: 'Não achou', status: 'Not Found', code: 404, header: [], body: '{}' },
          ],
        },
        {
          name: 'Criar usuário',
          request: {
            method: 'POST', header: [], auth: { type: 'noauth' },
            body: { mode: 'raw', raw: '{"name":"{{nome}}"}', options: { raw: { language: 'json' } } },
            url: { raw: '{{baseUrl}}/users', host: ['{{baseUrl}}'], path: ['users'] },
          },
          response: [],
        },
      ],
    },
    {
      name: 'Upload',
      request: { method: 'POST', header: [], body: { mode: 'formdata', formdata: [{ key: 'file', type: 'file', src: '/x.png' }] }, url: '{{baseUrl}}/upload' },
    },
    {
      name: 'Login',
      request: {
        method: 'POST', header: [],
        body: { mode: 'urlencoded', urlencoded: [{ key: 'user', value: 'ana' }, { key: 'pass', value: 's e' }] },
        url: { raw: '{{baseUrl}}/login', host: ['{{baseUrl}}'], path: ['login'] },
        auth: { type: 'basic', basic: [{ key: 'username', value: 'ana' }, { key: 'password', value: 'x' }] },
      },
    },
  ],
};

// ───────────────────────────── helpers ─────────────────────────────

function findRule(rules: Rule[], name: string): Rule {
  const rule = rules.find((r) => r.name === name);
  if (!rule) throw new Error(`regra "${name}" não encontrada: ${rules.map((r) => r.name).join(', ')}`);
  return rule;
}

function getRedirectedUrl(rule: Rule, url: string): string {
  return applyRequestChanges(rule, rule.request!, { url, headers: [] }).url;
}

// ───────────────────────────── Requestly ─────────────────────────────

describe('importador do Requestly', () => {
  const result = convertRequestlyExport(REQUESTLY_EXPORT, 'Requestly — regras.json');

  it('reconhece a exportação e não confunde com outros formatos', () => {
    expect(isRequestlyExport(REQUESTLY_EXPORT)).toBe(true);
    expect(isRequestlyExport({ data: REQUESTLY_EXPORT })).toBe(true);
    expect(isRequestlyExport(MODHEADER_EXPORT)).toBe(false);
    expect(isRequestlyExport({ log: { entries: [] } })).toBe(false);
  });

  it('grupos do Requestly viram grupos desligados; regras sem grupo vão para o grupo do arquivo', () => {
    expect(result.groups.map((g) => g.name).sort()).toEqual(['Checkout', 'Requestly — regras.json']);
    expect(result.groups.every((g) => !g.enabled)).toBe(true);
    const checkout = result.groups.find((g) => g.name === 'Checkout')!;
    expect(findRule(result.rules, 'API para staging').groupId).toBe(checkout.id);
    expect(findRule(result.rules, 'Lento').groupId).not.toBe(checkout.id);
  });

  it('Redirect com curinga mantém $1 e os métodos do filtro', () => {
    const rule = findRule(result.rules, 'API para staging');
    expect(rule.match.matchType).toBe('regex');
    expect(rule.match.methods).toEqual(['GET', 'POST']);
    expect(getRedirectedUrl(rule, 'https://api.loja.com/v1/users?x=1')).toBe('https://staging.loja.com/v1/users?x=1');
  });

  it('Modify Headers: requisição set/remove, resposta set; remover header da resposta fica no relatório', () => {
    const rule = findRule(result.rules, 'Token de teste');
    expect(rule.enabled).toBe(false);
    expect(rule.request!.headers).toEqual([
      { op: 'set', name: 'Authorization', value: 'Bearer abc' },
      { op: 'remove', name: 'Cookie', value: '' },
    ]);
    expect(rule.response.headers).toEqual([{ name: 'Access-Control-Allow-Origin', value: '*' }]);
    expect(isUrlMatching('https://api.loja.com/v1', rule.match.url, rule.match.matchType)).toBe(true);
    expect(isUrlMatching('https://api.loja.com.br/v1', rule.match.url, rule.match.matchType)).toBe(false);
    expect(result.skipped).toContainEqual({ name: 'Token de teste', reason: 'responseHeaderRemoval', detail: 'Server' });
  });

  it('Modify Response estático com "serve without request" vira mock, com a operação GraphQL', () => {
    const rule = findRule(result.rules, 'Carrinho vazio');
    expect(rule.mode).toBe('mock');
    expect(rule.response).toMatchObject({ status: 200, body: { type: 'replace', content: '{"items":[]}' } });
    expect(rule.match.graphqlOperation).toBe('GetCart');
    expect(rule.request).toBeUndefined();
  });

  it('Modify Request Body, Query Param, Delay e Cancel', () => {
    const body = findRule(result.rules, 'Body novo');
    expect(body.request!.body).toEqual({ type: 'replace', content: '{"coupon":"X"}' });
    expect(isUrlMatching('https://x.com/api/order', body.match.url, 'regex')).toBe(true);
    expect(isUrlMatching('https://x.com/api/order/2', body.match.url, 'regex')).toBe(false);

    const query = findRule(result.rules, 'Debug');
    expect(query.match).toMatchObject({ url: 'api\\/search', matchType: 'regex' });
    expect(query.request!.queryParams).toEqual([{ op: 'set', name: 'debug', value: '1' }, { op: 'remove', name: 'cache', value: '' }]);
    expect(result.skipped).toContainEqual({ name: 'Debug', reason: 'removeAllParams' });

    expect(findRule(result.rules, 'Lento').delayMs).toBe(3000);
    expect(findRule(result.rules, 'Bloquear analytics')).toMatchObject({ mode: 'fail', failureReason: 'blocked' });
    expect(findRule(result.rules, 'Celular').request!.userAgent).toBe('Mozilla/5.0 (iPhone)');
  });

  it('pares de Headers v1 com a mesma URL viram uma regra só', () => {
    const rule = findRule(result.rules, 'Headers v1');
    expect(rule.request!.headers.map((h) => h.name)).toEqual(['X-A', 'X-B']);
    expect(result.rules.filter((r) => r.name.startsWith('Headers v1'))).toHaveLength(1);
  });

  it('o que não tem equivalente é listado, sem quebrar; toda regra importada é válida', () => {
    expect(result.skipped).toContainEqual({ name: 'Resposta por código', reason: 'codeResponse' });
    expect(result.skipped).toContainEqual({ name: 'Injetar JS', reason: 'unsupportedType', detail: 'Script' });
    for (const rule of result.rules) expect(getRuleValidationErrors(rule)).toEqual([]);
  });
});

// ───────────────────────────── ModHeader ─────────────────────────────

describe('importador do ModHeader', () => {
  const result = convertModHeaderExport(MODHEADER_EXPORT);

  it('reconhece perfis (lista, perfil solto, { profiles })', () => {
    expect(isModHeaderExport(MODHEADER_EXPORT)).toBe(true);
    expect(isModHeaderExport(MODHEADER_EXPORT[0])).toBe(true);
    expect(isModHeaderExport({ profiles: MODHEADER_EXPORT })).toBe(true);
    expect(isModHeaderExport(REQUESTLY_EXPORT)).toBe(false);
  });

  it('cada perfil vira um grupo desligado; headers juntos numa regra por filtro de URL', () => {
    expect(result.groups.map((g) => [g.name, g.enabled])).toEqual([['Homologação', false], ['Sem filtro', false]]);
    const rule = findRule(result.rules, 'Homologação');
    expect(rule.match).toMatchObject({ url: '.*://api\\.loja\\.com/.*', matchType: 'regex' });
    expect(rule.request!.headers).toEqual([
      { op: 'set', name: 'X-Tenant', value: 'acme' },
      { op: 'remove', name: 'Accept-Language', value: '' },
    ]);
    expect(rule.response.headers).toEqual([{ name: 'X-Frame-Options', value: 'ALLOWALL' }]);
  });

  it('perfil sem filtro vale para todas as URLs; substituição de URL vira redirecionamento', () => {
    const open = findRule(result.rules, 'Sem filtro');
    expect(isUrlMatching('http://qualquer.site/x', open.match.url, open.match.matchType)).toBe(true);
    const replacement = findRule(result.rules, 'Homologação: api.loja.com');
    expect(getRedirectedUrl(replacement, 'https://api.loja.com/v1')).toBe('https://localhost:3000/v1');
  });

  it('cookies viram request.cookies e response.setCookies; exclusão de URL fica no relatório', () => {
    const open = findRule(result.rules, 'Sem filtro');
    expect(open.request!.cookies).toEqual([{ op: 'set', name: 'session', value: 'x' }, { op: 'remove', name: 'old', value: '' }]);
    expect(open.response.setCookies).toEqual([{ name: 'flag', value: 'on' }]);
    expect(result.skipped).toContainEqual({ name: 'Homologação', reason: 'excludeFilter' });
    expect(result.skipped.some((item) => item.name === 'Sem filtro')).toBe(false);
  });
});

// ───────────────────────────── Charles ─────────────────────────────

describe('leitor de XML', () => {
  it('lê elementos, entidades, CDATA e ignora comentários e instruções', () => {
    const root = parseXml(`<?xml version="1.0"?><!-- c --><a x="1 &amp; 2"><b>t &lt;1&gt;</b><c><![CDATA[<raw>]]></c><d/></a>`);
    expect(root.name).toBe('a');
    expect(root.attributes.x).toBe('1 & 2');
    expect(root.children.map((c) => [c.name, c.text])).toEqual([['b', 't <1>'], ['c', '<raw>'], ['d', '']]);
  });
});

describe('importador do Charles', () => {
  it('Rewrite: um conjunto vira uma regra por local, com as regras do conjunto juntas', () => {
    expect(isXmlImportText(CHARLES_REWRITE_XML)).toBe(true);
    const result = convertCharlesExport(parseCharlesXml(CHARLES_REWRITE_XML), 'Charles');
    const rule = findRule(result.rules, 'Ambiente & CSP');
    expect(result.groups.find((g) => g.id === rule.groupId)).toMatchObject({ name: 'Ambiente & CSP', enabled: false });
    expect(isUrlMatching('https://api.loja.com/v1/users?x=1', rule.match.url, 'regex')).toBe(true);
    expect(isUrlMatching('https://api.loja.com:443/v1/users', rule.match.url, 'regex')).toBe(true);
    expect(isUrlMatching('https://api.loja.com/v2/users', rule.match.url, 'regex')).toBe(false);
    expect(rule.request!.headers).toEqual([{ op: 'set', name: 'X-Env', value: 'qa' }]);
    expect(rule.request!.queryParams).toEqual([{ op: 'set', name: 'debug', value: '1' }]);
    expect(rule.response.status).toBe(503);
    expect(rule.response.whenStatus).toBe('200');
    expect(rule.response.body.type).toBe('regex');
    expect(applyBodyAction('{"price":10}', rule.response.body)).toBe('{"price":99}');
    // Trocar parte do valor de um header não tem equivalente.
    expect(result.skipped).toContainEqual({ name: 'Ambiente & CSP', reason: 'partialValue', detail: 'Modify Header' });
    expect(result.skipped.some((s) => s.detail === 'Remove Header')).toBe(false); // regra inativa: ignorada
  });

  it('Rewrite de host redireciona trocando só o trecho, e respeita o local', () => {
    const result = convertCharlesExport(parseCharlesXml(CHARLES_REWRITE_XML), 'Charles');
    const rule = findRule(result.rules, 'Trocar host');
    expect(rule.enabled).toBe(false);
    expect(getRedirectedUrl(rule, 'https://api.loja.com/v1/x')).toBe('https://api.loja.dev/v1/x');
    expect(isUrlMatching('https://outra.com/loja.com', rule.match.url, 'regex')).toBe(false);
    for (const imported of result.rules) expect(getRuleValidationErrors(imported)).toEqual([]);
  });

  it('Map Remote (arquivo .config) troca protocolo, host e porta e mantém o caminho; Map Local fica no relatório', () => {
    const result = convertCharlesExport(parseCharlesXml(CHARLES_CONFIG_XML), 'Charles Map Remote — x.config');
    expect(result.groups).toHaveLength(1);
    const [rule] = result.rules;
    expect(getRedirectedUrl(rule, 'https://api.loja.com/v2/users?page=2')).toBe('http://localhost:3000/v2/users?page=2');
    expect(isUrlMatching('https://api.loja.com/v1/users', rule.match.url, 'regex')).toBe(false);
    expect(result.skipped).toEqual([{ name: 'Map Local: *://cdn.loja.com/*', reason: 'redirectToFile' }]);
  });

  it('entrada única reconhece o XML pelo texto', () => {
    const result = convertExternalImport(CHARLES_CONFIG_XML, undefined, { getGroupName: (app) => `${app} — x` });
    expect(result?.format).toBe('charles');
    expect(convertExternalImport('<html></html>', undefined, { getGroupName: (app) => app })).toBeUndefined();
  });
});

// ───────────────────────────── Postman ─────────────────────────────

describe('importador do Postman', () => {
  it('reconhece a coleção v2.1', () => {
    expect(isPostmanCollection(POSTMAN_COLLECTION)).toBe(true);
    expect(isPostmanCollection({ requests: [] })).toBe(false);
  });

  it('pela importação de regras: com exemplo vira mock, sem exemplo vai para a coleção', () => {
    const result = convertPostmanCollection(POSTMAN_COLLECTION, { examplesAsRules: true, groupName: 'Postman — loja.json' });
    expect(result.groups).toEqual([expect.objectContaining({ name: 'Postman — loja.json', enabled: false })]);
    const mock = findRule(result.rules, 'Usuários / Buscar usuário');
    expect(mock).toMatchObject({ mode: 'mock', response: { status: 200 } });
    expect(mock.response.body).toEqual({ type: 'replace', content: JSON.stringify({ id: 7, name: 'Ana' }, null, 2) });
    expect(mock.response.headers).toEqual([{ name: 'Content-Type', value: 'application/json' }]);
    // `:id` sem valor vira curinga de um trecho do caminho.
    expect(isUrlMatching('https://api.loja.com/users/7?full=1', mock.match.url, mock.match.matchType)).toBe(true);
    expect(isUrlMatching('https://api.loja.com/users/7/orders', mock.match.url, mock.match.matchType)).toBe(false);
    expect(result.skipped).toContainEqual({ name: 'Usuários / Buscar usuário', reason: 'extraExample', detail: '1' });

    const [collection] = result.collections;
    expect(collection.name).toBe('Loja API');
    expect(collection.requests.map((r) => r.name)).toEqual(['Usuários / Criar usuário', 'Upload', 'Login']);
  });

  it('variáveis, auth herdada/Basic e bodies raw/urlencoded; form-data fica no relatório', () => {
    const result = convertPostmanCollection(POSTMAN_COLLECTION, { examplesAsRules: false, groupName: 'x' });
    expect(result.rules).toEqual([]);
    const requests = Object.fromEntries(result.collections[0].requests.map((saved) => [saved.name, saved.request]));
    expect(requests['Usuários / Buscar usuário']).toEqual({
      url: 'https://api.loja.com/users/:id?full=1', method: 'GET',
      headers: [{ name: 'Accept', value: 'application/json' }, { name: 'Authorization', value: 'Bearer abc123' }],
    });
    expect(requests['Usuários / Criar usuário']).toEqual({
      url: 'https://api.loja.com/users', method: 'POST',
      headers: [{ name: 'Content-Type', value: 'application/json' }], body: '{"name":"{{nome}}"}',
    });
    expect(requests.Login.body).toBe('user=ana&pass=s%20e');
    expect(requests.Login.headers).toContainEqual({ name: 'Authorization', value: `Basic ${btoa('ana:x')}` });
    expect(result.skipped).toContainEqual({ name: 'Upload', reason: 'formDataBody' });
  });
});
