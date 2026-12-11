package backend

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

const (
	maxShareMessages      = 500
	maxShareFiles         = 20
	maxShareSnapshot      = 2 << 20
	maxActiveShares       = 50
	maxRetainedShares     = 200
	maxRetainedShareBytes = 32 << 20
	shareProofLifetime    = 10 * time.Minute
)

var (
	shareInvalid     = problem(400, "INVALID_SHARE_SELECTION", "请选择当前会话中的消息和文件。")
	shareChanged     = problem(409, "SHARE_PREVIEW_CHANGED", "预览已过期或内容已变化，请重新预览。")
	shareUnavailable = problem(409, "SHARING_DISABLED", "会话分享当前未启用。")
	shareMissing     = problem(404, "SHARE_NOT_FOUND", "此分享已不可用。")
	shareTooLarge    = problem(413, "SHARE_TOO_LARGE", "分享内容过多，请缩小消息或文件范围。")
)

type shareSelection struct {
	Title      string   `json:"title"`
	MessageIDs []string `json:"messageIds"`
	FileIDs    []string `json:"fileIds"`
	Days       int      `json:"days"`
	Proof      string   `json:"previewProof,omitempty"`
	Key        string   `json:"idempotencyKey,omitempty"`
}

type sharedMessage struct {
	Role string `json:"role"`
	HTML string `json:"html"`
}

type sharedFile struct {
	Position int    `json:"index"`
	Name     string `json:"name"`
	Size     int64  `json:"size"`
}

type sharedContent struct {
	Title    string          `json:"title"`
	Messages []sharedMessage `json:"messages"`
	Files    []sharedFile    `json:"files"`
}

func readShareSelection(r *request, creating bool) (shareSelection, error) {
	var input shareSelection
	_, err := r.body(64<<10, true, shareInvalid, conversationTooLarge)
	if err != nil {
		return input, err
	}
	decoder := json.NewDecoder(bytes.NewReader(r.rawBody))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || !wellFormedField(r.rawBody, "title") {
		return input, shareInvalid
	}
	input.Title = strings.TrimSpace(input.Title)
	if input.Title == "" || utf8.RuneCountInString(input.Title) > 200 || strings.ContainsAny(input.Title, "\x00\r\n") ||
		(input.Days != 1 && input.Days != 7 && input.Days != 30) || len(input.MessageIDs) == 0 {
		return input, shareInvalid
	}
	if len(input.MessageIDs) > maxShareMessages || len(input.FileIDs) > maxShareFiles {
		return input, shareTooLarge
	}
	for _, ids := range [][]string{input.MessageIDs, input.FileIDs} {
		for i, id := range ids {
			id = strings.ToLower(id)
			if !uuidPattern.MatchString(id) {
				return input, shareInvalid
			}
			ids[i] = id
		}
		slices.Sort(ids)
	}
	input.MessageIDs = slices.Compact(input.MessageIDs)
	input.FileIDs = slices.Compact(input.FileIDs)
	if creating && (!uuidPattern.MatchString(input.Key) || len(input.Proof) > 128) {
		return input, shareInvalid
	}
	if !creating && (input.Proof != "" || input.Key != "") {
		return input, shareInvalid
	}
	return input, nil
}

func (input shareSelection) fingerprint(conversationID string) [32]byte {
	input.Key, input.Proof = "", ""
	encoded, _ := json.Marshal([]any{conversationID, input})
	return sha256.Sum256(encoded)
}

func (s *Service) signShare(purpose string, values ...any) []byte {
	mac := hmac.New(sha256.New, s.sharing.key)
	message, _ := json.Marshal([]any{1, purpose, values})
	_, _ = mac.Write(message)
	return mac.Sum(nil)
}

func (s *Service) previewSignature(accountID string, settingsGeneration, accountGeneration, deadline int64,
	inputHash [32]byte, content sharedContent) string {
	body, _ := json.Marshal(content)
	mac := s.signShare("preview", accountID, settingsGeneration, accountGeneration, deadline, inputHash, sha256.Sum256(body))
	return strconv.FormatInt(deadline, 10) + "." + base64.RawURLEncoding.EncodeToString(mac)
}

func (s *Service) matchesSharePreview(proof, accountID string, settingsGeneration, accountGeneration int64,
	inputHash [32]byte, content sharedContent) bool {
	deadlineText, _, ok := strings.Cut(proof, ".")
	deadline, err := strconv.ParseInt(deadlineText, 10, 64)
	return ok && err == nil && time.Now().Unix() < deadline && hmac.Equal([]byte(proof),
		[]byte(s.previewSignature(accountID, settingsGeneration, accountGeneration, deadline, inputHash, content)))
}

const shareTimelineQuery = `WITH selected AS (
	SELECT m.role,m.content,m.position
	FROM conversation_messages m JOIN conversation_turns t ON t.id=m.turn_id
	WHERE m.conversation_id=$1 AND m.id=ANY($2::uuid[])
	  AND (m.role='user' OR (m.role='assistant' AND t.status='completed' AND btrim(m.content) <> ''))
	UNION ALL
	SELECT a.role,a.content,d.position
	FROM task_run_deliveries d JOIN scheduled_task_runs r ON r.id=d.run_id
	JOIN conversation_turns t ON t.id=r.turn_id AND t.status='completed'
	JOIN conversation_messages a ON a.id=t.assistant_message_id
	JOIN conversations source ON source.id=a.conversation_id AND source.account_id=$3
	WHERE d.destination_id=$1 AND d.status='delivered' AND a.id=ANY($2::uuid[]) AND btrim(a.content) <> ''
)
SELECT role,CASE WHEN sum(octet_length(content)) OVER () <= $4 THEN content END
FROM selected ORDER BY position`

func (s *Service) projectShare(ctx context.Context, db database, accountID, conversationID string,
	input shareSelection, lock bool) (sharedContent, []string, error) {
	content := sharedContent{Title: input.Title, Files: []sharedFile{}}
	remainingCells := maxShareTableCells
	messages, err := queryRows(ctx, db, shareTimelineQuery, func(row rowScanner) (sharedMessage, error) {
		var message sharedMessage
		var source *string
		if err := row.Scan(&message.Role, &source); err != nil {
			return message, err
		}
		if source == nil {
			return message, shareTooLarge
		}
		rendered, err := renderSharedMarkdown(*source, &remainingCells)
		message.HTML = rendered
		return message, err
	}, conversationID, input.MessageIDs, accountID, maxShareSnapshot)
	if err != nil {
		return content, nil, err
	}
	content.Messages = messages
	if len(messages) != len(input.MessageIDs) {
		return content, nil, shareInvalid
	}
	snapshot, err := json.Marshal(messages)
	if err != nil {
		return content, nil, err
	}
	if len(snapshot) > maxShareSnapshot {
		return content, nil, shareTooLarge
	}
	query := `SELECT f.object_id,o.filename,o.size_bytes
	FROM conversation_files f JOIN stored_objects o ON o.id=f.object_id
	WHERE f.conversation_id=$1 AND f.object_id=ANY($2::uuid[]) ORDER BY f.created_at,f.object_id`
	if lock {
		query += " FOR KEY SHARE OF f"
	}
	fileIDs := make([]string, 0, len(input.FileIDs))
	content.Files, err = queryRows(ctx, db, query, func(row rowScanner) (sharedFile, error) {
		file := sharedFile{Position: len(fileIDs) + 1}
		var id string
		if err := row.Scan(&id, &file.Name, &file.Size); err != nil {
			return file, err
		}
		if file.Size > maxFileBytes {
			return file, shareTooLarge
		}
		fileIDs = append(fileIDs, id)
		return file, nil
	}, conversationID, input.FileIDs)
	if err != nil {
		return content, nil, err
	}
	if len(fileIDs) != len(input.FileIDs) {
		return content, nil, shareInvalid
	}
	return content, fileIDs, nil
}

func (s *Service) previewConversationShare(r *request) error {
	input, err := readShareSelection(r, false)
	if err != nil {
		return err
	}
	ctx, id := r.Context(), r.param("id")
	if !uuidPattern.MatchString(id) {
		return conversationMissing
	}
	accountID := r.account.ID
	out, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (object, error) {
		settings, err := s.shareSettings(ctx, tx, "")
		if err != nil {
			return nil, err
		}
		if !s.sharingEnabled(settings) {
			return nil, shareUnavailable
		}
		if _, err := ownedConversation(ctx, tx, accountID, id, false); err != nil {
			return nil, err
		}
		var generation int64
		err = tx.QueryRow(ctx, "SELECT share_generation FROM accounts WHERE id=$1 AND status='active'", accountID).Scan(&generation)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, forbidden
		}
		if err != nil {
			return nil, err
		}
		content, _, err := s.projectShare(ctx, tx, accountID, id, input, false)
		if err != nil {
			return nil, err
		}
		deadline := time.Now().Add(shareProofLifetime).Unix()
		return object{"content": content, "previewProof": s.previewSignature(accountID, settings.Generation,
			generation, deadline, input.fingerprint(id), content)}, nil
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, out)
}
