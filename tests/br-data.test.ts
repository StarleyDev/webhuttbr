import { describe, expect, it } from 'vitest';
import {
  BRAZILIAN_AREA_CODES, BRAZILIAN_CITIES, BRAZILIAN_VARIABLE_NAMES, createAlphanumericCnpj, createCnpj, createCpf, createPixRandomKey, createRg,
  formatCnpj, formatCpf, getBrazilianVariableForFieldName, isValidCnpj, isValidCpf, isValidRg, resolveBrazilianVariable,
} from '../src/shared/br-data';
import { createSeededRandom, executeGraphqlMock, getParsedGraphqlSchema } from '../src/shared/graphql-mock';
import { generateExampleFromSchema } from '../src/shared/importers/openapi';
import { renderRuleTemplates, renderTemplate } from '../src/shared/template';
import type { Rule } from '../src/shared/types';

const SAMPLES = 5000;
const context = { url: 'http://x/api', method: 'GET', headers: [], hitCount: 1 };

describe('CPF', () => {
  it('gera milhares de CPFs com dígitos válidos, nunca todos iguais', () => {
    for (let i = 0; i < SAMPLES; i++) {
      const cpf = createCpf();
      expect(cpf).toMatch(/^\d{11}$/);
      expect(isValidCpf(cpf)).toBe(true);
      expect(/^(\d)\1{10}$/.test(cpf)).toBe(false);
    }
  });

  it('valida CPFs conhecidos e rejeita dígito errado e repetidos', () => {
    expect(isValidCpf('529.982.247-25')).toBe(true);
    expect(isValidCpf('52998224725')).toBe(true);
    expect(isValidCpf('529.982.247-24')).toBe(false);
    expect(isValidCpf('111.111.111-11')).toBe(false);
    expect(isValidCpf('1234')).toBe(false);
  });

  it('formata com máscara', () => {
    expect(formatCpf('52998224725')).toBe('529.982.247-25');
  });
});

describe('CNPJ', () => {
  it('gera milhares de CNPJs numéricos válidos (matriz 0001)', () => {
    for (let i = 0; i < SAMPLES; i++) {
      const cnpj = createCnpj();
      expect(cnpj).toMatch(/^\d{8}0001\d{2}$/);
      expect(isValidCnpj(cnpj)).toBe(true);
    }
  });

  it('gera milhares de CNPJs alfanuméricos válidos (com pelo menos uma letra)', () => {
    for (let i = 0; i < SAMPLES; i++) {
      const cnpj = createAlphanumericCnpj();
      expect(cnpj).toMatch(/^[0-9A-Z]{12}\d{2}$/);
      expect(/[A-Z]/.test(cnpj)).toBe(true);
      expect(isValidCnpj(cnpj)).toBe(true);
    }
  });

  it('valida CNPJs conhecidos (numérico e o exemplo alfanumérico da Receita)', () => {
    expect(isValidCnpj('11.222.333/0001-81')).toBe(true);
    expect(isValidCnpj('11.222.333/0001-80')).toBe(false);
    expect(isValidCnpj('12.ABC.345/01DE-35')).toBe(true);
    expect(isValidCnpj('00000000000000')).toBe(false);
  });

  it('formata com máscara', () => {
    expect(formatCnpj('11222333000181')).toBe('11.222.333/0001-81');
    expect(formatCnpj('12ABC34501DE35')).toBe('12.ABC.345/01DE-35');
  });
});

describe('RG, Pix e demais formatos', () => {
  it('RG (padrão SP) com dígito mod 11', () => {
    for (let i = 0; i < 1000; i++) expect(isValidRg(createRg())).toBe(true);
    expect(isValidRg('24.678.131-9')).toBe(true);
    expect(isValidRg('24.678.131-4')).toBe(false);
  });

  it('chave Pix aleatória no formato UUID v4', () => {
    for (let i = 0; i < 200; i++) {
      expect(createPixRandomKey()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  it('cada variável tem o formato esperado', () => {
    const formats: Record<string, RegExp> = {
      'cpf': /^\d{11}$/,
      'cpf.formatado': /^\d{3}\.\d{3}\.\d{3}-\d{2}$/,
      'cnpj': /^\d{14}$/,
      'cnpj.formatado': /^\d{2}\.\d{3}\.\d{3}\/0001-\d{2}$/,
      'cnpj.alfanumerico': /^[0-9A-Z]{12}\d{2}$/,
      'cnpj.alfanumerico.formatado': /^[0-9A-Z]{2}\.[0-9A-Z]{3}\.[0-9A-Z]{3}\/0001-\d{2}$/,
      'rg': /^\d{8}[\dX]$/,
      'rg.formatado': /^\d{2}\.\d{3}\.\d{3}-[\dX]$/,
      'nome': /^\S+$/,
      'nome.completo': /^\S+ \S+ \S+$/,
      'sobrenome': /^\S+$/,
      'email': /^[a-z]+\.[a-z]+\d+@[a-z.]+$/,
      'telefone': /^\d{2}[2-5]\d{7}$/,
      'telefone.formatado': /^\(\d{2}\) [2-5]\d{3}-\d{4}$/,
      'celular': /^\d{2}9[6-9]\d{7}$/,
      'celular.formatado': /^\(\d{2}\) 9[6-9]\d{3}-\d{4}$/,
      'cep': /^\d{8}$/,
      'cep.formatado': /^\d{5}-\d{3}$/,
      'endereco': /^.+, \d+ - .+, .+ - [A-Z]{2}, \d{5}-\d{3}$/,
      'logradouro': /^.+, \d+$/,
      'bairro': /^.+$/,
      'cidade': /^.+$/,
      'uf': /^[A-Z]{2}$/,
      'pix': /^[0-9a-f-]{36}$/,
      'pix.email': /@/,
      'pix.cpf': /^\d{11}$/,
      'pix.cnpj': /^\d{14}$/,
      'pix.telefone': /^\+55\d{2}9\d{8}$/,
      'data': /^\d{4}-\d{2}-\d{2}$/,
      'data.br': /^\d{2}\/\d{2}\/\d{4}$/,
      'dataNascimento': /^\d{4}-\d{2}-\d{2}$/,
      'dataNascimento.br': /^\d{2}\/\d{2}\/\d{4}$/,
    };
    expect(Object.keys(formats).sort()).toEqual([...BRAZILIAN_VARIABLE_NAMES].sort());
    for (const name of BRAZILIAN_VARIABLE_NAMES) {
      for (let i = 0; i < 50; i++) expect(resolveBrazilianVariable(name), name).toMatch(formats[name]);
    }
  });

  it('telefone e celular usam DDD real; CEP cai na faixa da cidade', () => {
    for (let i = 0; i < 500; i++) {
      expect(BRAZILIAN_AREA_CODES).toContain(Number(resolveBrazilianVariable('celular')!.slice(0, 2)));
      expect(BRAZILIAN_AREA_CODES).toContain(Number(resolveBrazilianVariable('telefone')!.slice(0, 2)));
    }
    const named = new Map();
    for (let i = 0; i < 200; i++) {
      named.clear();
      const city = BRAZILIAN_CITIES.find((c) => c.name === resolveBrazilianVariable('cidade#x', named))!;
      const prefix = Number(resolveBrazilianVariable('cep#x', named)!.slice(0, 5));
      expect(resolveBrazilianVariable('uf#x', named)).toBe(city.uf);
      expect(prefix).toBeGreaterThanOrEqual(city.cepRange[0]);
      expect(prefix).toBeLessThanOrEqual(city.cepRange[1]);
    }
  });

  it('data de nascimento entre 18 e 80 anos atrás', () => {
    const now = Date.now();
    for (let i = 0; i < 500; i++) {
      const years = (now - Date.parse(resolveBrazilianVariable('dataNascimento')!)) / (365.25 * 86_400_000);
      expect(years).toBeGreaterThanOrEqual(18);
      expect(years).toBeLessThanOrEqual(80.1);
    }
  });

  it('com o mesmo sorteio (semente), o mesmo valor', () => {
    expect(resolveBrazilianVariable('cpf', undefined, createSeededRandom(7))).toBe(resolveBrazilianVariable('cpf', undefined, createSeededRandom(7)));
  });

  it('nome desconhecido não é dado brasileiro', () => {
    expect(resolveBrazilianVariable('cpfx')).toBeUndefined();
    expect(resolveBrazilianVariable('vars.cpf')).toBeUndefined();
  });
});

describe('variáveis no template', () => {
  it('troca {{cpf}} etc.; valor novo a cada variável sem rótulo', () => {
    const text = renderTemplate('{"a":"{{cpf}}","b":"{{cpf}}","c":"{{cnpj.formatado}}"}', context);
    const json = JSON.parse(text);
    expect(isValidCpf(json.a)).toBe(true);
    expect(isValidCnpj(json.c)).toBe(true);
    // 1 em 10⁹: dois CPFs iguais seria quase certamente um bug de reaproveitamento.
    expect(json.a).not.toBe(json.b);
  });

  it('{{cpf#cliente}} repete o mesmo CPF (com e sem máscara) e a mesma pessoa no nome e no e-mail', () => {
    const json = JSON.parse(renderTemplate(
      '{"a":"{{cpf#cliente}}","b":"{{cpf.formatado # cliente}}","c":"{{cpf#outro}}","n":"{{nome#p}}","e":"{{email#p}}"}', context));
    expect(formatCpf(json.a)).toBe(json.b);
    expect(json.c).not.toBe(json.a);
    expect(json.e.startsWith(json.n.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase())).toBe(true);
  });

  it('o rótulo vale para a resposta inteira (header e body), e muda na resposta seguinte', () => {
    const rule = {
      templatesEnabled: true,
      response: { headers: [{ name: 'X-Cpf', value: '{{cpf#c}}' }], body: { type: 'replace', content: '{{cpf#c}}' } },
    } as unknown as Rule;
    const first = renderRuleTemplates(rule, context);
    const second = renderRuleTemplates(rule, context);
    const firstBody = first.response.body.type === 'replace' ? first.response.body.content : '';
    const secondBody = second.response.body.type === 'replace' ? second.response.body.content : '';
    expect(first.response.headers[0].value).toBe(firstBody);
    expect(firstBody).not.toBe(secondBody);
  });
});

describe('palpite pelo nome do campo', () => {
  it('mapeia nomes comuns em pt e en', () => {
    expect(getBrazilianVariableForFieldName('cpf')).toBe('cpf');
    expect(getBrazilianVariableForFieldName('customerCpf')).toBe('cpf');
    expect(getBrazilianVariableForFieldName('cnpj_empresa')).toBe('cnpj');
    expect(getBrazilianVariableForFieldName('cep')).toBe('cep.formatado');
    expect(getBrazilianVariableForFieldName('telefone')).toBe('telefone.formatado');
    expect(getBrazilianVariableForFieldName('celular')).toBe('celular.formatado');
    expect(getBrazilianVariableForFieldName('nome')).toBe('nome.completo');
    expect(getBrazilianVariableForFieldName('chavePix')).toBe('pix');
    expect(getBrazilianVariableForFieldName('dataNascimento')).toBe('dataNascimento');
    expect(getBrazilianVariableForFieldName('uf')).toBe('uf');
    // Nomes genéricos ficam com a regra de cada gerador.
    expect(getBrazilianVariableForFieldName('name')).toBeUndefined();
    expect(getBrazilianVariableForFieldName('title')).toBeUndefined();
    expect(getBrazilianVariableForFieldName('estado')).toBeUndefined();
  });

  it('OpenAPI: campo string sem format vira a variável e liga as variáveis', () => {
    const result = generateExampleFromSchema({
      type: 'object',
      properties: { cpf: { type: 'string' }, cnpj: { type: 'string', format: 'custom' }, cep: { type: 'string' }, telefones: { type: 'array', items: { type: 'string' } } },
    }, {});
    expect(result.value).toEqual({ cpf: '{{cpf}}', cnpj: 'string', cep: '{{cep.formatado}}', telefones: ['{{telefone.formatado}}', '{{telefone.formatado}}'] });
    expect(result.usesTemplates).toBe(true);
  });

  it('mock GraphQL: cpf e cnpj com dígito válido, estáveis para a mesma query', () => {
    const sdl = 'type Query { cliente: Cliente } type Cliente { nome: String cpf: String cnpj: String cep: String celular: String }';
    const payload = { query: '{ cliente { nome cpf cnpj cep celular } }' };
    const first = executeGraphqlMock(getParsedGraphqlSchema(sdl), payload);
    const second = executeGraphqlMock(getParsedGraphqlSchema(sdl), payload);
    expect(first).toEqual(second);
    const cliente = (first as { data: { cliente: Record<string, string> } }).data.cliente;
    expect(isValidCpf(cliente.cpf)).toBe(true);
    expect(isValidCnpj(cliente.cnpj)).toBe(true);
    expect(cliente.cep).toMatch(/^\d{5}-\d{3}$/);
    expect(cliente.celular).toMatch(/^\(\d{2}\) 9\d{4}-\d{4}$/);
    expect(cliente.nome.split(' ').length).toBe(3);
  });
});
