package backend

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const cloudProjectColumns = "id,name,instructions,archived,revision"
const cloudMemoryColumns = "id,content,source_conversation_id,source_message_id,inactive,revision"

var (
	projectMissing            = problem(404, "PROJECT_NOT_FOUND", "找不到该项目。")
	projectArchived           = problem(409, "PROJECT_ARCHIVED", "请先恢复项目。")
	projectMemoryMissing      = problem(404, "PROJECT_MEMORY_NOT_FOUND", "找不到该项目记忆。")
	projectRevisionConflict   = problem(409, "REVISION_CONFLICT", "内容已在另一设备更新，请刷新后重试。")
	projectMembershipConflict = problem(409, "PROJECT_MEMBERSHIP_CHANGED", "会话归属已变化，请重新选择。")
	projectTurnActive         = problem(409, "TURN_IN_PROGRESS", "请等待当前回复结束后重试。")
)

type cloudProject struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Instructions string `json:"instructions"`
	Archived     bool   `json:"archived"`
	Revision     int64  `json:"revision"`
}

type projectMemory struct {
	ID             string  `json:"id"`
	Content        string  `json:"content"`
	ConversationID *string `json:"conversationId,omitempty"`
	MessageID      *string `json:"messageId,omitempty"`
	Inactive       bool    `json:"inactive"`
	Revision       int64   `json:"revision"`
}

func scanCloudProject(row rowScanner) (cloudProject, error) {
	var p cloudProject
	err := row.Scan(&p.ID, &p.Name, &p.Instructions, &p.Archived, &p.Revision)
	return p, err
}

func scanProjectMemory(row rowScanner) (projectMemory, error) {
	var m projectMemory
	err := row.Scan(&m.ID, &m.Content, &m.ConversationID, &m.MessageID, &m.Inactive, &m.Revision)
	return m, err
}

func cloudProjects(ctx context.Context, db database, accountID string) ([]cloudProject, error) {
	return queryRows(ctx, db, "SELECT "+cloudProjectColumns+" FROM cloud_projects WHERE account_id=$1 ORDER BY archived,lower(name),id", scanCloudProject, accountID)
}

func ownedCloudProject(ctx context.Context, db database, accountID, id, lock string) (cloudProject, error) {
	if !uuidPattern.MatchString(id) {
		return cloudProject{}, projectMissing
	}
	sql := "SELECT " + cloudProjectColumns + " FROM cloud_projects WHERE account_id=$1 AND id=$2"
	switch lock {
	case "share":
		sql += " FOR SHARE"
	case "update":
		sql += " FOR UPDATE"
	}
	p, err := scanCloudProject(db.QueryRow(ctx, sql, accountID, id))
	if errors.Is(err, pgx.ErrNoRows) {
		err = projectMissing
	}
	return p, err
}

func activeCloudProject(ctx context.Context, db database, accountID, id string) error {
	p, err := ownedCloudProject(ctx, db, accountID, id, "share")
	if err == nil && p.Archived {
		return projectArchived
	}
	return err
}

func (s *Service) cloudProjectRoutes(handle func(string, string, endpoint)) {
	const root = "/v1/projects"
	handle("POST", root, s.createCloudProject)
	handle("PATCH", root+"/{projectID}", s.updateCloudProject)
	handle("GET", root+"/{projectID}/memories", s.listProjectMemories)
	handle("POST", root+"/{projectID}/memories", s.createProjectMemory)
	handle("PATCH", root+"/{projectID}/memories/{memoryID}", s.updateProjectMemory)
	handle("DELETE", root+"/{projectID}/memories/{memoryID}", s.deleteProjectMemory)
	handle("PUT", "/v1/conversations/{id}/project", s.changeConversationProject)
}

func projectRequest(r *request, fields ...string) (object, error) {
	input, err := r.body(32<<10, true, conversationInvalid, conversationTooLarge)
	if err != nil {
		return nil, err
	}
	if !allowedFields(input, fields...) {
		return nil, conversationInvalid
	}
	return input, nil
}

func projectText(r *request, input object, field string, limit int, required bool) (*string, error) {
	raw, present := input[field]
	if !present && !required {
		return nil, nil
	}
	value, ok := raw.(string)
	value = trim(value)
	if !ok || !wellFormedField(r.rawBody, field) || ((value != "" || required) && !validText(value, limit)) {
		return nil, invalid("请检查项目名称、指令或记忆内容的长度。")
	}
	return &value, nil
}

func projectRequestID(input object, field string) (string, error) {
	if input[field] == nil {
		return "", nil
	}
	id, ok := input[field].(string)
	if !ok || !uuidPattern.MatchString(id) {
		return "", conversationInvalid
	}
	return strings.ToLower(id), nil
}

func projectCreateKey(r *request) (string, error) {
	key := r.Request.Header.Get("Idempotency-Key")
	if !validText(key, 200) {
		return "", invalid("缺少有效的 Idempotency-Key。")
	}
	return key, nil
}

func projectRevision(input object) (int64, error) {
	number, ok := input["revision"].(float64)
	if !ok || number < 1 || number > 1<<53 || number != float64(int64(number)) {
		return 0, invalid("请提供当前版本。")
	}
	return int64(number), nil
}

func projectChanged(ctx context.Context, tx pgx.Tx, accountID, id string) error {
	return appendEvent(ctx, tx, accountID, "project.updated", object{"projectId": id})
}

func (s *Service) createCloudProject(r *request) error {
	input, err := projectRequest(r, "name", "instructions")
	if err != nil {
		return err
	}
	name, err := projectText(r, input, "name", 100, true)
	if err != nil {
		return err
	}
	instructions, err := projectText(r, input, "instructions", 4000, false)
	if err != nil {
		return err
	}
	key, err := projectCreateKey(r)
	if err != nil {
		return err
	}
	ctx, account := r.Context(), r.account.ID
	result, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (cloudProject, error) {
		payload := object{"name": name, "instructions": instructions}
		p, err := scanCloudProject(tx.QueryRow(ctx, `INSERT INTO cloud_projects(id,account_id,name,instructions,create_key,create_payload)
            VALUES($1,$2,$3,COALESCE($4,''),$5,$6) ON CONFLICT(account_id,create_key) DO NOTHING RETURNING `+cloudProjectColumns,
			uuid.NewString(), account, name, instructions, key, payload))
		if errors.Is(err, pgx.ErrNoRows) {
			p, err = scanCloudProject(tx.QueryRow(ctx, "SELECT "+cloudProjectColumns+" FROM cloud_projects WHERE account_id=$1 AND create_key=$2 AND create_payload=$3", account, key, payload))
			if errors.Is(err, pgx.ErrNoRows) {
				err = problem(409, "IDEMPOTENCY_CONFLICT", "请重新提交项目。")
			}
			return p, err
		}
		if err != nil {
			return p, err
		}
		return p, projectChanged(ctx, tx, account, p.ID)
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, result)
}

func (s *Service) updateCloudProject(r *request) error {
	input, err := projectRequest(r, "name", "instructions", "archived", "revision")
	if err != nil {
		return err
	}
	revision, err := projectRevision(input)
	if err != nil {
		return err
	}
	_, rename := input["name"]
	name, err := projectText(r, input, "name", 100, rename)
	if err != nil {
		return err
	}
	instructions, err := projectText(r, input, "instructions", 4000, false)
	if err != nil {
		return err
	}
	var archived *bool
	if value, present := input["archived"]; present {
		flag, ok := value.(bool)
		if !ok {
			return conversationInvalid
		}
		archived = &flag
	}
	ctx, account, id := r.Context(), r.account.ID, r.param("projectID")
	result, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (cloudProject, error) {
		p, err := ownedCloudProject(ctx, tx, account, id, "update")
		if err != nil {
			return p, err
		}
		if p.Revision != revision {
			return p, projectRevisionConflict
		}
		if archived != nil && *archived && !p.Archived {
			var active bool
			err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM conversations c JOIN conversation_turns t ON t.conversation_id=c.id
                WHERE c.account_id=$1 AND c.project_id=$2 AND t.status IN ('queued','generating'))`, account, id).Scan(&active)
			if err != nil {
				return p, err
			}
			if active {
				return p, projectTurnActive
			}
		}
		p, err = scanCloudProject(tx.QueryRow(ctx, `UPDATE cloud_projects SET name=COALESCE($3,name),
            instructions=COALESCE($4,instructions),archived=COALESCE($5,archived),revision=revision+1
            WHERE account_id=$1 AND id=$2 RETURNING `+cloudProjectColumns, account, id, name, instructions, archived))
		if err != nil {
			return p, err
		}
		return p, projectChanged(ctx, tx, account, id)
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, result)
}

func (s *Service) changeConversationProject(r *request) error {
	input, err := projectRequest(r, "projectId", "expectedProjectId", "referenceEnabled")
	if err != nil {
		return err
	}
	_, move := input["projectId"]
	_, expectedSet := input["expectedProjectId"]
	target, err := projectRequestID(input, "projectId")
	if err != nil {
		return err
	}
	expected, err := projectRequestID(input, "expectedProjectId")
	if err != nil {
		return err
	}
	enabled, toggle := input["referenceEnabled"].(bool)
	if !expectedSet || (!move && !toggle) || (move && len(input) > 2) {
		return conversationInvalid
	}
	if _, found := input["referenceEnabled"]; found && !toggle {
		return conversationInvalid
	}
	ctx, account, id := r.Context(), r.account.ID, r.param("id")
	if !uuidPattern.MatchString(id) {
		return conversationMissing
	}
	result, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (conversation, error) {
		c, err := ownedConversation(ctx, tx, account, id, true)
		if err != nil {
			return c, err
		}
		var internal bool
		if err := tx.QueryRow(ctx, "SELECT scheduled_execution FROM conversations WHERE id=$1", id).Scan(&internal); err != nil {
			return c, err
		}
		if internal {
			return c, conversationMissing
		}
		if move && target == c.ProjectID {
			return c, nil
		}
		if expected != c.ProjectID {
			return c, projectMembershipConflict
		}
		if move {
			active, err := conversationTurnActive(ctx, tx, id)
			if err != nil {
				return c, err
			}
			if active {
				return c, projectTurnActive
			}
			if target != "" {
				if err := activeCloudProject(ctx, tx, account, target); err != nil {
					return c, err
				}
			}
			if _, err := tx.Exec(ctx, `UPDATE cloud_project_memories SET inactive=true,revision=revision+1,updated_at=clock_timestamp()
                WHERE account_id=$1 AND project_id=NULLIF($2,'')::uuid AND source_conversation_id=$3 AND NOT inactive`, account, c.ProjectID, id); err != nil {
				return c, err
			}
			if c.ProjectID != "" {
				if err := projectChanged(ctx, tx, account, c.ProjectID); err != nil {
					return c, err
				}
			}
			c, err = scanConversation(tx.QueryRow(ctx, "UPDATE conversations SET project_id=NULLIF($2,'')::uuid WHERE id=$1 RETURNING "+conversationColumns, id, target))
		} else {
			if c.ProjectID == "" {
				return c, projectMissing
			}
			if c.ProjectReferenceEnabled == enabled {
				return c, nil
			}
			c, err = scanConversation(tx.QueryRow(ctx, "UPDATE conversations SET project_reference_enabled=$2 WHERE id=$1 RETURNING "+conversationColumns, id, enabled))
		}
		if err != nil {
			return c, err
		}
		return c, appendEvent(ctx, tx, account, "conversation.updated", object{"conversation": c})
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, result)
}

func (s *Service) listProjectMemories(r *request) error {
	ctx, account, id := r.Context(), r.account.ID, r.param("projectID")
	items, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) ([]projectMemory, error) {
		if _, err := ownedCloudProject(ctx, tx, account, id, ""); err != nil {
			return nil, err
		}
		return queryRows(ctx, tx, "SELECT "+cloudMemoryColumns+" FROM cloud_project_memories WHERE account_id=$1 AND project_id=$2 AND NOT deleted ORDER BY inactive,updated_at DESC,id",
			scanProjectMemory, account, id)
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, object{"items": items})
}

func (s *Service) createProjectMemory(r *request) error {
	input, err := projectRequest(r, "content", "conversationId", "messageId")
	if err != nil {
		return err
	}
	content, err := projectText(r, input, "content", 4000, true)
	if err != nil {
		return err
	}
	conversationID, err := projectRequestID(input, "conversationId")
	if err != nil {
		return err
	}
	messageID, err := projectRequestID(input, "messageId")
	if err != nil || (conversationID == "") != (messageID == "") {
		return conversationInvalid
	}
	key, err := projectCreateKey(r)
	if err != nil {
		return err
	}
	ctx, account, id := r.Context(), r.account.ID, r.param("projectID")
	if !uuidPattern.MatchString(id) {
		return projectMissing
	}
	result, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (projectMemory, error) {
		payload := object{"content": content, "conversationId": conversationID, "messageId": messageID}
		previous := func() (projectMemory, error) {
			return scanProjectMemory(tx.QueryRow(ctx, "SELECT "+cloudMemoryColumns+" FROM cloud_project_memories WHERE account_id=$1 AND project_id=$2 AND create_key=$3 AND create_payload=$4 AND NOT deleted", account, id, key, payload))
		}
		if m, err := previous(); !errors.Is(err, pgx.ErrNoRows) {
			return m, err
		}
		if conversationID != "" {
			c, err := ownedConversation(ctx, tx, account, conversationID, true)
			if err != nil {
				return projectMemory{}, err
			}
			if !strings.EqualFold(c.ProjectID, id) {
				return projectMemory{}, projectMembershipConflict
			}
			var eligible bool
			err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM conversation_messages m JOIN conversation_turns t ON t.id=m.turn_id
                WHERE m.id=$1 AND m.conversation_id=$2 AND (m.role='user' OR t.status='completed'))`, messageID, conversationID).Scan(&eligible)
			if err != nil {
				return projectMemory{}, err
			}
			if !eligible {
				return projectMemory{}, messageMissing
			}
		}
		if err := activeCloudProject(ctx, tx, account, id); err != nil {
			return projectMemory{}, err
		}
		m, err := scanProjectMemory(tx.QueryRow(ctx, `INSERT INTO cloud_project_memories(id,account_id,project_id,content,source_conversation_id,source_message_id,create_key,create_payload)
            VALUES($1,$2,$3,$4,NULLIF($5,'')::uuid,NULLIF($6,'')::uuid,$7,$8)
            ON CONFLICT(project_id,create_key) DO NOTHING RETURNING `+cloudMemoryColumns, uuid.NewString(), account, id, content, conversationID, messageID, key, payload))
		if errors.Is(err, pgx.ErrNoRows) {
			m, err = previous()
			if errors.Is(err, pgx.ErrNoRows) {
				err = problem(409, "IDEMPOTENCY_CONFLICT", "请重新提交项目记忆。")
			}
			return m, err
		}
		if err != nil {
			return m, err
		}
		return m, projectChanged(ctx, tx, account, id)
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, result)
}

func (s *Service) updateProjectMemory(r *request) error {
	input, err := projectRequest(r, "content", "revision")
	if err != nil {
		return err
	}
	revision, err := projectRevision(input)
	if err != nil {
		return err
	}
	content, err := projectText(r, input, "content", 4000, true)
	if err != nil {
		return err
	}
	return s.changeProjectMemory(r, *content, revision, false)
}

func (s *Service) deleteProjectMemory(r *request) error {
	return s.changeProjectMemory(r, "", 0, true)
}

func (s *Service) changeProjectMemory(r *request, content string, revision int64, remove bool) error {
	ctx, account, id, memoryID := r.Context(), r.account.ID, r.param("projectID"), r.param("memoryID")
	if !uuidPattern.MatchString(memoryID) {
		return projectMemoryMissing
	}
	result, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (projectMemory, error) {
		if err := activeCloudProject(ctx, tx, account, id); err != nil {
			return projectMemory{}, err
		}
		m, err := scanProjectMemory(tx.QueryRow(ctx, "SELECT "+cloudMemoryColumns+" FROM cloud_project_memories WHERE account_id=$1 AND project_id=$2 AND id=$3 AND NOT deleted FOR UPDATE", account, id, memoryID))
		if errors.Is(err, pgx.ErrNoRows) && remove {
			return m, nil
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return m, projectMemoryMissing
		}
		if err != nil {
			return m, err
		}
		if !remove && m.Revision != revision {
			return m, projectRevisionConflict
		}
		m, err = scanProjectMemory(tx.QueryRow(ctx, `UPDATE cloud_project_memories SET content=$2,deleted=$3,revision=revision+1,updated_at=clock_timestamp(),
            create_payload=CASE WHEN $3 THEN '{}'::jsonb ELSE create_payload END WHERE id=$1 RETURNING `+cloudMemoryColumns, memoryID, content, remove))
		if err != nil {
			return m, err
		}
		return m, projectChanged(ctx, tx, account, id)
	})
	if err != nil {
		return err
	}
	if remove {
		r.WriteHeader(http.StatusNoContent)
		return nil
	}
	return r.json(http.StatusOK, result)
}
