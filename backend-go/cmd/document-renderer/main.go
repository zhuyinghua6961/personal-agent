package main

import (
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"personal-agent/backend-go/internal/timeouts"
)

const (
	maxHTMLBytes = 2 << 20
	maxFileBytes = 10 << 20
)

func main() {
	if err := timeouts.Validate(); err != nil {
		log.Fatal(err)
	}
	settings := timeouts.Current()
	socket := os.Getenv("DOCUMENT_RENDER_SOCKET")
	if socket == "" {
		log.Fatal("DOCUMENT_RENDER_SOCKET is required")
	}
	syscall.Umask(0077)
	if err := os.Remove(socket); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Fatal(err)
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		log.Fatal(err)
	}
	server := http.Server{
		Handler:           renderHandler(make(chan struct{}, 1)),
		ReadHeaderTimeout: settings.Control, IdleTimeout: settings.HTTPIdle,
		MaxHeaderBytes: 8192,
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	select {
	case err := <-done:
		log.Fatal(err)
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), settings.Control)
		defer cancel()
		if err := server.Shutdown(shutdown); err != nil {
			_ = server.Close()
		}
		if err := <-done; !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}
}

func renderHandler(gate chan struct{}) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/docx" && r.URL.Path != "/pdf" {
			http.NotFound(w, r)
			return
		}
		select {
		case gate <- struct{}{}:
			defer func() { <-gate }()
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		started := time.Now()
		settings := timeouts.Current()
		ctx, cancel, err := timeouts.AcceptDeadline(r, settings.Standard)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		defer cancel()
		deadline, _ := ctx.Deadline()
		controller := http.NewResponseController(w)
		_ = controller.SetReadDeadline(minDeadline(deadline, started.Add(settings.FileIO)))
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxHTMLBytes))
		_ = controller.SetReadDeadline(time.Time{})
		if err != nil {
			var network net.Error
			if errors.As(err, &network) && network.Timeout() {
				w.WriteHeader(http.StatusGatewayTimeout)
			} else {
				w.WriteHeader(http.StatusRequestEntityTooLarge)
			}
			return
		}
		_ = controller.SetWriteDeadline(deadline.Add(settings.Grace))
		dir, err := os.MkdirTemp("", "document-")
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		defer os.RemoveAll(dir)
		result, err := render(ctx, dir, r.URL.Path, data)
		if err != nil {
			code, status := "EXPORT_FAILED", http.StatusUnprocessableEntity
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				code, status = "EXPORT_RENDER_TIMEOUT", http.StatusGatewayTimeout
			}
			log.Printf("render request_id=%q stage=%s deadline=%s elapsed_ms=%d code=%s",
				r.Header.Get("X-Request-Id"), r.URL.Path, deadline.Format(time.RFC3339Nano), time.Since(started).Milliseconds(), code)
			w.WriteHeader(status)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(result)
	})
}

func minDeadline(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func render(ctx context.Context, dir, format string, html []byte) ([]byte, error) {
	input := filepath.Join(dir, "report.html")
	template := "/opt/document-renderer/reference.docx"
	if path := os.Getenv("DOCUMENT_REFERENCE_DOCX"); path != "" {
		template = path
	}
	docx := filepath.Join(dir, "report.docx")
	if err := os.WriteFile(input, html, 0600); err != nil {
		return nil, err
	}
	if err := run(ctx, dir, "pandoc", "--from=html", "--to=docx", "--reference-doc="+template, "--output="+docx, input); err != nil {
		return nil, err
	}
	output := docx
	if format == "/pdf" {
		if err := run(ctx, dir, "soffice", "-env:UserInstallation=file://"+filepath.Join(dir, "profile"),
			"--headless", "--convert-to", "pdf:writer_pdf_Export", "--outdir", dir, docx); err != nil {
			return nil, err
		}
		output = filepath.Join(dir, "report.pdf")
	}
	file, err := os.Open(output)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	result, err := io.ReadAll(io.LimitReader(file, maxFileBytes+1))
	if len(result) == 0 || len(result) > maxFileBytes {
		return nil, errors.New("invalid output size")
	}
	return result, err
}

func run(ctx context.Context, dir, binary string, args ...string) error {
	command := exec.CommandContext(ctx, binary, args...)
	command.Dir = dir
	command.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + dir, "XDG_CACHE_HOME=" + filepath.Join(dir, "cache"), "LANG=C.UTF-8"}
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	command.Cancel = func() error { return syscall.Kill(-command.Process.Pid, syscall.SIGKILL) }
	return command.Run()
}
