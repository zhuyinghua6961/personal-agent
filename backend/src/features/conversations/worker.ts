import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../../errors.js';
import { llmError } from '../llm/runtime-client.js';
import type { GenerationError, HistoryMessage, QueuedTurn } from './contracts.js';
import type { ConversationStore } from './store.js';

export type Generate = (
  turn: QueuedTurn, messages: HistoryMessage[], signal: AbortSignal,
) => AsyncIterable<string>;

type WorkerOptions = {
  store: ConversationStore;
  generate: Generate;
  signal: AbortSignal;
  pollMs?: number;
  generationTimeoutMs?: number;
  onError?: (error: unknown) => void;
};

async function generateTurn(
  store: ConversationStore, generate: Generate, turn: QueuedTurn, shutdown: AbortSignal, timeoutMs: number,
) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const cancel = new AbortController();
  const signal = AbortSignal.any([shutdown, timeout, cancel.signal]);
  let pending = '';
  let timer: NodeJS.Timeout | undefined;
  let writing: Promise<void> | undefined;
  let writeFailed = false;
  let writeError: unknown;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!pending || writing || writeFailed) return;
    const text = pending;
    pending = '';
    writing = store.appendDelta(turn, text).then((stillGenerating) => {
      if (!stillGenerating) cancel.abort();
    }).catch((error: unknown) => {
      writeFailed = true;
      writeError = error;
      cancel.abort();
    }).finally(() => {
      writing = undefined;
      if (pending && !signal.aborted) timer ??= setTimeout(flush, 40);
    });
  }

  let failure: GenerationError | undefined;
  try {
    const history = await store.history(turn);
    for await (const text of generate(turn, history, signal)) {
      signal.throwIfAborted();
      const normalized = text.toWellFormed().replaceAll('\0', '\uFFFD');
      if (!normalized) continue;
      pending += normalized;
      if (pending.length >= 2048) {
        await writing;
        signal.throwIfAborted();
        flush();
      } else {
        timer ??= setTimeout(flush, 40);
      }
    }
    signal.throwIfAborted();
  } catch (error) {
    const mapped = timeout.aborted ? llmError('UPSTREAM_TIMEOUT')
      : error instanceof AppError ? error : llmError('UPSTREAM_ERROR');
    failure = shutdown.aborted
      ? { code: 'GENERATION_INTERRUPTED', message: 'Generation was interrupted' }
      : { code: mapped.code, message: mapped.message };
  } finally {
    cancel.abort();
    clearTimeout(timer);
  }

  await writing;
  flush();
  await writing;
  if (writeFailed) throw writeError;
  await store.finish(turn, failure);
}

export async function runConversationWorker({
  store, generate, signal, pollMs = 200, generationTimeoutMs = 130_000, onError = () => {},
}: WorkerOptions) {
  while (!signal.aborted) {
    try {
      const claimed = await store.claim(generationTimeoutMs + 30_000);
      if (claimed) {
        if ('turn' in claimed) await generateTurn(store, generate, claimed.turn, signal, generationTimeoutMs);
        continue;
      }
    } catch (error) {
      onError(error);
    }
    await delay(pollMs, undefined, { signal }).catch(() => {});
  }
}
