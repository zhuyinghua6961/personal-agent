package backend

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	_ "golang.org/x/image/webp"

	"personal-agent/backend-go/internal/timeouts"
)

const (
	maxAvatarBytes      = 5 << 20
	maxFileBytes        = 50 << 20
	spoolThresholdBytes = 4 << 20
	multipartExtra      = 16 << 10
	maxUploads          = 4
)

var (
	fileIOTimeout      = problem(504, "FILE_IO_TIMEOUT", "文件传输超时，请重试。")
	storageUnavailable = problem(503, "STORAGE_UNAVAILABLE", "文件存储暂时不可用，请重试。")
	uploadBusy         = problem(503, "UPLOAD_BUSY", "当前上传请求较多，请稍后重试。")
	uploadTooLarge     = problem(413, "UPLOAD_TOO_LARGE", "上传文件或请求超过大小限制。")
	fileMissing        = problem(404, "FILE_NOT_FOUND", "文件不存在。")
)

func fileTransferFailure(ctx context.Context) *apiError {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return fileIOTimeout
	}
	return storageUnavailable
}

type objectStorage struct {
	minio.Core
	bucket  string
	uploads chan struct{}
}

func newObjectStorage() (*objectStorage, error) {
	raw := os.Getenv("OBJECT_STORAGE_URL")
	if raw == "" && os.Getenv("NODE_ENV") != "production" {
		return nil, nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || !oneOf(u.Scheme, "http", "https") || u.User != nil ||
		(u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return nil, fmt.Errorf("invalid OBJECT_STORAGE_URL")
	}
	access, err := required("OBJECT_STORAGE_ACCESS_KEY")
	if err != nil {
		return nil, err
	}
	secret, err := required("OBJECT_STORAGE_SECRET_KEY")
	if err != nil {
		return nil, err
	}
	bucket, err := required("OBJECT_STORAGE_BUCKET")
	if err != nil {
		return nil, err
	}
	client, err := minio.NewCore(u.Host, &minio.Options{
		Transport: timeouts.Current().Transport(),
		Creds:     credentials.NewStaticV4(access, secret, ""), Secure: u.Scheme == "https",
		Region: envDefault("OBJECT_STORAGE_REGION", "us-east-1"), BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		return nil, err
	}
	return &objectStorage{Core: *client, bucket: bucket, uploads: make(chan struct{}, maxUploads)}, nil
}

type storedFile struct {
	ID          string              `json:"id"`
	Name        string              `json:"name"`
	ContentType string              `json:"contentType"`
	Size        int64               `json:"size"`
	Document    *attachmentDocument `json:"document,omitempty"`
	MessageID   *string             `json:"messageId,omitempty"`
	Generated   bool                `json:"generated,omitempty"`
	SourceKind  string              `json:"sourceKind,omitempty"`
	SourceMeta  json.RawMessage     `json:"sourceMeta,omitempty"`
	AgentSource *agentFileSource    `json:"agentSource,omitempty"`
	key         string
}

func scanStoredFile(row rowScanner) (storedFile, error) {
	var file storedFile
	err := row.Scan(&file.ID, &file.Name, &file.ContentType, &file.Size, &file.key)
	return file, err
}

const storedFileColumns = "o.id,o.filename,o.content_type,o.size_bytes,o.object_key"

func uploadReadError(err error) error {
	var network net.Error
	if errors.As(err, &network) && network.Timeout() {
		return fileIOTimeout
	}
	var limit *http.MaxBytesError
	if errors.As(err, &limit) {
		return uploadTooLarge
	}
	return invalid("请上传一个有效文件。")
}

func readUpload(r *request, limit int64, prefix string) (storedFile, []byte, error) {
	name, data, err := readMultipartFile(r, limit)
	if err != nil {
		return storedFile{}, nil, err
	}
	id := uuid.NewString()
	return storedFile{
		ID: id, Name: name, ContentType: mediaType(http.DetectContentType(data)),
		Size: int64(len(data)), key: prefix + "/" + id,
	}, data, nil
}

func readMultipartFile(r *request, limit int64) (string, []byte, error) {
	if r.ContentLength > limit+multipartExtra {
		return "", nil, uploadTooLarge
	}
	controller := http.NewResponseController(r.ResponseWriter)
	_ = controller.SetReadDeadline(time.Now().Add(timeouts.Current().FileIO))
	defer controller.SetReadDeadline(time.Time{})
	r.Body = http.MaxBytesReader(r.ResponseWriter, r.Body, limit+multipartExtra)
	reader, err := r.MultipartReader()
	if err != nil {
		return "", nil, uploadReadError(err)
	}
	part, err := reader.NextPart()
	if err != nil {
		return "", nil, uploadReadError(err)
	}
	name := trim(path.Base(strings.ReplaceAll(part.FileName(), "\\", "/")))
	if part.FormName() != "file" || name == "" || oneOf(name, ".", "..", "/") ||
		len(name) > 255 || !utf8.ValidString(name) || strings.ContainsFunc(name, unicode.IsControl) {
		return "", nil, invalid("文件名无效。")
	}
	data, err := io.ReadAll(io.LimitReader(part, limit+1))
	if err != nil {
		return "", nil, uploadReadError(err)
	}
	if int64(len(data)) > limit {
		return "", nil, uploadTooLarge
	}
	if _, err := reader.NextPart(); !errors.Is(err, io.EOF) || len(data) == 0 {
		return "", nil, uploadReadError(err)
	}
	// The MIME reader may leave an epilogue unread.
	if _, err := io.Copy(io.Discard, r.Body); err != nil {
		return "", nil, uploadReadError(err)
	}
	return name, data, nil
}

type spooledUpload struct {
	mem    []byte
	file   *os.File
	size   int64
	sha256 string
}

func (u *spooledUpload) Close() {
	if u != nil && u.file != nil {
		name := u.file.Name()
		_ = u.file.Close()
		_ = os.Remove(name)
		u.file = nil
	}
}

func (u *spooledUpload) Reader() (io.ReadSeeker, error) {
	if u.file != nil {
		if _, err := u.file.Seek(0, io.SeekStart); err != nil {
			return nil, err
		}
		return u.file, nil
	}
	return bytes.NewReader(u.mem), nil
}

func readUploadSpool(r *request, limit int64, prefix string) (storedFile, *spooledUpload, error) {
	if r.ContentLength > limit+multipartExtra {
		return storedFile{}, nil, uploadTooLarge
	}
	controller := http.NewResponseController(r.ResponseWriter)
	_ = controller.SetReadDeadline(time.Now().Add(timeouts.Current().FileIO))
	defer controller.SetReadDeadline(time.Time{})
	r.Body = http.MaxBytesReader(r.ResponseWriter, r.Body, limit+multipartExtra)
	reader, err := r.MultipartReader()
	if err != nil {
		return storedFile{}, nil, uploadReadError(err)
	}
	part, err := reader.NextPart()
	if err != nil {
		return storedFile{}, nil, uploadReadError(err)
	}
	name := trim(path.Base(strings.ReplaceAll(part.FileName(), "\\", "/")))
	if part.FormName() != "file" || name == "" || oneOf(name, ".", "..", "/") ||
		len(name) > 255 || !utf8.ValidString(name) || strings.ContainsFunc(name, unicode.IsControl) {
		return storedFile{}, nil, invalid("文件名无效。")
	}

	hasher := sha256.New()
	var head bytes.Buffer
	spool := &spooledUpload{}
	cleanup := true
	defer func() {
		if cleanup {
			spool.Close()
		}
	}()

	buf := make([]byte, 32<<10)
	var memBuf bytes.Buffer
	for {
		n, readErr := part.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			spool.size += int64(n)
			if spool.size > limit {
				return storedFile{}, nil, uploadTooLarge
			}
			_, _ = hasher.Write(chunk)
			if head.Len() < 512 {
				take := min(512-head.Len(), len(chunk))
				_, _ = head.Write(chunk[:take])
			}
			if spool.file == nil && int64(memBuf.Len()+n) > spoolThresholdBytes {
				tmp, err := os.CreateTemp("", "agent-upload-*")
				if err != nil {
					return storedFile{}, nil, storageUnavailable
				}
				spool.file = tmp
				if memBuf.Len() > 0 {
					if _, err := spool.file.Write(memBuf.Bytes()); err != nil {
						return storedFile{}, nil, storageUnavailable
					}
					memBuf.Reset()
				}
			}
			if spool.file != nil {
				if _, err := spool.file.Write(chunk); err != nil {
					return storedFile{}, nil, storageUnavailable
				}
			} else {
				_, _ = memBuf.Write(chunk)
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return storedFile{}, nil, uploadReadError(readErr)
		}
	}
	if _, err := reader.NextPart(); !errors.Is(err, io.EOF) || spool.size == 0 {
		return storedFile{}, nil, uploadReadError(err)
	}
	if _, err := io.Copy(io.Discard, r.Body); err != nil {
		return storedFile{}, nil, uploadReadError(err)
	}
	if spool.file == nil {
		spool.mem = memBuf.Bytes()
	}
	spool.sha256 = fmt.Sprintf("%x", hasher.Sum(nil))
	id := uuid.NewString()
	cleanup = false
	return storedFile{
		ID: id, Name: name, ContentType: mediaType(http.DetectContentType(head.Bytes())),
		Size: spool.size, key: prefix + "/" + id,
	}, spool, nil
}

func rasterImage(contentType string) bool {
	return oneOf(contentType, "image/jpeg", "image/png", "image/gif", "image/webp")
}

func validAvatar(file storedFile, data []byte) bool {
	if !rasterImage(file.ContentType) {
		return false
	}
	config, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width < 1 || config.Height < 1 ||
		config.Width > 4096 || config.Height > 4096 || config.Width*config.Height > 8_000_000 {
		return false
	}
	_, _, err = image.Decode(bytes.NewReader(data))
	return err == nil
}

func (s *Service) saveObject(ctx context.Context, file storedFile, data []byte, link func(context.Context, pgx.Tx) error) error {
	return s.saveObjectWithExpiry(ctx, file, data, "", link)
}

func (s *Service) saveObjectWithExpiry(ctx context.Context, file storedFile, data []byte, expiry string, link func(context.Context, pgx.Tx) error) error {
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().FileIO)
	defer cancel()
	// Reserve the key before writing S3. An interrupted upload remains eligible for cleanup.
	if _, err := s.db.Exec(ctx, `INSERT INTO stored_objects
		(id,object_key,filename,content_type,size_bytes,cleanup_after)
		VALUES ($1,$2,$3,$4,$5,clock_timestamp()+interval '5 minutes')`,
		file.ID, file.key, file.Name, file.ContentType, file.Size); err != nil {
		return err
	}
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		if err := tx.QueryRow(ctx, "SELECT id FROM stored_objects WHERE id=$1 FOR UPDATE", file.ID).Scan(&file.ID); err != nil {
			return zero, err
		}
		if _, err := s.storage.Client.PutObject(ctx, s.storage.bucket, file.key, bytes.NewReader(data), file.Size,
			minio.PutObjectOptions{ContentType: file.ContentType, DisableMultipart: true}); err != nil {
			log.Printf("object upload failed: %T %s", err, minio.ToErrorResponse(err).Code)
			return zero, fileTransferFailure(ctx)
		}
		if err := link(ctx, tx); err != nil {
			return zero, err
		}
		_, err := tx.Exec(ctx, "UPDATE stored_objects SET cleanup_after=clock_timestamp()+NULLIF($2,'')::interval WHERE id=$1", file.ID, expiry)
		return zero, err
	})
	return err
}

func (s *Service) saveSpooledObjectWithExpiry(ctx context.Context, file storedFile, spool *spooledUpload, expiry string, link func(context.Context, pgx.Tx) error) error {
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().FileIO)
	defer cancel()
	if _, err := s.db.Exec(ctx, `INSERT INTO stored_objects
		(id,object_key,filename,content_type,size_bytes,cleanup_after)
		VALUES ($1,$2,$3,$4,$5,clock_timestamp()+interval '5 minutes')`,
		file.ID, file.key, file.Name, file.ContentType, file.Size); err != nil {
		return err
	}
	_, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var zero struct{}
		if err := tx.QueryRow(ctx, "SELECT id FROM stored_objects WHERE id=$1 FOR UPDATE", file.ID).Scan(&file.ID); err != nil {
			return zero, err
		}
		reader, err := spool.Reader()
		if err != nil {
			return zero, storageUnavailable
		}
		opts := minio.PutObjectOptions{ContentType: file.ContentType, DisableMultipart: file.Size <= 5<<20}
		if _, err := s.storage.Client.PutObject(ctx, s.storage.bucket, file.key, reader, file.Size, opts); err != nil {
			log.Printf("object upload failed: %T %s", err, minio.ToErrorResponse(err).Code)
			return zero, fileTransferFailure(ctx)
		}
		if err := link(ctx, tx); err != nil {
			return zero, err
		}
		_, err = tx.Exec(ctx, "UPDATE stored_objects SET cleanup_after=clock_timestamp()+NULLIF($2,'')::interval WHERE id=$1", file.ID, expiry)
		return zero, err
	})
	return err
}

func (s *Service) MaintainObjectStorage(ctx context.Context) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		maintenance, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
		if _, err := s.db.Exec(maintenance, "UPDATE mcp_confirmations SET plan=NULL WHERE plan IS NOT NULL AND expires_at<=now()"); err != nil && ctx.Err() == nil {
			log.Printf("MCP confirmation cleanup failed: %T", err)
		}
		cancel()
		for i := 0; s.storage != nil && i < 20 && ctx.Err() == nil; i++ {
			removed, err := s.cleanupObject(ctx)
			if err != nil && ctx.Err() == nil {
				log.Printf("object cleanup failed: %T", err)
			}
			if !removed || err != nil {
				break
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *Service) cleanupObject(ctx context.Context) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (bool, error) {
		var id, key string
		err := tx.QueryRow(ctx, `SELECT id,object_key FROM stored_objects
			WHERE cleanup_after<=clock_timestamp() ORDER BY cleanup_after
			LIMIT 1 FOR UPDATE SKIP LOCKED`).Scan(&id, &key)
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if err := s.storage.RemoveObject(ctx, s.storage.bucket, key, minio.RemoveObjectOptions{}); err != nil {
			log.Printf("object removal failed: %T %s", err, minio.ToErrorResponse(err).Code)
			_, err = tx.Exec(ctx, "UPDATE stored_objects SET cleanup_after=clock_timestamp()+interval '1 minute' WHERE id=$1", id)
			return true, err
		}
		_, err = tx.Exec(ctx, "DELETE FROM stored_objects WHERE id=$1", id)
		return true, err
	})
}

func (s *Service) serveObject(r *request, file storedFile, inline bool) error {
	if s.storage == nil {
		return storageUnavailable
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeouts.Current().FileIO)
	defer cancel()
	body, info, _, err := s.storage.GetObject(ctx, s.storage.bucket, file.key, minio.GetObjectOptions{})
	if err != nil {
		if minio.ToErrorResponse(err).Code == "NoSuchKey" {
			return fileMissing
		}
		return fileTransferFailure(ctx)
	}
	defer body.Close()
	if info.Size != file.Size {
		return storageUnavailable
	}
	disposition, contentType := "attachment", "application/octet-stream"
	if inline && rasterImage(file.ContentType) {
		disposition, contentType = "inline", file.ContentType
	}
	header := r.ResponseWriter.Header()
	header.Set("Content-Type", contentType)
	header.Set("Content-Length", strconv.FormatInt(file.Size, 10))
	header.Set("Content-Disposition", mime.FormatMediaType(disposition, map[string]string{"filename": file.Name}))
	header.Set("X-Content-Type-Options", "nosniff")
	header.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	controller := http.NewResponseController(r.ResponseWriter)
	deadline, _ := ctx.Deadline()
	_ = controller.SetWriteDeadline(deadline)
	defer controller.SetWriteDeadline(time.Time{})
	r.WriteHeader(http.StatusOK)
	if !r.head {
		started := time.Now()
		if _, err := io.CopyN(r.ResponseWriter, body, file.Size); err != nil {
			issue := fileTransferFailure(ctx)
			log.Printf("file request_id=%s stage=download deadline=%s elapsed_ms=%d code=%s",
				r.id, deadline.Format(time.RFC3339Nano), time.Since(started).Milliseconds(), issue.Code)
			return http.ErrAbortHandler
		}
	}
	return nil
}

type objectDownload struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (d objectDownload) Close() error {
	defer d.cancel()
	return d.ReadCloser.Close()
}

func (s *objectStorage) openFile(ctx context.Context, key string) (io.ReadCloser, minio.ObjectInfo, http.Header, error) {
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().FileIO)
	body, info, headers, err := s.GetObject(ctx, s.bucket, key, minio.GetObjectOptions{})
	if err != nil {
		cancel()
		return nil, info, headers, err
	}
	return objectDownload{body, cancel}, info, headers, nil
}
