package backend

import (
	"encoding/json"
	"log"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

type modelCallUsage struct {
	InputTokens      *int `json:"inputTokens"`
	OutputTokens     *int `json:"outputTokens"`
	CacheHitTokens   *int `json:"cacheHitTokens"`
	CacheMissTokens  *int `json:"cacheMissTokens"`
	CacheWriteTokens *int `json:"cacheWriteTokens"`
}

type modelCallRecord struct {
	ID, RequestID, TurnID, IMJobID, Provider, Model, ModelID, Purpose, Status string
	StartedAt                                                                 time.Time
	DurationMs                                                                int
	FirstTokenMs                                                              *int
	Usage                                                                     modelCallUsage
}

type modelTokenPrice struct {
	Input, CachedInput, Output, CacheWrite *float64
}

func loadModelCachePrices(raw string) map[string]modelTokenPrice {
	var prices map[string]modelTokenPrice
	if raw != "" && json.Unmarshal([]byte(raw), &prices) != nil {
		log.Print("invalid MODEL_CACHE_PRICES_USD configuration; model call costs are unavailable")
		return nil
	}
	return prices
}

func modelCallPrice(prices map[string]modelTokenPrice, provider, model string, usage modelCallUsage) (cost, savings *float64) {
	price := prices[provider+"/"+model]
	if price.Input == nil || price.CachedInput == nil || usage.InputTokens == nil || usage.CacheHitTokens == nil {
		return nil, nil
	}
	switch {
	case *price.Input < 0 || *price.CachedInput < 0:
		return nil, nil
	}
	hit := float64(*usage.CacheHitTokens)
	writes := 0.0
	if usage.CacheWriteTokens != nil && *usage.CacheWriteTokens != 0 {
		if price.CacheWrite == nil || *price.CacheWrite < 0 {
			return nil, nil
		}
		writes = float64(*usage.CacheWriteTokens) * *price.CacheWrite
	}
	saved := (hit*(*price.Input-*price.CachedInput) - writes) / 1e6
	if price.Output == nil || *price.Output < 0 || usage.OutputTokens == nil {
		return nil, &saved
	}
	paid := (float64(*usage.InputTokens)**price.Input+float64(*usage.OutputTokens)**price.Output)/1e6 - saved
	return &paid, &saved
}

func (m *modelConfig) recordModelCall(r *request) error {
	if err := m.authorizeConfigRead(r); err != nil {
		return err
	}
	if _, err := r.body(8<<10, true, modelInvalid, llmTooLarge); err != nil {
		return err
	}
	var call modelCallRecord
	if json.Unmarshal(r.rawBody, &call) != nil || !uuidPattern.MatchString(call.ID) ||
		(call.IMJobID != "" && (call.TurnID != "" || !uuidPattern.MatchString(call.IMJobID))) ||
		(call.TurnID != "" && !uuidPattern.MatchString(call.TurnID)) || !validText(call.RequestID, 128) ||
		!modelIDPattern.MatchString(call.ModelID) || !validText(call.Provider, 128) || !validText(call.Model, 512) ||
		!oneOf(call.Purpose, "answer", "intent", "summary", "vision", "ocr", "title", "skill_analysis", "follow_up") ||
		!oneOf(call.Status, "completed", "failed", "cancelled", "timeout") || call.StartedAt.IsZero() ||
		call.DurationMs < 0 || call.DurationMs > 86_400_000 ||
		(call.FirstTokenMs != nil && (*call.FirstTokenMs < 0 || *call.FirstTokenMs > call.DurationMs)) {
		return modelInvalid
	}
	u := call.Usage
	for _, v := range []*int{u.InputTokens, u.OutputTokens, u.CacheHitTokens, u.CacheMissTokens, u.CacheWriteTokens} {
		if v != nil && (*v < 0 || *v > 100_000_000) {
			return modelInvalid
		}
	}
	if u.CacheHitTokens != nil && (u.InputTokens == nil || *u.CacheHitTokens > *u.InputTokens) ||
		u.CacheMissTokens != nil && (u.InputTokens == nil || *u.CacheMissTokens > *u.InputTokens) {
		return modelInvalid
	}
	cost, savings := modelCallPrice(m.cachePrices, call.Provider, call.Model, u)
	_, err := m.db.Exec(r.Context(), `INSERT INTO model_calls
		(id,turn_id,request_id,provider,model,model_id,purpose,status,started_at,duration_ms,first_token_ms,
		input_tokens,output_tokens,cache_hit_tokens,cache_miss_tokens,cache_write_tokens,cost_usd,savings_usd,channel,im_job_id,qq_account_id,qq_session_id)
		SELECT $1,(SELECT id FROM conversation_turns WHERE id=NULLIF($2,'')::uuid),$3,$4,$5,$6,$7,$8,$9,$10,$11,
			$12,$13,$14,$15,$16,$17::float8,$18::float8,
			CASE WHEN $19<>'' THEN 'qq' WHEN $2<>'' THEN 'web' ELSE 'unknown' END,
			q.id,q.owner_account_id,q.chat_id
		FROM (SELECT 1) base LEFT JOIN LATERAL (
			SELECT j.id,i.owner_account_id,j.chat_id FROM im_jobs j
			JOIN im_chats c ON c.id=j.chat_id JOIN im_instances i ON i.id=c.instance_id
			WHERE j.id=NULLIF($19,'')::uuid AND j.kind='chat'
		) q ON true ON CONFLICT (id) DO NOTHING`,
		call.ID, call.TurnID, call.RequestID, call.Provider, call.Model, call.ModelID, call.Purpose, call.Status, call.StartedAt,
		call.DurationMs, call.FirstTokenMs, u.InputTokens, u.OutputTokens, u.CacheHitTokens, u.CacheMissTokens, u.CacheWriteTokens, cost, savings, call.IMJobID)
	if err == nil {
		r.WriteHeader(http.StatusNoContent)
	}
	return err
}

func (s *Service) modelCache(r *request) error {
	q := r.URL.Query()
	today := time.Now().UTC().Truncate(24 * time.Hour)
	from, to := today.AddDate(0, 0, -6), today
	for key, target := range map[string]*time.Time{"from": &from, "to": &to} {
		if raw := q.Get(key); raw != "" {
			date, err := time.Parse(time.DateOnly, raw)
			if err != nil {
				return modelInvalid
			}
			*target = date
		}
	}
	channel, account, conversation, status := q.Get("channel"), q.Get("accountId"), q.Get("conversationId"), q.Get("status")
	if !oneOf(channel, "", "web", "qq", "unknown") || len(account) > 256 ||
		(conversation != "" && !uuidPattern.MatchString(conversation)) ||
		!oneOf(status, "", "completed", "failed", "cancelled", "timeout") {
		return modelInvalid
	}
	provider, model, purpose := q.Get("provider"), q.Get("model"), q.Get("purpose")
	page := 1
	if raw := q.Get("page"); raw != "" {
		var err error
		if page, err = strconv.Atoi(raw); err != nil || page < 1 || page > 10000 {
			return modelInvalid
		}
	}
	loc, err := time.LoadLocation(q.Get("timeZone"))
	if q.Get("timeZone") == "" {
		loc = time.UTC
	}
	if err != nil || to.Before(from) || to.Sub(from) > 92*24*time.Hour || len(provider) > 128 || len(model) > 512 ||
		!oneOf(purpose, "", "answer", "intent", "summary", "vision", "ocr", "title", "skill_analysis", "follow_up") {
		return modelInvalid
	}
	from = time.Date(from.Year(), from.Month(), from.Day(), 0, 0, 0, 0, loc)
	to = time.Date(to.Year(), to.Month(), to.Day(), 0, 0, 0, 0, loc).AddDate(0, 0, 1)
	var payload json.RawMessage
	err = s.db.QueryRow(r.Context(), cacheReportSQL, pgx.QueryExecModeExec, from, to, provider, model, purpose, q.Get("timeZone"), (page-1)*30, channel, account, conversation, status).Scan(&payload)
	if err != nil {
		return err
	}
	return r.json(200, payload)
}

const cacheReportSQL = `
WITH period AS (
	SELECT m.*,COALESCE(m.qq_account_id,i.owner_account_id,c.account_id) AS account_id,
		COALESCE(m.qq_session_id,j.chat_id,t.conversation_id) AS conversation_id
	FROM model_calls m
	LEFT JOIN conversation_turns t ON t.id=m.turn_id
	LEFT JOIN conversations c ON c.id=t.conversation_id
	LEFT JOIN im_jobs j ON j.id=m.im_job_id
	LEFT JOIN im_chats ic ON ic.id=j.chat_id
	LEFT JOIN im_instances i ON i.id=ic.instance_id
	WHERE m.started_at >= $1 AND m.started_at < $2 AND ($8='' OR m.channel=$8)
), filtered AS (
	SELECT *, (started_at AT TIME ZONE COALESCE(NULLIF($6,''),'UTC'))::date AS day FROM period
	WHERE ($3='' OR provider=$3) AND ($4='' OR model=$4) AND ($5='' OR purpose=$5)
		AND ($9='' OR account_id=$9) AND ($10='' OR conversation_id=NULLIF($10,'')::uuid)
		AND ($11='' OR status=$11)
), breakdown AS (
	SELECT day,provider,model,
		count(*) AS requests, count(DISTINCT conversation_id) AS sessions, count(*) FILTER (WHERE status='completed') AS completed,
		count(*) FILTER (WHERE status IN ('failed','timeout')) AS failures,
		count(*) FILTER (WHERE status='failed') AS failed,
		count(*) FILTER (WHERE status='timeout') AS timeouts,
		count(*) FILTER (WHERE status='cancelled') AS cancelled,
		count(*) FILTER (WHERE status='completed')::float8 / NULLIF(count(*),0) AS "successRate",
		sum(output_tokens) AS "outputTokens", count(input_tokens) AS "inputReported", sum(input_tokens) AS "inputTokens",
		sum(cache_hit_tokens) AS "cacheHitTokens", count(cache_hit_tokens) AS "cacheReported",
		sum(input_tokens) FILTER (WHERE cache_hit_tokens IS NOT NULL) AS "cacheKnownInputTokens",
		sum(cache_hit_tokens)::float8 / NULLIF(sum(input_tokens) FILTER (WHERE cache_hit_tokens IS NOT NULL),0) AS "hitRate",
		sum(savings_usd) AS "savingsUsd", count(savings_usd) AS "priceReported",
		sum(cost_usd) AS "costUsd", avg(duration_ms) AS "durationMs", avg(first_token_ms) AS "firstTokenMs"
	FROM filtered GROUP BY GROUPING SETS ((day),(provider,model),())
), recent AS (
	SELECT id, request_id AS "requestId", started_at AS "startedAt", provider, model, model_id AS "modelId", purpose, status,
		duration_ms AS "durationMs", first_token_ms AS "firstTokenMs", input_tokens AS "inputTokens", output_tokens AS "outputTokens",
		cache_hit_tokens AS "cacheHitTokens", cache_miss_tokens AS "cacheMissTokens", cache_write_tokens AS "cacheWriteTokens",
		savings_usd AS "savingsUsd", cost_usd AS "costUsd", historical,channel,
		account_id AS "accountId", conversation_id AS "conversationId",COALESCE(im_job_id,turn_id) AS "traceId" FROM filtered
	ORDER BY started_at DESC,id DESC LIMIT 30 OFFSET $7
)
SELECT json_build_object(
	'summary',(SELECT to_jsonb(b)-ARRAY['day','provider','model'] FROM breakdown b WHERE day IS NULL AND provider IS NULL),
	'days',COALESCE((SELECT jsonb_agg(to_jsonb(b)-ARRAY['provider','model'] ORDER BY day) FROM breakdown b WHERE day IS NOT NULL),'[]'),
	'models',COALESCE((SELECT jsonb_agg(to_jsonb(b)-'day' ORDER BY requests DESC,provider,model) FROM breakdown b WHERE provider IS NOT NULL),'[]'),
	'items',COALESCE((SELECT json_agg(r ORDER BY "startedAt" DESC,id DESC) FROM recent r),'[]'),
	'routes',COALESCE((SELECT json_agg(p ORDER BY provider, model) FROM (SELECT DISTINCT provider,model FROM period) p),'[]'))
`
