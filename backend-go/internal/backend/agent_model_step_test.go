package backend

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRunAgentModelStep(t *testing.T) {
	for _, tc := range []struct {
		name  string
		done  string
		valid bool
	}{
		{"complete", "event: done\ndata: {\"usage\":{\"inputTokens\":20,\"outputTokens\":10}}\n\n", true},
		{"truncated", "event: done\ndata: {\"truncated\":true}\n\n", false},
		{"disconnected", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			requests := make(chan chatInput, 1)
			runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/internal/v1/llm/stream" {
					t.Errorf("unexpected agent model route %q", r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
					return
				}
				var input chatInput
				if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
					t.Error(err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				requests <- input
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = fmt.Fprint(w, "event: reasoning\ndata: {\"summary\":\"Reviewing the evidence\"}\n\n"+
					"event: delta\ndata: {\"text\":\"{\\\"kind\\\":\\\"respond\\\"}\"}\n\n"+tc.done)
			}))
			defer runtime.Close()
			t.Setenv("LLM_RUNTIME_URL", runtime.URL)
			t.Setenv("RUNTIME_SERVICE_TOKEN", "test-runtime-token")
			client, err := newRuntimeClient()
			if err != nil {
				t.Fatal(err)
			}
			const billingID = "deed8307-b6f4-4371-99fd-990a776df1d5"
			progress := ""
			result, err := client.runAgentModelStep(t.Context(), "agent-step-test", chatInput{
				contextInput:   contextInput{ModelID: "mock/chat"},
				Messages:       []message{{Role: "user", Content: "Compare the materials"}},
				BillingAttempt: billingID,
				AgentStep:      &agentModelStep{Kind: "decision", Instructions: "Choose the next action.", MaxOutputTokens: 128},
			}, func(summary string) error {
				progress = summary
				return nil
			})
			if tc.valid {
				if err != nil || result.Text != `{"kind":"respond"}` || result.Usage["outputTokens"] != float64(10) {
					t.Fatalf("unexpected completed result: %+v %v", result, err)
				}
			} else if (!errors.Is(err, agentModelOutputInvalid) && !errors.Is(err, upstreamError)) || result.Text != "" {
				t.Fatalf("an incomplete response produced a result: %+v %v", result, err)
			}
			if progress != "Reviewing the evidence" {
				t.Fatalf("progress summary not delivered: %q", progress)
			}
			select {
			case input := <-requests:
				if input.AgentStep == nil || input.AgentStep.Kind != "decision" || input.AgentStep.MaxOutputTokens != 128 ||
					input.BillingAttempt != billingID || input.BillingPurpose != "metered" {
					t.Fatalf("request lost step metadata or billing identity: %+v", input)
				}
			default:
				t.Fatal("Runtime did not receive the request")
			}
		})
	}
}
