/**
 * Ambientes (Dev, Homologação, Local…): regras puras de validação, cor e importação.
 * O storage fica em storage.ts; a interface, em panel/environment-selector.ts e panel/environments-settings.ts.
 */
import { createEnvironment } from './storage';
import type { Environment, HeaderEntry } from './types';

/** Nome aceito em `{{env.nome}}` (mesma regra das variáveis de grupo). */
export const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[A-Za-z_][\w-]*$/;

export function isEnvironmentVariableNameValid(name: string): boolean {
  return ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name);
}

/** Tom do ponto colorido do ambiente, pelo nome: produção em vermelho, homologação em amarelo, local/dev em verde. */
export type EnvironmentTone = 'danger' | 'warn' | 'ok' | 'accent';

export function getEnvironmentTone(name: string): EnvironmentTone {
  const normalized = name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  if (/\bprod/.test(normalized)) return 'danger';
  if (/homolog|\bhml\b|\bqa\b|stag|\bstg\b|\buat\b/.test(normalized)) return 'warn';
  if (/local|\bdev/.test(normalized)) return 'ok';
  return 'accent';
}

/** Variáveis limpas: sem linhas em branco e com o nome sem espaços nas pontas. */
export function getCleanEnvironmentVariables(variables: HeaderEntry[]): HeaderEntry[] {
  return variables.map((v) => ({ name: v.name.trim(), value: v.value })).filter((v) => v.name);
}

/**
 * Ambientes de um arquivo exportado, conferidos campo a campo e com ids novos (são ADICIONADOS
 * à lista). Ambiente sem nome é ignorado; variável com nome inválido ou valor que não é texto, também.
 */
export function convertImportedDataToEnvironments(data: unknown): Environment[] {
  if (!Array.isArray(data)) return [];
  const environments: Environment[] = [];
  for (const item of data as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const { name, variables } = item as { name?: unknown; variables?: unknown };
    if (typeof name !== 'string' || !name.trim()) continue;
    const validVariables = (Array.isArray(variables) ? variables as unknown[] : [])
      .filter((v): v is HeaderEntry => typeof v === 'object' && v !== null
        && typeof (v as HeaderEntry).name === 'string' && typeof (v as HeaderEntry).value === 'string')
      .map((v) => ({ name: v.name.trim(), value: v.value }))
      .filter((v) => isEnvironmentVariableNameValid(v.name));
    environments.push({ ...createEnvironment(name.trim()), variables: validVariables });
  }
  return environments;
}
