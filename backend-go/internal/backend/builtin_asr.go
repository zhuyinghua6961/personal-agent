package backend

import (
	"bytes"
	"context"
	_ "embed"
	"errors"
	"log"
	"net/http"
	"time"

	"personal-agent/backend-go/internal/timeouts"
)

//go:embed builtin_asr_sample.wav
var builtinASRSample []byte

const (
	maxASRAudio = 8 << 20
)

type asrResult struct {
	RequestID  string `json:"requestId"`
	Text       string `json:"text"`
	DurationMS int    `json:"durationMs"`
	ErrorCode  string `json:"errorCode,omitempty"`
}

func (c *runtimeClient) builtinASR(ctx context.Context, id string, audio []byte) (result asrResult) {
	start := time.Now()
	attempts := 0
	defer func() {
		status := result.ErrorCode
		switch {
		case ctx.Err() != nil:
			status = "canceled"
		case status == "":
			status = "success"
		}
		log.Printf("builtin asr request_id=%s upstream_request_id=%q duration_ms=%d status=%s attempts=%d",
			id, result.RequestID, time.Since(start).Milliseconds(), status, attempts)
	}()
	if c == nil {
		return asrResult{ErrorCode: "BUILTIN_UNAVAILABLE"}
	}

	deadline, cancel := runtimeCallContext(ctx, timeouts.Current().Recognition)
	defer cancel()
	attempts++
	result = c.requestASR(deadline, id, audio)
	businessEnd := deadline.Value(runtimeDeadlineKey{}).(time.Time)
	retryCtx, stop := context.WithDeadline(ctx, businessEnd)
	defer stop()
	if result.ErrorCode == "BUILTIN_UNAVAILABLE" && waitBuiltinRetry(retryCtx, timeouts.Current().Control) {
		log.Printf("builtin asr retry request_id=%s status=%s", id, result.ErrorCode)
		attempts++
		result = c.requestASR(deadline, id, audio)
	}
	return result
}

func (c *runtimeClient) requestASR(ctx context.Context, id string, audio []byte) (result asrResult) {
	res, err := c.callWithBody(ctx, http.MethodPost, builtinToolsPath+"asr", id, "application/octet-stream", bytes.NewReader(audio))
	if err == nil {
		defer res.Body.Close()
		err = runtimeStatus(res)
		if err == nil {
			err = readRuntimeJSON(res.Body, &result)
		}
	}
	if err != nil {
		if errors.Is(mappedRuntimeError(ctx, err), upstreamTimeout) {
			return asrResult{ErrorCode: "BUILTIN_TIMEOUT"}
		}
		return asrResult{ErrorCode: "BUILTIN_UPSTREAM_ERROR"}
	}
	if result.ErrorCode == "" && (trim(result.Text) == "" || result.RequestID == "" || result.DurationMS < 0) {
		result.ErrorCode = "BUILTIN_INVALID_RESPONSE"
	}
	return result
}

var (
	asrTooLarge = problem(413, "ASR_FILE_TOO_LARGE", "录音文件不能超过 8 MiB。请缩短录音后重试。")
	asrInvalid  = problem(400, "ASR_INVALID_AUDIO", "录音格式无效。请重新录音。")
	asrErrors   = map[string]*apiError{
		"BUILTIN_INVALID_REQUEST": asrInvalid,
		"ASR_DURATION_LIMIT":      problem(400, "ASR_DURATION_LIMIT", "录音不能超过 2 分钟。请缩短录音后重试。"),
		"ASR_FILE_TOO_LARGE":      asrTooLarge,
		"ASR_EMPTY":               problem(422, "ASR_EMPTY", "没有识别到文字。请靠近麦克风再试一次。"),
		"BUILTIN_KEY_REQUIRED":    problem(503, "ASR_UNAVAILABLE", "语音识别尚未配置，请联系管理员。"),
		"BUILTIN_RATE_LIMITED":    problem(429, "ASR_RATE_LIMITED", "语音识别请求较多，请稍后再试。"),
		"BUILTIN_TIMEOUT":         problem(504, "ASR_TIMEOUT", "语音识别超时。请缩短录音后重试。"),
		"BUILTIN_UNAVAILABLE":     problem(503, "ASR_UNAVAILABLE", "语音识别暂时不可用，请稍后再试。"),
	}
)

func (s *Service) transcribeSpeech(r *request) error {
	_, audio, err := readMultipartFile(r, maxASRAudio)
	if err != nil {
		if errors.Is(err, fileIOTimeout) {
			return err
		}
		if errors.Is(err, uploadTooLarge) {
			return asrTooLarge
		}
		return asrInvalid
	}
	result := s.runtime.builtinASR(r.Context(), r.id, audio)
	if r.Context().Err() != nil {
		return http.ErrAbortHandler
	}
	if result.ErrorCode == "" {
		return r.json(200, result)
	}
	if issue := asrErrors[result.ErrorCode]; issue != nil {
		return issue
	}
	return problem(502, "ASR_UPSTREAM_ERROR", "语音识别失败，请稍后再试。")
}
