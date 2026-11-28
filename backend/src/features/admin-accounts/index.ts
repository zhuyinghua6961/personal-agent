import { bodyLimit } from 'hono/body-limit';
import { requireRole } from '../../auth.js';
import { AppError } from '../../errors.js';
import type { RegisterRoutes } from '../../routes.js';
import {
  AdminAccountsError, createInvitation, getAccount, getInvitation, invalid, listAccounts, listAuditEvents, updateAccount,
} from './queries.js';

export { writeAdminAuditEvent, type AuditEventInput } from './audit.js';
export { startInvitationWorker, type InvitationProvider } from './invitations.js';

const limitBody = bodyLimit({
  maxSize: 8_192,
  onError: () => { throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large'); },
});

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  if (body === null || typeof body !== 'object' || Array.isArray(body)) invalid('Expected a JSON object');
  return body as Record<string, unknown>;
}

async function handle<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof AdminAccountsError) throw new AppError(error.status, error.code, error.message);
    throw error;
  }
}

export const registerRoutes: RegisterRoutes = ({ admin, db }) => {
  admin.get('/me', (c) => {
    const { id, email, role } = c.get('account');
    return c.json({ id, email, role });
  });
  admin.get('/accounts', async (c) => c.json(await handle(() => listAccounts(db, c.req.query()))));
  admin.get('/accounts/:id', async (c) => c.json(await handle(() => getAccount(db, c.req.param('id')))));
  admin.patch('/accounts/:id', requireRole('owner'), limitBody, async (c) => c.json(await handle(async () =>
    updateAccount(db, c.get('account').id, c.get('requestId'), c.req.param('id'), await bodyOf(c.req.raw)),
  )));
  admin.post('/account-invitations', requireRole('owner'), limitBody, async (c) => c.json(await handle(async () =>
    createInvitation(db, c.get('account').id, c.get('requestId'), await bodyOf(c.req.raw)),
  ), 202));
  admin.get('/account-invitations/:id', requireRole('owner'), async (c) =>
    c.json(await handle(() => getInvitation(db, c.req.param('id')))));
  admin.get('/audit-events', requireRole('owner'), async (c) =>
    c.json(await handle(() => listAuditEvents(db, c.req.query()))));
};
