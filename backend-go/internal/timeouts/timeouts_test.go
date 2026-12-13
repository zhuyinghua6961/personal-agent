package timeouts

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestSharedTimeoutDefaultsAndOverrides(t *testing.T) {
	loadWith := func(overrides map[string]string) (Settings, error) {
		return load(func(key string) (string, bool) {
			value, ok := overrides[key]
			return value, ok
		})
	}
	got, err := loadWith(nil)
	want := Settings{600 * time.Second, 600 * time.Second, 30 * time.Second, 120 * time.Second,
		300 * time.Second, 600 * time.Second, 120 * time.Second, 60 * time.Second, 10 * time.Second, 5 * time.Second}
	if err != nil || got != want || got.Heartbeat() != 15*time.Second || got.WriteIdle() != 30*time.Second {
		t.Fatalf("defaults = %+v, %v", got, err)
	}
	got, err = loadWith(map[string]string{"LLM_CALL_TIMEOUT_SECONDS": "777", "TURN_TIMEOUT_SECONDS": "12"})
	if err != nil || got.LLM != 777*time.Second || got.Turn != 12*time.Second || got.TableJob != want.TableJob {
		t.Fatalf("overrides = %+v, %v", got, err)
	}
	for _, raw := range []string{"", "0", "-1", "1.5", " 2", "2147484"} {
		_, err := loadWith(map[string]string{"TABLE_WORKER_JOB_TIMEOUT_SECONDS": raw})
		if err == nil || !strings.Contains(err.Error(), "TABLE_WORKER_JOB_TIMEOUT_SECONDS") {
			t.Fatalf("expected the invalid key for %q, got %v", raw, err)
		}
	}
}

func TestDefaultIndependentAndInheritedTimeouts(t *testing.T) {
	cfg := Current()
	independent, cancel, model := Downstream(context.Background(), cfg.LLM)
	defer cancel()
	wait, _ := independent.Deadline()
	if wait.Sub(model) != cfg.Grace {
		t.Fatalf("transport grace = %s", wait.Sub(model))
	}
	end := time.Now().Add(cfg.Turn)
	turn, stop := context.WithDeadline(context.Background(), end)
	defer stop()
	mapping, release := Reserve(turn, cfg.Standard)
	defer release()
	transport, cancel, business := Downstream(mapping, cfg.LLM)
	defer cancel()
	wire, _ := transport.Deadline()
	if end.Sub(business) > cfg.Standard || end.Sub(business) < cfg.Standard-time.Second || !wire.Equal(business) {
		t.Fatalf("mapping business deadline = %s, wait = %s, turn = %s", business, wire, end)
	}

	request := httptest.NewRequest("POST", "/v1/execute", nil)
	SetDeadline(request, business)
	worker, cancel, err := AcceptDeadline(request, cfg.TableJob)
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()
	got, _ := worker.Deadline()
	if got.UnixMilli() != business.UnixMilli() {
		t.Fatalf("worker deadline = %s, want %s", got, business)
	}
	request.Header.Set(DeadlineHeader, "bogus")
	if _, _, err := AcceptDeadline(request, cfg.TableJob); err == nil {
		t.Fatal("accepted invalid deadline")
	}
}

func TestRetryKeepsBusinessDeadline(t *testing.T) {
	parent, stop := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer stop()
	first, cancel, deadline := Downstream(parent, time.Second)
	cancel()
	if first.Err() != context.Canceled {
		t.Fatal(first.Err())
	}
	// Time already spent in the first attempt reduces the second attempt's budget.
	time.Sleep(20 * time.Millisecond)
	second, cancel, retry := Downstream(parent, time.Second)
	defer cancel()
	if !retry.Equal(deadline) || time.Until(retry) >= 140*time.Millisecond {
		t.Fatalf("retry extended deadline: %v, %v", deadline, retry)
	}
	<-second.Done()
	if second.Err() != context.DeadlineExceeded {
		t.Fatal(second.Err())
	}
}
