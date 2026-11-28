import { llmError, type RuntimeClient } from '../llm/runtime-client.js';
import type { Generate } from './worker.js';

type RuntimeFrame = { event: string; data: unknown };

async function* readFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<RuntimeFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  let data: string[] = [];
  let frameSize = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let start = 0;
      for (const ending of buffer.matchAll(/\r\n|\n|\r(?!$)/g)) {
        const line = buffer.slice(start, ending.index);
        start = ending.index + ending[0].length;
        frameSize += line.length + 1;
        if (frameSize > 1024 * 1024) throw llmError('UPSTREAM_ERROR');
        if (!line) {
          if (data.length) yield { event, data: JSON.parse(data.join('\n')) as unknown };
          event = '';
          data = [];
          frameSize = 0;
        } else if (line.startsWith('event:')) {
          event = line.slice(6).replace(/^ /, '');
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
      }
      buffer = buffer.slice(start);
      if (buffer.length + frameSize > 1024 * 1024) throw llmError('UPSTREAM_ERROR');
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createRuntimeGenerator(client: RuntimeClient): Generate {
  return async function* generate({ modelId, requestId, configVersionId }, messages, signal) {
    const body = await client.streamChat({ modelId, messages }, { requestId, configVersionId, signal });
    for await (const { event, data } of readFrames(body)) {
      if (event === 'done') return;
      if (!data || typeof data !== 'object') throw llmError('UPSTREAM_ERROR');
      if (event === 'error') {
        throw llmError('code' in data && data.code === 'UPSTREAM_TIMEOUT' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR');
      }
      if (event !== 'delta' || !('text' in data) || typeof data.text !== 'string') throw llmError('UPSTREAM_ERROR');
      yield data.text;
    }
    throw llmError('UPSTREAM_ERROR');
  };
}
