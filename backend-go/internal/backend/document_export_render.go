package backend

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/xuri/excelize/v2"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	tableast "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/text"

	"personal-agent/backend-go/internal/timeouts"
)

const maxReportBytes = 256 << 10

// Workbook limits mirrored by the TypeScript output contract
// (agent-runtime/src/output-deliverables.ts).
const (
	maxWorkbookSheets    = 8
	maxWorkbookColumns   = 16384
	maxWorkbookCells     = 50000
	maxWorkbookCellRunes = 32767
	minWorkbookDateYear  = 1900
	maxWorkbookDateYear  = 9999
)

var reportMarkdown = goldmark.New(goldmark.WithExtensions(extension.GFM))
var exportInvalidContent = problem(422, "EXPORT_INVALID_CONTENT", "报告含无法导出的内容，或表格数据格式不正确。")

func reportHTML(body string) ([]byte, error) {
	if len(body) > maxReportBytes {
		return nil, exportTooLarge
	}
	if !utf8.ValidString(body) || strings.ContainsRune(body, 0) || strings.TrimSpace(body) == "" {
		return nil, exportInvalidContent
	}
	data := []byte(body)
	root := reportMarkdown.Parser().Parse(text.NewReader(data))
	var relativeLinks []*ast.Link
	err := ast.Walk(root, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		switch item := node.(type) {
		case *ast.RawHTML, *ast.HTMLBlock, *ast.Image:
			return ast.WalkStop, exportInvalidContent
		case *ast.AutoLink:
			if normalizeWebURL(string(item.URL(data))) == "" {
				return ast.WalkStop, exportInvalidContent
			}
		case *ast.Link:
			destination := string(item.Destination)
			if strings.HasPrefix(destination, "/?") && !strings.ContainsAny(destination, "\\\r\n") {
				relativeLinks = append(relativeLinks, item)
			} else if normalizeWebURL(destination) == "" {
				return ast.WalkStop, exportInvalidContent
			}
		}
		return ast.WalkContinue, nil
	})
	if err != nil {
		return nil, err
	}
	for _, link := range relativeLinks {
		parent := link.Parent()
		for link.FirstChild() != nil {
			child := link.FirstChild()
			link.RemoveChild(link, child)
			parent.InsertBefore(parent, link, child)
		}
		parent.RemoveChild(parent, link)
	}
	var html bytes.Buffer
	err = reportMarkdown.Renderer().Render(&html, data, root)
	return html.Bytes(), err
}

func renderExport(ctx context.Context, db database, storage *objectStorage, t *turn, body string) ([]byte, error) {
	format := t.exportPlan.Format
	if format == "xlsx" {
		if t.exportFromAnswer || t.exportPlan.SourceMessageID != "" {
			return renderAnswerWorkbook(body)
		}
		return renderWorkbook(ctx, db, storage, t)
	}
	html, err := reportHTML(body)
	if err != nil {
		return nil, err
	}
	if format == "markdown" {
		return []byte(body + "\n"), nil
	}
	result, err := requestDocumentRender(ctx, format, bytes.NewReader(html), maxExportBytes)
	if err != nil {
		return nil, err
	}
	if !bytes.HasPrefix(result, []byte(map[string]string{"docx": "PK\x03\x04", "pdf": "%PDF-"}[format])) {
		return nil, exportFailed
	}
	return result, nil
}

func requestDocumentRender(ctx context.Context, format string, data io.Reader, limit int64) ([]byte, error) {
	path := os.Getenv("DOCUMENT_RENDER_SOCKET")
	if path == "" {
		return nil, exportFailed
	}
	client, closeIdle := newUnixHTTPClient(path)
	defer closeIdle()
	wait, cancel, deadline := timeouts.Downstream(ctx, timeouts.Current().Standard)
	defer cancel()
	req, err := http.NewRequestWithContext(wait, http.MethodPost, "http://renderer/"+format, data)
	if err != nil {
		return nil, err
	}
	timeouts.SetDeadline(req, deadline)
	requestID, _ := ctx.Value(turnRequestKey{}).(string)
	req.Header.Set("X-Request-Id", requestID)
	response, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusGatewayTimeout {
		return nil, exportRenderTimeout
	}
	if response.StatusCode != http.StatusOK {
		return nil, exportFailed
	}
	result, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(result)) > limit {
		return nil, exportTooLarge
	}
	return result, nil
}

type workbookSpec struct {
	Title  string
	Sheets []struct {
		Name    string
		Headers []string
		Rows    [][]json.RawMessage
	}
}

func renderAnswerWorkbook(body string) ([]byte, error) {
	if len(body) > maxReportBytes {
		return nil, exportTooLarge
	}
	data := []byte(body)
	root := reportMarkdown.Parser().Parse(text.NewReader(data))
	book := excelize.NewFile()
	defer book.Close()
	count, cells := 0, 0
	for node := root.FirstChild(); node != nil; node = node.NextSibling() {
		if _, ok := node.(*tableast.Table); !ok {
			continue
		}
		if count >= maxWorkbookSheets-1 {
			return nil, exportTooLarge
		}
		sheet := fmt.Sprintf("表格 %d", count+1)
		if err := initExportSheet(book, count, sheet); err != nil {
			return nil, err
		}
		row := 1
		for line := node.FirstChild(); line != nil; line = line.NextSibling() {
			col := 1
			for cell := line.FirstChild(); cell != nil; cell = cell.NextSibling() {
				cells++
				if cells > maxWorkbookCells || col > maxWorkbookColumns {
					return nil, exportTooLarge
				}
				value := string(cell.Text(data))
				_ = ast.Walk(cell, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
					if link, ok := node.(*ast.Link); ok && entering && normalizeWebURL(string(link.Destination)) != "" {
						value += " (" + string(link.Destination) + ")"
					}
					return ast.WalkContinue, nil
				})
				if err := writeSheetText(book, sheet, col, row, value); err != nil {
					return nil, err
				}
				col++
			}
			row++
		}
		count++
	}
	const sourceSheet = "报告原文"
	if err := initExportSheet(book, count, sourceSheet); err != nil {
		return nil, err
	}
	for index, line := range strings.Split(body, "\n") {
		if cells+index >= maxWorkbookCells {
			return nil, exportTooLarge
		}
		if err := writeSheetText(book, sourceSheet, 1, index+1, line); err != nil {
			return nil, err
		}
	}
	return workbookBytes(book)
}

func renderWorkbook(ctx context.Context, db database, storage *objectStorage, t *turn) ([]byte, error) {
	var selected []string
	if t.exportPlan != nil && t.exportPlan.TableFileID != "" {
		selected = []string{t.exportPlan.TableFileID}
	}
	files, err := conversationAttachments(ctx, db, t.conversationID, t.TurnID, selected)
	if err != nil {
		return nil, err
	}
	file, err := exportTableAttachment(files, t.exportPlan)
	if err != nil {
		return nil, err
	}
	book := excelize.NewFile()
	defer book.Close()
	if file != nil {
		err = copyExportTable(ctx, storage, book, *file, t.exportPlan.Table)
		if err == nil && t.exportPlan.Table != nil && t.exportPlan.workbook != "" {
			err = writeWorkbookSpec(book, t.exportPlan.workbook, true)
		}
	} else if len(files) > 0 {
		return nil, exportSourceUnavailable
	} else {
		err = writeWorkbookSpec(book, t.exportPlan.workbook, false)
	}
	if err != nil {
		return nil, err
	}
	return workbookBytes(book)
}

func workbookBytes(book *excelize.File) ([]byte, error) {
	buffer, err := book.WriteToBuffer()
	if err != nil {
		return nil, err
	}
	if buffer.Len() > maxExportBytes {
		return nil, exportTooLarge
	}
	return buffer.Bytes(), nil
}

func writeWorkbookSpec(book *excelize.File, raw string, appendReconciliation bool) error {
	var spec workbookSpec
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&spec) != nil || decoder.Decode(new(any)) != io.EOF || len(spec.Sheets) < 1 || len(spec.Sheets) > maxWorkbookSheets {
		return exportInvalidContent
	}
	format := "yyyy-mm-dd"
	dateStyle, err := book.NewStyle(&excelize.Style{CustomNumFmt: &format})
	if err != nil {
		return err
	}
	count, firstIndex := 0, 0
	var names []string
	if appendReconciliation {
		if len(spec.Sheets) != 1 || len(spec.Sheets[0].Rows) == 0 {
			return exportInvalidContent
		}
		names = book.GetSheetList()
		firstIndex = len(names)
		name := "核对结果"
		for index := 2; slices.Contains(names, name); index++ {
			name = fmt.Sprintf("核对结果 %d", index)
		}
		spec.Sheets[0].Name = name
	}
	for index, sheet := range spec.Sheets {
		name := strings.TrimSpace(sheet.Name)
		if name == "" || slices.ContainsFunc(names, func(other string) bool { return strings.EqualFold(name, other) }) || len(sheet.Headers) == 0 || len(sheet.Headers) > maxWorkbookColumns {
			return exportInvalidContent
		}
		names = append(names, name)
		if err := initExportSheet(book, firstIndex+index, name); err != nil {
			return exportInvalidContent
		}
		if count+len(sheet.Headers)*(len(sheet.Rows)+1) > maxWorkbookCells {
			return exportTooLarge
		}
		count += len(sheet.Headers) * (len(sheet.Rows) + 1)
		for col, header := range sheet.Headers {
			if err := writeSheetText(book, name, col+1, 1, header); err != nil {
				return err
			}
		}
		for i, row := range sheet.Rows {
			if len(row) != len(sheet.Headers) {
				return exportInvalidContent
			}
			for j, raw := range row {
				cell, _ := excelize.CoordinatesToCellName(j+1, i+2)
				if err := writeWorkbookCell(book, name, cell, raw, dateStyle); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func initExportSheet(book *excelize.File, index int, name string) error {
	if index == 0 {
		if name != "Sheet1" {
			if err := book.SetSheetName("Sheet1", name); err != nil {
				return err
			}
		}
	} else if _, err := book.NewSheet(name); err != nil {
		return err
	}
	if err := book.SetColWidth(name, "A", "L", 18); err != nil {
		return err
	}
	return book.SetPanes(name, &excelize.Panes{Freeze: true, YSplit: 1, TopLeftCell: "A2", ActivePane: "bottomLeft"})
}

func writeSheetText(book *excelize.File, sheet string, col, row int, value string) error {
	if !utf8.ValidString(value) || utf8.RuneCountInString(value) > maxWorkbookCellRunes || strings.ContainsRune(value, 0) {
		return exportInvalidContent
	}
	cell, err := excelize.CoordinatesToCellName(col, row)
	if err != nil {
		return exportInvalidContent
	}
	return book.SetCellStr(sheet, cell, value)
}

func writeWorkbookCell(book *excelize.File, sheet, cell string, raw json.RawMessage, dateStyle int) error {
	if string(raw) == "null" {
		return nil
	}
	var value map[string]json.RawMessage
	if json.Unmarshal(raw, &value) != nil || len(value) != 1 {
		return exportInvalidContent
	}
	for key, token := range value {
		if string(token) == "null" {
			return exportInvalidContent
		}
		switch key {
		case "text":
			var contents string
			if json.Unmarshal(token, &contents) != nil {
				return exportInvalidContent
			}
			col, row, _ := excelize.CellNameToCoordinates(cell)
			return writeSheetText(book, sheet, col, row, contents)
		case "number":
			var number float64
			digits, _, _ := strings.Cut(strings.ToLower(string(token)), "e")
			digits = strings.Trim(strings.ReplaceAll(strings.TrimPrefix(strings.TrimSpace(digits), "-"), ".", ""), "0")
			if json.Unmarshal(token, &number) != nil || math.IsInf(number, 0) || math.IsNaN(number) || len(digits) > 15 ||
				number != 0 && math.Abs(number) < 2.2250738585072014e-308 {
				return exportInvalidContent
			}
			return book.SetCellFloat(sheet, cell, number, -1, 64)
		case "boolean":
			var boolean bool
			if json.Unmarshal(token, &boolean) != nil {
				return exportInvalidContent
			}
			return book.SetCellBool(sheet, cell, boolean)
		case "date":
			var date string
			if json.Unmarshal(token, &date) != nil {
				return exportInvalidContent
			}
			parsed, err := time.Parse(time.DateOnly, date)
			if err != nil || parsed.Year() < minWorkbookDateYear || parsed.Year() > maxWorkbookDateYear {
				return exportInvalidContent
			}
			if err := book.SetCellValue(sheet, cell, parsed); err != nil {
				return err
			}
			return book.SetCellStyle(sheet, cell, cell, dateStyle)
		}
	}
	return exportInvalidContent
}

func exportTableAttachment(files []turnAttachment, plan *documentExport) (*turnAttachment, error) {
	if plan.Table != nil {
		if plan.TableFileID != "" {
			for _, file := range files {
				if file.id == plan.TableFileID && oneOf(documentKind(file.name, file.mime), "xlsx", "csv") {
					return &file, nil
				}
			}
			return nil, exportSourceUnavailable
		}
		if plan.Table.Attachment <= 0 || plan.Table.Attachment > len(files) {
			return nil, exportSourceUnavailable
		}
		file := files[plan.Table.Attachment-1]
		if !oneOf(documentKind(file.name, file.mime), "xlsx", "csv") {
			return nil, exportSourceUnavailable
		}
		return &file, nil
	}
	var selected *turnAttachment
	for _, file := range files {
		if oneOf(documentKind(file.name, file.mime), "xlsx", "csv") {
			if selected != nil {
				return nil, problem(422, "EXPORT_SELECT_TABLE", "请指定要导出的 Excel 或 CSV 来源。")
			}
			selected = &file
		}
	}
	return selected, nil
}

func (r exportTableRange) columns(available int) (first, last int) {
	if r.FirstColumn == 0 {
		return 1, available
	}
	return r.FirstColumn, r.LastColumn
}

func copyExportTable(ctx context.Context, storage *objectStorage, book *excelize.File, file turnAttachment, selection *exportTableRange) error {
	if storage == nil {
		return storageUnavailable
	}
	bounds := exportTableRange{}
	if selection != nil {
		bounds = *selection
	}
	body, info, _, err := storage.openFile(ctx, file.key)
	if err != nil {
		return storageUnavailable
	}
	defer body.Close()
	if info.Size > maxExportBytes {
		return exportTooLarge
	}
	reader := io.LimitReader(body, maxExportBytes+1)
	if documentKind(file.name, file.mime) == "csv" {
		if bounds.Sheet != "" && bounds.Sheet != "Sheet1" {
			return exportSourceUnavailable
		}
		return copyExportCSV(ctx, book, reader, bounds)
	}
	source, err := excelize.OpenReader(reader, excelize.Options{UnzipSizeLimit: 48 << 20, UnzipXMLSizeLimit: 16 << 20, RawCellValue: true})
	if err != nil {
		return exportInvalidContent
	}
	defer source.Close()
	sheets := source.GetSheetList()
	if bounds.Sheet != "" {
		if !slices.Contains(sheets, bounds.Sheet) {
			return exportSourceUnavailable
		}
		sheets = []string{bounds.Sheet}
	}
	if len(sheets) == 0 {
		return exportInvalidContent
	}
	if len(sheets) > maxWorkbookSheets {
		return exportTooLarge
	}
	properties, err := source.GetWorkbookProps()
	if err != nil {
		return err
	}
	if err := book.SetWorkbookProps(&excelize.WorkbookPropsOptions{Date1904: properties.Date1904}); err != nil {
		return err
	}
	count := 0
	for index, sheet := range sheets {
		if err := initExportSheet(book, index, sheet); err != nil {
			return err
		}
		if err := copyWorkbookRows(ctx, source, book, sheet, bounds, &count); err != nil {
			return err
		}
	}
	return nil
}

func copyExportCSV(ctx context.Context, book *excelize.File, source io.Reader, bounds exportTableRange) error {
	reader := csv.NewReader(source)
	reader.FieldsPerRecord = -1
	if err := initExportSheet(book, 0, "Sheet1"); err != nil {
		return err
	}
	count, outRow, lastWidth := 0, 0, 0
	for row := 1; ; row++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		record, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return exportInvalidContent
		}
		if row < bounds.FirstRow {
			continue
		}
		outRow++
		lastWidth = max(lastWidth, len(record))
		first, last := bounds.columns(len(record))
		count += max(0, last-first+1)
		if count > maxWorkbookCells || outRow > maxWorkbookCells {
			return exportTooLarge
		}
		for col := first; col <= min(last, len(record)); col++ {
			value := record[col-1]
			if row == 1 && col == 1 {
				value = strings.TrimPrefix(value, "\ufeff")
			}
			if err := writeSheetText(book, "Sheet1", col-first+1, outRow, value); err != nil {
				return err
			}
		}
		if row == bounds.LastRow {
			break
		}
	}
	return verifyExportRange(bounds, outRow, lastWidth)
}

func verifyExportRange(bounds exportTableRange, rowCount, width int) error {
	if rowCount == 0 || bounds.LastRow > 0 && rowCount != bounds.LastRow-bounds.FirstRow+1 || bounds.LastColumn > width {
		return problem(422, "EXPORT_INVALID_RANGE", "选定范围超出来源数据，请检查工作表和行列。")
	}
	return nil
}

func copyWorkbookRows(ctx context.Context, source, book *excelize.File, sheet string, bounds exportTableRange, count *int) error {
	rows, err := source.Rows(sheet)
	if err != nil {
		return exportInvalidContent
	}
	defer rows.Close()
	outRow, lastWidth := 0, 0
	styles := map[int]int{0: 0}
	for row := 1; rows.Next(); row++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		if row < bounds.FirstRow {
			continue
		}
		values, err := rows.Columns(excelize.Options{RawCellValue: true})
		if err != nil {
			return exportInvalidContent
		}
		outRow++
		lastWidth = max(lastWidth, len(values))
		first, last := bounds.columns(len(values))
		*count += max(0, last-first+1)
		if *count > maxWorkbookCells || outRow > maxWorkbookCells {
			return exportTooLarge
		}
		for col := first; col <= min(last, len(values)); col++ {
			from, _ := excelize.CoordinatesToCellName(col, row)
			to, _ := excelize.CoordinatesToCellName(col-first+1, outRow)
			if err := copyWorkbookCell(source, book, sheet, from, to, values[col-1], styles); err != nil {
				return err
			}
		}
		if row == bounds.LastRow {
			break
		}
	}
	if err := rows.Error(); err != nil {
		return err
	}
	if bounds.FirstRow == 0 && bounds.FirstColumn == 0 && outRow == 0 {
		return nil
	}
	return verifyExportRange(bounds, outRow, lastWidth)
}

func copyWorkbookCell(source, book *excelize.File, sheet, from, to, value string, styles map[int]int) error {
	formula, err := source.GetCellFormula(sheet, from)
	if err != nil || formula != "" && value == "" {
		return exportInvalidContent
	}
	if value == "" {
		return nil
	}
	kind, err := source.GetCellType(sheet, from)
	if err != nil {
		return err
	}
	switch kind {
	case excelize.CellTypeBool:
		return book.SetCellBool(sheet, to, value == "1" || value == "true")
	case excelize.CellTypeNumber, excelize.CellTypeUnset:
		if number, err := strconv.ParseFloat(value, 64); err != nil || math.IsInf(number, 0) || math.IsNaN(number) {
			return exportInvalidContent
		}
		if err := book.SetCellDefault(sheet, to, value); err != nil {
			return err
		}
		styleID, err := source.GetCellStyle(sheet, from)
		if err != nil {
			return err
		}
		target, exists := styles[styleID]
		if !exists {
			style, err := source.GetStyle(styleID)
			if err != nil {
				return err
			}
			if style.NumFmt != 0 || style.CustomNumFmt != nil {
				target, err = book.NewStyle(&excelize.Style{NumFmt: style.NumFmt, CustomNumFmt: style.CustomNumFmt})
				if err != nil {
					return err
				}
			}
			styles[styleID] = target
		}
		if target == 0 {
			return nil
		}
		return book.SetCellStyle(sheet, to, to, target)
	case excelize.CellTypeDate:
		date, err := time.Parse(time.RFC3339Nano, value)
		if err != nil {
			date, err = time.Parse(time.DateOnly, value)
		}
		if err != nil {
			return exportInvalidContent
		}
		return book.SetCellValue(sheet, to, date)
	case excelize.CellTypeError:
		return exportInvalidContent
	default:
		col, row, _ := excelize.CellNameToCoordinates(to)
		return writeSheetText(book, sheet, col, row, value)
	}
}
