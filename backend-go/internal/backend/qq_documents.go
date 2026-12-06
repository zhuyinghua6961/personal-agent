package backend

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"personal-agent/backend-go/internal/im"
	"personal-agent/backend-go/internal/qqbot"
)

type qqDocument struct {
	kind     string
	segments []documentSegment
}

func (s *Service) qqDocuments(ctx context.Context, id string, source im.Input) ([]qqDocument, []intentAttachment, []string) {
	read := s.qqMediaReader
	if read == nil {
		read = qqbot.ReadMedia
	}
	docs := make([]qqDocument, len(source.Attachments))
	files := make([]intentAttachment, len(docs))
	var evidence []string
	for index, file := range source.Attachments {
		start := time.Now()
		key := fmt.Sprintf("attachment:%d", index+1)
		label := fmt.Sprintf("附件 %d", index+1)
		if file.MIME == "voice" {
			files[index] = intentAttachment{ID: index + 1, Name: label, Kind: "voice"}
			data, mime, err := read(ctx, file.URL, maxASRAudio)
			code := "ASR_SOURCE_UNAVAILABLE"
			if err == nil && oneOf(mime, "audio/wave", "audio/wav", "audio/x-wav") {
				result := s.runtime.builtinASR(ctx, id, data)
				code = result.ErrorCode
				if result.Text != "" {
					evidence = append(evidence, label+" 语音转写\n"+qqClip(result.Text, 2500))
				}
			}
			qqStep(source, key, "asr", builtinProvider, "", code, label, start)
			if code != "" {
				evidence = append(evidence, label+"语音转写失败。")
			}
			continue
		}
		kind := documentKind(file.Name, file.MIME)
		files[index] = intentAttachment{ID: index + 1, Name: qqClip(file.Name, 128), Kind: kind}
		if kind == "" {
			qqStep(source, key, "document", "", "", "QQ_UNSUPPORTED_FILE", label, start)
			evidence = append(evidence, label+"格式暂不支持。")
			continue
		}
		data, _, err := read(ctx, file.URL, 8<<20)
		if err != nil {
			qqStep(source, key, "document", "", "", "QQ_MEDIA_UNAVAILABLE", label, start)
			evidence = append(evidence, label+"无法下载。")
			continue
		}
		document, err := parseDocument(ctx, kind, bytes.NewReader(data))
		if err == parseNoPDFText {
			var text string
			text, err = s.qqScannedPDF(ctx, id, data)
			if err == nil {
				evidence = append(evidence, label+" PDF OCR\n"+text)
			}
			code := ""
			if err != nil {
				code = "OCR_PDF_UNAVAILABLE"
				evidence = append(evidence, label+"的扫描页无法识别。")
			}
			qqStep(source, key, "ocr", builtinProvider, "", code, label, start)
			continue
		}
		if err != nil {
			qqStep(source, key, "document", "", "", "QQ_DOCUMENT_INVALID", label, start)
			evidence = append(evidence, label+"无法解析。")
			continue
		}
		docs[index] = qqDocument{kind, document.segments}
		files[index].Tables = qqTableRanges(document.segments)
		if document.pageCount != nil {
			files[index].Pages = *document.pageCount
		}
		var excerpt strings.Builder
		for _, segment := range document.segments {
			excerpt.WriteString(segment.Text + "\n")
			if excerpt.Len() >= 5000 {
				break
			}
		}
		evidence = append(evidence, label+" "+qqClip(file.Name, 128)+"（节选）\n"+qqClip(excerpt.String(), 2200))
		qqStep(source, key, "document", "", "", "", fmt.Sprintf("%s，%d 个段落", label, len(document.segments)), start)
	}
	return docs, files, evidence
}

func qqTableRanges(segments []documentSegment) []intentTable {
	var tables []intentTable
	indexes := make(map[string]int)
	for _, segment := range segments {
		location := segment.Location
		if location == nil || location.Row == 0 {
			continue
		}
		index, ok := indexes[location.Sheet]
		if !ok {
			if len(tables) == 8 {
				continue
			}
			index = len(tables)
			indexes[location.Sheet] = index
			table := intentTable{Sheet: location.Sheet, First: location.Row, Last: location.Row, Header: []string{}}
			for _, cell := range location.Cells[:min(16, len(location.Cells))] {
				table.Header = append(table.Header, cell.Column+"="+qqClip(cell.Value, 64))
			}
			tables = append(tables, table)
		}
		tables[index].Last = max(tables[index].Last, location.Row)
	}
	return tables
}

func qqLoadTable(docs []qqDocument, selected tableRange) ([]tableRow, error) {
	if selected.File < 1 || selected.File > len(docs) || selected.Start < 1 ||
		selected.End < selected.Start || selected.End-selected.Start >= 20000 || len(selected.Sheet) > 128 {
		return nil, errToolInput
	}
	doc := docs[selected.File-1]
	if !oneOf(doc.kind, "xlsx", "csv") || (doc.kind == "xlsx") != (selected.Sheet != "") {
		return nil, errToolInput
	}
	var rows []tableRow
	for _, segment := range doc.segments {
		l := segment.Location
		if l != nil && !l.Header && l.Sheet == selected.Sheet && l.Row >= selected.Start && l.Row <= selected.End {
			rows = append(rows, tableRow{segment, fmt.Sprintf("附件 %d，第 %d 行", selected.File, l.Row)})
		}
	}
	if len(rows) == 0 {
		return nil, &toolError{"TOOL_RANGE_EMPTY", "指定范围没有数据。"}
	}
	return rows, nil
}

func (s *Service) qqScannedPDF(ctx context.Context, id string, data []byte) (string, error) {
	file, err := os.CreateTemp("", "qq-ocr-*.pdf")
	if err != nil {
		return "", err
	}
	defer os.Remove(file.Name())
	_, writeErr := file.Write(data)
	if closeErr := file.Close(); writeErr != nil || closeErr != nil {
		return "", errors.Join(writeErr, closeErr)
	}
	info, err := runPDFTool(ctx, 1<<20, "pdfinfo", file.Name())
	if err != nil {
		return "", err
	}
	match := pdfPages.FindStringSubmatch(info)
	if match == nil {
		return "", parseInvalidPDF
	}
	pages, _ := strconv.Atoi(match[1])
	var output strings.Builder
	for page := 1; page <= min(pages, 3); page++ {
		n := strconv.Itoa(page)
		image, err := runPDFTool(ctx, maxOCRImage, "pdftoppm", "-f", n, "-l", n, "-scale-to", "1800", "-singlefile", "-jpeg", file.Name())
		if err != nil {
			return "", err
		}
		text, code := s.qqOCR(ctx, id, []byte(image), "image/jpeg")
		if code != "" && text == "" {
			return "", errors.New(code)
		}
		fmt.Fprintf(&output, "第 %d 页\n%s\n", page, qqClip(text, 800))
	}
	if pages > 3 {
		output.WriteString("仅识别前 3 页。")
	}
	return output.String(), nil
}
