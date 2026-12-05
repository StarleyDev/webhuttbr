import { beforeEach, describe, expect, it } from 'vitest';
import { setCurrentLanguage } from '../src/shared/i18n';
import type { LanguageModelApi } from '../src/shared/ai-mock';
import {
  buildFailureExplanationPrompt, buildSessionSummaryPrompt, explainExchangeFailure, getSessionNetworkForSummary, isExchangeFailureExplainable,
  parseFailureExplanation, parseSessionSummary,
} from '../src/shared/local-ai';
import type { SessionData, SessionNetworkEntry } from '../src/shared/session-recording';
import {
  type RoutineRequest, type RoutineRunnerDeps, RoutineStepError, describeRoutineRequest, isRoutineRequestMatching, runTestRoutine,
} from '../src/shared/test-routine-runner';
import {
  type RoutineStep, type TestRoutine, buildRoutineRunMarkdown, convertImportedDataToTestRoutine, createRoutineStep, createTestRoutine,
  getRoutineStepProblem, remapRoutineImportedIds,
} from '../src/shared/test-routines';
import { NETWORK_FAILURE_ERROR, type CapturedExchange } from '../src/shared/types';

beforeEach(() => setCurrentLanguage('pt-BR'));

function makeRoutine(steps: RoutineStep[]): TestRoutine {
  return { ...createTestRoutine('Checkout'), steps };
}

function step<T extends RoutineStep['type']>(type: T, partial: Partial<Extract<RoutineStep, { type: T }>> = {}): RoutineStep {
  return { ...createRoutineStep(type), ...partial } as RoutineStep;
}

interface FakeDeps extends RoutineRunnerDeps {
  log: string[];
  emitRequest: (request: Partial<RoutineRequest>) => void;
}

/** Dependências falsas: anotam o que foi pedido; requisições "chegam" por emitRequest. */
function createFakeDeps(overrides: Partial<RoutineRunnerDeps> = {}): FakeDeps {
  const log: string[] = [];
  let listener: ((request: RoutineRequest) => void) | undefined;
  let clock = 1000;
  const deps: FakeDeps = {
    log,
    emitRequest: (request) => listener?.({ id: crypto.randomUUID(), tabId: 7, method: 'GET', url: 'https://app.test/api/x', status: 200, ...request }),
    now: () => (clock += 10),
    sleep: async (ms, signal) => {
      log.push(`sleep:${ms}`);
      if (signal.aborted) throw new DOMException('cancelled', 'AbortError');
    },
    setGroupEnabled: async (group, enabled) => {
      if (group.name === 'inexistente') throw new RoutineStepError('Grupo "inexistente" não encontrado.');
      log.push(`group:${group.name}:${enabled}`);
      return group.name ?? '?';
    },
    setActiveEnvironment: async (environment) => {
      log.push(`env:${environment?.name ?? 'none'}`);
      return environment?.name;
    },
    setTimeTravel: async (tabId, preset) => {
      log.push(`time:${tabId}:${preset?.name ?? 'off'}`);
      return preset?.name;
    },
    applyPersona: async (tabId, persona) => {
      log.push(`persona:${tabId}:${persona.name}`);
      return persona.name ?? '?';
    },
    openUrlInTab: async (url, tabId) => {
      log.push(`open:${url}:${tabId ?? 'new'}`);
      return 7;
    },
    reloadTab: async (tabId) => {
      log.push(`reload:${tabId}`);
    },
    watchRequests: (callback) => {
      listener = callback;
      log.push('watch');
      return () => {
        listener = undefined;
        log.push('unwatch');
      };
    },
    evaluateAssertions: async (ids, requests) => {
      log.push(`assertions:${ids.length}:${requests.length}`);
      return { assertionCount: 1, matchedRequestCount: requests.length, failures: [] };
    },
    askManualStep: async (instruction) => {
      log.push(`manual:${instruction}`);
      return true;
    },
    restoreState: async () => {
      log.push('restore');
      return true;
    },
    ...overrides,
  };
  return deps;
}

describe('execução do roteiro', () => {
  it('roda os passos na ordem, passa e restaura o estado no fim', async () => {
    const deps = createFakeDeps();
    const routine = makeRoutine([
      step('setGroup', { groupId: 'g1', groupName: 'Cenário erro 500', enabled: true }),
      step('setEnvironment', { environmentId: 'e1', environmentName: 'HML' }),
      step('openUrl', { url: 'https://app.test/pedidos' }),
      step('timeTravel', { presetId: 'p1', presetName: 'Black Friday' }),
      step('wait', { ms: 50 }),
      step('manual', { instruction: 'O banner aparece?' }),
    ]);
    const progress: string[] = [];
    const run = await runTestRoutine(routine, deps, { onProgress: (event) => progress.push(`${event.type}:${event.index}`) });
    expect(run.status).toBe('passed');
    expect(run.isStateRestored).toBe(true);
    expect(run.steps.map((result) => result.status)).toEqual(['passed', 'passed', 'passed', 'passed', 'passed', 'passed']);
    expect(deps.log).toEqual([
      'watch', 'group:Cenário erro 500:true', 'env:HML', 'open:https://app.test/pedidos:new', 'time:7:Black Friday', 'sleep:50',
      'manual:O banner aparece?', 'unwatch', 'restore',
    ]);
    expect(progress.slice(0, 2)).toEqual(['stepStarted:0', 'stepFinished:0']);
    expect(run.steps[0].label).toBe('Ligar o grupo "Cenário erro 500"');
    expect(run.durationMs).toBeGreaterThan(0);
  });

  it('falha num passo de ação para o roteiro (os seguintes são pulados) e mesmo assim restaura', async () => {
    const deps = createFakeDeps();
    const routine = makeRoutine([
      step('setGroup', { groupName: 'inexistente' }),
      step('openUrl', { url: 'https://app.test/' }),
    ]);
    const run = await runTestRoutine(routine, deps);
    expect(run.status).toBe('failed');
    expect(run.steps.map((result) => result.status)).toEqual(['failed', 'skipped']);
    expect(run.steps[0].detail).toContain('inexistente');
    expect(deps.log).toContain('restore');
    expect(deps.log.some((entry) => entry.startsWith('open:'))).toBe(false);
  });

  it('conferência que falha não para: o relatório mostra todas as falhas', async () => {
    const deps = createFakeDeps({ askManualStep: async () => false });
    const routine = makeRoutine([
      step('openUrl', { url: 'https://app.test/' }),
      step('expectRequest', { match: { url: '/api/pedidos', matchType: 'contains', method: '' }, shouldHappen: true }),
      step('manual', { instruction: 'Confere o layout' }),
      step('reloadTab'),
    ]);
    const run = await runTestRoutine(routine, deps);
    expect(run.status).toBe('failed');
    expect(run.steps.map((result) => result.status)).toEqual(['passed', 'failed', 'failed', 'passed']);
    expect(run.steps[1].detail).toBe('* /api/pedidos não aconteceu');
  });

  it('passo que precisa da aba falha com orientação quando nenhuma URL foi aberta', async () => {
    const run = await runTestRoutine(makeRoutine([step('reloadTab')]), createFakeDeps());
    expect(run.steps[0].status).toBe('failed');
    expect(run.steps[0].detail).toContain('Abrir URL');
  });

  it('passo incompleto falha com o motivo (sem chamar a dependência)', async () => {
    const deps = createFakeDeps();
    const run = await runTestRoutine(makeRoutine([step('openUrl', { url: 'chrome://settings' })]), deps);
    expect(run.steps[0].status).toBe('failed');
    expect(run.steps[0].detail).toContain('http');
    expect(deps.log.some((entry) => entry.startsWith('open:'))).toBe(false);
  });

  it('"esperar requisição" espera a que chega depois e só conta a aba do roteiro', async () => {
    const deps = createFakeDeps({
      openUrlInTab: async () => {
        // Requisição de outra aba e uma da aba do roteiro que não casa.
        setTimeout(() => deps.emitRequest({ tabId: 99, url: 'https://app.test/api/pedidos' }), 5);
        setTimeout(() => deps.emitRequest({ url: 'https://app.test/api/outra' }), 10);
        setTimeout(() => deps.emitRequest({ method: 'POST', url: 'https://app.test/api/pedidos', status: 201, durationMs: 42 }), 30);
        return 7;
      },
    });
    const routine = makeRoutine([
      step('openUrl', { url: 'https://app.test/' }),
      step('waitForRequest', { match: { url: '/api/pedidos', matchType: 'contains', method: 'POST' }, timeoutMs: 2000 }),
      step('expectRequest', { match: { url: '/api/outra', matchType: 'contains', method: '' }, shouldHappen: false }),
    ]);
    const run = await runTestRoutine(routine, deps);
    expect(run.steps[1]).toMatchObject({ status: 'passed', detail: 'POST https://app.test/api/pedidos → 201 (42 ms)' });
    expect(run.steps[2].status).toBe('failed');
    expect(run.steps[2].detail).toContain('1 vez');
  });

  it('"esperar requisição" falha no tempo limite', async () => {
    const run = await runTestRoutine(makeRoutine([
      step('openUrl', { url: 'https://app.test/' }),
      step('waitForRequest', { match: { url: '/nunca', matchType: 'contains', method: '' }, timeoutMs: 20 }),
    ]), createFakeDeps());
    expect(run.steps[1].status).toBe('failed');
    expect(run.steps[1].detail).toContain('tempo limite');
  });

  it('recarregar zera a janela das requisições (a de antes não conta)', async () => {
    const deps = createFakeDeps({
      openUrlInTab: async () => {
        deps.emitRequest({ url: 'https://app.test/api/antes' });
        return 7;
      },
    });
    const run = await runTestRoutine(makeRoutine([
      step('openUrl', { url: 'https://app.test/' }),
      step('expectRequest', { match: { url: '/api/antes', matchType: 'contains', method: '' }, shouldHappen: true }),
      step('reloadTab'),
      step('expectRequest', { match: { url: '/api/antes', matchType: 'contains', method: '' }, shouldHappen: false }),
      step('checkAssertions'),
    ]), deps);
    expect(run.steps.map((result) => result.status)).toEqual(['passed', 'passed', 'passed', 'passed', 'passed']);
    // Asserções olham a execução inteira (desde o início), não só depois da recarga.
    expect(deps.log).toContain('assertions:0:1');
  });

  it('asserções: sem requisição que case ou com check falhando = falhou, com o motivo', async () => {
    const noMatch = await runTestRoutine(makeRoutine([step('openUrl', { url: 'https://app.test/' }), step('checkAssertions')]),
      createFakeDeps({ evaluateAssertions: async () => ({ assertionCount: 2, matchedRequestCount: 0, failures: [] }) }));
    expect(noMatch.steps[1].detail).toContain('Nenhuma requisição');
    const failing = await runTestRoutine(makeRoutine([step('openUrl', { url: 'https://app.test/' }), step('checkAssertions')]),
      createFakeDeps({ evaluateAssertions: async () => ({ assertionCount: 1, matchedRequestCount: 1, failures: ['Pedidos: veio 500'] }) }));
    expect(failing.steps[1]).toMatchObject({ status: 'failed', detail: 'Pedidos: veio 500' });
  });

  it('cancelar no passo manual: cancelado, os seguintes também, e restaura', async () => {
    const controller = new AbortController();
    const deps = createFakeDeps({
      askManualStep: (_instruction, _tabId, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')));
        setTimeout(() => controller.abort(), 5);
      }),
    });
    const run = await runTestRoutine(makeRoutine([step('manual', { instruction: 'Olhe' }), step('wait', { ms: 10 })]), deps, { signal: controller.signal });
    expect(run.status).toBe('cancelled');
    expect(run.steps.map((result) => result.status)).toEqual(['cancelled', 'cancelled']);
    expect(deps.log).toContain('restore');
  });

  it('restauração que falha não derruba a execução', async () => {
    const run = await runTestRoutine(makeRoutine([step('wait', { ms: 1 })]), createFakeDeps({ restoreState: async () => { throw new Error('x'); } }));
    expect(run.status).toBe('passed');
    expect(run.isStateRestored).toBe(false);
  });

  it('casamento de requisição: método opcional e tipos de URL das regras', () => {
    const request: RoutineRequest = { id: '1', tabId: 1, method: 'get', url: 'https://app.test/api/pedidos?page=2' };
    expect(isRoutineRequestMatching(request, { url: '/api/pedidos', matchType: 'contains', method: '' })).toBe(true);
    expect(isRoutineRequestMatching(request, { url: '/api/pedidos', matchType: 'contains', method: 'GET' })).toBe(true);
    expect(isRoutineRequestMatching(request, { url: '/api/pedidos', matchType: 'contains', method: 'POST' })).toBe(false);
    expect(isRoutineRequestMatching(request, { url: '*/api/*', matchType: 'wildcard', method: '' })).toBe(true);
  });

  it('o detalhe da requisição (histórico e Markdown) sai com a URL mascarada', () => {
    expect(describeRoutineRequest({ id: '1', tabId: 1, method: 'GET', url: 'https://a.test/x?token=abc123', status: 200 })).toBe('GET https://a.test/x?token=•••••• → 200');
  });
});

describe('roteiros: validação, importação e Markdown', () => {
  it('aponta o que falta em cada passo', () => {
    expect(getRoutineStepProblem(step('setGroup'))).toBe('routines.problemGroup');
    expect(getRoutineStepProblem(step('openUrl', { url: 'https://ok.test' }))).toBeUndefined();
    expect(getRoutineStepProblem(step('openUrl', { url: 'javascript:alert(1)' }))).toBe('routines.problemUrl');
    expect(getRoutineStepProblem(step('manual', { instruction: '  ' }))).toBe('routines.problemInstruction');
    expect(getRoutineStepProblem(step('reloadTab'))).toBeUndefined();
  });

  it('importa campo a campo: ids novos, tipos desconhecidos fora, números limitados', () => {
    const imported = convertImportedDataToTestRoutine({
      id: 'velho', name: '  Smoke  ',
      steps: [
        { id: 'a', type: 'wait', ms: 99_999_999 },
        { type: 'hackear', payload: 1 },
        { type: 'waitForRequest', match: { url: '/api', matchType: 'nada', method: 'get' }, timeoutMs: 'x' },
        { type: 'checkAssertions', assertionIds: ['as1', 5] },
        { type: 'setGroup', groupId: 'g-velho', groupName: 'Erro 500', enabled: false },
        'lixo',
      ],
    });
    expect(imported?.name).toBe('Smoke');
    expect(imported?.id).not.toBe('velho');
    expect(imported?.steps.map((item) => item.type)).toEqual(['wait', 'waitForRequest', 'checkAssertions', 'setGroup']);
    expect(imported?.steps[0]).toMatchObject({ ms: 300_000 });
    expect(imported?.steps[1]).toMatchObject({ match: { url: '/api', matchType: 'contains', method: 'GET' }, timeoutMs: 10_000 });
    expect(convertImportedDataToTestRoutine({ name: '' })).toBeUndefined();
    const remapped = remapRoutineImportedIds(imported!, { groupIds: new Map([['g-velho', 'g-novo']]), assertionIds: new Map([['as1', 'as-novo']]) });
    expect(remapped.steps[2]).toMatchObject({ assertionIds: ['as-novo'] });
    expect(remapped.steps[3]).toMatchObject({ groupId: 'g-novo', groupName: 'Erro 500', enabled: false });
  });

  it('Markdown pronto para Jira/Azure DevOps: título, resumo e tabela (| escapado)', () => {
    const markdown = buildRoutineRunMarkdown({
      id: 'r', routineId: 'x', routineName: 'Checkout', startedAt: Date.UTC(2026, 11, 5, 12), durationMs: 2500, status: 'failed', isStateRestored: true,
      steps: [
        { stepId: '1', type: 'openUrl', label: 'Abrir https://a.test', status: 'passed', detail: 'Carregou na aba #3', durationMs: 900 },
        { stepId: '2', type: 'manual', label: 'Manual: A | B?', status: 'failed', detail: 'Marcado como falhou', durationMs: 1500 },
      ],
    }, 'pt-BR');
    expect(markdown).toContain('## Roteiro de teste: Checkout — ❌ Falhou');
    expect(markdown).toContain('1 passaram, 1 falharam, 2 no total');
    expect(markdown).toContain('| 2 | Manual: A \\| B? | ❌ Falhou | Marcado como falhou (1.5 s) |');
    expect(markdown).toContain('2.5 s');
  });
});

// ───────────────────────────── IA local ─────────────────────────────

function makeExchange(partial: Partial<CapturedExchange> = {}): CapturedExchange {
  return {
    id: 'x1', tabId: 1, source: 'page', resourceType: 'fetch', startedAt: 0, durationMs: 120,
    request: {
      url: 'https://api.test/clientes/123.456.789-09?token=abc123&page=1', method: 'POST', hasBody: true,
      headers: [{ name: 'Authorization', value: 'Bearer eyJhbGciOi.eyJzdWIi.sig' }, { name: 'Content-Type', value: 'application/json' }, { name: 'X-Trace', value: 'ruido' }],
    },
    response: {
      status: 500, statusText: 'Internal Server Error', mimeType: 'application/json', hasBody: true, isBinary: false, bodyTruncated: false,
      headers: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Set-Cookie', value: 'sid=segredo' }, { name: 'X-Request-Id', value: 'req-9' }],
    },
    ...partial,
  };
}

describe('IA local: explicar falha', () => {
  it('só oferece para 4xx/5xx e erro de rede', () => {
    expect(isExchangeFailureExplainable(makeExchange())).toBe(true);
    expect(isExchangeFailureExplainable(makeExchange({ response: { ...makeExchange().response!, status: 204 } }))).toBe(false);
    expect(isExchangeFailureExplainable(makeExchange({ response: undefined, error: NETWORK_FAILURE_ERROR }))).toBe(true);
  });

  it('prompt em inglês com a resposta pedida no idioma da extensão e tudo mascarado', () => {
    const prompt = buildFailureExplanationPrompt(makeExchange(), {
      id: 'x1', requestBody: '{"cpf":"12345678909","password":"hunter2"}', responseBody: '{"error":"NullPointerException em ClienteService"}',
    }, 'pt-BR');
    expect(prompt).toContain('Answer in Brazilian Portuguese.');
    expect(prompt).toContain('Status: 500 Internal Server Error');
    expect(prompt).toContain('POST https://api.test/clientes/123.***.***-09?token=••••••&page=1');
    expect(prompt).toContain('Authorization: ••••••');
    expect(prompt).toContain('X-Request-Id: req-9');
    expect(prompt).not.toContain('X-Trace');
    expect(prompt).not.toMatch(/eyJ|abc123|hunter2|segredo|12345678909/);
    expect(prompt).toContain('NullPointerException');
    expect(buildFailureExplanationPrompt(makeExchange(), undefined, 'en')).toContain('Answer in English.');
  });

  it('erro de rede vira uma frase que o modelo entende; body longo é cortado', () => {
    const prompt = buildFailureExplanationPrompt(makeExchange({ response: undefined, error: NETWORK_FAILURE_ERROR }), {
      id: 'x1', requestBody: 'a'.repeat(5000),
    }, 'en');
    expect(prompt).toContain('Network error: the request failed without a response');
    expect(prompt).toContain('[truncated]');
    expect(prompt.length).toBeLessThan(6100);
  });

  it('separa as seções da resposta (com ou sem Markdown) e aceita resposta fora do formato', () => {
    expect(parseFailureExplanation('EXPLANATION: O servidor quebrou.\nSUGGESTION: Veja o log com o X-Request-Id.\nREPRODUCE: yes'))
      .toEqual({ explanation: 'O servidor quebrou.', suggestion: 'Veja o log com o X-Request-Id.', isMockSuggested: true });
    expect(parseFailureExplanation('**EXPLANATION:** Falta token.\n\n**SUGGESTION:** Faça login.\n**REPRODUCE:** no'))
      .toEqual({ explanation: 'Falta token.', suggestion: 'Faça login.', isMockSuggested: false });
    expect(parseFailureExplanation('Só um texto solto')).toEqual({ explanation: 'Só um texto solto', suggestion: '', isMockSuggested: false });
  });

  it('chama o modelo com o prompt de sistema e destrói a sessão', async () => {
    const log: unknown[] = [];
    const api: LanguageModelApi = {
      availability: async () => 'available',
      create: async (options) => {
        log.push(options?.initialPrompts?.[0]?.role, options?.expectedOutputs);
        return {
          prompt: async (input) => {
            log.push(input.slice(0, 30));
            return 'EXPLANATION: x\nSUGGESTION: y\nREPRODUCE: sim';
          },
          destroy: () => log.push('destroy'),
        };
      },
    };
    const result = await explainExchangeFailure(api, makeExchange(), undefined, 'pt-BR');
    expect(result).toEqual({ explanation: 'x', suggestion: 'y', isMockSuggested: true });
    expect(log[0]).toBe('system');
    expect(log.at(-1)).toBe('destroy');
  });
});

describe('IA local: resumir sessão', () => {
  const network = (partial: Partial<SessionNetworkEntry>): SessionNetworkEntry => ({
    id: crypto.randomUUID(), source: 'page', resourceType: 'fetch', startedAt: 2000, method: 'GET', url: 'https://app.test/api/ok', requestHeaders: [], status: 200,
    ...partial,
  });

  it('prioriza as requisições que falharam e ignora imagens/estilos', () => {
    const entries = [
      network({ resourceType: 'image', url: 'https://app.test/logo.png' }),
      network({ startedAt: 3000, status: 500, url: 'https://app.test/api/pagar' }),
      network({ startedAt: 1000 }),
    ];
    const picked = getSessionNetworkForSummary(entries);
    expect(picked.map((entry) => entry.url)).toEqual(['https://app.test/api/ok', 'https://app.test/api/pagar']);
  });

  it('monta o prompt com ações, rede e console mascarados', () => {
    const data: SessionData = {
      meta: {
        id: 's1', tabId: 3, title: 'Loja', url: 'https://app.test/checkout?token=zzz', startedAt: 1000, durationMs: 9000, sizeBytes: 1,
        domEventCount: 0, networkCount: 2, consoleCount: 2, isMasked: true,
      },
      dom: [],
      network: [network({ startedAt: 4000, status: 422, method: 'POST', url: 'https://app.test/api/clientes/123.456.789-09' })],
      console: [
        { at: 4100, level: 'error', source: 'console', text: 'Falha Bearer abc.def.ghi' },
        { at: 4200, level: 'log', source: 'console', text: 'debug irrelevante' },
      ],
    };
    const prompt = buildSessionSummaryPrompt(data, 'en');
    expect(prompt).toContain('Answer in English.');
    expect(prompt).toContain('+3s POST https://app.test/api/clientes/123.***.***-09 → 422');
    expect(prompt).toContain('[error] Falha Bearer ••••••');
    expect(prompt).not.toContain('debug irrelevante');
    expect(prompt).not.toContain('zzz');
    expect(prompt).toContain('(none recorded)');
  });

  it('separa resumo e passos (numeração tirada)', () => {
    expect(parseSessionSummary('SUMMARY: O pagamento falhou.\nSTEPS:\n1. Abrir o checkout\n2) Clicar em "Pagar"\n- Ver o erro')).toEqual({
      summary: 'O pagamento falhou.', steps: ['Abrir o checkout', 'Clicar em "Pagar"', 'Ver o erro'],
    });
    expect(parseSessionSummary('1. Abrir\n2. Fechar')).toEqual({ summary: '', steps: ['Abrir', 'Fechar'] });
  });
});
