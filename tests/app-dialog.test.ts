import { describe, expect, it } from 'vitest';
import { createDialogQueue, getPromptValueError } from '../src/shared/app-dialog';
import { setCurrentLanguage } from '../src/shared/i18n';

/** Promessa que a gente resolve quando quiser (simula a janela esperando o usuário). */
function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('fila das janelas', () => {
  it('abre uma por vez, na ordem de chegada', async () => {
    const enqueue = createDialogQueue();
    const events: string[] = [];
    const first = createDeferred<boolean>();
    const second = createDeferred<boolean>();
    const firstResult = enqueue(() => {
      events.push('abre 1');
      return first.promise;
    });
    const secondResult = enqueue(() => {
      events.push('abre 2');
      return second.promise;
    });
    await flushMicrotasks();
    expect(events).toEqual(['abre 1']);
    first.resolve(true);
    expect(await firstResult).toBe(true);
    await flushMicrotasks();
    expect(events).toEqual(['abre 1', 'abre 2']);
    second.resolve(false);
    expect(await secondResult).toBe(false);
  });

  it('erro numa janela não trava as seguintes', async () => {
    const enqueue = createDialogQueue();
    const failing = enqueue(() => Promise.reject(new Error('quebrou')));
    const next = enqueue(async () => 'seguiu');
    await expect(failing).rejects.toThrow('quebrou');
    expect(await next).toBe('seguiu');
  });
});

describe('validação do prompt', () => {
  it('vazio ou só espaços é erro', () => {
    setCurrentLanguage('pt-BR');
    expect(getPromptValueError('')).toBe('Preencha este campo.');
    expect(getPromptValueError('   ')).toBe('Preencha este campo.');
    setCurrentLanguage('en');
    expect(getPromptValueError('')).toBe('This field is required.');
    setCurrentLanguage('pt-BR');
  });

  it('com texto, vale o validate de quem chamou (já sem espaços nas pontas)', () => {
    const received: string[] = [];
    const validate = (value: string) => {
      received.push(value);
      return value === 'dup' ? 'Já existe' : undefined;
    };
    expect(getPromptValueError('  Checkout  ', validate)).toBeUndefined();
    expect(getPromptValueError(' dup ', validate)).toBe('Já existe');
    expect(received).toEqual(['Checkout', 'dup']);
    expect(getPromptValueError('ok')).toBeUndefined();
  });
});
