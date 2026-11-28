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

## Invitation records

Migration `0050_account_self_service.sql` cancels pending invitations and keeps historical rows and audit events. Owners can read a historical record at `GET /v1/admin/account-invitations/{id}`. Email registration is handled by the Go API and Keycloak.

Identity-provider login records populate `accounts.last_login_at`. The account API returns `null` until a record is imported. The app provisions an account with the default user role on the first authenticated request using the OIDC `sub`.

Run the PostgreSQL integration suite from `backend/` with a role allowed to create schemas.

```sh
TEST_DATABASE_URL=postgresql://127.0.0.1:5432/personal_agent \
  node --import tsx --test test/admin-accounts.test.ts
```
