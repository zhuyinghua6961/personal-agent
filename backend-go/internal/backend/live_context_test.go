package backend

import (
	"context"
	"encoding/json"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"personal-agent/backend-go/internal/prompts"
)

func TestLiveExecutionContext(t *testing.T) {
	if os.Getenv("VERIFY_LIVE_CONTEXT") != "1" {
		t.Skip("set VERIFY_LIVE_CONTEXT=1 to use an isolated Runtime with real upstream credentials")
	}
	client, err := newRuntimeClient()
	version := os.Getenv("VERIFY_LIVE_CONFIG_VERSION")
	model := os.Getenv("VERIFY_LIVE_MODEL")
	if err != nil || client == nil || version == "" || model == "" {
		t.Fatal("set LLM_RUNTIME_URL, RUNTIME_SERVICE_TOKEN, VERIFY_LIVE_CONFIG_VERSION and VERIFY_LIVE_MODEL")
	}
	prompt, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	run := func(t *testing.T, db *pgxpool.Pool, fixture harnessEvalCase) (object, string, []object) {
		t.Helper()
		ctx := context.Background()
		exec := func(sql string, args ...any) {
			t.Helper()
			if _, err := db.Exec(ctx, sql, args...); err != nil {
				t.Fatal(err)
			}
		}
		exec("INSERT INTO accounts (id) VALUES ($1)", evalAccount)
		fixture.Fixture.Clock = time.Now()
		ids := seedEvalTurn(t, db, fixture, prompt)
		exec("INSERT INTO model_config_versions (id,providers,published_by,reason) VALUES ($1,'[]',$2,'Live verification')", version, evalAccount)
		exec("UPDATE conversation_turns SET model_id=$1,config_version_id=$2 WHERE id=$3", model, version, ids.TurnID)
		claim, err := claimTurn(ctx, db, client.timeout)
		if err != nil || claim.turn == nil {
			t.Fatalf("could not claim verification turn: %v", err)
		}
		start := time.Now()
		if err := generateTurn(ctx, db, client, nil, claim.turn); err != nil {
			t.Fatal(err)
		}
		var status, answer string
		var issue *string
		var budget object
		var steps []object
		var web json.RawMessage
		err = db.QueryRow(ctx, `SELECT t.status,t.failure_code,a.content,t.context_budget,`+publicTurnStepsJSON+`,a.web
			FROM conversation_turns t JOIN conversation_messages a ON a.id=t.assistant_message_id WHERE t.id=$1`, ids.TurnID).
			Scan(&status, &issue, &answer, &budget, &steps, &web)
		if err != nil || status != "completed" {
			t.Fatalf("verification turn status=%s issue=%v error=%v", status, issue, err)
		}
		var firstMs *int64
		if index := slices.IndexFunc(steps, func(step object) bool { return step["kind"] == "answer" }); index >= 0 {
			if at, err := time.Parse(time.RFC3339Nano, textValue(steps[index]["startedAt"])); err == nil {
				ms := at.Sub(start).Milliseconds()
				firstMs = &ms
			}
		}
		log, err := json.Marshal(object{"model": model, "answer": answer, "elapsedMs": time.Since(start).Milliseconds(),
			"firstMs": firstMs, "budget": budget, "steps": steps, "web": web})
		if err != nil {
			t.Fatal(err)
		}
		t.Log(string(log))
		return budget, answer, steps
	}
	if os.Getenv("VERIFY_LIVE_ONLY") != "long" {
		t.Run("web", func(t *testing.T) {
			t.Parallel()
			var test harnessEvalCase
			test.ID, test.Input.Query = "live-web", "搜索一下人工智能最新进展"
			_, answer, steps := run(t, integrationDB(t), test)
			search := slices.IndexFunc(steps, func(step object) bool { return step["kind"] == "web_search" && step["status"] == "completed" })
			adopt := slices.IndexFunc(steps, func(step object) bool { return step["kind"] == "web_evidence" })
			if search < 0 || adopt <= search {
				t.Fatal("the answer should follow a real search and evidence submission")
			}
			readKeys := make(map[string]bool)
			for _, step := range steps[search+1 : adopt] {
				if step["kind"] == "web_fetch" && step["status"] == "completed" {
					readKeys[textValue(step["stepKey"])] = true
				}
			}
			evidence := steps[adopt]["activity"].(map[string]any)["sources"].([]any)
			acceptedURLs := make(map[string]bool)
			for _, source := range evidence {
				entry := source.(map[string]any)
				key := textValue(entry["stepKey"])
				if entry["kind"] == "page_body" && !readKeys[key] || entry["kind"] == "search_summary" && key != steps[search]["stepKey"] {
					t.Fatalf("invalid adopted evidence provenance: %v", entry)
				}
				acceptedURLs[textValue(entry["url"])] = true
			}
			citations := regexp.MustCompile(`\]\((https?://[^)\s]+)\)`).FindAllStringSubmatch(answer, -1)
			for _, citation := range citations {
				if !acceptedURLs[normalizeWebURL(citation[1])] {
					t.Errorf("citation omitted from submitted evidence: %s", citation[1])
				}
			}
			if len(readKeys) == 0 || len(evidence) < 2 || len(citations) == 0 {
				t.Fatalf("reads=%d evidence=%d citations=%d", len(readKeys), len(evidence), len(citations))
			}
		})
	}
	if os.Getenv("VERIFY_LIVE_ONLY") != "web" {
		t.Run("long", func(t *testing.T) {
			t.Parallel()
			var test harnessEvalCase
			test.ID = "live-long"
			test.Input.Query = "Do not use the internet. 请只返回历史中首尾两条校验码。 Return the earlier and later verification codes exactly."
			const filler = " the river flows past green trees and old stone walls at dawn"
			block := strings.Repeat(filler, 830)
			for i := range 100 {
				content := block
				if i == 0 {
					content = "The earlier verification code is ORCHID-5187. " + content
				}
				if i == 99 {
					content += " 中文记录，后一条校验码是 HARBOR-2639。"
				}
				test.Input.History = append(test.Input.History, message{"user", content}, message{"assistant", "Recorded."})
			}
			budget, answer, _ := run(t, integrationDB(t), test)
			actual, _ := budget["inputTokensActual"].(float64)
			if actual < 950000 || budget["summaryStatus"] != "unchanged" || !strings.Contains(answer, "ORCHID-5187") ||
				!strings.Contains(answer, "HARBOR-2639") {
				t.Fatalf("near-1M original history was not carried through, actual input %v", actual)
			}
		})
	}
}
