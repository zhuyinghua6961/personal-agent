package backend

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var webSnapshotMissing = problem(404, "WEB_SNAPSHOT_NOT_FOUND", "网页资料不存在。")

const snapshotMetadata = "s.id,s.url,s.title,s.kind,s.clipped,s.fetched_at,s.step_key,COALESCE(s.capture_method,'')"

type snapshotPassage struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

type webSubmission struct {
	source webEvidence
	ranges []snapshotPassage
}

func (s webEvidence) reference() object {
	reference := object{"url": s.URL, "title": s.Title, "stepKey": s.StepKey, "kind": s.Kind, "clipped": s.Clipped}
	if s.CaptureMethod != "" {
		reference["captureMethod"] = s.CaptureMethod
	}
	if s.SnapshotID != "" {
		reference["snapshotId"] = s.SnapshotID
		reference["fetchedAt"] = s.FetchedAt
	}
	return reference
}

func readWebSnapshot(row rowScanner) (webEvidence, error) {
	var source webEvidence
	err := row.Scan(&source.SnapshotID, &source.URL, &source.Title, &source.Kind, &source.Clipped, &source.FetchedAt, &source.StepKey, &source.CaptureMethod, &source.Text)
	return source, err
}

// A terminal tool step and its snapshots commit together. Replaying a completed
// step leaves the original payload and version IDs intact.
func (h *turnHarness) saveWebStep(ctx context.Context, step executionStep, call harnessCall, summary string, details object, sources []builtinSource) ([]webEvidence, error) {
	return transaction(ctx, h.db, pgx.TxOptions{}, func(tx pgx.Tx) ([]webEvidence, error) {
		active, err := lockGenerating(ctx, tx, h.turn)
		if err != nil {
			return nil, err
		}
		if !active {
			return nil, generationInterrupted
		}
		var status string
		if err := tx.QueryRow(ctx, `SELECT status FROM conversation_turn_steps WHERE turn_id=$1 AND step_key=$2`,
			h.turn.TurnID, step.key).Scan(&status); err != nil {
			return nil, err
		}
		if status != "running" {
			return queryRows(ctx, tx, `SELECT `+snapshotMetadata+`,s.content
				FROM conversation_web_snapshots s WHERE s.turn_id=$1 AND s.step_key=$2 ORDER BY s.fetched_at,s.id`,
				readWebSnapshot, h.turn.TurnID, step.key)
		}

		saved, items, err := saveWebSources(ctx, tx, h.turn, step, call.Status == "completed", sources)
		if err != nil {
			return nil, err
		}
		if len(items) > 0 {
			details["sources"] = items
		}
		return saved, writeStep(ctx, tx, h.turn, step, call.Status, summary, call.ErrorCode, details)
	})
}

// The caller holds the turn lease and has created the source step.
func saveWebSources(ctx context.Context, tx pgx.Tx, t *turn, step executionStep, completed bool, sources []builtinSource) ([]webEvidence, []object, error) {
	var saved []webEvidence
	items := make([]object, 0, len(sources))
	kind, captureMethod := "search_summary", ""
	if step.kind == browserStepKind {
		captureMethod = "desktop_browser"
	}
	if oneOf(step.kind, string(webFetch), browserStepKind) {
		kind = "page_body"
	}
	fetchedAt := time.Now().UTC().Truncate(time.Microsecond)
	for _, source := range sources {
		item := object{"url": source.URL, "title": source.Title, "hasText": false}
		if trim(source.Text) != "" && (kind == "search_summary" || completed) {
			source.Text = strings.ReplaceAll(source.Text, "\x00", "\uFFFD")
			source.Title = strings.ReplaceAll(source.Title, "\x00", "\uFFFD")
			snapshot := webEvidence{builtinSource: source, Kind: kind, CaptureMethod: captureMethod, Clipped: source.Clipped,
				StepKey: step.key, SnapshotID: uuid.NewString(), FetchedAt: &fetchedAt}
			_, err := tx.Exec(ctx, `INSERT INTO conversation_web_snapshots
				(id,conversation_id,turn_id,step_key,url,title,kind,content,clipped,fetched_at,capture_method)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULLIF($11,''))`,
				snapshot.SnapshotID, t.conversationID, t.TurnID, step.key,
				source.URL, source.Title, kind, source.Text, source.Clipped, fetchedAt, captureMethod)
			if err != nil {
				return nil, nil, err
			}
			item = snapshot.reference()
			item["hasText"] = true
			saved = append(saved, snapshot)
		}
		items = append(items, item)
	}
	return saved, items, nil
}

func (s *Service) getWebSnapshot(r *request) error {
	conversation, id, turn := r.param("id"), r.param("snapshotID"), r.query("turn")
	if !uuidPattern.MatchString(conversation) || !uuidPattern.MatchString(id) || (turn != nil && !uuidPattern.MatchString(*turn)) {
		return webSnapshotMissing
	}
	var source webEvidence
	var submitted json.RawMessage
	err := s.db.QueryRow(r.Context(), `SELECT `+snapshotMetadata+`,s.content,w.passages
		FROM conversation_web_snapshots s JOIN conversations c ON c.id=s.conversation_id
		LEFT JOIN conversation_web_submissions w ON w.conversation_id=c.id AND w.snapshot_id=s.id AND w.turn_id=$4
		WHERE c.id=$1 AND s.id=$2 AND c.account_id=$3
		AND c.local_device_id IS NOT DISTINCT FROM NULLIF($5,'')::uuid`, conversation, id, r.account.ID, turn, localDevice(r.Context())).
		Scan(&source.SnapshotID, &source.URL, &source.Title, &source.Kind, &source.Clipped, &source.FetchedAt, &source.StepKey, &source.CaptureMethod, &source.Text, &submitted)
	if errors.Is(err, pgx.ErrNoRows) {
		return webSnapshotMissing
	}
	if err != nil {
		return err
	}
	result := source.reference()
	result["text"] = source.Text
	if len(submitted) > 0 {
		var ranges []snapshotPassage
		if err := json.Unmarshal(submitted, &ranges); err != nil {
			return err
		}
		if len(ranges) == 1 && ranges[0] == (snapshotPassage{0, len(source.Text)}) {
			result["submittedInFull"] = true
		} else {
			excerpts := make([]string, 0, len(ranges))
			for _, span := range ranges {
				if span.Start < 0 || span.End > len(source.Text) || span.Start >= span.End {
					return errors.New("invalid web submission passage")
				}
				excerpts = append(excerpts, source.Text[span.Start:span.End])
			}
			result["submittedExcerpts"] = excerpts
		}
	}
	r.ResponseWriter.Header().Set("Cache-Control", "private, no-store")
	return r.json(200, result)
}

func (e turnExecution) addSnapshotCandidates(ctx context.Context, links []intentLink, position int64) ([]intentLink, error) {
	candidates, err := queryRows(ctx, e.db, `WITH versions AS (
		SELECT s.id,s.url,s.title,s.kind,s.fetched_at,
			row_number() OVER (PARTITION BY s.url ORDER BY s.kind,s.fetched_at DESC,s.id) AS version_rank,
			CASE WHEN s.kind='search_summary' THEN left(s.content,360) ELSE '' END AS summary
		FROM conversation_web_snapshots s
		JOIN conversation_turns t ON t.id=s.turn_id
		JOIN conversation_messages m ON m.id=t.user_message_id
		WHERE s.conversation_id=$1 AND m.position<$2
	), usage AS (
		SELECT w.snapshot_id,max(t.queued_at) AS last_used
		FROM conversation_web_submissions w
		JOIN conversation_web_snapshots s ON s.id=w.snapshot_id
		JOIN conversation_turns t ON t.id=w.turn_id AND t.status='completed'
		JOIN conversation_messages m ON m.id=t.user_message_id
		WHERE w.conversation_id=$1 AND m.position<$2 GROUP BY w.snapshot_id
	)
	SELECT v.id,v.url,left(v.title,240),v.kind,v.fetched_at,v.summary,u.last_used
	FROM versions v LEFT JOIN usage u ON u.snapshot_id=v.id
	WHERE v.version_rank=1 OR (v.version_rank=2 AND v.kind='page_body')
	ORDER BY v.version_rank,greatest(v.fetched_at,u.last_used) DESC,v.url LIMIT 12`, func(row rowScanner) (intentLink, error) {
		var candidate intentLink
		var fetchedAt time.Time
		var lastUsed *time.Time
		err := row.Scan(&candidate.SnapshotID, &candidate.URL, &candidate.SnapshotTitle, &candidate.SnapshotKind, &fetchedAt, &candidate.SnapshotSummary, &lastUsed)
		candidate.SnapshotDate = fetchedAt.UTC().Format(time.RFC3339Nano)
		if lastUsed != nil {
			candidate.LastUsedDate = lastUsed.UTC().Format(time.RFC3339Nano)
		}
		return candidate, err
	}, e.turn.conversationID, position)
	if err != nil {
		return nil, err
	}
	history := links
	links = make([]intentLink, 0, 12)
	for _, candidate := range history {
		if candidate.Current {
			links = append(links, candidate)
		}
	}
	for _, candidate := range candidates {
		matched := false
		for i, link := range links {
			if link.SnapshotID == "" && searchEvidenceURL(link.URL) == candidate.URL {
				candidate.ID, candidate.Current, candidate.Label = link.ID, link.Current, link.Label
				links[i] = candidate
				matched = true
				break
			}
		}
		if matched || len(links) == 12 {
			continue
		}
		label, _, _ := strings.Cut(candidate.URL, "?")
		runes := []rune(label)
		candidate.Label = string(runes[:min(256, len(runes))])
		candidate.ID = len(links) + 1
		links = append(links, candidate)
	}
	for _, link := range history {
		if link.Current || len(links) == 12 {
			continue
		}
		found := false
		for _, candidate := range links {
			if candidate.URL == link.URL {
				found = true
				break
			}
		}
		if !found {
			link.ID = len(links) + 1
			links = append(links, link)
		}
	}
	return links, nil
}
