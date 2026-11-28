package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type invitationBridge struct {
	base, token string
	client      http.Client
}

func newInvitationBridge() (invitationBridge, error) {
	raw, err := required("INVITATION_BRIDGE_URL")
	if err != nil {
		return invitationBridge{}, err
	}
	u, err := trustedURL(raw, "127.0.0.1")
	if err != nil || u.RawQuery != "" || u.ForceQuery {
		return invitationBridge{}, fmt.Errorf("invalid invitation bridge URL")
	}
	token, err := required("INVITATION_BRIDGE_TOKEN")
	return invitationBridge{strings.TrimRight(u.String(), "/"), token, http.Client{
		CheckRedirect: noRedirect, Timeout: 10 * time.Second,
	}}, err
}

func (b *invitationBridge) call(ctx context.Context, method, suffix string, body object) (object, error) {
	var data []byte
	if body != nil {
		data, _ = marshalJSON(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, b.base+"/invitations"+suffix, bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+b.token)
	req.Header.Set("Content-Type", "application/json")
	res, err := b.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil, fmt.Errorf("invitation bridge returned HTTP %d", res.StatusCode)
	}
	var out object
	if json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&out) != nil || out == nil {
		return nil, fmt.Errorf("invalid invitation bridge response")
	}
	return out, nil
}

func (b *invitationBridge) process(ctx context.Context, db *pgxpool.Pool) error {
	lease := uuid.NewString()
	var id, email, status string
	var expires time.Time
	var providerID *string
	err := db.QueryRow(ctx, `WITH due AS (
		SELECT id FROM account_invitations WHERE status IN ('pending', 'sent') AND next_attempt_at <= now()
		AND (lease_expires_at IS NULL OR lease_expires_at <= now())
		ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
	)
	UPDATE account_invitations i SET lease_token = $1, lease_expires_at = now() + interval '1 minute'
	FROM due WHERE i.id = due.id RETURNING i.id, i.email, i.status, i.expires_at, i.provider_invitation_id`, lease).
		Scan(&id, &email, &status, &expires, &providerID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	switch {
	case status == "sent" && providerID != nil && *providerID != "":
		var result object
		result, err = b.call(ctx, "GET", "/"+url.PathEscape(*providerID), nil)
		if err == nil {
			status = textValue(result["status"])
			if !oneOf(status, "sent", "accepted", "expired", "failed") {
				err = fmt.Errorf("invalid invitation bridge status")
			} else if status == "sent" && !expires.After(time.Now()) {
				status = "expired"
			}
		}
	case !expires.After(time.Now()):
		status = "expired"
	default:
		var result object
		result, err = b.call(ctx, "POST", "", object{"invitationId": id, "email": email, "expiresAt": isoTime(expires)})
		if err == nil {
			status = textValue(result["status"])
			provider := textValue(result["providerInvitationId"])
			switch {
			case status == "sent" && trim(provider) != "":
				providerID = &provider
			case status == "failed":
			default:
				err = fmt.Errorf("invalid invitation bridge send result")
			}
		}
	}
	saveCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err != nil {
		_, releaseErr := db.Exec(saveCtx, `UPDATE account_invitations SET lease_token = NULL, lease_expires_at = NULL,
			next_attempt_at = now() + interval '30 seconds' WHERE id = $1 AND lease_token = $2`, id, lease)
		return errors.Join(err, releaseErr)
	}
	_, err = db.Exec(saveCtx, `UPDATE account_invitations SET status = $3, provider_invitation_id = $4,
		lease_token = NULL, lease_expires_at = NULL, next_attempt_at = now() + interval '5 seconds'
		WHERE id = $1 AND lease_token = $2`, id, lease, status, providerID)
	return err
}

func RunInvitationWorker(ctx context.Context, db *pgxpool.Pool) error {
	bridge, err := newInvitationBridge()
	if err != nil {
		return err
	}
	if _, err := db.Exec(ctx, "SELECT 1 FROM account_invitations LIMIT 0"); err != nil {
		return err
	}
	log.Print("Invitation worker started")
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for ctx.Err() == nil {
		// Let a claimed invitation finish during graceful shutdown.
		if err := bridge.process(context.WithoutCancel(ctx), db); err != nil {
			log.Printf("invitation worker tick failed (%T)", err)
		}
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
	return nil
}
