package backend

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/minio/minio-go/v7"
	"golang.org/x/sync/singleflight"

	"personal-agent/backend-go/internal/timeouts"
)

const (
	maxWordPreviewBytes = 10 << 20
	maxWordCacheBytes   = 32 << 20
)

var (
	previewUnsupported = problem(415, "FILE_PREVIEW_UNSUPPORTED", "此格式暂不支持预览。可以下载原件查看。")
	previewFailed      = problem(422, "FILE_PREVIEW_FAILED", "无法加载预览。请重试，或下载原件。")
	previewBusy        = problem(503, "FILE_PREVIEW_BUSY", "当前预览请求较多，请稍后重试。")
	previewTooLarge    = problem(413, "FILE_PREVIEW_TOO_LARGE", "文件超出预览大小限制。可以下载原件查看。")
	previewTimeout     = problem(504, "FILE_PREVIEW_TIMEOUT", "预览加载超时，请重试。")
	wordPreviewSlots   = make(chan struct{}, 1)
)

type wordPreviewCache struct {
	mu       sync.Mutex
	queue    []string
	files    map[string][]byte
	bytes    int
	inFlight singleflight.Group
}

func (c *wordPreviewCache) get(id string) []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.files[id]
}

func (c *wordPreviewCache) put(id string, data []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.files[id] != nil || len(data) > maxWordCacheBytes {
		return
	}
	if c.files == nil {
		c.files = make(map[string][]byte)
	}
	for c.bytes+len(data) > maxWordCacheBytes {
		oldest := c.queue[0]
		c.bytes -= len(c.files[oldest])
		delete(c.files, oldest)
		c.queue = c.queue[1:]
	}
	c.files[id] = data
	c.queue = append(c.queue, id)
	c.bytes += len(data)
}

func (s *Service) getFilePreviewPDF(r *request) error {
	file, err := s.ownedConversationFile(r)
	if err != nil {
		return err
	}
	if s.storage == nil {
		return storageUnavailable
	}
	kind := documentKind(file.Name, file.ContentType)
	if kind == "pdf" && file.ContentType == "application/pdf" {
		return s.servePreviewPDF(r, file)
	}
	if kind != "docx" {
		return previewUnsupported
	}
	if file.Size > maxWordPreviewBytes {
		return previewTooLarge
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeouts.Current().Standard)
	defer cancel()
	result, err := s.wordPreview(ctx, r.id, file)
	if err != nil {
		if ctx.Err() != nil {
			return previewTimeout
		}
		return err
	}
	setPreviewPDFHeaders(r.ResponseWriter.Header())
	controller := http.NewResponseController(r.ResponseWriter)
	deadline, _ := ctx.Deadline()
	_ = controller.SetWriteDeadline(deadline)
	defer controller.SetWriteDeadline(time.Time{})
	http.ServeContent(r.ResponseWriter, r.Request, "", time.Time{}, bytes.NewReader(result))
	return nil
}

func (s *Service) wordPreview(ctx context.Context, requestID string, file storedFile) ([]byte, error) {
	cache := &s.wordPreviews
	if cached := cache.get(file.ID); cached != nil {
		return cached, nil
	}
	result := cache.inFlight.DoChan(file.ID, func() (any, error) {
		if cached := cache.get(file.ID); cached != nil {
			return cached, nil
		}
		select {
		case wordPreviewSlots <- struct{}{}:
			defer func() { <-wordPreviewSlots }()
		default:
			return nil, previewBusy
		}
		body, info, _, err := s.storage.openFile(ctx, file.key)
		if err != nil {
			if minio.ToErrorResponse(err).Code == "NoSuchKey" {
				return nil, fileMissing
			}
			return nil, fileTransferFailure(ctx)
		}
		defer body.Close()
		if info.Size != file.Size {
			return nil, storageUnavailable
		}
		ctx = context.WithValue(ctx, turnRequestKey{}, requestID)
		started := time.Now()
		data, err := requestDocumentRender(ctx, "preview-docx", io.LimitReader(body, file.Size), maxWordPreviewBytes)
		if err != nil {
			switch {
			case ctx.Err() != nil, errors.Is(err, exportRenderTimeout):
				return nil, previewTimeout
			case errors.Is(err, exportTooLarge):
				return nil, previewTooLarge
			default:
				log.Printf("file request_id=%s stage=preview-docx elapsed_ms=%d code=%s", requestID, time.Since(started).Milliseconds(), previewFailed.Code)
				return nil, previewFailed
			}
		}
		if !bytes.HasPrefix(data, []byte("%PDF-")) {
			return nil, previewFailed
		}
		cache.put(file.ID, data)
		return data, nil
	})
	select {
	case value := <-result:
		if value.Err != nil {
			return nil, value.Err
		}
		return value.Val.([]byte), nil
	case <-ctx.Done():
		return nil, previewTimeout
	}
}

func setPreviewPDFHeaders(header http.Header) {
	header.Set("Content-Type", "application/pdf")
	header.Set("Content-Disposition", "inline")
	header.Set("X-Content-Type-Options", "nosniff")
	header.Set("Content-Security-Policy", "default-src 'none'; sandbox")
}

func (s *Service) servePreviewPDF(r *request, file storedFile) error {
	ctx, cancel := context.WithTimeout(r.Context(), timeouts.Current().FileIO)
	defer cancel()
	var options minio.GetObjectOptions
	status, length := http.StatusOK, file.Size
	var contentRange string
	if value := r.Request.Header.Get("Range"); value != "" && r.Request.Header.Get("If-Range") == "" {
		first, last, ok := previewByteRange(value, file.Size)
		if !ok {
			r.ResponseWriter.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", file.Size))
			r.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return nil
		}
		options.Set("Range", fmt.Sprintf("bytes=%d-%d", first, last))
		status, length = http.StatusPartialContent, last-first+1
		contentRange = fmt.Sprintf("bytes %d-%d/%d", first, last, file.Size)
	}
	body, info, headers, err := s.storage.GetObject(ctx, s.storage.bucket, file.key, options)
	if err != nil {
		if minio.ToErrorResponse(err).Code == "NoSuchKey" {
			return fileMissing
		}
		return fileTransferFailure(ctx)
	}
	defer body.Close()
	if info.Size != length || headers.Get("Content-Range") != contentRange {
		return storageUnavailable
	}
	header := r.ResponseWriter.Header()
	setPreviewPDFHeaders(header)
	header.Set("Accept-Ranges", "bytes")
	header.Set("Content-Length", strconv.FormatInt(length, 10))
	if contentRange != "" {
		header.Set("Content-Range", contentRange)
	}
	controller := http.NewResponseController(r.ResponseWriter)
	deadline, _ := ctx.Deadline()
	_ = controller.SetWriteDeadline(deadline)
	defer controller.SetWriteDeadline(time.Time{})
	r.WriteHeader(status)
	if !r.head {
		started := time.Now()
		if _, err := io.CopyN(r.ResponseWriter, body, length); err != nil {
			log.Printf("file request_id=%s stage=preview-pdf elapsed_ms=%d code=%s", r.id, time.Since(started).Milliseconds(), fileTransferFailure(ctx).Code)
			return http.ErrAbortHandler
		}
	}
	return nil
}

func previewByteRange(value string, size int64) (first, last int64, valid bool) {
	if size <= 0 || !strings.HasPrefix(value, "bytes=") {
		return 0, 0, false
	}
	start, end, ok := strings.Cut(strings.TrimPrefix(value, "bytes="), "-")
	if !ok {
		return 0, 0, false
	}
	last = size - 1
	if start == "" {
		suffix, err := strconv.ParseUint(end, 10, 63)
		if err != nil || suffix == 0 {
			return 0, 0, false
		}
		return max(0, size-int64(suffix)), last, true
	}
	startOffset, err := strconv.ParseUint(start, 10, 63)
	if err != nil || int64(startOffset) > last {
		return 0, 0, false
	}
	first = int64(startOffset)
	if end != "" {
		endOffset, err := strconv.ParseUint(end, 10, 63)
		if err != nil || endOffset < startOffset {
			return 0, 0, false
		}
		last = min(last, int64(endOffset))
	}
	return first, last, true
}
