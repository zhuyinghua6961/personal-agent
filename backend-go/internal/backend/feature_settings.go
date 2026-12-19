package backend

import (
	"context"
	"fmt"
	"os"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type featureKey string

const (
	featureScheduled featureKey = "scheduled_tasks"
	featureTaskEmail featureKey = "scheduled_task_email"
	featureFollowUps featureKey = "chat_follow_ups"
	featureExports   featureKey = "document_exports"
	featureTables    featureKey = "table_transform"
	featureAccounts  featureKey = "account_self_service"
)

var featureEnvironment = map[featureKey]string{
	featureScheduled: "SCHEDULED_TASKS_ENABLED",
	featureTaskEmail: "SCHEDULED_TASK_EMAIL_ENABLED",
	featureFollowUps: "CHAT_FOLLOW_UP_QUESTIONS_ENABLED",
	featureExports:   "DOCUMENT_EXPORTS_ENABLED",
	featureTables:    "TABLE_TRANSFORM_ENABLED",
	featureAccounts:  "ACCOUNT_SELF_SERVICE",
}

var (
	featureUnavailable = problem(409, "FEATURE_UNAVAILABLE", "此功能当前不可用，请刷新后重试。")
	featureConflict    = problem(409, "REVISION_CONFLICT", "功能设置已更新，请重新确认。")
	featureNotAdopted  = problem(409, "FEATURE_SETTINGS_NOT_ADOPTED", "部署尚未接管功能设置。")
)

type featureSetting struct {
	Key          featureKey `json:"key"`
	Enabled      bool       `json:"enabled"`
	Revision     int64      `json:"revision"`
	Availability string     `json:"availability"`
	Effective    bool       `json:"effective"`
	ReasonCodes  []string   `json:"reasonCodes"`
	Formats      []string   `json:"formats,omitempty"`
}

func legacyFeature(key featureKey) bool {
	return os.Getenv(featureEnvironment[key]) == "true"
}

func scanFeature(row rowScanner) (featureSetting, error) {
	var setting featureSetting
	var enabled *bool
	err := row.Scan(&setting.Key, &enabled, &setting.Revision)
	if enabled == nil {
		setting.Enabled = legacyFeature(setting.Key)
	} else {
		setting.Enabled = *enabled
	}
	return setting, err
}

// A row with revision zero uses that process's deployment setting until adoption.
func readFeature(ctx context.Context, db database, key featureKey, lock bool) (featureSetting, error) {
	sql := "SELECT key,enabled,revision FROM admin_feature_settings WHERE key=$1"
	if lock {
		sql += " FOR SHARE"
	}
	return scanFeature(db.QueryRow(ctx, sql, key))
}

func requireFeature(ctx context.Context, db database, key featureKey, lock bool, unavailable error) error {
	setting, err := readFeature(ctx, db, key, lock)
	if err == nil && !setting.Enabled {
		return unavailable
	}
	return err
}

func scheduledEnabled(ctx context.Context, db database, lock bool) (bool, error) {
	setting, err := readFeature(ctx, db, featureScheduled, lock)
	if err != nil || !setting.Enabled || !scheduledInfrastructure() {
		return false, err
	}
	if setting.Revision == 0 {
		return true, nil
	}
	return featureRolesReady(ctx, db, featurePublisherRole, scheduledRunTopic, scheduledDeliveryTopic, scheduledConversationTopic)
}

func requireScheduled(ctx context.Context, db database, lock bool) error {
	enabled, err := scheduledEnabled(ctx, db, lock)
	if err == nil && !enabled {
		return featureUnavailable
	}
	return err
}

func scheduledInfrastructure() bool {
	return os.Getenv("CONVERSATION_DISPATCH_MODE") == "rabbitmq" && os.Getenv("RABBITMQ_URL") != ""
}

// AdoptFeatureSettings snapshots the six explicitly supplied deployment values together.
func AdoptFeatureSettings(ctx context.Context, db *pgxpool.Pool, values []string) (bool, error) {
	keys := []featureKey{featureScheduled, featureTaskEmail, featureFollowUps, featureExports, featureTables, featureAccounts}
	if len(values) != len(keys) {
		return false, fmt.Errorf("supply six true/false values in deployment order")
	}
	for _, value := range values {
		if !oneOf(value, "true", "false") {
			return false, fmt.Errorf("feature settings must be true or false")
		}
	}
	return transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		rows, err := queryRows(ctx, tx, "SELECT key,enabled,revision FROM admin_feature_settings ORDER BY (key <> 'scheduled_tasks'),key FOR UPDATE", scanFeature)
		if err != nil {
			return false, err
		}
		var adopted int
		for _, row := range rows {
			if row.Revision > 0 {
				adopted++
			}
		}
		if len(rows) != len(keys) || adopted != 0 && adopted != len(keys) {
			return false, fmt.Errorf("incomplete feature settings")
		}
		if adopted > 0 {
			return false, nil
		}
		for i, key := range keys {
			if _, err := tx.Exec(ctx, "UPDATE admin_feature_settings SET enabled=$2,revision=1,updated_at=now() WHERE key=$1", key, values[i] == "true"); err != nil {
				return false, err
			}
		}
		return true, nil
	})
}

func (s *Service) featureStatus(ctx context.Context, db database, setting featureSetting, local featureDependencies) (featureSetting, error) {
	setting.Availability = "available"
	setting.ReasonCodes = []string{}
	missing := func(reason string) {
		setting.Availability = "unavailable"
		setting.ReasonCodes = append(setting.ReasonCodes, reason)
	}
	checkRoles := func(reason string, roles ...string) error {
		ready, err := featureRolesReady(ctx, db, roles...)
		if err == nil && !ready {
			missing(reason)
		}
		return err
	}
	switch setting.Key {
	case featureScheduled, featureTaskEmail:
		if !scheduledInfrastructure() {
			missing("RABBITMQ_REQUIRED")
		} else if err := checkRoles("SCHEDULER_NOT_READY", featurePublisherRole, scheduledRunTopic, scheduledDeliveryTopic, scheduledConversationTopic); err != nil {
			return setting, err
		}
		if setting.Key == featureTaskEmail {
			scheduled, err := readFeature(ctx, db, featureScheduled, false)
			if err != nil {
				return setting, err
			}
			if !scheduled.Enabled {
				missing("SCHEDULED_TASKS_REQUIRED")
			}
		}
	case featureTables:
		if !local.table {
			missing("TABLE_WORKER_REQUIRED")
		} else if err := checkRoles("TABLE_WORKER_REQUIRED", featureTableRole); err != nil {
			return setting, err
		}
	case featureExports:
		if err := checkRoles("CONVERSATION_WORKER_REQUIRED", featureWorkerRole); err != nil {
			return setting, err
		}
		renderer, err := featureRolesReady(ctx, db, featureRendererRole)
		if err != nil {
			return setting, err
		}
		setting.Formats = exportFormatsForDeployment()
		if !local.renderer || !renderer {
			setting.Formats = []string{"markdown", "xlsx"}
			if setting.Availability == "available" {
				setting.Availability = "partial"
			}
			setting.ReasonCodes = append(setting.ReasonCodes, "DOCUMENT_RENDERER_REQUIRED")
		}
	case featureFollowUps:
		if err := checkRoles("CONVERSATION_WORKER_REQUIRED", featureWorkerRole); err != nil {
			return setting, err
		}
	}
	if setting.Key == featureAccounts || setting.Key == featureTaskEmail {
		if s.self == nil {
			missing("MAIL_INFRASTRUCTURE_REQUIRED")
		} else {
			smtp, ref, err := readMailSettings(ctx, db, false)
			if err != nil {
				return setting, err
			}
			if !smtp.configured(ref) {
				missing("SMTP_REQUIRED")
			}
		}
	}
	setting.Effective = setting.Enabled && (setting.Availability == "available" || setting.Availability == "partial")
	return setting, nil
}

func (s *Service) featureSettingsRoutes(handle func(string, string, endpoint)) {
	handle("GET", "/v1/admin/feature-settings", ownerOnly(s.getFeatureSettings))
	handle("PUT", "/v1/admin/feature-settings/{key}", ownerOnly(s.setFeatureSetting))
	handle("GET", "/v1/account/capabilities", s.accountCapabilities)
}

type featureDependencies struct{ table, renderer bool }

func (s *Service) getFeatureSettings(r *request) error {
	ctx := r.Context()
	local := featureDependencies{unixReady(ctx, tableWorkerSocket()), unixReady(ctx, os.Getenv("DOCUMENT_RENDER_SOCKET"))}
	settings, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) ([]featureSetting, error) {
		items, err := queryRows(ctx, tx, "SELECT key,enabled,revision FROM admin_feature_settings ORDER BY key", scanFeature)
		if err != nil {
			return nil, err
		}
		for i, item := range items {
			items[i], err = s.featureStatus(ctx, tx, item, local)
			if err != nil {
				return nil, err
			}
		}
		return items, nil
	})
	if err != nil {
		return err
	}
	return r.json(200, object{"settings": settings, "mailAvailable": s.self != nil})
}

func (s *Service) setFeatureSetting(r *request) error {
	key := featureKey(r.param("key"))
	if _, ok := featureEnvironment[key]; !ok {
		return notFound
	}
	bad := invalid("请提供功能开关及当前修订号。")
	body, err := r.body(4096, true, bad, llmTooLarge)
	if err != nil {
		return err
	}
	enabled, ok := body["enabled"].(bool)
	revision := integer(body["expectedRevision"], 1<<31-1)
	if !allowedFields(body, "enabled", "expectedRevision") || !ok || revision < 1 {
		return bad
	}
	ctx := r.Context()
	local := featureDependencies{}
	if key == featureTables {
		local.table = unixReady(ctx, tableWorkerSocket())
	}
	if key == featureExports {
		local.renderer = unixReady(ctx, os.Getenv("DOCUMENT_RENDER_SOCKET"))
	}
	updated, err := asOwner(r, s.db, func(tx pgx.Tx) (featureSetting, error) {
		var current featureSetting
		if key == featureTaskEmail {
			if _, err := readFeature(ctx, tx, featureScheduled, true); err != nil {
				return current, err
			}
		}
		current, err := scanFeature(tx.QueryRow(ctx, "SELECT key,enabled,revision FROM admin_feature_settings WHERE key=$1 FOR UPDATE", key))
		if err != nil {
			return current, err
		}
		if current.Revision == 0 {
			return current, featureNotAdopted
		}
		if current.Revision != revision {
			return current, featureConflict
		}
		status, err := s.featureStatus(ctx, tx, current, local)
		if err != nil {
			return current, err
		}
		if enabled == current.Enabled {
			return status, nil
		}
		if enabled && status.Availability == "unavailable" {
			return current, featureUnavailable
		}
		_, err = tx.Exec(ctx, `UPDATE admin_feature_settings SET enabled=$2,revision=revision+1,
			updated_at=now(),updated_by=$3 WHERE key=$1`, key, enabled, r.account.ID)
		if err != nil {
			return current, err
		}
		status.Enabled, status.Revision = enabled, revision+1
		status.Effective = enabled && status.Availability != "unavailable"
		err = audit(ctx, tx, r.account.ID, r.id, "feature.settings", string(key), "success",
			object{"previousEnabled": current.Enabled, "enabled": enabled, "revision": status.Revision}, nil)
		return status, err
	})
	if err != nil {
		return err
	}
	return r.json(200, updated)
}

func (s *Service) accountCapabilities(r *request) error {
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
	return r.json(200, object{"selfServiceEnabled": setting.Effective})
}
