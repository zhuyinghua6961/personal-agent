package backend

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"personal-agent/backend-go/internal/im"
)

func TestQQToolsUseCurrentMessageAndReportSteps(t *testing.T) {
	var outbound atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/v1/models" && r.Header.Get("X-IM-Job-Id") != "01234567-1234-4123-8123-123456789123" {
			t.Errorf("missing trace identity for %s", r.URL.Path)
		}
		switch r.URL.Path {
		case "/internal/v1/models":
			w.Write([]byte(`{"models":[]}`))
		case "/internal/v1/llm/context":
			w.Write([]byte(`{"contextWindow":16000,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"test","systemPrompt":"system","summaryPrompt":"summary"}`))
		case "/internal/v1/builtin-tools/search":
			outbound.Add(1)
			var query builtinSearchInput
			if err := json.NewDecoder(r.Body).Decode(&query); err != nil || query.Query != "地球" {
				t.Errorf("search input %q (%v)", query.Query, err)
			}
			w.Write([]byte(`{"sources":[{"url":"https://example.org/earth","title":"出处","text":"网页证据"}]}`))
		case "/internal/v1/builtin-tools/asr":
			outbound.Add(1)
			w.Write([]byte(`{"requestId":"asr-fixture","text":"语音正文","durationMs":1000}`))
		case "/internal/v1/builtin-tools/ocr":
			outbound.Add(1)
			var image builtinImage
			if err := json.NewDecoder(r.Body).Decode(&image); err != nil || image.MediaType != "image/png" || string(image.Image) != "fixture" {
				t.Errorf("unexpected OCR input: %+v (%v)", image, err)
			}
			w.Write([]byte(`{"pages":[{"index":0,"text":"识别到的文字"}]}`))
		case "/internal/v1/llm/stream":
			var input chatInput
			err := json.NewDecoder(r.Body).Decode(&input)
			if err != nil || len(input.Messages) < 2 {
				t.Errorf("unexpected model input: %+v (%v)", input, err)
			}
			raw, _ := json.Marshal(input.Messages)
			got := string(raw)
			if outbound.Load() == 3 && (!strings.Contains(got, "网页证据") || !strings.Contains(got, "识别到的文字") || !strings.Contains(got, "语音正文") || !strings.Contains(got, "moon")) {
				t.Errorf("missing tool evidence: %s", got)
			}
			w.Write([]byte("event: delta\ndata: {\"text\":\"通过\"}\n\nevent: done\ndata: {}\n\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	runtime := &runtimeClient{base: server.URL, token: "test", timeout: time.Second, client: *server.Client()}
	service := Service{runtime: runtime, qqMediaReader: func(_ context.Context, address string, _ int) ([]byte, string, error) {
		switch {
		case strings.HasSuffix(address, ".csv"):
			return []byte("item,amount\nmoon,10\n"), "text/plain", nil
		case strings.HasSuffix(address, ".wav"):
			return []byte("wav-fixture"), "audio/wave", nil
		default:
			return []byte("fixture"), "image/png", nil
		}
	}}
	generate, err := service.qqGenerator("mock/chat")
	if err != nil {
		t.Fatal(err)
	}
	var steps []im.Step
	input := im.Input{Text: "/搜索 地球", Question: "/搜索 地球", History: []string{"历史私聊"}, Images: []string{"https://gchat.qpic.cn/a"},
		Attachments: []im.Attachment{
			{URL: "https://gchat.qpic.cn/example.csv", Name: "example.csv"},
			{URL: "https://gchat.qpic.cn/example.wav", MIME: "voice"},
		},
		JobID: "01234567-1234-4123-8123-123456789123", Trace: func(step im.Step) { steps = append(steps, step) }}
	if _, err := generate(t.Context(), input); err != nil || outbound.Load() != 0 {
		t.Fatalf("unapproved input reached tools (%v)", err)
	}
	input.ToolsAllowed = true
	steps = nil
	if reply, err := generate(t.Context(), input); err != nil || reply != "通过" || outbound.Load() != 3 {
		t.Fatalf("QQ generation failed, %q %v, calls %d", reply, err, outbound.Load())
	}
	for _, kind := range []string{"web_search", "ocr", "asr", "document", "model"} {
		found := false
		for _, step := range steps {
			found = found || (step.Kind == kind && step.Status == "completed")
		}
		if !found {
			t.Fatalf("missing QQ step %s: %+v", kind, steps)
		}
	}
}

func TestQQObservabilityFiltersAndTimeline(t *testing.T) {
	ctx := t.Context()
	db := integrationDB(t)
	query := `
		INSERT INTO accounts(id,role) VALUES ('qq-owner','owner'),('observer','owner');
		INSERT INTO im_instances(id,binding_key,notice_key,notice_version,owner_account_id)
		  VALUES ('12000000-0000-4000-8000-000000000000','key','notice','v','qq-owner');
		INSERT INTO im_chats(id,instance_id,kind,peer_key)
		  VALUES ('13000000-0000-4000-8000-000000000000','12000000-0000-4000-8000-000000000000','direct',decode(repeat('10',32),'hex'));
		INSERT INTO im_events(chat_id,message_key,position,expires_at)
		  VALUES ('13000000-0000-4000-8000-000000000000',decode(repeat('20',32),'hex'),10,now()+interval '1 day');
		INSERT INTO im_jobs(id,chat_id,trigger_position,kind,state,request,response,deadline,delivered_at,visible_position,execution)
		  VALUES ('14000000-0000-4000-8000-000000000000','13000000-0000-4000-8000-000000000000',10,'chat','sent',
		  'private-query','private-answer',now()+interval '59 minutes',now(),11,'[{"id":"ocr:0","kind":"ocr","status":"completed"}]');
	`
	if _, err := db.Exec(ctx, query); err != nil {
		t.Fatal(err)
	}
	config := modelConfig{db: db, readToken: sha256.Sum256([]byte("qq-test-key"))}
	report, err := json.Marshal(object{
		"id": "15000000-0000-4000-8000-000000000000", "imJobId": "14000000-0000-4000-8000-000000000000",
		"requestId": "test", "provider": "mock", "model": "chat", "modelId": "mock/chat", "purpose": "answer",
		"status": "completed", "startedAt": time.Now(), "durationMs": 100, "usage": object{"inputTokens": 100, "cacheHitTokens": 40},
	})
	if err != nil {
		t.Fatal(err)
	}
	reportReq := httptest.NewRequest("POST", "/internal/v1/model-calls", strings.NewReader(string(report))).WithContext(ctx)
	reportReq.Header.Set("Authorization", "Bearer qq-test-key")
	reportReq.Header.Set("Content-Type", "application/json")
	reportResponse := httptest.NewRecorder()
	if err := config.recordModelCall(&request{Request: reportReq, ResponseWriter: reportResponse}); err != nil || reportResponse.Code != 204 {
		t.Fatalf("record QQ call: %d %v", reportResponse.Code, err)
	}

	service := Service{db: db}
	invoke := func(path string, run endpoint) string {
		t.Helper()
		response := httptest.NewRecorder()
		req := withTestID(httptest.NewRequest("GET", path, nil).WithContext(ctx), "14000000-0000-4000-8000-000000000000")
		err := run(&request{Request: req, ResponseWriter: response, id: "check", account: account{ID: "observer", Role: "owner"}})
		if err != nil || response.Code != 200 {
			t.Fatalf("request %s: %d, %v", path, response.Code, err)
		}
		return response.Body.String()
	}
	cache := invoke("/v1/admin/model-cache?channel=qq&accountId=qq-owner", service.modelCache)
	if !strings.Contains(cache, `"hitRate":0.4`) || !strings.Contains(cache, `"channel":"qq"`) && !strings.Contains(cache, `"channel" : "qq"`) {
		t.Fatalf("missing QQ cache breakdown: %s", cache)
	}
	traces := invoke("/v1/admin/conversation-traces?channel=qq&status=completed", service.listTurnTraces)
	if !strings.Contains(traces, "14000000-0000-4000-8000-000000000000") || strings.Contains(traces, "private-") {
		t.Fatalf("unexpected trace listing: %s", traces)
	}
	detail := invoke("/v1/admin/conversation-traces/14000000-0000-4000-8000-000000000000", func(r *request) error {
		route := chi.NewRouteContext()
		route.URLParams.Add("turnID", "14000000-0000-4000-8000-000000000000")
		r.Request = r.Request.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, route))
		return service.getTurnTrace(r)
	})
	if !strings.Contains(detail, "缓存命中 Token 40") || !strings.Contains(detail, "ocr:0") || strings.Contains(detail, "private-") {
		t.Fatalf("unexpected trace detail: %s", detail)
	}

	if hidden := invoke("/v1/admin/conversation-traces?channel=web", service.listTurnTraces); strings.Contains(hidden, "14000000-0000-4000-8000-000000000000") {
		t.Fatalf("QQ trace leaked into web results: %s", hidden)
	}
}
