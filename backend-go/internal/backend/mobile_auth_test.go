package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

func TestMobileAuthHelpers(t *testing.T) {
	a := &authenticator{}
	if a.mobileAccessTTL() != defaultMobileAccessTTL {
		t.Fatalf("default mobileAccessTTL = %v", a.mobileAccessTTL())
	}
	if a.mobileRefreshTTL() != defaultMobileRefreshTTL {
		t.Fatalf("default mobileRefreshTTL = %v", a.mobileRefreshTTL())
	}

	reqWithBearer := func(path string) *http.Request {
		r := httptest.NewRequest(http.MethodGet, "https://agent.example.test"+path, nil)
		r.Header.Set("Authorization", "Bearer some-token")
		return r
	}
	if !a.isMobileBearerRequest(reqWithBearer("/v1/conversations"), "/v1/conversations") {
		t.Fatal("expected /v1/conversations with Bearer to match mobile bearer request")
	}
	if !a.isMobileBearerRequest(reqWithBearer("/v1/events"), "/v1/events") {
		t.Fatal("expected /v1/events with Bearer to match mobile bearer request")
	}
	for _, blocked := range []string{"/v1/admin", "/v1/admin/accounts", "/v1/session/activity", "/v1/session/login", "/v1/session/logout", "/v1/session/challenge"} {
		if a.isMobileBearerRequest(reqWithBearer(blocked), blocked) {
			t.Fatalf("expected %s to reject mobile bearer shortcut", blocked)
		}
	}

	both := reqWithBearer("/v1/conversations")
	both.AddCookie(&http.Cookie{Name: sessionCookie, Value: "cookie-value"})
	if a.isMobileBearerRequest(both, "/v1/conversations") {
		t.Fatal("request carrying Web session cookie must never use mobile bearer shortcut")
	}

	dup := reqWithBearer("/v1/conversations")
	dup.Header.Add("Authorization", "Bearer second-token")
	if a.isMobileBearerRequest(dup, "/v1/conversations") {
		t.Fatal("duplicate Authorization headers must be rejected")
	}

	if !mobilePublicSessionRoute("/v1/mobile/session/challenge", http.MethodPost) ||
		!mobilePublicSessionRoute("/v1/mobile/session/login", http.MethodPost) ||
		!mobilePublicSessionRoute("/v1/mobile/session/refresh", http.MethodPost) ||
		!mobilePublicSessionRoute("/v1/mobile/session/logout", http.MethodPost) {
		t.Fatal("expected mobile session POST routes to be recognized")
	}
	if mobilePublicSessionRoute("/v1/mobile/session/login", http.MethodGet) {
		t.Fatal("GET must not match mobilePublicSessionRoute")
	}
	if !mobilePublicAccountRoute("/v1/mobile/account/register/code", http.MethodPost) ||
		!mobilePublicAccountRoute("/v1/mobile/account/reset/confirm", http.MethodPost) ||
		mobilePublicAccountRoute("/v1/mobile/account/change/code", http.MethodPost) {
		t.Fatal("unexpected mobilePublicAccountRoute classification")
	}
}

func TestMobileAuthLifecycleAndWebIsolation(t *testing.T) {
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

	userID, ownerID := uuid.NewString(), uuid.NewString()
	userName, ownerName := "mobile_user_"+userID[:8], "mobile_owner_"+ownerID[:8]
	password := "StrongMobilePass123!"
	cred, err := newPassword(password)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx,
		`INSERT INTO accounts (id, role, status, login_name, password_credential)
		 VALUES ($1,'user','active',$2,$3), ($4,'owner','active',$5,$3)`,
		userID, userName, cred, ownerID, ownerName); err != nil {
		t.Fatal(err)
	}

	origin := "https://mobile.example.test"
	auth := &authenticator{
		db:                    db,
		redis:                 cache,
		origin:                origin,
		idle:                  time.Minute,
		absolute:              time.Hour,
		mobileAccessLifetime:  time.Minute,
		mobileRefreshLifetime: time.Hour,
	}
	service := Service{db: db, auth: auth}
	handler := service.Handler()

	// Helper to seed a known challenge code directly in Redis for deterministic login tests.
	seedChallenge := func(ip string) (string, string) {
		t.Helper()
		id, err := randomToken()
		if err != nil {
			t.Fatal(err)
		}
		code := "123456"
		key := redisKey("challenge", ip+":"+id)
		if err := cache.HSet(ctx, key, "answer", redisKey(id, code), "attempts", 0).Err(); err != nil {
			t.Fatal(err)
		}
		_ = cache.Expire(ctx, key, time.Minute).Err()
		t.Cleanup(func() { _ = cache.Del(ctx, key).Err() })
		return id, code
	}

	doJSON := func(method, targetURL string, headers map[string]string, cookies []*http.Cookie, payload any) *httptest.ResponseRecorder {
		t.Helper()
		var body *bytes.Reader
		if payload != nil {
			raw, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			body = bytes.NewReader(raw)
		} else {
			body = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, targetURL, body)
		req.RemoteAddr = "198.51.100.10:12345"
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		for _, c := range cookies {
			req.AddCookie(c)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	parseJSON := func(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
		t.Helper()
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode JSON (%d %s): %v", rec.Code, rec.Body.String(), err)
		}
		return out
	}

	// 1. Mobile challenge endpoint works without Origin header, rejects wrong Host.
	t.Run("mobile challenge and host validation", func(t *testing.T) {
		okRes := doJSON(http.MethodPost, origin+"/v1/mobile/session/challenge", nil, nil, object{})
		if okRes.Code != http.StatusOK {
			t.Fatalf("challenge status=%d body=%s", okRes.Code, okRes.Body.String())
		}
		data := parseJSON(t, okRes)
		if !validToken(textValue(data["id"])) || !strings.HasPrefix(textValue(data["image"]), "data:image/png;base64,") {
			t.Fatalf("unexpected challenge response: %v", data)
		}

		badHost := doJSON(http.MethodPost, "https://evil.example.test/v1/mobile/session/challenge", nil, nil, object{})
		if badHost.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for mismatched host, got %d", badHost.Code)
		}

		// Web challenge STILL requires Origin header!
		webNoOrigin := doJSON(http.MethodPost, origin+"/v1/session/challenge", nil, nil, object{})
		if webNoOrigin.Code != http.StatusForbidden {
			t.Fatalf("expected Web /v1/session/challenge without Origin to return 403, got %d", webNoOrigin.Code)
		}
	})

	// 2. Owner login on mobile returns /admin/accounts WITHOUT issuing mobile tokens.
	t.Run("admin account receives admin path without mobile tokens", func(t *testing.T) {
		cid, code := seedChallenge("198.51.100.10")
		res := doJSON(http.MethodPost, origin+"/v1/mobile/session/login", nil, nil, object{
			"username": ownerName, "password": password, "code": code, "challengeId": cid,
		})
		if res.Code != http.StatusOK {
			t.Fatalf("owner mobile login status=%d body=%s", res.Code, res.Body.String())
		}
		if len(res.Result().Cookies()) != 0 {
			t.Fatal("mobile login must not set Web session cookie")
		}
		data := parseJSON(t, res)
		if data["path"] != "/admin/accounts" {
			t.Fatalf("expected /admin/accounts, got %v", data["path"])
		}
		if _, hasAccess := data["accessToken"]; hasAccess {
			t.Fatalf("admin mobile login must not issue accessToken: %v", data)
		}
	})

	// 3. Regular user login, Bearer API access, rotation, replay detection, and logout.
	loginUser := func(t *testing.T) (string, string) {
		t.Helper()
		cid, code := seedChallenge("198.51.100.10")
		res := doJSON(http.MethodPost, origin+"/v1/mobile/session/login", nil, nil, object{
			"username": userName, "password": password, "code": code, "challengeId": cid,
		})
		if res.Code != http.StatusOK {
			t.Fatalf("user mobile login status=%d body=%s", res.Code, res.Body.String())
		}
		if len(res.Result().Cookies()) != 0 {
			t.Fatal("mobile login must not set Web session cookie")
		}
		data := parseJSON(t, res)
		if data["path"] != "/" {
			t.Fatalf("expected path /, got %v", data["path"])
		}
		access, refresh := textValue(data["accessToken"]), textValue(data["refreshToken"])
		if !validToken(access) || !validToken(refresh) {
			t.Fatalf("invalid tokens: %v", data)
		}
		return access, refresh
	}

	t.Run("bearer access, rotation, replay detection, and Web CSRF isolation", func(t *testing.T) {
		access1, refresh1 := loginUser(t)

		// GET and PATCH with Bearer (no Origin header) succeed.
		meRes := doJSON(http.MethodGet, origin+"/v1/me", map[string]string{"Authorization": "Bearer " + access1}, nil, nil)
		if meRes.Code != http.StatusOK || parseJSON(t, meRes)["id"] != userID {
			t.Fatalf("/v1/me status=%d body=%s", meRes.Code, meRes.Body.String())
		}
		patchRes := doJSON(http.MethodPatch, origin+"/v1/profile", map[string]string{"Authorization": "Bearer " + access1}, nil, object{"nickname": "AndroidUser"})
		if patchRes.Code != http.StatusOK || parseJSON(t, patchRes)["nickname"] != "AndroidUser" {
			t.Fatalf("PATCH /v1/profile status=%d body=%s", patchRes.Code, patchRes.Body.String())
		}

		// Admin route rejects mobile Bearer.
		adminRes := doJSON(http.MethodGet, origin+"/v1/admin/me", map[string]string{"Authorization": "Bearer " + access1}, nil, nil)
		if adminRes.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 on /v1/admin/me with mobile Bearer, got %d", adminRes.Code)
		}
		// Web session activity rejects mobile Bearer (requires Web Origin + Cookie).
		actRes := doJSON(http.MethodPost, origin+"/v1/session/activity", map[string]string{"Authorization": "Bearer " + access1}, nil, nil)
		if actRes.Code != http.StatusForbidden {
			t.Fatalf("expected 403 on /v1/session/activity without Origin, got %d", actRes.Code)
		}

		// Create a real Web Cookie session and verify CSRF protections remain 100% intact.
		webRec := httptest.NewRecorder()
		webReq := &request{Request: httptest.NewRequest(http.MethodGet, "/", nil), ResponseWriter: webRec}
		if err := auth.createSession(webReq, deviceSession{Account: userID}); err != nil {
			t.Fatal(err)
		}
		webCookie := webRec.Result().Cookies()[0]
		t.Cleanup(func() { _ = cache.Del(ctx, redisKey("session", webCookie.Value)).Err() })

		// Web Cookie without Origin -> 403 INVALID_ORIGIN.
		if res := doJSON(http.MethodPatch, origin+"/v1/profile", nil, []*http.Cookie{webCookie}, object{"nickname": "NoOrigin"}); res.Code != http.StatusForbidden {
			t.Fatalf("Web Cookie without Origin must return 403, got %d", res.Code)
		}
		// Web Cookie with wrong Origin -> 403 INVALID_ORIGIN.
		if res := doJSON(http.MethodPatch, origin+"/v1/profile", map[string]string{"Origin": "https://evil.example.test"}, []*http.Cookie{webCookie}, object{"nickname": "EvilOrigin"}); res.Code != http.StatusForbidden {
			t.Fatalf("Web Cookie with wrong Origin must return 403, got %d", res.Code)
		}
		// Web Cookie + Mobile Bearer together without Origin -> STILL 403 INVALID_ORIGIN!
		if res := doJSON(http.MethodPatch, origin+"/v1/profile", map[string]string{"Authorization": "Bearer " + access1}, []*http.Cookie{webCookie}, object{"nickname": "Mixed"}); res.Code != http.StatusForbidden {
			t.Fatalf("Request with Web Cookie + Bearer without Origin must return 403, got %d", res.Code)
		}
		// Web Cookie with valid Origin -> 200 OK.
		if res := doJSON(http.MethodPatch, origin+"/v1/profile", map[string]string{"Origin": origin}, []*http.Cookie{webCookie}, object{"nickname": "WebUser"}); res.Code != http.StatusOK {
			t.Fatalf("Web Cookie with valid Origin failed: %d %s", res.Code, res.Body.String())
		}

		// Rotate refresh token: access1 is revoked immediately, access2 works.
		refRes := doJSON(http.MethodPost, origin+"/v1/mobile/session/refresh", nil, nil, object{"refreshToken": refresh1})
		if refRes.Code != http.StatusOK {
			t.Fatalf("refresh status=%d body=%s", refRes.Code, refRes.Body.String())
		}
		refData := parseJSON(t, refRes)
		access2, refresh2 := textValue(refData["accessToken"]), textValue(refData["refreshToken"])
		if !validToken(access2) || !validToken(refresh2) || access2 == access1 || refresh2 == refresh1 {
			t.Fatalf("expected distinct rotated tokens: %v", refData)
		}
		if res := doJSON(http.MethodGet, origin+"/v1/me", map[string]string{"Authorization": "Bearer " + access1}, nil, nil); res.Code != http.StatusUnauthorized {
			t.Fatalf("old access token must be 401 after rotation, got %d", res.Code)
		}
		if res := doJSON(http.MethodGet, origin+"/v1/me", map[string]string{"Authorization": "Bearer " + access2}, nil, nil); res.Code != http.StatusOK {
			t.Fatalf("new access token failed: %d", res.Code)
		}

		// Replay OLD refresh1 -> 401 TOKEN_REUSED AND revokes the entire family (access2 & refresh2)!
		replayRes := doJSON(http.MethodPost, origin+"/v1/mobile/session/refresh", nil, nil, object{"refreshToken": refresh1})
		if replayRes.Code != http.StatusUnauthorized {
			t.Fatalf("replayed refresh expected 401, got %d %s", replayRes.Code, replayRes.Body.String())
		}
		errObj, _ := parseJSON(t, replayRes)["error"].(map[string]any)
		if errObj["code"] != "TOKEN_REUSED" {
			t.Fatalf("expected TOKEN_REUSED, got %v", errObj)
		}
		if res := doJSON(http.MethodGet, origin+"/v1/me", map[string]string{"Authorization": "Bearer " + access2}, nil, nil); res.Code != http.StatusUnauthorized {
			t.Fatalf("access2 must be invalidated after replay revocation, got %d", res.Code)
		}
		if res := doJSON(http.MethodPost, origin+"/v1/mobile/session/refresh", nil, nil, object{"refreshToken": refresh2}); res.Code != http.StatusUnauthorized {
			t.Fatalf("refresh2 must be invalidated after replay revocation, got %d", res.Code)
		}
	})

	t.Run("logout via bearer and via refreshToken", func(t *testing.T) {
		accessA, refreshA := loginUser(t)
		// Logout with Bearer and empty body.
		if res := doJSON(http.MethodPost, origin+"/v1/mobile/session/logout", map[string]string{"Authorization": "Bearer " + accessA}, nil, nil); res.Code != http.StatusNoContent {
			t.Fatalf("logout via bearer status=%d body=%s", res.Code, res.Body.String())
		}
		if res := doJSON(http.MethodGet, origin+"/v1/me", map[string]string{"Authorization": "Bearer " + accessA}, nil, nil); res.Code != http.StatusUnauthorized {
			t.Fatalf("accessA must fail after logout, got %d", res.Code)
		}
		if res := doJSON(http.MethodPost, origin+"/v1/mobile/session/refresh", nil, nil, object{"refreshToken": refreshA}); res.Code != http.StatusUnauthorized {
			t.Fatalf("refreshA must fail after logout, got %d", res.Code)
		}

		// Logout with refreshToken only.
		accessB, refreshB := loginUser(t)
		if res := doJSON(http.MethodPost, origin+"/v1/mobile/session/logout", nil, nil, object{"refreshToken": refreshB}); res.Code != http.StatusNoContent {
			t.Fatalf("logout via refresh status=%d", res.Code)
		}
		if res := doJSON(http.MethodGet, origin+"/v1/me", map[string]string{"Authorization": "Bearer " + accessB}, nil, nil); res.Code != http.StatusUnauthorized {
			t.Fatalf("accessB must fail after refresh logout, got %d", res.Code)
		}
		// Idempotent repeat logout.
		if res := doJSON(http.MethodPost, origin+"/v1/mobile/session/logout", nil, nil, object{"refreshToken": refreshB}); res.Code != http.StatusNoContent {
			t.Fatalf("repeat logout expected 204, got %d", res.Code)
		}
	})

	t.Run("concurrent refresh race triggers replay protection cleanly", func(t *testing.T) {
		_, refresh := loginUser(t)
		results := make(chan int, 2)
		var wg sync.WaitGroup
		for range 2 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				res := doJSON(http.MethodPost, origin+"/v1/mobile/session/refresh", nil, nil, object{"refreshToken": refresh})
				results <- res.Code
			}()
		}
		wg.Wait()
		close(results)
		okCount, failCount := 0, 0
		for code := range results {
			if code == http.StatusOK {
				okCount++
			} else if code == http.StatusUnauthorized {
				failCount++
			} else {
				t.Fatalf("unexpected concurrent refresh status: %d", code)
			}
		}
		if okCount != 1 || failCount != 1 {
			t.Fatalf("expected 1 ok + 1 unauthorized in concurrent refresh race, got ok=%d fail=%d", okCount, failCount)
		}
	})

	t.Run("SSE monitorStream cancels promptly after mobile logout", func(t *testing.T) {
		access, _ := loginUser(t)
		streamCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		req := httptest.NewRequest(http.MethodGet, origin+"/v1/events?after=0", nil).WithContext(streamCtx)
		req.Header.Set("Authorization", "Bearer "+access)
		rec := httptest.NewRecorder()
		done := make(chan struct{})
		go func() {
			defer close(done)
			handler.ServeHTTP(rec, req)
		}()
		time.Sleep(150 * time.Millisecond)
		// Revoke session while stream is active.
		if res := doJSON(http.MethodPost, origin+"/v1/mobile/session/logout", map[string]string{"Authorization": "Bearer " + access}, nil, nil); res.Code != http.StatusNoContent {
			t.Fatalf("logout status=%d", res.Code)
		}
		select {
		case <-done:
			if rec.Code != http.StatusOK {
				t.Fatalf("expected 200 SSE start, got %d %s", rec.Code, rec.Body.String())
			}
		case <-time.After(3 * time.Second):
			t.Fatal("SSE stream did not cancel after mobile logout")
		}
	})

	t.Run("account suspension and session_epoch bump invalidate mobile tokens", func(t *testing.T) {
		access, refresh := loginUser(t)

		// Suspend account -> 403 ACCOUNT_SUSPENDED on both access and refresh.
		if _, err := db.Exec(ctx, "UPDATE accounts SET status='suspended' WHERE id=$1", userID); err != nil {
			t.Fatal(err)
		}
		accRes := doJSON(http.MethodGet, origin+"/v1/me", map[string]string{"Authorization": "Bearer " + access}, nil, nil)
		if accRes.Code != http.StatusForbidden {
			t.Fatalf("suspended account access expected 403, got %d", accRes.Code)
		}
		refRes := doJSON(http.MethodPost, origin+"/v1/mobile/session/refresh", nil, nil, object{"refreshToken": refresh})
		if refRes.Code != http.StatusForbidden {
			t.Fatalf("suspended account refresh expected 403, got %d", refRes.Code)
		}

		// Reactivate and login fresh, then bump session_epoch (simulating password change).
		if _, err := db.Exec(ctx, "UPDATE accounts SET status='active' WHERE id=$1", userID); err != nil {
			t.Fatal(err)
		}
		access2, refresh2 := loginUser(t)
		if _, err := db.Exec(ctx, "UPDATE accounts SET session_epoch=session_epoch+1 WHERE id=$1", userID); err != nil {
			t.Fatal(err)
		}
		if res := doJSON(http.MethodGet, origin+"/v1/me", map[string]string{"Authorization": "Bearer " + access2}, nil, nil); res.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 after session_epoch bump, got %d", res.Code)
		}
		if res := doJSON(http.MethodPost, origin+"/v1/mobile/session/refresh", nil, nil, object{"refreshToken": refresh2}); res.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 refresh after session_epoch bump, got %d", res.Code)
		}
	})
}
