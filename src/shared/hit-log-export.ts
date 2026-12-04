/**
 * Arquivo "Exportar log (JSON)" da aba Log. Só a montagem dos dados (pura): quem baixa é o painel.
 * Ponto único para tratar as entradas antes de saírem da extensão (ex.: máscara de dados sensíveis).
 */
import type { HitLogEntry } from './types';

export const HIT_LOG_EXPORT_FORMAT = 'webhuttbr-hit-log';
export const HIT_LOG_EXPORT_VERSION = 1;

export interface HitLogExport {
  format: typeof HIT_LOG_EXPORT_FORMAT;
  version: typeof HIT_LOG_EXPORT_VERSION;
  exportedAt: string;
  entries: HitLogEntry[];
}

/** Monta o arquivo do log com as entradas na ordem em que aconteceram (cópias, não as originais). */
export function buildHitLogExport(entries: HitLogEntry[], exportedAt: Date = new Date()): HitLogExport {
  return {
    format: HIT_LOG_EXPORT_FORMAT,
    version: HIT_LOG_EXPORT_VERSION,
    exportedAt: exportedAt.toISOString(),
    entries: structuredClone(entries),
  };
}
