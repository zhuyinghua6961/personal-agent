package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/minio/minio-go/v7"
)

const defaultTableTransformAllowance = 360 * time.Second

var (
	tableWorkerUnavailable = problem(503, "TABLE_WORKER_UNAVAILABLE", "表格转换沙箱服务暂时不可用，请稍后重试。")
	tableVerifyFailed      = problem(422, "TABLE_VERIFY_FAILED", "表格校验未通过，为保证数据准确性已拦截生成结果。")
)

func tableWorkerSocket() string {
	return strings.TrimSpace(os.Getenv("TABLE_WORKER_SOCKET"))
}

func tableTransformEnabled() bool {
	return os.Getenv("TABLE_TRANSFORM_ENABLED") == "true" && tableWorkerSocket() != ""
}

func tableTransformAllowance() time.Duration {
	raw := strings.TrimSpace(os.Getenv("TABLE_TRANSFORM_ALLOWANCE_SECONDS"))
	if raw == "" {
		return defaultTableTransformAllowance
	}
	secs, err := strconv.Atoi(raw)
	if err != nil {
		return defaultTableTransformAllowance
	}
	secs = max(60, min(900, secs))
	return time.Duration(secs) * time.Second
}

type tableWorkerFile struct {
	FileID string `json:"fileId"`
	Name   string `json:"name"`
	Kind   string `json:"kind"`
	Key    string `json:"-"`
}

type tableInspectResponse struct {
	Status string            `json:"status"`
	Files  []json.RawMessage `json:"files"`
}

type tableDryRunResponse struct {
	Status          string           `json:"status"`
	Preview         json.RawMessage  `json:"preview"`
	Warnings        []object         `json:"warnings"`
	SchemaErrors    []object         `json:"schemaErrors"`
	PreflightChecks []object         `json:"preflightChecks"`
	SourceLedgers   map[string]any   `json:"sourceLedgers"`
}

func newTableWorkerHTTPClient(timeout time.Duration) (*http.Client, func()) {
	socket := tableWorkerSocket()
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
		DisableKeepAlives: true,
	}
	return &http.Client{Transport: transport, Timeout: timeout}, transport.CloseIdleConnections
}

func streamTableWorkerMultipart(
	ctx context.Context,
	storage *objectStorage,
	endpoint string,
	files []tableWorkerFile,
	spec json.RawMessage,
	timeout time.Duration,
) (*http.Response, func(), error) {
	if storage == nil {
		return nil, func() {}, storageUnavailable
	}
	if tableWorkerSocket() == "" {
		return nil, func() {}, tableWorkerUnavailable
	}
	manifestBytes, err := marshalJSON(files)
	if err != nil {
		return nil, func() {}, err
	}
	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	contentType := mw.FormDataContentType()

	go func() {
		var writeErr error
		defer func() {
			if closeErr := mw.Close(); writeErr == nil && closeErr != nil {
				writeErr = closeErr
			}
			_ = pw.CloseWithError(writeErr)
		}()
		if writeErr = mw.WriteField("manifest", string(manifestBytes)); writeErr != nil {
			return
		}
		if len(spec) > 0 {
			if writeErr = mw.WriteField("spec", string(spec)); writeErr != nil {
				return
			}
		}
		for _, f := range files {
			var part io.Writer
			part, writeErr = mw.CreateFormFile("files", f.Name)
			if writeErr != nil {
				return
			}
			obj, _, _, getErr := storage.GetObject(ctx, storage.bucket, f.Key, minio.GetObjectOptions{})
			if getErr != nil {
				writeErr = storageUnavailable
				return
			}
			_, copyErr := io.Copy(part, io.LimitReader(obj, maxFileBytes+1))
			_ = obj.Close()
			if copyErr != nil {
				writeErr = copyErr
				return
			}
		}
	}()

	client, cleanup := newTableWorkerHTTPClient(timeout)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://table-worker"+endpoint, pr)
	if err != nil {
		_ = pr.Close()
		cleanup()
		return nil, func() {}, err
	}
	req.Header.Set("Content-Type", contentType)
	resp, err := client.Do(req)
	if err != nil {
		_ = pr.Close()
		cleanup()
		if ctx.Err() != nil {
			return nil, func() {}, ctx.Err()
		}
		return nil, func() {}, tableWorkerUnavailable
	}
	return resp, cleanup, nil
}

func readTableWorkerError(resp *http.Response) error {
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	var body struct {
		Detail string `json:"detail"`
	}
	msg := strings.TrimSpace(string(raw))
	if json.Unmarshal(raw, &body) == nil && strings.TrimSpace(body.Detail) != "" {
		msg = strings.TrimSpace(body.Detail)
	}
	if resp.StatusCode == http.StatusUnprocessableEntity || resp.StatusCode == http.StatusBadRequest {
		return problem(422, "TABLE_TRANSFORM_INVALID", msg)
	}
	if resp.StatusCode == http.StatusRequestEntityTooLarge {
		return exportTooLarge
	}
	return tableWorkerUnavailable
}

func callTableWorkerInspect(ctx context.Context, storage *objectStorage, files []tableWorkerFile) (tableInspectResponse, error) {
	var out tableInspectResponse
	resp, cleanup, err := streamTableWorkerMultipart(ctx, storage, "/v1/inspect", files, nil, 130*time.Second)
	if err != nil {
		return out, err
	}
	defer cleanup()
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return out, readTableWorkerError(resp)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&out); err != nil {
		return out, tableWorkerUnavailable
	}
	return out, nil
}

func callTableWorkerDryRun(ctx context.Context, storage *objectStorage, files []tableWorkerFile, spec json.RawMessage) (tableDryRunResponse, error) {
	var out tableDryRunResponse
	resp, cleanup, err := streamTableWorkerMultipart(ctx, storage, "/v1/dry-run", files, spec, 160*time.Second)
	if err != nil {
		return out, err
	}
	defer cleanup()
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return out, readTableWorkerError(resp)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&out); err != nil {
		return out, tableWorkerUnavailable
	}
	return out, nil
}

func callTableWorkerExecute(ctx context.Context, storage *objectStorage, files []tableWorkerFile, spec json.RawMessage) (object, *os.File, int64, error) {
	resp, cleanup, err := streamTableWorkerMultipart(ctx, storage, "/v1/execute", files, spec, 260*time.Second)
	if err != nil {
		return nil, nil, 0, err
	}
	defer cleanup()
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, nil, 0, readTableWorkerError(resp)
	}

	media, params, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil || !strings.HasPrefix(media, "multipart/") || params["boundary"] == "" {
		return nil, nil, 0, tableWorkerUnavailable
	}
	reader := multipart.NewReader(resp.Body, params["boundary"])
	var report object
	var tmp *os.File
	var size int64
	cleanupTmp := true
	defer func() {
		if cleanupTmp && tmp != nil {
			name := tmp.Name()
			_ = tmp.Close()
			_ = os.Remove(name)
		}
	}()

	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, nil, 0, tableWorkerUnavailable
		}
		switch part.FormName() {
		case "report":
			raw, readErr := io.ReadAll(io.LimitReader(part, 2<<20))
			_ = part.Close()
			if readErr != nil || json.Unmarshal(raw, &report) != nil {
				return nil, nil, 0, tableWorkerUnavailable
			}
		case "workbook":
			f, createErr := os.CreateTemp("", "table-export-*.xlsx")
			if createErr != nil {
				_ = part.Close()
				return nil, nil, 0, exportFailed
			}
			tmp = f
			n, copyErr := io.Copy(tmp, io.LimitReader(part, maxExportBytes+1))
			_ = part.Close()
			if copyErr != nil {
				return nil, nil, 0, exportFailed
			}
			if n > maxExportBytes {
				return nil, nil, 0, exportTooLarge
			}
			size = n
			// Verify ZIP magic bytes (PK\x03\x04).
			var magic [4]byte
			if _, seekErr := tmp.Seek(0, io.SeekStart); seekErr != nil {
				return nil, nil, 0, exportFailed
			}
			if _, readErr := io.ReadFull(tmp, magic[:]); readErr != nil || !bytes.Equal(magic[:], []byte("PK\x03\x04")) {
				return nil, nil, 0, exportFailed
			}
			_, _ = tmp.Seek(0, io.SeekStart)
		default:
			_, _ = io.Copy(io.Discard, part)
			_ = part.Close()
		}
	}
	if report == nil {
		return nil, nil, 0, tableWorkerUnavailable
	}
	if textValue(report["status"]) == "PASS" && tmp == nil {
		return nil, nil, 0, fmt.Errorf("table-worker returned PASS without workbook payload")
	}
	cleanupTmp = false
	return report, tmp, size, nil
}
