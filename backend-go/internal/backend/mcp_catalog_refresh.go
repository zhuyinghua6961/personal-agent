package backend

import (
	"context"
	"errors"
	"log"
	"net/http"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

const mcpCatalogRefreshInterval = 6 * time.Hour
const mcpCatalogRetryInterval = 15 * time.Minute

const mcpActiveConnection = `c.enabled AND EXISTS (SELECT 1 FROM accounts a WHERE a.id=c.account_id AND a.status='active')
	AND (c.template IS NULL OR EXISTS (
	SELECT 1 FROM mcp_template_settings t WHERE t.id=c.template AND t.enabled AND t.revision=c.template_revision))`

// Keep the selection in tools when a tool disappears. Only the subset still
// offered by the server is callable. A selected tool can return in a later list.
func refreshMCPCatalog(ctx context.Context, db database, account string, connection mcpConnection, live []mcpTool, checked time.Time, code string) error {
	tools := slices.Clone(connection.Tools)
	missing := []string{}
	if code == "" {
		for i, selected := range tools {
			j := slices.IndexFunc(live, func(tool mcpTool) bool { return tool.Name == selected.Name })
			if j < 0 {
				missing = append(missing, selected.Name)
			} else {
				tools[i] = live[j]
			}
		}
	}
	interval := mcpCatalogRefreshInterval
	if code != "" {
		interval = mcpCatalogRetryInterval
	}
	_, err := db.Exec(ctx, `UPDATE mcp_connections c SET
		catalog_changed_at=CASE WHEN $7='' AND (tools IS DISTINCT FROM $4 OR catalog_missing_tools IS DISTINCT FROM $5)
			THEN $6 ELSE catalog_changed_at END,
		tools=CASE WHEN $7='' THEN $4 ELSE tools END,
		catalog_missing_tools=CASE WHEN $7='' THEN $5 ELSE catalog_missing_tools END,
		catalog_checked_at=$6,catalog_error=NULLIF($7,''),catalog_next_check_at=$8
		WHERE c.id=$1 AND c.account_id=$2 AND c.revision=$3 AND `+mcpActiveConnection+`
		AND (catalog_checked_at IS NULL OR catalog_checked_at<$6)`,
		connection.ID, account, connection.Revision, tools, missing, checked, code, checked.Add(interval))
	return err
}

func (s *Service) MaintainMCPCatalog(ctx context.Context) {
	if _, err := mcpCipher(); err != nil {
		return
	}
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		for range 12 {
			didWork, err := s.checkNextMCPCatalog(ctx, checkMCPCatalog)
			if err != nil && ctx.Err() == nil {
				log.Printf("MCP catalog refresh failed (%T)", err)
			}
			if err != nil || !didWork {
				break
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *Service) checkNextMCPCatalog(ctx context.Context, check func(context.Context, string, mcpConnection) ([]mcpTool, string)) (bool, error) {
	settings := timeouts.Current()
	control, cancel := context.WithTimeout(ctx, settings.Control)
	defer cancel()
	var id, account string
	var revision int64
	var checked time.Time
	err := s.db.QueryRow(control, `WITH next AS (
		SELECT c.id FROM mcp_connections c WHERE `+mcpActiveConnection+`
		AND COALESCE(c.catalog_next_check_at,'-infinity'::timestamptz)<=clock_timestamp()
		ORDER BY COALESCE(c.catalog_next_check_at,'-infinity'::timestamptz),c.id LIMIT 1 FOR UPDATE SKIP LOCKED
	) UPDATE mcp_connections c SET catalog_next_check_at=clock_timestamp()+($1::double precision*interval '1 second')
	WHERE c.id=(SELECT id FROM next) RETURNING c.id,c.account_id,c.revision,clock_timestamp()`,
		(settings.Standard+2*settings.Control).Seconds()).Scan(&id, &account, &revision, &checked)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	connection, err := readMCPConnection(control, s.db, account, id)
	if errors.Is(err, mcpMissing) || err == nil && (!connection.Enabled || connection.Revision != revision) {
		return true, nil
	}
	if err != nil {
		return true, err
	}
	cancel()

	work, stop := context.WithTimeout(ctx, settings.Standard)
	defer stop()
	tools, code := check(work, account, connection)
	save, done := context.WithTimeout(ctx, settings.Control)
	defer done()
	return true, refreshMCPCatalog(save, s.db, account, connection, tools, checked, code)
}

func mcpConnectionToken(account string, connection mcpConnection) (string, error) {
	if len(connection.secret) == 0 {
		return "", nil
	}
	plain, err := openMCPSecret(mcpSecretScope(account, connection.ID, connection.Endpoint), connection.secret)
	if err != nil {
		return "", err
	}
	defer clear(plain)
	return string(plain), nil
}

func checkMCPCatalog(ctx context.Context, account string, connection mcpConnection) ([]mcpTool, string) {
	token, err := mcpConnectionToken(account, connection)
	if err != nil {
		return nil, "MCP_AUTH_FAILED"
	}
	session, err := openMCP(ctx, connection.Endpoint, token)
	if err == nil {
		defer session.close()
		var tools []mcpTool
		tools, err = session.tools(ctx, connection.Template)
		if err == nil {
			return tools, ""
		}
	}
	code, _, _ := mcpFailure(ctx, err)
	return nil, code
}

func (s *Service) getMCPCatalogRefresh(r *request) error {
	ctx := r.Context()
	var active, failed int
	if err := s.db.QueryRow(ctx, `SELECT count(*),count(*) FILTER (WHERE catalog_error IS NOT NULL)
		FROM mcp_connections c WHERE `+mcpActiveConnection).Scan(&active, &failed); err != nil {
		return err
	}
	items, err := queryRows(ctx, s.db, `SELECT c.id,c.name,c.catalog_checked_at,c.catalog_changed_at,
		COALESCE(c.catalog_error,''),cardinality(c.catalog_missing_tools) FROM mcp_connections c WHERE `+mcpActiveConnection+`
		ORDER BY (c.catalog_error IS NOT NULL) DESC,c.catalog_checked_at DESC NULLS LAST,c.id LIMIT 25`,
		func(row rowScanner) (object, error) {
			var id, name, code string
			var checked, changed *time.Time
			var missing int
			err := row.Scan(&id, &name, &checked, &changed, &code, &missing)
			message := ""
			if code != "" {
				message = mcpPublicError(code)
			}
			return object{"id": id, "name": name, "checkedAt": checked, "changedAt": changed,
				"errorCode": code, "error": message, "missing": missing}, err
		})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, object{"active": active, "failed": failed, "items": items})
}

func mcpNeedsReplan(code string) bool {
	return oneOf(code, "MCP_ARGUMENTS_CHANGED", "MCP_TOOL_CHANGED")
}

// Keep the turn's original aliases and permitted tool names even when another
// Agent is concurrently using that turn's catalog.
func (e turnExecution) reloadTurnMCPTools(ctx context.Context, previous map[string]mcpInvocation) (map[string]mcpInvocation, error) {
	connections := map[mcpRevision]mcpConnection{}
	catalog := make(map[string]mcpInvocation, len(previous))
	for alias, call := range previous {
		connection, seen := connections[call.Revision]
		if !seen {
			var err error
			connection, err = readMCPConnection(ctx, e.db, e.turn.accountID, call.Revision.ID)
			if err != nil && !errors.Is(err, mcpMissing) {
				return nil, err
			}
			connections[call.Revision] = connection
		}
		if !mcpCurrent(connection, call.Revision) || slices.Contains(connection.missingTools, call.Tool.Name) {
			continue
		}
		for _, tool := range connection.Tools {
			if tool.Name == call.Tool.Name {
				call.Tool = tool
				catalog[alias] = call
				break
			}
		}
	}
	return catalog, nil
}
