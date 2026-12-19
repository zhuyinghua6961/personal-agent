package backend

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

func TestFeatureSettingsHTTP(t *testing.T) {
	db := integrationDB(t)
	if os.Getenv("TEST_REDIS_URL") == "" {
		t.Skip("set TEST_REDIS_URL")
	}
	opts, err := redis.ParseURL(os.Getenv("TEST_REDIS_URL"))
	if err != nil {
		t.Fatal(err)
	}
	cache := redis.NewClient(opts)
	defer cache.Close()
	ctx := t.Context()
	owner, operator := uuid.NewString(), uuid.NewString()
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES($1,'owner'),($2,'operator')", owner, operator); err != nil {
		t.Fatal(err)
	}
	auth := &authenticator{db: db, redis: cache, origin: "https://features.example.test", idle: time.Minute, absolute: time.Hour}
	cookies := map[string]*http.Cookie{}
	for _, id := range []string{owner, operator} {
		response := httptest.NewRecorder()
		req := &request{Request: httptest.NewRequest(http.MethodGet, "/", nil), ResponseWriter: response}
		if err := auth.createSession(req, deviceSession{Account: id}); err != nil {
			t.Fatal(err)
		}
		cookies[id] = response.Result().Cookies()[0]
	}
	handler := (&Service{db: db, auth: auth}).Handler()
	root := "/v1/admin/feature-settings"
	invoke := func(method, path, actor, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, auth.origin+path, strings.NewReader(body))
		req.Header.Set("Origin", auth.origin)
		req.Header.Set("Content-Type", "application/json")
		if cookie := cookies[actor]; cookie != nil {
			req.AddCookie(cookie)
		}
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, req)
		return out
	}
	expect := func(response *httptest.ResponseRecorder, status int, contains string) {
		t.Helper()
		if response.Code != status || !strings.Contains(response.Body.String(), contains) {
			t.Fatalf("want HTTP %d containing %s, got %d %s", status, contains, response.Code, response.Body)
		}
	}
	t.Setenv("CHAT_FOLLOW_UP_QUESTIONS_ENABLED", "true")
	expect(invoke("GET", root, "", ""), 401, "UNAUTHENTICATED")
	expect(invoke("GET", root, operator, ""), 403, "FORBIDDEN")
	expect(invoke("GET", root, owner, ""), 200, `"key":"chat_follow_ups","enabled":true,"revision":0`)
	expect(invoke("GET", "/v1/account/capabilities", "", ""), 200, `"selfServiceEnabled":false`)
	follow := root + "/chat_follow_ups"
	expect(invoke("PUT", follow, owner, `{"enabled":false,"expectedRevision":1}`), 409, "FEATURE_SETTINGS_NOT_ADOPTED")
	initial := []string{"false", "false", "true", "false", "false", "false"}
	adopted, err := AdoptFeatureSettings(ctx, db, initial)
	if !adopted || err != nil {
		t.Fatalf("adoption: %v %v", adopted, err)
	}
	expect(invoke("PUT", follow, owner, `{"enabled":false,"expectedRevision":1}`), 200, `"enabled":false,"revision":2`)
	expect(invoke("PUT", follow, owner, `{"enabled":false,"expectedRevision":2}`), 200, `"enabled":false,"revision":2`)
	expect(invoke("PUT", follow, owner, `{"enabled":true,"expectedRevision":1}`), 409, "REVISION_CONFLICT")
	expect(invoke("PUT", follow, owner, `{"enabled":true,"expectedRevision":2}`), 409, "FEATURE_UNAVAILABLE")
	stop := maintainFeatureRoles(ctx, db, func(context.Context) []string { return []string{featureWorkerRole} })
	defer stop()
	deadline, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	for {
		ready, err := featureRolesReady(deadline, db, featureWorkerRole)
		if err != nil {
			t.Fatal(err)
		}
		if ready {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	responses := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() { responses <- invoke("PUT", follow, owner, `{"enabled":true,"expectedRevision":2}`) }()
	}
	first, second := <-responses, <-responses
	if first.Code != 200 {
		first, second = second, first
	}
	expect(first, 200, `"enabled":true,"revision":3`)
	expect(second, 409, "REVISION_CONFLICT")
	if adopted, err := AdoptFeatureSettings(ctx, db, initial); adopted || err != nil {
		t.Fatalf("repeated adoption: %v %v", adopted, err)
	}
	var changes int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM admin_audit_events WHERE action='feature.settings'").Scan(&changes); err != nil || changes != 2 {
		t.Fatalf("expected two audited mutations, got %d: %v", changes, err)
	}
}

func TestSelfServiceCodeAcrossFeatureSwitch(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	service := &selfService{db: db, codeKey: make([]byte, 32)}
	const email = "feature@example.test"
	const code = "141421"
	seed := func(revision int) {
		t.Helper()
		recipient := service.digest("email", email)
		digest := service.digest("code", "register", email, "", code)
		_, err := db.Exec(ctx, `INSERT INTO account_email_codes (purpose,recipient,subject,digest,expires_at,feature_revision)
			VALUES ('register',$1,'',$2,now()+interval '5 minutes',$3)
			ON CONFLICT (purpose,recipient) DO UPDATE SET feature_revision=excluded.feature_revision,attempts=0`,
			recipient, digest, revision)
		if err != nil {
			t.Fatal(err)
		}
	}
	setEnabled := func(enabled bool) {
		t.Helper()
		if _, err := db.Exec(ctx, `UPDATE admin_feature_settings SET enabled=$1,revision=revision+1 WHERE key='account_self_service'`, enabled); err != nil {
			t.Fatal(err)
		}
	}
	confirm := func(code, name string, expected error) {
		t.Helper()
		body := `{"email":"` + email + `","code":"` + code + `","username":"` + name + `","password":"test account passphrase"}`
		req := httptest.NewRequest(http.MethodPost, "/v1/account/register/confirm", strings.NewReader(body)).WithContext(ctx)
		req.Header.Set("Content-Type", "application/json")
		out := httptest.NewRecorder()
		err := service.confirm("register")(&request{Request: req, ResponseWriter: out})
		if err != expected || expected == nil && out.Code != http.StatusCreated {
			t.Fatalf("confirm error %v status %d, expected %v", err, out.Code, expected)
		}
	}
	if _, err := AdoptFeatureSettings(ctx, db, []string{"false", "false", "false", "false", "false", "true"}); err != nil {
		t.Fatal(err)
	}
	seed(0)
	setEnabled(false)
	confirm(code, "feature-user", featureUnavailable)
	setEnabled(true)
	confirm(code, "feature-user", invalidCode)
	seed(3)
	confirm("000001", "feature-user", invalidCode)
	var attempts int
	if err := db.QueryRow(ctx, "SELECT attempts FROM account_email_codes WHERE purpose='register'").Scan(&attempts); err != nil || attempts != 1 {
		t.Fatalf("wrong code attempts = %d, %v", attempts, err)
	}
	if _, err := db.Exec(ctx, "INSERT INTO accounts (id,login_name) VALUES ('existing','already-in-use')"); err != nil {
		t.Fatal(err)
	}
	confirm(code, "already-in-use", accountDuplicate)
	confirm(code, "feature-user", nil)
}
