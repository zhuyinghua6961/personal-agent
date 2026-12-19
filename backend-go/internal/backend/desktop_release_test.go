package backend

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDesktopReleaseLifecycle(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES ('desktop-owner','owner')"); err != nil {
		t.Fatal(err)
	}
	s := &Service{db: db, auth: &authenticator{origin: "https://app.example.test"}}
	router := s.Handler()
	download := func(method, query string, status int) *httptest.ResponseRecorder {
		t.Helper()
		response := httptest.NewRecorder()
		router.ServeHTTP(response, httptest.NewRequest(method, "/download/desktop"+query, nil))
		if response.Code != status || response.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s: status %d, headers %v, body %s", method, query, response.Code, response.Header(), response.Body)
		}
		return response
	}
	write := func(publish bool, body string, role string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/v1/admin/desktop-release", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		r := &request{ResponseWriter: response, Request: req, account: account{ID: "desktop-owner", Role: role}}
		if err := ownerOnly(s.writeDesktopRelease(publish))(r); err != nil {
			r.fail(err)
		}
		return response
	}
	expect := func(res *httptest.ResponseRecorder, status int, bodyIncludes string) {
		t.Helper()
		if res.Code != status || !strings.Contains(res.Body.String(), bodyIncludes) {
			t.Fatalf("expected %d with %q, got %d: %s", status, bodyIncludes, res.Code, res.Body)
		}
	}

	expect(download(http.MethodGet, "", 400), 400, "INVALID_REQUEST")
	expect(download(http.MethodGet, "?platform=darwin&arch=arm64", 404), 404, "APP_RELEASE_UNAVAILABLE")
	expect(download(http.MethodGet, "?platform=darwin&arch=arm64&versionCode=1", 200), 200, `"updateAvailable":false`)

	const macURL = "https://downloads.example.test/Personal-Agent-0.2.0-arm64.dmg"
	const upperHash = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF"
	const lowerHash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	const first = `{"revision":1,"versionName":"0.2.0","versionCode":2,"notes":"支持更新日志","artifacts":{"darwin-arm64":{"url":"` + macURL + `","sha256":"` + upperHash + `","fileName":"Personal Agent-0.2.0-arm64.dmg"}}}`

	expect(write(false, first, "operator"), 403, "FORBIDDEN")
	expect(write(true, strings.Replace(first, macURL, "http://downloads.example.test/a.dmg", 1), "owner"), 400, "INVALID_DESKTOP_RELEASE")
	expect(write(true, strings.Replace(first, "Personal Agent-0.2.0-arm64.dmg", "../evil.dmg", 1), "owner"), 400, "INVALID_DESKTOP_RELEASE")
	expect(write(false, `{"revision":1,"versionName":"0.2.0","versionCode":2,"notes":"空","artifacts":{}}`, "owner"), 400, "INVALID_DESKTOP_RELEASE")
	expect(write(false, first, "owner"), 200, `"revision":2`)
	expect(write(false, first, "owner"), 200, `"revision":2`)

	publishFirst := strings.Replace(first, `"revision":1`, `"revision":2`, 1)
	expect(write(true, first, "owner"), 409, "REVISION_CONFLICT")
	expect(write(true, publishFirst, "owner"), 200, `"draft":null`)
	expect(write(true, publishFirst, "owner"), 200, `"revision":3`)

	if location := download(http.MethodGet, "?platform=darwin&arch=arm64", 302).Header().Get("Location"); location != macURL {
		t.Fatalf("redirect = %q", location)
	}
	expect(download(http.MethodGet, "?platform=win32&arch=x64", 404), 404, "APP_RELEASE_UNAVAILABLE")
	expect(download(http.MethodGet, "?platform=win32&arch=x64&versionCode=1", 200), 200, `"updateAvailable":false`)

	response := download(http.MethodGet, "?platform=darwin&arch=arm64&versionCode=1&versionName=0.1.0", 200)
	var update struct {
		UpdateAvailable bool   `json:"updateAvailable"`
		VersionName     string `json:"versionName"`
		VersionCode     int    `json:"versionCode"`
		Notes           string `json:"notes"`
		DownloadURL     string `json:"downloadUrl"`
		SHA256          string `json:"sha256"`
		FileName        string `json:"fileName"`
		ReleaseDate     string `json:"releaseDate"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &update); err != nil || !update.UpdateAvailable ||
		update.VersionName != "0.2.0" || update.VersionCode != 2 || update.Notes != "支持更新日志" ||
		update.DownloadURL != "/download/desktop?platform=darwin&arch=arm64" || update.SHA256 != lowerHash ||
		update.FileName != "Personal Agent-0.2.0-arm64.dmg" || len(update.ReleaseDate) != 10 {
		t.Fatalf("unexpected desktop update: %+v (%v)", update, err)
	}
	expect(download(http.MethodGet, "?platform=darwin&arch=arm64&versionCode=2", 200), 200, `"updateAvailable":false`)

	const second = `{"revision":3,"versionName":"0.3.0","versionCode":2,"notes":"low","artifacts":{"darwin-arm64":{"url":"` + macURL + `"}}}`
	expect(write(true, second, "owner"), 409, "APP_VERSION_CODE_TOO_LOW")

	var auditCount int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM admin_audit_events WHERE action LIKE 'desktop.release.%'").Scan(&auditCount); err != nil || auditCount != 2 {
		t.Fatalf("expected 2 audited mutations, got %d: %v", auditCount, err)
	}
}
