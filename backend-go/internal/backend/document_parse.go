package backend

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	maxDocumentTextBytes     = 8 << 20
	maxInlineTableParseBytes = 10 << 20
	maxInlineTableRows       = 5000
	maxDocumentPages         = 2000
	maxDocumentSegments      = 20000
	segmentBytes             = 4096
)

func documentKind(name, contentType string) string {
	ext := strings.ToLower(path.Ext(name))
	switch {
	case rasterImage(contentType):
		return ""
	case ext == ".pdf" || contentType == "application/pdf":
		return "pdf"
	case ext == ".docx" || ext == ".pptx" || ext == ".xlsx" || ext == ".xls" || ext == ".csv":
		return ext[1:]
	case ext == ".txt":
		return "txt"
	case ext == ".md" || ext == ".markdown":
		return "markdown"
	default:
		return ""
	}
}

func isTabularKind(kind string) bool {
	return oneOf(kind, "xlsx", "xls", "csv")
}

// Large spreadsheets (>10 MiB) and legacy .xls workbooks bypass PG row-by-row segment parsing
// and are inspected directly from MinIO by table-worker.
func shouldParseDocumentSegments(name, contentType string, size int64) bool {
	kind := documentKind(name, contentType)
	if kind == "" || kind == "xls" {
		return false
	}
	if oneOf(kind, "xlsx", "csv") && size > maxInlineTableParseBytes {
		return false
	}
	return true
}

type documentSegment struct {
	Ordinal   int               `json:"ordinal"`
	SourceID  string            `json:"sourceId"`
	Page      *int              `json:"page,omitempty"`
	LineStart *int              `json:"lineStart,omitempty"`
	LineEnd   *int              `json:"lineEnd,omitempty"`
	Text      string            `json:"text"`
	Location  *documentLocation `json:"location,omitempty"`
}

type parsedDocument struct {
	pageCount *int
	segments  []documentSegment
}

type documentError string

func (e documentError) Error() string { return string(e) }

const (
	parseInvalidPDF    documentError = "PDF_INVALID"
	parseEncrypted     documentError = "PDF_ENCRYPTED"
	parseNoPDFText     documentError = "PDF_NO_TEXT"
	parseInvalidText   documentError = "TEXT_INVALID_UTF8"
	parseEmptyText     documentError = "TEXT_EMPTY"
	parseTooLarge      documentError = "DOCUMENT_LIMIT_EXCEEDED"
	parseTimeout       documentError = "PARSE_TIMEOUT"
	parseStorage       documentError = "DOCUMENT_STORAGE_ERROR"
	parseUnavailable   documentError = "PDF_PARSER_UNAVAILABLE"
	parseInvalidOffice documentError = "OFFICE_INVALID"
	parseInvalidCSV    documentError = "CSV_INVALID"
	parseFailed        documentError = "PARSE_FAILED"
)

func parseDocument(ctx context.Context, kind string, input io.Reader) (parsedDocument, error) {
	if kind == "pdf" {
		return parsePDF(ctx, input)
	}
	if oneOf(kind, "docx", "pptx", "xlsx", "csv") {
		return parseStructuredDocument(ctx, kind, input)
	}
	var result parsedDocument
	data, err := io.ReadAll(io.LimitReader(input, maxDocumentTextBytes+1))
	if err != nil {
		return result, parseStorage
	}
	if len(data) > maxDocumentTextBytes {
		return result, parseTooLarge
	}
	if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return result, parseInvalidText
	}
	text := strings.TrimPrefix(string(data), "\ufeff")
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
	rest := text
	firstLine := 1
	paragraphEnd := 0
	for line := 1; len(rest) != 0; line++ {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		value, next, _ := strings.Cut(rest, "\n")
		if strings.TrimSpace(value) == "" {
			if err := result.appendSegments(text[:paragraphEnd], nil, firstLine); err != nil {
				return result, err
			}
			text = next
			firstLine = line + 1
			paragraphEnd = 0
		} else {
			paragraphEnd = len(text) - len(rest) + len(value)
		}
		rest = next
	}
	if err := result.appendSegments(text[:paragraphEnd], nil, firstLine); err != nil {
		return result, err
	}
	if len(result.segments) == 0 {
		return result, parseEmptyText
	}
	return result, nil
}

func (d *parsedDocument) appendSegments(text string, page *int, firstLine int) error {
	line := firstLine
	for part := 1; len(text) > 0; part++ {
		if len(d.segments) == maxDocumentSegments {
			return parseTooLarge
		}
		end := min(len(text), segmentBytes)
		for end < len(text) && !utf8.RuneStart(text[end]) {
			end--
		}
		chunk := text[:end]
		item := documentSegment{Ordinal: len(d.segments) + 1, Page: page, Text: chunk}
		if page == nil {
			lastLine := line + strings.Count(chunk, "\n")
			endLine := lastLine
			if strings.HasSuffix(chunk, "\n") {
				endLine--
			}
			item.SourceID = fmt.Sprintf("l%d-%d", firstLine, part)
			startLine := line
			item.LineStart, item.LineEnd = &startLine, &endLine
			line = lastLine
		}
		d.segments = append(d.segments, item)
		text = text[end:]
	}
	return nil
}

var (
	pdfEncrypted = regexp.MustCompile(`(?m)^Encrypted:\s+yes\b`)
	pdfPages     = regexp.MustCompile(`(?m)^Pages:[ \t]+([0-9]+)$`)
)

type cappedPDFOutput struct {
	buffer   bytes.Buffer
	limit    int
	overflow bool
}

func (b *cappedPDFOutput) Write(p []byte) (int, error) {
	if len(p) > b.limit-b.buffer.Len() {
		b.overflow = true
		return 0, parseTooLarge
	}
	return b.buffer.Write(p)
}

func runPDFTool(ctx context.Context, limit int, tool string, args ...string) (string, error) {
	output := cappedPDFOutput{limit: limit}
	diagnostic := cappedPDFOutput{limit: 64 << 10}
	cmd := exec.CommandContext(ctx, tool, args...)
	cmd.Env = []string{"LC_ALL=C"}
	cmd.Stdout, cmd.Stderr = &output, &diagnostic
	err := cmd.Run()
	switch {
	case ctx.Err() != nil:
		return "", ctx.Err()
	case errors.Is(err, exec.ErrNotFound):
		return "", parseUnavailable
	case strings.Contains(diagnostic.buffer.String(), "Incorrect password"):
		return "", parseEncrypted
	case output.overflow:
		return "", parseTooLarge
	case err != nil:
		return "", parseInvalidPDF
	}
	return output.buffer.String(), nil
}

func parsePDF(ctx context.Context, input io.Reader) (parsedDocument, error) {
	var result parsedDocument
	file, err := os.CreateTemp("", "agent-document-*.pdf")
	if err != nil {
		return result, err
	}
	defer os.Remove(file.Name())
	written, err := io.Copy(file, io.LimitReader(input, maxFileBytes+1))
	closeErr := file.Close()
	if err != nil || closeErr != nil {
		return result, parseStorage
	}
	if written > maxFileBytes {
		return result, parseTooLarge
	}
	info, err := runPDFTool(ctx, 1<<20, "pdfinfo", file.Name())
	if err != nil {
		return result, err
	}
	if pdfEncrypted.MatchString(info) {
		return result, parseEncrypted
	}
	match := pdfPages.FindStringSubmatch(info)
	if match == nil {
		return result, parseInvalidPDF
	}
	pages, err := strconv.Atoi(match[1])
	if err != nil || pages > maxDocumentPages {
		return result, parseTooLarge
	}
	if pages < 1 {
		return result, parseInvalidPDF
	}
	text, err := runPDFTool(ctx, maxDocumentTextBytes, "pdftotext", "-enc", "UTF-8", "-eol", "unix", file.Name(), "-")
	if err != nil {
		return result, err
	}
	pageTexts := strings.SplitN(text, "\f", pages+1)
	if len(pageTexts) != pages+1 || pageTexts[pages] != "" || !utf8.ValidString(text) || strings.ContainsRune(text, 0) {
		return result, parseInvalidPDF
	}
	result.pageCount = &pages
	for index, text := range pageTexts[:pages] {
		page := index + 1
		start := len(result.segments)
		for paragraph := range strings.SplitSeq(text, "\n\n") {
			if err := ctx.Err(); err != nil {
				return result, err
			}
			if err := result.appendSegments(strings.TrimSpace(paragraph), &page, 0); err != nil {
				return result, err
			}
		}
		for part := range result.segments[start:] {
			result.segments[start+part].SourceID = fmt.Sprintf("p%d-%d", page, part+1)
		}
	}
	if len(result.segments) == 0 {
		return result, parseNoPDFText
	}
	return result, nil
}
