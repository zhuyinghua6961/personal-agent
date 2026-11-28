# Admin accounts and audit

Import `writeAdminAuditEvent` from `features/admin-accounts/index.js` and `await` it with the same PostgreSQL transaction client used for the business write. It never opens, commits or rolls back a transaction. A failed audit insert aborts the calling business transaction when the error propagates.

```ts
await writeAdminAuditEvent(tx, {
  actorId,
  requestId,
  action: 'model_config.publish',
  targetId: versionId,
  result: 'success',
  changes: { versionId, previousVersionId },
  reason,
});
```

Supported actions and `changes` fields:

| Action | Fields |
| --- | --- |
| `account.update` | `role`, `status` as `{before, after}` |
| `account.invite` | none |
| `model_config.publish` | `versionId`, `previousVersionId` |
| `model_config.rollback` | `versionId`, `previousVersionId`, `targetVersionId` |
| `model_config.test` | `providerId`, `modelId`, `latencyMs`, `errorCode` |
| `model_config.credential_update` | `providerId`, `hasApiKey`, `errorCode` |
| `announcement.publish` | `startsAt`, `endsAt` |
| `announcement.withdraw` | none |

Use `result: 'success'` or `'failure'`. `reason` is optional human-entered operation metadata for account updates, model publish/rollback and announcement withdrawal. Keep credentials, secret references, tokens, announcement content and raw provider errors out of the arguments. Audit queries support `actorId`, `action`, `targetId`, `from` (inclusive) and `to` (exclusive), plus `cursor` and `limit`. Timestamps use ISO 8601.

## Invitation worker

Run this worker alongside the API after applying `0010_admin_accounts.sql`. Each instance claims work with a PostgreSQL lease. Retries reuse the invitation ID so the identity service can deduplicate sends. An invitation expires after seven days. The worker checks sent invitations for provider-confirmed acceptance.

```sh
node --env-file-if-exists=.env dist/features/admin-accounts/worker.js
```

Set `DATABASE_URL`, `INVITATION_BRIDGE_URL` and `INVITATION_BRIDGE_TOKEN`. The HTTPS bridge authenticates requests with that Bearer token. Its POST `invitations` endpoint accepts `{invitationId,email,expiresAt}` and returns `{status:"sent",providerInvitationId}` or `{status:"failed"}`. GET `invitations/{providerInvitationId}` returns `{status}`, with a value of `sent`, `accepted`, `expired` or `failed`. Return the same provider ID for repeated POSTs with the same invitation ID. Transport errors are retried. An integration can alternatively supply its own `InvitationProvider` to `startInvitationWorker`.

Identity-provider login records populate `accounts.last_login_at`. The account API returns `null` until a record is imported. Account creation remains in the normal OIDC flow using the authenticated `sub`. Accepting an invitation grants the default user role on first login.

Run the PostgreSQL integration suite from `backend/` with a role allowed to create schemas.

```sh
TEST_DATABASE_URL=postgresql://127.0.0.1:5432/personal_agent \
  node --import tsx --test test/admin-accounts.test.ts
```
