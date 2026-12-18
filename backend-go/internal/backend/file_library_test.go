package backend

import (
	"strings"
	"testing"
	"time"
)

func TestFileLibraryCursorRoundTrip(t *testing.T) {
	now := time.Date(2026, 12, 18, 5, 30, 12, 123456000, time.UTC)
	const id = "11111111-2222-3333-4444-555555555555"
	cursor := formatFileLibraryCursor(now, id)
	gotTime, gotID, ok := parseFileLibraryCursor(cursor)
	if !ok {
		t.Fatalf("expected valid cursor, got ok=false for %q", cursor)
	}
	if !gotTime.Equal(now) || gotID != id {
		t.Fatalf("round trip mismatch: got (%v, %q), want (%v, %q)", gotTime, gotID, now, id)
	}
	for _, invalid := range []string{"bad", "not-a-time|" + id, now.Format(time.RFC3339) + "|not-a-uuid"} {
		if _, _, ok := parseFileLibraryCursor(invalid); ok {
			t.Errorf("expected invalid cursor %q to be rejected", invalid)
		}
	}
}

func TestFileLibraryKindPredicate(t *testing.T) {
	for _, valid := range []string{"", "all", "pdf", "word", "excel", "image", "markdown", "other"} {
		sql, ok := fileLibraryKindPredicate(valid)
		if !ok {
			t.Errorf("expected kind %q to be accepted", valid)
		}
		if valid != "" && valid != "all" && sql == "" {
			t.Errorf("expected non-empty predicate for kind %q", valid)
		}
	}
	if _, ok := fileLibraryKindPredicate("exe"); ok {
		t.Error("expected unknown kind to be rejected")
	}
	if got := escapeLikePattern(`100%_report\final`); got != `100\%\_report\\final` {
		t.Errorf("unexpected escaped pattern %q", got)
	}
	if sql, _ := fileLibraryKindPredicate("other"); !strings.HasPrefix(sql, "NOT (") {
		t.Errorf("expected other predicate to negate known kinds, got %q", sql)
	}
}
