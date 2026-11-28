package backend

import (
	"net/url"
	"strings"
)

func sessionDestination(r *request) error {
	site, path := "user", "/"
	if oneOf(r.account.Role, "owner", "operator") {
		site, path = "admin", "/accounts"
		if target := r.query("adminPath"); target != nil && len(*target) <= 2048 {
			u, err := url.ParseRequestURI(*target)
			if err == nil && strings.HasPrefix(*target, "/") && !strings.HasPrefix(*target, "//") &&
				!strings.ContainsAny(*target, "\\#") && !u.IsAbs() && u.Host == "" &&
				oneOf(u.EscapedPath(), "/accounts", "/models", "/announcements", "/audit", "/mail") &&
				(!oneOf(u.Path, "/audit", "/mail") || r.account.Role == "owner") {
				path = u.RequestURI()
			}
		}
	}
	return r.json(200, object{"site": site, "path": path})
}
