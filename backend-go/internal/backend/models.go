package backend

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
	"net/http"
	"os"
	"personal-agent/backend-go/internal/timeouts"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"gopkg.in/yaml.v3"
)

var (
	modelUninitialized       = problem(503, "MODEL_CONFIG_UNINITIALIZED", "模型配置尚未初始化")
	versionMissing           = problem(404, "MODEL_CONFIG_VERSION_NOT_FOUND", "模型配置版本不存在")
	modelRevisionConflict    = problem(409, "REVISION_CONFLICT", "模型配置已更新，请重新加载")
	configRuntimeUnavailable = problem(502, "UPSTREAM_ERROR", "模型服务暂时不可用")
	readBearer               = regexp.MustCompile(`(?i)^Bearer +([^ ]+)$`)
)

type modelConfig struct {
	db          *pgxpool.Pool
	runtime     *runtimeClient
	readToken   [32]byte
	path, actor string
	mu          sync.Mutex
	credentials credentialStore
	cachePrices map[string]modelTokenPrice
	ready       bool
}

func newModelConfig(db *pgxpool.Pool, runtime *runtimeClient) (*modelConfig, error) {
	path, token := os.Getenv("MODEL_CONFIG_YAML_PATH"), os.Getenv("MODEL_CONFIG_READ_TOKEN")
	if path == "" && token == "" {
		return nil, nil
	}
	if runtime == nil || !bearerToken.MatchString(token) || token == runtime.token {
		return nil, fmt.Errorf("configure distinct model configuration read and Runtime service credentials")
	}
	return &modelConfig{db: db, runtime: runtime, path: path, actor: os.Getenv("MODEL_CONFIG_BOOTSTRAP_ACTOR_ID"),
		readToken: sha256.Sum256([]byte(token)), cachePrices: loadModelCachePrices(os.Getenv("MODEL_CACHE_PRICES_USD"))}, nil
}

func activeVersion(ctx context.Context, db database) (*string, error) {
	var version string
	err := db.QueryRow(ctx, "SELECT version_id FROM model_config_active WHERE singleton").Scan(&version)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &version, err
}

func (m *modelConfig) active(ctx context.Context) (*string, error) {
	if m == nil {
		return nil, nil
	}
	if err := m.prepare(ctx); err != nil {
		return nil, err
	}
	active, err := activeVersion(ctx, m.db)
	if err == nil && active == nil {
		err = modelUninitialized
	}
	return active, err
}

func hasYAMLAlias(n *yaml.Node) bool {
	if n.Kind == yaml.AliasNode {
		return true
	}
	for _, child := range n.Content {
		if hasYAMLAlias(child) {
			return true
		}
	}
	return false
}

func (m *modelConfig) prepare(ctx context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ready {
		return nil
	}
	credentials, err := configuredCredentials()
	if err != nil {
		return err
	}
	m.credentials = credentials
	active, err := activeVersion(ctx, m.db)
	if err != nil {
		return err
	}
	if active == nil {
		if err := m.initialize(ctx); err != nil {
			return err
		}
	}
	m.ready = true
	return nil
}

func (m *modelConfig) initialize(ctx context.Context) error {
	_, err := transaction(ctx, m.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var done struct{}
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(1927461002)"); err != nil {
			return done, err
		}
		active, err := activeVersion(ctx, tx)
		if err != nil || active != nil {
			return done, err
		}
		if m.path == "" || m.actor == "" {
			return done, problem(503, "MODEL_CONFIG_UNINITIALIZED", "请配置初始模型 YAML 和初始化操作者")
		}
		data, err := os.ReadFile(m.path)
		var node yaml.Node
		if err != nil || yaml.Unmarshal(data, &node) != nil || hasYAMLAlias(&node) {
			return done, problem(503, "MODEL_CONFIG_UNINITIALIZED", "读取初始模型 YAML 失败")
		}
		var doc object
		if node.Decode(&doc) != nil || doc == nil {
			return done, modelInvalid
		}
		providers, keys, err := parseProviders(doc["providers"], true)
		if err != nil {
			return done, err
		}
		for i, key := range keys {
			if key != "" || providers[i].enabled() {
				if err := m.validateProvider(ctx, providers[i]); err != nil {
					return done, err
				}
			}
			if key != "" {
				p := &providers[i]
				p.CredentialRef, err = m.credentials.write(ctx, p.binding(), key)
				if err != nil {
					return done, err
				}
			}
		}
		if err := m.validateVersion(ctx, providers); err != nil {
			return done, err
		}
		m.identifyReasoning(ctx, providers, nil)
		if _, err := tx.Exec(ctx, "INSERT INTO model_config_draft (revision, providers) VALUES (1, $1)", providers); err != nil {
			return done, err
		}
		reason := "YAML 初始化"
		_, err = publishModelVersion(ctx, tx, providers, m.actor, uuid.NewString(), reason, nil, nil)
		return done, err
	})
	return err
}

func (m *modelConfig) validateProvider(ctx context.Context, p provider) error {
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
	defer cancel()
	res, err := m.runtime.call(ctx, "/internal/v1/model-config/validate", "", object{"baseUrl": p.BaseURL, "protocol": p.Protocol})
	if err != nil {
		return configRuntimeUnavailable
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case 204:
		return nil
	case 400:
		return providerRejected
	default:
		return configRuntimeUnavailable
	}
}

func (m *modelConfig) validateVersion(ctx context.Context, providers []provider) error {
	for _, p := range providers {
		if !p.enabled() {
			continue
		}
		if err := m.validateProvider(ctx, p); err != nil {
			return err
		}
		if p.CredentialRef == "" {
			return credentialRequired
		}
		exists, err := m.credentials.exists(ctx, p.binding(), p.CredentialRef)
		if err != nil {
			return err
		}
		if !exists {
			return credentialRequired
		}
	}
	return nil
}

func publishModelVersion(ctx context.Context, tx pgx.Tx, providers []provider, actor, requestID, reason string, previous, rollback *string) (object, error) {
	for _, p := range providers {
		for _, m := range p.Models {
			if m.BillingPrice != nil && !m.BillingPrice.free() && !supportsBillingUsage(p.Protocol, p.IncludeUsage) {
				return nil, problem(422, "MODEL_BILLING_UNSUPPORTED", "计费模型必须向 Runtime 提供最终用量")
			}
		}
	}
	id := uuid.NewString()
	var published time.Time
	err := tx.QueryRow(ctx, `INSERT INTO model_config_versions (id, providers, published_by, reason, rollback_of)
		VALUES ($1,$2,$3,$4,$5) RETURNING published_at`, id, providers, actor, reason, rollback).Scan(&published)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO model_config_active (version_id) VALUES ($1)
		ON CONFLICT (singleton) DO UPDATE SET version_id = EXCLUDED.version_id`, id); err != nil {
		return nil, err
	}
	action := "model_config.publish"
	changes := object{"versionId": id, "previousVersionId": nil}
	if previous != nil {
		changes["previousVersionId"] = *previous
	}
	if rollback != nil {
		action = "model_config.rollback"
		changes["targetVersionId"] = *rollback
	}
	err = audit(ctx, tx, actor, requestID, action, id, "success", changes, &reason)
	return object{"versionId": id, "publishedAt": isoTime(published)}, err
}

func readDraft(ctx context.Context, db database, lock bool) (int64, []provider, error) {
	var revision int64
	var providers []provider
	sql := "SELECT revision, providers FROM model_config_draft WHERE singleton"
	if lock {
		sql += " FOR UPDATE"
	}
	err := db.QueryRow(ctx, sql).Scan(&revision, &providers)
	if errors.Is(err, pgx.ErrNoRows) {
		err = modelUninitialized
	}
	return revision, providers, err
}

func modelVersion(ctx context.Context, db database, id string) ([]provider, error) {
	var providers []provider
	err := db.QueryRow(ctx, "SELECT providers FROM model_config_versions WHERE id=$1", id).Scan(&providers)
	if errors.Is(err, pgx.ErrNoRows) {
		err = versionMissing
	}
	return providers, err
}

func draftCredentialRefs(ctx context.Context, db database, draft []provider) (map[binding]string, error) {
	var active []provider
	err := db.QueryRow(ctx, `SELECT v.providers FROM model_config_active a
		JOIN model_config_versions v ON v.id=a.version_id WHERE a.singleton`).Scan(&active)
	if err != nil {
		return nil, err
	}
	refs := make(map[binding]string, len(active)+len(draft))
	for _, entries := range [][]provider{active, draft} {
		for _, p := range entries {
			if p.CredentialRef != "" {
				refs[p.binding()] = p.CredentialRef
			}
		}
	}
	return refs, nil
}

func replaceDraft(ctx context.Context, db database, providers []provider) (int64, error) {
	var revision int64
	err := db.QueryRow(ctx, "UPDATE model_config_draft SET revision=revision+1, providers=$1 WHERE singleton RETURNING revision", providers).Scan(&revision)
	return revision, err
}

func (s *Service) modelRoutes(handle func(string, string, endpoint)) {
	m := s.models
	if m == nil {
		return
	}
	const root = "/v1/admin/model-config"
	handle("GET", root, m.state)
	handle("GET", root+"/versions", m.listVersions)
	handle("PUT", root+"/draft", ownerOnly(m.saveDraft))
	handle("PUT", root+"/draft/providers/{id}/credential", ownerOnly(m.credential))
	handle("POST", root+"/draft/discover", ownerOnly(m.discover))
	handle("POST", root+"/draft/tests", ownerOnly(m.test))
	handle("POST", root+"/publish", ownerOnly(m.publish(false)))
	handle("POST", root+"/rollback", ownerOnly(m.publish(true)))
	handle("GET", "/internal/v1/model-config/versions/{id}", m.internalVersion)
	handle("POST", "/internal/v1/model-calls", m.recordModelCall)
	m.builtinRoutes(handle)
	if s.billing != nil && s.billing.currency == catalogCurrency {
		m.priceSyncRoutes(handle)
	}
}

func modelBody(r *request, fields ...string) (object, error) {
	body, err := r.body(1<<20, true, modelInvalid, llmTooLarge)
	if err != nil {
		return nil, err
	}
	if !allowedFields(body, fields...) {
		return nil, modelInvalid
	}
	return body, nil
}

func (m *modelConfig) authorizeConfigRead(r *request) error {
	match := readBearer.FindStringSubmatch(r.Request.Header.Get("Authorization"))
	if match == nil {
		return problem(401, "UNAUTHENTICATED", "服务身份验证失败")
	}
	hash := sha256.Sum256([]byte(match[1]))
	if subtle.ConstantTimeCompare(m.readToken[:], hash[:]) != 1 {
		return problem(401, "UNAUTHENTICATED", "服务身份验证失败")
	}
	return nil
}

func (m *modelConfig) internalVersion(r *request) error {
	r.ResponseWriter.Header().Set("Cache-Control", "no-store")
	if err := m.authorizeConfigRead(r); err != nil {
		return err
	}
	id := modelVersionID(r.param("id"))
	if id == "" {
		return modelInvalid
	}
	providers, err := modelVersion(r.Context(), m.db, id)
	if err != nil {
		return err
	}
	return r.json(200, object{"versionId": id, "providers": providers})
}

func (m *modelConfig) state(r *request) error {
	ctx := r.Context()
	if err := m.prepare(ctx); err != nil {
		return err
	}
	var rev int64
	var id string
	var draft, active []provider
	err := m.db.QueryRow(ctx, `SELECT d.revision,d.providers,a.version_id,v.providers
		FROM model_config_draft d CROSS JOIN model_config_active a JOIN model_config_versions v ON v.id=a.version_id`).
		Scan(&rev, &draft, &id, &active)
	if errors.Is(err, pgx.ErrNoRows) {
		return modelUninitialized
	}
	if err != nil {
		return err
	}
	out := object{"billingCurrency": billingCurrency(), "activeVersionId": id, "activeConfig": object{"providers": publicProviders(active)},
		"draft": object{"revision": rev, "providers": publicProviders(draft)}}
	if billingCurrency() == catalogCurrency {
		prices, err := readSyncedModelPrices(ctx, m.db, active, draft)
		if err != nil {
			return err
		}
		out["syncedPrices"] = prices
	}
	return r.json(200, out)
}

func (m *modelConfig) listVersions(r *request) error {
	limit, ok := pageLimit(r.query("limit"), 20, 3, false)
	if !ok {
		return modelInvalid
	}
	var after *int64
	if cursor := r.query("cursor"); cursor != nil {
		n, ok := positiveID(*cursor)
		if !ok {
			return modelInvalid
		}
		after = &n
	}
	ctx := r.Context()
	if err := m.prepare(ctx); err != nil {
		return err
	}
	type ranked struct {
		item     object
		sequence int64
	}
	items, err := queryRows(ctx, m.db, `SELECT id,published_at,published_by,reason,rollback_of,sequence FROM model_config_versions
		WHERE ($1::bigint IS NULL OR sequence < $1) ORDER BY sequence DESC LIMIT $2`, func(row rowScanner) (ranked, error) {
		var id, by, reason string
		var rollback *string
		var at time.Time
		var seq int64
		err := row.Scan(&id, &at, &by, &reason, &rollback, &seq)
		return ranked{object{"versionId": id, "publishedAt": isoTime(at), "publishedBy": by, "reason": reason, "rollbackOf": rollback}, seq}, err
	}, after, limit+1)
	if err != nil {
		return err
	}
	var next any
	if len(items) > limit {
		items = items[:limit]
		next = strconv.FormatInt(items[limit-1].sequence, 10)
	}
	out := make([]object, 0, len(items))
	for _, item := range items {
		out = append(out, item.item)
	}
	return r.json(200, object{"items": out, "nextCursor": next})
}

func (m *modelConfig) saveDraft(r *request) error {
	body, err := modelBody(r, "revision", "providers", "credentials")
	if err != nil {
		return err
	}
	want := integer(body["revision"], 1<<31-1)
	providers, _, err := parseProviders(body["providers"], false)
	if want == 0 || err != nil {
		return modelInvalid
	}
	keys := make(map[string]string)
	if value, present := body["credentials"]; present {
		raw, ok := value.(map[string]any)
		if !ok || len(raw) > len(providers) {
			return modelInvalid
		}
		for _, p := range providers {
			if key, found := raw[p.ID]; found {
				if !validCredentialKey(textValue(key)) {
					return modelInvalid
				}
				keys[p.ID] = textValue(key)
			}
		}
		if len(keys) != len(raw) {
			return modelInvalid
		}
	}
	ctx := r.Context()
	if err := m.prepare(ctx); err != nil {
		return err
	}
	revision, err := transaction(ctx, m.db, pgx.TxOptions{}, func(tx pgx.Tx) (int64, error) {
		actual, old, err := readDraft(ctx, tx, true)
		if err != nil {
			return 0, err
		}
		if actual != want {
			return 0, modelRevisionConflict
		}
		refs, err := draftCredentialRefs(ctx, tx, old)
		if err != nil {
			return 0, err
		}
		for i := range providers {
			providers[i].CredentialRef = refs[providers[i].binding()]
			if _, update := keys[providers[i].ID]; update {
				if err := m.validateProvider(ctx, providers[i]); err != nil {
					return 0, err
				}
			}
		}
		for i := range providers {
			p := &providers[i]
			if key, update := keys[p.ID]; update {
				p.CredentialRef, err = m.credentials.write(ctx, p.binding(), key)
				if err != nil {
					return 0, err
				}
				if err := audit(ctx, tx, r.account.ID, r.id, "model_config.credential_update", p.ID, "success",
					object{"providerId": p.ID, "hasApiKey": true}, nil); err != nil {
					return 0, err
				}
			}
		}
		if billingCurrency() == catalogCurrency {
			retainConfiguredPrices(providers, old, false)
		}
		applyDefaultOutputReserves(providers, old)
		m.identifyReasoning(ctx, providers, old)
		return replaceDraft(ctx, tx, providers)
	})
	if err != nil {
		return err
	}
	return r.json(200, object{"revision": revision, "providers": publicProviders(providers)})
}

func applyDefaultOutputReserves(providers, previous []provider) {
	const defaultOutputReserve = 100_000
	for i := range providers {
		p := &providers[i]
		oldModels := make(map[string]*int)
		for _, old := range previous {
			if old.ID == p.ID {
				for _, model := range old.Models {
					oldModels[model.ID] = model.DefaultOutputReserve
				}
				break
			}
		}
		for j := range p.Models {
			model := &p.Models[j]
			if reserve, exists := oldModels[model.ID]; exists {
				model.DefaultOutputReserve = reserve
			} else {
				reserve := defaultOutputReserve
				model.DefaultOutputReserve = &reserve
			}
		}
	}
}

func (m *modelConfig) credential(r *request) error {
	body, err := modelBody(r, "revision", "apiKey")
	if err != nil {
		return err
	}
	want, id, key := integer(body["revision"], 1<<31-1), r.param("id"), textValue(body["apiKey"])
	if want == 0 || !stableIDPattern.MatchString(id) || !validCredentialKey(key) {
		return modelInvalid
	}
	ctx := r.Context()
	if err := m.prepare(ctx); err != nil {
		return err
	}
	const action = "model_config.credential_update"
	revision, err := transaction(ctx, m.db, pgx.TxOptions{}, func(tx pgx.Tx) (int64, error) {
		actual, providers, err := readDraft(ctx, tx, true)
		if err != nil {
			return 0, err
		}
		if actual != want {
			return 0, modelRevisionConflict
		}
		for i := range providers {
			p := &providers[i]
			if p.ID != id {
				continue
			}
			if err := m.validateProvider(ctx, *p); err != nil {
				return 0, err
			}
			p.CredentialRef, err = m.credentials.write(ctx, p.binding(), key)
			if err != nil {
				return 0, err
			}
			revision, err := replaceDraft(ctx, tx, providers)
			if err != nil {
				return 0, err
			}
			return revision, audit(ctx, tx, r.account.ID, r.id, action, id, "success", object{"providerId": id, "hasApiKey": true}, nil)
		}
		return 0, problem(404, "MODEL_PROVIDER_NOT_FOUND", "供应商不存在")
	})
	if err != nil {
		var issue *apiError
		if errors.As(err, &issue) {
			if auditErr := audit(ctx, m.db, r.account.ID, r.id, action, id, "failure", object{"providerId": id, "errorCode": issue.Code}, nil); auditErr != nil {
				return auditErr
			}
		}
		return err
	}
	return r.json(200, object{"revision": revision, "hasApiKey": true})
}

func (m *modelConfig) test(r *request) error {
	body, err := modelBody(r, "revision", "modelId", "thinkingEffort", "vision")
	if err != nil {
		return err
	}
	want, id := integer(body["revision"], 1<<31-1), modelText(body["modelId"], 257)
	effort := textValue(body["thinkingEffort"])
	vision, isBool := body["vision"].(bool)
	if _, present := body["vision"]; present && (!isBool || (vision && effort != "")) {
		return modelInvalid
	}
	if _, supplied := body["thinkingEffort"]; supplied && !validThinkingEffort(effort) {
		return modelInvalid
	}
	if want == 0 || !modelIDPattern.MatchString(id) {
		return modelInvalid
	}
	ctx := r.Context()
	if err := m.prepare(ctx); err != nil {
		return err
	}
	actual, providers, err := readDraft(ctx, m.db, false)
	if err != nil {
		return err
	}
	if actual != want {
		return modelRevisionConflict
	}
	providerID, modelID, _ := strings.Cut(id, "/")
	for _, p := range providers {
		if p.ID != providerID {
			continue
		}
		if !p.enabled() {
			break
		}
		for _, model := range p.Models {
			if model.ID != modelID || !model.Enabled {
				continue
			}
			p.Models = []providerModel{model}
			if vision && model.VisionPriority == nil && (model.Vision == nil || !*model.Vision) {
				return modelInvalid
			}
			out := m.runTest(ctx, r.id, id, p, effort, vision)
			if vision && out.OK {
				if _, err := m.db.Exec(ctx, `INSERT INTO model_vision_checks(fingerprint) VALUES($1) ON CONFLICT(fingerprint) DO UPDATE SET verified_at=clock_timestamp()`, visionFingerprint(p, model)); err != nil {
					return err
				}
			}
			if out.ErrorCode == "THINKING_UNAVAILABLE" {
				return problem(422, "THINKING_UNAVAILABLE", "当前模型不支持该推理强度。")
			}
			result := "failure"
			changes := object{"providerId": providerID, "modelId": id, "latencyMs": out.LatencyMS, "vision": vision}
			if out.OK {
				result = "success"
			} else {
				changes["errorCode"] = out.ErrorCode
			}
			if err := audit(ctx, m.db, r.account.ID, r.id, "model_config.test", id, result, changes, nil); err != nil {
				return err
			}
			return r.json(200, out)
		}
	}
	return modelMissing
}

type modelTest struct {
	OK        bool   `json:"ok"`
	LatencyMS int64  `json:"latencyMs"`
	ErrorCode string `json:"errorCode,omitempty"`
}

func (m *modelConfig) runTest(ctx context.Context, requestID, id string, p provider, effort string, vision bool) modelTest {
	if p.CredentialRef == "" {
		return modelTest{ErrorCode: credentialRequired.Code}
	}
	start := time.Now()
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().AuxLLM+timeouts.Current().Grace)
	defer cancel()
	input := object{"modelId": id, "provider": p}
	if vision {
		input["vision"] = true
	}
	if effort != "" {
		input["thinkingEffort"] = effort
	}
	res, err := m.runtime.call(ctx, "/internal/v1/model-config/tests", requestID, input)
	if err == nil {
		defer res.Body.Close()
		var result struct {
			OK        *bool
			LatencyMS *int64
			ErrorCode string
		}
		if res.StatusCode >= 200 && res.StatusCode < 300 && readRuntimeJSON(res.Body, &result) == nil &&
			result.OK != nil && result.LatencyMS != nil && *result.LatencyMS >= 0 {
			out := modelTest{OK: *result.OK, LatencyMS: *result.LatencyMS}
			if !out.OK {
				out.ErrorCode = result.ErrorCode
				if !oneOf(out.ErrorCode, "UPSTREAM_TIMEOUT", "MODEL_CREDENTIAL_REQUIRED", "MODEL_PROVIDER_URL_REJECTED",
					"MODEL_CREDENTIAL_REJECTED", "MODEL_ENDPOINT_NOT_FOUND", "MODEL_UPSTREAM_RATE_LIMITED", "MODEL_RESPONSE_INCOMPLETE", "THINKING_UNAVAILABLE", "MODEL_VISION_UNVERIFIED") {
					out.ErrorCode = upstreamError.Code
				}
			}
			return out
		}
	}
	out := modelTest{LatencyMS: time.Since(start).Round(time.Millisecond).Milliseconds(), ErrorCode: upstreamError.Code}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		out.ErrorCode = upstreamTimeout.Code
	}
	return out
}

func (m *modelConfig) publish(rollback bool) endpoint {
	return func(r *request) error {
		field := "revision"
		if rollback {
			field = "targetVersionId"
		}
		body, err := modelBody(r, field, "reason", "expectedActiveVersionId")
		if err != nil {
			return err
		}
		reason, expected := modelText(body["reason"], 500), modelVersionID(body["expectedActiveVersionId"])
		target, want := modelVersionID(body[field]), integer(body[field], 1<<31-1)
		if reason == "" || expected == "" || (rollback && target == "") || (!rollback && want == 0) {
			return modelInvalid
		}
		ctx := r.Context()
		if err := m.prepare(ctx); err != nil {
			return err
		}
		out, err := transaction(ctx, m.db, pgx.TxOptions{}, func(tx pgx.Tx) (object, error) {
			revision, providers, err := readDraft(ctx, tx, true)
			if err != nil {
				return nil, err
			}
			if !rollback && revision != want {
				return nil, modelRevisionConflict
			}
			current, err := activeVersion(ctx, tx)
			if err != nil {
				return nil, err
			}
			if current == nil || *current != expected {
				return nil, problem(409, "REVISION_CONFLICT", "当前版本已更新，请重新加载")
			}
			var rollbackOf *string
			if rollback {
				providers, err = modelVersion(ctx, tx, target)
				if err != nil {
					return nil, err
				}
				if billingCurrency() == catalogCurrency {
					active, err := modelVersion(ctx, tx, *current)
					if err != nil {
						return nil, err
					}
					retainConfiguredPrices(providers, active, true)
				}
				rollbackOf = &target
			}
			if err := m.validateVersion(ctx, providers); err != nil {
				return nil, err
			}
			if err := validateVisionModels(ctx, tx, providers); err != nil {
				return nil, err
			}
			if !rollback {
				m.identifyReasoning(ctx, providers, nil)
			}
			out, err := publishModelVersion(ctx, tx, providers, r.account.ID, r.id, reason, current, rollbackOf)
			if rollback && err == nil {
				delete(out, "publishedAt")
			}
			return out, err
		})
		if err != nil {
			return err
		}
		return r.json(http.StatusCreated, out)
	}
}
