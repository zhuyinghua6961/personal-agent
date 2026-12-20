package backend

import (
	"context"
	"math"
	"net/http"

	"github.com/jackc/pgx/v5"
)

type agentCapacitySettings struct {
	Limit    int   `json:"limit"`
	Revision int64 `json:"revision"`
}

func (s *Service) getAgentCapacitySettings(r *request) error {
	var settings agentCapacitySettings
	err := s.db.QueryRow(r.Context(), "SELECT active_limit,revision FROM agent_capacity_settings WHERE singleton").
		Scan(&settings.Limit, &settings.Revision)
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, settings)
}

func (s *Service) updateAgentCapacitySettings(r *request) error {
	bad := invalid("请填写大于 0 的子 Agent 上限及当前设置修订号。")
	body, err := r.body(4096, true, bad, llmTooLarge)
	if err != nil {
		return err
	}
	limit := int(integer(body["limit"], math.MaxInt32))
	revision := integer(body["revision"], 1<<53-1)
	if !allowedFields(body, "limit", "revision") || limit == 0 || revision == 0 {
		return bad
	}

	ctx := r.Context()
	settings, err := asOwner(r, s.db, func(tx pgx.Tx) (agentCapacitySettings, error) {
		var current agentCapacitySettings
		err := tx.QueryRow(ctx, "SELECT active_limit,revision FROM agent_capacity_settings WHERE singleton FOR UPDATE").
			Scan(&current.Limit, &current.Revision)
		if err != nil {
			return current, err
		}
		if revision != current.Revision {
			return current, problem(409, "REVISION_CONFLICT", "子 Agent 上限已更新，请重新加载。")
		}
		if limit == current.Limit {
			return current, nil
		}
		updated := agentCapacitySettings{Limit: limit}
		err = tx.QueryRow(ctx, `UPDATE agent_capacity_settings SET active_limit=$1,revision=revision+1
			WHERE singleton RETURNING revision`, limit).Scan(&updated.Revision)
		if err != nil {
			return current, err
		}
		return updated, audit(ctx, tx, r.account.ID, r.id, "agent.capacity.settings", "agent-capacity", "success",
			object{"previousLimit": current.Limit, "limit": limit, "revision": updated.Revision}, nil)
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, settings)
}

func checkAgentCapacity(ctx context.Context, tx pgx.Tx, conversationID string) error {
	var available bool
	// Agent commands already hold the active turn lock. Hold the settings
	// share lock until admission commits, so an admin update has a clear
	// ordering with respect to a new task.
	err := tx.QueryRow(ctx, `SELECT active_limit > (SELECT count(*) FROM agent_tasks
		WHERE conversation_id=$1 AND status IN (`+activeAgentTasks+`))
		FROM agent_capacity_settings WHERE singleton FOR SHARE`, conversationID).Scan(&available)
	if err == nil && !available {
		return agentCapacity
	}
	return err
}
