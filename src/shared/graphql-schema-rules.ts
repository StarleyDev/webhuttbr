/**
 * Ligação entre as regras e os schemas do mock de GraphQL: quais schemas cada regra usa e o anexo
 * deles na regra para os motores. Separado do parser para o content script ISOLATED (que roda em
 * toda página) não carregar o mock inteiro.
 */
import type { GraphqlSchema, Rule } from './types';

/** Ids dos schemas que a regra usa (body da resposta e passos da sequência). */
export function getGraphqlSchemaIdsUsedByRule(rule: Pick<Rule, 'response' | 'sequence'>): string[] {
  const bodies = [rule.response.body, ...(rule.sequence?.steps.map((step) => step.body) ?? [])];
  return [...new Set(bodies.flatMap((body) => (body.type === 'graphqlSchema' && body.schemaId ? [body.schemaId] : [])))];
}

/**
 * Anexa a cada regra os schemas que ela usa (`graphqlSchemas`), para os motores responderem sem ler
 * o storage. Regras sem a ação ficam como estão (sem o campo). Não altera as originais.
 */
export function attachGraphqlSchemasToRules<T extends Pick<Rule, 'response' | 'sequence' | 'graphqlSchemas'>>(rules: T[], schemas: GraphqlSchema[]): T[] {
  return rules.map((rule) => {
    const ids = getGraphqlSchemaIdsUsedByRule(rule);
    if (!ids.length) return rule;
    return { ...rule, graphqlSchemas: schemas.filter((schema) => ids.includes(schema.id)) };
  });
}
