package backend

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

func TestRequirementPoolHTTP(t *testing.T) {
	db := integrationDB(t)
	redisURL := os.Getenv("TEST_REDIS_URL")
	if redisURL == "" {
		t.Skip("set TEST_REDIS_URL to the local test Redis")
	}
	opts, err := redis.ParseURL(redisURL)
	if err != nil {
		t.Fatal(err)
	}
	cache := redis.NewClient(opts)
	t.Cleanup(func() { _ = cache.Close() })
	ctx := context.Background()
	owner, operator, user := uuid.NewString(), uuid.NewString(), uuid.NewString()
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES($1,'owner'),($2,'operator'),($3,'user')", owner, operator, user); err != nil {
		t.Fatal(err)
	}
	auth := &authenticator{db: db, redis: cache, origin: "https://requirements.example.test", idle: time.Minute, absolute: time.Hour}
	cookies := map[string]*http.Cookie{}
	for _, id := range []string{owner, operator, user} {
		response := httptest.NewRecorder()
		req := &request{Request: httptest.NewRequest(http.MethodGet, "/", nil), ResponseWriter: response}
		if err := auth.createSession(req, deviceSession{Account: id}); err != nil {
			t.Fatal(err)
		}
		cookie := response.Result().Cookies()[0]
		cookies[id] = cookie
		t.Cleanup(func() { _ = cache.Del(ctx, redisKey("session", cookie.Value)).Err() })
	}

	handler := (&Service{db: db, auth: auth}).Handler()
	const root = "/v1/admin/requirements"
	invoke := func(method, path, actor, key, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, auth.origin+path, strings.NewReader(body))
		req.Header.Set("Origin", auth.origin)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", key)
		if cookie := cookies[actor]; cookie != nil {
			req.AddCookie(cookie)
		}
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, req)
		return response
	}
	expect := func(response *httptest.ResponseRecorder, status int) object {
		t.Helper()
		var out object
		if response.Code != status || json.Unmarshal(response.Body.Bytes(), &out) != nil {
			t.Fatalf("expected %d, got %d: %s", status, response.Code, response.Body)
		}
		return out
	}
	expectError := func(response *httptest.ResponseRecorder, status int, code string) {
		t.Helper()
		if err := expect(response, status)["error"].(map[string]any); err["code"] != code || err["requestId"] == "" {
			t.Fatalf("expected %s with request ID, got %v", code, err)
		}
	}

	expectError(invoke("GET", root, "", "", ""), 401, "UNAUTHENTICATED")
	expectError(invoke("POST", root, user, "denied", `{"title":"Export"}`), 403, "FORBIDDEN")
	if items := expect(invoke("GET", root, owner, "", ""), 200)["items"].([]any); len(items) != 0 {
		t.Fatalf("new pool has pending items: %v", items)
	}
	history := expect(invoke("GET", root+"?status=completed&q=文档问答", owner, "", ""), 200)["items"].([]any)
	if len(history) != 1 || history[0].(map[string]any)["completedAt"] != nil {
		t.Fatalf("initial history should have no inferred completion date: %v", history)
	}
	expectError(invoke("POST", root, operator, "invalid-date", `{"title":"Export","dueDate":"2026-02-30"}`), 400, "INVALID_REQUEST")
	expectError(invoke("POST", root, operator, "invalid-completion", `{"title":"Export","completedAt":"2026-12-15T08:00:00Z"}`), 400, "INVALID_REQUEST")
	legacy := expect(invoke("POST", root, owner, "record-existing", `{"title":"Existing","status":"completed"}`), 201)
	if legacy["status"] != "completed" || legacy["completedAt"] != nil {
		t.Fatalf("historical record without date: %v", legacy)
	}

	created := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() { created <- invoke("POST", root, operator, "test-create", `{"title":"  Export  "}`) }()
	}
	first, second := <-created, <-created
	if first.Code == 200 {
		first, second = second, first
	}
	item := expect(first, 201)
	replay := expect(second, 200)
	if item["id"] != replay["id"] || item["title"] != "Export" || item["status"] != "pending" ||
		item["description"] != nil || item["dueDate"] != nil || item["completedAt"] != nil {
		t.Fatalf("create with title only and replay: %v, %v", item, replay)
	}
	path := root + "/" + item["id"].(string)
	updated := expect(invoke("PATCH", path, owner, "", `{"revision":1,"description":"PDF","dueDate":"2028-02-29"}`), 200)
	if updated["dueDate"] != "2028-02-29" || updated["description"] != "PDF" {
		t.Fatalf("save optional fields: %v", updated)
	}
	expectError(invoke("PATCH", path, operator, "", `{"revision":1,"dueDate":null}`), 409, "REVISION_CONFLICT")
	cleared := expect(invoke("PATCH", path, operator, "", `{"revision":2,"dueDate":null}`), 200)
	if cleared["dueDate"] != nil || cleared["description"] != "PDF" {
		t.Fatalf("clear only the date: %v", cleared)
	}

	// A failed audit write rolls back completion so the same action can be retried.
	if _, err := db.Exec(ctx, "ALTER TABLE admin_audit_events ADD CHECK (action <> 'requirement.complete')"); err != nil {
		t.Fatal(err)
	}
	expectError(invoke("PUT", path+"/completion", operator, "", ""), 500, "INTERNAL_ERROR")
	items := expect(invoke("GET", root, owner, "", ""), 200)["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["completedAt"] != nil {
		t.Fatalf("failed completion mutated the pool: %v", items)
	}
	if _, err := db.Exec(ctx, "ALTER TABLE admin_audit_events DROP CONSTRAINT admin_audit_events_action_check"); err != nil {
		t.Fatal(err)
	}
	completed := expect(invoke("PUT", path+"/completion", operator, "", ""), 200)
	repeated := expect(invoke("PUT", path+"/completion", owner, "", ""), 200)
	if completed["status"] != "completed" || completed["completedAt"] == nil ||
		completed["completedAt"] != repeated["completedAt"] || completed["revision"] != repeated["revision"] {
		t.Fatalf("completion and replay: %v, %v", completed, repeated)
	}
	expectError(invoke("PUT", root+"/"+uuid.NewString()+"/completion", operator, "", ""), 404, "REQUIREMENT_NOT_FOUND")

	candidatesPath := root + "/candidates"
	pageOne := expect(invoke("GET", candidatesPath+"?limit=1", owner, "", ""), 200)
	pageTwo := expect(invoke("GET", candidatesPath+"?limit=1&cursor="+pageOne["nextCursor"].(string), owner, "", ""), 200)
	var selection []string
	for _, result := range []object{pageOne, pageTwo} {
		items := result["items"].([]any)
		selection = append(selection, items[0].(map[string]any)["id"].(string))
	}
	expectError(invoke("POST", root+"/import", operator, "", `{"candidateIds":["invalid"]}`), 400, "INVALID_REQUEST")
	payload, err := json.Marshal(object{"candidateIds": selection})
	if err != nil {
		t.Fatal(err)
	}
	imported := expect(invoke("POST", root+"/import", operator, "", string(payload)), 200)
	again := expect(invoke("POST", root+"/import", owner, "", string(payload)), 200)
	pending := expect(invoke("GET", root, owner, "", ""), 200)["items"].([]any)
	if imported["importedCount"] != float64(2) || again["importedCount"] != float64(0) || len(pending) != 2 {
		t.Fatalf("batch import and replay: %v, %v, %v", imported, again, pending)
	}
	candidates := expect(invoke("GET", candidatesPath, owner, "", ""), 200)["items"].([]any)
	for _, entry := range candidates {
		id := entry.(map[string]any)["id"]
		if id == selection[0] || id == selection[1] {
			t.Fatalf("imported item remains in candidates: %v", entry)
		}
	}
	var auditCount int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM admin_audit_events WHERE target_id=$1 AND action='requirement.complete'", item["id"]).Scan(&auditCount); err != nil || auditCount != 1 {
		t.Fatalf("expected a single completion audit event, got %d (%v)", auditCount, err)
	}
}
