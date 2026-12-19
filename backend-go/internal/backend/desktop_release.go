package backend

import (
	"context"
	"maps"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
)

var (
	invalidDesktopRelease = problem(400, "INVALID_DESKTOP_RELEASE", "请检查版本号、构建号、各平台 HTTPS 下载地址、SHA-256、文件名和更新说明。")
	desktopPlatformKeys   = map[string]bool{
		"darwin-arm64": true,
		"darwin-x64":   true,
		"win32-x64":    true,
		"win32-arm64":  true,
		"linux-x64":    true,
	}
)

type desktopArtifact struct {
	URL      string `json:"url"`
	SHA256   string `json:"sha256,omitempty"`
	FileName string `json:"fileName,omitempty"`
}

type desktopRelease struct {
	VersionName string                     `json:"versionName"`
	VersionCode int64                      `json:"versionCode"`
	Notes       string                     `json:"notes"`
	Artifacts   map[string]desktopArtifact `json:"artifacts"`
}

type desktopReleaseState struct {
	Revision    int64           `json:"revision"`
	Draft       *desktopRelease `json:"draft"`
	Published   *desktopRelease `json:"published"`
	PublishedAt *time.Time      `json:"publishedAt"`
}

func desktopReleasesEqual(a, b desktopRelease) bool {
	return a.VersionName == b.VersionName &&
		a.VersionCode == b.VersionCode &&
		a.Notes == b.Notes &&
		maps.Equal(a.Artifacts, b.Artifacts)
}

func validDesktopFileName(raw string) bool {
	if raw == "" {
		return true
	}
	if !validText(raw, 160) || strings.ContainsAny(raw, `/\`) || strings.Contains(raw, "..") {
		return false
	}
	return !strings.ContainsFunc(raw, unicode.IsControl)
}

func parseDesktopArtifacts(raw any) (map[string]desktopArtifact, bool) {
	items, ok := raw.(map[string]any)
	if !ok || len(items) == 0 {
		return nil, false
	}
	out := make(map[string]desktopArtifact, len(items))
	for key, entry := range items {
		if !desktopPlatformKeys[key] {
			return nil, false
		}
		obj, ok := entry.(map[string]any)
		if !ok || !allowedFields(obj, "url", "sha256", "fileName") {
			return nil, false
		}
		downloadURL := trim(textValue(obj["url"]))
		if !validReleaseDownloadURL(downloadURL) {
			return nil, false
		}
		var sha256Value string
		if rawSHA, provided := obj["sha256"]; provided && rawSHA != nil {
			s, ok := rawSHA.(string)
			if !ok {
				return nil, false
			}
			sha256Value = strings.ToLower(trim(s))
			if sha256Value != "" && !sha256HexPattern.MatchString(sha256Value) {
				return nil, false
			}
		}
		var fileName string
		if rawName, provided := obj["fileName"]; provided && rawName != nil {
			s, ok := rawName.(string)
			if !ok {
				return nil, false
			}
			fileName = trim(s)
			if !validDesktopFileName(fileName) {
				return nil, false
			}
		}
		out[key] = desktopArtifact{
			URL:      downloadURL,
			SHA256:   sha256Value,
			FileName: fileName,
		}
	}
	return out, true
}

func desktopReleaseSettings(ctx context.Context, db database, lock bool) (desktopReleaseState, error) {
	var state desktopReleaseState
	query := "SELECT revision, draft, published, published_at FROM desktop_app_release WHERE singleton"
	if lock {
		query += " FOR UPDATE"
	}
	err := db.QueryRow(ctx, query).Scan(&state.Revision, &state.Draft, &state.Published, &state.PublishedAt)
	return state, err
}

func (s *Service) getDesktopRelease(r *request) error {
	state, err := desktopReleaseSettings(r.Context(), s.db, false)
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, state)
}

func (s *Service) writeDesktopRelease(publish bool) endpoint {
	return func(r *request) error {
		body, err := r.body(65536, true, invalidDesktopRelease, appReleaseTooLarge)
		if err != nil {
			return err
		}
		if !allowedFields(body, "revision", "versionName", "versionCode", "notes", "artifacts") {
			return invalidDesktopRelease
		}
		revision := integer(body["revision"], 1<<53-1)
		artifacts, ok := parseDesktopArtifacts(body["artifacts"])
		release := desktopRelease{
			VersionName: trim(textValue(body["versionName"])),
			VersionCode: integer(body["versionCode"], androidMaxVersionCode),
			Notes:       trim(textValue(body["notes"])),
			Artifacts:   artifacts,
		}
		if !ok || revision == 0 || release.VersionCode == 0 || !validText(release.VersionName, 64) ||
			!validText(release.Notes, 4000) ||
			!wellFormedField(r.rawBody, "versionName") || !wellFormedField(r.rawBody, "notes") {
			return invalidDesktopRelease
		}

		ctx := r.Context()
		state, err := asOwner(r, s.db, func(tx pgx.Tx) (desktopReleaseState, error) {
			current, err := desktopReleaseSettings(ctx, tx, true)
			if err != nil {
				return current, err
			}
			saved := current.Draft
			if publish {
				saved = current.Published
			}
			if saved != nil && desktopReleasesEqual(*saved, release) {
				return current, nil
			}
			if revision != current.Revision {
				return current, problem(409, "REVISION_CONFLICT", "版本信息已被更新。请核对最新状态后重试。")
			}
			if current.Published != nil && release.VersionCode <= current.Published.VersionCode {
				return current, problem(409, "APP_VERSION_CODE_TOO_LOW", "构建号必须大于当前发布版本。")
			}
			action := "desktop.release.draft"
			if publish {
				action = "desktop.release.publish"
				_, err = tx.Exec(ctx, `UPDATE desktop_app_release SET published=$1, published_at=now(), draft=NULL,
					revision=revision+1 WHERE singleton`, release)
			} else {
				_, err = tx.Exec(ctx, "UPDATE desktop_app_release SET draft=$1, revision=revision+1 WHERE singleton", release)
			}
			if err != nil {
				return current, err
			}
			platforms := make([]string, 0, len(release.Artifacts))
			for key := range release.Artifacts {
				platforms = append(platforms, key)
			}
			auditDetails := object{
				"versionName": release.VersionName,
				"versionCode": release.VersionCode,
				"platforms":   platforms,
			}
			if err := audit(ctx, tx, r.account.ID, r.id, action, "desktop", "success", auditDetails, nil); err != nil {
				return current, err
			}
			return desktopReleaseSettings(ctx, tx, false)
		})
		if err != nil {
			return err
		}
		return r.json(http.StatusOK, state)
	}
}

func (s *Service) desktopDownload(r *request) error {
	r.ResponseWriter.Header().Set("Cache-Control", "no-store")
	r.ResponseWriter.Header().Set("Referrer-Policy", "no-referrer")
	r.ResponseWriter.Header().Set("X-Content-Type-Options", "nosniff")

	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return invalid("无效的下载参数。")
	}
	platforms := query["platform"]
	arches := query["arch"]
	if len(platforms) != 1 || len(arches) != 1 {
		return invalid("请指定桌面端平台和架构。")
	}
	platform := strings.TrimSpace(platforms[0])
	arch := strings.TrimSpace(arches[0])
	platformKey := platform + "-" + arch
	if !desktopPlatformKeys[platformKey] {
		return invalid("不支持的桌面端平台或架构。")
	}

	var currentVersion int64
	if values, checking := query["versionCode"]; checking {
		if len(values) != 1 {
			return invalid("请提供一个桌面端构建号。")
		}
		var valid bool
		currentVersion, valid = positiveID(values[0])
		if !valid || currentVersion > androidMaxVersionCode {
			return invalid("无效的桌面端构建号。")
		}
	}

	var release *desktopRelease
	var publishedAt *time.Time
	if err := s.db.QueryRow(r.Context(), "SELECT published, published_at FROM desktop_app_release WHERE singleton").Scan(&release, &publishedAt); err != nil {
		return err
	}

	if currentVersion > 0 {
		if release == nil || release.VersionCode <= currentVersion {
			return r.json(http.StatusOK, object{"updateAvailable": false})
		}
		art, ok := release.Artifacts[platformKey]
		if !ok {
			return r.json(http.StatusOK, object{"updateAvailable": false})
		}
		payload := object{
			"updateAvailable": true,
			"versionName":     release.VersionName,
			"versionCode":     release.VersionCode,
			"notes":           release.Notes,
			"downloadUrl":     "/download/desktop?platform=" + url.QueryEscape(platform) + "&arch=" + url.QueryEscape(arch),
		}
		if art.SHA256 != "" {
			payload["sha256"] = art.SHA256
		}
		if art.FileName != "" {
			payload["fileName"] = art.FileName
		}
		if publishedAt != nil {
			payload["releaseDate"] = publishedAt.UTC().Format("2006-01-02")
		}
		return r.json(http.StatusOK, payload)
	}

	if release == nil {
		const message = "桌面端尚未发布。"
		if strings.Contains(r.Request.Header.Get("Accept"), "text/html") {
			http.Error(r.ResponseWriter, message, http.StatusNotFound)
			return nil
		}
		return problem(404, "APP_RELEASE_UNAVAILABLE", message)
	}
	art, ok := release.Artifacts[platformKey]
	if !ok {
		const message = "当前平台暂未发布桌面端安装包。"
		if strings.Contains(r.Request.Header.Get("Accept"), "text/html") {
			http.Error(r.ResponseWriter, message, http.StatusNotFound)
			return nil
		}
		return problem(404, "APP_RELEASE_UNAVAILABLE", message)
	}
	r.ResponseWriter.Header().Set("Location", art.URL)
	r.WriteHeader(http.StatusFound)
	return nil
}
