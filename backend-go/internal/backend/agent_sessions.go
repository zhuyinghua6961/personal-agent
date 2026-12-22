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
	Goal    string `json:"goal,omitempty"`
}

const agentSessionStatus = `CASE WHEN a.status IN ('running','queued') AND EXISTS (
	SELECT FROM agent_task_attempts x JOIN agent_decisions d ON d.attempt_id=x.id
	JOIN agent_mcp_confirmations c ON c.call_id=d.model_call_id
	WHERE x.task_id=a.id AND x.version=a.version AND x.finished_at IS NULL AND (a.status='running' OR x.resume_pending)
	AND c.decision IS NULL AND c.expires_at>clock_timestamp()
) THEN 'waiting_confirmation' ELSE a.status END`

const agentSessionSummarySQL = `SELECT s.id,s.name,a.id,a.turn_id,` + agentSessionStatus + `,a.version,COALESCE(v.spec->>'goal','') FROM agent_sessions s
	JOIN LATERAL (
		SELECT id,turn_id,status,version,queued_at FROM agent_tasks WHERE session_id=s.id
		ORDER BY queued_at DESC,id DESC LIMIT 1
	) a ON true
	LEFT JOIN agent_task_versions v ON v.task_id=a.id AND v.version=a.version
	WHERE s.conversation_id=$1`

func scanAgentSession(row rowScanner) (agentSessionSummary, error) {
	var item agentSessionSummary
	err := row.Scan(&item.ID, &item.Name, &item.TaskID, &item.TurnID, &item.Status, &item.Version, &item.Goal)
	item.Goal = trimAgentGoalSummary(item.Goal)
	return item, err
}

type agentActivity struct {
	Cursor        int64               `json:"-"`
	ID            string              `json:"id"`
	Kind          string              `json:"kind"`
	At            string              `json:"at"`
	TurnID        string              `json:"turnId"`
	TaskID        string              `json:"taskId"`
	SessionID     string              `json:"sessionId"`
	Name          string              `json:"name"`
	Version       int                 `json:"version"`
	Status        string              `json:"status"`
	AttemptID     *string             `json:"attemptId,omitempty"`
	ErrorCode     *string             `json:"errorCode,omitempty"`
	Goal          *string             `json:"goal,omitempty"`
	Report        json.RawMessage     `json:"report,omitempty"`
	Tool          *string             `json:"tool,omitempty"`
	CallID        *string             `json:"callId,omitempty"`
	Summary       *string             `json:"summary,omitempty"`
	Artifact      *agentArtifact      `json:"artifact,omitempty"`
	ModelID       *string             `json:"modelId,omitempty"`
	Source        *string             `json:"source,omitempty"`
	Duration      *int64              `json:"durationMs,omitempty"`
	ReportDetails *agentReportDetails `json:"reportDetails,omitempty"`
}

const agentActivitySQL = `SELECT e.id,e.kind,e.at,a.turn_id,a.id,s.id,s.name,e.version,
	e.data->>'status',e.data->>'attemptId',NULLIF(e.data->>'errorCode',''),
	CASE WHEN e.kind IN ('create','wake','update') THEN v.spec->>'goal' END,
	CASE WHEN e.kind IN ('completed','report.adopted') THEN x.report END,
	CASE WHEN e.kind IN ('tool.confirmation','tool.started','tool.completed','skill.started','skill.published','skill.completed','skill.review_requested') THEN NULLIF(e.data->>'tool','') END,
	NULLIF(e.data->>'callId',''),
	CASE WHEN e.kind IN ('reasoning','tool.completed') THEN NULLIF(e.data->>'summary','') END,
	CASE WHEN o.id IS NOT NULL THEN jsonb_build_object('id',o.id,'name',o.filename,'format',p.format) END,
	NULLIF(e.data->>'modelId',''),NULLIF(e.data->>'source',''),
	CASE WHEN e.kind IN ('model.completed','tool.completed','skill.published','skill.completed','completed','failed') THEN
		(extract(epoch FROM (e.at - CASE WHEN e.kind='model.completed' THEN d.dispatched_at
			WHEN e.kind IN ('tool.completed','skill.published','skill.completed') THEN d.action_started_at
			ELSE COALESCE(x.report_dispatched_at,x.started_at) END))*1000)::bigint END,
	CASE WHEN e.kind IN ('completed','failed','report.adopted') THEN x.report_details END
	FROM agent_task_events e JOIN agent_tasks a ON a.id=e.task_id
	JOIN agent_sessions s ON s.id=a.session_id
	JOIN agent_task_versions v ON v.task_id=e.task_id AND v.version=e.version
	LEFT JOIN agent_task_attempts x ON x.task_id=e.task_id AND x.version=e.version
		AND x.id=NULLIF(e.data->>'attemptId','')::uuid
	LEFT JOIN agent_decisions d ON d.model_call_id::text=e.data->>'callId' AND d.attempt_id=x.id
	LEFT JOIN agent_artifacts p ON p.activity_id=e.id LEFT JOIN stored_objects o ON o.id=p.object_id`

func scanAgentActivity(row rowScanner) (agentActivity, error) {
	var item agentActivity
	var at time.Time
	err := row.Scan(&item.Cursor, &item.Kind, &at, &item.TurnID, &item.TaskID, &item.SessionID,
		&item.Name, &item.Version, &item.Status, &item.AttemptID, &item.ErrorCode, &item.Goal, &item.Report, &item.Tool, &item.CallID, &item.Summary, &item.Artifact, &item.ModelID, &item.Source, &item.Duration, &item.ReportDetails)
	item.ID, item.At = strconv.FormatInt(item.Cursor, 10), isoTime(at)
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
		out["active"], err = queryRows(ctx, tx, `SELECT s.id,s.name,a.id,a.turn_id,`+agentSessionStatus+`,a.version,COALESCE(v.spec->>'goal','')
			FROM agent_tasks a JOIN agent_sessions s ON a.session_id=s.id
			LEFT JOIN agent_task_versions v ON v.task_id=a.id AND v.version=a.version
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
	var at *int64
	if value := r.query("at"); value != nil {
		id, ok := positiveID(*value)
		if !ok || before != nil {
			return invalid("子 Session 轨迹游标无效。")
		}
		at = &id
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
		events, err := queryRows(ctx, tx, agentActivitySQL+
			" WHERE a.session_id=$1 AND ($2::bigint IS NULL OR e.id<$2) AND ($3::bigint IS NULL OR e.id<=$3) ORDER BY e.id DESC LIMIT $4",
			scanAgentActivity, sessionID, before, at, limit+1)
		if err != nil {
			return nil, err
		}
		cursor, _, err := eventCursor(ctx, tx, r.account.ID)
		out := page(events, limit, func(event agentActivity) string { return event.ID })
		out["session"], out["lastEventId"] = item, strconv.FormatInt(cursor, 10)
		return out, err
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, data)
}
