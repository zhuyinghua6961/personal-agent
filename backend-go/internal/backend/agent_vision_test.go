package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

func TestAgentVisionCommitsAuthorizedObservation(t *testing.T) {
	db := integrationDB(t)
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	ctx, cancel := context.WithDeadline(t.Context(), *parent.agentDeadline)
	defer cancel()
	image := turnAttachment{id: uuid.NewString(), key: "image.png", name: "inventory.png", mime: "image/png"}
	if _, err := db.Exec(ctx, "INSERT INTO stored_objects(id,object_key,filename,content_type,size_bytes) VALUES($1,$2,$3,$4,$5)",
		image.id, image.key, image.name, image.mime, len(builtinOCRSample)); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO conversation_files(object_id,conversation_id) VALUES ($1,$2)", image.id, parent.conversationID); err != nil {
		t.Fatal(err)
	}
	objects := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/fixture/image.png" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("ETag", `"vision-fixture"`)
		http.ServeContent(w, r, image.name, time.Unix(1, 0), bytes.NewReader(builtinOCRSample))
	}))
	defer objects.Close()
	core, err := minio.NewCore(strings.TrimPrefix(objects.URL, "http://"), &minio.Options{
		Creds: credentials.NewStaticV4("fixture", "fixture", ""), Region: "us-east-1", BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	storage := &objectStorage{Core: *core, bucket: "fixture"}

	var visionCalls, decisions atomic.Int32
	const observation = "The screenshot shows quantity 42."
	const focus = "Find the observed actual quantity."
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/models":
			// With no priority override the same selected vision-capable
			// model is used for an explicit textual observation.
			_, _ = fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Chat","providerId":"mock","providerName":"Mock","vision":true}]}`)
		case "/internal/v1/llm/vision":
			visionCalls.Add(1)
			var input struct {
				ModelID  string
				Question string
				Image    []byte
			}
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.ModelID != "mock/chat" ||
				input.Question != focus || !bytes.Equal(input.Image, builtinOCRSample) {
				t.Errorf("unexpected vision input: model=%q focus=%q bytes=%d %v", input.ModelID, input.Question, len(input.Image), err)
			}
			_ = json.NewEncoder(w).Encode(object{"text": observation})
		case "/internal/v1/llm/context":
			_, _ = fmt.Fprint(w, `{"contextWindow":16000,"outputReserve":1024,"tokenizer":"utf8","upstreamModel":"mock","systemPrompt":"system","summaryPrompt":"summary"}`)
		case "/internal/v1/llm/stream":
			var input chatInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.AgentStep == nil {
				t.Errorf("unexpected Agent input: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var output string
			switch {
			case input.AgentStep.Kind == "report":
				var callID string
				err := db.QueryRow(r.Context(), `SELECT model_call_id FROM agent_decisions WHERE turn_id=$1
					AND action_result#>>'{tool,status}'='completed' AND action#>>'{tool,name}'=$2`, parent.TurnID, agentVisionTool).Scan(&callID)
				if err != nil || !slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, observation) }) {
					t.Errorf("report lacks committed observation: %v", err)
				}
				output = fmt.Sprintf(`{"reportVersion":1,"report":%q,"sourceCallIds":[%q],"unresolved":[]}`, observation, callID)
			default:
				switch decisions.Add(1) {
				case 1:
					output = fmt.Sprintf(`{"kind":"tool","tool":{"name":"vision_inspect","args":{"fileId":%q,"mode":"inspect"}}}`, uuid.NewString())
				case 2:
					if visionCalls.Load() != 0 || !slices.ContainsFunc(input.Messages, func(m message) bool { return strings.Contains(m.Content, "VISION_IMAGE_UNAVAILABLE") }) {
						t.Error("unassigned attachment was not rejected")
					}
					output = fmt.Sprintf(`{"kind":"tool","tool":{"name":"vision_inspect","args":{"fileId":%q,"mode":"inspect","focus":%q}}}`, image.id, focus)
				default:
					output = `{"kind":"report","answer":"The screenshot shows quantity 42."}`
				}
			}
			writeAgentSkillFixtureReply(w, output)
		default:
			http.NotFound(w, r)
		}
	}))
	defer runtime.Close()
	store := agentTaskStore{db}
	cmd := newAgentTestCommand("create")
	cmd.Spec.Goal = "Inspect inventory screenshot"
	cmd.Spec.AttachmentIDs = []string{image.id}
	cmd.Spec.RequireSources = true
	task, err := store.command(ctx, parent, cmd)
	if err != nil {
		t.Fatal(err)
	}
	attempt, err := store.claim(ctx, parent)
	if err != nil || attempt == nil {
		t.Fatalf("claim: %+v %v", attempt, err)
	}
	e := turnExecution{db: db, turn: parent, storage: storage,
		client: &runtimeClient{base: runtime.URL, token: "fixture", timeout: 4 * time.Second}}
	if err := e.runChildAgent(ctx, attempt, []turnAttachment{image}, nil); err != nil {
		t.Fatal(err)
	}
	state, err := store.observe(ctx, parent, []agentTaskRef{{task.ID, task.Version}}, 0)
	if err != nil || len(state.Tasks) != 1 || state.Tasks[0].Status != "completed" || visionCalls.Load() != 1 {
		t.Fatalf("vision report not accepted: %+v calls=%d %v", state, visionCalls.Load(), err)
	}
	sources := state.Tasks[0].ReportDetails.Sources
	if len(sources) != 1 || sources[0].Title != image.name {
		t.Fatalf("invalid vision provenance: %+v", sources)
	}

	// Recovery can locate the committed observation by its original call ID.
	var replay string
	err = db.QueryRow(ctx, `SELECT action_result::text FROM agent_decisions WHERE model_call_id=$1
		AND action_started_at IS NOT NULL`, sources[0].CallID).Scan(&replay)
	if err != nil || !strings.Contains(replay, observation) || !strings.Contains(replay, image.id) {
		t.Fatalf("missing durable observation: %v", err)
	}
}
