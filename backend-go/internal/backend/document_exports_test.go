package backend

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
)

func TestExportAnswerExplainsFileDelivery(t *testing.T) {
	input := chatInput{SkillInstructions: "Preserve source citations."}
	configureExportAnswer(&turn{exportPlan: &documentExport{Format: "pdf"}}, &input)
	if !input.exportDocument {
		t.Fatal("expected exportDocument to be enabled for PDF generation")
	}
	for _, want := range []string{
		"Preserve source citations.",
		"PDF",
		"The application will render your response and attach the downloadable file",
		"File description: ",
		"Start directly with the document content",
	} {
		if !strings.Contains(input.SkillInstructions, want) {
			t.Errorf("missing %q in the instructions sent to the model", want)
		}
	}
}

func TestResearchSkillExportSuppressesRedundantChatBody(t *testing.T) {
	pdfInput := chatInput{SkillInstructions: "Research brief instructions."}
	configureExportAnswer(&turn{exportPlan: &documentExport{Format: "pdf"}, exportFromAnswer: true}, &pdfInput)
	if !pdfInput.exportDocument {
		t.Fatal("expected exportDocument=true for skill-backed PDF export to avoid redundant chat body")
	}
	if !strings.Contains(pdfInput.SkillInstructions, exportDescriptionPrefix) {
		t.Fatalf("expected file description prefix instruction, got %q", pdfInput.SkillInstructions)
	}

	xlsxInput := chatInput{SkillInstructions: "Research brief instructions."}
	configureExportAnswer(&turn{exportPlan: &documentExport{Format: "xlsx"}, exportFromAnswer: true}, &xlsxInput)
	if !xlsxInput.exportDocument || xlsxInput.exportWorkbook || !strings.Contains(xlsxInput.SkillInstructions, "Markdown tables") {
		t.Fatal("expected the report tables to be buffered for the workbook")
	}
}

func TestResolveExportRequest(t *testing.T) {
	formats := []string{"pdf", "docx", "xlsx", "markdown"}
	unspecified := &intentExport{Format: "unspecified", Target: "current"}
	cases := []struct {
		question string
		proposal *intentExport
		want     *intentExport
	}{
		{"搜索一下人工智能最新进展，整理成 PDF 文档", nil, &intentExport{Format: "pdf", Target: "current"}},
		{"把你刚才那份方案导出成 PDF", nil, &intentExport{Format: "pdf", Target: "latest"}},
		{"把你刚才那份报告补一节，再导出成 PDF", nil, &intentExport{Format: "pdf", Target: "current"}},
		{"Export your previous answer as a PDF", nil, &intentExport{Format: "pdf", Target: "latest"}},
		{"把附件里的报价单整理成一份可编辑的表格", unspecified, &intentExport{Format: "xlsx", Target: "current", Compose: true}},
		{"把报价单整理成可编辑表格，再输出为 Word", nil, &intentExport{Format: "docx", Target: "current"}},
		{"导出为 PDF 或 Word", unspecified, unspecified},
		{"请生成一份可下载的经营简报", unspecified, unspecified},
		{"比较三家供应商", nil, nil},
		{"请用 Markdown 列出三条建议", nil, nil},
		{"如何把方案导出成 PDF？", nil, nil},
		{"解释「把这份报告导出成 PDF」是什么意思", nil, nil},
		{"不要生成 PDF，直接在聊天里回答", nil, nil},
	}
	for _, tc := range cases {
		t.Run(tc.question, func(t *testing.T) {
			intent := turnIntent{Web: "none", Export: tc.proposal}
			resolveExportRequest(tc.question, formats, &intent)
			if intent.Export == nil && tc.want == nil {
				return
			}
			if intent.Export == nil || tc.want == nil || *intent.Export != *tc.want {
				t.Fatalf("export = %+v, want %+v", intent.Export, tc.want)
			}
		})
	}
}

func TestShouldInheritPriorExportOnContinuation(t *testing.T) {
	cases := []struct {
		name           string
		question       string
		requestedSkill string
		priorFormat    string
		intent         turnIntent
		want           bool
	}{
		{"append_report_section", "给上一版报告补一节风险分析，再更新一下。", "", "pdf", turnIntent{Web: "none"}, true},
		{"continue_novel", "再写10000字续写", "", "pdf", turnIntent{Web: "none"}, true},
		{"merge_earlier_turns", "我的意思是把最开始的1000字和后面续写的形成一个完整版", "", "pdf", turnIntent{Web: "none"}, true},
		{"merge_with_unspecified_export", "把最开始的1000字和后面续写的形成一个文件", "", "pdf", turnIntent{Web: "none", Export: &intentExport{Format: "unspecified", Target: "current"}}, true},
		{"revise_document", "帮我把第二章改写得更有悬念", "", "docx", turnIntent{Web: "none"}, true},
		{"new_novel_unspecified_must_clarify", "生成 10000 字的小说", "", "markdown", turnIntent{Web: "none", Export: &intentExport{Format: "unspecified", Target: "current"}}, false},
		{"new_generate_skill_without_format_must_clarify", "写一份经营简报", "generate-file", "pdf", turnIntent{Web: "none"}, false},
		{"new_downloadable_brief_unspecified_must_clarify", "请生成一份可下载的经营简报", "", "markdown", turnIntent{Web: "none", Export: &intentExport{Format: "unspecified", Target: "current"}}, false},
		{"explicit_format_switch_preserved", "把最开始的1000字和后面续写的合并成 Word", "", "pdf", turnIntent{Web: "none", Export: &intentExport{Format: "docx", Target: "current"}}, false},
		{"latest_target_unspecified_must_clarify", "把上一条合并后的回复导出成文件", "", "pdf", turnIntent{Web: "none", Export: &intentExport{Format: "unspecified", Target: "latest"}}, false},
		{"explicit_decline", "再续写10000字，直接输出到对话框，不要生成PDF", "", "pdf", turnIntent{Web: "none"}, false},
		{"unrelated_follow_up", "补充一个问题：今天北京天气怎么样？", "", "pdf", turnIntent{Web: "search"}, false},
		{"commentary_question", "你觉得刚才那段结局合理吗？", "", "pdf", turnIntent{Web: "none"}, false},
		{"no_prior_export", "再写10000字续写", "", "", turnIntent{Web: "none"}, false},
		{"table_transform_skill", "帮我合并这两张表", "table-transform", "pdf", turnIntent{Web: "none"}, false},
	}
	for _, tc := range cases {
		if got := shouldInheritPriorExport(tc.question, tc.requestedSkill, tc.priorFormat, tc.intent); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestExportNamesUseDocumentTitleAndCleanExtensions(t *testing.T) {
	request := "整理成 PDF，文件名用「产品 / 月报.docx」"
	if got := cleanExportName(exportNameFromRequest(request)); got != "产品 月报" {
		t.Fatalf("unexpected filename %q", got)
	}
	if got := exportNameFromRequest("请保存为 PDF"); got != "" {
		t.Fatalf("format mistaken for filename: %q", got)
	}
	if got := exportHeading("## 开场\n\n# **修钟的人**\n\n## 第一章"); got != "修钟的人" {
		t.Fatalf("unexpected title %q", got)
	}
}

func TestExportSkillAnswerWorkbookKeepsTableAndSources(t *testing.T) {
	const body = "# 调研简报\n\n| 产品 | 来源 |\n| --- | --- |\n| 0007 | [说明](https://example.org/source) |\n\n结论段。"
	data, err := renderAnswerWorkbook(body)
	if err != nil {
		t.Fatal(err)
	}
	book, err := excelize.OpenReader(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	for _, cell := range []struct{ sheet, address, want string }{
		{"表格 1", "A2", "0007"}, {"表格 1", "B2", "说明 (https://example.org/source)"}, {"报告原文", "A7", "结论段。"},
	} {
		value, err := book.GetCellValue(cell.sheet, cell.address)
		if err != nil || value != cell.want {
			t.Errorf("%s %s: got %q, %v, want %q", cell.sheet, cell.address, value, err, cell.want)
		}
	}
}

func TestGeneratedWorkbookRetainsValuesAndTypes(t *testing.T) {
	book := excelize.NewFile()
	defer book.Close()
	const fixture = `{"sheets":[{"name":"销售","headers":["订单号","金额","日期","已完成"],"rows":[[{"text":"0007"},{"number":42},{"date":"2026-12-08"},{"boolean":true}],[{"text":"=1+1"},{"number":42},null,null]]}]}`
	if err := writeWorkbookSpec(book, fixture, false); err != nil {
		t.Fatal(err)
	}
	buffer, err := book.WriteToBuffer()
	if err != nil {
		t.Fatal(err)
	}
	reopened, err := excelize.OpenReader(bytes.NewReader(buffer.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	for cell, want := range map[string]string{"A2": "0007", "A3": "=1+1", "B2": "42", "B3": "42", "C2": "2026-12-08", "D2": "TRUE", "C3": ""} {
		value, err := reopened.GetCellValue("销售", cell)
		if err != nil || value != want {
			t.Fatalf("%s: got %q, %v, want %q", cell, value, err, want)
		}
	}
	if formula, err := reopened.GetCellFormula("销售", "A3"); err != nil || formula != "" {
		t.Fatalf("formula-like text changed type: %q %v", formula, err)
	}
	archive, err := zip.NewReader(bytes.NewReader(buffer.Bytes()), int64(buffer.Len()))
	if err != nil {
		t.Fatal(err)
	}
	sheet, err := archive.Open("xl/worksheets/sheet1.xml")
	if err != nil {
		t.Fatal(err)
	}
	defer sheet.Close()
	xml, err := io.ReadAll(sheet)
	if err != nil || !bytes.Contains(xml, []byte(`<c r="B2"><v>42</v></c>`)) {
		t.Fatalf("expected B2 to use the default numeric OOXML type: %s %v", xml, err)
	}
}

func TestExportCSVPreservesSelectedRows(t *testing.T) {
	var source strings.Builder
	source.WriteString("order,amount,note\n")
	for i := 1; i <= 34; i++ {
		fmt.Fprintf(&source, "%04d,42,\n", i)
	}
	book := excelize.NewFile()
	defer book.Close()
	rangeSelection := exportTableRange{FirstRow: 2, LastRow: 35, FirstColumn: 1, LastColumn: 3}
	if err := copyExportCSV(context.Background(), book, strings.NewReader(source.String()), rangeSelection); err != nil {
		t.Fatal(err)
	}
	for row := 1; row <= 34; row++ {
		for col, want := range []string{fmt.Sprintf("%04d", row), "42", ""} {
			cell, _ := excelize.CoordinatesToCellName(col+1, row)
			got, err := book.GetCellValue("Sheet1", cell)
			if err != nil || got != want {
				t.Fatalf("%s: got %q %v, want %q", cell, got, err, want)
			}
		}
	}
	rangeSelection.LastRow++
	if err := copyExportCSV(context.Background(), book, strings.NewReader(source.String()), rangeSelection); err == nil {
		t.Fatal("accepted an incomplete range")
	}
}

func TestReportRejectsUnsupportedContent(t *testing.T) {
	for _, input := range []string{
		"<picture><img src=\"file.png\"></picture>", "![image](https://example.com/image.png)", "[example](file:///etc/hosts)",
	} {
		if _, err := reportHTML(input); !errors.Is(err, exportInvalidContent) {
			t.Fatalf("got %v", err)
		}
	}
	output, err := reportHTML("# 中文报告\n\n| 名称 | 数值 |\n|---|---|\n| 样例 | 42 |\n\n[原文](/?conversation=1&attachment=2)")
	if err != nil || !strings.Contains(string(output), "<table>") || !strings.Contains(string(output), "原文") {
		t.Fatalf("%s %v", output, err)
	}
}
