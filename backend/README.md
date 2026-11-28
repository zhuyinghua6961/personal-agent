# Personal Agent Backend

Node.js 24 LTS, TypeScript, Hono, `jose` and PostgreSQL. The core owns server assembly, account identity, authentication and SQL migrations.

## Local setup

With a running local PostgreSQL and a database you own, run from `backend/`.

```sh
createdb -h 127.0.0.1 personal_agent
npm ci
cp .env.example .env
npm run db:migrate
npm run db:bootstrap-owner
npm run dev:jwks
```

`createdb` can use `--maintenance-db=template1` as its maintenance database. Set `DATABASE_URL` explicitly if your PostgreSQL requires a username or password. The JWKS process prints a short-lived `USER_TOKEN` and `ADMIN_TOKEN`. In a second terminal run `npm run dev`, then use the printed user token in the header for the identity check.

```sh
curl -i http://127.0.0.1:3000/healthz
curl -i -H "Authorization: Bearer $USER_TOKEN" http://127.0.0.1:3000/v1/me
curl -i -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3000/v1/admin/me
npm run typecheck
npm run build
npm run test:auth
```

The admin identity route is registered by the `admin-accounts` feature. The auth integration suite starts a loopback JWKS and real HTTP backend. It creates and drops its own schema using `TEST_DATABASE_URL` or `DATABASE_URL`. The database role needs permission to create that schema. Run the built server with `npm start`. A production deployment can run `node dist/cli.js migrate` and `node dist/cli.js bootstrap-owner` with environment variables set. Package the `migrations/` directory alongside `dist/`.

## Feature entry points

Export `registerRoutes` from `src/features/<name>/index.ts`. The server loads `llm`, `conversations`, `admin-accounts`, `admin-models` and `announcements` as their entry points become available. For isolated tests, pass your registrar directly to `createApp({ db, oidc, registerRoutes })` from `src/app.ts`.

```ts
import type { RegisterRoutes } from '../../routes.js'
import { requireRole } from '../../auth.js'
import { AppError } from '../../errors.js'

export const registerRoutes: RegisterRoutes = ({ user, admin, db }) => {
  user.get('/example', (c) => c.json({ id: c.get('account').id }))
  admin.post('/example', requireRole('owner'), async (c) => {
    if (!c.req.header('Idempotency-Key')) {
      throw new AppError(400, 'INVALID_REQUEST', 'Idempotency-Key is required')
    }
    await db.query('SELECT 1')
    return c.json({ requestId: c.get('requestId') })
  })
}
```

| Router | Prefix | Authentication |
| --- | --- | --- |
| `user` | `/v1` | User API token and active account |
| `admin` | `/v1/admin` | Admin API token, configured admin client and active operator or owner |
| `internal` | `/internal/v1` | Each feature supplies service authentication for its internal routes |

`/v1/admin` is reserved for the `admin` router. Standalone Hono apps can use `BackendEnv` from `src/routes.ts` and `createAuthMiddleware(oidc, db)` from `src/auth.ts`. `c.get('account')` provides `id`, `email`, `role`, `status`, `revision`, `createdAt`, `updatedAt` and `lastLoginAt`. Forward `c.get('requestId')` as `X-Request-Id` on downstream calls. Throw `AppError(status, code, message)` before committing a response to get `{error:{code,message,requestId}}`. Established SSE streams emit their own terminal error event.

`db` is a `pg.Pool`. Add uniquely prefixed SQL files such as `0010_admin_accounts.sql` under `backend/migrations/`. The runner applies pending files in filename order with a transaction and a migration lock, then records them in `schema_migrations`. Applied migration files are immutable. The shared table uses the OIDC `sub` as `accounts.id`, with `email`, `role`, `status`, `revision`, `created_at`, `updated_at` and `last_login_at`. Account role and status changes should acquire `lockOwnerChanges(client)` from `src/accounts.ts` inside the transaction before reading or locking account rows. The accounts feature enforces preservation of the last active owner.

## Identity configuration

Set `OIDC_ISSUER` to the exact issuer in access tokens and `OIDC_JWKS_URL` to its trusted JWKS endpoint. Production uses HTTPS for both. Configure distinct user and admin resource audiences and a separate admin client ID. `OIDC_ADMIN_CLIENT_CLAIM` selects the signed claim your issuer uses, `client_id` by default or `azp`. Configure client ID audiences for ID tokens and resource audiences for API access tokens. Backend access token verification accepts `RS256` and `ES256`, checks expiry and subject, and rejects a token containing both configured API audiences. The identity provider enforces MFA for the admin login client.

A successfully verified token provisions its `sub` as an active user on first contact. The first signed `email` claim populates the display email when that field is empty. `last_login_at` is reserved for actual login records supplied by the identity provider. Suspended accounts receive `403 ACCOUNT_SUSPENDED` on new authenticated requests. For the initial owner, run `db:bootstrap-owner` with `BOOTSTRAP_OWNER_SUB` set to the verified subject from your provider. Repeating it for the existing active owner is safe. A suspended account or a database with a different owner is rejected.
