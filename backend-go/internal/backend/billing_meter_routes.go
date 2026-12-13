package backend

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"time"

	"github.com/jackc/pgx/v5"
)

var billingAttemptRejected = problem(409, "BILLING_ATTEMPT_REJECTED", "该次计费调用无法启动")

func (s *Service) meteringRoutes(handle func(string, string, endpoint)) {
	token := os.Getenv("BILLING_METERING_TOKEN")
	if token == "" {
		return
	}
	digest := sha256.Sum256([]byte("Bearer " + token))
	protect := func(next endpoint) endpoint {
		return func(r *request) error {
			candidate := sha256.Sum256([]byte(r.Request.Header.Get("Authorization")))
			if subtle.ConstantTimeCompare(candidate[:], digest[:]) != 1 {
				return unauthenticated
			}
			if !uuidPattern.MatchString(r.param("id")) {
				return notFound
			}
			return next(r)
		}
	}
	const route = "/internal/v1/billing/attempts/{id}"
	handle(http.MethodGet, route, protect(s.getBillingAttempt))
	handle(http.MethodPost, route+"/start", protect(s.startBillingAttempt))
	handle(http.MethodPut, route+"/usage", protect(s.receiveBillingUsage))
}

func (s *Service) getBillingAttempt(r *request) error {
	var state string
	var deadline *time.Time
	err := s.db.QueryRow(r.Context(), "SELECT state,start_deadline FROM billing_requests WHERE id=$1", r.param("id")).Scan(&state, &deadline)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	return r.json(200, object{"state": state, "startBy": deadline})
}

func (s *Service) startBillingAttempt(r *request) error {
	payload, err := billingBody(r, "modelVersion", "modelId", "providerId", "upstreamModel")
	if err != nil {
		return err
	}
	ctx := r.Context()
	deadline, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (time.Time, error) {
		var deadline time.Time
		var state string
		id := r.param("id")
		err := tx.QueryRow(ctx, `SELECT state,COALESCE(start_deadline,'1970-01-01T00:00:00Z') FROM billing_requests
			WHERE id=$1 AND model_version::text=$2 AND model_id=$3 AND provider_id=$4 AND upstream_model=$5 FOR UPDATE`,
			id, textValue(payload["modelVersion"]), textValue(payload["modelId"]), textValue(payload["providerId"]), textValue(payload["upstreamModel"])).
			Scan(&state, &deadline)
		if errors.Is(err, pgx.ErrNoRows) || err == nil && state != "reserved" {
			return time.Time{}, billingAttemptRejected
		}
		if err != nil {
			return time.Time{}, err
		}
		tag, err := tx.Exec(ctx, `UPDATE billing_requests SET state='waiting',started_at=clock_timestamp(),next_check=delivery_deadline
			WHERE id=$1 AND clock_timestamp()<start_deadline
			AND NOT EXISTS(SELECT 1 FROM billing_delivery_facts WHERE request_id=$1)`, id)
		if err == nil && tag.RowsAffected() != 1 {
			return time.Time{}, billingAttemptRejected
		}
		return deadline, err
	})
	if err != nil {
		return err
	}
	return r.json(200, object{"startBy": deadline})
}

func (s *Service) receiveBillingUsage(r *request) error {
	_, err := billingBody(r, "status", "final", "inputTokens", "outputTokens", "cacheHitTokens", "cacheWriteTokens")
	if err != nil {
		return err
	}
	var usage meteredUsage
	if json.Unmarshal(r.rawBody, &usage) != nil || !oneOf(usage.Status, "completed", "failed", "timeout", "cancelled") {
		return modelInvalid
	}
	for _, count := range []*int{usage.Input, usage.CacheRead, usage.CacheWrite, usage.Output} {
		if count != nil && (*count < 0 || *count > maxBillingTokens) {
			return modelInvalid
		}
	}
	ctx := r.Context()
	conflict, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		id := r.param("id")
		var started *time.Time
		if err := tx.QueryRow(ctx, "SELECT started_at FROM billing_requests WHERE id=$1 FOR UPDATE", id).Scan(&started); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return false, notFound
			}
			return false, err
		}
		if started == nil {
			return false, billingAttemptRejected
		}
		var equal bool
		err := tx.QueryRow(ctx, "SELECT payload=$2::jsonb FROM billing_usage_events WHERE request_id=$1", id, usage).Scan(&equal)
		if err == nil {
			if !equal {
				_, err = tx.Exec(ctx, `INSERT INTO billing_usage_conflicts(request_id,last_seen_at)
					VALUES($1,clock_timestamp()) ON CONFLICT(request_id) DO UPDATE
					SET last_seen_at=EXCLUDED.last_seen_at,occurrences=billing_usage_conflicts.occurrences+1`, id)
			}
			return !equal, err
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return false, err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO billing_usage_events(request_id,payload,received_at)
			VALUES($1,$2,clock_timestamp())`, id, usage); err != nil {
			return false, err
		}
		_, err = tx.Exec(ctx, `UPDATE billing_requests SET next_check=clock_timestamp()
			WHERE id=$1 AND state NOT IN ('charged','waived')`, id)
		return false, err
	})
	if err != nil {
		return err
	}
	if conflict {
		return billingConflict
	}
	r.WriteHeader(http.StatusNoContent)
	return nil
}
