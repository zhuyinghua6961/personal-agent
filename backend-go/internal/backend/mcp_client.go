package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/google/jsonschema-go/jsonschema"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"personal-agent/backend-go/internal/timeouts"
)

const (
	githubMCPEndpoint         = "https://api.githubcopilot.com/mcp/readonly"
	mcpDiscoveryResponseLimit = 512 << 10
)

// A result can appear as structuredContent and again as escaped text in the
// same JSON-RPC envelope. Bound the full body separately from the decoded result.
func mcpCallResponseLimit(resultBytes int) int {
	return max(mcpDiscoveryResponseLimit, 3*resultBytes+(64<<10))
}

type mcpCallResponseLimitKey struct{}

var mcpToolName = regexp.MustCompile("^[A-Za-z0-9_.-]{1,128}$")
var mcpNetworkRanges = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"), netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("64:ff9b::/96"), netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("2002::/16"),
}

func publicMCPAddress(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsGlobalUnicast() && !ip.IsPrivate() && !slices.ContainsFunc(mcpNetworkRanges, func(prefix netip.Prefix) bool {
		return prefix.Contains(ip)
	})
}

func mcpEndpoint(raw string) string {
	if len(raw) > 2048 || strings.ContainsAny(raw, "#\\") {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Opaque != "" {
		return ""
	}
	if ip, err := netip.ParseAddr(u.Hostname()); err == nil && (!publicMCPAddress(ip) || ip.Zone() != "") {
		return ""
	}
	if u.Path == "" {
		u.Path = "/"
	}
	u.Host = strings.ToLower(u.Host)
	if u.Port() != "" && u.Port() != "443" {
		return ""
	}
	return u.String()
}

type mcpHTTPError struct {
	status  int
	retryAt *time.Time
}

func (e *mcpHTTPError) Error() string { return fmt.Sprintf("MCP HTTP %d", e.status) }

func mcpRetryAt(raw string, now time.Time) *time.Time {
	if seconds, err := strconv.ParseUint(raw, 10, 32); err == nil && seconds <= 86400 {
		at := now.UTC().Add(time.Duration(seconds) * time.Second)
		return &at
	}
	if at, err := http.ParseTime(raw); err == nil && at.After(now) && at.Sub(now) <= 24*time.Hour {
		return &at
	}
	return nil
}

type mcpLimitBody struct {
	io.ReadCloser
	remaining  int64
	onOverflow func()
}

func (b *mcpLimitBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p[:min(int64(len(p)), max(0, b.remaining+1))])
	b.remaining -= int64(n)
	if b.remaining < 0 {
		b.onOverflow()
		return 0, errMCPBody
	}
	return n, err
}

var errMCPBody = errors.New("MCP response exceeds limit")

type mcpTransport struct {
	transport        http.RoundTripper
	endpoint, secret string
	ctx              context.Context
	err              atomic.Pointer[mcpHTTPError]
	callSent         atomic.Bool
	responseOverflow atomic.Bool
}

func (t *mcpTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.String() != t.endpoint || t.ctx.Err() != nil {
		return nil, errors.New("MCP destination or deadline invalid")
	}
	for name := range r.Header {
		if strings.HasPrefix(strings.ToLower(name), "mcp-param-") {
			return nil, errors.New("unsupported MCP parameter header")
		}
	}
	limit, toolCall := r.Context().Value(mcpCallResponseLimitKey{}).(int)
	if (toolCall || r.Header.Get("Mcp-Method") == "tools/call") && t.callSent.Swap(true) {
		return nil, errors.New("MCP tool request cannot be replayed")
	}
	ctx, cancel := context.WithCancel(r.Context())
	stop := context.AfterFunc(t.ctx, cancel)
	req := r.Clone(ctx)
	if t.secret != "" {
		req.Header.Set("Authorization", "Bearer "+t.secret)
	}
	res, err := t.transport.RoundTrip(req)
	if err != nil {
		stop()
		cancel()
		return nil, err
	}
	if encoding := res.Header.Get("Content-Encoding"); encoding != "" && encoding != "identity" {
		_ = res.Body.Close()
		stop()
		cancel()
		return nil, errors.New("unsupported MCP content encoding")
	}
	if !toolCall {
		limit = mcpDiscoveryResponseLimit
	}
	res.Body = &mcpRequestBody{ReadCloser: &mcpLimitBody{
		ReadCloser: res.Body, remaining: int64(limit),
		onOverflow: func() { t.responseOverflow.Store(true) },
	}, done: func() { stop(); cancel() }}
	if res.StatusCode >= 400 {
		t.err.Store(&mcpHTTPError{status: res.StatusCode, retryAt: mcpRetryAt(res.Header.Get("Retry-After"), time.Now())})
	}
	return res, nil
}

type mcpRequestBody struct {
	io.ReadCloser
	done func()
}

func (b *mcpRequestBody) Close() error { defer b.done(); return b.ReadCloser.Close() }

func mcpHTTPTransport() *http.Transport {
	settings := timeouts.Current()
	transport := settings.Transport()
	transport.Proxy = nil
	transport.DisableCompression = true
	transport.MaxResponseHeaderBytes = 32 << 10
	transport.MaxIdleConnsPerHost = 1
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		dialCtx, cancel := context.WithTimeout(ctx, settings.Control)
		defer cancel()
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		ips, err := net.DefaultResolver.LookupNetIP(dialCtx, "ip", host)
		if err != nil {
			return nil, err
		}
		for _, ip := range ips {
			if publicMCPAddress(ip) {
				if connection, err := (&net.Dialer{}).DialContext(dialCtx, network, net.JoinHostPort(ip.String(), port)); err == nil {
					return connection, nil
				}
			}
		}
		return nil, errors.New("MCP destination unavailable")
	}
	return transport
}

type mcpSession struct {
	*mcp.ClientSession
	transport *mcpTransport
	closeIdle func()
}

func openMCP(ctx context.Context, endpoint, secret string) (*mcpSession, error) {
	return connectMCP(ctx, endpoint, secret, mcpHTTPTransport())
}

func connectMCP(ctx context.Context, endpoint, secret string, httpTransport *http.Transport) (*mcpSession, error) {
	transport := &mcpTransport{transport: httpTransport, endpoint: endpoint, secret: secret, ctx: ctx}
	client := mcp.NewClient(&mcp.Implementation{Name: "Personal Agent", Version: "1"}, nil)
	session, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint: endpoint, HTTPClient: &http.Client{Transport: transport, CheckRedirect: noRedirect},
		MaxRetries: -1, DisableStandaloneSSE: true, MaxEventSize: mcpCallResponseLimit(maxMCPResultKiB << 10),
	}, nil)
	if err != nil {
		httpTransport.CloseIdleConnections()
		if failure := transport.err.Load(); failure != nil {
			return nil, failure
		}
		return nil, err
	}
	return &mcpSession{ClientSession: session, transport: transport, closeIdle: httpTransport.CloseIdleConnections}, nil
}

func (s *mcpSession) close() { _ = s.Close(); s.closeIdle() }

type mcpTool struct {
	Name        string          `json:"name"`
	Title       string          `json:"title"`
	Description string          `json:"description,omitempty"`
	Input       json.RawMessage `json:"input"`
	Output      json.RawMessage `json:"output,omitempty"`
}

var githubMCPTools = map[string]string{
	"search_issues": "查询 Issue", "list_pull_requests": "列出 PR", "pull_request_read": "读取 PR",
}

func mcpSchema(raw json.RawMessage) (*jsonschema.Resolved, error) {
	var properties any
	if len(raw) == 0 || len(raw) > 16<<10 || json.Unmarshal(raw, &properties) != nil || !safeMCPSchema(properties, 0) {
		return nil, errors.New("invalid MCP schema")
	}
	var schema jsonschema.Schema
	if err := json.Unmarshal(raw, &schema); err != nil {
		return nil, err
	}
	return schema.Resolve(nil)
}

func safeMCPSchema(value any, depth int) bool {
	if depth > 12 {
		return false
	}
	switch fields := value.(type) {
	case map[string]any:
		for key, v := range fields {
			switch key {
			case "$ref", "$dynamicRef", "$recursiveRef", "x-mcp-header":
				return false
			}
			if !safeMCPSchema(v, depth+1) {
				return false
			}
		}
	case []any:
		for _, field := range fields {
			if !safeMCPSchema(field, depth+1) {
				return false
			}
		}
	}
	return true
}

func mcpLabel(s string, limit int) string {
	s = strings.Join(strings.Fields(s), " ")
	runes := []rune(s)
	return string(runes[:min(len(runes), limit)])
}

func (s *mcpSession) tools(ctx context.Context, template string) ([]mcpTool, error) {
	tools := []mcpTool{}
	nameSeen := map[string]bool{}
	cursor := ""
	total := 0
	for page := 0; page < 8; page++ {
		s.transport.err.Store(nil)
		list, err := s.ListTools(ctx, &mcp.ListToolsParams{Cursor: cursor})
		if err != nil {
			if failure := s.transport.err.Load(); failure != nil {
				return nil, failure
			}
			return nil, err
		}
		total += len(list.Tools)
		if total > 100 {
			return nil, errMCPBody
		}
		for _, tool := range list.Tools {
			if tool == nil || !mcpToolName.MatchString(tool.Name) {
				continue
			}
			if nameSeen[tool.Name] {
				return nil, errors.New("duplicate MCP tool")
			}
			nameSeen[tool.Name] = true
			title := mcpLabel(tool.Title, 64)
			if template == "github" {
				title = githubMCPTools[tool.Name]
				if title == "" {
					continue
				}
			} else if tool.Annotations != nil && (tool.Annotations.DestructiveHint != nil && *tool.Annotations.DestructiveHint) {
				continue
			}
			if title == "" {
				title = tool.Name
			}
			input, err := json.Marshal(tool.InputSchema)
			if err != nil || !strings.HasPrefix(string(input), "{") {
				continue
			}
			if _, err = mcpSchema(input); err != nil {
				continue
			}
			var output json.RawMessage
			if tool.OutputSchema != nil {
				output, err = json.Marshal(tool.OutputSchema)
				if err != nil {
					continue
				}
				if _, err = mcpSchema(output); err != nil {
					continue
				}
			}
			tools = append(tools, mcpTool{tool.Name, title, mcpLabel(tool.Description, 280), input, output})
		}
		if list.NextCursor == "" {
			return tools, nil
		}
		if list.NextCursor == cursor {
			break
		}
		cursor = list.NextCursor
	}
	return nil, errMCPBody
}
