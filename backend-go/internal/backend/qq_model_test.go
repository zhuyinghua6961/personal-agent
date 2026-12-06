package backend

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"personal-agent/backend-go/internal/im"
)

func TestQQGeneratorUsesTextOnlyRuntime(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer qq-test-token" ||
			r.Header.Get("X-Turn-Id") != "" {
			t.Error("expected isolated Runtime service request")
		}
		switch r.URL.Path {
		case "/internal/v1/llm/context":
			fmt.Fprint(w, `{"contextWindow":8192,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"test","systemPrompt":"system","summaryPrompt":"summary"}`)
		case "/internal/v1/llm/stream":
			var input struct {
				ModelID        string    `json:"modelId"`
				Messages       []message `json:"messages"`
				ConversationID string    `json:"conversationId"`
				Web            bool      `json:"webEnabled"`
			}
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.ConversationID != "" ||
				input.Web || input.ModelID != "mock/chat" || len(input.Messages) != 3 ||
				!strings.Contains(input.Messages[0].Content, "主题") || !strings.Contains(input.Messages[2].Content, "提问") {
				t.Errorf("unexpected stream input: %#v (%v)", input, err)
			}
			fmt.Fprint(w, "event: reasoning\ndata: {}\n\nevent: delta\ndata: {\"text\":\"收到\"}\n\nevent: done\ndata: {}\n\n")
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	t.Setenv("LLM_RUNTIME_URL", server.URL)
	t.Setenv("RUNTIME_SERVICE_TOKEN", "qq-test-token")
	t.Setenv("MODEL_CONFIG_YAML_PATH", "")
	t.Setenv("MODEL_CONFIG_READ_TOKEN", "")
	generate, err := NewQQGenerator(nil, "mock/chat")
	if err != nil {
		t.Fatal(err)
	}
	reply, err := generate(t.Context(), im.Input{
		Question: "提问", History: []string{"较新记录", "较早记录"}, Memory: []string{"# 主题"},
	})
	if err != nil || reply != "收到" {
		t.Fatalf("unexpected QQ reply %q (%v)", reply, err)
	}
}
