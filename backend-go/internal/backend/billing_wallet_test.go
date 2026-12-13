package backend

import (
	"bytes"
	"context"
	"encoding/csv"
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

func TestBillingWalletHTTP(t *testing.T) {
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
	owner, customer, other, operator := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES($1,'owner'),($2,'user'),($3,'user'),($4,'operator')", owner, customer, other, operator); err != nil {
		t.Fatal(err)
	}
	auth := &authenticator{db: db, redis: cache, origin: "https://billing.example.test", idle: time.Minute, absolute: time.Hour}
	service := Service{db: db, auth: auth, billing: &billingConfig{
		currency: "CNY", redemption: redemptionKeys{active: "test", keys: map[string][]byte{"test": bytes.Repeat([]byte{42}, 32)}},
	}}
	cookies := map[string]*http.Cookie{}
	for _, id := range []string{owner, customer, other, operator} {
		response := httptest.NewRecorder()
		req := &request{Request: httptest.NewRequest("GET", "/", nil), ResponseWriter: response}
		if err := auth.createSession(req, deviceSession{Account: id}); err != nil {
			t.Fatal(err)
		}
		cookies[id] = response.Result().Cookies()[0]
	}
	t.Cleanup(func() {
		for _, cookie := range cookies {
			_ = cache.Del(ctx, redisKey("session", cookie.Value)).Err()
		}
		for _, id := range []string{customer, other} {
			_ = cache.Del(ctx, redisKey("billing-redeem-account", id)).Err()
		}
	})
	handler := service.Handler()
	invoke := func(method, path, id, key string, input object) *httptest.ResponseRecorder {
		data, err := json.Marshal(input)
		if err != nil {
			panic(err)
		}
		req := httptest.NewRequest(method, auth.origin+path, bytes.NewReader(data))
		req.Header.Set("Origin", auth.origin)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", key)
		if cookie := cookies[id]; cookie != nil {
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
	walletPath := "/v1/billing/wallet"
	adminWallet := "/v1/admin/billing/wallets/" + customer
	adjustmentPath := adminWallet + "/adjustments"
	if data := expect(invoke("GET", walletPath, customer, "", nil), 200); data["available"] != "0.000000" || data["revision"] != float64(0) {
		t.Fatalf("unexpected new wallet %+v", data)
	}
	expect(invoke("GET", walletPath, "", "", nil), 401)
	expect(invoke("GET", adminWallet, operator, "", nil), 403)
	grant := object{"type": "grant", "amount": "1.234567", "reason": "opening grant", "expectedRevision": 0}
	first := expect(invoke("POST", adjustmentPath, owner, "grant", grant), 200)
	replay := expect(invoke("POST", adjustmentPath, owner, "grant", grant), 200)
	if first["entryId"] != replay["entryId"] || first["wallet"].(map[string]any)["available"] != "1.234567" {
		t.Fatalf("wrong adjustment or replay, %v, %v", first, replay)
	}
	grant["amount"] = "1.234568"
	expect(invoke("POST", adjustmentPath, owner, "grant", grant), 409)
	expect(invoke("POST", adjustmentPath, owner, "new-grant", grant), 409)
	soon := time.Now().Add(6 * time.Hour).UTC().Format(time.RFC3339)
	expect(invoke("POST", adjustmentPath, owner, "expire-grant", object{"type": "grant", "amount": "2", "reason": "finite grant", "expectedRevision": 1, "expiresAt": soon}), 200)
	expect(invoke("POST", adjustmentPath, owner, "deduction", object{"type": "deduction", "amount": "1", "reason": "deduction", "expectedRevision": 2}), 200)
	expect(invoke("POST", adjustmentPath, owner, "overdraw", object{"type": "deduction", "amount": "3", "reason": "deduction", "expectedRevision": 3}), 409)
	balance := expect(invoke("GET", walletPath, customer, "", nil), 200)
	if balance["available"] != "2.234567" || balance["expiring"] != "1.000000" || balance["revision"] != float64(3) {
		t.Fatalf("unexpected wallet after deduction %+v", balance)
	}
	firstPage := expect(invoke("GET", "/v1/billing/ledger?limit=1", customer, "", nil), 200)
	item := firstPage["items"].([]any)[0].(map[string]any)
	if item["amount"] != "-1.000000" || item["actorId"] != nil {
		t.Fatalf("unexpected user ledger %+v", item)
	}
	expect(invoke("GET", "/v1/billing/ledger?limit=1&cursor="+firstPage["nextCursor"].(string), customer, "", nil), 200)

	batches := "/v1/admin/billing/redemption-batches"
	batchInput := object{"name": "Beta invite", "amount": "1.5", "quantity": 3, "grantValidDays": 7}
	created := expect(invoke("POST", batches, owner, "batch", batchInput), 201)
	persisted := expect(invoke("POST", batches, owner, "batch", batchInput), 200)
	if created["id"] != persisted["id"] || persisted["csv"] != nil {
		t.Fatalf("unexpected creation replay %+v", persisted)
	}
	rows, err := csv.NewReader(strings.NewReader(created["csv"].(string))).ReadAll()
	if err != nil || len(rows) != 4 {
		t.Fatalf("invalid code export %v %v", rows, err)
	}
	code := rows[1][0]
	redeemFrom := func(id, code string) *httptest.ResponseRecorder {
		return invoke("POST", "/v1/billing/redeem", id, "", object{"code": code})
	}
	var results [2]*httptest.ResponseRecorder
	var wait sync.WaitGroup
	for index, id := range []string{customer, other} {
		wait.Add(1)
		go func() {
			defer wait.Done()
			results[index] = redeemFrom(id, code)
		}()
	}
	wait.Wait()
	winner, loser := customer, other
	if results[0].Code != 200 {
		winner, loser = other, customer
		results[0], results[1] = results[1], results[0]
	}
	redeemed := expect(results[0], 200)
	expect(results[1], 404)
	receipt := expect(redeemFrom(winner, strings.ToLower(code)), 200)
	if receipt["entryId"] != redeemed["entryId"] || receipt["amount"] != "1.500000" || receipt["expiresAt"] == nil {
		t.Fatalf("unexpected receipt %+v", receipt)
	}
	status := expect(invoke("GET", batches, owner, "", nil), 200)["items"].([]any)[0].(map[string]any)
	if status["redeemed"] != float64(1) || status["available"] != float64(2) {
		t.Fatalf("unexpected batch status %+v", status)
	}
	list := expect(invoke("GET", "/v1/admin/billing/redemption-codes?status=available", owner, "", nil), 200)
	var disableIDs []string
	for _, untyped := range list["items"].([]any) {
		item := untyped.(map[string]any)
		if !strings.HasPrefix(item["masked"].(string), "****") || item["entryId"] != nil {
			t.Fatalf("unexpected list row %+v", item)
		}
		disableIDs = append(disableIDs, item["id"].(string))
	}
	if len(disableIDs) != 2 {
		t.Fatalf("unexpected available codes %+v", disableIDs)
	}
	disabled := expect(invoke("POST", "/v1/admin/billing/redemption-codes/disable", owner, "disable", object{"codeIds": disableIDs}), 200)
	if disabled["disabled"] != float64(2) {
		t.Fatalf("unexpected disable response %+v", disabled)
	}
	expect(redeemFrom(loser, rows[2][0]), 404)
	for range 8 {
		expect(redeemFrom(loser, "bad code"), 404)
	}
	expect(redeemFrom(loser, "bad code"), 429)
}

func TestBillingExpiredGrantProducesOneLedgerEntry(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	service := Service{db: db, billing: &billingConfig{currency: "CNY"}}
	id := uuid.NewString()
	grantID, entryID := uuid.NewString(), uuid.NewString()
	if _, err := db.Exec(ctx, `INSERT INTO accounts(id) VALUES($1)`, id); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO billing_wallet_currency(currency) VALUES('CNY')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO billing_wallets(account_id,currency,revision) VALUES($1,'CNY',1)`, id); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO billing_grants(id,account_id,source,original,remaining,created_at,expires_at)
		VALUES($1,$2,'grant',1000001,1000001,now()-interval '2 days',now()-interval '1 day')`, grantID, id); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO billing_ledger_entries(id,account_id,kind,amount,created_at) VALUES($1,$2,'grant',1000001,now()-interval '2 days')`, entryID, id); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := service.sweepBillingWallets(ctx); err != nil {
			t.Fatal(err)
		}
	}
	response := httptest.NewRecorder()
	req := &request{Request: httptest.NewRequest("GET", "/v1/billing/ledger?type=expiration", nil), ResponseWriter: response}
	if err := service.getBillingLedger(req, id, false); err != nil {
		t.Fatal(err)
	}
	var body struct{ Items []struct{ Amount string } }
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil || len(body.Items) != 1 || body.Items[0].Amount != "-1.000001" {
		t.Fatalf("unexpected expiration ledger: %s (%v)", response.Body, err)
	}
}
