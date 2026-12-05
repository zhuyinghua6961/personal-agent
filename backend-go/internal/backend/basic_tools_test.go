package backend

import (
	"encoding/json"
	"encoding/xml"
	"errors"
	"testing"
	"time"
)

func TestSparseSpreadsheetCellCitation(t *testing.T) {
	row := tableRow{documentSegment: documentSegment{Location: &documentLocation{Sheet: "orders", Row: 12}},
		baseURL: "/?source=l12-1"}
	cell, present := row.cell("F")
	if present || cell.Type != "blank" || row.cite(cell) != "/?source=l12-1&cell=F12" {
		t.Fatalf("unexpected sparse cell: %+v", cell)
	}
}

func TestIncompleteChartCache(t *testing.T) {
	var chart officeNode
	if err := xml.Unmarshal([]byte(`<numRef><numCache><ptCount val="3"/><pt idx="0"><v>10</v></pt><pt idx="2"><v>30</v></pt></numCache></numRef>`), &chart); err != nil {
		t.Fatal(err)
	}
	if points, complete := chartPoints(chart, nil); complete || len(points) != 2 {
		t.Fatalf("partial chart cache classified as complete: %+v", points)
	}
}

func TestCalculatorDecimalRounding(t *testing.T) {
	for _, test := range []struct{ expression, want string }{
		{"199.90 * 3 * 0.85", "509.75"},
		{"-1.005", "-1.01"},
		{"0.1 + 0.2", "0.30"},
	} {
		raw, _ := json.Marshal(object{"expression": test.expression, "scale": 2})
		got, err := calculateTool(raw)
		if err != nil || got["value"] != test.want {
			t.Fatalf("%s: got %v (%v), want %s", test.expression, got, err, test.want)
		}
	}
	for _, expression := range []string{"5/0", "2^3", "2%3", "math.Pow(2,3)", "0x1", "10 /* note */ +2", "2e4"} {
		raw, _ := json.Marshal(object{"expression": expression})
		if _, err := calculateTool(raw); err == nil {
			t.Errorf("accepted %s", expression)
		}
	}
}

func TestDateToolsUseFixedReference(t *testing.T) {
	now := time.Date(2027, 1, 4, 18, 15, 0, 0, time.UTC)
	for _, test := range []struct {
		name, raw, zone, field string
		want                   any
	}{
		{"current_time", `{}`, "Asia/Shanghai", "date", "2027-01-05"},
		{"current_time", `{"zone":"America/New_York"}`, "Asia/Shanghai", "date", "2027-01-04"},
		{"date_add", `{"date":"today","days":1}`, "Asia/Shanghai", "date", "2027-01-06"},
		{"date_add", `{"date":"2028-01-31","months":1}`, "Asia/Shanghai", "date", "2028-02-29"},
		{"date_diff", `{"start":"2027-03-13","end":"2027-03-15"}`, "America/New_York", "days", int64(2)},
		{"timezone_convert", `{"date":"2027-01-05","time":"09:00","from":"America/New_York","to":"Asia/Shanghai"}`, "", "target", "2027-01-05T22:00:00+08:00"},
		{"timezone_convert", `{"date":"2027-01-05","time":"23:00","from":"America/New_York","to":"Asia/Shanghai"}`, "", "dayOffset", int64(1)},
		{"timezone_convert", `{"date":"2027-11-07","time":"01:30","from":"America/New_York","to":"UTC","occurrence":"earlier"}`, "", "target", "2027-11-07T05:30:00Z"},
		{"timezone_convert", `{"date":"2027-11-07","time":"01:30","from":"America/New_York","to":"UTC","occurrence":"later"}`, "", "target", "2027-11-07T06:30:00Z"},
	} {
		out, err := dateTool(test.name, json.RawMessage(test.raw), now, test.zone)
		if err != nil || out[test.field] != test.want {
			t.Errorf("%s: got %v (%v), want %v", test.raw, out, err, test.want)
		}
	}
	for _, test := range []struct {
		raw  string
		want error
	}{
		{`{"date":"2027-03-14","time":"02:30","from":"America/New_York","to":"UTC"}`, errLocalMissing},
		{`{"date":"2027-11-07","time":"01:30","from":"America/New_York","to":"UTC"}`, errLocalRepeated},
		{`{"time":"09:00","from":"America/New_York","to":"UTC"}`, errToolClarify},
	} {
		if _, err := dateTool("timezone_convert", json.RawMessage(test.raw), now, "Asia/Shanghai"); !errors.Is(err, test.want) {
			t.Errorf("%s: got %v, want %v", test.raw, err, test.want)
		}
	}
	if zone := questionToolZone("Asia/Shanghai 今天是什么日期？", "America/New_York"); zone != "Asia/Shanghai" {
		t.Errorf("explicit time zone: %s", zone)
	}
}
