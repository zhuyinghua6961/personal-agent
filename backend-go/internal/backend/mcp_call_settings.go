package backend

import (
	"context"
	"net/http"

	"github.com/jackc/pgx/v5"
)

const (
	maxMCPResultKiB     = 4096
	mcpCallSettingsPath = "/v1/admin/mcp-call-settings"
)

type mcpCallSettings struct {
	Limit    int   `json:"limit"`
	Revision int64 `json:"revision"`
}

func readMCPCallSettings(ctx context.Context, db database) (mcpCallSettings, error) {
	var settings mcpCallSettings
	err := db.QueryRow(ctx, "SELECT result_limit_kib,revision FROM mcp_call_settings WHERE singleton").
		Scan(&settings.Limit, &settings.Revision)
	return settings, err
}

func (s *Service) getMCPCallSettings(r *request) error {
	settings, err := readMCPCallSettings(r.Context(), s.db)
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, settings)
}

func (s *Service) updateMCPCallSettings(r *request) error {
	bad := invalid("请填写 1 到 4096 KiB 的 MCP 结果上限及当前设置修订号。")
	body, err := r.body(4096, true, bad, llmTooLarge)
	if err != nil {
		return err
	}
	limit := int(integer(body["limit"], maxMCPResultKiB))
	revision := integer(body["revision"], 1<<53-1)
	if !allowedFields(body, "limit", "revision") || limit == 0 || revision == 0 {
		return bad
	}
	ctx := r.Context()
	settings, err := asOwner(r, s.db, func(tx pgx.Tx) (mcpCallSettings, error) {
		var current mcpCallSettings
		err := tx.QueryRow(ctx, "SELECT result_limit_kib,revision FROM mcp_call_settings WHERE singleton FOR UPDATE").
			Scan(&current.Limit, &current.Revision)
		if err != nil {
			return current, err
		}
		if revision != current.Revision {
			return current, problem(409, "REVISION_CONFLICT", "MCP 结果上限已更新，请重新加载。")
		}
		if limit == current.Limit {
			return current, nil
		}
		updated := mcpCallSettings{Limit: limit}
		err = tx.QueryRow(ctx, `UPDATE mcp_call_settings SET result_limit_kib=$1,revision=revision+1
			WHERE singleton RETURNING revision`, limit).Scan(&updated.Revision)
		if err != nil {
			return current, err
		}
		return updated, audit(ctx, tx, r.account.ID, r.id, "mcp.call.settings", "mcp-call-settings", "success",
			object{"previousLimitKiB": current.Limit, "limitKiB": limit, "revision": updated.Revision}, nil)
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, settings)
}
