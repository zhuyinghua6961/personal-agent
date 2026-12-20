package backend

import "net/http"

// This endpoint returns one account's live charges only. Report billing is
// eligible for display once the report was accepted and delivered.
func (s *Service) getAgentTurnBilling(r *request) error {
	if !uuidPattern.MatchString(r.param("id")) || !uuidPattern.MatchString(r.param("turnID")) {
		return notFound
	}
	type item struct {
		ID       string        `json:"id"`
		ModelID  string        `json:"modelId"`
		State    string        `json:"state"`
		Currency string        `json:"currency"`
		Charged  billingAmount `json:"charged"`
		Reversed billingAmount `json:"reversed"`
		Agent    *string       `json:"agent,omitempty"`
	}
	ctx := r.Context()
	items, err := queryRows(ctx, s.db, `SELECT b.id,b.model_id,b.state,b.currency,b.charged,COALESCE(l.amount,0),s.name
		FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
		LEFT JOIN agent_answer_calls a ON a.call_id=t.agent_answer_call_id
		JOIN billing_requests b ON b.account_id=c.account_id AND b.phase='live'
			AND (b.turn_id=t.id OR b.agent_turn_id=t.id)
		LEFT JOIN billing_reversals rv ON rv.charge_id=b.ledger_id
		LEFT JOIN billing_ledger_entries l ON l.id=rv.entry_id
		LEFT JOIN agent_task_attempts x ON x.id=b.source_id AND x.outcome='completed'
		LEFT JOIN agent_tasks task ON task.id=x.task_id AND task.turn_id=t.id
		LEFT JOIN agent_sessions s ON s.id=task.session_id
		LEFT JOIN billing_delivery_facts f ON f.request_id=b.id
		WHERE c.account_id=$1 AND c.id=$2 AND t.id=$3 AND t.agent_deadline_at IS NOT NULL
		AND ((t.agent_answer_call_id IS NULL AND b.turn_id=t.id) OR b.id=a.billing_request_id
			OR (s.id IS NOT NULL AND f.outcome='delivered'))
		ORDER BY s.id IS NOT NULL,b.created_at,b.id`, func(row rowScanner) (item, error) {
		var out item
		err := row.Scan(&out.ID, &out.ModelID, &out.State, &out.Currency, &out.Charged, &out.Reversed, &out.Agent)
		return out, err
	}, r.account.ID, r.param("id"), r.param("turnID"))
	if err != nil {
		return err
	}
	if len(items) == 0 {
		return notFound
	}
	type total struct {
		Currency string        `json:"currency"`
		Charged  billingAmount `json:"charged"`
		Reversed billingAmount `json:"reversed"`
		Pending  int           `json:"pending"`
	}
	totals := make([]total, 0, 1)
	for _, row := range items {
		at := 0
		for at < len(totals) && totals[at].Currency != row.Currency {
			at++
		}
		if at == len(totals) {
			totals = append(totals, total{Currency: row.Currency})
		}
		totals[at].Charged += row.Charged
		totals[at].Reversed += row.Reversed
		if oneOf(row.State, "pending", "reserved", "waiting") {
			totals[at].Pending++
		}
	}
	return r.json(http.StatusOK, object{"items": items, "totals": totals})
}
