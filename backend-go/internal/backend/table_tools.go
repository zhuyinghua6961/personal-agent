package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

const tableAmountRule = "空值、无效数字及缺少保存结果的公式均单独计数并排除。使用文件保存的公式结果，差额以十进制按左减右计算。"
const maxTableResults = 30

type tableRange struct {
	File  int    `json:"file"`
	Sheet string `json:"sheet"`
	Start int    `json:"start"`
	End   int    `json:"end"`
}

type tableFilter struct {
	Column   string `json:"column"`
	Operator string `json:"operator"`
	Value    string `json:"value"`
}

func (f tableFilter) validate(rows []tableRow) error {
	if err := tableColumn(rows, f.Column); err != nil {
		return err
	}
	if !oneOf(f.Operator, "eq", "contains", "gt", "gte", "lt", "lte", "blank") || len(f.Value) > 256 {
		return errToolInput
	}
	return nil
}

type tableRow struct {
	documentSegment
	baseURL string
}

func (r tableRow) cell(column string) (documentCell, bool) {
	var found documentCell
	count := 0
	for _, c := range r.Location.Cells {
		if c.Column == column {
			found = c
			count++
		}
	}
	if count == 0 && r.Location.Sheet != "" && len(column) <= 3 && spreadsheetColumnNumber(column) > 0 && spreadsheetColumnNumber(column) <= 16384 {
		found = documentCell{Column: column, Address: column + strconv.Itoa(r.Location.Row), Type: "blank"}
	}
	return found, count == 1
}

func (r tableRow) cite(c documentCell) string {
	if r.Location.Sheet != "" && c.Address != "" {
		return r.baseURL + "&cell=" + c.Address
	}
	return r.baseURL
}

func loadTableRange(ctx context.Context, db database, t *turn, files []turnAttachment, a tableRange) ([]tableRow, error) {
	if a.File < 1 || a.File > len(files) || a.Start < 1 || a.End < a.Start || a.End > 10000000 || a.End-a.Start >= 20000 || len(a.Sheet) > 128 {
		return nil, errToolInput
	}
	file := files[a.File-1]
	kind := documentKind(file.name, file.mime)
	if !oneOf(kind, "xlsx", "csv") {
		return nil, errToolInput
	}
	if kind == "xlsx" && a.Sheet == "" {
		return nil, errToolClarify
	}
	if kind == "csv" && a.Sheet != "" {
		return nil, errToolInput
	}
	if file.status != "ready" {
		return nil, &toolError{"TOOL_ATTACHMENT_UNAVAILABLE", "表格尚未解析成功，暂时无法执行计算。"}
	}
	rows, err := queryRows(ctx, db, `SELECT `+documentSegmentColumns+` FROM attachment_document_segments s
		JOIN conversation_files f ON f.object_id=s.attachment_id
		WHERE s.attachment_id=$1 AND f.conversation_id=$2 AND NOT f.generated
		AND COALESCE(location->>'sheet','')=$3 AND line_start BETWEEN $4 AND $5
		AND location IS NOT NULL ORDER BY ordinal`, func(row rowScanner) (tableRow, error) {
		s, err := scanDocumentSegment(row)
		return tableRow{s, documentSourceURL(t.conversationID, file.id, s.SourceID)}, err
	}, file.id, t.conversationID, a.Sheet, a.Start, a.End)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, &toolError{"TOOL_RANGE_EMPTY", "指定范围没有数据，请确认工作表与起止行。"}
	}
	data := slices.DeleteFunc(rows, func(row tableRow) bool { return row.Location.Header })
	if len(data) == 0 {
		return nil, &toolError{"TOOL_RANGE_EMPTY", "指定范围只有表头，请指定数据行。"}
	}
	return data, nil
}

func tableColumn(rows []tableRow, column string) error {
	if strings.TrimSpace(column) == "" || len(column) > 256 {
		return errToolClarify
	}
	found := false
	for _, r := range rows {
		count := 0
		for _, c := range r.Location.Cells {
			if c.Column == column {
				count++
			}
		}
		if count > 1 {
			return errToolClarify
		}
		found = found || count == 1
	}
	if !found {
		return errToolClarify
	}
	return nil
}

func tableAmount(c documentCell) (*big.Rat, string) {
	if c.Formula != "" && !c.Cached {
		return nil, "missingFormulaResult"
	}
	value := strings.TrimSpace(c.Value)
	if c.Type == "blank" || (value == "" && c.Type != "error") {
		return nil, "blank"
	}
	if !oneOf(c.Type, "text", "number") || len(value) > 64 || !tableDecimalLiteral.MatchString(value) {
		return nil, "invalidNumber"
	}
	v, ok := new(big.Rat).SetString(value)
	if !ok {
		return nil, "invalidNumber"
	}
	return v, ""
}

func tableKey(c documentCell) string {
	if c.Type == "error" || c.Type == "blank" || (c.Formula != "" && !c.Cached) {
		return ""
	}
	return strings.TrimSpace(c.Value)
}

func exactTableAmount(value *big.Rat) string {
	// All operands originated in decimal strings. The reduced denominator contains only 2 and 5.
	denom := new(big.Int).Set(value.Denom())
	var scale int
	for _, factor := range []*big.Int{big.NewInt(2), big.NewInt(5)} {
		count := 0
		for new(big.Int).Rem(denom, factor).Sign() == 0 {
			denom.Quo(denom, factor)
			count++
		}
		scale = max(scale, count)
	}
	return value.FloatString(scale)
}

func toolCell(r tableRow, c documentCell) object {
	return object{"cell": c, "url": r.cite(c)}
}

func runTableTool(ctx context.Context, db database, t *turn, files []turnAttachment, call toolRequest) (object, any, error) {
	return executeTableTool(call, func(a tableRange) ([]tableRow, error) {
		return loadTableRange(ctx, db, t, files, a)
	})
}

func executeTableTool(call toolRequest, load func(tableRange) ([]tableRow, error)) (object, any, error) {
	switch call.Name {
	case "table_read", "table_filter":
		var a struct {
			Range   tableRange   `json:"range"`
			Columns []string     `json:"columns"`
			Filter  *tableFilter `json:"filter"`
		}
		if err := decodeToolArgs(call.Args, &a); err != nil {
			return nil, nil, err
		}
		source := object{"range": a.Range}
		if len(a.Columns) == 0 || len(a.Columns) > 12 || (call.Name == "table_filter") != (a.Filter != nil) {
			return source, nil, errToolInput
		}
		rows, err := load(a.Range)
		if err != nil {
			return source, nil, err
		}
		for _, name := range a.Columns {
			if err := tableColumn(rows, name); err != nil {
				return source, nil, err
			}
		}
		if a.Filter != nil {
			if err := a.Filter.validate(rows); err != nil {
				return source, nil, err
			}
		}
		var output []object
		count, skipped := 0, 0
		for _, row := range rows {
			if a.Filter != nil {
				c, _ := row.cell(a.Filter.Column)
				match, usable := filterTableCell(c, a.Filter.Operator, a.Filter.Value)
				if !usable {
					skipped++
				}
				if !match {
					continue
				}
			}
			count++
			if len(output) >= maxTableResults {
				continue
			}
			cells := make([]object, 0, len(a.Columns))
			for _, name := range a.Columns {
				c, _ := row.cell(name)
				if c.Type == "" {
					c.Column, c.Type = name, "blank"
				}
				cells = append(cells, toolCell(row, c))
			}
			output = append(output, object{"row": row.Location.Row, "cells": cells, "url": row.baseURL})
		}
		return source, object{"count": count, "rows": output, "truncated": count > len(output), "skippedFilterValues": skipped, "rule": tableAmountRule}, nil
	case "table_group":
		var a struct {
			Range    tableRange    `json:"range"`
			Key      string        `json:"key"`
			Amount   string        `json:"amount"`
			Filters  []tableFilter `json:"filters,omitempty"`
			UniqueBy string        `json:"uniqueBy,omitempty"`
		}
		if err := decodeToolArgs(call.Args, &a); err != nil {
			return nil, nil, err
		}
		source := object{"range": a.Range}
		rows, err := load(a.Range)
		if err != nil {
			return source, nil, err
		}
		if len(a.Filters) > 6 {
			return source, nil, errToolInput
		}
		for _, filter := range a.Filters {
			if err := filter.validate(rows); err != nil {
				return source, nil, err
			}
		}
		if err := tableColumn(rows, a.Key); err != nil {
			return source, nil, err
		}
		if err := tableColumn(rows, a.Amount); err != nil {
			return source, nil, err
		}
		if a.UniqueBy != "" {
			if err := tableColumn(rows, a.UniqueBy); err != nil {
				return source, nil, err
			}
		}
		skipped := 0
		sourceRows := len(rows)
		rows = slices.DeleteFunc(rows, func(row tableRow) bool {
			for _, filter := range a.Filters {
				cell, _ := row.cell(filter.Column)
				match, usable := filterTableCell(cell, filter.Operator, filter.Value)
				if !usable {
					skipped++
				}
				if !match {
					return true
				}
			}
			return false
		})
		result := object{"count": 0, "groups": []object{}, "matchedRows": len(rows), "sourceRows": sourceRows,
			"skippedFilterValues": skipped, "rule": "去除键首尾空白后按原值分组。分组键重复属于正常情况。仅在明确提供查重列时检查重复记录，所有命中行仍参与汇总。" + tableAmountRule}
		if a.UniqueBy != "" {
			result["recordKey"], result["recordIssues"] = a.UniqueBy, tableRecordIssues(rows, a.UniqueBy)
		}
		if len(rows) == 0 {
			return source, result, nil
		}
		grouped, keys, issues, err := groupTable(rows, a.Key, a.Amount, false)
		if err != nil {
			return source, nil, err
		}
		output := make([]object, 0, min(len(keys), maxTableResults))
		for _, key := range keys[:min(len(keys), maxTableResults)] {
			group := grouped[key]
			sum := ""
			if group.usable > 0 {
				sum = exactTableAmount(group.sum)
			}
			output = append(output, object{"key": key, "sum": sum, "rows": group.count, "usable": group.usable, "sources": group.sources})
		}
		result["count"], result["groups"], result["issues"], result["truncated"] = len(keys), output, issues, len(keys) > len(output)
		return source, result, nil
	case "table_reconcile":
		var a struct {
			Left        tableRange `json:"left"`
			Right       tableRange `json:"right"`
			LeftKey     string     `json:"leftKey"`
			RightKey    string     `json:"rightKey"`
			LeftAmount  string     `json:"leftAmount"`
			RightAmount string     `json:"rightAmount"`
		}
		if err := decodeToolArgs(call.Args, &a); err != nil {
			return nil, nil, err
		}
		source := object{"left": a.Left, "right": a.Right}
		lrows, err := load(a.Left)
		if err != nil {
			return source, nil, err
		}
		rrows, err := load(a.Right)
		if err != nil {
			return source, nil, err
		}
		result, err := reconcileTables(lrows, rrows, a.LeftKey, a.RightKey, a.LeftAmount, a.RightAmount)
		return source, result, err
	}
	return nil, nil, errToolInput
}

func filterTableCell(c documentCell, op, value string) (bool, bool) {
	if c.Type == "error" || (c.Formula != "" && !c.Cached) {
		return false, false
	}
	switch op {
	case "eq":
		return c.Value == value, true
	case "contains":
		return strings.Contains(c.Value, value), true
	case "blank":
		return strings.TrimSpace(c.Value) == "", true
	}
	left, _ := tableAmount(c)
	right, _ := tableAmount(documentCell{Type: "number", Value: value})
	if left == nil || right == nil {
		return false, false
	}
	cmp := left.Cmp(right)
	return (op == "gt" && cmp > 0) || (op == "gte" && cmp >= 0) || (op == "lt" && cmp < 0) || (op == "lte" && cmp <= 0), true
}

type tableGroup struct {
	count, usable int
	sum           *big.Rat
	sources       []object
}

type tableIssues struct {
	Counts  map[string]int      `json:"counts"`
	Sources map[string][]string `json:"sources"`
}

func (i *tableIssues) add(issue, url string) {
	i.Counts[issue]++
	if len(i.Sources[issue]) < 6 {
		i.Sources[issue] = append(i.Sources[issue], url)
	}
}

func tableRecordIssues(rows []tableRow, keyColumn string) tableIssues {
	issues := tableIssues{map[string]int{}, map[string][]string{}}
	seen := make(map[string]bool)
	issues.Counts["duplicateRecords"], issues.Counts["unusableRecordKey"] = 0, 0
	for _, row := range rows {
		cell, _ := row.cell(keyColumn)
		key := tableKey(cell)
		switch {
		case key == "":
			issues.add("unusableRecordKey", row.cite(cell))
		case seen[key]:
			issues.add("duplicateRecords", row.cite(cell))
		default:
			seen[key] = true
		}
	}
	return issues
}

func groupTable(rows []tableRow, keyColumn, amountColumn string, reportRepeatedKeys bool) (map[string]*tableGroup, []string, tableIssues, error) {
	grouped := map[string]*tableGroup{}
	var keys []string
	issues := tableIssues{map[string]int{}, map[string][]string{}}
	for _, name := range []string{keyColumn, amountColumn} {
		if err := tableColumn(rows, name); err != nil {
			return nil, nil, issues, err
		}
	}
	for _, row := range rows {
		keyCell, _ := row.cell(keyColumn)
		key := tableKey(keyCell)
		if key == "" {
			issues.add("unusableKey", row.cite(keyCell))
			continue
		}
		if utf8.RuneCountInString(key) > 256 {
			return nil, nil, issues, errToolLimit
		}
		group := grouped[key]
		if group == nil {
			group = &tableGroup{sum: new(big.Rat)}
			grouped[key] = group
			keys = append(keys, key)
		}
		group.count++
		if reportRepeatedKeys && group.count == 2 {
			issues.add("duplicateKeys", row.cite(keyCell))
		}
		cell, _ := row.cell(amountColumn)
		if cell.Type == "" {
			cell.Type = "blank"
		}
		value, issue := tableAmount(cell)
		if issue != "" {
			issues.add(issue, row.cite(cell))
		} else {
			group.usable++
			group.sum.Add(group.sum, value)
		}
		if len(group.sources) < 6 {
			group.sources = append(group.sources, object{"keyUrl": row.cite(keyCell), "amountUrl": row.cite(cell), "input": cell.Value, "formula": cell.Formula, "cached": cell.Cached, "issue": issue})
		}
	}
	return grouped, keys, issues, nil
}

func reconcileTables(left, right []tableRow, lk, rk, la, ra string) (object, error) {
	l, lkeys, lissues, err := groupTable(left, lk, la, true)
	if err != nil {
		return nil, err
	}
	r, rkeys, rissues, err := groupTable(right, rk, ra, true)
	if err != nil {
		return nil, err
	}
	keys := append(slices.Clone(lkeys), rkeys...)
	slices.Sort(keys)
	keys = slices.Compact(keys)
	counts := map[string]int{}
	output := make([]object, 0, min(len(keys), maxTableResults))
	var equal []object
	for _, key := range keys {
		item := reconcileOrder(key, l[key], r[key])
		state := item["state"].(string)
		counts[state]++
		if state == "equal" {
			if len(equal) < maxTableResults {
				equal = append(equal, item)
			}
		} else if len(output) < maxTableResults {
			output = append(output, item)
		}
	}
	output = append(output, equal[:min(len(equal), maxTableResults-len(output))]...)
	return object{"counts": counts, "orders": output, "leftIssues": lissues, "rightIssues": rissues, "truncated": len(keys) > len(output),
		"rule": "去除键首尾空白后精确匹配（保留前导零并区分大小写）。重复键先汇总，任一侧存在不可用金额时不计算该键的差额。" + tableAmountRule}, nil
}

func reportedAmount(group *tableGroup) object {
	result := object{"rows": group.count, "usable": group.usable, "sources": group.sources}
	if group.usable > 0 {
		result["sum"] = exactTableAmount(group.sum)
	}
	return result
}

func reconcileOrder(key string, left, right *tableGroup) object {
	item := object{"key": key}
	if left != nil {
		item["left"] = reportedAmount(left)
	}
	if right != nil {
		item["right"] = reportedAmount(right)
	}
	switch {
	case left == nil:
		item["state"] = "rightOnly"
	case right == nil:
		item["state"] = "leftOnly"
	case left.usable != left.count || right.usable != right.count:
		item["state"] = "incompleteAmounts"
	default:
		item["state"] = "different"
		difference := new(big.Rat).Sub(left.sum, right.sum)
		if difference.Sign() == 0 {
			item["state"] = "equal"
		}
		item["difference"] = exactTableAmount(difference)
	}
	return item
}

func tableToolRanges(raw json.RawMessage) [3]tableRange {
	var args struct {
		Range tableRange
		Left  tableRange
		Right tableRange
	}
	_ = json.Unmarshal(raw, &args)
	return [3]tableRange{args.Range, args.Left, args.Right}
}

func tableSourceSummary(files []turnAttachment, raw json.RawMessage) string {
	var labels []string
	for _, r := range tableToolRanges(raw) {
		if r.File < 1 || r.File > len(files) {
			continue
		}
		label := files[r.File-1].name
		if r.Sheet != "" {
			label += " · " + r.Sheet
		}
		if r.Start > 0 && r.End >= r.Start {
			label += fmt.Sprintf(" · %d–%d 行", r.Start, r.End)
		}
		labels = append(labels, label)
	}
	return strings.Join(labels, " / ")
}
