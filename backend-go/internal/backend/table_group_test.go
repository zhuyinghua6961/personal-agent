package backend

import (
	"encoding/json"
	"testing"
)

func TestTableGroupReportsDuplicatesOnlyByRecordKey(t *testing.T) {
	rows := func(ids ...string) []tableRow {
		data := make([]tableRow, len(ids))
		for i, id := range ids {
			data[i] = tableRow{documentSegment: documentSegment{Location: &documentLocation{Row: i + 2, Cells: []documentCell{
				{Column: "Region", Type: "text", Value: "South"},
				{Column: "Order", Type: "text", Value: id},
				{Column: "Quantity", Type: "number", Value: "2"},
			}}}, baseURL: "/fixture"}
		}
		return data
	}
	for _, test := range []struct {
		name, key string
		ids       []string
		repeated  int
	}{
		{"ordinary grouping", "", []string{"001", "002", "003"}, 0},
		{"unique records", "Order", []string{"001", "002", "003"}, 0},
		{"repeated business key", "Order", []string{"001", "002", "001"}, 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			args, err := json.Marshal(object{"range": tableRange{File: 1, Start: 2, End: 4}, "key": "Region", "amount": "Quantity", "uniqueBy": test.key})
			if err != nil {
				t.Fatal(err)
			}
			_, value, err := executeTableTool(toolRequest{Name: "table_group", Args: args}, func(tableRange) ([]tableRow, error) {
				return rows(test.ids...), nil
			})
			if err != nil {
				t.Fatal(err)
			}
			result := value.(object)
			if result["groups"].([]object)[0]["sum"] != "6" || result["issues"].(tableIssues).Counts["duplicateKeys"] != 0 {
				t.Fatalf("unexpected grouping result: %+v", result)
			}
			if test.key == "" {
				if _, ok := result["recordIssues"]; ok {
					t.Fatalf("ran duplicate-record check without a record key: %+v", result)
				}
			} else if got := result["recordIssues"].(tableIssues).Counts["duplicateRecords"]; got != test.repeated {
				t.Errorf("duplicate records=%d, want %d", got, test.repeated)
			}
		})
	}
}
