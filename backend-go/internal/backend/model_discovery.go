package backend

import (
	"context"
	"errors"
	"personal-agent/backend-go/internal/timeouts"
)

var discoveryErrors = map[string]*apiError{
	"MODEL_DIRECTORY_UNSUPPORTED": problem(422, "MODEL_DIRECTORY_UNSUPPORTED", "供应商未提供兼容的模型目录，请检查 Base URL 或手动添加模型"),
	"MODEL_DIRECTORY_EMPTY":       problem(422, "MODEL_DIRECTORY_EMPTY", "供应商返回了空目录，请检查 API Key 的模型权限或手动添加"),
	"MODEL_DIRECTORY_LIMIT":       problem(422, "MODEL_DIRECTORY_LIMIT", "目录超出读取上限或分页未推进，请检查供应商分页或手动添加"),
	"MODEL_CREDENTIAL_REJECTED":   problem(422, "MODEL_CREDENTIAL_REJECTED", "供应商拒绝了 API Key，请检查密钥及其模型读取权限"),
	"UPSTREAM_ERROR":              problem(502, "UPSTREAM_ERROR", "供应商目录请求失败，请重试或手动添加"),
	"UPSTREAM_TIMEOUT":            problem(504, "UPSTREAM_TIMEOUT", "获取模型超时，请重试或手动添加"),
}

func (m *modelConfig) discover(r *request) error {
	body, err := modelBody(r, "revision", "providerId", "baseUrl", "apiKey")
	if err != nil {
		return err
	}
	want := integer(body["revision"], 1<<31-1)
	id := textValue(body["providerId"])
	base, err := normalizeProviderURL(modelText(body["baseUrl"], 2048))
	key := textValue(body["apiKey"])
	_, supplied := body["apiKey"]
	if err != nil || want == 0 || !stableIDPattern.MatchString(id) || (supplied && !validCredentialKey(key)) {
		return modelInvalid
	}
	ctx := r.Context()
	if err := m.prepare(ctx); err != nil {
		return err
	}
	actual, providers, err := readDraft(ctx, m.db, false)
	if err != nil {
		return err
	}
	if actual != want {
		return modelRevisionConflict
	}
	p := provider{ID: id, BaseURL: base}
	if !supplied {
		refs, err := draftCredentialRefs(ctx, m.db, providers)
		if err != nil {
			return err
		}
		p.CredentialRef = refs[p.binding()]
	}
	if !supplied && p.CredentialRef == "" {
		return credentialRequired
	}
	input := object{"providerId": id, "baseUrl": base}
	if supplied {
		input["apiKey"] = key
	} else {
		input["credentialRef"] = p.CredentialRef
	}
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().AuxLLM+timeouts.Current().Grace)
	defer cancel()
	res, err := m.runtime.call(ctx, "/internal/v1/model-config/discover", r.id, input)
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return discoveryErrors["UPSTREAM_TIMEOUT"]
		}
		return configRuntimeUnavailable
	}
	defer res.Body.Close()
	var result struct {
		Models    []string
		Names     map[string]string
		ErrorCode string
	}
	if res.StatusCode != 200 || readRuntimeJSON(res.Body, &result) != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return discoveryErrors["UPSTREAM_TIMEOUT"]
		}
		return configRuntimeUnavailable
	}
	switch result.ErrorCode {
	case "":
		if len(result.Models) > 0 {
			out := object{"models": result.Models}
			if len(result.Names) > 0 {
				out["names"] = result.Names
			}
			return r.json(200, out)
		}
	case credentialRequired.Code:
		return credentialRequired
	case providerRejected.Code:
		return providerRejected
	default:
		if issue := discoveryErrors[result.ErrorCode]; issue != nil {
			return issue
		}
	}
	return configRuntimeUnavailable
}
