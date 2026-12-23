package mailclient

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
)

var (
	ErrHostBlocked    = errors.New("mail server address is blocked by network policy")
	ErrConnectFailed  = errors.New("mail server connection failed")
	ErrTLSFailed      = errors.New("mail server TLS handshake failed")
	ErrAuthFailed     = errors.New("mail server authentication failed")
	ErrTimeout        = errors.New("mail server operation timed out")
	ErrFolderNotFound = errors.New("mail folder not found")
)

var blockedRanges = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("2002::/16"),
}

func IsPublicAddress(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsGlobalUnicast() && !ip.IsPrivate() && !slices.ContainsFunc(blockedRanges, func(prefix netip.Prefix) bool {
		return prefix.Contains(ip)
	})
}

type DialOptions struct {
	// AllowPrivateHosts permits dialing private/loopback addresses and should only
	// be enabled in isolated unit/integration tests.
	AllowPrivateHosts bool
	// TLSConfig overrides the default TLS configuration (tests may provide a custom RootCAs).
	TLSConfig *tls.Config
}

func dialTCP(ctx context.Context, host string, port int, opts DialOptions) (net.Conn, error) {
	host = strings.TrimSpace(host)
	if !ValidHost(host) || port < 1 || port > 65535 {
		return nil, ErrHostBlocked
	}
	var dialIPs []netip.Addr
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Zone() != "" || (!opts.AllowPrivateHosts && !IsPublicAddress(ip)) {
			return nil, ErrHostBlocked
		}
		dialIPs = []netip.Addr{ip}
	} else {
		if !opts.AllowPrivateHosts && (strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".localhost")) {
			return nil, ErrHostBlocked
		}
		resolved, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ErrTimeout
			}
			return nil, fmt.Errorf("%w: %v", ErrConnectFailed, err)
		}
		if len(resolved) == 0 {
			return nil, ErrConnectFailed
		}
		for _, ip := range resolved {
			if !opts.AllowPrivateHosts && !IsPublicAddress(ip) {
				return nil, ErrHostBlocked
			}
			dialIPs = append(dialIPs, ip)
		}
	}

	dialer := &net.Dialer{}
	var lastErr error
	for _, ip := range dialIPs {
		addr := net.JoinHostPort(ip.String(), strconv.Itoa(port))
		conn, err := dialer.DialContext(ctx, "tcp", addr)
		if err == nil {
			if deadline, ok := ctx.Deadline(); ok {
				_ = conn.SetDeadline(deadline)
			}
			return conn, nil
		}
		lastErr = err
		if ctx.Err() != nil {
			return nil, ErrTimeout
		}
	}
	if lastErr == nil {
		return nil, ErrConnectFailed
	}
	return nil, fmt.Errorf("%w: %v", ErrConnectFailed, lastErr)
}

func tlsConfigForHost(host string, opts DialOptions) *tls.Config {
	if opts.TLSConfig != nil {
		cloned := opts.TLSConfig.Clone()
		if cloned.ServerName == "" {
			cloned.ServerName = host
		}
		if cloned.MinVersion == 0 {
			cloned.MinVersion = tls.VersionTLS12
		}
		return cloned
	}
	return &tls.Config{
		ServerName: host,
		MinVersion: tls.VersionTLS12,
	}
}

func dialTLS(ctx context.Context, host string, port int, opts DialOptions) (net.Conn, error) {
	raw, err := dialTCP(ctx, host, port, opts)
	if err != nil {
		return nil, err
	}
	tlsConn := tls.Client(raw, tlsConfigForHost(host, opts))
	if err := tlsConn.HandshakeContext(ctx); err != nil {
		_ = raw.Close()
		if ctx.Err() != nil {
			return nil, ErrTimeout
		}
		return nil, fmt.Errorf("%w: %v", ErrTLSFailed, err)
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = tlsConn.SetDeadline(deadline)
	}
	return tlsConn, nil
}
