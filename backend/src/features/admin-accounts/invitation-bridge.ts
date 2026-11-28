import type { InvitationProvider } from './invitations.js';

export function createInvitationBridge(baseUrl: string, token: string): InvitationProvider {
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
  const local = process.env.NODE_ENV !== 'production' && base.protocol === 'http:' && base.hostname === '127.0.0.1';
  if ((!local && base.protocol !== 'https:') || base.username || base.password || base.search || base.hash) {
    throw new Error('Invalid invitation bridge URL');
  }
  async function request(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const response = await fetch(new URL(path, base), {
      ...init, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    if (!response.ok) throw new Error(`Invitation bridge responded with HTTP ${response.status}`);
    const body = await response.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid invitation bridge response');
    return body;
  }

  return {
    async send(input) {
      const body = await request('invitations', { method: 'POST', body: JSON.stringify(input) });
      if (body.status === 'failed') return { status: 'failed' };
      if (body.status === 'sent' && typeof body.providerInvitationId === 'string' && body.providerInvitationId.trim()) {
        return { status: 'sent', providerInvitationId: body.providerInvitationId };
      }
      throw new Error('Invalid invitation bridge send result');
    },
    async getStatus(id) {
      const { status } = await request(`invitations/${encodeURIComponent(id)}`);
      if (status === 'sent' || status === 'accepted' || status === 'expired' || status === 'failed') return status;
      throw new Error('Invalid invitation bridge status');
    },
  };
}
