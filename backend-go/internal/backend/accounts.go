package backend

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const accountColumns = "id, email, role, status, created_at, last_login_at, revision"
const ownerLock = "SELECT pg_advisory_xact_lock(1789031572, 2)"

type account struct {
	ID           string  `json:"id"`
	Email        *string `json:"email"`
	Role         string  `json:"role"`
	Status       string  `json:"status"`
	CreatedAt    string  `json:"createdAt"`
	LastLoginAt  *string `json:"lastLoginAt"`
	Revision     int64   `json:"revision"`
	sessionEpoch int64
}

func scanAccount(row rowScanner) (account, error) {
	return scanAccountWith(row)
}

func scanAccountWith(row rowScanner, extra ...any) (account, error) {
	var a account
	var created time.Time
	var login *time.Time
	err := row.Scan(append([]any{&a.ID, &a.Email, &a.Role, &a.Status, &created, &login, &a.Revision}, extra...)...)
	a.CreatedAt, a.LastLoginAt = isoTime(created), nullableTime(login)
	return a, err
}

func BootstrapOwner(ctx context.Context, db *pgxpool.Pool) (bool, error) {
	id, err := required("BOOTSTRAP_OWNER_SUB")
	if err != nil {
		return false, err
	}
	if !validText(id, int(^uint(0)>>1)) {
		return false, fmt.Errorf("owner subject must be a valid nonblank identifier")
	}
	return transaction(ctx, db, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) (bool, error) {
		if _, err := tx.Exec(ctx, ownerLock); err != nil {
			return false, err
		}
		var exists, active bool
		err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM accounts WHERE role = 'owner'),
			EXISTS(SELECT 1 FROM accounts WHERE role = 'owner' AND id = $1 AND status = 'active')`, id).Scan(&exists, &active)
		if err != nil || active {
			return false, err
		}
		if exists {
			return false, fmt.Errorf("an owner already exists")
		}
		tag, err := tx.Exec(ctx, `INSERT INTO accounts (id, role) VALUES ($1, 'owner')
			ON CONFLICT (id) DO UPDATE SET role = 'owner', updated_at = now(), revision = accounts.revision + 1
			WHERE accounts.status = 'active'`, id)
		if err == nil && tag.RowsAffected() != 1 {
			err = fmt.Errorf("a suspended account cannot be bootstrapped as owner")
		}
		return err == nil, err
	})
}

func accountByID(ctx context.Context, db database, id string, lock bool) (account, error) {
	if !validText(id, 1024) {
		return account{}, invalid("Invalid account ID")
	}
	sql := "SELECT " + accountColumns + " FROM accounts WHERE id = $1"
	if lock {
		sql += " FOR UPDATE"
	}
	a, err := scanAccount(db.QueryRow(ctx, sql, id))
	if errors.Is(err, pgx.ErrNoRows) {
		err = problem(404, "ACCOUNT_NOT_FOUND", "Account not found")
	}
	return a, err
}

func ownerOnly(handler endpoint) endpoint {
	return func(r *request) error {
		if r.account.Role != "owner" {
			return forbidden
		}
		return handler(r)
	}
}

func asOwner[T any](r *request, db *pgxpool.Pool, run func(pgx.Tx) (T, error)) (T, error) {
	ctx := r.Context()
	return transaction(ctx, db, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) (T, error) {
		var zero T
		if _, err := tx.Exec(ctx, ownerLock); err != nil {
			return zero, err
		}
		actor, err := accountByID(ctx, tx, r.account.ID, false)
		if err != nil {
			return zero, err
		}
		if actor.Status == "suspended" {
			return zero, problem(403, "ACCOUNT_SUSPENDED", "Account is suspended")
		}
		if actor.Role != "owner" {
			return zero, problem(403, "FORBIDDEN", "Owner role required")
		}
		return run(tx)
	})
}

func (s *Service) accountRoutes(handle func(string, string, endpoint)) {
	handle("GET", "/v1/admin/me", func(r *request) error {
		result := object{"id": r.account.ID, "email": r.account.Email, "role": r.account.Role}
		setting, err := readFeature(r.Context(), s.db, featureAccounts, false)
		if err != nil {
			return err
		}
		if setting.Revision > 0 {
			setting, err = s.featureStatus(r.Context(), s.db, setting, featureDependencies{})
			if err != nil {
				return err
			}
		} else {
			setting.Effective = setting.Enabled && s.self != nil
		}
		result["selfServiceEnabled"] = setting.Effective
		result["mailAvailable"] = s.self != nil && r.account.Role == "owner"
		if s.billing != nil && r.account.Role == "owner" {
			result["billing"] = s.billingCapabilities()
		}
		return r.json(200, result)
	})
	handle("GET", "/v1/admin/accounts", s.listAccounts)
	handle("GET", "/v1/admin/accounts/{id}", func(r *request) error {
		a, err := accountByID(r.Context(), s.db, r.param("id"), false)
		if err != nil {
			return err
		}
		return r.json(200, a)
	})
	handle("PATCH", "/v1/admin/accounts/{id}", ownerOnly(s.updateAccount))
	handle("POST", "/v1/admin/account-invitations", ownerOnly(func(r *request) error {
		return problem(410, "INVITATIONS_RETIRED", "账号邀请已停用，请使用邮箱注册")
	}))
	handle("GET", "/v1/admin/account-invitations/{id}", ownerOnly(s.getInvitation))
	handle("GET", "/v1/admin/audit-events", ownerOnly(s.listAudit))
	handle("GET", "/v1/admin/model-cache", ownerOnly(s.modelCache))
	handle("GET", "/v1/admin/scheduled-work", ownerOnly(s.scheduledWorkMonitor))
	handle("GET", "/v1/admin/conversation-traces", ownerOnly(s.listTurnTraces))
	handle("GET", "/v1/admin/conversation-traces/{turnID}", ownerOnly(s.getTurnTrace))
	handle("GET", "/v1/admin/conversation-traces/{turnID}/agents", ownerOnly(s.listTurnAgentTrace))
	handle("GET", "/v1/admin/conversation-trace-events", ownerOnly(s.streamTurnAgentTrace))
	handle("GET", "/v1/admin/agent-capacity", ownerOnly(s.getAgentCapacitySettings))
	handle("PUT", "/v1/admin/agent-capacity", ownerOnly(s.updateAgentCapacitySettings))
	handle("GET", "/v1/admin/email-skill-settings", ownerOnly(s.getEmailSkillSettings))
	handle("PUT", "/v1/admin/email-skill-settings", ownerOnly(s.updateEmailSkillSettings))
}

func accountsBody(r *request) (object, error) {
	return r.body(8192, false, invalid("Expected a JSON object"),
		problem(413, "PAYLOAD_TOO_LARGE", "Request body is too large"))
}

func (s *Service) listAccounts(r *request) error {
	q, role, status := r.query("q"), r.query("role"), r.query("status")
	if q != nil {
		if *q != "" && !validText(*q, 256) {
			return invalid("Invalid search query")
		}
		if search := trim(*q); search == "" {
			q = nil
		} else {
			q = &search
		}
	}
	if role != nil && !oneOf(*role, "user", "operator", "owner") {
		return invalid("Invalid role")
	}
	if status != nil && !oneOf(*status, "active", "suspended") {
		return invalid("Invalid status")
	}
	var after *string
	if cursor := r.query("cursor"); cursor != nil {
		var id string
		if !decodeCursor(*cursor, 8192, &id) || !validText(id, 1024) {
			return invalid("Invalid cursor")
		}
		after = &id
	}
	limit, ok := pageLimit(r.query("limit"), 25, 3, true)
	if !ok {
		return invalid("Limit must be between 1 and 100")
	}
	items, err := queryRows(r.Context(), s.db, `
		SELECT `+accountColumns+` FROM accounts
		WHERE ($1::text IS NULL OR strpos(lower(coalesce(email, '')), lower($1)) > 0 OR strpos(lower(id), lower($1)) > 0)
		AND ($2::text IS NULL OR role = $2) AND ($3::text IS NULL OR status = $3)
		AND ($4::text IS NULL OR id > $4) ORDER BY id LIMIT $5`, scanAccount, q, role, status, after, limit+1)
	if err != nil {
		return err
	}
	return r.json(200, page(items, limit, func(a account) string { return encodeCursor(a.ID) }))
}

func (s *Service) updateAccount(r *request) error {
	body, err := accountsBody(r)
	if err != nil {
		return err
	}
	revision := integer(body["revision"], 1<<53-1)
	if revision == 0 {
		return invalid("Invalid revision")
	}
	rawRole, hasRole := body["role"]
	rawStatus, hasStatus := body["status"]
	role, status := textValue(rawRole), textValue(rawStatus)
	if !hasRole && !hasStatus {
		return invalid("Provide a role or status")
	}
	if hasRole && !oneOf(role, "user", "operator", "owner") {
		return invalid("Invalid role")
	}
	if hasStatus && !oneOf(status, "active", "suspended") {
		return invalid("Invalid status")
	}
	if !validText(body["reason"], 500) {
		return invalid("Provide a reason of up to 500 characters")
	}
	reason := trim(textValue(body["reason"]))
	ctx, id := r.Context(), r.param("id")
	updated, err := asOwner(r, s.db, func(tx pgx.Tx) (account, error) {
		a, err := accountByID(ctx, tx, id, true)
		if err != nil {
			return a, err
		}
		if a.Revision != revision {
			return a, problem(409, "REVISION_CONFLICT", "Account revision changed")
		}
		if !hasRole {
			role = a.Role
		}
		if !hasStatus {
			status = a.Status
		}
		if role == a.Role && status == a.Status {
			return a, problem(409, "INVALID_STATUS_TRANSITION", "The requested role and status are already set")
		}
		if a.Role == "owner" && a.Status == "active" && (role != "owner" || status != "active") {
			var other bool
			err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM accounts
				WHERE role = 'owner' AND status = 'active' AND id <> $1)`, id).Scan(&other)
			if err != nil {
				return a, err
			}
			if !other {
				return a, problem(409, "LAST_ACTIVE_OWNER", "At least one active owner must remain")
			}
		}
		changes := object{}
		if role != a.Role {
			changes["role"] = object{"before": a.Role, "after": role}
		}
		if status != a.Status {
			changes["status"] = object{"before": a.Status, "after": status}
		}
		updated, err := scanAccount(tx.QueryRow(ctx, `UPDATE accounts SET role = $2, status = $3,
			session_epoch = session_epoch + 1,
			share_generation = share_generation + CASE WHEN $3='suspended' AND status='active' THEN 1 ELSE 0 END,
			revision = revision + 1, updated_at = now() WHERE id = $1 RETURNING `+accountColumns, id, role, status))
		if err != nil {
			return a, err
		}
		return updated, audit(ctx, tx, r.account.ID, r.id, "account.update", id, "success", changes, &reason)
	})
	if err != nil {
		return err
	}
	return r.json(200, updated)
}

var emailPattern = regexp.MustCompile(`^[^\s@]+@[^\s@]+\.[^\s@]+$`)

func (s *Service) getInvitation(r *request) error {
	id := r.param("id")
	if !uuidPattern.MatchString(id) {
		return invalid("Invalid invitation ID")
	}
	var email, status string
	var created time.Time
	err := s.db.QueryRow(r.Context(), "SELECT id, email, status, created_at FROM account_invitations WHERE id = $1", id).
		Scan(&id, &email, &status, &created)
	if errors.Is(err, pgx.ErrNoRows) {
		return problem(404, "INVITATION_NOT_FOUND", "Invitation not found")
	}
	if err != nil {
		return err
	}
	return r.json(200, object{"id": id, "email": email, "status": status, "createdAt": isoTime(created)})
}
