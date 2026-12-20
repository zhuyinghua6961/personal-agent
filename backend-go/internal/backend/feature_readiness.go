package backend

import (
	"context"
	"log"
	"net"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"personal-agent/backend-go/internal/timeouts"
)

const (
	featurePublisherRole = "work-publisher"
	featureWorkerRole    = "conversation-worker"
	featureTableRole     = "table-transform-worker"
	featureRendererRole  = "export-renderer-worker"
)

func newUnixHTTPClient(socket string) (*http.Client, func()) {
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: timeouts.Current().Control}).DialContext(ctx, "unix", socket)
		},
		DisableKeepAlives: true,
	}
	return &http.Client{Transport: transport}, transport.CloseIdleConnections
}

func unixReady(ctx context.Context, socket string) bool {
	if socket == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
	defer cancel()
	client, closeIdle := newUnixHTTPClient(socket)
	defer closeIdle()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://local/healthz", nil)
	if err != nil {
		return false
	}
	response, err := client.Do(request)
	if err != nil {
		return false
	}
	defer response.Body.Close()
	return response.StatusCode == http.StatusNoContent || response.StatusCode == http.StatusOK
}

func featureRolesReady(ctx context.Context, db database, roles ...string) (bool, error) {
	var count int
	err := db.QueryRow(ctx, `SELECT count(*) FROM feature_role_readiness
		WHERE role=ANY($1) AND ready_until>statement_timestamp()`, roles).Scan(&count)
	return count == len(roles), err
}

// The lease expires after a crash or disconnect. Multiple replicas may renew the
// same role without clearing each other's leases on shutdown.
func maintainFeatureRoles(parent context.Context, db *pgxpool.Pool, roles func(context.Context) []string) func() {
	ctx, cancel := context.WithCancel(parent)
	done := make(chan struct{})
	go func() {
		defer close(done)
		budget := timeouts.Current().Control
		ticker := time.NewTicker(budget)
		defer ticker.Stop()
		for ctx.Err() == nil {
			ready := roles(ctx)
			if len(ready) > 0 {
				write, stop := context.WithTimeout(ctx, budget)
				_, err := db.Exec(write, `INSERT INTO feature_role_readiness (role,ready_until)
					SELECT role,statement_timestamp()+make_interval(secs=>$2) FROM unnest($1::text[]) AS role
					ON CONFLICT (role) DO UPDATE SET ready_until=GREATEST(feature_role_readiness.ready_until,excluded.ready_until)`,
					ready, (3 * budget).Seconds())
				stop()
				if err != nil && ctx.Err() == nil {
					log.Printf("feature readiness update failed (%T)", err)
				}
			}
			select {
			case <-ctx.Done():
			case <-ticker.C:
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}
