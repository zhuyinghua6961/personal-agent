package timeouts

import (
	"context"
	_ "embed"
	"fmt"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

//go:embed defaults.env
var defaults string

type Settings struct {
	Turn, LLM, AuxLLM, Standard, Recognition, TableJob, FileIO, HTTPIdle, Grace, Control time.Duration
}

const DeadlineHeader = "X-Internal-Deadline-Ms"

// Keep derived timers within the range of Node's signed millisecond timer.
const maxSeconds = 2147483

var setting = regexp.MustCompile(`^([A-Z_]+)=\${([A-Z_]+)-([0-9]+)}$`)
var digits = regexp.MustCompile(`^[0-9]+$`)

func load(lookup func(string) (string, bool)) (Settings, error) {
	all := make(map[string]time.Duration)
	for _, line := range strings.Split(strings.TrimSpace(defaults), "\n") {
		if strings.HasPrefix(line, "#") {
			continue
		}
		match := setting.FindStringSubmatch(line)
		if len(match) != 4 || match[1] != match[2] {
			return Settings{}, fmt.Errorf("invalid timeout default %q", line)
		}
		key, value := match[1], match[3]
		if override, ok := lookup(key); ok {
			value = override
		}
		seconds, err := strconv.Atoi(value)
		if err != nil || !digits.MatchString(value) || seconds < 1 || seconds > maxSeconds {
			return Settings{}, fmt.Errorf("%s must be an integer from 1 to %d seconds", key, maxSeconds)
		}
		all[key] = time.Duration(seconds) * time.Second
	}
	return Settings{
		Turn: all["TURN_TIMEOUT_SECONDS"], LLM: all["LLM_CALL_TIMEOUT_SECONDS"], AuxLLM: all["AUX_LLM_CALL_TIMEOUT_SECONDS"],
		Standard: all["STANDARD_STAGE_TIMEOUT_SECONDS"], Recognition: all["RECOGNITION_TIMEOUT_SECONDS"],
		TableJob: all["TABLE_WORKER_JOB_TIMEOUT_SECONDS"], FileIO: all["FILE_IO_TIMEOUT_SECONDS"],
		HTTPIdle: all["HTTP_IDLE_TIMEOUT_SECONDS"], Grace: all["SERVICE_TIMEOUT_GRACE_SECONDS"],
		Control: all["SERVICE_CONTROL_TIMEOUT_SECONDS"],
	}, nil
}

var current, configError = load(os.LookupEnv)

func Current() Settings { return current }
func Validate() error   { return configError }

func (s Settings) Heartbeat() time.Duration { return s.HTTPIdle / 4 }
func (s Settings) WriteIdle() time.Duration { return s.HTTPIdle / 2 }

func (s Settings) Transport() *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DialContext = (&net.Dialer{Timeout: s.Control}).DialContext
	transport.TLSHandshakeTimeout = s.Control
	transport.IdleConnTimeout = s.HTTPIdle
	return transport
}

// Downstream gives the callee an absolute business deadline. The request
// can wait beyond that deadline for the response, subject to parent cancellation.
func Downstream(parent context.Context, limit time.Duration) (context.Context, context.CancelFunc, time.Time) {
	now := time.Now()
	deadline := now.Add(limit)
	if end, ok := parent.Deadline(); ok {
		deadline = minTime(deadline, end)
	}
	ctx, cancel := context.WithDeadline(parent, deadline.Add(current.Grace))
	return ctx, cancel, deadline
}

func SetDeadline(req *http.Request, deadline time.Time) {
	req.Header.Set(DeadlineHeader, strconv.FormatInt(deadline.UnixMilli(), 10))
}

// AcceptDeadline is for handlers reached solely through an authenticated
// internal route or an access-controlled Unix socket.
func AcceptDeadline(r *http.Request, limit time.Duration) (context.Context, context.CancelFunc, error) {
	deadline := time.Now().Add(limit)
	if value := r.Header.Get(DeadlineHeader); value != "" {
		ms, err := strconv.ParseInt(value, 10, 64)
		if err != nil || ms <= 0 || !digits.MatchString(value) {
			return nil, nil, fmt.Errorf("invalid %s", DeadlineHeader)
		}
		deadline = minTime(deadline, time.UnixMilli(ms))
	}
	ctx, cancel := context.WithDeadline(r.Context(), deadline)
	return ctx, cancel, nil
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

// Reserve divides the remaining time among the current operation and its
// required successors, up to each successor's own configured cap.
func Reserve(ctx context.Context, successors ...time.Duration) (context.Context, context.CancelFunc) {
	end, ok := ctx.Deadline()
	if !ok {
		return context.WithCancel(ctx)
	}
	share := max(0, time.Until(end)) / 4
	for _, limit := range successors {
		end = end.Add(-min(share, limit))
	}
	return context.WithDeadline(ctx, end)
}
