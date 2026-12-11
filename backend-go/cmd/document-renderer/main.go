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
	"path/filepath"
	"syscall"
	"time"
)

const (
	maxHTMLBytes = 2 << 20
	maxFileBytes = 10 << 20
)

func main() {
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
		ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 36 * time.Second,
		MaxHeaderBytes: 8192,
	}
	log.Fatal(server.Serve(listener))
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
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxHTMLBytes))
		if err != nil {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		dir, err := os.MkdirTemp("", "document-")
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		defer os.RemoveAll(dir)
		result, err := render(ctx, dir, r.URL.Path, data)
		if err != nil {
			log.Printf("document conversion failed on %s: %v", r.URL.Path, err)
			w.WriteHeader(http.StatusUnprocessableEntity)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(result)
	})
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
