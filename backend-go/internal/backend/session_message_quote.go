package backend

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

const maxQuotedMessageChars = 32768

var (
	numberedQuoteText = regexp.MustCompile(`(?i)原话|原文|(?:逐字|完整)(?:引用|复述|展示)[^，。！？!?；;]*(?:消息|回答|回复|提问)(?:[，。！？!?；;]|$)|\b(?:verbatim|exact words)\b`)
	messageDerivation = regexp.MustCompile(`(?i)分析|解释|翻译|总结|概括|比较|对比|\b(?:analys[ez]|analyze|explain|translate|summari[sz]e|compare)\b`)
	quoteSpan         = regexp.MustCompile(`(?i)第?\s*([0-9]{1,9})\s*(?:(?:个)?字(?:符)?|行)?\s*(?:至|到|[-–—~～])\s*第?\s*([0-9]{1,9})\s*((?:个)?字(?:符)?|行)|\b(characters?|lines?)\s+([0-9]{1,9})\s*(?:to|through|[-–—])\s*([0-9]{1,9})\b`)
	quoteEdge         = regexp.MustCompile(`(?i)(开头|末尾|最后|前|后)\s*([0-9]{1,9})\s*((?:个)?字(?:符)?|行)|\b(first|last)\s+([0-9]{1,9})\s+(characters?|lines?)\b`)
)

func (ref messageReference) quotesWholeMessage(question string) bool {
	plain := quotedText.ReplaceAllString(question, "")
	return ref.turn > 0 && len(ref.roles) == 1 && numberedQuoteText.MatchString(plain) && !messageDerivation.MatchString(plain)
}

type messageQuoteRange struct {
	Unit  string `json:"unit"`
	Start int    `json:"start,omitempty"`
	End   int    `json:"end,omitempty"`
	Tail  int    `json:"tail,omitempty"`
}

func requestedMessageQuoteRange(question string) messageQuoteRange {
	question = quotedText.ReplaceAllString(question, "")
	unit := func(text string) string {
		if text == "行" || strings.HasPrefix(strings.ToLower(text), "line") {
			return "line"
		}
		return "character"
	}
	if m := quoteSpan.FindStringSubmatch(question); m != nil {
		first, _ := strconv.Atoi(m[1] + m[5])
		last, _ := strconv.Atoi(m[2] + m[6])
		return messageQuoteRange{Unit: unit(m[3] + m[4]), Start: first, End: last}
	}
	if m := quoteEdge.FindStringSubmatch(question); m != nil {
		n, _ := strconv.Atoi(m[2] + m[5])
		if oneOf(strings.ToLower(m[1]+m[4]), "末尾", "最后", "后", "last") {
			return messageQuoteRange{Unit: unit(m[3] + m[6]), Tail: n}
		}
		return messageQuoteRange{Unit: unit(m[3] + m[6]), Start: 1, End: n}
	}
	return messageQuoteRange{Unit: "character", Start: 1}
}

type messageQuoteCoverage struct {
	MessageID       string `json:"messageId"`
	TotalCharacters int    `json:"totalCharacters"`
	RequestedStart  int    `json:"requestedStart,omitempty"`
	RequestedEnd    int    `json:"requestedEnd,omitempty"`
	ReadStart       int    `json:"readStart,omitempty"`
	ReadEnd         int    `json:"readEnd,omitempty"`
	Reason          string `json:"reason,omitempty"`
}

func (h *turnHarness) quoteNumberedMessage(ctx context.Context, input *chatInput, selected []sessionMessage, ref messageReference, before int64, question string) error {
	request := requestedMessageQuoteRange(question)
	coverage := messageQuoteCoverage{Reason: "selection_miss"}
	reply := fmt.Sprintf("找不到第 %d 轮的这条消息。", ref.turn)
	if len(selected) == 1 {
		item := h.numberSessionMessages(selected)[0]
		coverage.MessageID, coverage.Reason = item.ID, "source_unavailable"
		var original string
		// Resolve the selected ID again within the same account, conversation and
		// history boundary. PostgreSQL character offsets keep Unicode intact.
		err := h.db.QueryRow(ctx, `WITH source AS (
			SELECT m.content, char_length(m.content) AS size,
				CASE WHEN $5='line' THEN string_to_array(content, chr(10)) END AS lines
			FROM conversation_messages m JOIN conversations c ON c.id=m.conversation_id AND c.account_id=$2
			JOIN conversation_turns t ON t.id=m.turn_id
			WHERE m.conversation_id=$1 AND m.position<$3 AND m.id=$4
				AND (m.role='user' OR t.status='completed' AND NOT t.skill_evidence_invalid)
		), bounds AS (
			SELECT *, COALESCE(cardinality(lines),size) AS units FROM source
		), scope AS (
			SELECT *, CASE WHEN $8>0 THEN greatest(1,units-$8+1) ELSE greatest(1,$6) END AS first,
				CASE WHEN $7=0 THEN units ELSE least(units,$7) END AS last FROM bounds
		), characters AS (
			SELECT *, CASE WHEN lines IS NULL THEN first
					ELSE COALESCE(char_length(array_to_string(lines[1:first-1],chr(10))),0)+CASE WHEN first=1 THEN 1 ELSE 2 END END AS start_char,
				CASE WHEN lines IS NULL THEN last ELSE char_length(array_to_string(lines[1:last],chr(10))) END AS end_char
			FROM scope
		)
		SELECT size, start_char, COALESCE(end_char,0),
			CASE WHEN first<=last THEN substring(content FROM start_char FOR least($9,greatest(0,end_char-start_char+1))) ELSE '' END
		FROM characters`, h.turn.conversationID, h.turn.accountID, before, item.ID, request.Unit,
			request.Start, request.End, request.Tail, maxQuotedMessageChars).
			Scan(&coverage.TotalCharacters, &coverage.RequestedStart, &coverage.RequestedEnd, &original)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if err == nil {
			coverage.Reason = ""
			label := "历史助手消息"
			if item.Role == "user" {
				label = "历史用户消息"
			}
			input.recalledMessageLinks = append(input.recalledMessageLinks, "["+label+"]("+item.URL+")")
			input.reusedAttachmentIDs = append(input.reusedAttachmentIDs, item.Attachments...)
			switch {
			case coverage.RequestedEnd < coverage.RequestedStart:
				coverage.Reason = "range_out_of_bounds"
				reply = fmt.Sprintf("指定范围没有可引用的文字。原消息共 %d 个字符。", coverage.TotalCharacters)
			case original == "":
				reply = "指定范围没有可引用的文字。"
			default:
				coverage.ReadStart = coverage.RequestedStart
				coverage.ReadEnd = coverage.ReadStart + utf8.RuneCountInString(original) - 1
				if coverage.ReadEnd < coverage.RequestedEnd {
					coverage.Reason = "quote_limit"
				}
				if coverage.ReadStart == 1 && coverage.ReadEnd == coverage.TotalCharacters {
					reply = fmt.Sprintf("第 %d 轮的原话", ref.turn)
				} else {
					reply = fmt.Sprintf("第 %d 轮原话的第 %d–%d 个字符，原消息共 %d 个字符", ref.turn, coverage.ReadStart, coverage.ReadEnd, coverage.TotalCharacters)
				}
				reply += "\n\n" + fencedMessageQuote(original)
			}
			reply += input.answerSourceFooter()
		}
	}
	status, code := "completed", ""
	if coverage.Reason == "selection_miss" || coverage.Reason == "source_unavailable" {
		status, code = "failed", "MESSAGE_CONTEXT_UNAVAILABLE"
	}
	summary, err := marshalJSON(object{"turn": ref.turn, "role": ref.roles[0], "requestedRange": request, "coverage": coverage})
	if err != nil {
		return err
	}
	if err := recordStep(ctx, h.db, h.turn, executionStep{key: "message-context", kind: "harness"}, status, string(summary), code); err != nil {
		return err
	}
	h.turn.directReply = reply
	input.quotedMessage = true
	return nil
}

func fencedMessageQuote(original string) string {
	longest, run := 2, 0
	for _, char := range original {
		if char == '`' {
			run++
			longest = max(longest, run)
		} else {
			run = 0
		}
	}
	fence := strings.Repeat("`", longest+1)
	return fence + "\n" + original + "\n" + fence
}
