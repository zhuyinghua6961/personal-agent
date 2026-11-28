import { requiredEnv } from '../../config.js';
import { createPool } from '../../db.js';
import { createRuntimeClientFromEnv } from '../llm/runtime-client.js';
import { createRuntimeGenerator } from './runtime.js';
import { ConversationStore } from './store.js';
import { runConversationWorker } from './worker.js';

async function main() {
  const databaseUrl = requiredEnv('DATABASE_URL');
  const client = createRuntimeClientFromEnv();
  if (!client) throw new Error('Set LLM_RUNTIME_URL and RUNTIME_SERVICE_TOKEN to run the conversation worker');
  const pool = createPool(databaseUrl);
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await pool.query('SELECT 1 FROM conversation_turns LIMIT 0');
    console.log('Conversation worker started');
    await runConversationWorker({
      store: new ConversationStore(pool),
      generate: createRuntimeGenerator(client),
      signal: shutdown.signal,
      generationTimeoutMs: Number(process.env.LLM_RUNTIME_TIMEOUT_MS ?? 130_000),
      onError(error) {
        console.error('Conversation worker database operation failed', {
          errorType: error instanceof Error ? error.name : typeof error,
        });
      },
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('Conversation worker startup failed', { message: error instanceof Error ? error.message : 'Unknown error' });
  process.exitCode = 1;
});
