package backend

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const stepJSON = `jsonb_build_object('id',s.id::text,'stepKey',s.step_key,'kind',s.kind,'status',s.status,'providerId',s.provider_id,'modelId',s.model_id,
    'summary',s.summary,'activity',s.activity,'errorCode',s.error_code,'startedAt',s.started_at,'finishedAt',s.finished_at,
    'durationMs',floor(extract(epoch FROM (s.finished_at-s.started_at))*1000))`
const publicStep = `(CASE WHEN item->'activity'='null'::jsonb THEN item-'activity' ELSE item END - ARRAY['providerId','modelId','summary'] ||
    CASE WHEN item->>'kind' IN ('reasoning','retry') THEN jsonb_build_object('summary',item->'summary') ELSE '{}'::jsonb END ||
    CASE WHEN item->>'providerId'='builtin-deepseek' THEN jsonb_build_object('providerId','builtin-deepseek') ELSE '{}'::jsonb END)`
const publicTurnStepsJSON = `(SELECT COALESCE(jsonb_agg(` + publicStep + ` ORDER BY ord),'[]'::jsonb)
    FROM jsonb_array_elements(` + turnStepsJSON + `) WITH ORDINALITY AS steps(item,ord))`
const turnStepsJSON = `(SELECT COALESCE(jsonb_agg(` + stepJSON + ` ORDER BY s.id),'[]'::jsonb) FROM conversation_turn_steps s WHERE s.turn_id=t.id)`

type executionStep struct {
	key, kind, provider, model string
}

func writeStep(ctx context.Context, tx pgx.Tx, t *turn, step executionStep, status, summary, code string, activity ...object) error {
	var item json.RawMessage
	var detail object
	if len(activity) != 0 {
		detail = activity[0]
	}
	err := tx.QueryRow(ctx, `INSERT INTO conversation_turn_steps AS s
        (turn_id,step_key,kind,provider_id,model_id,status,summary,error_code,started_at,finished_at,activity)
        VALUES ($1,$2,$3,NULLIF($4,''),NULLIF($5,''),$6,NULLIF($7,''),NULLIF($8,''),
          CASE WHEN $3='queue' THEN (SELECT queued_at FROM conversation_turns WHERE id=$1) ELSE clock_timestamp() END,
          CASE WHEN $6!='running' THEN clock_timestamp() END,$9)
        ON CONFLICT (turn_id,step_key) DO UPDATE SET status=EXCLUDED.status,summary=EXCLUDED.summary,
          error_code=EXCLUDED.error_code,finished_at=EXCLUDED.finished_at,activity=EXCLUDED.activity
        WHERE (s.status='running' AND s.status!=EXCLUDED.status) OR
          (s.status=EXCLUDED.status AND s.summary IS DISTINCT FROM EXCLUDED.summary AND s.status='running')
        RETURNING `+stepJSON, t.TurnID, step.key, step.kind, step.provider, step.model, status, summary, code, detail).Scan(&item)
	if err == pgx.ErrNoRows {
		return nil
	}
	if err != nil {
		return err
	}
	payload := t.event()
	var visible object
	if err := json.Unmarshal(item, &visible); err != nil {
		return err
	}
	delete(visible, "modelId")
	if visible["activity"] == nil {
		delete(visible, "activity")
	}
	if visible["providerId"] != builtinProvider {
		delete(visible, "providerId")
	}
	if step.kind != "reasoning" && step.kind != "retry" {
		delete(visible, "summary")
	}
	payload["step"] = visible
	return appendEvent(ctx, tx, t.accountID, "turn.step", payload)
}

func recordStep(ctx context.Context, db *pgxpool.Pool, t *turn, step executionStep, status, summary, code string, activity ...object) error {
	_, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		active, err := lockGenerating(ctx, tx, t)
		if err != nil {
			return zero, err
		}
		if !active {
			return zero, generationInterrupted
		}
		return zero, writeStep(ctx, tx, t, step, status, summary, code, activity...)
	})
	return err
}

func closeTurnSteps(ctx context.Context, tx pgx.Tx, t *turn, failure *apiError) error {
	status, code := "completed", ""
	if failure != nil {
		status, code = "failed", failure.Code
	}
	_, err := tx.Exec(ctx, `UPDATE conversation_turn_steps SET status=$2,error_code=NULLIF($3,''),finished_at=clock_timestamp(),
        summary=CASE WHEN kind='harness' AND $3='TURN_CANCELLED'
            THEN jsonb_build_object('plan',summary::jsonb,'terminal','cancelled','reason','cancelled')::text ELSE summary END
        WHERE turn_id=$1 AND status='running'`, t.TurnID, status, code)
	return err
}

func (s *Service) listTurnTraces(r *request) error {
	ctx := r.Context()
	account, conversation, status := r.query("accountId"), r.query("conversationId"), r.query("status")
	if (account != nil && !validText(*account, 256)) || (conversation != nil && !uuidPattern.MatchString(*conversation)) ||
		(status != nil && !oneOf(*status, "queued", "generating", "completed", "failed")) {
		return invalid("Invalid turn trace filter")
	}
	parseDate := func(raw *string) (*time.Time, error) {
		if raw == nil {
			return nil, nil
		}
		value, err := time.Parse(time.RFC3339Nano, *raw)
		return &value, err
	}
	from, err := parseDate(r.query("from"))
	if err != nil {
		return invalid("Invalid trace date")
	}
	to, err := parseDate(r.query("to"))
	if err != nil || (from != nil && to != nil && !from.Before(*to)) {
		return invalid("Invalid trace date range")
	}
	direction := r.query("direction")
	cursorOperator, sortOrder := "<", "DESC"
	if direction != nil {
		if *direction != "newer" || conversation == nil || r.query("cursor") == nil {
			return invalid("Newer trace pages require a conversation and cursor")
		}
		cursorOperator, sortOrder = ">", "ASC"
	}
	var before *time.Time
	var beforeID *string
	if cursor := r.query("cursor"); cursor != nil {
		var pair []string
		if !decodeCursor(*cursor, 8192, &pair) || len(pair) != 2 || !uuidPattern.MatchString(pair[1]) {
			return invalid("Invalid cursor")
		}
		before, err = parseDate(&pair[0])
		if err != nil {
			return invalid("Invalid cursor")
		}
		beforeID = &pair[1]
	}
	limit, ok := pageLimit(r.query("limit"), 25, 3, true)
	if !ok || limit > 50 {
		return invalid("Limit must be between 1 and 50")
	}
	items, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) ([]object, error) {
		items, err := queryRows(ctx, tx, `SELECT t.id,c.account_id,c.id,t.status,t.queued_at,u.id,a.id,
            left(u.content,240),left(a.content,240)
            FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
            JOIN conversation_messages u ON u.id=t.user_message_id JOIN conversation_messages a ON a.id=t.assistant_message_id
            WHERE ($1::text IS NULL OR c.account_id=$1) AND ($2::uuid IS NULL OR c.id=$2)
              AND ($3::text IS NULL OR t.status=$3) AND ($4::timestamptz IS NULL OR t.queued_at>=$4)
              AND ($5::timestamptz IS NULL OR t.queued_at<$5)
              AND ($6::timestamptz IS NULL OR (t.queued_at,t.id)`+cursorOperator+`($6,$7::uuid))
            ORDER BY t.queued_at `+sortOrder+`,t.id `+sortOrder+` LIMIT $8`, func(row rowScanner) (object, error) {
			var id, account, conversation, status, userID, assistantID, query, answer string
			var at time.Time
			err := row.Scan(&id, &account, &conversation, &status, &at, &userID, &assistantID, &query, &answer)
			return object{"id": id, "accountId": account, "conversationId": conversation, "status": status, "queuedAt": at.UTC().Format(time.RFC3339Nano),
				"userMessageId": userID, "assistantMessageId": assistantID, "query": query, "answer": answer}, err
		}, account, conversation, status, from, to, before, beforeID, limit+1)
		if err != nil {
			return nil, err
		}
		return items, audit(ctx, tx, r.account.ID, r.id, "conversation_trace.list", "conversation_turns", "success", nil, nil)
	})
	if err != nil {
		return err
	}
	return r.json(200, page(items, limit, func(item object) string { return encodeCursor([]any{item["queuedAt"], item["id"]}) }))
}

func (s *Service) getTurnTrace(r *request) error {
	id := r.param("turnID")
	if !uuidPattern.MatchString(id) {
		return conversationMissing
	}
	ctx := r.Context()
	item, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (object, error) {
		var userID, assistantID, query, answer, status string
		var conversationID string
		var queuedAt time.Time
		var number int
		var failureCode, promptVersion *string
		var steps json.RawMessage
		err := tx.QueryRow(ctx, `SELECT u.id,a.id,u.content,a.content,t.status,t.conversation_id,t.queued_at,t.failure_code,t.prompt_version,
            (SELECT count(*) FROM conversation_turns earlier WHERE earlier.conversation_id=t.conversation_id
              AND (earlier.queued_at,earlier.id)<=(t.queued_at,t.id)),`+turnStepsJSON+`
            FROM conversation_turns t JOIN conversation_messages u ON u.id=t.user_message_id
            JOIN conversation_messages a ON a.id=t.assistant_message_id WHERE t.id=$1`, id).
			Scan(&userID, &assistantID, &query, &answer, &status, &conversationID, &queuedAt, &failureCode, &promptVersion, &number, &steps)
		if err == pgx.ErrNoRows {
			return nil, conversationMissing
		}
		if err != nil {
			return nil, err
		}
		at := queuedAt.UTC().Format(time.RFC3339Nano)
		return object{"id": id, "userMessageId": userID, "assistantMessageId": assistantID, "query": query, "answer": answer,
				"status": status, "steps": steps, "conversationId": conversationID, "queuedAt": at, "number": number,
				"cursor": encodeCursor([]any{at, id}), "failureCode": failureCode, "promptVersion": promptVersion},
			audit(ctx, tx, r.account.ID, r.id, "conversation_trace.read", id, "success", nil, nil)
	})
	if err != nil {
		return err
	}
	return r.json(200, item)
}
