package qqbot

import (
	"crypto/tls"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"personal-agent/backend-go/internal/im"
)

func TestVerifyQQToken(t *testing.T) {
	for _, tc := range []struct {
		name, response string
		want           error
	}{
		{"valid", `{"access_token":"token","expires_in":"7200"}`, nil},
		{"invalid credentials", `{"code":100016,"message":"invalid appid or secret"}`, im.ErrSendRejected},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.TLS.Version != tls.VersionTLS12 {
					t.Errorf("negotiated TLS %#x, want TLS 1.2", r.TLS.Version)
				}
				fmt.Fprint(w, tc.response)
			}))
			defer server.Close()
			client, err := New("app", "secret")
			if err != nil {
				t.Fatal(err)
			}
			client.tokenURL = server.URL
			transport := client.tokenHTTP.Transport.(*http.Transport).Clone()
			transport.TLSClientConfig.RootCAs = server.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs
			client.tokenHTTP.Transport = transport
			if err := client.Verify(t.Context()); !errors.Is(err, tc.want) {
				t.Fatalf("Verify() = %v, want %v", err, tc.want)
			}
		})
	}
}
