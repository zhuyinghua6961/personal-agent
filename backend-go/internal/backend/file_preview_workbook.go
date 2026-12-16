package backend

import (
	"context"
	"errors"
	"io"
	"log"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/xuri/excelize/v2"

	"personal-agent/backend-go/internal/timeouts"
)

const (
	previewWorkbookRows    = 40
	previewWorkbookColumns = 12
	maxWorkbookWindowBytes = 1 << 20
)

var workbookPreviewSlots = make(chan struct{}, 2)

type workbookPreview struct {
	Sheets  []string     `json:"sheets"`
	Sheet   string       `json:"sheet"`
	Row     int          `json:"row"`
	Column  int          `json:"column"`
	Values  [][]string   `json:"values"`
	HasRows bool         `json:"hasRows"`
	Columns int          `json:"columns"`
	Cell    *previewCell `json:"cell,omitempty"`
}

type previewCell struct {
	Formula string `json:"formula,omitempty"`
	Cached  bool   `json:"cached"`
}

func (s *Service) getFilePreviewWorkbook(r *request) error {
	file, err := s.ownedConversationFile(r)
	if err != nil {
		return err
	}
	if documentKind(file.Name, file.ContentType) != "xlsx" {
		return previewUnsupported
	}
	if file.Size > maxInlineTableParseBytes {
		return previewTooLarge
	}
	if s.storage == nil {
		return storageUnavailable
	}
	query := r.URL.Query()
	row, rowErr := strconv.Atoi(query.Get("row"))
	column, colErr := strconv.Atoi(query.Get("column"))
	sheet := query.Get("sheet")
	cell := query.Get("cell")
	cellColumn, cellRow, cellErr := excelize.CellNameToCoordinates(cell)
	if rowErr != nil || colErr != nil || row < 1 || row > excelize.TotalRows ||
		column < 1 || column > excelize.MaxColumns || len(sheet) > 124 ||
		(cell != "" && (cellErr != nil || cellRow < row || cellRow >= row+previewWorkbookRows ||
			cellColumn < column || cellColumn >= column+previewWorkbookColumns)) {
		return invalid("请选择有效的工作表位置。")
	}

	select {
	case workbookPreviewSlots <- struct{}{}:
		defer func() { <-workbookPreviewSlots }()
	default:
		return previewBusy
	}
	started := time.Now()
	ctx, cancel := context.WithTimeout(r.Context(), timeouts.Current().Standard)
	defer cancel()
	body, info, _, err := s.storage.openFile(ctx, file.key)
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
	result, err := readWorkbookPreview(ctx, io.LimitReader(body, file.Size), sheet, row, column, cell)
	if err != nil {
		failure := previewFailed
		switch {
		case ctx.Err() != nil:
			failure = previewTimeout
		case errors.Is(err, previewTooLarge):
			failure = previewTooLarge
		case errors.Is(err, previewUnsupported):
			failure = previewUnsupported
		}
		log.Printf("file request_id=%s stage=preview-workbook elapsed_ms=%d code=%s", r.id, time.Since(started).Milliseconds(), failure.Code)
		return failure
	}
	controller := http.NewResponseController(r.ResponseWriter)
	deadline, _ := ctx.Deadline()
	_ = controller.SetWriteDeadline(deadline)
	defer controller.SetWriteDeadline(time.Time{})
	return r.json(http.StatusOK, result)
}

func readWorkbookPreview(ctx context.Context, input io.Reader, sheet string, row, column int, cell string) (workbookPreview, error) {
	result := workbookPreview{Row: row, Column: column, Values: [][]string{}, Sheets: []string{}}
	book, err := excelize.OpenReader(input, excelize.Options{UnzipSizeLimit: 48 << 20, UnzipXMLSizeLimit: 16 << 20})
	if err != nil {
		return result, err
	}
	defer book.Close()
	for _, name := range book.GetSheetList() {
		visible, err := book.GetSheetVisible(name)
		if err != nil {
			return result, err
		}
		if visible {
			result.Sheets = append(result.Sheets, name)
		}
	}
	if len(result.Sheets) == 0 {
		return result, previewUnsupported
	}
	if sheet == "" {
		sheet = result.Sheets[0]
	}
	if !slices.Contains(result.Sheets, sheet) {
		return result, previewUnsupported
	}
	result.Sheet = sheet
	result.Columns = max(1, column)
	dimension, err := book.GetSheetDimension(sheet)
	if err != nil {
		return result, err
	}
	endCell := dimension[strings.LastIndex(dimension, ":")+1:]
	if lastColumn, _, err := excelize.CellNameToCoordinates(endCell); err == nil {
		result.Columns = max(result.Columns, lastColumn)
	}

	rows, err := book.Rows(sheet)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	bytes := 0
	for rowNumber := 1; rows.Next(); rowNumber++ {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		if rowNumber >= row+previewWorkbookRows {
			result.HasRows = true
			break
		}
		if rowNumber < row {
			continue
		}
		values, err := rows.Columns()
		if err != nil {
			return result, err
		}
		result.Columns = max(result.Columns, len(values))
		first := min(column-1, len(values))
		end := min(first+previewWorkbookColumns, len(values))
		window := append([]string{}, values[first:end]...)
		for _, value := range window {
			bytes += len(value)
		}
		if bytes > maxWorkbookWindowBytes {
			return result, previewTooLarge
		}
		result.Values = append(result.Values, window)
	}
	if err := rows.Error(); err != nil {
		return result, err
	}
	if cell != "" {
		formula, err := book.GetCellFormula(sheet, cell)
		if err != nil {
			return result, err
		}
		if formula != "" {
			value, err := book.GetCellValue(sheet, cell, excelize.Options{RawCellValue: true})
			if err != nil {
				return result, err
			}
			result.Cell = &previewCell{Formula: formula, Cached: value != ""}
		}
	}
	return result, nil
}
