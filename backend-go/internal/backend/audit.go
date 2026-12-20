package backend

import (
	"context"
	"regexp"
	"time"
)

var auditFields = map[string][]string{
	"agent.capacity.settings":        {"previousLimit", "limit", "revision"},
	"account.update":                 {"role", "status"},
	"account.invite":                 {},
	"account.smtp.update":            {"hasPassword"},
	"account.smtp.test":              {},
	"model_config.publish":           {"versionId", "previousVersionId"},
	"model_config.rollback":          {"versionId", "previousVersionId", "targetVersionId"},
	"model_config.test":              {"providerId", "modelId", "latencyMs", "errorCode"},
	"model_config.credential_update": {"providerId", "hasApiKey", "errorCode"},
	"announcement.publish":           {"startsAt", "endsAt"},
	"announcement.withdraw":          {},
	"conversation.share.settings":    {"enabled", "baseUrl", "generation"},
	"conversation.share.create":      {"conversationId", "messageCount", "fileCount"},
	"conversation.share.revoke":      {"conversationId"},
	"billing.price_sync.source":      {"catalogProvider", "catalogModel"},
	"billing.price_sync.settings":    {"automatic", "hours"},
	"billing.wallet.adjust":          {"type", "amount", "entryId"},
	"billing.redemption.create":      {"amount", "quantity"},
	"billing.redemption.disable":     {"codeIds", "disabled"},
}

var auditID = regexp.MustCompile(`^[A-Za-z0-9_.:/-]{1,256}$`)

func audit(ctx context.Context, db database, actor, requestID, action, target, result string, fields object, reason *string) error {
	changes := object{}
	for _, key := range auditFields[action] {
		value, found := fields[key]
		if !found {
			continue
		}
		if oneOf(key, "versionId", "previousVersionId", "targetVersionId", "providerId", "modelId") &&
			value != nil && !auditID.MatchString(textValue(value)) {
			continue
		}
		changes[key] = value
	}
	_, err := db.Exec(ctx, `INSERT INTO admin_audit_events (actor_id, action, target_id, result, request_id, changes, reason)
		VALUES ($1, $2, $3, $4, $5, $6, $7)`, actor, action, target, result, requestID, changes, reason)
	return err
}

func (s *Service) listAudit(r *request) error {
	actor, action, target := r.query("actorId"), r.query("action"), r.query("targetId")
	for _, value := range []*string{actor, action, target} {
		if value != nil && !validText(*value, 1024) {
			return invalid("Invalid audit filter")
		}
	}
	parseDate := func(value *string) (*time.Time, error) {
		if value == nil {
			return nil, nil
		}
		t, err := time.Parse(time.RFC3339Nano, *value)
		if err != nil {
			return nil, invalid("Invalid audit date")
		}
		t = t.Truncate(time.Millisecond)
		return &t, nil
	}
	from, err := parseDate(r.query("from"))
	if err != nil {
		return err
	}
	to, err := parseDate(r.query("to"))
	if err != nil {
		return err
	}
	if from != nil && to != nil && !from.Before(*to) {
		return invalid("Invalid date range")
	}
	var after *time.Time
	var afterID int64
	if cursor := r.query("cursor"); cursor != nil {
		var pair []string
		if !decodeCursor(*cursor, 8192, &pair) || len(pair) != 2 {
			return invalid("Invalid cursor")
		}
		id, ok := positiveID(pair[1])
		after, err = parseDate(&pair[0])
		if err != nil || !ok {
			return invalid("Invalid cursor")
		}
		afterID = id
	}
	limit, ok := pageLimit(r.query("limit"), 25, 3, true)
	if !ok {
		return invalid("Limit must be between 1 and 100")
	}
	items, err := queryRows(r.Context(), s.db, `SELECT id::text, actor_id, action, target_id, created_at, result, request_id, changes, reason
		FROM admin_audit_events
		WHERE ($1::text IS NULL OR actor_id = $1) AND ($2::text IS NULL OR action = $2)
		AND ($3::text IS NULL OR target_id = $3) AND ($4::timestamptz IS NULL OR created_at >= $4)
		AND ($5::timestamptz IS NULL OR created_at < $5)
		AND ($6::timestamptz IS NULL OR (created_at, admin_audit_events.id) < ($6, $7::bigint))
		ORDER BY created_at DESC, admin_audit_events.id DESC LIMIT $8`, func(row rowScanner) (object, error) {
		var id, actor, action, target, result, requestID string
		var created time.Time
		var reason *string
		var changes object
		err := row.Scan(&id, &actor, &action, &target, &created, &result, &requestID, &changes, &reason)
		return object{"id": id, "actorId": actor, "action": action, "targetId": target, "createdAt": isoTime(created),
			"result": result, "requestId": requestID, "changes": changes, "reason": reason}, err
	}, actor, action, target, from, to, after, afterID, limit+1)
	if err != nil {
		return err
	}
	return r.json(200, page(items, limit, func(a object) string { return encodeCursor([]any{a["createdAt"], a["id"]}) }))
}
