package qqbot

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

const maxImageBytes = 3 << 20

func mediaAddress(raw string) string {
	if strings.HasPrefix(raw, "//") {
		raw = "https:" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || len(raw) > 4096 || u.Scheme != "https" || u.User != nil || u.Port() != "" || u.Fragment != "" {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	if host != "multimedia.nt.qq.com.cn" && host != "multimedia.nt.qq.com" && !strings.HasSuffix(host, ".qpic.cn") {
		return ""
	}
	return u.String()
}

var imagesHTTP = &http.Client{
	Timeout:       8 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	Transport: &http.Transport{
		DialContext: func(ctx context.Context, network, target string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(target)
			if err != nil {
				return nil, err
			}
			addresses, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
			if err != nil {
				return nil, err
			}
			for _, addr := range addresses {
				ip := addr.Unmap()
				if !ip.IsGlobalUnicast() || ip.IsPrivate() ||
					netip.MustParsePrefix("100.64.0.0/10").Contains(ip) {
					continue
				}
				dialer := net.Dialer{Timeout: 3 * time.Second}
				if conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port)); err == nil {
					return conn, nil
				}
			}
			return nil, errors.New("QQ image has no reachable public address")
		},
		MaxIdleConns: 16, IdleConnTimeout: 30 * time.Second,
	},
}

func ReadMedia(ctx context.Context, raw string, limit int) ([]byte, string, error) {
	address := mediaAddress(raw)
	if address == "" {
		return nil, "", errors.New("invalid QQ image origin")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, "", err
	}
	res, err := imagesHTTP.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.ContentLength > int64(limit) {
		return nil, "", errors.New("QQ image was unavailable")
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, int64(limit)+1))
	if err != nil || len(data) == 0 || len(data) > limit {
		return nil, "", errors.New("QQ image exceeds OCR limits or could not be read")
	}
	return data, http.DetectContentType(data), nil
}

func ReadImage(ctx context.Context, raw string) ([]byte, string, error) {
	data, mime, err := ReadMedia(ctx, raw, maxImageBytes)
	if err != nil {
		return nil, "", err
	}
	switch mime {
	case "image/jpeg", "image/png", "image/gif", "image/webp":
		return data, mime, nil
	default:
		return nil, "", errors.New("unsupported QQ image")
	}
}
