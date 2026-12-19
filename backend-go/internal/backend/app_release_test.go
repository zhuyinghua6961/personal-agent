package backend

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAndroidReleaseLifecycle(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES ('release-owner','owner')"); err != nil {
		t.Fatal(err)
	}
	s := &Service{db: db, auth: &authenticator{origin: "https://app.example.test"}}
	router := s.Handler()
	download := func(method, query string, status int) *httptest.ResponseRecorder {
		t.Helper()
		response := httptest.NewRecorder()
		router.ServeHTTP(response, httptest.NewRequest(method, "/download"+query, nil))
		if response.Code != status || response.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s: status %d, headers %v, body %s", method, query, response.Code, response.Header(), response.Body)
		}
		return response
	}
	write := func(publish bool, body string, role string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/v1/admin/app-release", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		r := &request{ResponseWriter: response, Request: req, account: account{ID: "release-owner", Role: role}}
		if err := ownerOnly(s.writeAndroidRelease(publish))(r); err != nil {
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

	expect(download(http.MethodGet, "", 404), 404, "APP_RELEASE_UNAVAILABLE")
	expect(download(http.MethodGet, "?versionCode=1", 200), 200, `"updateAvailable":false`)
	expect(download(http.MethodGet, "?versionCode=1&versionCode=2", 400), 400, "INVALID_REQUEST")
	const firstURL = "https://downloads.example.test/releases/130.apk?source=app"
	const first = `{"revision":1,"versionName":"1.3.0","versionCode":130,"apkUrl":"` + firstURL + `","notes":"修复登录问题"}`
	expect(write(false, first, "operator"), 403, "FORBIDDEN")
	expect(write(true, strings.Replace(first, firstURL, "https://downloads.example.test@other.example.test/app.apk", 1), "owner"), 400, "INVALID_APP_RELEASE")
	expect(write(false, first, "owner"), 200, `"revision":2`)
	expect(write(false, first, "owner"), 200, `"revision":2`)
	expect(download(http.MethodGet, "", 404), 404, "APP_RELEASE_UNAVAILABLE")

	publishFirst := strings.Replace(first, `"revision":1`, `"revision":2`, 1)
	expect(write(true, first, "owner"), 409, "REVISION_CONFLICT")
	expect(write(true, publishFirst, "owner"), 200, `"draft":null`)
	expect(write(true, publishFirst, "owner"), 200, `"revision":3`)
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		if location := download(method, "", 302).Header().Get("Location"); location != firstURL {
			t.Fatalf("%s redirect = %q", method, location)
		}
	}
	response := download(http.MethodGet, "?versionCode=129", 200)
	var update struct {
		UpdateAvailable bool   `json:"updateAvailable"`
		VersionName     string `json:"versionName"`
		VersionCode     int    `json:"versionCode"`
		Notes           string `json:"notes"`
		DownloadURL     string `json:"downloadUrl"`
		SHA256          string `json:"sha256"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &update); err != nil || !update.UpdateAvailable ||
		update.VersionName != "1.3.0" || update.VersionCode != 130 || update.Notes != "修复登录问题" || update.DownloadURL != "/download" || update.SHA256 != "" {
		t.Fatalf("unexpected update: %+v (%v)", update, err)
	}
	if strings.Contains(response.Body.String(), `"sha256"`) {
		t.Fatalf("expected sha256 to be omitted when unset: %s", response.Body.String())
	}
	expect(download(http.MethodGet, "?versionCode=130", 200), 200, `"updateAvailable":false`)
	expect(download(http.MethodGet, "?versionCode=131", 200), 200, `"updateAvailable":false`)

	const second = `{"revision":3,"versionName":"1.4.0","versionCode":140,"apkUrl":"https://downloads.example.test/new.apk","notes":"新版"}`
	expect(write(true, strings.Replace(second, "140", "130", 1), "owner"), 409, "APP_VERSION_CODE_TOO_LOW")
	expect(write(false, `{"revision":3,"versionName":"1.4.0","versionCode":140,"apkUrl":"https://downloads.example.test/new.apk","sha256":"bad-hash","notes":"新版"}`, "owner"), 400, "INVALID_APP_RELEASE")
	expect(write(false, `{"revision":3,"versionName":"1.4.0","versionCode":140,"apkUrl":"https://downloads.example.test/new.apk","sha256":123,"notes":"新版"}`, "owner"), 400, "INVALID_APP_RELEASE")
	expect(write(false, second, "owner"), 200, `"revision":4`)
	if location := download(http.MethodGet, "", 302).Header().Get("Location"); location != firstURL {
		t.Fatalf("saving a new draft changed the download to %q", location)
	}
	expect(write(true, publishFirst, "owner"), 200, `"revision":4`)
	expect(write(true, second, "owner"), 409, "REVISION_CONFLICT")
	expect(write(true, strings.Replace(second, `"revision":3`, `"revision":4`, 1), "owner"), 200, `"revision":5`)
	expect(download(http.MethodGet, "?versionCode=130", 200), 200, `"versionCode":140`)

	const upperHash = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF"
	const lowerHash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	const third = `{"revision":5,"versionName":"1.5.0","versionCode":150,"apkUrl":"https://downloads.example.test/150.apk","sha256":"` + upperHash + `","notes":"支持断点续传"}`
	expect(write(true, third, "owner"), 200, `"sha256":"`+lowerHash+`"`)
	expect(write(true, third, "owner"), 200, `"revision":6`)
	thirdUpdate := download(http.MethodGet, "?versionCode=140", 200)
	expect(thirdUpdate, 200, `"sha256":"`+lowerHash+`"`)

	var auditCount int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM admin_audit_events WHERE action LIKE 'android.release.%'").Scan(&auditCount); err != nil || auditCount != 5 {
		t.Fatalf("expected 5 successful audited mutations, got %d: %v", auditCount, err)
	}
}
