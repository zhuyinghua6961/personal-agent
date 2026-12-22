package backend

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

const agentVisionTool = "vision_inspect"

func visionAttachment(file turnAttachment) intentAttachment {
	kind := documentKind(file.name, file.mime)
	if rasterImage(file.mime) {
		kind = "image"
	}
	return intentAttachment{Kind: kind, Pages: file.pages}
}

func (e agentDecisionRun) executeAgentVision(ctx context.Context, callID string, call toolRequest, input chatInput,
	budget modelBudget, files []turnAttachment) (object, toolResult, *int64, string, error) {
	var args struct {
		FileID string `json:"fileId"`
		Page   int    `json:"page"`
		Mode   string `json:"mode"`
		Focus  string `json:"focus"`
	}
	fail := func(code, details string) (object, toolResult, *int64, string, error) {
		return nil, toolResult{Name: call.Name, Status: "failed", Error: details}, nil, code, nil
	}
	if decodeToolArgs(call.Args, &args) != nil || !uniqueToolFields(call.Args) || !uuidPattern.MatchString(args.FileID) ||
		args.Focus != "" && !validText(args.Focus, 1800) {
		return fail("TOOL_INVALID_ARGUMENTS", "图片检查参数无效。")
	}
	index := slices.IndexFunc(files, func(file turnAttachment) bool { return file.id == args.FileID })
	if index < 0 {
		return fail("VISION_IMAGE_UNAVAILABLE", "当前任务无法读取这份附件。")
	}
	file := files[index]
	requests, ok := validateVisionRequests([]visionRequest{{File: 1, Page: args.Page, Mode: args.Mode}}, []intentAttachment{visionAttachment(file)})
	if !ok || len(requests) != 1 {
		return fail("TOOL_INVALID_ARGUMENTS", "请选择有效的图片或幻灯片页码。")
	}

	revision, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (*int64, error) {
		if err := lockContextEvidence(ctx, tx, e.turn.conversationID); err != nil {
			return nil, err
		}
		if err := e.lock(ctx, tx); err != nil {
			return nil, err
		}
		var current int64
		var allowed bool
		err := tx.QueryRow(ctx, `SELECT c.context_revision,EXISTS(
			SELECT FROM conversation_files f WHERE f.conversation_id=c.id AND f.object_id=$2 AND NOT f.generated
		) FROM conversations c WHERE c.id=$1`, e.turn.conversationID, file.id).Scan(&current, &allowed)
		if err != nil || !allowed {
			return nil, err
		}
		return &current, e.markAgentActionDispatch(ctx, tx, callID, "tool.started", call.Name, file.name, nil)
	})
	if err != nil {
		return nil, toolResult{}, nil, "", err
	}
	if revision == nil {
		return fail("VISION_IMAGE_UNAVAILABLE", "当前任务无法读取这份附件。")
	}

	question := input.Messages[len(input.Messages)-1].Content
	if args.Focus != "" {
		question = args.Focus
	}
	inspection := chatInput{contextInput: input.contextInput, Messages: []message{{Role: "user", Content: question}}}
	h := turnHarness{turnExecution: e.turnExecution}
	var failure string
	runtime := visionExecution{keyPrefix: "agent:" + callID + ":", requestID: callID, observationOnly: true,
		record: func(ctx context.Context, step executionStep, status, code string, activity object) error {
			if status == "failed" {
				failure = code
			}
			_, err := transaction(ctx, e.db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
				var empty struct{}
				if err := lockContextEvidence(ctx, tx, e.turn.conversationID); err != nil {
					return empty, err
				}
				if err := e.lock(ctx, tx); err != nil {
					return empty, err
				}
				var current int64
				if err := tx.QueryRow(ctx, "SELECT context_revision FROM conversations WHERE id=$1", e.turn.conversationID).Scan(&current); err != nil {
					return empty, err
				}
				if current != *revision {
					return empty, skillEvidenceChanged
				}
				stepActivity := object{}
				for k, v := range activity {
					stepActivity[k] = v
				}
				if e.attempt != nil {
					stepActivity["childAgent"] = true
					stepActivity["agentSessionId"] = e.attempt.Task.SessionID
				}
				if len(stepActivity) == 0 {
					return empty, writeStep(ctx, tx, e.turn, step, status, "", code)
				}
				return empty, writeStep(ctx, tx, e.turn, step, status, "", code, stepActivity)
			})
			return err
		}}
	if err := h.runVision(ctx, e.storage, budget, &inspection, nil, question, []turnAttachment{file}, requests, runtime); err != nil {
		if errors.Is(err, skillEvidenceChanged) {
			return fail(skillEvidenceChanged.Code, skillEvidenceChanged.Message)
		}
		return nil, toolResult{}, nil, "", err
	}
	for _, msg := range inspection.Messages[:len(inspection.Messages)-1] {
		if data, ok := strings.CutPrefix(msg.Content, visionContextPrefix); ok {
			observations := json.RawMessage(data)
			return object{"attachmentId": file.id, "file": file.name, "page": args.Page},
				toolResult{Name: call.Name, Status: "completed", Result: observations}, revision, "", nil
		}
	}
	if failure == "" {
		failure = "VISION_RESULT_UNAVAILABLE"
	}
	return fail(failure, "未能取得该附件的视觉结果。")
}
