package main

import (
	"archive/zip"
	"bytes"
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
		if r.Method == http.MethodGet && r.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodPost || r.URL.Path != "/docx" && r.URL.Path != "/pdf" && r.URL.Path != "/preview-docx" {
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
		inputLimit := int64(maxHTMLBytes)
		if r.URL.Path == "/preview-docx" {
			inputLimit = maxFileBytes
		}
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, inputLimit))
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
			if r.URL.Path == "/preview-docx" {
				code = "FILE_PREVIEW_FAILED"
			}
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				code, status = "EXPORT_RENDER_TIMEOUT", http.StatusGatewayTimeout
				if r.URL.Path == "/preview-docx" {
					code = "FILE_PREVIEW_TIMEOUT"
				}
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

func render(ctx context.Context, dir, format string, data []byte) ([]byte, error) {
	docx := filepath.Join(dir, "report.docx")
	if format == "/preview-docx" {
		if err := validateDOCX(data); err != nil {
			return nil, err
		}
		if err := os.WriteFile(docx, data, 0600); err != nil {
			return nil, err
		}
	} else {
		input := filepath.Join(dir, "report.html")
		template := "/opt/document-renderer/reference.docx"
		if path := os.Getenv("DOCUMENT_REFERENCE_DOCX"); path != "" {
			template = path
		}
		if err := os.WriteFile(input, data, 0600); err != nil {
			return nil, err
		}
		if err := run(ctx, dir, "pandoc", "--from=html", "--to=docx", "--reference-doc="+template, "--output="+docx, input); err != nil {
			return nil, err
		}
	}
	output := docx
	if format != "/docx" {
		profile := filepath.Join(dir, "profile")
		if err := os.MkdirAll(filepath.Join(profile, "user"), 0700); err != nil {
			return nil, err
		}
		settings := `<?xml version="1.0" encoding="UTF-8"?><oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item></oor:items>`
		if err := os.WriteFile(filepath.Join(profile, "user", "registrymodifications.xcu"), []byte(settings), 0600); err != nil {
			return nil, err
		}
		if err := run(ctx, dir, "soffice", "-env:UserInstallation=file://"+profile,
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

func validateDOCX(data []byte) error {
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil || len(archive.File) > 10000 {
		return errors.New("invalid document archive")
	}
	var total uint64
	document := false
	for _, file := range archive.File {
		if file.UncompressedSize64 > (64<<20)-total {
			return errors.New("document archive exceeds limit")
		}
		total += file.UncompressedSize64
		if file.Name == "word/document.xml" {
			document = true
		}
	}
	if !document {
		return errors.New("missing Word document")
	}
	return nil
}

func run(ctx context.Context, dir, binary string, args ...string) error {
	command := exec.CommandContext(ctx, binary, args...)
	if binary == "soffice" {
		if path := os.Getenv("DOCUMENT_SOFFICE_PATH"); path != "" {
			command = exec.CommandContext(ctx, path, args...)
		}
	}
	command.Dir = dir
	command.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + dir, "XDG_CACHE_HOME=" + filepath.Join(dir, "cache"), "LANG=C.UTF-8"}
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	command.Cancel = func() error { return syscall.Kill(-command.Process.Pid, syscall.SIGKILL) }
	return command.Run()
}
