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
    CASE WHEN item#>'{activity,mcp}' IS NOT NULL THEN jsonb_build_object('activity',
       jsonb_set(item->'activity','{mcp}',(item#>'{activity,mcp}') - ARRAY['requestId','httpStatus','phase'])) ELSE '{}'::jsonb END ||
    CASE WHEN item->>'kind' IN ('reasoning','retry') THEN jsonb_build_object('summary',item->'summary') ELSE '{}'::jsonb END ||
    CASE WHEN item->>'providerId'='builtin-deepseek' THEN jsonb_build_object('providerId','builtin-deepseek') ELSE '{}'::jsonb END)`
const publicTurnStepsJSON = `(SELECT COALESCE(jsonb_agg(` + publicStep + ` ORDER BY ord),'[]'::jsonb)
    FROM jsonb_array_elements(` + turnStepsJSON + `) WITH ORDINALITY AS steps(item,ord)
    WHERE NOT COALESCE((item#>>'{activity,childAgent}')::boolean,false))`

// The originating desktop can read a bounded preview of an already committed
// tool result from conversation detail. The raw result stays in the decision
// record and never becomes part of the account event stream.
const localTurnStepsJSON = `(SELECT COALESCE(jsonb_agg(
    CASE WHEN preview.content IS NULL THEN item ELSE item || jsonb_build_object('localResultPreview',
      jsonb_build_object('content',left(preview.content,6000),'truncated',char_length(preview.content)>6000)) END
    ORDER BY ord),'[]'::jsonb)
    FROM jsonb_array_elements(` + publicTurnStepsJSON + `) WITH ORDINALITY AS steps(item,ord)
    LEFT JOIN LATERAL (
      SELECT CASE item->>'kind' WHEN 'skill' THEN d.action_result#>>'{skill,content}'
        WHEN 'mcp_tool' THEN d.action_result#>>'{mcp,result}' END AS content
      FROM agent_decisions d WHERE d.turn_id=t.id AND d.attempt_id IS NULL AND d.action_result IS NOT NULL
        AND item->>'status'='completed' AND (
          item->>'kind'='skill' AND item->>'stepKey'='agent-skill:'||d.model_call_id::text OR
          item->>'kind'='mcp_tool' AND item->>'stepKey'='agent-mcp:'||d.model_call_id::text)
    ) preview ON true)`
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
          (s.status=EXCLUDED.status AND s.summary IS DISTINCT FROM EXCLUDED.summary AND s.status='running') OR
          (s.kind='agent' AND (s.status IS DISTINCT FROM EXCLUDED.status OR s.activity IS DISTINCT FROM EXCLUDED.activity OR s.error_code IS DISTINCT FROM EXCLUDED.error_code))
        RETURNING `+stepJSON, t.TurnID, step.key, step.kind, step.provider, step.model, status, summary, code, detail).Scan(&item)
	if err == pgx.ErrNoRows {
		return nil
	}
	if err != nil {
		return err
	}
	if child, _ := detail["childAgent"].(bool); child {
		return nil
	}
	payload := t.event()
	var visible object
	if err := json.Unmarshal(item, &visible); err != nil {
		return err
	}
	delete(visible, "modelId")
	if activity, ok := visible["activity"].(map[string]any); ok {
		if details, ok := activity["mcp"].(map[string]any); ok {
			delete(details, "requestId")
			delete(details, "httpStatus")
			delete(details, "phase")
		}
	}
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
	channel := r.query("channel")
	if channel != nil && !oneOf(*channel, "web", "qq", "desktop") {
		return invalid("Invalid trace channel")
	}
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
		items, err := queryRows(ctx, tx, `SELECT id,account_id,conversation_id,status,queued_at,user_id,assistant_id,query,answer,channel
            FROM (
              SELECT t.id,c.account_id,c.id AS conversation_id,t.status,t.queued_at,u.id AS user_id,a.id AS assistant_id,
                     left(u.content,240) AS query,left(a.content,240) AS answer,
                     CASE WHEN c.local_device_id IS NULL THEN 'web' ELSE 'desktop' END AS channel
              FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
              JOIN conversation_messages u ON u.id=t.user_message_id JOIN conversation_messages a ON a.id=t.assistant_message_id
              WHERE $9::text IS NULL OR ($9='desktop' AND c.local_device_id IS NOT NULL)
                OR ($9='web' AND c.local_device_id IS NULL)
              UNION ALL
              SELECT j.id,i.owner_account_id,c.id,`+qqTraceStatusSQL+`,
                     j.deadline - interval '59 minutes',NULL::uuid,NULL::uuid,'','', 'qq'
              FROM im_jobs j JOIN im_chats c ON c.id=j.chat_id JOIN im_instances i ON i.id=c.instance_id
              WHERE j.kind='chat' AND i.owner_account_id IS NOT NULL AND ($9::text IS NULL OR $9='qq')
            ) runs
            WHERE ($1::text IS NULL OR account_id=$1) AND ($2::uuid IS NULL OR conversation_id=$2)
              AND ($3::text IS NULL OR status=$3) AND ($4::timestamptz IS NULL OR queued_at>=$4)
              AND ($5::timestamptz IS NULL OR queued_at<$5)
              AND ($6::timestamptz IS NULL OR (queued_at,id)`+cursorOperator+`($6,$7::uuid))
            ORDER BY queued_at `+sortOrder+`,id `+sortOrder+` LIMIT $8`, func(row rowScanner) (object, error) {
			var id, account, conversation, status, query, answer, channel string
			var userID, assistantID *string
			var at time.Time
			err := row.Scan(&id, &account, &conversation, &status, &at, &userID, &assistantID, &query, &answer, &channel)
			return object{"id": id, "accountId": account, "conversationId": conversation, "status": status, "queuedAt": at.UTC().Format(time.RFC3339Nano),
				"userMessageId": userID, "assistantMessageId": assistantID, "query": query, "answer": answer, "channel": channel}, err
		}, account, conversation, status, from, to, before, beforeID, limit+1, channel)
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
		var conversationID, channel string
		var queuedAt time.Time
		var number int
		var failureCode, promptVersion *string
		var steps, localCalls json.RawMessage
		err := tx.QueryRow(ctx, `SELECT u.id,a.id,u.content,a.content,t.status,t.conversation_id,t.queued_at,t.failure_code,t.prompt_version,
            CASE WHEN c.local_device_id IS NULL THEN 'web' ELSE 'desktop' END,
            (SELECT COALESCE(jsonb_agg(jsonb_build_object('callId',l.call_id,'decisionCallId',l.decision_call_id,'itemIndex',l.item_index,'tool',l.tool,'expiresAt',l.expires_at,
              'status',l.receipt->'status','code',l.receipt->'code','trace',l.receipt->'trace') ORDER BY l.expires_at,l.decision_call_id,l.item_index,l.call_id),'[]'::jsonb)
              FROM agent_local_tool_calls l WHERE l.turn_id=t.id),
            (SELECT count(*) FROM conversation_turns earlier WHERE earlier.conversation_id=t.conversation_id
              AND (earlier.queued_at,earlier.id)<=(t.queued_at,t.id)),`+turnStepsJSON+`
            FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id JOIN conversation_messages u ON u.id=t.user_message_id
            JOIN conversation_messages a ON a.id=t.assistant_message_id WHERE t.id=$1`, id).
			Scan(&userID, &assistantID, &query, &answer, &status, &conversationID, &queuedAt, &failureCode, &promptVersion, &channel, &localCalls, &number, &steps)
		if err == pgx.ErrNoRows {
			return s.getQQTurnTrace(ctx, tx, r, id)
		}
		if err != nil {
			return nil, err
		}
		at := queuedAt.UTC().Format(time.RFC3339Nano)
		return object{"id": id, "userMessageId": userID, "assistantMessageId": assistantID, "query": query, "answer": answer,
				"status": status, "channel": channel, "steps": steps, "localCalls": localCalls, "conversationId": conversationID, "queuedAt": at, "number": number,
				"cursor": encodeCursor([]any{at, id}), "failureCode": failureCode, "promptVersion": promptVersion},
			audit(ctx, tx, r.account.ID, r.id, "conversation_trace.read", id, "success", nil, nil)
	})
	if err != nil {
		return err
	}
	return r.json(200, item)
}
