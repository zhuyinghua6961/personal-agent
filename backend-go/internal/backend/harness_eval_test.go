package backend

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"personal-agent/backend-go/internal/prompts"
)

type harnessEvalCase struct {
	ID, Group string
	Input     struct {
		Query      string
		History    []message
		Attachment *struct {
			Type, Text string
			OCRPages   []string
		}
	}
	Fixture struct {
		Clock                time.Time
		Intent               struct{ InvalidResponse json.RawMessage }
		Credential, CancelAt string
		Search               *struct {
			Results []builtinSource
			Error   string
		}
		Pages       []builtinSource
		FetchErrors []struct{ URL, Code string }
	}
	Expect struct {
		Intent struct {
			Web        string
			Attachment bool
		}
		Stages                                 [][]evalStage
		Terminal, Reason                       string
		OCRCalls                               int
		RequiredCitations, ForbiddenAnswerText []string
		AnswerRubric                           string
	}
}

type evalStage struct {
	Tool, Status, Code string
	Args               struct {
		URL             string
		AllOf, Excludes []string
		MaxCodePoints   int
	}
}

type evalCall struct {
	Tool, Query, URL string
	Sources          []builtinSource
}

type harnessEvalAdapter struct {
	sync.Mutex
	test        harnessEvalCase
	calls       []evalCall
	modelCalls  int
	messages    []message
	intentCalls []string
	cancel      context.CancelCauseFunc
	live        *runtimeClient
	model       modelSummary
}

const evalModel = "eval/chat"
const evalIntentModel = "eval/intent"
const evalAccount = "harness-eval"

func (a *harnessEvalAdapter) serve(w http.ResponseWriter, r *http.Request) {
	a.Lock()
	defer a.Unlock()
	w.Header().Set("Content-Type", "application/json")
	respond := func(data any) { _ = json.NewEncoder(w).Encode(data) }
	decode := func(data any) bool {
		if err := json.NewDecoder(r.Body).Decode(data); err != nil {
			http.Error(w, "invalid fixture request", 400)
			return false
		}
		return true
	}
	switch r.URL.Path {
	case "/internal/v1/models":
		respond(object{"models": []modelSummary{a.model}})
	case "/internal/v1/llm/context":
		respond(modelBudget{ContextWindow: 24_000, OutputReserve: 2000, Tokenizer: "utf8",
			UpstreamModel: evalModel, SystemPrompt: "Test system", SummaryPrompt: "Test summary"})
	case "/internal/v1/llm/intent":
		var input struct {
			contextInput
			intentQuestion
		}
		if !decode(&input) {
			return
		}
		a.intentCalls = append(a.intentCalls, input.ModelID)
		if a.live != nil {
			var result json.RawMessage
			err := a.live.postJSON(r.Context(), r.URL.Path, r.Header.Get("X-Request-Id"), input, &result)
			if err != nil {
				var issue *apiError
				if !errors.As(err, &issue) {
					issue = upstreamError
				}
				w.WriteHeader(issue.Status)
				respond(object{"error": issue})
				return
			}
			respond(result)
			return
		}
		respond(object{"text": a.test.stubIntent(input.intentQuestion)})
	case builtinToolsPath + "search":
		var input builtinSearchInput
		if !decode(&input) {
			return
		}
		call := evalCall{Tool: "web_search", Query: input.Query}
		var result builtinResult
		if search := a.test.Fixture.Search; search != nil {
			call.Sources, result.Sources, result.ErrorCode = search.Results, search.Results, search.Error
		}
		a.calls = append(a.calls, call)
		respond(result)
	case builtinToolsPath + "fetch":
		var input builtinFetchInput
		if !decode(&input) {
			return
		}
		call := evalCall{Tool: "web_fetch", URL: input.URL}
		if a.test.Fixture.CancelAt == "web_fetch.started" {
			a.calls = append(a.calls, call)
			a.cancel(turnCancelled)
			return
		}
		result := builtinResult{ErrorCode: "BUILTIN_FETCH_FAILED"}
		for _, errorFixture := range a.test.Fixture.FetchErrors {
			if errorFixture.URL == input.URL {
				result.ErrorCode = errorFixture.Code
			}
		}
		for _, page := range a.test.Fixture.Pages {
			if page.URL == input.URL {
				call.Sources = []builtinSource{page}
				result = builtinResult{Sources: call.Sources}
			}
		}
		a.calls = append(a.calls, call)
		respond(result)
	case builtinToolsPath + "ocr":
		var image builtinImage
		if !decode(&image) {
			return
		}
		var result builtinResult
		n := 0
		for _, call := range a.calls {
			if call.Tool == "ocr" {
				n++
			}
		}
		a.calls = append(a.calls, evalCall{Tool: "ocr"})
		if file := a.test.Input.Attachment; file != nil && n < len(file.OCRPages) && len(image.Image) > 0 {
			result.Pages = []builtinPage{{Text: file.OCRPages[n], FinishReason: "stop"}}
		} else {
			result.ErrorCode = "BUILTIN_INVALID_REQUEST"
		}
		respond(result)
	case "/internal/v1/llm/stream":
		var input chatInput
		if !decode(&input) {
			return
		}
		a.modelCalls++
		a.messages = input.Messages
		w.Header().Set("Content-Type", "text/event-stream")
		payload, _ := json.Marshal(object{"text": fixtureAnswer(a.test.ID, input.Messages)})
		_, _ = fmt.Fprintf(w, "event: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", payload)
	default:
		http.NotFound(w, r)
	}
}

var fixtureTopics = map[string]string{
	"H09": "上海 明天天气", "H10": "北辰市图书馆 本周日 开放时间", "H11": "Rust 当前稳定版",
	"H12": "上海博物馆 最近 闭馆通知", "H13": "Northstar Design Museum current ticket price",
	"H14": "北辰市 地铁8号线 最新首班车", "H15": "松林 海湾 最近 周末市集 时间 地点 组织方 市政公告",
	"H16": "北辰市 公交卡 挂失流程", "H17": "北辰市图书馆 借阅证 办理流程", "H26": "北辰市 最新 租房补贴 官方公告",
	"H27": "松林市 公交 时刻调整 官方公告", "H28": "Northstar SDK official migration guide",
	"H29": "海湾马拉松 今年 报名规则 官网", "H30": "北辰市图书馆 新公告 开放时间",
	"H33": "北辰市博物馆 最新票价", "H35": "北辰市图书馆 旧证换新证 公告",
	"H44": "北辰市 上周 新增公交线路", "H45": "北辰市 蓝松花节 今年 活动公告", "H47": "北辰市 本周路况",
}

func (c harnessEvalCase) stubIntent(input intentQuestion) string {
	if len(c.Fixture.Intent.InvalidResponse) > 0 {
		return string(c.Fixture.Intent.InvalidResponse)
	}
	intent := turnIntent{Web: c.Expect.Intent.Web, Attachment: c.Expect.Intent.Attachment,
		Clarify: c.Expect.Terminal == "clarify", Topic: fixtureTopics[c.ID], Links: []int{}}
	// Only prior-to-search reads use user-supplied links. If link extraction is
	// broken the stub can't fill in an index, which will fail replay.
	if intent.reads() {
		for _, group := range c.Expect.Stages {
			for _, step := range group {
				for _, link := range input.Links {
					if step.Tool == "web_fetch" && strings.SplitN(normalizeWebURL(step.Args.URL), "?", 2)[0] == link.Label {
						intent.Links = append(intent.Links, link.ID)
					}
				}
			}
		}
	}
	data, _ := json.Marshal(intent)
	return string(data)
}

func newEvalStorage(t *testing.T) *objectStorage {
	t.Helper()
	pdf, err := os.ReadFile("../../scripts/fixtures/documents/scan.pdf")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"harness-scan"`)
		http.ServeContent(w, r, "scan.pdf", time.Unix(1, 0), strings.NewReader(string(pdf)))
	}))
	t.Cleanup(server.Close)
	core, err := minio.NewCore(strings.TrimPrefix(server.URL, "http://"), &minio.Options{
		Creds: credentials.NewStaticV4("fixture", "fixture", ""), Region: "us-east-1", BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	return &objectStorage{Core: *core, bucket: "fixture"}
}

func seedEvalTurn(t *testing.T, db *pgxpool.Pool, test harnessEvalCase, promptVersion string) turnIDs {
	t.Helper()
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	clock := test.Fixture.Clock
	if clock.IsZero() {
		clock = time.Date(2026, 12, 4, 1, 0, 0, 0, time.UTC)
	}
	conversation := uuid.NewString()
	exec("INSERT INTO conversations (id,account_id,title) VALUES ($1,$2,'Harness fixture')", conversation, evalAccount)
	exec("UPDATE builtin_tool_settings SET credential_ref=CASE WHEN $1 THEN NULL ELSE 'test-reference' END", test.Fixture.Credential == "missing")
	insert := func(status, question, answer string, files []string) turnIDs {
		ids := turnIDs{uuid.NewString(), uuid.NewString(), uuid.NewString()}
		exec(`INSERT INTO conversation_turns (id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,
			request_id,status,queued_at,prompt_version,attachment_ids)
			VALUES ($1,$2,$1::uuid::text,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::text[]::uuid[],'{}'))`,
			ids.TurnID, conversation, ids.UserID, ids.AssistantID, evalModel, test.ID, status, clock, promptVersion, files)
		exec(`INSERT INTO conversation_messages (id,conversation_id,turn_id,role,content) VALUES
			($1,$2,$3,'user',$4),($5,$2,$3,'assistant',$6)`, ids.UserID, conversation, ids.TurnID, question, ids.AssistantID, answer)
		return ids
	}
	for i, entry := range test.Input.History {
		if entry.Role != "user" {
			continue
		}
		var answer string
		if i+1 < len(test.Input.History) && test.Input.History[i+1].Role == "assistant" {
			answer = test.Input.History[i+1].Content
		}
		insert("completed", entry.Content, answer, nil)
	}
	files := []string{}
	if file := test.Input.Attachment; file != nil {
		id := uuid.NewString()
		files = append(files, id)
		exec(`INSERT INTO stored_objects (id,object_key,filename,content_type,size_bytes)
			VALUES ($1,$1::uuid::text,'fixture.pdf','application/pdf',1)`, id)
		exec("INSERT INTO conversation_files (object_id,conversation_id) VALUES ($1,$2)", id, conversation)
		if file.Type == "scan" {
			exec("INSERT INTO attachment_documents(attachment_id,status,error_code,page_count) VALUES ($1,'failed','PDF_NO_TEXT',1)", id)
		} else {
			exec("INSERT INTO attachment_documents(attachment_id,status,page_count,segment_count) VALUES ($1,'ready',1,1)", id)
			exec("INSERT INTO attachment_document_segments VALUES ($1,1,'p1-1',1,NULL,NULL,$2)", id, file.Text)
		}
	}
	return insert("queued", test.Input.Query, "", files)
}

func readHarnessCases(t *testing.T) []harnessEvalCase {
	t.Helper()
	file, err := os.Open("../../scripts/fixtures/harness-eval-v1.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	var cases []harnessEvalCase
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		var entry harnessEvalCase
		if err := json.Unmarshal(scanner.Bytes(), &entry); err != nil {
			t.Fatal(err)
		}
		if entry.ID == "" || slices.ContainsFunc(cases, func(c harnessEvalCase) bool { return c.ID == entry.ID }) {
			t.Fatalf("missing or duplicate case ID %q", entry.ID)
		}
		cases = append(cases, entry)
	}
	if err := scanner.Err(); err != nil || len(cases) != 50 {
		t.Fatalf("want 50 cases, got %d: %v", len(cases), err)
	}
	return cases
}

func TestHarnessEval(t *testing.T) {
	realIntent := os.Getenv("HARNESS_REAL_INTENT") == "1"
	if !realIntent && os.Getenv("HARNESS_EVAL") != "1" {
		t.Skip("set HARNESS_EVAL=1 to run the Harness evaluation")
	}
	cases := readHarnessCases(t)
	db := integrationDB(t)
	storage := newEvalStorage(t)
	ctx := context.Background()
	promptVersion, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	adapter := harnessEvalAdapter{model: modelSummary{ID: evalIntentModel, Name: "Fixture Intent", ProviderID: "eval", ProviderName: "Fixture", IntentPriority: 1}}
	if realIntent {
		adapter.live, err = newRuntimeClient()
		promptVersion = os.Getenv("HARNESS_INTENT_PROMPT_VERSION")
		adapter.model.ID = os.Getenv("HARNESS_INTENT_MODEL")
		if err != nil || adapter.live == nil || promptVersion == "" || adapter.model.ID == "" {
			t.Fatal("set LLM_RUNTIME_URL, RUNTIME_SERVICE_TOKEN, HARNESS_INTENT_MODEL and HARNESS_INTENT_PROMPT_VERSION for the test Runtime")
		}
		if version := os.Getenv("HARNESS_INTENT_CONFIG_VERSION"); version != "" {
			models, err := adapter.live.list(ctx, "harness-eval", &version)
			if err != nil || !slices.ContainsFunc(models, func(model modelSummary) bool { return model.ID == adapter.model.ID && model.IntentPriority > 0 }) {
				t.Fatal("configured live Intent model unavailable")
			}
		}
	}
	server := httptest.NewServer(http.HandlerFunc(adapter.serve))
	t.Cleanup(server.Close)
	client := &runtimeClient{base: server.URL, timeout: 15 * time.Second, client: *server.Client()}
	if _, err := db.Exec(ctx, "INSERT INTO accounts (id) VALUES ($1)", evalAccount); err != nil {
		t.Fatal(err)
	}
	report := evalReport{Mode: "fixture", IntentModel: adapter.model.ID, PromptVersion: promptVersion}
	if adapter.live != nil {
		report.Mode = "live-intent"
	}
	t.Cleanup(func() { report.write(t) })
	for _, test := range cases {
		t.Run(test.ID, func(t *testing.T) {
			turnCtx, cancel := context.WithCancelCause(ctx)
			defer cancel(nil)
			adapter.Lock()
			adapter.test, adapter.cancel = test, cancel
			adapter.calls, adapter.messages, adapter.intentCalls, adapter.modelCalls = nil, nil, nil, 0
			adapter.Unlock()
			ids := seedEvalTurn(t, db, test, promptVersion)
			claimed, err := claimTurn(ctx, db, time.Minute)
			if err != nil || claimed.turn == nil || claimed.turn.TurnID != ids.TurnID {
				t.Fatalf("claim turn: %v", err)
			}
			if version := os.Getenv("HARNESS_INTENT_CONFIG_VERSION"); adapter.live != nil && version != "" {
				claimed.turn.version = &version
			}
			if err := generateTurn(turnCtx, db, client, storage, claimed.turn); err != nil {
				t.Fatal(err)
			}
			adapter.Lock()
			defer adapter.Unlock()
			result := scoreHarnessEval(t, db, test, ids, &adapter)
			report.Cases = append(report.Cases, result)
			for _, failure := range append(slices.Clone(result.Failures), result.AnswerFailures...) {
				t.Error(failure)
			}
		})
	}
}

func TestHarnessReadsTitleOnlySearchResult(t *testing.T) {
	ctx := t.Context()
	db := integrationDB(t)
	test := harnessEvalCase{ID: "H26", Group: "composite"}
	for _, candidate := range readHarnessCases(t) {
		if candidate.ID == test.ID {
			test = candidate
			break
		}
	}
	if test.Fixture.Search == nil {
		t.Fatal("missing H26 search fixture")
	}
	for i := range test.Fixture.Search.Results {
		test.Fixture.Search.Results[i].Text = ""
	}
	if _, err := db.Exec(ctx, "INSERT INTO accounts (id) VALUES ($1)", evalAccount); err != nil {
		t.Fatal(err)
	}
	version, err := prompts.DefaultVersion()
	if err != nil {
		t.Fatal(err)
	}
	ids := seedEvalTurn(t, db, test, version)
	claimed, err := claimTurn(ctx, db, time.Minute)
	if err != nil || claimed.turn == nil || claimed.turn.TurnID != ids.TurnID {
		t.Fatalf("claim turn: %v", err)
	}
	adapter := harnessEvalAdapter{test: test, model: modelSummary{ID: evalIntentModel, Name: "Fixture Intent", ProviderID: "eval", ProviderName: "Fixture", IntentPriority: 1}}
	server := httptest.NewServer(http.HandlerFunc(adapter.serve))
	t.Cleanup(server.Close)
	client := &runtimeClient{base: server.URL, timeout: 15 * time.Second, client: *server.Client()}
	if err := generateTurn(ctx, db, client, nil, claimed.turn); err != nil {
		t.Fatal(err)
	}
	adapter.Lock()
	defer adapter.Unlock()
	result := scoreHarnessEval(t, db, test, ids, &adapter)
	for _, failure := range result.Failures {
		t.Error(failure)
	}
	for _, failure := range result.AnswerFailures {
		t.Error(failure)
	}
}
