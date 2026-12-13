package backend

import (
	"context"
	_ "embed"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"personal-agent/backend-go/internal/timeouts"
)

const (
	builtinOrigin    = "https://api.deepseek.com"
	builtinProvider  = "builtin-deepseek"
	builtinToolsPath = "/internal/v1/builtin-tools/"
)

var builtinCredential = binding{builtinProvider, builtinOrigin}

//go:embed builtin_ocr_sample.png
var builtinOCRSample []byte

type builtinKind string

const (
	webSearch builtinKind = "web_search"
	webFetch  builtinKind = "web_fetch"
	ocr       builtinKind = "ocr"
)

type builtinSearchInput struct {
	Query string `json:"query"`
	Count int    `json:"count"`
}

type builtinFetchInput struct {
	URL string `json:"url"`
}

type builtinImage struct {
	Image     []byte `json:"image"`
	MediaType string `json:"mediaType"`
}

type builtinPage struct {
	Index        int
	Text         string
	FinishReason string
}

type builtinSource struct {
	URL     string `json:"url"`
	Title   string `json:"title"`
	Text    string `json:"text"`
	Clipped bool   `json:"sourceClipped,omitempty"`
}

type builtinResult struct {
	ReturnedCount *int
	ErrorCode     string
	Pages         []builtinPage
	Sources       []builtinSource
}

func (c *runtimeClient) builtinTool(ctx context.Context, id string, kind builtinKind, input any) builtinResult {
	timeout := timeouts.Current().Standard
	path := string(kind)
	switch kind {
	case ocr:
		timeout = timeouts.Current().Recognition
	case webSearch:
		path = "search"
	case webFetch:
		path = "fetch"
	}
	var result builtinResult
	err := c.postJSONWithTimeout(ctx, builtinToolsPath+path, id, input, &result, timeout)
	if errors.Is(err, upstreamTimeout) {
		result.ErrorCode = "BUILTIN_TIMEOUT"
	} else if err != nil {
		result.ErrorCode = "BUILTIN_UPSTREAM_ERROR"
	}
	return result
}

func waitBuiltinRetry(ctx context.Context, minimumAttempt time.Duration) bool {
	delay := timeouts.Current().Control / 5
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) < delay+minimumAttempt {
		return false
	}
	return ctx.Err() == nil && pause(ctx, delay) && ctx.Err() == nil
}

func builtinCredentialStatus(ctx context.Context, db database) (bool, error) {
	var configured bool
	err := db.QueryRow(ctx, "SELECT credential_ref IS NOT NULL FROM builtin_tool_settings WHERE singleton").Scan(&configured)
	return configured, err
}

func (m *modelConfig) builtinRoutes(handle func(string, string, endpoint)) {
	const root = "/v1/admin/builtin-tools"
	handle("GET", root, m.builtinState)
	handle("PUT", root+"/credential", ownerOnly(m.saveBuiltinCredential))
	handle("POST", root+"/{kind}/test", ownerOnly(m.testBuiltinTool))
	handle("GET", builtinToolsPath+"credential", m.internalBuiltinCredential)
}

func (m *modelConfig) builtinState(r *request) error {
	ctx := r.Context()
	configured, err := builtinCredentialStatus(ctx, m.db)
	if err != nil {
		return err
	}
	tests, err := queryRows(ctx, m.db, `SELECT t.capability,t.tested_at,t.duration_ms,COALESCE(t.error_code,''),
		t.credential_revision=s.credential_revision FROM builtin_tool_tests t CROSS JOIN builtin_tool_settings s WHERE s.singleton`,
		func(row rowScanner) (object, error) {
			var kind, code string
			var at time.Time
			var elapsed int64
			var current bool
			err := row.Scan(&kind, &at, &elapsed, &code, &current)
			return object{"kind": kind, "testedAt": isoTime(at), "durationMs": elapsed, "errorCode": code,
				"ok": code == "", "currentCredential": current}, err
		})
	if err != nil {
		return err
	}
	return r.json(200, object{"hasApiKey": configured, "tests": tests})
}

func (m *modelConfig) saveBuiltinCredential(r *request) error {
	body, err := modelBody(r, "apiKey")
	if err != nil {
		return err
	}
	key, ok := body["apiKey"].(string)
	if !ok || (key != "" && !validCredentialKey(key)) {
		return modelInvalid
	}
	ctx := r.Context()
	configured, err := asOwner(r, m.db, func(tx pgx.Tx) (bool, error) {
		if key == "" {
			return builtinCredentialStatus(ctx, tx)
		}
		store, err := configuredCredentials()
		if err != nil {
			return false, credentialUnavailable
		}
		ref, err := store.write(ctx, builtinCredential, key)
		if err != nil {
			return false, err
		}
		_, err = tx.Exec(ctx, `UPDATE builtin_tool_settings SET credential_ref=$1,
			credential_revision=credential_revision+1 WHERE singleton`, ref)
		if err != nil {
			return false, err
		}
		return true, audit(ctx, tx, r.account.ID, r.id, "builtin_tools.credential_update", builtinProvider,
			"success", object{"hasApiKey": true}, nil)
	})
	if err != nil {
		return err
	}
	return r.json(200, object{"hasApiKey": configured})
}

func (m *modelConfig) internalBuiltinCredential(r *request) error {
	r.ResponseWriter.Header().Set("Cache-Control", "no-store")
	if err := m.authorizeConfigRead(r); err != nil {
		return err
	}
	var ref *string
	if err := m.db.QueryRow(r.Context(), "SELECT credential_ref FROM builtin_tool_settings WHERE singleton").Scan(&ref); err != nil {
		return err
	}
	return r.json(200, object{"credentialRef": ref})
}

func (m *modelConfig) testBuiltinTool(r *request) error {
	kind := r.param("kind")
	var sample any
	var tool builtinKind
	switch kind {
	case "asr":
	case "ocr":
		tool = ocr
		sample = builtinImage{builtinOCRSample, "image/png"}
	case "search":
		tool, sample = webSearch, builtinSearchInput{Query: "DeepSeek API documentation", Count: 1}
	case "fetch":
		tool, sample = webFetch, builtinFetchInput{URL: "https://example.com/"}
	default:
		return notFound
	}
	ctx := r.Context()
	var revision int64
	if err := m.db.QueryRow(ctx, "SELECT credential_revision FROM builtin_tool_settings WHERE singleton").Scan(&revision); err != nil {
		return err
	}
	start := time.Now()
	var result builtinResult
	if kind == "asr" {
		result.ErrorCode = m.runtime.builtinASR(ctx, r.id, builtinASRSample).ErrorCode
	} else {
		result = m.runtime.builtinTool(ctx, r.id, tool, sample)
	}
	if kind == "ocr" && result.ErrorCode == "" {
		switch {
		case len(result.Pages) != 1 || trim(result.Pages[0].Text) == "":
			result.ErrorCode = "BUILTIN_INVALID_RESPONSE"
		case result.Pages[0].FinishReason == "length":
			result.ErrorCode = "OCR_OUTPUT_TRUNCATED"
		}
	}
	duration := time.Since(start).Milliseconds()
	state, err := asOwner(r, m.db, func(tx pgx.Tx) (object, error) {
		var current int64
		if err := tx.QueryRow(ctx, "SELECT credential_revision FROM builtin_tool_settings WHERE singleton FOR SHARE").Scan(&current); err != nil {
			return nil, err
		}
		if current != revision {
			return nil, problem(409, "BUILTIN_CREDENTIAL_CHANGED", "密钥已更新，请重新测试。")
		}
		var tested time.Time
		err := tx.QueryRow(ctx, `INSERT INTO builtin_tool_tests AS t
			(capability,credential_revision,duration_ms,error_code) VALUES ($1,$2,$3,NULLIF($4,''))
			ON CONFLICT (capability) DO UPDATE SET credential_revision=EXCLUDED.credential_revision,
				tested_at=EXCLUDED.tested_at,duration_ms=EXCLUDED.duration_ms,error_code=EXCLUDED.error_code
			RETURNING tested_at`, kind, revision, duration, result.ErrorCode).Scan(&tested)
		if err != nil {
			return nil, err
		}
		outcome := "success"
		if result.ErrorCode != "" {
			outcome = "failure"
		}
		return object{"kind": kind, "ok": result.ErrorCode == "", "errorCode": result.ErrorCode, "durationMs": duration,
				"testedAt": isoTime(tested), "currentCredential": true},
			audit(ctx, tx, r.account.ID, r.id, "builtin_tools.test", kind, outcome,
				object{"errorCode": result.ErrorCode, "durationMs": duration}, nil)
	})
	if err != nil {
		return err
	}
	return r.json(200, state)
}
