/**
 * Limite de banda (conexão lenta): quanto o body leva para chegar e em que ritmo sai cada pedaço.
 * kbps = kilobits por segundo (1 kbps = 1000 bits/s = 125 bytes/s), como nos perfis do DevTools.
 */

/** Presets do editor (mesmos números dos perfis de rede comuns). */
export const THROTTLE_PRESETS = [
  { id: 'slow3g', kbps: 50 },
  { id: '3g', kbps: 200 },
  { id: '4g', kbps: 1500 },
] as const;

export const THROTTLE_KBPS_MIN = 1;
export const THROTTLE_KBPS_MAX = 1_000_000;

/** Abaixo disso a regra entra no aviso de regras arriscadas (pega os dois presets de 3G). */
export const LOW_BANDWIDTH_KBPS = 1000;

/** De quanto em quanto tempo sai um pedaço do body. */
export const THROTTLE_INTERVAL_MS = 100;

export function isThrottleActive(kbps: number | undefined): kbps is number {
  return typeof kbps === 'number' && Number.isFinite(kbps) && kbps > 0;
}

export function getThrottleBytesPerSecond(kbps: number): number {
  return (kbps * 1000) / 8;
}

/** Tamanho de cada pedaço (no mínimo 1 byte, para sempre andar). */
export function getThrottleChunkBytes(kbps: number, intervalMs = THROTTLE_INTERVAL_MS): number {
  return Math.max(1, Math.floor((getThrottleBytesPerSecond(kbps) * intervalMs) / 1000));
}

/** Quanto tempo o body inteiro leva nesse limite. */
export function getThrottleDurationMs(totalBytes: number, kbps: number): number {
  if (!isThrottleActive(kbps) || totalBytes <= 0) return 0;
  return Math.round((totalBytes / getThrottleBytesPerSecond(kbps)) * 1000);
}

export interface ThrottleChunk {
  offset: number;
  length: number;
  /** Quando o pedaço sai, contado do início da entrega. */
  atMs: number;
}

/**
 * Plano da entrega: um pedaço a cada intervalo, o último menor. O último sai no tempo que o
 * body inteiro levaria (getThrottleDurationMs), não arredondado para o intervalo seguinte.
 */
export function buildThrottleChunkPlan(totalBytes: number, kbps: number, intervalMs = THROTTLE_INTERVAL_MS): ThrottleChunk[] {
  if (totalBytes <= 0) return [];
  const chunkBytes = getThrottleChunkBytes(kbps, intervalMs);
  const bytesPerMs = getThrottleBytesPerSecond(kbps) / 1000;
  const plan: ThrottleChunk[] = [];
  for (let offset = 0; offset < totalBytes; offset += chunkBytes) {
    const length = Math.min(chunkBytes, totalBytes - offset);
    plan.push({ offset, length, atMs: Math.round((offset + length) / bytesPerMs) });
  }
  return plan;
}

function waitMs(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/**
 * Stream que repassa os bytes de `source` no ritmo do limite: lê do original o que precisar e
 * solta um pedaço por intervalo. O relógio começa na primeira leitura (quando a página pede o body).
 */
export function createThrottledStream(
  source: ReadableStream<Uint8Array>,
  kbps: number,
  intervalMs = THROTTLE_INTERVAL_MS,
): ReadableStream<Uint8Array> {
  const chunkBytes = getThrottleChunkBytes(kbps, intervalMs);
  const bytesPerMs = getThrottleBytesPerSecond(kbps) / 1000;
  const reader = source.getReader();
  let pending = new Uint8Array(0);
  let isSourceDone = false;
  let startedAt: number | undefined;
  let sentBytes = 0;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (pending.byteLength < chunkBytes && !isSourceDone) {
        const { value, done } = await reader.read();
        if (done) {
          isSourceDone = true;
        } else if (value?.byteLength) {
          const joined = new Uint8Array(pending.byteLength + value.byteLength);
          joined.set(pending);
          joined.set(value, pending.byteLength);
          pending = joined;
        }
      }
      if (pending.byteLength === 0) {
        controller.close();
        return;
      }
      startedAt ??= Date.now();
      const piece = pending.slice(0, chunkBytes);
      pending = pending.slice(chunkBytes);
      sentBytes += piece.byteLength;
      // Cada pedaço sai quando o total enviado até ele "caberia" no limite.
      await waitMs(startedAt + sentBytes / bytesPerMs - Date.now());
      controller.enqueue(piece);
      if (pending.byteLength === 0 && isSourceDone) controller.close();
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
}

/** Stream de bytes prontos (body montado pela regra) no ritmo do limite. */
export function createThrottledStreamFromBytes(bytes: ArrayBuffer, kbps: number, intervalMs = THROTTLE_INTERVAL_MS): ReadableStream<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength) controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
  return createThrottledStream(source, kbps, intervalMs);
}
