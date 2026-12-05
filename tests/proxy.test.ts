import { describe, expect, it } from 'vitest';
import {
  type MapRemote, applyMapRemoteToUrl, buildMapRemoteDnrRules, buildMapRemoteRules, convertToMapRemotes, getMapRemoteListProblems,
  getMapRemoteProblems, isMapRemoteRuleId, parseMapRemoteEndpoint,
} from '../src/shared/map-remote';
import {
  DEFAULT_PROXY_CONFIG, type ProxyConfig, type ProxyProfile, buildPacData, buildPacScript, convertToProxyConfigImport, evaluateProxyRoute,
  getPacTarget, getProxyConfigErrors, getUrlSeenByPac, isValidBypassEntry, isValidProxyHost, isValidProxyPort, isValidRoutePattern,
  matchShellExpression, sanitizeStoredProxyConfig, serializePacData,
} from '../src/shared/proxy-config';
import { buildRedirectUrl } from '../src/shared/request-transform';

// ───────────────────────────── PAC simulado ─────────────────────────────

/** Funções do ambiente PAC (como no Chrome/Mozilla), sem DNS. */
const pacEnvironment = {
  shExpMatch: (text: string, pattern: string) => matchShellExpression(text, pattern),
  dnsDomainIs: (host: string, domain: string) => host.length >= domain.length && host.endsWith(domain),
  isPlainHostName: (host: string) => !host.includes('.'),
  // Se o PAC tentar resolver DNS, o teste quebra (o nosso não pode depender de rede).
  dnsResolve: () => { throw new Error('PAC não deve resolver DNS'); },
  isResolvable: () => { throw new Error('PAC não deve resolver DNS'); },
  isInNet: () => { throw new Error('PAC não deve resolver DNS'); },
};

/** Avalia o script PAC de verdade (texto), com as funções simuladas. */
function runPac(script: string, url: string): string {
  const names = Object.keys(pacEnvironment);
  const factory = new Function(...names, `${script}\nreturn FindProxyForURL;`) as (...fns: unknown[]) => (url: string, host: string) => string;
  const findProxyForUrl = factory(...Object.values(pacEnvironment));
  const parsed = new URL(url);
  return findProxyForUrl(getUrlSeenByPac(parsed), parsed.hostname);
}

const corp: ProxyProfile = { id: 'corp', name: 'Empresa', scheme: 'http', host: 'proxy.empresa.com.br', port: 3128 };
const secure: ProxyProfile = { id: 'secure', name: 'Seguro', scheme: 'https', host: '10.0.0.5', port: 443 };
const socks: ProxyProfile = { id: 'socks', name: 'Túnel', scheme: 'socks5', host: '127.0.0.1', port: 1080 };
const socks4: ProxyProfile = { id: 'socks4', name: 'Velho', scheme: 'socks4', host: '[::1]', port: 1081 };

function makeConfig(partial: Partial<ProxyConfig> = {}): ProxyConfig {
  return { ...DEFAULT_PROXY_CONFIG, bypass: [...DEFAULT_PROXY_CONFIG.bypass], mode: 'rules', profiles: [corp, secure, socks, socks4], ...partial };
}

describe('proxy: validação', () => {
  it('host do proxy: nome, IPv4 e IPv6; recusa esquema, caminho, espaço e código', () => {
    for (const host of ['proxy.empresa.com.br', 'localhost', '10.0.0.5', '[::1]', '::1', 'PROXY.Exemplo.com']) expect(isValidProxyHost(host), host).toBe(true);
    for (const host of ['', 'http://proxy', 'proxy/x', 'pro xy', '"; alert(1); "', '256.1.1.1', '-proxy.com', 'a..b', '[zz::1]', 'proxy:8080']) {
      expect(isValidProxyHost(host), host).toBe(false);
    }
  });

  it('porta: inteiro de 1 a 65535', () => {
    expect([1, 80, 65535].every(isValidProxyPort)).toBe(true);
    expect([0, 65536, 80.5, Number.NaN, -1].some(isValidProxyPort)).toBe(false);
  });

  it('padrões de regra e exceções', () => {
    expect(isValidRoutePattern('*.empresa.com.br')).toBe(true);
    expect(isValidRoutePattern('api.*.com')).toBe(true);
    expect(isValidRoutePattern('http://intranet/*')).toBe(true);
    expect(isValidRoutePattern('')).toBe(false);
    expect(isValidRoutePattern('a b')).toBe(false);
    expect(isValidRoutePattern("x'); alert(1); ('")).toBe(false);
    expect(isValidRoutePattern('http://x/"y')).toBe(false);
    expect(isValidBypassEntry('<local>')).toBe(true);
    expect(isValidBypassEntry('*.local')).toBe(true);
    expect(isValidBypassEntry('<script>')).toBe(false);
  });

  it('configuração: aponta perfil inválido, regra órfã, modo fixo sem perfil', () => {
    expect(getProxyConfigErrors(makeConfig())).toEqual([]);
    const errors = getProxyConfigErrors(makeConfig({
      profiles: [{ ...corp, host: 'http://x', port: 0 }],
      routes: [{ id: 'r', pattern: '*.a.com', profileId: 'sumiu' }, { id: 'r2', pattern: '', profileId: null }],
      mode: 'fixed', fixedProfileId: 'sumiu', defaultProfileId: 'sumiu',
    }));
    expect(errors.length).toBe(6);
  });
});

describe('proxy: script PAC', () => {
  it('destinos no formato do PAC para cada tipo', () => {
    expect(getPacTarget(corp)).toBe('PROXY proxy.empresa.com.br:3128');
    expect(getPacTarget(secure)).toBe('HTTPS 10.0.0.5:443');
    expect(getPacTarget(socks)).toBe('SOCKS5 127.0.0.1:1080');
    expect(getPacTarget(socks4)).toBe('SOCKS [::1]:1081');
    expect(getPacTarget(undefined)).toBe('DIRECT');
    expect(getPacTarget({ ...corp, host: 'x y' })).toBe('DIRECT');
  });

  it('nada do usuário vira código: padrões e nomes entram como JSON escapado', () => {
    const evil = makeConfig({
      profiles: [{ ...corp, name: '</script><script>alert(1)</script> ' }],
      routes: [{ id: 'r', pattern: 'http://x/*</script>*', profileId: 'corp' }, { id: 'r2', pattern: '*.a.com', profileId: 'corp' }],
      bypass: ['localhost'],
    });
    const script = buildPacScript(evil);
    expect(script).not.toContain('</script>');
    expect(script).not.toContain(' ');
    expect(script).not.toContain('alert');
    // O Chrome só aceita PAC em ASCII.
    expect(/^[\x09\x0a\x20-\x7e]*$/.test(buildPacScript(makeConfig({ routes: [{ id: 'u', pattern: 'http://exemplo.com/ação*', profileId: 'corp' }] })))).toBe(true);
    // O nome do perfil nem vai para o PAC (só o destino).
    expect(script).toContain('PROXY proxy.empresa.com.br:3128');
    expect(serializePacData({ bypass: ['<local>'], routes: [], fallback: 'DIRECT' })).toBe('{"bypass":["\\u003clocal\\u003e"],"routes":[],"fallback":"DIRECT"}');
    // E o PAC continua funcionando com o JSON escapado.
    expect(runPac(buildPacScript(makeConfig({ bypass: ['<local>'] })), 'http://intranet/x')).toBe('DIRECT');
  });

  it('curingas: *.dominio casa o domínio e os subdomínios; ? casa um caractere', () => {
    const config = makeConfig({ routes: [
      { id: '1', pattern: '*.empresa.com.br', profileId: 'corp' },
      { id: '2', pattern: 'api?.exemplo.com', profileId: 'socks' },
      { id: '3', pattern: 'http://intranet.exemplo.com/admin/*', profileId: 'secure' },
    ] });
    const script = buildPacScript(config);
    const cases: Array<[string, string]> = [
      ['https://empresa.com.br/', 'PROXY proxy.empresa.com.br:3128'],
      ['https://www.empresa.com.br/x', 'PROXY proxy.empresa.com.br:3128'],
      ['https://a.b.empresa.com.br/x', 'PROXY proxy.empresa.com.br:3128'],
      ['https://naoempresa.com.br/', 'DIRECT'],
      ['https://API1.exemplo.com/', 'SOCKS5 127.0.0.1:1080'],
      ['https://api12.exemplo.com/', 'DIRECT'],
      ['http://intranet.exemplo.com/admin/users', 'HTTPS 10.0.0.5:443'],
      ['http://intranet.exemplo.com/publico', 'DIRECT'],
    ];
    for (const [url, expected] of cases) {
      expect(runPac(script, url), url).toBe(expected);
      expect(evaluateProxyRoute(config, url).target, url).toBe(expected);
    }
  });

  it('ordem: a primeira regra que casa decide; senão, a regra padrão', () => {
    const config = makeConfig({
      routes: [
        { id: '1', pattern: 'direto.empresa.com.br', profileId: null },
        { id: '2', pattern: '*.empresa.com.br', profileId: 'corp' },
        { id: '3', pattern: '*.empresa.com.br', profileId: 'socks' },
      ],
      defaultProfileId: 'secure',
    });
    const script = buildPacScript(config);
    expect(runPac(script, 'https://direto.empresa.com.br/')).toBe('DIRECT');
    expect(runPac(script, 'https://app.empresa.com.br/')).toBe('PROXY proxy.empresa.com.br:3128');
    expect(runPac(script, 'https://google.com/')).toBe('HTTPS 10.0.0.5:443');
    expect(evaluateProxyRoute(config, 'https://app.empresa.com.br/')).toEqual({ target: 'PROXY proxy.empresa.com.br:3128', reason: 'route', routeIndex: 1 });
    expect(evaluateProxyRoute(config, 'https://google.com/').reason).toBe('default');
  });

  it('exceções (bypass) vencem as regras e o modo fixo: localhost, 127.0.0.1, ::1 e <local>', () => {
    const config = makeConfig({ mode: 'fixed', fixedProfileId: 'corp' });
    const script = buildPacScript(config);
    for (const url of ['http://localhost:3000/', 'http://127.0.0.1/', 'http://[::1]:8080/', 'http://intranet/']) {
      expect(runPac(script, url), url).toBe('DIRECT');
      expect(evaluateProxyRoute(config, url).reason, url).toBe('bypass');
    }
    expect(runPac(script, 'https://qualquer.com/')).toBe('PROXY proxy.empresa.com.br:3128');
    expect(evaluateProxyRoute(config, 'https://qualquer.com/').reason).toBe('fixed');
  });

  it('https: o PAC só vê esquema e host (padrões de caminho não casam), como no Chrome', () => {
    const config = makeConfig({ routes: [{ id: '1', pattern: 'https://site.com/api/*', profileId: 'corp' }] });
    expect(getUrlSeenByPac(new URL('https://site.com/api/x?y=1'))).toBe('https://site.com/');
    expect(runPac(buildPacScript(config), 'https://site.com/api/x')).toBe('DIRECT');
    expect(evaluateProxyRoute(config, 'https://site.com/api/x').target).toBe('DIRECT');
  });

  it('avaliação em TypeScript dá o mesmo resultado que o PAC em muitas combinações', () => {
    const patterns = ['*.a.com', 'b.a.com', '*', 'c?.net', 'http://*.d.org/x*', '*.e.*', 'localhost'];
    const urls = ['https://a.com/', 'http://b.a.com/p', 'http://c1.net/', 'http://c12.net/', 'http://w.d.org/xyz', 'http://w.d.org/y',
      'https://f.e.io/', 'http://localhost/', 'http://plain/', 'https://z.com/'];
    let seed = 7;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let round = 0; round < 60; round++) {
      const routes = Array.from({ length: 1 + Math.floor(random() * 4) }, (_, index) => ({
        id: String(index), pattern: patterns[Math.floor(random() * patterns.length)],
        profileId: [null, 'corp', 'secure', 'socks'][Math.floor(random() * 4)],
      }));
      const config = makeConfig({ routes, bypass: random() > 0.5 ? ['<local>'] : [], defaultProfileId: random() > 0.5 ? 'socks4' : null });
      const script = buildPacScript(config);
      for (const url of urls) expect(evaluateProxyRoute(config, url).target, `${url} ${JSON.stringify(routes)}`).toBe(runPac(script, url));
    }
  });

  it('modo desligado: tudo direto; modo fixo ignora as regras', () => {
    expect(evaluateProxyRoute(makeConfig({ mode: 'off' }), 'https://x.com/').reason).toBe('off');
    const fixed = buildPacData(makeConfig({ mode: 'fixed', fixedProfileId: 'socks', routes: [{ id: '1', pattern: '*', profileId: null }] }));
    expect(fixed.routes).toEqual([]);
    expect(fixed.fallback).toBe('SOCKS5 127.0.0.1:1080');
  });
});

describe('proxy: importação e storage', () => {
  it('importa campo a campo, recusa o inválido e volta desligado; credenciais só de HTTP/HTTPS', () => {
    const parsed = convertToProxyConfigImport({
      config: {
        mode: 'fixed', fixedProfileId: 'corp',
        profiles: [corp, socks, { id: 'ruim', name: 'x', scheme: 'ftp', host: 'a', port: 1 }, { id: 'ruim2', name: 'y', scheme: 'http', host: 'a b', port: 1 }],
        routes: [{ id: 'r1', pattern: '*.a.com', profileId: 'corp' }, { id: 'r2', pattern: '*.b.com', profileId: 'ruim' }, { pattern: 'x y', profileId: null }],
        bypass: ['localhost', '<script>'],
        defaultProfileId: 'socks',
      },
      credentials: { corp: { username: 'ana', password: 's3nha' }, socks: { username: 'x', password: 'y' }, nada: { username: 'z', password: 'w' } },
    });
    expect(parsed?.config.mode).toBe('off');
    expect(parsed?.config.profiles.map((p) => p.id)).toEqual(['corp', 'socks']);
    expect(parsed?.config.routes.map((r) => r.pattern)).toEqual(['*.a.com']);
    expect(parsed?.config.bypass).toEqual(['localhost']);
    expect(parsed?.config.defaultProfileId).toBe('socks');
    expect(parsed?.credentials).toEqual({ corp: { username: 'ana', password: 's3nha' } });
    expect(parsed?.skippedCount).toBe(7);
    expect(convertToProxyConfigImport({ nada: 1 })).toBeUndefined();
  });

  it('storage corrompido vira o padrão; modo fixo com perfil sumido vira desligado', () => {
    expect(sanitizeStoredProxyConfig(undefined)).toEqual(DEFAULT_PROXY_CONFIG);
    expect(sanitizeStoredProxyConfig('x').mode).toBe('off');
    expect(sanitizeStoredProxyConfig({ ...makeConfig(), mode: 'fixed', fixedProfileId: 'sumiu' }).mode).toBe('off');
    expect(sanitizeStoredProxyConfig({ ...makeConfig(), mode: 'rules' }).mode).toBe('rules');
  });
});

// ───────────────────────────── Map Remote ─────────────────────────────

function makeMapping(partial: Partial<MapRemote> = {}): MapRemote {
  return { id: 'm1', enabled: true, source: 'www.loja.com', target: 'http://localhost:3000', engine: 'dnr', ...partial };
}

describe('Map Remote', () => {
  it('lê origem/destino: [esquema://]host[:porta], sem caminho, query, usuário ou curinga', () => {
    expect(parseMapRemoteEndpoint('www.loja.com')).toEqual({ host: 'www.loja.com' });
    expect(parseMapRemoteEndpoint('http://localhost:3000/')).toEqual({ scheme: 'http', host: 'localhost', port: 3000 });
    expect(parseMapRemoteEndpoint('HTTPS://Staging.Loja.com')).toEqual({ scheme: 'https', host: 'staging.loja.com' });
    for (const bad of ['', 'ftp://x.com', 'x.com/path', 'x.com?q=1', 'user@x.com', '*.x.com', 'x y.com', 'http://']) {
      expect(parseMapRemoteEndpoint(bad), bad).toBeUndefined();
    }
  });

  it('troca só a origem e mantém caminho e query', () => {
    expect(applyMapRemoteToUrl(makeMapping(), 'https://www.loja.com/produtos/1?cor=azul#x')).toBe('http://localhost:3000/produtos/1?cor=azul#x');
    expect(applyMapRemoteToUrl(makeMapping({ target: 'staging.loja.com' }), 'https://www.loja.com:8443/a')).toBe('https://staging.loja.com/a');
    expect(applyMapRemoteToUrl(makeMapping({ target: 'staging.loja.com' }), 'http://www.loja.com/a')).toBe('http://staging.loja.com/a');
    expect(applyMapRemoteToUrl(makeMapping(), 'https://cdn.www.loja.com/a')).toBeUndefined();
    expect(applyMapRemoteToUrl(makeMapping(), 'https://www.loja.com.evil.com/a')).toBeUndefined();
    expect(applyMapRemoteToUrl(makeMapping({ source: 'http://www.loja.com:8080' }), 'http://www.loja.com/a')).toBeUndefined();
    expect(applyMapRemoteToUrl(makeMapping({ source: 'http://www.loja.com:8080' }), 'http://www.loja.com:8080/a')).toBe('http://localhost:3000/a');
  });

  it('problemas: inválido, origem = destino, origem repetida entre os ligados', () => {
    expect(getMapRemoteProblems(makeMapping())).toEqual([]);
    expect(getMapRemoteProblems(makeMapping({ source: 'x/y', target: '' })).map((p) => p.code)).toEqual(['source', 'target']);
    expect(getMapRemoteProblems(makeMapping({ target: 'www.loja.com' })).map((p) => p.code)).toEqual(['same']);
    expect(getMapRemoteListProblems([makeMapping(), makeMapping({ id: 'm2' })]).map((p) => p.code)).toEqual(['duplicate']);
    expect(getMapRemoteListProblems([makeMapping(), makeMapping({ id: 'm2', enabled: false })])).toEqual([]);
  });

  it('motores CDP e página: regra sintética de redirecionamento (regex) que o motor já sabe aplicar', () => {
    const rules = buildMapRemoteRules([
      makeMapping({ engine: 'cdp', keepHostHeader: true, source: 'http://www.loja.com:8080' }),
      makeMapping({ id: 'm2', engine: 'page', source: 'api.loja.com', keepHostHeader: true }),
      makeMapping({ id: 'm3', engine: 'dnr', source: 'outra.com' }),
      makeMapping({ id: 'm4', engine: 'page', enabled: false, source: 'desligado.com' }),
    ]);
    expect(rules.map((rule) => [rule.engine, rule.id])).toEqual([['cdp', 'map-remote-m1'], ['page', 'map-remote-m2']]);
    expect(rules.every((rule) => isMapRemoteRuleId(rule.id) && rule.mode === 'modify' && rule.match.matchType === 'regex')).toBe(true);
    // Host: o CDP recusa ("Unsafe header") e o motor página não pode mandar; só o DNR mantém.
    expect(rules.every((rule) => rule.request?.headers.length === 0)).toBe(true);
    const [cdpRule, pageRule] = rules;
    expect(buildRedirectUrl(cdpRule.match, cdpRule.request!.redirectUrl, 'http://www.loja.com:8080/a/b?c=1')).toBe('http://localhost:3000/a/b?c=1');
    expect(buildRedirectUrl(pageRule.match, pageRule.request!.redirectUrl, 'https://api.loja.com/v1?x=2')).toBe('http://localhost:3000/v1?x=2');
    expect(new RegExp(pageRule.match.url).test('https://api.loja.com.br/v1')).toBe(false);
  });

  it('motor DNR: redirect por transform (host, esquema, porta) e headers CORS só com "Corrigir CORS"', () => {
    const rules = buildMapRemoteDnrRules([
      makeMapping({ source: 'www.loja.com', target: 'http://localhost:3000', fixCors: true }),
      makeMapping({ id: 'm2', engine: 'page', source: 'http://api.loja.com:8080', target: 'staging.loja.com', fixCors: true }),
      makeMapping({ id: 'm3', engine: 'cdp', source: 'cdp.com', fixCors: true }),
      makeMapping({ id: 'm4', engine: 'dnr', source: 'semcors.com', target: 'outro.com' }),
      makeMapping({ id: 'm5', engine: 'dnr', source: 'http://vhost.com:8080', target: 'http://127.0.0.1:3000', keepHostHeader: true }),
      makeMapping({ id: 'm6', engine: 'page', source: 'nohost.com', target: 'b.com', keepHostHeader: true }),
    ]);
    expect(rules.map((rule) => rule.action.type)).toEqual(['redirect', 'modifyHeaders', 'modifyHeaders', 'redirect', 'redirect', 'modifyHeaders']);
    expect(rules[5].action.requestHeaders).toEqual([{ header: 'host', operation: 'set', value: 'vhost.com:8080' }]);
    expect(rules[5].condition.regexFilter).toBe('^(http)://127\\.0\\.0\\.1:3000/');
    expect(rules[0].action.redirect?.transform).toEqual({ scheme: 'http', host: 'localhost', port: '3000' });
    expect(rules[0].condition.regexFilter).toBe('^(https?)://www\\.loja\\.com(?::[0-9]+)?/');
    expect(rules[3].action.redirect?.transform).toEqual({ host: 'outro.com', port: '' });
    const cors = rules[2];
    expect(cors.condition.initiatorDomains).toEqual(['api.loja.com']);
    expect(cors.action.responseHeaders?.find((h) => h.header === 'access-control-allow-origin')?.value).toBe('http://api.loja.com:8080');
    expect(new Set(rules.map((rule) => rule.id)).size).toBe(rules.length);
  });

  it('importação/storage: campo a campo, inválidos e ids repetidos ficam de fora', () => {
    const { mappings, skippedCount } = convertToMapRemotes([
      makeMapping({ keepHostHeader: true }),
      { ...makeMapping({ id: 'm2' }), engine: 'outro' },
      makeMapping({ id: 'm1', source: 'b.com' }),
      'lixo',
      { id: 'm5', enabled: 'sim', source: 'c.com', target: 'd.com', engine: 'page', fixCors: 1 },
    ]);
    expect(mappings.map((m) => m.id)).toEqual(['m1', 'm5']);
    expect(mappings[0].keepHostHeader).toBe(true);
    expect(mappings[1]).toEqual({ id: 'm5', enabled: false, source: 'c.com', target: 'd.com', engine: 'page' });
    expect(skippedCount).toBe(3);
  });
});
