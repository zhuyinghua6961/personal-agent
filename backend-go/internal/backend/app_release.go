package backend

import (
	"context"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
)

const androidMaxVersionCode = 2_100_000_000

var (
	invalidAppRelease  = problem(400, "INVALID_APP_RELEASE", "请检查版本号、构建号、HTTPS APK 下载地址、SHA-256 和更新说明。")
	appReleaseTooLarge = problem(413, "REQUEST_TOO_LARGE", "版本信息过长。")
	sha256HexPattern   = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

type androidRelease struct {
	VersionName string `json:"versionName"`
	VersionCode int64  `json:"versionCode"`
	APKURL      string `json:"apkUrl"`
	SHA256      string `json:"sha256,omitempty"`
	Notes       string `json:"notes"`
}

type androidReleaseState struct {
	Revision    int64           `json:"revision"`
	Draft       *androidRelease `json:"draft"`
	Published   *androidRelease `json:"published"`
	PublishedAt *time.Time      `json:"publishedAt"`
}

func (s *Service) appReleaseRoutes(handle func(string, string, endpoint)) {
	handle("GET", "/download", s.androidDownload)
	handle("GET", "/download/desktop", s.desktopDownload)
	const admin = "/v1/admin/app-release"
	handle("GET", admin, ownerOnly(s.getAndroidRelease))
	handle("PUT", admin+"/draft", ownerOnly(s.writeAndroidRelease(false)))
	handle("POST", admin+"/publish", ownerOnly(s.writeAndroidRelease(true)))
	const desktopAdmin = "/v1/admin/desktop-release"
	handle("GET", desktopAdmin, ownerOnly(s.getDesktopRelease))
	handle("PUT", desktopAdmin+"/draft", ownerOnly(s.writeDesktopRelease(false)))
	handle("POST", desktopAdmin+"/publish", ownerOnly(s.writeDesktopRelease(true)))
}

func androidReleaseSettings(ctx context.Context, db database, lock bool) (androidReleaseState, error) {
	var state androidReleaseState
	query := "SELECT revision, draft, published, published_at FROM android_app_release WHERE singleton"
	if lock {
		query += " FOR UPDATE"
	}
	err := db.QueryRow(ctx, query).Scan(&state.Revision, &state.Draft, &state.Published, &state.PublishedAt)
	return state, err
}

func (s *Service) getAndroidRelease(r *request) error {
	state, err := androidReleaseSettings(r.Context(), s.db, false)
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, state)
}

func validReleaseDownloadURL(raw string) bool {
	if !validText(raw, 2048) || strings.ContainsAny(raw, "\\#") ||
		strings.ContainsFunc(raw, func(c rune) bool { return unicode.IsControl(c) || unicode.IsSpace(c) }) {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Opaque != "" {
		return false
	}
	host := u.Hostname()
	return net.ParseIP(host) != nil || shareHost.MatchString(strings.ToLower(host))
}

func androidAPKURL(raw string) bool {
	return validReleaseDownloadURL(raw)
}

func (s *Service) writeAndroidRelease(publish bool) endpoint {
	return func(r *request) error {
		body, err := r.body(32768, true, invalidAppRelease, appReleaseTooLarge)
		if err != nil {
			return err
		}
		revision := integer(body["revision"], 1<<53-1)
		var sha256Value string
		if rawSHA, provided := body["sha256"]; provided && rawSHA != nil {
			s, ok := rawSHA.(string)
			if !ok {
				return invalidAppRelease
			}
			sha256Value = strings.ToLower(trim(s))
			if sha256Value != "" && !sha256HexPattern.MatchString(sha256Value) {
				return invalidAppRelease
			}
		}
		release := androidRelease{
			VersionName: trim(textValue(body["versionName"])),
			VersionCode: integer(body["versionCode"], androidMaxVersionCode),
			APKURL:      trim(textValue(body["apkUrl"])),
			SHA256:      sha256Value,
			Notes:       trim(textValue(body["notes"])),
		}
		if revision == 0 || release.VersionCode == 0 || !validText(release.VersionName, 64) ||
			!androidAPKURL(release.APKURL) || !validText(release.Notes, 4000) ||
			!wellFormedField(r.rawBody, "versionName") || !wellFormedField(r.rawBody, "notes") ||
			!allowedFields(body, "revision", "versionName", "versionCode", "apkUrl", "sha256", "notes") {
			return invalidAppRelease
		}

		ctx := r.Context()
		state, err := asOwner(r, s.db, func(tx pgx.Tx) (androidReleaseState, error) {
			current, err := androidReleaseSettings(ctx, tx, true)
			if err != nil {
				return current, err
			}
			saved := current.Draft
			if publish {
				saved = current.Published
			}
			if saved != nil && *saved == release {
				return current, nil
			}
			if revision != current.Revision {
				return current, problem(409, "REVISION_CONFLICT", "版本信息已被更新。请核对最新状态后重试。")
			}
			if current.Published != nil && release.VersionCode <= current.Published.VersionCode {
				return current, problem(409, "APP_VERSION_CODE_TOO_LOW", "构建号必须大于当前发布版本。")
			}
			action := "android.release.draft"
			if publish {
				action = "android.release.publish"
				_, err = tx.Exec(ctx, `UPDATE android_app_release SET published=$1, published_at=now(), draft=NULL,
					revision=revision+1 WHERE singleton`, release)
			} else {
				_, err = tx.Exec(ctx, "UPDATE android_app_release SET draft=$1, revision=revision+1 WHERE singleton", release)
			}
			if err != nil {
				return current, err
			}
			auditDetails := object{"versionName": release.VersionName, "versionCode": release.VersionCode}
			if release.SHA256 != "" {
				auditDetails["sha256"] = release.SHA256
			}
			if err := audit(ctx, tx, r.account.ID, r.id, action, "android", "success", auditDetails, nil); err != nil {
				return current, err
			}
			return androidReleaseSettings(ctx, tx, false)
		})
		if err != nil {
			return err
		}
		return r.json(http.StatusOK, state)
	}
}

func (s *Service) androidDownload(r *request) error {
	r.ResponseWriter.Header().Set("Cache-Control", "no-store")
	r.ResponseWriter.Header().Set("Referrer-Policy", "no-referrer")
	r.ResponseWriter.Header().Set("X-Content-Type-Options", "nosniff")

	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return invalid("无效的下载参数。")
	}
	var currentVersion int64
	if values, checking := query["versionCode"]; checking {
		if len(values) != 1 {
			return invalid("请提供一个 Android 构建号。")
		}
		var valid bool
		currentVersion, valid = positiveID(values[0])
		if !valid || currentVersion > androidMaxVersionCode {
			return invalid("无效的 Android 构建号。")
		}
	}
	// Public requests read the published build only.
	var release *androidRelease
	if err := s.db.QueryRow(r.Context(), "SELECT published FROM android_app_release WHERE singleton").Scan(&release); err != nil {
		return err
	}
	if currentVersion > 0 {
		if release == nil || release.VersionCode <= currentVersion {
			return r.json(http.StatusOK, object{"updateAvailable": false})
		}
		payload := object{
			"updateAvailable": true,
			"versionName":     release.VersionName,
			"versionCode":     release.VersionCode,
			"notes":           release.Notes,
			"downloadUrl":     "/download",
		}
		if release.SHA256 != "" {
			payload["sha256"] = release.SHA256
		}
		return r.json(http.StatusOK, payload)
	}
	if release == nil {
		const message = "Android 版尚未发布。"
		if strings.Contains(r.Request.Header.Get("Accept"), "text/html") {
			http.Error(r.ResponseWriter, message, http.StatusNotFound)
			return nil
		}
		return problem(404, "APP_RELEASE_UNAVAILABLE", message)
	}
	r.ResponseWriter.Header().Set("Location", release.APKURL)
	r.WriteHeader(http.StatusFound)
	return nil
}
