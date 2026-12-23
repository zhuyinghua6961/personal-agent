package backend

import (
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const publicContextBudgetSQL = `(SELECT jsonb_object_agg(key,value) FROM jsonb_each(t.context_budget)
	WHERE key IN ('contextWindow','outputReserve','inputLimit','inputTokensEstimate','tokenizer','summaryStatus',
	'baseTokens','historyTokens','attachmentTokens','webTokens','compressionBeforeTokens','submitted','inputTokensActual','outputTokensActual','cacheHitTokens','cacheMissTokens','cacheWriteTokens'))`

func exposeTurnBudget(ctx context.Context, tx pgx.Tx, t *turn) error {
	var budget, projectSources json.RawMessage
	if err := tx.QueryRow(ctx, `SELECT `+publicContextBudgetSQL+`,t.project_sources FROM conversation_turns t WHERE t.id=$1`, t.TurnID).Scan(&budget, &projectSources); err != nil {
		return err
	}
	if len(budget) == 0 {
		return nil
	}
	payload := t.event()
	payload["contextBudget"] = budget
	if len(projectSources) > 0 {
		payload["projectSources"] = projectSources
	}
	return appendEvent(ctx, tx, t.accountID, "turn.context", payload)
}

func markSubmitted(ctx context.Context, db *pgxpool.Pool, t *turn, input chatInput) error {
	submissions := input.webSubmissions
	_, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		if err := checkSkillRevision(ctx, tx, t); err != nil {
			return false, err
		}
		if err := lockContextEvidence(ctx, tx, t.conversationID); err != nil {
			return false, err
		}
		active, err := lockGenerating(ctx, tx, t)
		if err != nil || !active {
			return false, err
		}
		result, err := tx.Exec(ctx, `UPDATE conversation_turns SET context_budget=context_budget || '{"submitted":true}'::jsonb,
			submitted_messages=CASE WHEN EXISTS (
				SELECT 1 FROM unnest(attachment_ids) a(id)
				WHERE NOT EXISTS (SELECT 1 FROM conversation_files f WHERE f.conversation_id=$3 AND f.object_id=a.id)
			) THEN NULL ELSE $2::jsonb END,
			session_attachment_ids=COALESCE($4::text[]::uuid[],'{}'),project_sources=$5::jsonb
			WHERE id=$1 AND context_budget->'submitted' IS DISTINCT FROM 'true'::jsonb`, t.TurnID, input.turnMessages, t.conversationID, input.sessionAttachmentIDs, input.projectSources)
		if err != nil || result.RowsAffected() == 0 {
			return false, err
		}
		if err := exposeTurnBudget(ctx, tx, t); err != nil {
			return false, err
		}
		recordSources := t.dispatchKind == "interactive" && t.exportPlan != nil
		if t.dispatchKind == "interactive" && !recordSources {
			setting, err := readFeature(ctx, tx, featureExports, false)
			if err != nil {
				return false, err
			}
			recordSources = setting.Enabled
		}
		if submissions == nil {
			if recordSources {
				return false, recordAnswerSources(ctx, tx, t)
			}
			return false, nil
		}
		references := make([]object, 0, len(submissions))
		for _, submission := range submissions {
			_, err := tx.Exec(ctx, `INSERT INTO conversation_web_submissions
				(conversation_id,turn_id,snapshot_id,passages) VALUES ($1,$2,$3,$4)
				ON CONFLICT (turn_id,snapshot_id) DO NOTHING`, t.conversationID, t.TurnID,
				submission.source.SnapshotID, submission.ranges)
			if err != nil {
				return false, err
			}
			reference := submission.source.reference()
			reference["excerpted"] = len(submission.ranges) != 1 || submission.ranges[0] != (snapshotPassage{0, len(submission.source.Text)})
			references = append(references, reference)
		}
		if recordSources {
			if err := recordAnswerSources(ctx, tx, t); err != nil {
				return false, err
			}
		}
		step := executionStep{key: "web-evidence", kind: "web_evidence"}
		if err := writeStep(ctx, tx, t, step, "completed", "", "", object{"usedCount": len(references), "sources": references}); err != nil {
			return false, err
		}
		var web json.RawMessage
		if err := tx.QueryRow(ctx, `UPDATE conversation_messages SET web=jsonb_set(COALESCE(web,'{"calls":[]}'::jsonb),'{sources}',$2) WHERE id=$1 RETURNING web`,
			t.AssistantID, references).Scan(&web); err != nil {
			return false, err
		}
		payload := t.event()
		payload["web"] = web
		return true, appendEvent(ctx, tx, t.accountID, "message.web", payload)
	})
	return err
}

func saveProviderUsage(ctx context.Context, db *pgxpool.Pool, t *turn, frame object) error {
	usage, _ := frame["usage"].(map[string]any)
	input, hasInput := usage["inputTokens"].(float64)
	if !hasInput || input < 0 || input > 100_000_000 || input != float64(int(input)) {
		return nil
	}
	values := object{"inputTokensActual": int(input)}
	if output, ok := usage["outputTokens"].(float64); ok && output >= 0 && output <= 100_000_000 && output == float64(int(output)) {
		values["outputTokensActual"] = int(output)
	}
	for _, key := range []string{"cacheHitTokens", "cacheMissTokens", "cacheWriteTokens"} {
		if amount, ok := usage[key].(float64); ok && amount >= 0 && amount <= 100_000_000 &&
			amount == float64(int(amount)) && (key == "cacheWriteTokens" || amount <= input) {
			values[key] = int(amount)
		}
	}
	_, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		active, err := lockGenerating(ctx, tx, t)
		if err != nil || !active {
			return false, err
		}
		if _, err := tx.Exec(ctx, `UPDATE conversation_turns SET context_budget=context_budget || $2 WHERE id=$1`, t.TurnID, values); err != nil {
			return false, err
		}
		return true, exposeTurnBudget(ctx, tx, t)
	})
	return err
}
