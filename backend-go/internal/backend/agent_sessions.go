package backend

import (
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

type agentSessionSummary struct {
	ID      string `json:"sessionId"`
	Name    string `json:"name"`
	TaskID  string `json:"taskId"`
	TurnID  string `json:"turnId"`
	Status  string `json:"status"`
	Version int    `json:"version"`
}

const agentSessionSummarySQL = `SELECT s.id,s.name,a.id,a.turn_id,a.status,a.version FROM agent_sessions s
	JOIN LATERAL (
		SELECT id,turn_id,status,version,queued_at FROM agent_tasks WHERE session_id=s.id
		ORDER BY queued_at DESC,id DESC LIMIT 1
	) a ON true WHERE s.conversation_id=$1`

func scanAgentSession(row rowScanner) (agentSessionSummary, error) {
	var item agentSessionSummary
	err := row.Scan(&item.ID, &item.Name, &item.TaskID, &item.TurnID, &item.Status, &item.Version)
	return item, err
}

func (s *Service) listAgentSessions(r *request) error {
	ctx, conversationID := r.Context(), r.param("id")
	if !uuidPattern.MatchString(conversationID) {
		return conversationMissing
	}
	limit, ok := pageLimit(r.query("limit"), 40, 3, false)
	if !ok {
		return invalid("子 Session 分页数量无效。")
	}
	var before *string
	if value := r.query("before"); value != nil {
		if !uuidPattern.MatchString(*value) {
			return invalid("子 Session 分页游标无效。")
		}
		before = value
	}
	data, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (object, error) {
		if _, err := ownedConversation(ctx, tx, r.account.ID, conversationID, false); err != nil {
			return nil, err
		}
		items, err := queryRows(ctx, tx, agentSessionSummarySQL+
			" AND ($2::uuid IS NULL OR s.id<$2) ORDER BY s.id DESC LIMIT $3",
			scanAgentSession, conversationID, before, limit+1)
		if err != nil {
			return nil, err
		}
		cursor, _, err := eventCursor(ctx, tx, r.account.ID)
		out := page(items, limit, func(item agentSessionSummary) string { return item.ID })
		out["lastEventId"] = strconv.FormatInt(cursor, 10)
		if err != nil {
			return nil, err
		}
		// Active sessions remain visible even when their IDs fall beyond this page.
		out["active"], err = queryRows(ctx, tx, `SELECT s.id,s.name,a.id,a.turn_id,a.status,a.version
			FROM agent_tasks a JOIN agent_sessions s ON a.session_id=s.id
			WHERE a.conversation_id=$1 AND a.status IN (`+activeAgentTasks+`) ORDER BY s.id DESC`,
			scanAgentSession, conversationID)
		return out, err
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, data)
}

func (s *Service) getAgentSession(r *request) error {
	ctx, conversationID, sessionID := r.Context(), r.param("id"), r.param("agentID")
	if !uuidPattern.MatchString(conversationID) {
		return conversationMissing
	}
	if !uuidPattern.MatchString(sessionID) {
		return agentMissing
	}
	limit, ok := pageLimit(r.query("limit"), 40, 3, false)
	if !ok {
		return invalid("子 Session 轨迹分页数量无效。")
	}
	var before *int64
	if value := r.query("before"); value != nil {
		id, ok := positiveID(*value)
		if !ok {
			return invalid("子 Session 轨迹游标无效。")
		}
		before = &id
	}
	data, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (object, error) {
		if _, err := ownedConversation(ctx, tx, r.account.ID, conversationID, false); err != nil {
			return nil, err
		}
		item, err := scanAgentSession(tx.QueryRow(ctx, agentSessionSummarySQL+" AND s.id=$2", conversationID, sessionID))
		if err == pgx.ErrNoRows {
			return nil, agentMissing
		}
		if err != nil {
			return nil, err
		}
		events, err := queryRows(ctx, tx, `SELECT e.id,e.kind,e.at,a.turn_id,a.id,e.version,
			e.data->>'status',e.data->>'attemptId',e.data->>'errorCode',
			CASE WHEN e.kind IN ('create','wake','update') THEN v.spec->>'goal' END,
			CASE WHEN e.kind='completed' THEN x.report END
			FROM agent_task_events e JOIN agent_tasks a ON a.id=e.task_id
			JOIN agent_task_versions v ON v.task_id=e.task_id AND v.version=e.version
			LEFT JOIN agent_task_attempts x ON x.task_id=e.task_id AND x.version=e.version
				AND x.id=NULLIF(e.data->>'attemptId','')::uuid
			WHERE a.session_id=$1 AND ($2::bigint IS NULL OR e.id<$2) ORDER BY e.id DESC LIMIT $3`,
			func(row rowScanner) (object, error) {
				var id int64
				var at time.Time
				var kind, turnID, taskID, status string
				var version int
				var attemptID, code, goal *string
				var report json.RawMessage
				err := row.Scan(&id, &kind, &at, &turnID, &taskID, &version, &status, &attemptID, &code, &goal, &report)
				out := object{"id": strconv.FormatInt(id, 10), "kind": kind, "at": isoTime(at),
					"turnId": turnID, "taskId": taskID, "version": version, "status": status}
				if attemptID != nil {
					out["attemptId"] = *attemptID
				}
				if code != nil && *code != "" {
					out["errorCode"] = *code
				}
				if goal != nil {
					out["goal"] = *goal
				}
				if len(report) != 0 {
					out["report"] = report
				}
				return out, err
			}, sessionID, before, limit+1)
		if err != nil {
			return nil, err
		}
		cursor, _, err := eventCursor(ctx, tx, r.account.ID)
		out := page(events, limit, func(event object) string { return textValue(event["id"]) })
		out["session"], out["lastEventId"] = item, strconv.FormatInt(cursor, 10)
		return out, err
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, data)
}
