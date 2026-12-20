package backend

import (
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type billingHistoryItem struct {
	ID         string         `json:"id"`
	AccountID  string         `json:"accountId,omitempty"`
	RequestID  *string        `json:"requestId,omitempty"`
	ModelID    string         `json:"modelId"`
	Channel    string         `json:"channel"`
	State      string         `json:"state"`
	Phase      string         `json:"phase"`
	Currency   string         `json:"currency"`
	At         time.Time      `json:"createdAt"`
	SettledAt  *time.Time     `json:"settledAt"`
	Charged    billingAmount  `json:"charged"`
	Reversed   billingAmount  `json:"reversed"`
	Calculated *billingAmount `json:"calculated"`
	Reason     *string        `json:"reason"`
	Anomaly    bool           `json:"anomaly"`
}

const historyAnomaly = `(b.reason IN ('RESERVE_CAP','UNVERIFIED_USAGE','DELIVERY_EXPIRED','START_EXPIRED') OR
	EXISTS(SELECT 1 FROM billing_usage_conflicts z WHERE z.request_id=b.id) OR
	e.received_at>=f.recorded_at+interval '24 hours' OR f.recorded_at>=b.delivery_deadline OR
	(b.state='waiting' AND f.outcome IN ('delivered','user_cancelled_visible')) OR
	(b.state IN ('pending','waiting','reserved') AND b.next_check<=transaction_timestamp()))`

const billingHistoryFrom = `FROM billing_requests b
	LEFT JOIN billing_usage_events e ON e.request_id=b.id
	LEFT JOIN billing_delivery_facts f ON f.request_id=b.id
	LEFT JOIN billing_reversals rv ON rv.charge_id=b.ledger_id
	LEFT JOIN billing_ledger_entries l ON l.id=rv.entry_id
	LEFT JOIN model_calls c ON c.id=b.id
	LEFT JOIN agent_answer_calls answer ON answer.billing_request_id=b.id
	LEFT JOIN conversation_turns t ON t.id=COALESCE(b.turn_id,b.agent_turn_id)
`

const billingHistoryFilter = ` WHERE ($1='' OR (b.account_id=$1 AND b.phase='live'))
		AND ($4='' OR b.channel=$4) AND ($5='' OR b.model_id=$5) AND ($6='' OR b.state=$6)
		AND ($9='' OR b.phase=$9) AND ($10='' OR b.account_id=$10)
		AND ($7='' OR b.id::text=$7 OR c.request_id=$7 OR answer.provider_request_id=$7 OR t.request_id=$7) AND (NOT $8 OR ` + historyAnomaly + `) `

const billingHistoryRows = billingHistoryFrom + billingHistoryFilter

const billingPeriod = ` AND b.created_at>=$2 AND b.created_at<$3 `

const billingActivity = `WITH activities AS (
	SELECT b.model_id, a.at, a.requests, a.calculated, a.charged, a.reversed, a.anomaly, a.cost_usd
	` + billingHistoryFrom + `
	CROSS JOIN LATERAL (
		VALUES (b.created_at,1,b.calculated,0::bigint,0::bigint,CASE WHEN ` + historyAnomaly + ` THEN 1 ELSE 0 END,
			CASE WHEN $1='' THEN c.cost_usd END),
			(CASE WHEN b.charged>0 THEN b.settled_at END,0,NULL,b.charged,0,0,NULL),
			(l.created_at,0,NULL,0,l.amount,0,NULL)
	) AS a(at,requests,calculated,charged,reversed,anomaly,cost_usd)
	` + billingHistoryFilter + ` AND a.at>=$2 AND a.at<$3
	AND ((b.created_at>=$2 AND b.created_at<$3) OR (b.settled_at>=$2 AND b.settled_at<$3) OR (l.created_at>=$2 AND l.created_at<$3))
), totals AS (
	SELECT %s AS key, sum(requests) as requests, coalesce(sum(calculated),0) as calculated,
		coalesce(sum(charged),0) as charged, coalesce(sum(reversed),0) as reversed,
		coalesce(sum(anomaly),0) as anomalies, sum(cost_usd) as cost_usd, count(cost_usd) as cost_known
	FROM activities GROUP BY 1
)
SELECT jsonb_build_object('key',key,'requests',requests,'charged',(charged*0.000001)::text,
	'reversed',(reversed*0.000001)::text,'calculated',(calculated*0.000001)::text,'anomalies',anomalies,
	'costUsd',cost_usd::text,'costKnown',cost_known,'costCurrency','USD','costSource','model_calls','costComplete',requests=cost_known)
FROM totals ORDER BY key`

const billingHistorySelect = `SELECT b.id,CASE WHEN $1='' THEN b.account_id ELSE '' END,CASE WHEN $1='' THEN coalesce(answer.provider_request_id,c.request_id,t.request_id) END,
	b.model_id,b.channel,b.state,b.phase,b.currency,b.created_at,b.settled_at,b.charged,coalesce(l.amount,0),b.calculated,b.reason,
	coalesce(` + historyAnomaly + `,false) `

func scanBillingHistory(row rowScanner) (billingHistoryItem, error) {
	var item billingHistoryItem
	err := row.Scan(&item.ID, &item.AccountID, &item.RequestID, &item.ModelID, &item.Channel, &item.State, &item.Phase, &item.Currency,
		&item.At, &item.SettledAt, &item.Charged, &item.Reversed, &item.Calculated, &item.Reason, &item.Anomaly)
	return item, err
}

func (s *Service) billingHistory(admin bool) endpoint {
	return func(r *request) error {
		q := r.URL.Query()
		limit, cursor, err := billingPage(r)
		if err != nil || limit > 100 {
			return invalid("分页参数无效")
		}
		from, err := billingTime(q.Get("from"))
		if err != nil {
			return err
		}
		to, err := billingTime(q.Get("to"))
		if err != nil {
			return err
		}
		zone := q.Get("timezone")
		if zone == "" {
			zone = "UTC"
		}
		location, err := time.LoadLocation(zone)
		if err != nil || zone == "Local" || len(zone) > 100 {
			return invalid("时区无效")
		}
		if to == nil {
			now := time.Now().In(location)
			to = &now
		}
		if from == nil {
			start := to.In(location).AddDate(0, 0, -30)
			from = &start
		}
		channel, model, state, search := q.Get("channel"), q.Get("model"), q.Get("state"), strings.TrimSpace(q.Get("request"))
		group, format := q.Get("group"), q.Get("format")
		phase, account := q.Get("phase"), strings.TrimSpace(q.Get("accountId"))
		if !to.After(*from) || to.After(from.In(location).AddDate(0, 0, 90)) ||
			!oneOf(channel, "", "web", "qq", "scheduled") || !oneOf(state, "", "pending", "reserved", "waiting", "charged", "waived") ||
			len(model) > 257 || len(search) > 200 || len(account) > 200 || !oneOf(phase, "", "shadow", "live") || !oneOf(format, "", "csv") || !oneOf(group, "", "day", "model") ||
			!admin && (phase != "" || account != "" || search != "" || format != "" || group == "model" || q.Get("anomaly") != "") {
			return invalid("计费查询条件无效")
		}
		owner := r.account.ID
		if admin {
			owner = ""
		}
		args := []any{owner, *from, *to, channel, model, state, search, q.Get("anomaly") == "true", phase, account}
		ctx := r.Context()
		result, err := transaction(ctx, s.db, snapshot, func(tx pgx.Tx) (object, error) {
			dimension := `to_char(at AT TIME ZONE $11,'YYYY-MM-DD')`
			if group == "model" {
				dimension = `CASE WHEN $11::text IS NOT NULL THEN model_id END`
			}
			argsWithZone := append(slices.Clone(args), zone)
			readBucket := func(row rowScanner) (object, error) {
				var bucket object
				err := row.Scan(&bucket)
				return bucket, err
			}
			buckets, err := queryRows(ctx, tx, fmt.Sprintf(billingActivity, dimension), readBucket, argsWithZone...)
			if err != nil {
				return nil, err
			}
			summaries, err := queryRows(ctx, tx, fmt.Sprintf(billingActivity, `CASE WHEN $11::text IS NOT NULL THEN 'total' END`), readBucket, argsWithZone...)
			if err != nil {
				return nil, err
			}
			summary := object{"requests": 0, "charged": "0.000000", "reversed": "0.000000", "calculated": "0.000000",
				"anomalies": 0, "costUsd": nil, "costKnown": 0, "costComplete": true}
			if len(summaries) > 0 {
				summary = summaries[0]
			}
			if !admin {
				for _, bucket := range append(slices.Clone(buckets), summary) {
					for _, field := range []string{"costUsd", "costKnown", "costCurrency", "costSource", "costComplete", "anomalies"} {
						delete(bucket, field)
					}
				}
			}

			var items []billingHistoryItem
			if format == "" {
				items, err = queryRows(ctx, tx, billingHistorySelect+billingHistoryRows+billingPeriod+`
					AND ($11::timestamptz IS NULL OR (b.created_at,b.id)<($11,NULLIF($12,'')::uuid))
					ORDER BY b.created_at DESC,b.id DESC LIMIT $13`, scanBillingHistory, append(args, cursor.timeArg(), cursor.ID, limit+1)...)
				if err != nil {
					return nil, err
				}
			}
			out := page(items, limit, func(item billingHistoryItem) string { return encodeCursor(billingCursor{item.At, item.ID}) })
			out["currency"], out["summary"], out["series"], out["from"], out["to"] = s.billing.currency, summary, buckets, from, to
			return out, nil
		})
		if err != nil {
			return err
		}
		if format == "csv" {
			return writeBillingReport(r, result["series"].([]object))
		}
		return r.json(200, result)
	}
}

func writeBillingReport(r *request, rows []object) error {
	r.ResponseWriter.Header().Set("Content-Type", "text/csv; charset=utf-8")
	r.ResponseWriter.Header().Set("Content-Disposition", `attachment; filename="billing-reconciliation.csv"`)
	r.ResponseWriter.Header().Set("Cache-Control", "no-store")
	writer := csv.NewWriter(r.ResponseWriter)
	fields := []string{"key", "requests", "charged", "reversed", "calculated", "anomalies", "costUsd", "costCurrency", "costSource", "costKnown", "costComplete"}
	if err := writer.Write(fields); err != nil {
		return err
	}
	for _, row := range rows {
		values := make([]string, len(fields))
		for i, field := range fields {
			if row[field] == nil {
				continue
			}
			value := fmt.Sprint(row[field])
			if i == 0 && value != "" && strings.ContainsAny(value[:1], "=+-@\t\r\n") {
				value = "'" + value
			}
			values[i] = value
		}
		if err := writer.Write(values); err != nil {
			return err
		}
	}
	writer.Flush()
	return writer.Error()
}

func (s *Service) getBillingHistoryDetail(admin bool) endpoint {
	return func(r *request) error {
		id := r.param("id")
		if !uuidPattern.MatchString(id) {
			return notFound
		}
		account := r.account.ID
		if admin {
			account = ""
		}
		ctx := r.Context()
		var result object
		var raw []byte
		var rates []int64
		var price billingPrice
		var calculated, charged billingAmount
		err := s.db.QueryRow(ctx, `SELECT jsonb_build_object('id',b.id,'modelId',b.model_id,'modelVersion',b.model_version,
			'providerId',b.provider_id,'upstreamModel',b.upstream_model,'channel',b.channel,'phase',b.phase,'state',b.state,
			'currency',b.currency,'createdAt',b.created_at,'settledAt',b.settled_at,'reason',b.reason,'ledgerId',b.ledger_id,
			'reversalId',rv.entry_id,'reversed',(coalesce(l.amount,0)*0.000001)::text,'reversedAt',l.created_at,
			'conversationId',t.conversation_id,'turnId',t.id,'agentReport',b.agent_turn_id IS NOT NULL AND answer.call_id IS NULL,
			'accountId',CASE WHEN $2='' THEN b.account_id END,'sourceId',CASE WHEN $2='' THEN b.source_id END,
			'requestId',CASE WHEN $2='' THEN coalesce(answer.provider_request_id,c.request_id,t.request_id) END,
			'deliveryDeadline',CASE WHEN $2='' THEN b.delivery_deadline END,'nextCheck',CASE WHEN $2='' THEN b.next_check END,
			'startBy',CASE WHEN $2='' THEN b.start_deadline END,'startedAt',CASE WHEN $2='' THEN b.started_at END,
			'costUsd',CASE WHEN $2='' THEN c.cost_usd::text END,'usageReceivedAt',e.received_at,'deliveryOutcome',f.outcome,
			'deliveredAt',f.recorded_at,'deliveryReason',f.reason,'usageConflicts',CASE WHEN $2='' THEN z.occurrences END,
			'holds',CASE WHEN $2='' THEN (SELECT coalesce(jsonb_agg(jsonb_build_object('grantId',h.grant_id,
				'amount',(h.amount*0.000001)::text) ORDER BY h.position),'[]') FROM billing_holds h WHERE h.request_id=b.id) END,
			'reserved',(b.reserve*0.000001)::text,'calculated',(b.calculated*0.000001)::text,'charged',(b.charged*0.000001)::text),
			e.payload,b.prices,b.usage_format,b.currency,coalesce(b.calculated,0),b.charged
			FROM billing_requests b LEFT JOIN billing_usage_events e ON e.request_id=b.id
			LEFT JOIN billing_delivery_facts f ON f.request_id=b.id LEFT JOIN billing_usage_conflicts z ON z.request_id=b.id
			LEFT JOIN billing_reversals rv ON rv.charge_id=b.ledger_id LEFT JOIN billing_ledger_entries l ON l.id=rv.entry_id
			LEFT JOIN model_calls c ON c.id=b.id LEFT JOIN conversation_turns t ON t.id=COALESCE(b.turn_id,b.agent_turn_id)
			LEFT JOIN agent_answer_calls answer ON answer.billing_request_id=b.id
			WHERE b.id=$1 AND ($2='' OR (b.account_id=$2 AND b.phase='live'))`, id, account).
			Scan(&result, &raw, &rates, &price.Format, &price.Currency, &calculated, &charged)
		if errors.Is(err, pgx.ErrNoRows) {
			return notFound
		}
		if err != nil {
			return err
		}
		for i, target := range []*string{&price.Input, &price.CacheRead, &price.CacheWrite, &price.Output} {
			*target = billingAmount(rates[i]).decimal()
		}
		result["price"], result["platformCovered"] = price, billingAmount(max(calculated-charged, 0))
		if raw != nil {
			var usage meteredUsage
			if err := json.Unmarshal(raw, &usage); err != nil {
				return err
			}
			result["usage"] = usage
			if counts, ok := usage.counts(price.Format); ok {
				result["counts"] = counts
				var subtotals [4]billingAmount
				var total billingAmount
				for i, count := range counts {
					var one [4]int
					one[i] = count
					subtotals[i] = billingAmount(billingCost(rates, one, false))
					total += subtotals[i]
				}
				result["subtotals"], result["rounding"] = subtotals, billingAmount(billingCost(rates, counts, false))-total
			}
		}
		return r.json(http.StatusOK, result)
	}
}
