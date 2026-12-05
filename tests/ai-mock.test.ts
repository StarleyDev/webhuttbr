import { describe, expect, it } from 'vitest';
import {
  AI_MOCK_RESPONSE_SCHEMA, type LanguageModelApi, generateAiMockText, getAiMockAvailability, getLanguageModelApi, parseAiMockResponse,
  replaceBrazilianFieldsWithVariables,
} from '../src/shared/ai-mock';

function createFakeApi(availability: string, answers: Array<string | Error>, log: unknown[] = []): LanguageModelApi {
  return {
    availability: async () => availability,
    create: async (options) => {
      log.push({ create: options });
      options?.monitor?.({ addEventListener: (_type, listener) => { listener({ loaded: 0.5 }); listener({ loaded: 1 }); } });
      return {
        prompt: async (input, promptOptions) => {
          log.push({ prompt: input, constraint: promptOptions?.responseConstraint });
          const answer = answers.shift();
          if (answer instanceof Error) throw answer;
          return answer ?? '';
        },
        destroy: () => log.push('destroy'),
      };
    },
  };
}

describe('disponibilidade', () => {
  it('sem LanguageModel na página = unsupported', async () => {
    expect(getLanguageModelApi({})).toBeUndefined();
    expect(getLanguageModelApi({ LanguageModel: { availability: 1 } })).toBeUndefined();
    expect(await getAiMockAvailability(undefined)).toBe('unsupported');
  });

  it('mapeia os valores da API (inclusive os antigos) e erro vira unavailable', async () => {
    for (const [raw, expected] of [['available', 'available'], ['downloadable', 'downloadable'], ['downloading', 'downloading'],
      ['unavailable', 'unavailable'], ['readily', 'available'], ['after-download', 'downloadable'], ['no', 'unavailable']]) {
      expect(await getAiMockAvailability(createFakeApi(raw, []))).toBe(expected);
    }
    const failing = { availability: async () => { throw new Error('x'); }, create: async () => { throw new Error('x'); } } as unknown as LanguageModelApi;
    expect(await getAiMockAvailability(failing)).toBe('unavailable');
  });
});

describe('resposta do modelo', () => {
  it('aceita JSON puro, cercado por ```json e com texto em volta', () => {
    expect(parseAiMockResponse('{"a":1}')).toEqual({ ok: true, value: { a: 1 }, text: '{\n  "a": 1\n}' });
    expect(parseAiMockResponse('```json\n[1,2]\n```')).toMatchObject({ ok: true, value: [1, 2] });
    expect(parseAiMockResponse('Aqui está: {"b":true} espero que ajude')).toMatchObject({ ok: true, value: { b: true } });
  });

  it('recusa texto sem JSON, JSON quebrado e valor solto', () => {
    expect(parseAiMockResponse('não sei').ok).toBe(false);
    expect(parseAiMockResponse('{"a":').ok).toBe(false);
    expect(parseAiMockResponse('"texto"').ok).toBe(false);
  });

  it('troca campos brasileiros por variáveis, em qualquer profundidade', () => {
    const result = replaceBrazilianFieldsWithVariables({
      pedidos: [{ id: 1, cliente: { nome: 'Fulano', cpf: '123', telefone: '1199' }, status: 'pago' }],
      cep: '01000-000', total: 10,
    });
    expect(result.value).toEqual({
      pedidos: [{ id: 1, cliente: { nome: '{{nome.completo}}', cpf: '{{cpf}}', telefone: '{{telefone.formatado}}' }, status: 'pago' }],
      cep: '{{cep.formatado}}', total: 10,
    });
    expect(result.count).toBe(4);
  });
});

describe('geração', () => {
  it('cria a sessão com a mensagem de sistema, pede com a restrição de JSON e destrói a sessão', async () => {
    const log: unknown[] = [];
    const progress: number[] = [];
    const text = await generateAiMockText(createFakeApi('available', ['{"ok":true}'], log), '  lista de pedidos ', {
      onDownloadProgress: (loaded) => progress.push(loaded),
    });
    expect(text).toBe('{"ok":true}');
    expect(progress).toEqual([0.5, 1]);
    const create = (log[0] as { create: { initialPrompts: Array<{ role: string }>; expectedOutputs: unknown } }).create;
    expect(create.initialPrompts[0].role).toBe('system');
    expect(create.expectedOutputs).toEqual([{ type: 'text', languages: ['en'] }]);
    expect(log[1]).toEqual({ prompt: 'Generate the JSON body for this API response: lista de pedidos', constraint: AI_MOCK_RESPONSE_SCHEMA });
    expect(log.at(-1)).toBe('destroy');
  });

  it('se a restrição não for aceita, pede de novo sem ela', async () => {
    const log: unknown[] = [];
    const text = await generateAiMockText(createFakeApi('available', [new Error('NotSupportedError'), '[1]'], log), 'x');
    expect(text).toBe('[1]');
    expect((log[2] as { constraint: unknown }).constraint).toBeUndefined();
    expect(log.at(-1)).toBe('destroy');
  });
});
