package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

func TestCloudProjectMembershipAndMemory(t *testing.T) {
	db := integrationDB(t)
	s := &Service{db: db}
	ctx := context.Background()
	owner, other := uuid.NewString(), uuid.NewString()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO accounts(id,role) VALUES ($1,'user'),($2,'user')", owner, other)
	invoke := func(handler endpoint, accountID, key, path, body string, params map[string]string, status int) object {
		t.Helper()
		req := httptest.NewRequest("POST", path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", key)
		route := chi.NewRouteContext()
		for name, value := range params {
			route.URLParams.Add(name, value)
		}
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, route))
		response := httptest.NewRecorder()
		r := &request{Request: req, ResponseWriter: response, account: account{ID: accountID}}
		err := handler(r)
		var out object
		if status >= 400 {
			var api *apiError
			if !errors.As(err, &api) || api.Status != status {
				t.Fatalf("%s: want status %d, got %v", path, status, err)
			}
			return out
		}
		if err != nil || response.Code != status || json.Unmarshal(response.Body.Bytes(), &out) != nil {
			t.Fatalf("%s: want status %d, got %d %s (%v)", path, status, response.Code, response.Body, err)
		}
		return out
	}
	create := func(actor, name string) string {
		return invoke(s.createCloudProject, actor, name, "/v1/projects", `{"name":"`+name+`","instructions":"简短回答"}`, nil, 200)["id"].(string)
	}
	a, b, foreign := create(owner, "甲"), create(owner, "乙"), create(other, "外部")
	if replay := create(owner, "甲"); replay != a {
		t.Fatalf("create replay returned %s", replay)
	}
	source, readerA, readerB := uuid.NewString(), uuid.NewString(), uuid.NewString()
	exec("INSERT INTO conversations(id,account_id,title,project_id) VALUES($1,$4,'预算讨论',NULL),($2,$4,'甲的新会话',$5),($3,$4,'乙的新会话',$6)", source, readerA, readerB, owner, a, b)
	turnID, userID, assistantID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	exec(`INSERT INTO conversation_turns(id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,request_id,status)
        VALUES($1,$2,'first',$3,$4,'mock/model','test','completed')`, turnID, source, userID, assistantID)
	exec(`INSERT INTO conversation_messages(id,conversation_id,turn_id,role,content)
        VALUES($1,$2,$3,'user','本次报价预算是 48 万元'),($4,$2,$3,'assistant','建议调整预算至 50 万元')`, userID, source, turnID, assistantID)

	membership := func(actor, body string, status int) object {
		return invoke(s.changeConversationProject, actor, "", "/v1/conversations/"+source+"/project", body, map[string]string{"id": source}, status)
	}
	membership(other, `{"projectId":"`+foreign+`","expectedProjectId":null}`, 404)
	membership(owner, `{"projectId":"`+foreign+`","expectedProjectId":null}`, 404)
	membership(owner, `{"projectId":"`+a+`","expectedProjectId":null}`, 200)
	memory := invoke(s.createProjectMemory, owner, "save", "/v1/projects/"+a+"/memories",
		`{"content":"确认报价方案","conversationId":"`+source+`","messageId":"`+assistantID+`"}`, map[string]string{"projectID": a}, 200)
	manual := invoke(s.createProjectMemory, owner, "manual", "/v1/projects/"+a+"/memories",
		`{"content":"内部报价用人民币"}`, map[string]string{"projectID": a}, 200)
	recall := func(actor, id string) projectTurnContext {
		t.Helper()
		result, err := readProjectTurnContext(ctx, db, &turn{accountID: actor, conversationID: id, dispatchKind: "interactive"}, "报价预算是多少")
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	assertHistory := func(result projectTurnContext, want bool) {
		t.Helper()
		found := false
		for _, item := range result.evidence {
			if item.source.MemoryID == "" && item.source.MessageID == userID {
				found = true
			}
			if strings.Contains(item.content, "50 万元") {
				t.Fatal("assistant draft appeared as automatic history")
			}
		}
		if found != want {
			t.Fatalf("history found=%v want=%v: %+v", found, want, result.evidence)
		}
	}
	assertHistory(recall(owner, readerA), true)
	assertHistory(recall(owner, readerB), false)
	assertHistory(recall(other, readerA), false)
	out := invoke(s.searchConversations, owner, "", "/v1/conversations/search?q=48&projectId="+a, "", nil, 200)
	if len(out["items"].([]any)) != 1 {
		t.Fatalf("scoped search: %v", out)
	}
	membership(owner, `{"expectedProjectId":"`+a+`","referenceEnabled":false}`, 200)
	assertHistory(recall(owner, readerA), false)
	membership(owner, `{"expectedProjectId":"`+a+`","referenceEnabled":true}`, 200)
	assertHistory(recall(owner, readerA), true)
	membership(owner, `{"projectId":"`+b+`","expectedProjectId":"`+a+`"}`, 200)
	membership(owner, `{"projectId":null,"expectedProjectId":"`+a+`"}`, 409)
	assertHistory(recall(owner, readerA), false)
	assertHistory(recall(owner, readerB), true)
	streams := make(chan chatInput, 1)
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		switch req.URL.Path {
		case "/internal/v1/models":
			_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Mock","providerId":"mock","providerName":"Mock"}]}`)
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":8192,"outputReserve":512,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
		case "/internal/v1/llm/stream":
			var input chatInput
			if err := json.NewDecoder(req.Body).Decode(&input); err != nil {
				http.Error(w, err.Error(), 400)
				return
			}
			streams <- input
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "event: delta\ndata: {\"text\":\"48 万元\"}\n\nevent: done\ndata: {}\n\n")
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer runtime.Close()
	t.Setenv("LLM_RUNTIME_URL", runtime.URL)
	t.Setenv("RUNTIME_SERVICE_TOKEN", "runtime")
	t.Setenv("CONVERSATION_DISPATCH_MODE", "postgres")
	t.Setenv("NODE_ENV", "test")
	client, err := newRuntimeClient()
	if err != nil {
		t.Fatal(err)
	}
	s.runtime = client
	send := `{"modelId":"mock/chat","content":"报价预算是多少","projectId":"` + b + `"}`
	created := invoke(s.createConversation, owner, "project-first", "/v1/conversations", send, nil, 202)
	claimed, err := claimInteractiveWork(ctx, db, created["turnId"].(string))
	if err != nil || claimed == nil {
		t.Fatalf("claim: %v", err)
	}
	if err := generateTurn(ctx, db, client, nil, claimed); err != nil {
		t.Fatal(err)
	}
	select {
	case input := <-streams:
		wire, _ := json.Marshal(input.Messages)
		if !strings.Contains(string(wire), "本次报价预算是 48 万元") || strings.Contains(string(wire), "确认报价方案") ||
			!strings.Contains(input.ProjectInstructions, "简短回答") {
			t.Fatalf("wrong final model input: %s, %q", wire, input.ProjectInstructions)
		}
	default:
		t.Fatal("worker did not call the final answer endpoint")
	}
	var persistedSources, persistedHistory, status string
	err = db.QueryRow(ctx, "SELECT project_sources::text,submitted_messages::text,status FROM conversation_turns WHERE id=$1", claimed.TurnID).
		Scan(&persistedSources, &persistedHistory, &status)
	if err != nil || status != "completed" || !strings.Contains(persistedSources, userID) || strings.Contains(persistedHistory, "本次报价预算") {
		t.Fatalf("unexpected completion/source/history: %s %s %s (%v)", status, persistedSources, persistedHistory, err)
	}
	invoke(s.changeConversationProject, owner, "", "/project", `{"projectId":null,"expectedProjectId":"`+b+`"}`,
		map[string]string{"id": created["id"].(string)}, 200)
	replayed := invoke(s.createConversation, owner, "project-first", "/v1/conversations", send, nil, 202)
	if replayed["id"] != created["id"] || replayed["turnId"] != created["turnId"] {
		t.Fatalf("first-turn retry after move: %v", replayed)
	}
	invoke(s.createConversation, owner, "project-first", "/v1/conversations",
		`{"modelId":"mock/chat","content":"报价预算是多少","projectId":"`+a+`"}`, nil, 409)
	items := invoke(s.listProjectMemories, owner, "", "/v1/projects/"+a+"/memories", "", map[string]string{"projectID": a}, 200)["items"].([]any)
	inactive := map[any]any{}
	for _, item := range items {
		record := item.(map[string]any)
		inactive[record["id"]] = record["inactive"]
	}
	if inactive[memory["id"]] != true || inactive[manual["id"]] != false {
		t.Fatalf("unexpected activation states: %v", inactive)
	}
	archive := invoke(s.updateCloudProject, owner, "", "/v1/projects/"+b, `{"archived":true,"revision":1}`, map[string]string{"projectID": b}, 200)
	if archive["archived"] != true {
		t.Fatalf("archive result: %v", archive)
	}
	assertHistory(recall(owner, readerB), false)
}

func TestProjectEvidenceStaysOutOfHistoryReplay(t *testing.T) {
	project := projectTurnContext{evidence: []projectEvidence{{projectSource{ProjectID: "project", MessageID: "message"}, "确认预算 48 万元"}}}
	user := message{"user", "当前问题"}
	input := chatInput{Messages: []message{user}, turnMessages: []message{user}}
	project.addEvidence(modelBudget{ContextWindow: 8000, OutputReserve: 1000}, &input)
	if len(input.Messages) != 2 || len(input.projectSources) != 1 || len(input.turnMessages) != 1 || input.turnMessages[0] != user {
		t.Fatalf("unexpected context separation: %+v", input)
	}
}
