package backend

import (
	"context"
	"encoding/json"
	"math"
	"net/http/httptest"
	"testing"
)

func TestModelMonitoringReport(t *testing.T) {
	db := integrationDB(t)
	_, err := db.Exec(context.Background(), `
		INSERT INTO model_calls (id,request_id,provider,model,model_id,purpose,status,started_at,input_tokens,cache_hit_tokens)
		SELECT gen_random_uuid(),'request',provider,'shared-model',provider||'/shared-model','answer',status,started_at::timestamptz,input,hits
		FROM (VALUES
			('first','completed','2026-01-01T15:00:00Z',100,100,31),
			('first','failed','2026-01-01T16:00:00Z',900,0,1),
			('first','timeout','2026-01-01T17:00:00Z',50,NULL,1),
			('second','cancelled','2026-01-01T17:30:00Z',NULL,NULL,1)
		) f(provider,status,started_at,input,hits,copies)
		CROSS JOIN LATERAL generate_series(1,f.copies)`)
	if err != nil {
		t.Fatal(err)
	}

	type metrics struct {
		Day, Provider, Model                            string
		Requests, Completed, Failures, Failed, Timeouts int
		Cancelled                                       int
		SuccessRate, HitRate                            *float64
	}
	type reportFixture struct {
		Summary      metrics
		Days, Models []metrics
		Items        []json.RawMessage
	}
	service := Service{db: db}
	fetch := func(filters string) reportFixture {
		t.Helper()
		response := httptest.NewRecorder()
		requestURL := "/v1/admin/model-cache?from=2026-01-01&to=2026-01-02&timeZone=Asia%2FShanghai" + filters
		req := &request{Request: httptest.NewRequest("GET", requestURL, nil), ResponseWriter: response}
		if err := service.modelCache(req); err != nil {
			t.Fatal(err)
		}
		var report reportFixture
		if response.Code != 200 {
			t.Fatalf("report status %d: %s", response.Code, response.Body)
		}
		if err := json.Unmarshal(response.Body.Bytes(), &report); err != nil {
			t.Fatal(err)
		}
		return report
	}

	assertRate := func(got *float64, want float64) {
		t.Helper()
		if got == nil || math.Abs(*got-want) > 1e-9 {
			t.Fatalf("expected rate %g, got %v", want, got)
		}
	}
	report := fetch("")
	total := report.Summary
	if total.Requests != 34 || total.Completed != 31 || total.Failed != 1 || total.Timeouts != 1 ||
		total.Cancelled != 1 || total.Failures != 2 {
		t.Fatalf("unexpected counts: %+v", total)
	}
	assertRate(total.SuccessRate, 31.0/34)
	assertRate(total.HitRate, 3100.0/4000)
	if len(report.Items) != 30 || len(report.Models) != 2 || len(report.Days) != 2 {
		t.Fatalf("got %d items, %d models and %d days", len(report.Items), len(report.Models), len(report.Days))
	}
	first, second := report.Models[0], report.Models[1]
	if first.Model != "shared-model" || first.Provider != "first" || first.Requests != 33 ||
		second.Model != "shared-model" || second.Provider != "second" || second.Cancelled != 1 || second.HitRate != nil {
		t.Fatalf("unexpected model breakdown: %+v", report.Models)
	}
	assertRate(first.SuccessRate, 31.0/33)
	assertRate(second.SuccessRate, 0)
	if report.Days[0].Day != "2026-01-01" || report.Days[0].Requests != 31 ||
		report.Days[1].Day != "2026-01-02" || report.Days[1].Requests != 3 {
		t.Fatalf("unexpected day breakdown: %+v", report.Days)
	}
	assertRate(report.Days[0].SuccessRate, 1)
	assertRate(report.Days[1].SuccessRate, 0)
	assertRate(report.Days[1].HitRate, 0)

	pageTwo := fetch("&page=2")
	if len(pageTwo.Items) != 4 || pageTwo.Summary.Requests != total.Requests || len(pageTwo.Models) != 2 {
		t.Fatalf("pagination changed the aggregates or returned the wrong page: %+v", pageTwo)
	}
	filtered := fetch("&provider=first&status=timeout")
	if filtered.Summary.Requests != 1 || filtered.Summary.Timeouts != 1 || len(filtered.Models) != 1 ||
		filtered.Models[0].Timeouts != 1 || len(filtered.Days) != 1 || filtered.Days[0].Timeouts != 1 {
		t.Fatalf("filter did not apply to all aggregates: %+v", filtered)
	}
	empty := fetch("&provider=absent")
	if empty.Summary.Requests != 0 || empty.Summary.SuccessRate != nil || empty.Summary.HitRate != nil ||
		empty.Models == nil || len(empty.Models) != 0 || len(empty.Days) != 0 || len(empty.Items) != 0 {
		t.Fatalf("unexpected empty result: %+v", empty)
	}
}
