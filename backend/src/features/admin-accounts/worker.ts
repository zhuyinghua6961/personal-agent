import { requiredEnv } from '../../config.js';
import { createPool } from '../../db.js';
import { createInvitationBridge } from './invitation-bridge.js';
import { startInvitationWorker } from './invitations.js';

const provider = createInvitationBridge(requiredEnv('INVITATION_BRIDGE_URL'), requiredEnv('INVITATION_BRIDGE_TOKEN'));
const db = createPool(requiredEnv('DATABASE_URL'));
try {
  await db.query('SELECT 1 FROM account_invitations LIMIT 0');
} catch (error) {
  await db.end();
  throw error;
}
const stop = startInvitationWorker(db, provider, {
  onError: (error) => console.error('Invitation worker failed', { errorType: error instanceof Error ? error.name : 'unknown' }),
  keepAlive: true,
});
console.log('Invitation worker started');

const shutdown = async () => {
  await stop();
  await db.end();
};
process.once('SIGTERM', () => { void shutdown(); });
process.once('SIGINT', () => { void shutdown(); });
