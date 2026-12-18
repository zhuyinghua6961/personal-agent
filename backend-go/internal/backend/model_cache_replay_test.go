package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/prompts"
)

type cacheReplayTurn struct {
	question  string
	intent    turnIntent
	sources   []builtinSource
	expected  []string
	citations []string
	tool      bool
}

func TestMultiturnModelCache(t *testing.T) {
	report := os.Getenv("MODEL_CACHE_REPLAY_REPORT")
	if report == "" {
		t.Skip("set MODEL_CACHE_REPLAY_REPORT to run the live replay")
	}
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Fatal("set TEST_DATABASE_URL to an isolated test database")
	}
	live, err := newRuntimeClient()
	if err != nil || live == nil {
		t.Fatal("model Runtime is unavailable")
	}
	upstream, err := url.Parse(live.base)
	if err != nil {
		t.Fatal(err)
	}
	modelID := os.Getenv("MODEL_CACHE_REPLAY_MODEL_ID")
	providerID, modelName, found := strings.Cut(modelID, "/")
	if !found || !modelIDPattern.MatchString(modelID) {
		t.Fatal("set MODEL_CACHE_REPLAY_MODEL_ID to a configured provider/model")
	}
	version := os.Getenv("MODEL_CACHE_REPLAY_CONFIG_VERSION")
	narrow := os.Getenv("MODEL_CACHE_REPLAY_COMPRESSION_VERSION")
	_, versionErr := uuid.Parse(version)
	_, narrowErr := uuid.Parse(narrow)
	if versionErr != nil || narrowErr != nil {
		t.Fatal("set both live configuration versions")
	}
	db := integrationDB(t)
	ctx := context.Background()
	prompt, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	mustExec("INSERT INTO accounts(id) VALUES($1)", evalAccount)
	narrowEnabled := version != narrow
	mustExec("INSERT INTO model_config_versions(id,providers,published_by,reason) SELECT DISTINCT x,'[]'::jsonb,$1,'Cache evaluation' FROM unnest($2::uuid[]) AS x", evalAccount, []string{version, narrow})
	mustExec("UPDATE builtin_tool_settings SET credential_ref='cache-replay'")
	var fixtures sync.Map
	proxy := httputil.NewSingleHostReverseProxy(upstream)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		const intentModel = "eval/intent"
		if r.URL.Path == "/internal/v1/models" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(object{"models": []modelSummary{
				{ID: modelID, Name: modelName, ProviderID: providerID, ProviderName: providerID},
				{ID: intentModel, Name: "Fixture Intent", ProviderID: "eval", ProviderName: "Fixture", IntentPriority: 1},
			}})
			return
		}
		value, ok := fixtures.Load(r.Header.Get("X-Request-Id"))
		if !ok {
			http.Error(w, "missing fixture", http.StatusBadRequest)
			return
		}
		fixture := value.(cacheReplayTurn)
		var reply any
		switch r.URL.Path {
		case "/internal/v1/llm/intent":
			raw, _ := json.Marshal(fixture.intent)
			reply = object{"text": string(raw), "modelId": intentModel}
		case builtinToolsPath + "search":
			reply = builtinResult{Sources: fixture.sources}
		case builtinToolsPath + "fetch":
			var fetch builtinFetchInput
			if err := json.NewDecoder(r.Body).Decode(&fetch); err != nil {
				http.Error(w, "invalid fetch", 400)
				return
			}
			result := builtinResult{ErrorCode: "BUILTIN_FETCH_FAILED"}
			for _, source := range fixture.sources {
				if source.URL == fetch.URL {
					result = builtinResult{Sources: []builtinSource{source}}
					break
				}
			}
			reply = result
		default:
			proxy.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(reply)
	}))
	t.Cleanup(server.Close)
	live.base = server.URL
	file, err := os.OpenFile(report, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = file.Close() })
	output := json.NewEncoder(file)
	var queue, write sync.Mutex
	count := 100
	if raw := os.Getenv("MODEL_CACHE_REPLAY_SESSIONS"); raw != "" {
		count, err = strconv.Atoi(raw)
		if err != nil || count < 1 || count > 100 {
			t.Fatal("MODEL_CACHE_REPLAY_SESSIONS must be between 1 and 100")
		}
	}
	parallel := 8
	if raw := os.Getenv("MODEL_CACHE_REPLAY_PARALLEL"); raw != "" {
		parallel, err = strconv.Atoi(raw)
		if err != nil || parallel < 1 || parallel > 16 {
			t.Fatal("invalid MODEL_CACHE_REPLAY_PARALLEL")
		}
	}
	sem := make(chan struct{}, parallel)
	groups := []string{"chat", "reuse_web", "growing_web", "tools", "compression"}
	for index := range count {
		group := groups[index%len(groups)]
		t.Run(fmt.Sprintf("%03d_%s", index+1, group), func(t *testing.T) {
			t.Parallel()
			sem <- struct{}{}
			defer func() { <-sem }()
			session := uuid.NewString()
			mustExec("INSERT INTO conversations(id,account_id,title) VALUES($1,$2,'Cache replay')", session, evalAccount)
			modelVersion := version
			if group == "compression" && narrowEnabled {
				modelVersion = narrow
			}
			turns := cacheReplaySession(index, group, session)
			for round, fixture := range turns {
				requestID := uuid.NewString()
				fixtures.Store(requestID, fixture)
				started := time.Now()
				queue.Lock()
				ids, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (turnIDs, error) {
					return queueTurn(ctx, tx, evalAccount, session, requestID, turnSubmission{
						key: uuid.NewString(), model: modelID, content: fixture.question, thinkingMode: "default",
					}, turnConfig{&modelVersion, prompt})
				})
				if err != nil {
					queue.Unlock()
					t.Fatal(err)
				}
				claim, err := claimTurn(ctx, db, turnLease())
				queue.Unlock()
				if err != nil || claim.turn == nil || claim.turn.TurnID != ids.TurnID {
					t.Fatalf("claim for round %d: %v", round+1, err)
				}
				runErr := generateTurn(ctx, db, live, nil, claim.turn)
				fixtures.Delete(requestID)
				var status, answer string
				var failure *string
				var budget object
				var steps []object
				err = db.QueryRow(ctx, `SELECT t.status,t.failure_code,a.content,t.context_budget,`+publicTurnStepsJSON+`
      FROM conversation_turns t JOIN conversation_messages a ON a.id=t.assistant_message_id WHERE t.id=$1`, ids.TurnID).
					Scan(&status, &failure, &answer, &budget, &steps)
				if err != nil {
					t.Fatal(err)
				}
				facts, links := true, true
				for _, fact := range fixture.expected {
					facts = facts && strings.Contains(answer, fact)
				}
				for _, link := range fixture.citations {
					links = links && strings.Contains(answer, link+"#snapshot-")
				}
				toolOK := !fixture.tool
				for _, step := range steps {
					if step["kind"] == "tool" && step["status"] == "completed" {
						toolOK = true
					}
				}
				row := object{"session": index + 1, "modelId": modelID, "group": group, "language": map[bool]string{true: "zh", false: "en"}[(index/len(groups))%2 == 0],
					"round": round + 1, "requestId": requestID, "status": status, "failure": failure, "facts": facts, "citations": links,
					"checks": len(fixture.expected), "citationChecks": len(fixture.citations), "tool": toolOK, "budget": budget,
					"elapsedMs": time.Since(started).Milliseconds()}
				if runErr != nil {
					row["workerError"] = fmt.Sprintf("%T", runErr)
				}
				write.Lock()
				err = output.Encode(row)
				write.Unlock()
				if err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

func cacheReplaySession(index int, group, session string) []cacheReplayTurn {
	zh := (index/5)%2 == 0
	label := func(en, cn string) string {
		if zh {
			return cn
		}
		return en
	}
	sessionID := fmt.Sprintf("S%03d", index+1)
	code := func(round int) string { return fmt.Sprintf("R-%s-%02d", sessionID, round) }
	var turns []cacheReplayTurn
	knownWeb := []string{}
	for round := 1; round <= 10; round++ {
		fixture := cacheReplayTurn{intent: turnIntent{Web: "none", Links: []int{}}}
		question := label("Give the original record code exactly. Use the prior conversation as needed.", "请准确给出最初的记录编号，需要时参考本会话历史。")
		fixture.expected = []string{code(1)}
		if round == 1 {
			question = label("Remember the following original record code for later questions: ", "记住下面的原始记录编号，稍后会追问：") + code(1) + ". " + question
			question = "Session " + session + ". " + question
		} else {
			question = fmt.Sprintf("%s %d. %s", label("Review step", "复核步骤"), round, question)
		}
		if group == "tools" && round%3 == 0 {
			expr := fmt.Sprintf("%d*17+23", 803+index+round)
			result := strconv.Itoa((803+index+round)*17 + 23)
			fixture.intent.Tools = []toolRequest{{Name: "calculator", Args: json.RawMessage(fmt.Sprintf(`{"expression":%q}`, expr))}}
			question += label(" Also calculate and print ", "同时请计算并写出结果 ") + expr + "."
			fixture.expected = append(fixture.expected, result)
			fixture.tool = true
		}
		if group == "compression" {
			fact := fmt.Sprintf("%s %d = %s. ", label("Important latest checkpoint", "重要的最新检查点"), round, code(round))
			filler := label("The team recorded wind direction and equipment storage in a separate log. ", "现场团队另行记录了风向、设备存放位置、运输路线和站点交接事项。")
			question += "\n" + fact + strings.Repeat(filler, 65) + label("\nProvide the latest checkpoint code too.", "\n同时给出最新检查点的编号。")
			if round > 1 {
				fixture.expected = append(fixture.expected, code(round))
			}
		}
		if (group == "reuse_web" && round == 1) || (group == "growing_web" && (round == 1 || round%2 == 0)) {
			link := fmt.Sprintf("https://example.com/cache-replay/%s/%d", session, round)
			keyword := label("calibration", "校准")
			qualifier := fmt.Sprintf("Q-%s-%02d", sessionID, round)
			section := func(i int) string {
				return fmt.Sprintf("%d. %s\n", i, label("Staff recorded equipment, staging locations and morning attendance. These log entries describe routine operations.", "人员记录了设备存放、进场时段、现场交接和巡检路线。这些条目均为常规作业记录。"))
			}
			var source strings.Builder
			source.WriteString("# " + session + " " + strconv.Itoa(round) + "\n")
			for i := 0; i < 115+(index%5)*13; i++ {
				source.WriteString(section(i))
				if i == 10 {
					source.WriteString(keyword + label(" primary record code is ", "主要记录编号是 ") + code(round) + ".\n")
				}
				if i == 95 {
					source.WriteString(keyword + label(" exception code is ", "例外条件代码是 ") + qualifier + ".\n")
				}
			}
			fixture.sources = []builtinSource{{URL: link, Title: "Inspection report " + strconv.Itoa(round), Text: source.String()}}
			fixture.intent.Web, fixture.intent.Topic = "search", keyword+" "+sessionID
			if group == "growing_web" && round > 1 {
				fixture.intent.Web = "read"
				fixture.intent.Topic = ""
				fixture.intent.Links = []int{1}
				fixture.intent.EvidenceQuery = keyword
				question += " " + label("Read this page and give its exact calibration record and exception codes with its attached snapshot citation: ", "阅读这份网页，给出校准记录编号、例外条件代码和快照引用链接：") + link
				fixture.expected = append(fixture.expected, code(round), qualifier)
			} else {
				question += " " + label("Find the inspection report and repeat the original record code with its exact snapshot citation.", "请搜索巡检报告，并同时给出原始记录编号和完整快照引用。")
			}
			fixture.citations = []string{link}
			knownWeb = append(knownWeb, link)
		} else if len(knownWeb) > 0 {
			link := knownWeb[len(knownWeb)-1]
			question += " " + label("Include the exact snapshot citation from the latest inspection report in this conversation.", "同时给出本会话最近一次巡检报告的完整快照引用。")
			fixture.citations = []string{link}
		}
		fixture.question = question
		turns = append(turns, fixture)
	}
	return turns
}
