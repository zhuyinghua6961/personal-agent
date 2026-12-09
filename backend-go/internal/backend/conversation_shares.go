package backend

import (
	"context"
	"crypto/hmac"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const publicSharePath = "/v1/public/conversation-share"

var publicShareFilePath = regexp.MustCompile(`^/v1/public/conversation-share/files/[1-9][0-9]?$`)

func publicConversationShareRoute(method, path string) bool {
	return method == http.MethodGet && (path == publicSharePath || publicShareFilePath.MatchString(path))
}

func (s *Service) conversationShareRoutes(handle func(string, string, endpoint)) {
	admin := "/v1/admin/conversation-share-settings"
	handle("GET", admin, ownerOnly(s.getConversationShareSettings))
	handle("PUT", admin, ownerOnly(s.updateConversationShareSettings))
	handle("GET", "/v1/conversation-share-capabilities", s.conversationShareCapabilities)
	root := "/v1/conversations/{id}/shares"
	handle("POST", root+"/preview", s.limitShareRequests(s.previewConversationShare))
	handle("POST", root, s.limitShareRequests(s.createConversationShare))
	handle("GET", root, s.listConversationShares)
	handle("DELETE", root+"/{shareID}", s.revokeConversationShare)
	handle("GET", publicSharePath, s.readPublicConversationShare)
	handle("GET", publicSharePath+"/files/{index}", s.downloadPublicConversationShareFile)
}

func (s *Service) limitShareRequests(next endpoint) endpoint {
	return func(r *request) error {
		if err := s.auth.limit(r, "conversation-share", r.account.ID, 60, 30); err != nil {
			if errors.Is(err, loginLimited) {
				return problem(429, "SHARE_RATE_LIMITED", "分享操作过于频繁，请稍后重试。")
			}
			return err
		}
		return next(r)
	}
}

func (s *Service) conversationShareCapabilities(r *request) error {
	settings, err := s.shareSettings(r.Context(), s.db, "")
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, object{"enabled": s.sharingEnabled(settings),
		"maxMessages": maxShareMessages, "maxFiles": maxShareFiles})
}

const shareState = `CASE
	WHEN sh.revoked_at IS NOT NULL THEN 'revoked'
	WHEN sh.expires_at<=statement_timestamp() THEN 'expired'
	WHEN NOT cfg.enabled OR cfg.generation<>sh.settings_generation OR a.share_generation<>sh.account_generation
		OR a.status<>'active' THEN 'disabled'
	ELSE 'active' END`

const shareSummarySQL = `sh.id,sh.title,sh.created_at,sh.expires_at,sh.settings_generation,sh.account_generation,
	jsonb_array_length(sh.messages),(SELECT count(*) FROM conversation_share_files sf WHERE sf.share_id=sh.id),
	` + shareState + `,cfg.base_url`

type shareSummary struct {
	ID           string    `json:"id"`
	Title        string    `json:"title"`
	CreatedAt    time.Time `json:"createdAt"`
	ExpiresAt    time.Time `json:"expiresAt"`
	MessageCount int       `json:"messageCount"`
	FileCount    int       `json:"fileCount"`
	Status       string    `json:"status"`
	URL          string    `json:"url,omitempty"`
}

func (s *Service) scanShareSummary(row rowScanner, extra ...any) (shareSummary, error) {
	var out shareSummary
	var settingsGeneration, accountGeneration int64
	var origin string
	destinations := []any{&out.ID, &out.Title, &out.CreatedAt, &out.ExpiresAt, &settingsGeneration,
		&accountGeneration, &out.MessageCount, &out.FileCount, &out.Status, &origin}
	if err := row.Scan(append(destinations, extra...)...); err != nil {
		return out, err
	}
	_, allowed := s.sharing.origins[origin]
	if out.Status == "active" {
		if !allowed || len(s.sharing.key) != 32 {
			out.Status = "disabled"
		} else {
			out.URL = origin + "/s#" + out.ID + "." +
				base64.RawURLEncoding.EncodeToString(s.signShare("link", out.ID, settingsGeneration, accountGeneration))
		}
	}
	return out, nil
}

const shareSummaryFrom = ` FROM conversation_shares sh JOIN accounts a ON a.id=sh.account_id
	CROSS JOIN conversation_share_settings cfg WHERE cfg.singleton `

func (s *Service) createConversationShare(r *request) error {
	input, err := readShareSelection(r, true)
	if err != nil {
		return err
	}
	ctx, id, accountID := r.Context(), r.param("id"), r.account.ID
	if !uuidPattern.MatchString(id) {
		return conversationMissing
	}
	fingerprint := input.fingerprint(id)
	status := http.StatusOK
	out, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (shareSummary, error) {
		var empty shareSummary
		var accountGeneration int64
		err := tx.QueryRow(ctx, "SELECT share_generation FROM accounts WHERE id=$1 AND status='active' FOR UPDATE",
			accountID).Scan(&accountGeneration)
		if errors.Is(err, pgx.ErrNoRows) {
			return empty, forbidden
		}
		if err != nil {
			return empty, err
		}
		settings, err := s.shareSettings(ctx, tx, " FOR SHARE")
		if err != nil {
			return empty, err
		}
		if _, err := ownedConversation(ctx, tx, accountID, id, true); err != nil {
			return empty, err
		}
		var priorHash []byte
		prior, err := s.scanShareSummary(tx.QueryRow(ctx, "SELECT "+shareSummarySQL+",sh.fingerprint"+shareSummaryFrom+
			"AND sh.account_id=$1 AND sh.idempotency_key=$2", accountID, input.Key), &priorHash)
		if err == nil {
			if !hmac.Equal(priorHash, fingerprint[:]) {
				return empty, problem(409, "SHARE_REQUEST_CONFLICT", "此创建请求已用于其他分享内容。")
			}
			return prior, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return empty, err
		}
		if !s.sharingEnabled(settings) {
			return empty, shareUnavailable
		}
		var retained, active int
		var retainedBytes int64
		err = tx.QueryRow(ctx, `SELECT count(*),count(*) FILTER (WHERE settings_generation=$2
			AND account_generation=$3 AND revoked_at IS NULL AND expires_at>statement_timestamp()),
			COALESCE(sum(snapshot_bytes),0)
			FROM conversation_shares WHERE account_id=$1`, accountID, settings.Generation, accountGeneration).Scan(&retained, &active, &retainedBytes)
		if err != nil {
			return empty, err
		}
		if retained >= maxRetainedShares || retainedBytes >= maxRetainedShareBytes {
			return empty, problem(409, "SHARE_HISTORY_LIMIT_REACHED", "分享记录已达保留上限，请等旧记录清理后再试。")
		}
		if active >= maxActiveShares {
			return empty, problem(409, "SHARE_LIMIT_REACHED", "有效分享已达上限，请先撤销一条。")
		}
		content, fileIDs, err := s.projectShare(ctx, tx, accountID, id, input, true)
		if errors.Is(err, shareInvalid) || errors.Is(err, shareTooLarge) {
			return empty, shareChanged
		}
		if err != nil {
			return empty, err
		}
		if !s.matchesSharePreview(input.Proof, accountID, settings.Generation, accountGeneration, fingerprint, content) {
			return empty, shareChanged
		}
		shareID := uuid.NewString()
		messages, err := json.Marshal(content.Messages)
		if err != nil {
			return empty, err
		}
		if retainedBytes+int64(len(messages)) > maxRetainedShareBytes {
			return empty, problem(409, "SHARE_HISTORY_LIMIT_REACHED", "分享内容已达保留上限，请等旧记录清理后再试。")
		}
		_, err = tx.Exec(ctx, `INSERT INTO conversation_shares
			(id,account_id,conversation_id,settings_generation,account_generation,idempotency_key,fingerprint,title,messages,snapshot_bytes,created_at,expires_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,statement_timestamp(),statement_timestamp()+($11::int * interval '24 hours'))`,
			shareID, accountID, id, settings.Generation, accountGeneration, input.Key, fingerprint[:], content.Title, messages, len(messages), input.Days)
		if err != nil {
			return empty, err
		}
		for i, file := range content.Files {
			_, err = tx.Exec(ctx, `INSERT INTO conversation_share_files (share_id,position,object_id,filename,size_bytes)
				VALUES ($1,$2,$3,$4,$5)`, shareID, file.Position, fileIDs[i], file.Name, file.Size)
			if err != nil {
				return empty, err
			}
		}
		err = audit(ctx, tx, accountID, r.id, "conversation.share.create", shareID, "success",
			object{"conversationId": id, "messageCount": len(content.Messages), "fileCount": len(content.Files)}, nil)
		if err != nil {
			return empty, err
		}
		status = http.StatusCreated
		return s.scanShareSummary(tx.QueryRow(ctx, "SELECT "+shareSummarySQL+shareSummaryFrom+"AND sh.id=$1", shareID))
	})
	if err != nil {
		return err
	}
	return r.json(status, out)
}

func (s *Service) listConversationShares(r *request) error {
	ctx, id := r.Context(), r.param("id")
	if !uuidPattern.MatchString(id) {
		return conversationMissing
	}
	limit, ok := pageLimit(r.query("limit"), 20, 2, false)
	var after []string
	cursor := r.query("cursor")
	if !ok || (cursor != nil && (!decodeCursor(*cursor, 160, &after) || len(after) != 2 || !uuidPattern.MatchString(after[1]))) {
		return shareInvalid
	}
	var afterTime, afterID any
	if len(after) != 0 {
		at, err := time.Parse(time.RFC3339Nano, after[0])
		if err != nil {
			return shareInvalid
		}
		afterTime, afterID = at, after[1]
	}
	items, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) ([]shareSummary, error) {
		if _, err := ownedConversation(ctx, tx, r.account.ID, id, false); err != nil {
			return nil, err
		}
		return queryRows(ctx, tx, "SELECT "+shareSummarySQL+shareSummaryFrom+`AND sh.conversation_id=$1 AND sh.account_id=$2
			AND ($3::timestamptz IS NULL OR (sh.created_at,sh.id)<($3,$4::uuid))
			ORDER BY sh.created_at DESC,sh.id DESC LIMIT $5`, func(row rowScanner) (shareSummary, error) {
			return s.scanShareSummary(row)
		}, id, r.account.ID, afterTime, afterID, limit+1)
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, page(items, limit, func(item shareSummary) string {
		return encodeCursor([]string{item.CreatedAt.Format(time.RFC3339Nano), item.ID})
	}))
}

func (s *Service) revokeConversationShare(r *request) error {
	ctx, id, shareID := r.Context(), r.param("id"), r.param("shareID")
	if !uuidPattern.MatchString(id) || !uuidPattern.MatchString(shareID) {
		return shareMissing
	}
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := ownedConversation(ctx, tx, r.account.ID, id, false); err != nil {
			return err
		}
		var revokedAt *time.Time
		err := tx.QueryRow(ctx, `SELECT revoked_at FROM conversation_shares
			WHERE id=$1 AND conversation_id=$2 AND account_id=$3 FOR UPDATE`, shareID, id, r.account.ID).Scan(&revokedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return shareMissing
		}
		if err != nil || revokedAt != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "UPDATE conversation_shares SET revoked_at=statement_timestamp() WHERE id=$1", shareID); err != nil {
			return err
		}
		return audit(ctx, tx, r.account.ID, r.id, "conversation.share.revoke", shareID, "success", object{"conversationId": id}, nil)
	})
	if err != nil {
		return err
	}
	r.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Service) shareBearer(r *request) (string, []byte, string, error) {
	if r.URL.RawPath != "" || !publicConversationShareRoute(r.Method, r.URL.EscapedPath()) {
		return "", nil, "", shareMissing
	}
	origin := s.auth.requestOrigin(r.Request)
	_, allowed := s.sharing.origins[origin]
	headers := r.Request.Header.Values("Authorization")
	if !allowed || len(s.sharing.key) != 32 || len(headers) != 1 || len(headers[0]) != len("Bearer ")+36+1+base64.RawURLEncoding.EncodedLen(32) ||
		!strings.HasPrefix(headers[0], "Bearer ") || (r.Request.Header.Get("Sec-Fetch-Site") == "cross-site") {
		return "", nil, "", shareMissing
	}
	if supplied := r.Request.Header.Get("Origin"); supplied != "" && supplied != origin {
		return "", nil, "", shareMissing
	}
	id, signature, ok := strings.Cut(strings.TrimPrefix(headers[0], "Bearer "), ".")
	if !ok || !uuidPattern.MatchString(id) {
		return "", nil, "", shareMissing
	}
	mac, err := base64.RawURLEncoding.Strict().DecodeString(signature)
	if err != nil || len(mac) != 32 {
		return "", nil, "", shareMissing
	}
	return id, mac, origin, nil
}

const publicShareFrom = ` FROM conversation_shares sh
	JOIN accounts a ON a.id=sh.account_id AND a.status='active' AND a.share_generation=sh.account_generation
	JOIN conversations c ON c.id=sh.conversation_id AND c.account_id=sh.account_id
	JOIN conversation_share_settings cfg ON cfg.singleton AND cfg.enabled AND cfg.generation=sh.settings_generation AND cfg.base_url=$2 `

const validPublicShare = ` WHERE sh.id=$1 AND sh.revoked_at IS NULL AND sh.expires_at>statement_timestamp()
	AND sh.snapshot_version=1`

func (s *Service) readPublicConversationShare(r *request) error {
	id, mac, origin, err := s.shareBearer(r)
	if err != nil {
		return err
	}
	var content sharedContent
	var messages, files json.RawMessage
	var settingsGeneration, accountGeneration int64
	query := `SELECT sh.title,sh.messages,sh.settings_generation,sh.account_generation,
		COALESCE((SELECT jsonb_agg(jsonb_build_object('index',sf.position,'name',sf.filename,'size',sf.size_bytes) ORDER BY sf.position)
			FROM conversation_share_files sf JOIN conversation_files f ON f.object_id=sf.object_id AND f.conversation_id=c.id
			WHERE sf.share_id=sh.id),'[]'::jsonb)` + publicShareFrom + validPublicShare
	err = s.db.QueryRow(r.Context(), query, id, origin).Scan(&content.Title, &messages, &settingsGeneration, &accountGeneration, &files)
	if errors.Is(err, pgx.ErrNoRows) {
		return shareMissing
	}
	if err != nil {
		return err
	}
	if !hmac.Equal(mac, s.signShare("link", id, settingsGeneration, accountGeneration)) {
		return shareMissing
	}
	if err := json.Unmarshal(messages, &content.Messages); err != nil {
		return err
	}
	if err := json.Unmarshal(files, &content.Files); err != nil {
		return err
	}
	return r.json(http.StatusOK, content)
}

func (s *Service) downloadPublicConversationShareFile(r *request) error {
	id, mac, origin, err := s.shareBearer(r)
	if err != nil {
		return err
	}
	index, _ := strconv.Atoi(r.param("index"))
	if index < 1 || index > maxShareFiles {
		return shareMissing
	}
	var settingsGeneration, accountGeneration int64
	var file storedFile
	query := `SELECT o.object_key,sf.filename,sf.size_bytes,sh.settings_generation,sh.account_generation` + publicShareFrom +
		`JOIN conversation_share_files sf ON sf.share_id=sh.id AND sf.position=$3
		JOIN conversation_files f ON f.object_id=sf.object_id AND f.conversation_id=c.id
		JOIN stored_objects o ON o.id=f.object_id AND o.size_bytes=sf.size_bytes` + validPublicShare
	err = s.db.QueryRow(r.Context(), query, id, origin, index).Scan(&file.key, &file.Name, &file.Size, &settingsGeneration, &accountGeneration)
	if errors.Is(err, pgx.ErrNoRows) {
		return shareMissing
	}
	if err != nil {
		return err
	}
	if !hmac.Equal(mac, s.signShare("link", id, settingsGeneration, accountGeneration)) {
		return shareMissing
	}
	if err := s.serveObject(r, file, false); errors.Is(err, fileMissing) {
		return shareMissing
	} else {
		return err
	}
}

func (s *Service) MaintainConversationShares(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for ctx.Err() == nil {
		batch, cancel := context.WithTimeout(ctx, 10*time.Second)
		_, err := s.db.Exec(batch, `DELETE FROM conversation_shares WHERE id IN (
			SELECT id FROM conversation_shares WHERE least(expires_at, revoked_at)<statement_timestamp()-interval '30 days'
			ORDER BY least(expires_at, revoked_at) LIMIT 200 FOR UPDATE SKIP LOCKED
		)`)
		cancel()
		if err != nil && ctx.Err() == nil {
			log.Printf("conversation share cleanup failed: %T", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
