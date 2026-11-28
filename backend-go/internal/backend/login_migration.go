package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type legacyLogin struct {
	id, username, email                         string
	verified, enabled, federated, pendingAction bool
	info, secret                                []byte
}

func keycloakPassword(info, secret []byte) []byte {
	var policy struct {
		Algorithm            string
		HashIterations       uint32
		AdditionalParameters map[string][]string
	}
	var data struct{ Salt, Value []byte }
	if json.Unmarshal(info, &policy) != nil || json.Unmarshal(secret, &data) != nil {
		return nil
	}
	p := passwordCredential{Algorithm: policy.Algorithm, Salt: data.Salt, Value: data.Value, Iterations: policy.HashIterations}
	if p.Algorithm == "argon2" {
		parameter := func(name string) string {
			if values := policy.AdditionalParameters[name]; len(values) == 1 {
				return values[0]
			}
			return ""
		}
		memory, memErr := strconv.ParseUint(parameter("memory"), 10, 32)
		parallel, parErr := strconv.ParseUint(parameter("parallelism"), 10, 8)
		if parameter("type") != "id" || parameter("version") != "1.3" ||
			parameter("hashLength") != strconv.Itoa(len(p.Value)) || memErr != nil || parErr != nil {
			return nil
		}
		p.Algorithm, p.Memory, p.Parallelism = "argon2id", uint32(memory), uint8(parallel)
	} else if len(policy.AdditionalParameters) != 0 {
		return nil
	}
	if !p.supported() {
		return nil
	}
	out, _ := json.Marshal(p)
	return out
}

type LoginMigrationReport struct {
	Accounts                 []LoginMigrationAccount `json:"accounts"`
	ActiveOwnersWithPassword int                     `json:"activeOwnersWithPassword"`
	Applied                  bool                    `json:"applied"`
}

type LoginMigrationAccount struct {
	ID      string `json:"id"`
	Role    string `json:"role"`
	Outcome string `json:"outcome"`
}

func MigrateKeycloakLogins(ctx context.Context, target *pgxpool.Pool, apply bool) (LoginMigrationReport, error) {
	var report LoginMigrationReport
	dsn, err := required("KEYCLOAK_COPY_DATABASE_URL")
	if err != nil {
		return report, err
	}
	realm, err := required("KEYCLOAK_COPY_REALM")
	if err != nil {
		return report, err
	}
	source, err := pgx.Connect(ctx, dsn)
	if err != nil {
		return report, fmt.Errorf("cannot connect to the Keycloak database copy")
	}
	defer source.Close(context.Background())
	read, err := source.BeginTx(ctx, snapshot)
	if err != nil {
		return report, err
	}
	defer read.Rollback(context.Background())
	records, err := queryRows(ctx, read, `
		SELECT u.id, COALESCE(u.username,''), COALESCE(u.email,''), u.email_verified, u.enabled,
			COALESCE(u.federation_link,'') <> '',
			EXISTS(SELECT 1 FROM user_required_action a WHERE a.user_id=u.id),
			c.credential_data, c.secret_data
		FROM user_entity u JOIN realm r ON r.id=u.realm_id
		LEFT JOIN LATERAL (SELECT credential_data,secret_data FROM credential
			WHERE user_id=u.id AND type='password' ORDER BY priority,created_date DESC,id LIMIT 1) c ON true
		WHERE r.name=$1 AND u.service_account_client_link IS NULL ORDER BY u.id`, func(row rowScanner) (legacyLogin, error) {
		var item legacyLogin
		err := row.Scan(&item.id, &item.username, &item.email, &item.verified, &item.enabled,
			&item.federated, &item.pendingAction, &item.info, &item.secret)
		return item, err
	}, realm)
	if err != nil {
		return report, fmt.Errorf("cannot read credentials from the Keycloak copy (%T)", err)
	}
	if len(records) == 0 {
		return report, fmt.Errorf("the Keycloak realm contains no human accounts")
	}

	tx, err := target.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return report, err
	}
	defer tx.Rollback(context.Background())
	if _, err := tx.Exec(ctx, ownerLock); err != nil {
		return report, err
	}
	for _, item := range records {
		entry, err := importLogin(ctx, tx, item)
		if err != nil {
			return report, err
		}
		report.Accounts = append(report.Accounts, entry)
	}
	unmatched, err := queryRows(ctx, tx, `SELECT id,role FROM accounts WHERE login_name IS NULL ORDER BY id`,
		func(row rowScanner) (LoginMigrationAccount, error) {
			entry := LoginMigrationAccount{Outcome: "unmatched_or_needs_manual_review"}
			err := row.Scan(&entry.ID, &entry.Role)
			return entry, err
		})
	if err != nil {
		return report, err
	}
	seen := make(map[string]bool, len(records))
	for _, entry := range report.Accounts {
		seen[entry.ID] = true
	}
	for _, entry := range unmatched {
		if !seen[entry.ID] {
			report.Accounts = append(report.Accounts, entry)
		}
	}
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM accounts
		WHERE role='owner' AND status='active' AND login_name IS NOT NULL AND password_credential IS NOT NULL`).
		Scan(&report.ActiveOwnersWithPassword); err != nil {
		return report, err
	}
	if !apply {
		return report, nil
	}
	for _, entry := range report.Accounts {
		if entry.Outcome == "conflict" {
			return report, fmt.Errorf("migration has account conflicts; no account changes were committed")
		}
	}
	if report.ActiveOwnersWithPassword == 0 {
		return report, fmt.Errorf("migration would leave no active owner with a usable password; set an owner password first")
	}
	if err := tx.Commit(ctx); err != nil {
		return report, err
	}
	report.Applied = true
	return report, nil
}

func importLogin(ctx context.Context, tx pgx.Tx, item legacyLogin) (LoginMigrationAccount, error) {
	entry := LoginMigrationAccount{ID: item.id, Role: "user"}
	var email, loginName *string
	var status string
	err := tx.QueryRow(ctx, "SELECT email,login_name,role,status FROM accounts WHERE id=$1 FOR UPDATE", item.id).
		Scan(&email, &loginName, &entry.Role, &status)
	exists := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return entry, err
	}
	if loginName != nil {
		entry.Outcome = "already_configured"
		return entry, nil
	}
	name := strings.ToLower(trim(item.username))
	if !validText(name, 255) {
		entry.Outcome = "unmatched_or_needs_manual_review"
		return entry, nil
	}
	if email == nil && item.email != "" {
		email = &item.email
	}
	verified := email != nil && item.verified && normalizeEmail(*email) != "" &&
		normalizeEmail(*email) == normalizeEmail(item.email)
	var conflict bool
	err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM accounts WHERE id<>$1 AND
		(login_name=$2 OR ($3 AND email_verified AND lower(btrim(email))=$4)))`,
		item.id, name, verified, normalizeEmail(item.email)).Scan(&conflict)
	if err != nil || conflict {
		entry.Outcome = "conflict"
		return entry, err
	}
	if !item.enabled && entry.Role == "owner" && status == "active" {
		entry.Outcome = "conflict"
		return entry, nil
	}
	credential := keycloakPassword(item.info, item.secret)
	switch {
	case !item.enabled || status == "suspended":
		status, credential, entry.Outcome = "suspended", nil, "suspended"
	case credential != nil && !item.federated && !item.pendingAction:
		status, entry.Outcome = "active", "password_compatible"
	case verified:
		status, credential, entry.Outcome = "active", nil, "email_reset_required"
	default:
		status, credential, entry.Outcome = "active", nil, "manual_recovery_required"
	}
	if !exists {
		_, err = tx.Exec(ctx, `INSERT INTO accounts (id,email,login_name,email_verified,password_credential,status)
			VALUES ($1,$2,$3,$4,$5,$6)`, item.id, email, name, verified, credential, status)
	} else {
		_, err = tx.Exec(ctx, `UPDATE accounts SET email=$2,login_name=$3,email_verified=$4,password_credential=$5,
			status=$6,session_epoch=session_epoch+1 WHERE id=$1`, item.id, email, name, verified, credential, status)
	}
	return entry, err
}

func SetAccountPassword(ctx context.Context, db *pgxpool.Pool, id, username, password string) error {
	username = strings.ToLower(trim(username))
	if !validText(username, 255) || !validNewPassword(password) {
		return passwordRule
	}
	credential, err := newPassword(password)
	if err != nil {
		return err
	}
	tag, err := db.Exec(ctx, `UPDATE accounts SET login_name=$2,password_credential=$3,
		session_epoch=session_epoch+1 WHERE id=$1 AND status='active'`, id, username, credential)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return accountDuplicate
	}
	if err == nil && tag.RowsAffected() != 1 {
		return fmt.Errorf("no active account matches the supplied ID")
	}
	return err
}
