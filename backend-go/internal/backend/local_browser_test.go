package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"personal-agent/backend-go/internal/timeouts"
)

func TestDesktopBrowserUsesAgentDecisionAndPublishesEvidence(t *testing.T) {
	const address = "https://example.org/releases"
	const fact = "The release supports macOS and Linux."
	for _, name := range []string{"direct", "browser", "no-provider", "revoked", "offline"} {
		t.Run(name, func(t *testing.T) {
			db := integrationDB(t)
			conversation, device := insertAgentTestConversation(t, db), uuid.NewString()
			if _, err := db.Exec(t.Context(), "UPDATE conversations SET local_device_id=$2 WHERE id=$1", conversation, device); err != nil {
				t.Fatal(err)
			}
			turn := startAgentTestTurn(t, db, conversation)
			deadline := turn.agentDeadline
			turn.agentDeadline = nil
			turn.localWorkspace = &localWorkspace{BrowserRead: true}
			question, intent := "Read "+address, `{"web":"read","attachment":false,"clarify":false,"links":[1],"topic":"","needsLocalWorkspace":false}`
			if name == "offline" {
				question, intent = "不要联网，解释语义化版本。", `{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","needsLocalWorkspace":false}`
			}
			if _, err := db.Exec(t.Context(), "UPDATE conversation_messages SET content=$2 WHERE id=$1", turn.UserID, question); err != nil {
				t.Fatal(err)
			}
			if name != "no-provider" {
				if _, err := db.Exec(t.Context(), "UPDATE builtin_tool_settings SET credential_ref='browser-test'"); err != nil {
					t.Fatal(err)
				}
			}
			var modelCalls, networkCalls atomic.Int32
			runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/internal/v1/models":
					fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Chat","providerId":"mock","providerName":"Mock","intentPriority":1}]}`)
				case "/internal/v1/llm/context":
					fmt.Fprint(w, `{"contextWindow":32000,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"chat","systemPrompt":"system","summaryPrompt":"summary"}`)
				case "/internal/v1/llm/intent":
					var input intentQuestion
					if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.LocalWorkspace == nil ||
						!input.LocalWorkspace.BrowserRead || input.LocalWorkspace.Bound {
						t.Errorf("browser must be available without a directory: %+v, %v", input.LocalWorkspace, err)
					}
					json.NewEncoder(w).Encode(object{"text": intent})
				case builtinToolsPath + "search", builtinToolsPath + "fetch":
					networkCalls.Add(1)
					fmt.Fprint(w, `{"sources":[]}`)
				case "/internal/v1/llm/stream":
					var input chatInput
					if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.OutputContract == nil || !input.OutputContract.LocalBrowserRead {
						t.Errorf("decision did not advertise the browser: %v", err)
						w.WriteHeader(400)
						return
					}
					if modelCalls.Add(1) == 1 && name != "direct" {
						writeAgentSkillFixtureReply(w, fmt.Sprintf(`{"kind":"tool","tool":{"name":"local_browser_read","args":{"linkId":%q}}}`, agentWebLinkID(turn.TurnID, address)))
						return
					}
					writeAgentSkillFixtureReply(w, `{"kind":"finalize"}`)
				default:
					http.NotFound(w, r)
				}
			}))
			defer runtime.Close()

			client := &runtimeClient{base: runtime.URL, token: "fixture", timeout: timeouts.Current().Control}
			input, err := buildTurnContext(t.Context(), db, client, turn, nil)
			if err != nil || (input.agentFiles != nil) == (name == "offline") || networkCalls.Load() != 0 {
				t.Fatalf("incorrect browser route: agent=%t, network=%d, %v", input.agentFiles != nil, networkCalls.Load(), err)
			}
			if name == "offline" {
				return
			}
			turn.agentDeadline = deadline
			ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
			defer cancel()
			type outcome struct {
				result agentDecisionResult
				err    error
			}
			resultCh := make(chan outcome, 1)
			go func() {
				result, err := (agentDecisionRun{turnExecution: turnExecution{db: db, turn: turn, client: client}}).
					runAgentDecisions(ctx, input, input.agentBudget, input.agentFiles)
				resultCh <- outcome{result, err}
				close(resultCh)
			}()
			defer func() {
				cancel()
				for range resultCh {
					break
				}
			}()
			local := context.WithValue(ctx, localDeviceKey{}, device)
			other := context.WithValue(ctx, localDeviceKey{}, uuid.NewString())
			service := Service{db: db}
			if name != "direct" {
				var call localToolRequest
				for {
					calls, err := pendingLocalCalls(local, db, conversation)
					if err != nil {
						t.Fatal(err)
					}
					if len(calls) != 0 {
						call = calls[0]
						break
					}
					if !pause(ctx, 10*time.Millisecond) {
						t.Fatal("browser call was not dispatched")
					}
				}
				if call.Name != localBrowserTool || !strings.Contains(string(call.Arguments), address) {
					t.Fatalf("incorrect desktop call: %+v", call)
				}
				claim := func(scope context.Context) error {
					r := withChiParams(httptest.NewRequestWithContext(scope, "POST", "/", nil),
						map[string]string{"id": conversation, "turnID": turn.TurnID, "callID": call.CallID})
					return service.claimLocalBrowser(&request{Request: r, ResponseWriter: httptest.NewRecorder(), account: account{ID: agentTestAccount}})
				}
				receipt := func() error {
					body := fmt.Sprintf(`{"callId":%q,"status":"succeeded","result":{"finalUrl":%q,"title":"Release notes","text":%q,"clipped":false}}`, call.CallID, address, fact)
					r := httptest.NewRequestWithContext(local, "POST", "/", strings.NewReader(body))
					r.Header.Set("Content-Type", "application/json")
					return service.submitLocalToolReceipt(&request{Request: r, ResponseWriter: httptest.NewRecorder(), account: account{ID: agentTestAccount}}, conversation, turn.TurnID)
				}
				if err := claim(other); !errors.Is(err, conversationMissing) {
					t.Fatalf("wrong device claimed browser call: %v", err)
				}
				if err := receipt(); !errors.Is(err, localToolClosed) {
					t.Fatalf("unclaimed call accepted a result: %v", err)
				}
				if err := claim(local); err != nil {
					t.Fatal(err)
				}
				if err := claim(local); !errors.Is(err, localToolClosed) {
					t.Fatalf("browser call was claimed twice: %v", err)
				}
				if name == "revoked" {
					store := agentTaskStore{db}
					if _, err := store.submitInstruction(local, agentTestAccount, conversation, turn.TurnID, uuid.NewString(), "不要联网"); err != nil {
						t.Fatal(err)
					}
					if err := receipt(); !errors.Is(err, localToolClosed) {
						t.Fatalf("revoked browser call accepted a result: %v", err)
					}
				} else {
					for range 2 {
						if err := receipt(); err != nil {
							t.Fatal(err)
						}
					}
				}
			}
			out := <-resultCh
			if out.err != nil || !out.result.Final || networkCalls.Load() != 0 {
				t.Fatalf("browser turn did not finish correctly: %v, final=%t, network=%d", out.err, out.result.Final, networkCalls.Load())
			}
			wantSnapshot := name == "browser" || name == "no-provider"
			snapshots, err := queryRows(ctx, db, `SELECT `+snapshotMetadata+`,s.content FROM conversation_web_snapshots s WHERE s.turn_id=$1`, readWebSnapshot, turn.TurnID)
			if err != nil || (len(snapshots) == 1) != wantSnapshot {
				t.Fatalf("browser snapshot mismatch: %+v, %v", snapshots, err)
			}
			if !wantSnapshot {
				return
			}
			source := snapshots[0]
			if source.Kind != "page_body" || source.CaptureMethod != "desktop_browser" || source.Text != fact ||
				!slices.ContainsFunc(out.result.input.webSubmissions, func(submission webSubmission) bool {
					return submission.source.SnapshotID == source.SnapshotID
				}) {
				t.Fatalf("browser evidence missing from answer: %+v", source)
			}
			for _, scope := range []context.Context{other, local} {
				r := withChiParams(httptest.NewRequestWithContext(scope, "GET", "/?turn="+turn.TurnID, nil),
					map[string]string{"id": conversation, "snapshotID": source.SnapshotID})
				err := service.getWebSnapshot(&request{Request: r, ResponseWriter: httptest.NewRecorder(), account: account{ID: agentTestAccount}})
				if scope == other && !errors.Is(err, webSnapshotMissing) || scope == local && err != nil {
					t.Fatalf("browser snapshot device ownership: %v", err)
				}
			}
		})
	}
}
