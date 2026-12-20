package backend

import (
	"net/url"
	"strings"
)

func loginDestination(target, role string) string {
	if !oneOf(role, "owner", "operator") {
		return "/"
	}
	if len(target) <= 2048 {
		u, err := url.ParseRequestURI(target)
		if err == nil && !u.IsAbs() && u.Host == "" && !strings.ContainsAny(target, "\\#") &&
			oneOf(u.EscapedPath(), "/admin/accounts", "/admin/models", "/admin/builtin-tools", "/admin/announcements", "/admin/app-release", "/admin/requirements", "/admin/audit", "/admin/mail", "/admin/conversation-traces", "/admin/model-cache", "/admin/scheduled-work", "/admin/conversation-sharing", "/admin/conversation-attachments", "/admin/agent-capacity", "/admin/redemption-codes", "/admin/billing-reconciliation", "/admin/billing") &&
			(!oneOf(u.Path, "/admin/app-release", "/admin/audit", "/admin/mail", "/admin/conversation-traces", "/admin/model-cache", "/admin/scheduled-work", "/admin/conversation-sharing", "/admin/conversation-attachments", "/admin/agent-capacity", "/admin/billing-reconciliation", "/admin/billing") || role == "owner") {
			return u.RequestURI()
		}
	}
	return "/admin/accounts"
}
