package backend

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/csv"
	"encoding/xml"
	"fmt"
	"io"
	"path"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

type documentCell struct {
	Address      string `json:"address"`
	Column       string `json:"column"`
	Value        string `json:"value"`
	Type         string `json:"type"`
	Formula      string `json:"formula,omitempty"`
	Cached       bool   `json:"cached,omitempty"`
	NumberFormat string `json:"numberFormat,omitempty"`
	DateSystem   string `json:"dateSystem,omitempty"`
}

type documentLocation struct {
	Label           string         `json:"label"`
	Sheet           string         `json:"sheet,omitempty"`
	Row             int            `json:"row,omitempty"`
	Header          bool           `json:"header,omitempty"`
	Cells           []documentCell `json:"cells,omitempty"`
	Heading         []string       `json:"heading,omitempty"`
	Level           int            `json:"level,omitempty"`
	ChartData       bool           `json:"chartData,omitempty"`
	ChartIncomplete bool           `json:"chartIncomplete,omitempty"`
}

func (d *parsedDocument) addLocated(text string, page *int, loc documentLocation) error {
	if len(d.segments) >= maxDocumentSegments || len(text) > 128<<10 || strings.ContainsRune(text, 0) {
		return parseTooLarge
	}
	n := len(d.segments) + 1
	item := documentSegment{Ordinal: n, Page: page, Text: text, Location: &loc}
	if page == nil {
		line := n
		if loc.Row > 0 {
			line = loc.Row
		}
		item.LineStart, item.LineEnd = &line, &line
		item.SourceID = fmt.Sprintf("l%d-%d", line, n)
	} else {
		item.SourceID = fmt.Sprintf("p%d-%d", *page, n)
	}
	if item.Text == "" {
		item.Text = loc.Label
	}
	d.segments = append(d.segments, item)
	return nil
}

type officeNode struct {
	XMLName  xml.Name
	Attrs    []xml.Attr   `xml:",any,attr"`
	Children []officeNode `xml:",any"`
	Text     string       `xml:",chardata"`
}

func (n officeNode) attr(key string) string {
	for _, a := range n.Attrs {
		if a.Name.Local == key {
			return a.Value
		}
	}
	return ""
}

func (n officeNode) relationID() string {
	for _, a := range n.Attrs {
		if a.Name.Local == "id" && strings.HasSuffix(a.Name.Space, "/relationships") {
			return a.Value
		}
	}
	return ""
}

func (n officeNode) child(tag string) officeNode {
	for _, c := range n.Children {
		if c.XMLName.Local == tag {
			return c
		}
	}
	return officeNode{}
}

func (n officeNode) walk(tag string, visit func(officeNode)) {
	if n.XMLName.Local == tag {
		visit(n)
	}
	for _, c := range n.Children {
		c.walk(tag, visit)
	}
}

func (n officeNode) texts(tag, sep string) string {
	var out []string
	n.walk(tag, func(c officeNode) { out = append(out, c.Text) })
	return strings.Join(out, sep)
}

type officeArchive struct {
	ctx       context.Context
	parts     map[string]*zip.File
	remaining int64
}

func (a *officeArchive) read(name string) (officeNode, error) {
	var n officeNode
	if err := a.ctx.Err(); err != nil {
		return n, err
	}
	part := a.parts[name]
	if part == nil {
		return n, parseInvalidOffice
	}
	if part.UncompressedSize64 > uint64(a.remaining) || part.UncompressedSize64 > 24<<20 {
		return n, parseTooLarge
	}
	r, err := part.Open()
	if err != nil {
		return n, parseInvalidOffice
	}
	defer r.Close()
	body, err := io.ReadAll(io.LimitReader(r, int64(part.UncompressedSize64)+1))
	if err != nil || uint64(len(body)) != part.UncompressedSize64 || xml.Unmarshal(body, &n) != nil {
		return n, parseInvalidOffice
	}
	a.remaining -= int64(len(body))
	return n, nil
}

func (a *officeArchive) relations(name string) (map[string]string, error) {
	out := map[string]string{}
	part := path.Join(path.Dir(name), "_rels", path.Base(name)+".rels")
	if a.parts[part] == nil {
		return out, nil
	}
	rels, err := a.read(part)
	if err != nil {
		return nil, err
	}
	for _, r := range rels.Children {
		target := r.attr("Target")
		if target == "" || r.attr("TargetMode") == "External" {
			continue
		}
		if strings.HasPrefix(target, "/") {
			target = path.Clean(strings.TrimPrefix(target, "/"))
		} else {
			target = path.Join(path.Dir(name), target)
		}
		out[r.attr("Id")] = target
	}
	return out, nil
}

func parseStructuredDocument(ctx context.Context, kind string, input io.Reader) (parsedDocument, error) {
	var d parsedDocument
	data, err := io.ReadAll(io.LimitReader(input, maxFileBytes+1))
	if err != nil {
		return d, parseStorage
	}
	if len(data) > maxFileBytes {
		return d, parseTooLarge
	}
	if kind == "csv" {
		if len(data) > maxDocumentTextBytes {
			return d, parseTooLarge
		}
		if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
			return d, parseInvalidText
		}
		err = d.parseCSV(ctx, bytes.TrimPrefix(data, []byte("\ufeff")))
	} else {
		z, openErr := zip.NewReader(bytes.NewReader(data), int64(len(data)))
		if openErr != nil {
			return d, parseInvalidOffice
		}
		if len(z.File) > 10000 {
			return d, parseTooLarge
		}
		a := officeArchive{ctx, make(map[string]*zip.File, len(z.File)), 64 << 20}
		for _, f := range z.File {
			if a.parts[f.Name] != nil {
				return d, parseInvalidOffice
			}
			a.parts[f.Name] = f
		}
		switch kind {
		case "docx":
			err = d.parseWord(&a)
		case "pptx":
			err = d.parseSlides(&a)
		case "xlsx":
			err = d.parseWorkbook(&a)
		}
	}
	if err == nil && len(d.segments) == 0 {
		err = parseEmptyText
	}
	return d, err
}

func (d *parsedDocument) parseWord(a *officeArchive) error {
	root, err := a.read("word/document.xml")
	if err != nil {
		return err
	}
	styles := map[string]int{}
	if a.parts["word/styles.xml"] != nil {
		styleRoot, err := a.read("word/styles.xml")
		if err != nil {
			return err
		}
		for _, s := range styleRoot.Children {
			raw := s.child("pPr").child("outlineLvl").attr("val")
			if level, e := strconv.Atoi(raw); e == nil && level >= 0 && level < 9 {
				styles[s.attr("styleId")] = level + 1
			}
		}
	}
	var headings [9]string
	var paragraph, table int
	for _, node := range root.child("body").Children {
		if err := a.ctx.Err(); err != nil {
			return err
		}
		switch node.XMLName.Local {
		case "p":
			paragraph++
			text := strings.TrimSpace(node.texts("t", ""))
			if text == "" {
				continue
			}
			props := node.child("pPr")
			style := props.child("pStyle").attr("val")
			level := styles[style]
			if level == 0 {
				level, _ = strconv.Atoi(strings.TrimPrefix(strings.ToLower(style), "heading"))
				if level < 1 || level > 9 {
					level = 0
				}
			}
			if direct, e := strconv.Atoi(props.child("outlineLvl").attr("val")); e == nil && direct >= 0 && direct <= 9 {
				level = (direct + 1) % 10
			}
			if level > 0 {
				headings[level-1] = text
				clear(headings[level:])
			}
			if err := d.addLocated(text, nil, documentLocation{Label: fmt.Sprintf("段落 %d", paragraph), Heading: headingPath(headings), Level: level}); err != nil {
				return err
			}
		case "tbl":
			table++
			if err := d.addOfficeTable(node, nil, table, headingPath(headings)); err != nil {
				return err
			}
		}
	}
	return nil
}

func headingPath(headings [9]string) []string {
	var out []string
	for _, h := range headings {
		if h != "" {
			out = append(out, h)
		}
	}
	return out
}

func (d *parsedDocument) addOfficeTable(table officeNode, page *int, index int, headings []string) error {
	var row int
	for _, tr := range table.Children {
		if tr.XMLName.Local != "tr" {
			continue
		}
		row++
		var cells []string
		for _, c := range tr.Children {
			if c.XMLName.Local == "tc" {
				var paragraphs []string
				c.walk("p", func(p officeNode) { paragraphs = append(paragraphs, p.texts("t", "")) })
				cells = append(cells, strings.Join(paragraphs, "\n"))
			}
		}
		label := fmt.Sprintf("表格 %d · 第 %d 行", index, row)
		if page != nil {
			label = fmt.Sprintf("第 %d 页 · %s", *page, label)
		}
		if err := d.addLocated(strings.Join(cells, " | "), page, documentLocation{Label: label, Heading: headings}); err != nil {
			return err
		}
	}
	return nil
}

func (d *parsedDocument) parseSlides(a *officeArchive) error {
	const main = "ppt/presentation.xml"
	root, err := a.read(main)
	if err != nil {
		return err
	}
	rels, err := a.relations(main)
	if err != nil {
		return err
	}
	slides := root.child("sldIdLst").Children
	count := len(slides)
	if count > maxDocumentPages {
		return parseTooLarge
	}
	d.pageCount = &count
	for i, slide := range slides {
		page := i + 1
		part := rels[slide.relationID()]
		node, err := a.read(part)
		if err != nil {
			return err
		}
		label := fmt.Sprintf("第 %d 页", page)
		var texts []string
		node.walk("sp", func(s officeNode) {
			s.child("txBody").walk("p", func(p officeNode) {
				if text := p.texts("t", ""); text != "" {
					texts = append(texts, text)
				}
			})
		})
		var charts, tables []officeNode
		node.walk("chart", func(n officeNode) { charts = append(charts, n) })
		node.walk("tbl", func(n officeNode) { tables = append(tables, n) })
		var data []string
		incomplete := false
		if len(charts) > 0 {
			slideRels, err := a.relations(part)
			if err != nil {
				return err
			}
			for _, chart := range charts {
				chartPart := slideRels[chart.relationID()]
				if chartPart == "" {
					incomplete = true
					continue
				}
				raw, err := a.read(chartPart)
				if err != nil {
					return err
				}
				series, complete := slideChartData(raw, a.chartWorkbook(chartPart, raw))
				if !complete {
					incomplete = true
				}
				data = append(data, series...)
			}
		}
		loc := documentLocation{Label: label, ChartData: len(data) > 0, ChartIncomplete: incomplete}
		if err := d.addLocated(strings.Join(texts, "\n"), &page, loc); err != nil {
			return err
		}
		if len(data) > 0 {
			loc.Label += " · 图表数据"
			if err := d.addLocated(strings.Join(data, "\n"), &page, loc); err != nil {
				return err
			}
		}
		for j, t := range tables {
			if err := d.addOfficeTable(t, &page, j+1, nil); err != nil {
				return err
			}
		}
	}
	return nil
}

// Embedded workbooks keep the source values even when the chart cache is absent.
func (a *officeArchive) chartWorkbook(chartPart string, chart officeNode) map[string]map[string]string {
	external := chart.child("externalData").relationID()
	if external == "" {
		return nil
	}
	rels, err := a.relations(chartPart)
	if err != nil {
		return nil
	}
	part := a.parts[rels[external]]
	if part == nil || !strings.HasSuffix(part.Name, ".xlsx") || part.UncompressedSize64 > uint64(a.remaining) {
		return nil
	}
	body, err := part.Open()
	if err != nil {
		return nil
	}
	defer body.Close()
	a.remaining -= int64(part.UncompressedSize64)
	workbook, err := parseStructuredDocument(a.ctx, "xlsx", body)
	if err != nil {
		return nil
	}
	values := make(map[string]map[string]string)
	for _, segment := range workbook.segments {
		loc := segment.Location
		sheet := values[loc.Sheet]
		if sheet == nil {
			sheet = make(map[string]string)
			values[loc.Sheet] = sheet
		}
		for _, cell := range loc.Cells {
			if cell.Type != "error" && (cell.Formula == "" || cell.Cached) {
				sheet[cell.Address] = cell.Value
			}
		}
	}
	return values
}

func slideChartData(chart officeNode, workbook map[string]map[string]string) ([]string, bool) {
	var rows []string
	complete := true
	chart.walk("ser", func(series officeNode) {
		categories, categoriesComplete := chartPoints(series.child("cat"), workbook)
		if len(categories) == 0 {
			categories, categoriesComplete = chartPoints(series.child("xVal"), workbook)
		}
		complete = complete && categoriesComplete
		labels := make(map[string]string, len(categories))
		for _, point := range categories {
			labels[point.index] = point.value
		}
		name := series.child("tx").texts("v", " ")
		if points, _ := chartPoints(series.child("tx"), workbook); len(points) == 1 {
			name = points[0].value
		}
		if name == "" {
			name = "系列"
		}
		hasSeries := false
		for _, tag := range []string{"val", "yVal", "bubbleSize"} {
			raw := series.child(tag)
			if raw.XMLName.Local == "" {
				continue
			}
			values, valuesComplete := chartPoints(raw, workbook)
			complete = complete && valuesComplete && len(values) == len(categories)
			hasSeries = hasSeries || len(values) > 0
			seriesName := name
			if tag == "bubbleSize" {
				seriesName += "（大小）"
			}
			for _, point := range values {
				label := labels[point.index]
				if label == "" {
					label = point.index
					complete = false
				}
				if len(rows) >= 2000 {
					complete = false
					return
				}
				rows = append(rows, fmt.Sprintf("%s | %s | %s", seriesName, label, point.value))
			}
		}
		complete = complete && hasSeries
	})
	return rows, complete && len(rows) > 0
}

type chartPoint struct{ index, value string }

var chartCellRange = regexp.MustCompile(`^([A-Z]{1,3})([1-9][0-9]{0,6})(?::([A-Z]{1,3})([1-9][0-9]{0,6}))?$`)

func chartPoints(n officeNode, workbook map[string]map[string]string) ([]chartPoint, bool) {
	if formula := n.texts("f", ""); formula != "" && workbook != nil {
		sheet, span, ok := strings.Cut(formula, "!")
		sheet = strings.ReplaceAll(strings.Trim(sheet, "'"), "''", "'")
		addresses := chartCellRange.FindStringSubmatch(strings.ReplaceAll(span, "$", ""))
		if ok && addresses != nil {
			if points := workbookChartPoints(workbook[sheet], addresses); points != nil {
				return points, true
			}
		}
	}
	var points []chartPoint
	expected := -1
	n.walk("ptCount", func(p officeNode) {
		count, err := strconv.Atoi(p.attr("val"))
		if err == nil && count >= 0 {
			expected = count
		}
	})
	n.walk("pt", func(p officeNode) {
		if v := p.child("v"); v.XMLName.Local != "" && len(points) < 2000 {
			points = append(points, chartPoint{p.attr("idx"), v.Text})
		}
	})
	indices := make(map[int]bool, len(points))
	for _, point := range points {
		index, err := strconv.Atoi(point.index)
		if err != nil || index < 0 || index >= len(points) || indices[index] || strings.TrimSpace(point.value) == "" {
			return points, false
		}
		indices[index] = true
	}
	return points, len(points) > 0 && (expected < 0 || expected == len(points))
}

func workbookChartPoints(values map[string]string, addresses []string) []chartPoint {
	startCol := spreadsheetColumnNumber(addresses[1])
	startRow, _ := strconv.Atoi(addresses[2])
	endCol, endRow := startCol, startRow
	if addresses[3] != "" {
		endCol = spreadsheetColumnNumber(addresses[3])
		endRow, _ = strconv.Atoi(addresses[4])
	}
	if values == nil || endCol < startCol || endRow < startRow ||
		(endRow-startRow+1)*(endCol-startCol+1) > 2000 || (startCol != endCol && startRow != endRow) {
		return nil
	}
	var result []chartPoint
	index := 0
	for row := startRow; row <= endRow; row++ {
		for col := startCol; col <= endCol; col++ {
			value, ok := values[spreadsheetColumn(col)+strconv.Itoa(row)]
			if !ok {
				return nil
			}
			result = append(result, chartPoint{strconv.Itoa(index), value})
			index++
		}
	}
	return result
}

func (d *parsedDocument) parseWorkbook(a *officeArchive) error {
	const main = "xl/workbook.xml"
	root, err := a.read(main)
	if err != nil {
		return err
	}
	rels, err := a.relations(main)
	if err != nil {
		return err
	}
	formats, err := workbookFormats(a)
	if err != nil {
		return err
	}
	dateSystem := "1900"
	if oneOf(root.child("workbookPr").attr("date1904"), "1", "true") {
		dateSystem = "1904"
	}
	var shared []string
	if a.parts["xl/sharedStrings.xml"] != nil {
		raw, err := a.read("xl/sharedStrings.xml")
		if err != nil {
			return err
		}
		raw.walk("si", func(n officeNode) { shared = append(shared, n.texts("t", "")) })
	}
	for _, s := range root.child("sheets").Children {
		sheet := s.attr("name")
		if sheet == "" {
			return parseInvalidOffice
		}
		raw, err := a.read(rels[s.relationID()])
		if err != nil {
			return err
		}
		rowNumber := 0
		for _, row := range raw.child("sheetData").Children {
			if err := a.ctx.Err(); err != nil {
				return err
			}
			rowNumber++
			if r := row.attr("r"); r != "" {
				parsed, e := strconv.Atoi(r)
				if e != nil || parsed < rowNumber || parsed > 1048576 {
					return parseInvalidOffice
				}
				rowNumber = parsed
			}
			loc := documentLocation{Sheet: sheet, Row: rowNumber, Label: fmt.Sprintf("%s · 第 %d 行", sheet, rowNumber)}
			column := 0
			for _, c := range row.Children {
				if c.XMLName.Local != "c" {
					continue
				}
				previousColumn := column
				column++
				cell, err := workbookCell(c, shared, rowNumber, column)
				if err != nil {
					return err
				}
				column = spreadsheetColumnNumber(cell.Column)
				if column <= previousColumn || column > 16384 {
					return parseInvalidOffice
				}
				if cell.Type == "number" {
					style, _ := strconv.Atoi(c.attr("s"))
					format := formats[style]
					cell.NumberFormat = format.code
					if format.date {
						cell.Type, cell.DateSystem = "date", dateSystem
					}
				}
				loc.Cells = append(loc.Cells, cell)
			}
			if len(loc.Cells) > 0 {
				if err := d.addTableRow(loc); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

type workbookFormat struct {
	code string
	date bool
}

var dateFormatSyntax = regexp.MustCompile(`"[^"]*"|\.|\[[^\]]*\]`)

func workbookFormats(a *officeArchive) (map[int]workbookFormat, error) {
	formats := make(map[int]workbookFormat)
	if a.parts["xl/styles.xml"] == nil {
		return formats, nil
	}
	root, err := a.read("xl/styles.xml")
	if err != nil {
		return nil, err
	}
	codes := make(map[int]string)
	for _, format := range root.child("numFmts").Children {
		if id, err := strconv.Atoi(format.attr("numFmtId")); err == nil {
			codes[id] = format.attr("formatCode")
		}
	}
	for style, format := range root.child("cellXfs").Children {
		id, _ := strconv.Atoi(format.attr("numFmtId"))
		date := (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58)
		code := codes[id]
		if code != "" {
			tokens := dateFormatSyntax.ReplaceAllString(strings.ToLower(code), "")
			date = strings.ContainsAny(tokens, "ydhms")
		}
		if date && code == "" {
			code = fmt.Sprintf("Excel 内置格式 %d", id)
		}
		formats[style] = workbookFormat{code, date}
	}
	return formats, nil
}

func workbookCell(node officeNode, shared []string, row, column int) (documentCell, error) {
	cell := documentCell{Address: node.attr("r"), Type: node.attr("t"), Value: node.child("v").Text}
	if cell.Address == "" {
		cell.Address = spreadsheetColumn(column) + strconv.Itoa(row)
	}
	cell.Column = strings.TrimRight(cell.Address, "0123456789")
	if cell.Address != cell.Column+strconv.Itoa(row) {
		return cell, parseInvalidOffice
	}
	if formula := node.child("f"); formula.XMLName.Local != "" {
		cell.Formula = formula.Text
		if cell.Formula == "" {
			cell.Formula = "[" + formula.attr("t") + " formula]"
		}
		cell.Cached = node.child("v").XMLName.Local != "" && (cell.Value != "" || cell.Type == "str")
	}
	switch cell.Type {
	case "s":
		idx, err := strconv.Atoi(cell.Value)
		if err != nil || idx < 0 || idx >= len(shared) {
			return cell, parseInvalidOffice
		}
		cell.Type, cell.Value = "text", shared[idx]
	case "inlineStr":
		cell.Type, cell.Value = "text", node.child("is").texts("t", "")
	case "str":
		cell.Type = "text"
	case "b":
		cell.Type = "boolean"
	case "d":
		cell.Type = "date"
	case "e":
		cell.Type = "error"
	case "", "n":
		cell.Type = "number"
		if cell.Value == "" {
			cell.Type = "blank"
		}
	default:
		return cell, parseInvalidOffice
	}
	return cell, nil
}

func spreadsheetColumn(n int) string {
	var result string
	for n > 0 {
		n--
		result = string(rune('A'+n%26)) + result
		n /= 26
	}
	return result
}

func spreadsheetColumnNumber(name string) int {
	if len(name) < 1 || len(name) > 3 {
		return 0
	}
	result := 0
	for _, r := range name {
		if r < 'A' || r > 'Z' {
			return 0
		}
		result = result*26 + int(r-'A'+1)
	}
	return result
}

func (d *parsedDocument) parseCSV(ctx context.Context, data []byte) error {
	r := csv.NewReader(bytes.NewReader(data))
	r.FieldsPerRecord = -1
	var header []string
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		values, err := r.Read()
		if err == io.EOF {
			return nil
		}
		if err != nil || len(values) > 16384 {
			return parseInvalidCSV
		}
		line, _ := r.FieldPos(0)
		isHeader := header == nil
		if isHeader {
			header = values
		}
		if len(values) > len(header) {
			return parseInvalidCSV
		}
		loc := documentLocation{Row: line, Header: isHeader, Label: fmt.Sprintf("CSV 第 %d 行", line)}
		for i, name := range header {
			column := spreadsheetColumn(i + 1)
			cell := documentCell{Address: column + strconv.Itoa(line), Column: name, Type: "text"}
			if i < len(values) {
				cell.Value = values[i]
			}
			if strings.TrimSpace(cell.Value) == "" {
				cell.Type = "blank"
			}
			loc.Cells = append(loc.Cells, cell)
		}
		if err := d.addTableRow(loc); err != nil {
			return err
		}
	}
}

func (d *parsedDocument) addTableRow(loc documentLocation) error {
	if len(d.segments) >= maxInlineTableRows {
		return parseTooLarge
	}
	entries := make([]string, 0, len(loc.Cells))
	for _, c := range loc.Cells {
		name := c.Address
		if loc.Sheet == "" && c.Column != "" {
			name = c.Column
		}
		value := c.Value
		if c.DateSystem != "" {
			value += fmt.Sprintf("（Excel %s 日期序列）", c.DateSystem)
		}
		if c.Formula != "" {
			if c.Cached {
				value = fmt.Sprintf("公式 =%s（文件保存的结果 %s）", c.Formula, value)
			} else {
				value = fmt.Sprintf("公式 =%s（文件没有保存结果）", c.Formula)
			}
		}
		entries = append(entries, name+": "+value)
	}
	return d.addLocated(strings.Join(entries, " | "), nil, loc)
}
