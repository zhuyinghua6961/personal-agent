package backend

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"personal-agent/backend-go/internal/timeouts"
)

const billingUsageWindow = 24 * time.Hour

type meteredUsage struct {
	Status     string `json:"status"`
	Final      bool   `json:"final"`
	Input      *int   `json:"inputTokens,omitempty"`
	CacheRead  *int   `json:"cacheHitTokens,omitempty"`
	CacheWrite *int   `json:"cacheWriteTokens,omitempty"`
	Output     *int   `json:"outputTokens,omitempty"`
}

func (u meteredUsage) counts(format string) ([4]int, bool) {
	if !u.Final || u.Input == nil || u.Output == nil {
		return [4]int{}, false
	}
	read, write := 0, 0
	if u.CacheRead != nil {
		read = *u.CacheRead
	} else if format != "uncached" {
		return [4]int{}, false
	}
	if u.CacheWrite != nil {
		write = *u.CacheWrite
	} else if format == "cache-read-write" {
		return [4]int{}, false
	}
	if read+write > *u.Input || format == "uncached" && read != 0 || format != "cache-read-write" && write != 0 {
		return [4]int{}, false
	}
	return [4]int{*u.Input - read - write, read, write, *u.Output}, true
}

func registerMeteredRequest(ctx context.Context, tx pgx.Tx, channel, source, owner, model, phase string, turnID, version *string, deadline *time.Time) error {
	return registerMeteredUsage(ctx, tx, channel, source, owner, model, phase, turnID, nil, version, deadline)
}

func registerMeteredUsage(ctx context.Context, tx pgx.Tx, channel, source, owner, model, phase string, turnID, agentTurnID, version *string, deadline *time.Time) error {
	if phase == "" || version == nil {
		return nil
	}
	price, provider, upstream, err := billingModelPrice(ctx, tx, version, model)
	if err != nil || price == nil || price.free() {
		return err
	}
	rates, ok := price.amounts()
	if !ok || price.Currency != billingCurrency() {
		return billingUnavailable
	}
	_, err = tx.Exec(ctx, `INSERT INTO billing_requests(channel,source_id,turn_id,account_id,model_version,model_id,
		provider_id,upstream_model,currency,phase,prices,usage_format,delivery_deadline,next_check,agent_turn_id)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$14) ON CONFLICT(channel,source_id) DO NOTHING`,
		channel, source, turnID, owner, *version, model, provider, upstream, price.Currency, phase, rates, price.Format, deadline, agentTurnID)
	return err
}

func reserveMeteredRequest(ctx context.Context, db *pgxpool.Pool, channel, source string, inputTokens, outputLimit int, startBy time.Time) (string, error) {
	var id, owner, currency, phase string
	condition := "channel=$1 AND source_id=$2"
	if channel == "turn" {
		condition = "$1='turn' AND turn_id=$2"
	}
	err := db.QueryRow(ctx, "SELECT id,account_id,currency,phase FROM billing_requests WHERE "+condition, channel, source).Scan(&id, &owner, &currency, &phase)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	result, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		if phase == "live" {
			if _, err := lockBillingWallet(ctx, tx, owner, currency); err != nil {
				return false, err
			}
		}
		return reserveMeteredRequestLocked(ctx, tx, id, owner, currency, phase, inputTokens, outputLimit, startBy)
	})
	if err != nil {
		return "", err
	}
	if !result {
		return "", billingInsufficient
	}
	return id, nil
}

func reserveMeteredRequestLocked(ctx context.Context, tx pgx.Tx, id, owner, currency, phase string,
	inputTokens, outputLimit int, startBy time.Time) (bool, error) {
	var state string
	var rates []int64
	var deadline *time.Time
	var at time.Time
	var closed bool
	err := tx.QueryRow(ctx, "SELECT state,prices,delivery_deadline FROM billing_requests WHERE id=$1 FOR UPDATE", id).
		Scan(&state, &rates, &deadline)
	if err != nil {
		return false, err
	}
	if err := tx.QueryRow(ctx, "SELECT clock_timestamp(),EXISTS(SELECT FROM billing_delivery_facts WHERE request_id=$1)", id).
		Scan(&at, &closed); err != nil {
		return false, err
	}
	if closed || deadline == nil || !at.Before(*deadline) || !at.Before(startBy) {
		return false, billingUnavailable
	}
	if state == "reserved" {
		return true, nil
	}
	if state != "pending" {
		return false, billingUnavailable
	}
	if inputTokens < 0 || outputLimit <= 0 || inputTokens > maxBillingTokens || outputLimit > maxBillingTokens {
		return false, billingUnavailable
	}
	bound := billingCost([]int64{max(rates[0], rates[1], rates[2]), 0, 0, rates[3]}, [4]int{inputTokens, 0, 0, outputLimit}, true)
	if phase == "live" && bound > 0 {
		if err := expireBillingGrants(ctx, tx, owner, at); err != nil {
			return false, err
		}
		available, err := readWalletTotals(ctx, tx, owner, currency, at)
		if err != nil {
			return false, err
		}
		if int64(available.Available) < bound {
			_, err = tx.Exec(ctx, "UPDATE billing_requests SET state='waived',reason='BILLING_INSUFFICIENT_FUNDS',next_check=NULL WHERE id=$1", id)
			return false, err
		}
		grants, err := queryRows(ctx, tx, `SELECT id,remaining-reserved FROM billing_grants
			WHERE account_id=$1 AND remaining>reserved AND (expires_at IS NULL OR expires_at>$2)
			ORDER BY expires_at NULLS LAST,created_at,id`, func(row rowScanner) (billingAllocation, error) {
			var grant billingAllocation
			err := row.Scan(&grant.grantID, &grant.amount)
			return grant, err
		}, owner, at)
		if err != nil {
			return false, err
		}
		left := bound
		for index, grant := range grants {
			hold := min(left, int64(grant.amount))
			if _, err := tx.Exec(ctx, "UPDATE billing_grants SET reserved=reserved+$2 WHERE id=$1", grant.grantID, hold); err != nil {
				return false, err
			}
			if _, err := tx.Exec(ctx, "INSERT INTO billing_holds(account_id,request_id,grant_id,position,amount) VALUES($1,$2,$3,$4,$5)", owner, id, grant.grantID, index, hold); err != nil {
				return false, err
			}
			left -= hold
			if left == 0 {
				break
			}
		}
		if left != 0 {
			return false, errors.New("billing hold does not match available balance")
		}
		if _, err := tx.Exec(ctx, "UPDATE billing_wallets SET revision=revision+1 WHERE account_id=$1", owner); err != nil {
			return false, err
		}
	}
	if deadline.Before(startBy) {
		startBy = *deadline
	}
	_, err = tx.Exec(ctx, "UPDATE billing_requests SET state='reserved',reserve=$2,start_deadline=$3,next_check=$3 WHERE id=$1", id, bound, startBy)
	return true, err
}

func meteredInputBound(budget modelBudget, messages []message) int {
	return min(budget.inputLimit(), (5*budget.inputTokens(messages)+3)/4)
}

func finishTurnMetering(ctx context.Context, tx pgx.Tx, t *turn, failure *apiError) error {
	var billingID *string
	if err := tx.QueryRow(ctx, `SELECT CASE WHEN a.call_id IS NOT NULL THEN a.billing_request_id ELSE original.id END
		FROM conversation_turns t LEFT JOIN agent_answer_calls a ON a.call_id=t.agent_answer_call_id
		LEFT JOIN billing_requests original ON original.turn_id=t.id WHERE t.id=$1`, t.TurnID).Scan(&billingID); err != nil || billingID == nil {
		return err
	}
	outcome, reason := "delivered", ""
	if failure != nil {
		outcome, reason = "failed", failure.Code
	}
	if failure == nil || failure.Code == turnCancelled.Code {
		var hasText bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM conversation_messages WHERE id=$1 AND content ~ '[^[:space:]]')", t.AssistantID).Scan(&hasText); err != nil {
			return err
		}
		if failure == nil && !hasText {
			outcome, reason = "failed", "EMPTY_ANSWER"
		}
		if failure != nil {
			outcome = "user_cancelled_empty"
			if hasText {
				outcome = "user_cancelled_visible"
			}
		}
	}
	return markBillingDelivery(ctx, tx, "request", *billingID, outcome, reason)
}

func markBillingDelivery(ctx context.Context, tx pgx.Tx, keyKind, key string, outcome, reason string) error {
	condition := "turn_id=$1"
	switch keyKind {
	case "request":
		condition = "id=$1"
	case "qq":
		condition = "channel='qq' AND source_id=$1"
	case "agent_report":
		condition = "channel='web' AND source_id=$1 AND agent_turn_id IS NOT NULL"
	}
	var id, state string
	err := tx.QueryRow(ctx, "SELECT id,state FROM billing_requests WHERE "+condition+" FOR UPDATE", key).Scan(&id, &state)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if oneOf(state, "pending", "reserved") && outcome == "delivered" {
		outcome, reason = "failed", "PLATFORM_CALL"
	}
	if _, err := tx.Exec(ctx, `INSERT INTO billing_delivery_facts(request_id,outcome,recorded_at,reason)
		VALUES($1,$2,clock_timestamp(),NULLIF($3,'')) ON CONFLICT DO NOTHING`, id, outcome, reason); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE billing_requests SET next_check=clock_timestamp()
		WHERE id=$1 AND state NOT IN ('charged','waived')`, id)
	return err
}

func settleMeteredRequest(ctx context.Context, db *pgxpool.Pool, id, owner, currency, phase string) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if phase == "live" {
			if _, err := lockBillingWallet(ctx, tx, owner, currency); err != nil {
				return err
			}
		}
		return settleMeteredRequestLocked(ctx, tx, id, owner, phase, false)
	})
}

func settleMeteredRequestLocked(ctx context.Context, tx pgx.Tx, id, owner, phase string, manual bool) error {
	var state, format string
	var rates []int64
	var reserve int64
	var deadline, startBy *time.Time
	err := tx.QueryRow(ctx, `SELECT state,prices,usage_format,reserve,delivery_deadline,start_deadline
		FROM billing_requests WHERE id=$1 AND state NOT IN ('charged','waived')
			AND ($2 OR next_check<=clock_timestamp()) FOR UPDATE`, id, manual).
		Scan(&state, &rates, &format, &reserve, &deadline, &startBy)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	var at time.Time
	var outcome, deliveryReason *string
	var factAt, received *time.Time
	var usage meteredUsage
	var raw []byte
	err = tx.QueryRow(ctx, `SELECT clock_timestamp(),f.outcome,f.recorded_at,f.reason,e.received_at,e.payload
		FROM billing_requests b LEFT JOIN billing_delivery_facts f ON f.request_id=b.id
		LEFT JOIN billing_usage_events e ON e.request_id=b.id WHERE b.id=$1`, id).
		Scan(&at, &outcome, &factAt, &deliveryReason, &received, &raw)
	if err != nil {
		return err
	}
	if raw != nil {
		if err := json.Unmarshal(raw, &usage); err != nil {
			return err
		}
	}
	var next *time.Time
	var reason string
	var charge, calculated int64
	target := "waived"
	switch {
	case outcome != nil && oneOf(*outcome, "failed", "user_cancelled_empty"):
		reason = "NOT_DELIVERED"
		if deliveryReason != nil {
			reason = *deliveryReason
		}
	case usage.Status == "failed" || usage.Status == "timeout":
		reason = "MODEL_" + usage.Status
	case state == "reserved" && startBy != nil && !at.Before(*startBy):
		reason = "START_EXPIRED"
	case factAt != nil && deadline != nil && factAt.Before(*deadline) && state == "waiting":
		usageBy := factAt.Add(billingUsageWindow)
		counts, complete := usage.counts(format)
		if received != nil && received.Before(usageBy) && complete && (usage.Status == "completed" || (*outcome == "user_cancelled_visible" && usage.Status == "cancelled")) {
			calculated = billingCost(rates, counts, false)
			charge = min(reserve, calculated)
			target = "charged"
			if calculated > reserve {
				reason = "RESERVE_CAP"
			}
		} else if at.Before(usageBy) {
			next = &usageBy
		} else {
			reason = "UNVERIFIED_USAGE"
		}
	case manual && state == "pending" && deadline == nil:
		return nil
	case deadline != nil && at.Before(*deadline):
		next = deadline
		if state == "reserved" && startBy != nil && startBy.Before(*deadline) {
			next = startBy
		}
	default:
		reason = "DELIVERY_EXPIRED"
	}
	if next != nil {
		_, err = tx.Exec(ctx, "UPDATE billing_requests SET next_check=$2 WHERE id=$1", id, *next)
		return err
	}
	return finishMeteredSettlement(ctx, tx, id, owner, phase, target, reason, charge, calculated, at)
}

func finishMeteredSettlement(ctx context.Context, tx pgx.Tx, id, owner, phase, target, reason string, charge, calculated int64, at time.Time) error {
	var ledgerID *string
	var err error
	if phase == "live" {
		ledgerID, err = releaseMeteredHolds(ctx, tx, id, owner, charge, at)
		if err != nil {
			return err
		}
	} else {
		charge = 0
	}
	_, err = tx.Exec(ctx, `UPDATE billing_requests SET state=$2,charged=$3,calculated=$4,
		ledger_id=$5,reason=NULLIF($6,''),next_check=NULL,settled_at=$7 WHERE id=$1`, id, target, charge, calculated, ledgerID, reason, at)
	if err != nil || phase != "live" {
		return err
	}
	return notifyBillingUpdated(ctx, tx, owner, id)
}

func notifyBillingUpdated(ctx context.Context, tx pgx.Tx, owner, id string) error {
	var turnID, answerCallID *string
	var agentTurn, agentReport, deliveredReport bool
	err := tx.QueryRow(ctx, `SELECT COALESCE(b.turn_id,b.agent_turn_id),a.call_id,
		t.agent_deadline_at IS NOT NULL,b.agent_turn_id IS NOT NULL AND a.call_id IS NULL,
		COALESCE(f.outcome='delivered',false)
		FROM billing_requests b LEFT JOIN agent_answer_calls a ON a.billing_request_id=b.id
		LEFT JOIN billing_delivery_facts f ON f.request_id=b.id
		LEFT JOIN conversation_turns t ON t.id=COALESCE(b.turn_id,b.agent_turn_id) WHERE b.id=$1`, id).
		Scan(&turnID, &answerCallID, &agentTurn, &agentReport, &deliveredReport)
	if err != nil {
		return err
	}
	return appendEvent(ctx, tx, owner, "billing.updated", object{
		"id": id, "turnId": turnID, "answerCallId": answerCallID, "agentTurn": agentTurn && (!agentReport || deliveredReport), "agentReport": agentReport,
	})
}

func releaseMeteredHolds(ctx context.Context, tx pgx.Tx, id, owner string, charge int64, at time.Time) (*string, error) {
	holds, err := queryRows(ctx, tx, "SELECT grant_id,amount FROM billing_holds WHERE request_id=$1 ORDER BY position", func(row rowScanner) (billingAllocation, error) {
		var hold billingAllocation
		err := row.Scan(&hold.grantID, &hold.amount)
		return hold, err
	}, id)
	if err != nil {
		return nil, err
	}
	var debits []billingAllocation
	left := billingAmount(charge)
	for _, hold := range holds {
		debit := min(left, hold.amount)
		left -= debit
		if _, err := tx.Exec(ctx, "UPDATE billing_grants SET reserved=reserved-$2,remaining=remaining-$3 WHERE id=$1", hold.grantID, hold.amount, debit); err != nil {
			return nil, err
		}
		if debit > 0 {
			debits = append(debits, billingAllocation{hold.grantID, -debit})
		}
	}
	if left != 0 {
		return nil, errors.New("billing charge does not match reservation")
	}
	var ledgerID *string
	if len(debits) > 0 {
		entry, err := writeBillingEntry(ctx, tx, owner, "charge", nil, at, debits)
		if err != nil {
			return nil, err
		}
		ledgerID = &entry
	} else if len(holds) > 0 {
		if _, err := tx.Exec(ctx, "UPDATE billing_wallets SET revision=revision+1 WHERE account_id=$1", owner); err != nil {
			return nil, err
		}
	}
	return ledgerID, expireBillingGrants(ctx, tx, owner, at)
}

func (s *Service) MaintainMetering(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		work, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
		err := s.settleMeteringDue(work)
		cancel()
		if err != nil && ctx.Err() == nil {
			log.Printf("billing settlement sweep failed (%T)", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *Service) settleMeteringDue(ctx context.Context) error {
	type candidate struct{ id, owner, currency, phase string }
	rows, err := queryRows(ctx, s.db, `SELECT id,account_id,currency,phase FROM billing_requests
		WHERE next_check<=clock_timestamp() ORDER BY next_check,id LIMIT 40`, func(row rowScanner) (candidate, error) {
		var item candidate
		err := row.Scan(&item.id, &item.owner, &item.currency, &item.phase)
		return item, err
	})
	if err != nil {
		return err
	}
	var sweepErr error
	for _, row := range rows {
		sweepErr = errors.Join(sweepErr, settleMeteredRequest(ctx, s.db, row.id, row.owner, row.currency, row.phase))
	}
	return sweepErr
}
