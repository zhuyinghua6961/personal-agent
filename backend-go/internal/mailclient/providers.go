package mailclient

import (
	"net"
	"net/mail"
	"regexp"
	"strings"
)

type ProviderPreset struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	IMAPHost       string `json:"imapHost"`
	IMAPPort       int    `json:"imapPort"`
	IMAPEncryption string `json:"imapEncryption"`
	SMTPHost       string `json:"smtpHost"`
	SMTPPort       int    `json:"smtpPort"`
	SMTPEncryption string `json:"smtpEncryption"`
	AuthHint       string `json:"authHint"`
	Custom         bool   `json:"custom,omitempty"`
}

var presets = []ProviderPreset{
	{
		ID:             "qq",
		Name:           "QQ 邮箱",
		IMAPHost:       "imap.qq.com",
		IMAPPort:       993,
		IMAPEncryption: "tls",
		SMTPHost:       "smtp.qq.com",
		SMTPPort:       465,
		SMTPEncryption: "tls",
		AuthHint:       "请在 QQ 邮箱网页版「设置 → 账号 → POP3/IMAP/SMTP」中开启 IMAP/SMTP 服务并生成 16 位授权码。",
	},
	{
		ID:             "163",
		Name:           "网易 163 邮箱",
		IMAPHost:       "imap.163.com",
		IMAPPort:       993,
		IMAPEncryption: "tls",
		SMTPHost:       "smtp.163.com",
		SMTPPort:       465,
		SMTPEncryption: "tls",
		AuthHint:       "请在网易 163 邮箱「设置 → POP3/SMTP/IMAP」中开启 IMAP/SMTP 服务并获取客户端授权密码。",
	},
	{
		ID:             "126",
		Name:           "网易 126 邮箱",
		IMAPHost:       "imap.126.com",
		IMAPPort:       993,
		IMAPEncryption: "tls",
		SMTPHost:       "smtp.126.com",
		SMTPPort:       465,
		SMTPEncryption: "tls",
		AuthHint:       "请在网易 126 邮箱「设置 → POP3/SMTP/IMAP」中开启 IMAP/SMTP 服务并获取客户端授权密码。",
	},
	{
		ID:             "gmail",
		Name:           "Gmail",
		IMAPHost:       "imap.gmail.com",
		IMAPPort:       993,
		IMAPEncryption: "tls",
		SMTPHost:       "smtp.gmail.com",
		SMTPPort:       465,
		SMTPEncryption: "tls",
		AuthHint:       "请先开启 Google 账号两步验证，并在「Google 账号 → 安全性 → 应用专用密码」中生成 16 位密码。",
	},
	{
		ID:             "outlook",
		Name:           "Outlook / Hotmail",
		IMAPHost:       "outlook.office365.com",
		IMAPPort:       993,
		IMAPEncryption: "tls",
		SMTPHost:       "smtp.office365.com",
		SMTPPort:       587,
		SMTPEncryption: "starttls",
		AuthHint:       "请使用 Microsoft 账号应用密码（部分组织或个人账号可能已停用基础认证，请先确认支持 IMAP/SMTP 应用密码）。",
	},
	{
		ID:             "almail",
		Name:           "阿里企业邮箱",
		IMAPHost:       "imap.qiye.aliyun.com",
		IMAPPort:       993,
		IMAPEncryption: "tls",
		SMTPHost:       "smtp.qiye.aliyun.com",
		SMTPPort:       465,
		SMTPEncryption: "tls",
		AuthHint:       "请在阿里企业邮箱「设置 → 账户与安全 → 第三方客户端安全密码」中生成专用密码。",
	},
	{
		ID:             "exmail",
		Name:           "腾讯企业邮箱",
		IMAPHost:       "imap.exmail.qq.com",
		IMAPPort:       993,
		IMAPEncryption: "tls",
		SMTPHost:       "smtp.exmail.qq.com",
		SMTPPort:       465,
		SMTPEncryption: "tls",
		AuthHint:       "请在腾讯企业邮箱（企业微信邮箱）「设置 → 客户端设置」中开启 IMAP/SMTP 并生成客户端专用密码。",
	},
	{
		ID:             "custom",
		Name:           "自定义邮箱",
		IMAPHost:       "",
		IMAPPort:       993,
		IMAPEncryption: "tls",
		SMTPHost:       "",
		SMTPPort:       465,
		SMTPEncryption: "tls",
		AuthHint:       "请填写邮箱服务商提供的 IMAP/SMTP 服务器地址、加密端口与授权码/应用专用密码（仅支持 TLS/STARTTLS）。",
		Custom:         true,
	},
}

func Presets() []ProviderPreset {
	out := make([]ProviderPreset, len(presets))
	copy(out, presets)
	return out
}

func FindPreset(id string) (ProviderPreset, bool) {
	for _, p := range presets {
		if p.ID == id {
			return p, true
		}
	}
	return ProviderPreset{}, false
}

type ServerEndpoint struct {
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Encryption string `json:"encryption"`
}

type Config struct {
	Email    string
	Username string
	Password string
	Provider string
	IMAP     ServerEndpoint
	SMTP     ServerEndpoint
}

var (
	hostPattern  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$`)
	emailPattern = regexp.MustCompile(`^[^@\s]+@[^@\s]+\.[^@\s]+$`)
)

func NormalizeEmail(raw string) string {
	email := strings.ToLower(strings.TrimSpace(raw))
	parsed, err := mail.ParseAddress(email)
	if err != nil || parsed.Address != email || len(email) > 254 || !emailPattern.MatchString(email) {
		return ""
	}
	for _, c := range email {
		if c < 33 || c > 126 {
			return ""
		}
	}
	return email
}

func ValidHost(host string) bool {
	host = strings.TrimSpace(host)
	if host == "" || len(host) > 253 {
		return false
	}
	if net.ParseIP(host) != nil {
		return true
	}
	return hostPattern.MatchString(host) && !strings.HasPrefix(host, ".") && !strings.HasSuffix(host, ".") && !strings.Contains(host, "..")
}

func ValidEncryption(enc string) bool {
	return enc == "tls" || enc == "starttls"
}

func ValidEndpoint(ep ServerEndpoint) bool {
	return ValidHost(ep.Host) && ep.Port >= 1 && ep.Port <= 65535 && ValidEncryption(ep.Encryption)
}
