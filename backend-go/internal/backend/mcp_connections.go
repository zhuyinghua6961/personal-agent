package backend

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

var (
	mcpInvalid     = problem(400, "MCP_INVALID_CONFIGURATION", "请检查 MCP 连接配置。")
	mcpMissing     = problem(404, "MCP_CONNECTION_NOT_FOUND", "找不到此 MCP 连接。")
	mcpChanged     = problem(409, "MCP_CONNECTION_CHANGED", "连接已更新，请刷新后重试。")
	mcpUnavailable = problem(503, "MCP_UNAVAILABLE", "MCP 连接暂不可用。")
	mcpStale       = problem(409, "MCP_CONFIRMATION_STALE", "确认已失效，请重新发送问题。")
)

type mcpConnection struct {
	ID               string     `json:"id"`
	Name             string     `json:"name"`
	Endpoint         string     `json:"endpoint"`
	Template         string     `json:"template,omitempty"`
	Enabled          bool       `json:"enabled"`
	Automatic        bool       `json:"automatic"`
	Revision         int64      `json:"revision"`
	TemplateRevision int64      `json:"-"`
	Tools            []mcpTool  `json:"tools"`
	TestedAt         *time.Time `json:"testedAt,omitempty"`
	TestError        string     `json:"testError,omitempty"`
	HasToken         bool       `json:"hasToken"`
	secret           []byte
	missingTools     []string
}

const mcpConnectionsSQL = `SELECT c.id::text,c.name,c.endpoint,coalesce(c.template,''),c.enabled AND (c.template IS NULL OR (t.enabled AND c.template_revision=t.revision)),c.automatic,c.revision,coalesce(c.template_revision,0),c.tools,c.tested_at,coalesce(c.test_error,''),c.secret,c.catalog_missing_tools
	FROM mcp_connections c LEFT JOIN mcp_template_settings t ON t.id=c.template WHERE c.account_id=$1`

func scanMCPConnection(row rowScanner) (mcpConnection, error) {
	var c mcpConnection
	err := row.Scan(&c.ID, &c.Name, &c.Endpoint, &c.Template, &c.Enabled, &c.Automatic, &c.Revision, &c.TemplateRevision, &c.Tools, &c.TestedAt, &c.TestError, &c.secret, &c.missingTools)
	c.HasToken = len(c.secret) > 0
	return c, err
}

func readMCPConnection(ctx context.Context, db database, account, id string) (mcpConnection, error) {
	c, err := scanMCPConnection(db.QueryRow(ctx, mcpConnectionsSQL+" AND c.id=$2", account, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return c, mcpMissing
	}
	return c, err
}

func mcpCipher() (cipher.AEAD, error) {
	key, err := base64.StdEncoding.DecodeString(os.Getenv("MCP_CREDENTIAL_KEY"))
	if err != nil || len(key) != 32 {
		return nil, mcpUnavailable
	}
	defer clear(key)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCMWithRandomNonce(block)
}

func sealMCP(scope string, plain []byte) ([]byte, error) {
	aead, err := mcpCipher()
	if err != nil {
		return nil, err
	}
	return aead.Seal(nil, nil, plain, []byte(scope)), nil
}

func openMCPSecret(scope string, sealed []byte) ([]byte, error) {
	aead, err := mcpCipher()
	if err != nil {
		return nil, err
	}
	plain, err := aead.Open(nil, nil, sealed, []byte(scope))
	if err != nil {
		return nil, mcpUnavailable
	}
	return plain, nil
}

func mcpSecretScope(account, id, endpoint string) string {
	return "mcp-secret\x00" + account + "\x00" + id + "\x00" + endpoint
}

type mcpCandidate struct {
	Name             string    `json:"name"`
	Endpoint         string    `json:"endpoint"`
	Template         string    `json:"template"`
	TemplateRevision int64     `json:"templateRevision"`
	Tools            []mcpTool `json:"tools"`
}

func (s *Service) mcpRoutes(handle func(string, string, endpoint)) {
	const path = "/v1/mcp/connections"
	handle("GET", path, s.listMCPConnections)
	handle("POST", path, s.createMCPConnection)
	handle("POST", path+"/{connectionID}/test", s.testMCPConnection)
	handle("PUT", path+"/{connectionID}", s.saveMCPConnection)
	handle("DELETE", path+"/{connectionID}", s.deleteMCPConnection)
	handle("GET", "/v1/conversations/{id}/turns/{turnID}/mcp-confirmation", s.getMCPConfirmation)
	handle("GET", mcpCallSettingsPath, ownerOnly(s.getMCPCallSettings))
	handle("PUT", mcpCallSettingsPath, ownerOnly(s.updateMCPCallSettings))
	handle("GET", "/v1/admin/mcp-catalog-refresh", ownerOnly(s.getMCPCatalogRefresh))
	handle("GET", "/v1/admin/mcp-templates", ownerOnly(s.getMCPTemplate))
	handle("PUT", "/v1/admin/mcp-templates/github", ownerOnly(s.setMCPTemplate))
}

func (s *Service) listMCPConnections(r *request) error {
	if _, err := mcpCipher(); err != nil {
		return r.json(200, object{"available": false, "items": []mcpConnection{}, "github": false})
	}
	ctx := r.Context()
	items, err := queryRows(ctx, s.db, mcpConnectionsSQL+" ORDER BY lower(c.name),c.id", scanMCPConnection, r.account.ID)
	if err != nil {
		return err
	}
	var github bool
	if err := s.db.QueryRow(ctx, "SELECT enabled FROM mcp_template_settings WHERE id='github'").Scan(&github); err != nil {
		return err
	}
	if items == nil {
		items = []mcpConnection{}
	}
	return r.json(200, object{"available": true, "items": items, "github": github})
}

func (s *Service) createMCPConnection(r *request) error {
	if _, err := mcpCipher(); err != nil {
		return err
	}
	id, err := transaction(r.Context(), s.db, pgx.TxOptions{}, func(tx pgx.Tx) (string, error) {
		var account string
		if err := tx.QueryRow(r.Context(), "SELECT id FROM accounts WHERE id=$1 FOR UPDATE", r.account.ID).Scan(&account); err != nil {
			return "", err
		}
		var id string
		err := tx.QueryRow(r.Context(), "SELECT id::text FROM mcp_connections WHERE account_id=$1 AND name='' LIMIT 1", account).Scan(&id)
		if err == nil {
			return id, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return "", err
		}
		var count int
		if err := tx.QueryRow(r.Context(), "SELECT count(*) FROM mcp_connections WHERE account_id=$1", account).Scan(&count); err != nil {
			return "", err
		}
		if count >= 24 {
			return "", problem(422, "MCP_CONNECTION_LIMIT", "最多可保存 24 个 MCP 连接。")
		}
		id = uuid.NewString()
		_, err = tx.Exec(r.Context(), `INSERT INTO mcp_connections (id,account_id,name,endpoint) VALUES ($1,$2,'','')`, id, account)
		return id, err
	})
	if err != nil {
		return err
	}
	return r.json(201, object{"id": id, "revision": 1})
}

func readMCPBody(r *request, payload any) error {
	if _, err := r.body(32<<10, true, mcpInvalid, llmTooLarge); err != nil {
		return err
	}
	decoder := json.NewDecoder(strings.NewReader(string(r.rawBody)))
	decoder.DisallowUnknownFields()
	if decoder.Decode(payload) != nil {
		return mcpInvalid
	}
	return nil
}

func (s *Service) testMCPConnection(r *request) error {
	if _, err := mcpCipher(); err != nil {
		return err
	}
	var input struct {
		Name     string  `json:"name"`
		Endpoint string  `json:"endpoint"`
		Template string  `json:"template"`
		Revision int64   `json:"revision"`
		Token    *string `json:"token"`
	}
	if err := readMCPBody(r, &input); err != nil {
		return err
	}
	id, account := r.param("connectionID"), r.account.ID
	if !uuidPattern.MatchString(id) || !validText(input.Name, 64) || strings.ContainsAny(input.Name, "\r\n") || !oneOf(input.Template, "", "github") {
		return mcpInvalid
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeouts.Current().Standard)
	defer cancel()
	active, err := readMCPConnection(ctx, s.db, account, id)
	if err != nil {
		return err
	}
	if active.Revision != input.Revision {
		return mcpChanged
	}
	candidate := mcpCandidate{Name: trim(input.Name), Endpoint: mcpEndpoint(input.Endpoint), Template: input.Template}
	if input.Template == "github" {
		candidate.Endpoint = githubMCPEndpoint
		if err := s.db.QueryRow(ctx, "SELECT revision FROM mcp_template_settings WHERE id='github' AND enabled").Scan(&candidate.TemplateRevision); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return mcpUnavailable
			}
			return err
		}
	}
	if candidate.Endpoint == "" {
		return mcpInvalid
	}
	keyScope := mcpSecretScope(account, id, candidate.Endpoint)
	var token string
	var sealed []byte
	if input.Token != nil {
		token = *input.Token
		if len(token) > 4096 || strings.IndexFunc(token, func(r rune) bool { return r <= 32 || r >= 127 }) >= 0 {
			return mcpInvalid
		}
		if token != "" {
			sealed, err = sealMCP(keyScope, []byte(token))
			if err != nil {
				return err
			}
		}
	} else if active.Endpoint == candidate.Endpoint && active.Template == candidate.Template && active.HasToken {
		plain, err := openMCPSecret(keyScope, active.secret)
		if err != nil {
			return err
		}
		token = string(plain)
		clear(plain)
		sealed = active.secret
	}
	if candidate.Template == "github" && token == "" {
		return problem(400, "MCP_AUTH_FAILED", "请输入 GitHub 访问令牌。")
	}
	testID := uuid.NewString()
	change, err := s.db.Exec(ctx, `UPDATE mcp_connections SET candidate_id=$4,candidate=NULL,candidate_secret=NULL WHERE account_id=$1 AND id=$2 AND revision=$3`, account, id, input.Revision, testID)
	if err != nil {
		return err
	}
	if change.RowsAffected() == 0 {
		return mcpChanged
	}
	session, err := openMCP(ctx, candidate.Endpoint, token)
	if err == nil {
		candidate.Tools, err = session.tools(ctx, candidate.Template)
		session.close()
	}
	storeCtx, stop := context.WithTimeout(r.Context(), timeouts.Current().Control)
	defer stop()
	if err != nil {
		code, status, _ := mcpFailure(ctx, err)
		if _, storeErr := s.db.Exec(storeCtx, `UPDATE mcp_connections SET tested_at=now(),test_error=$4 WHERE account_id=$1 AND id=$2 AND candidate_id=$3`, account, id, testID, code); storeErr != nil {
			return storeErr
		}
		if status == http.StatusUnauthorized {
			status = http.StatusUnprocessableEntity
		}
		return problem(status, code, mcpPublicError(code))
	}
	change, err = s.db.Exec(storeCtx, `UPDATE mcp_connections SET candidate=$4,candidate_secret=$5,tested_at=now(),test_error=NULL WHERE account_id=$1 AND id=$2 AND candidate_id=$3`, account, id, testID, candidate, sealed)
	if err != nil {
		return err
	}
	if change.RowsAffected() == 0 {
		return mcpChanged
	}
	return r.json(200, object{"candidateId": testID, "tools": candidate.Tools})
}

func (s *Service) saveMCPConnection(r *request) error {
	var input struct {
		Revision    int64    `json:"revision"`
		CandidateID string   `json:"candidateId"`
		Tools       []string `json:"tools"`
		Automatic   *bool    `json:"automatic"`
		Enabled     *bool    `json:"enabled"`
	}
	if err := readMCPBody(r, &input); err != nil {
		return err
	}
	id, account := r.param("connectionID"), r.account.ID
	if !uuidPattern.MatchString(id) || input.Revision < 1 {
		return mcpInvalid
	}
	ctx := r.Context()
	if input.CandidateID == "" {
		if input.Enabled == nil && input.Automatic == nil {
			return mcpInvalid
		}
		change, err := s.db.Exec(ctx, `UPDATE mcp_connections SET automatic=coalesce($4,automatic),enabled=coalesce($5,enabled),revision=revision+1,candidate=NULL,candidate_secret=NULL,candidate_id=NULL
			WHERE account_id=$1 AND id=$2 AND revision=$3 AND ($5 IS DISTINCT FROM true OR (jsonb_array_length(tools)>0 AND (template IS NULL OR EXISTS(SELECT 1 FROM mcp_template_settings t WHERE t.id=template AND t.enabled AND t.revision=template_revision))))`, account, id, input.Revision, input.Automatic, input.Enabled)
		if err != nil {
			return err
		}
		if change.RowsAffected() == 0 {
			return mcpChanged
		}
	} else {
		if !uuidPattern.MatchString(input.CandidateID) || len(input.Tools) == 0 || len(input.Tools) > 12 {
			return mcpInvalid
		}
		_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
			var candidate mcpCandidate
			var secret []byte
			err := tx.QueryRow(ctx, `SELECT candidate,candidate_secret FROM mcp_connections WHERE account_id=$1 AND id=$2 AND revision=$3 AND candidate_id=$4 AND candidate IS NOT NULL FOR UPDATE`, account, id, input.Revision, input.CandidateID).Scan(&candidate, &secret)
			if errors.Is(err, pgx.ErrNoRows) {
				return struct{}{}, mcpChanged
			}
			if err != nil {
				return struct{}{}, err
			}
			if candidate.Template != "" {
				var valid bool
				if err := tx.QueryRow(ctx, `SELECT enabled AND revision=$2 FROM mcp_template_settings WHERE id=$1 FOR SHARE`, candidate.Template, candidate.TemplateRevision).Scan(&valid); err != nil {
					return struct{}{}, err
				} else if !valid {
					return struct{}{}, mcpChanged
				}
			}
			tools := slices.DeleteFunc(candidate.Tools, func(tool mcpTool) bool { return !slices.Contains(input.Tools, tool.Name) })
			if len(tools) != len(input.Tools) {
				return struct{}{}, mcpInvalid
			}
			_, err = tx.Exec(ctx, `UPDATE mcp_connections SET name=$3,endpoint=$4,template=nullif($5,''),template_revision=nullif($6,0),secret=$7,tools=$8,automatic=coalesce($9,automatic),enabled=true,revision=revision+1,candidate=NULL,candidate_secret=NULL,candidate_id=NULL,
				catalog_missing_tools='{}',catalog_checked_at=NULL,catalog_error=NULL,catalog_changed_at=NULL,catalog_next_check_at=NULL WHERE account_id=$1 AND id=$2`,
				account, id, candidate.Name, candidate.Endpoint, candidate.Template, candidate.TemplateRevision, secret, tools, input.Automatic)
			return struct{}{}, err
		})
		if err != nil {
			return err
		}
	}
	c, err := readMCPConnection(ctx, s.db, account, id)
	if err != nil {
		return err
	}
	return r.json(200, c)
}

func (s *Service) deleteMCPConnection(r *request) error {
	id := r.param("connectionID")
	if !uuidPattern.MatchString(id) {
		return mcpMissing
	}
	if _, err := s.db.Exec(r.Context(), "DELETE FROM mcp_connections WHERE account_id=$1 AND id=$2", r.account.ID, id); err != nil {
		return err
	}
	return r.json(200, object{"deleted": true})
}

func (s *Service) getMCPTemplate(r *request) error {
	var enabled bool
	var revision int64
	if err := s.db.QueryRow(r.Context(), "SELECT enabled,revision FROM mcp_template_settings WHERE id='github'").Scan(&enabled, &revision); err != nil {
		return err
	}
	return r.json(200, object{"enabled": enabled, "revision": revision})
}

func (s *Service) setMCPTemplate(r *request) error {
	var input struct {
		Enabled  *bool `json:"enabled"`
		Revision int64 `json:"revision"`
	}
	if err := readMCPBody(r, &input); err != nil {
		return err
	}
	if input.Enabled == nil || input.Revision < 1 {
		return mcpInvalid
	}
	if *input.Enabled {
		if _, err := mcpCipher(); err != nil {
			return err
		}
	}
	_, err := transaction(r.Context(), s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		result, err := tx.Exec(r.Context(), "UPDATE mcp_template_settings SET enabled=$1,revision=revision+1 WHERE id='github' AND revision=$2", input.Enabled, input.Revision)
		if err != nil {
			return struct{}{}, err
		}
		if result.RowsAffected() == 0 {
			return struct{}{}, mcpChanged
		}
		return struct{}{}, audit(r.Context(), tx, r.account.ID, r.id, "mcp.template.update", "github", "success", object{"enabled": *input.Enabled}, nil)
	})
	if err != nil {
		return err
	}
	return s.getMCPTemplate(r)
}

func mcpFailure(ctx context.Context, err error) (string, int, *time.Time) {
	var httpError *mcpHTTPError
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return "MCP_TIMEOUT", http.StatusGatewayTimeout, nil
	case errors.As(err, &httpError):
		switch httpError.status {
		case 401:
			return "MCP_AUTH_FAILED", 401, nil
		case 403:
			return "MCP_PERMISSION_DENIED", 403, nil
		case 429:
			return "MCP_RATE_LIMITED", 429, httpError.retryAt
		}
		return "MCP_CONNECTION_FAILED", http.StatusBadGateway, nil
	case errors.Is(err, errMCPBody):
		return "MCP_RESULT_LIMIT", 502, nil
	default:
		return "MCP_PROTOCOL_ERROR", 502, nil
	}
}

func mcpPublicError(code string) string {
	switch code {
	case "MCP_NETWORK_NOT_ALLOWED":
		return agentMCPNetworkDenied.Message
	case "MCP_AUTH_FAILED":
		return "授权已失效或凭证无效，请更新凭证。"
	case "MCP_PERMISSION_DENIED":
		return "当前凭证没有访问权限。"
	case "MCP_RATE_LIMITED":
		return "请求过于频繁，请稍后重试。"
	case "MCP_TIMEOUT":
		return "服务响应超时。"
	case "MCP_CONFIRMATION_SKIPPED":
		return "用户跳过了本次调用。"
	case "MCP_CONFIRMATION_EXPIRED":
		return "本次调用等待确认已到期。"
	case "MCP_CONNECTION_CHANGED":
		return "连接已更新，请重新选择。"
	case "MCP_TOOL_CHANGED":
		return "已选工具当前不可用，工具清单已刷新。"
	case "MCP_ARGUMENTS_CHANGED":
		return "工具参数已更新，需要按最新清单重新准备此次查询。"
	case "MCP_RESPONSE_LIMIT":
		return "MCP 响应超出传输大小上限。工具支持分页时，可减小每页条数。"
	case "MCP_RESULT_LIMIT":
		return "工具结果超出大小上限。工具支持分页时，可减小每页条数。"
	case "MCP_TOOL_FAILED":
		return "工具执行失败。"
	case "MCP_CONTEXT_LIMIT":
		return "回答上下文空间不足，部分工具结果未使用。"
	case "MCP_CONNECTION_FAILED":
		return "无法连接 MCP 服务。"
	case "MCP_CONNECTION_REQUIRED":
		return "请配置或手动选择对应的 MCP 连接。"
	case "MCP_SOURCE_REQUIRED":
		return "请手动选择要查询的 MCP 数据源。"
	case "MCP_INVALID_ARGUMENTS":
		return "工具参数不符合要求。"
	case "MCP_SKILL_UNSUPPORTED":
		return "请在普通对话中使用 MCP 工具。"
	default:
		return "服务未返回可用的 MCP 响应，请检查连接地址。"
	}
}
