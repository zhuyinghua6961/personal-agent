package backend

import (
	"bytes"
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"math/big"
	"regexp"
	"strings"
	"time"
	_ "time/tzdata"
)

type toolRequest struct {
	Name string          `json:"name"`
	Args json.RawMessage `json:"args"`
}

type toolResult struct {
	Name   string `json:"name"`
	Status string `json:"status"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
}

func decodeToolArgs(raw json.RawMessage, result any) error {
	if len(raw) == 0 || len(raw) > 4096 || !json.Valid(raw) || bytes.TrimSpace(raw)[0] != '{' {
		return errToolInput
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if d.Decode(result) != nil {
		return errToolInput
	}
	return nil
}

type toolError struct{ code, message string }

func (e *toolError) Error() string { return e.message }

var (
	errToolInput     = &toolError{"TOOL_INVALID_INPUT", "工具参数无效。请确认原问题中的范围、单位或格式。"}
	errToolClarify   = &toolError{"TOOL_CLARIFICATION_REQUIRED", "缺少明确的日期、时区、工作表、列或单位。请先向用户确认。"}
	errLocalMissing  = &toolError{"TOOL_LOCAL_TIME_MISSING", "该本地时间因时钟调整而不存在，请用户确认新的时间。"}
	errLocalRepeated = &toolError{"TOOL_LOCAL_TIME_REPEATED", "该本地时间对应两个时刻，请用户确认第一次或第二次。"}
	errToolLimit     = &toolError{"TOOL_LIMIT", "数据或结果超出工具限制，请缩小范围。"}
)

var (
	decimalLiteral      = regexp.MustCompile(`^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$`)
	tableDecimalLiteral = regexp.MustCompile(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]{1,3})?$`)
	zoneName            = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_+.-]*(?:/[A-Za-z0-9_+.-]+)*$`)
)

func calculateTool(raw json.RawMessage) (object, error) {
	var a struct {
		Expression string `json:"expression"`
		Scale      *int   `json:"scale"`
	}
	if err := decodeToolArgs(raw, &a); err != nil {
		return nil, err
	}
	if len(a.Expression) > 256 || strings.Contains(a.Expression, "/*") || strings.Contains(a.Expression, "//") {
		return nil, errToolInput
	}
	node, err := parser.ParseExpr(a.Expression)
	if err != nil {
		return nil, errToolInput
	}
	value, err := calculateNode(node)
	if err != nil {
		return nil, err
	}
	scale := 10
	if a.Scale != nil {
		scale = *a.Scale
	}
	if scale < 0 || scale > 12 {
		return nil, errToolInput
	}
	number := value.FloatString(scale)
	if a.Scale == nil && strings.Contains(number, ".") {
		number = strings.TrimRight(strings.TrimRight(number, "0"), ".")
	}
	if strings.HasPrefix(number, "-") && strings.Trim(number[1:], "0.") == "" {
		number = number[1:]
	}
	return object{"value": number, "exact": value.RatString(), "scale": scale, "rounding": "整式计算，最终四舍五入（中点远离零）"}, nil
}

func calculateNode(node ast.Expr) (*big.Rat, error) {
	switch n := node.(type) {
	case *ast.ParenExpr:
		return calculateNode(n.X)
	case *ast.BasicLit:
		if decimalLiteral.MatchString(n.Value) && len(n.Value) <= 48 {
			value, ok := new(big.Rat).SetString(n.Value)
			if ok {
				return value, nil
			}
		}
	case *ast.UnaryExpr:
		if n.Op == token.ADD || n.Op == token.SUB {
			value, err := calculateNode(n.X)
			if err == nil && n.Op == token.SUB {
				value.Neg(value)
			}
			return value, err
		}
	case *ast.BinaryExpr:
		left, err := calculateNode(n.X)
		if err != nil {
			return nil, err
		}
		right, err := calculateNode(n.Y)
		if err != nil {
			return nil, err
		}
		switch n.Op {
		case token.ADD:
			return left.Add(left, right), nil
		case token.SUB:
			return left.Sub(left, right), nil
		case token.MUL:
			return left.Mul(left, right), nil
		case token.QUO:
			if right.Sign() == 0 {
				return nil, &toolError{"TOOL_ZERO_DIVISOR", "除数不能为零。"}
			}
			return left.Quo(left, right), nil
		}
	}
	return nil, errToolInput
}

func loadToolZone(name string) (*time.Location, error) {
	if name == "" || name == "UTC" {
		return time.UTC, nil
	}
	if name == "Local" || len(name) > 80 || !zoneName.MatchString(name) || strings.Contains(name, "..") {
		return nil, errToolInput
	}
	loc, err := time.LoadLocation(name)
	if err != nil {
		return nil, errToolInput
	}
	return loc, nil
}

var questionZone = regexp.MustCompile(`[A-Za-z][A-Za-z0-9_+.-]*(?:/[A-Za-z0-9_+.-]+)+`)

func questionToolZone(question, fallback string) string {
	var selected string
	for _, name := range questionZone.FindAllString(urlPattern.ReplaceAllString(question, ""), -1) {
		name = strings.TrimRight(name, ".")
		if _, err := loadToolZone(name); err != nil {
			continue
		}
		if selected != "" && name != selected {
			return fallback
		}
		selected = name
	}
	if selected != "" {
		return selected
	}
	return fallback
}

func effectiveToolZone(name, fallback string) (*time.Location, error) {
	if name == "" {
		name = fallback
	}
	return loadToolZone(name)
}

func toolDate(value string, now time.Time, loc *time.Location) (time.Time, error) {
	if value == "today" {
		value = now.In(loc).Format(time.DateOnly)
	}
	date, err := time.Parse(time.DateOnly, value)
	if err != nil || date.Year() < 1 || date.Year() > 9999 {
		return time.Time{}, errToolClarify
	}
	return date, nil
}

func localToolTime(wall time.Time, loc *time.Location, occurrence string) (time.Time, error) {
	if !oneOf(occurrence, "", "earlier", "later") {
		return time.Time{}, errToolInput
	}
	start, end := wall.Add(-48*time.Hour), wall.Add(48*time.Hour)
	var matches []time.Time
	for t := start; t.Before(end); {
		local := t.In(loc)
		_, offset := local.Zone()
		_, next := local.ZoneBounds()
		candidate := wall.Add(-time.Duration(offset) * time.Second)
		if !candidate.Before(t) && (next.IsZero() || candidate.Before(next)) {
			matches = append(matches, candidate.In(loc))
		}
		if next.IsZero() || !next.After(t) {
			break
		}
		t = next
	}
	if len(matches) == 0 {
		return time.Time{}, errLocalMissing
	}
	if len(matches) > 1 && occurrence == "" {
		return time.Time{}, errLocalRepeated
	}
	if occurrence == "later" {
		return matches[len(matches)-1], nil
	}
	return matches[0], nil
}

func dateTool(name string, raw json.RawMessage, now time.Time, userZone string) (object, error) {
	switch name {
	case "current_time":
		var a struct {
			Zone string `json:"zone"`
		}
		if err := decodeToolArgs(raw, &a); err != nil {
			return nil, err
		}
		loc, err := effectiveToolZone(a.Zone, userZone)
		if err != nil {
			return nil, err
		}
		current := now.In(loc)
		return object{"time": current.Format(time.RFC3339), "date": current.Format(time.DateOnly), "weekday": current.Weekday().String(), "zone": loc.String()}, nil
	case "date_add":
		var a struct {
			Date   string `json:"date"`
			Zone   string `json:"zone"`
			Days   int    `json:"days"`
			Months int    `json:"months"`
			Years  int    `json:"years"`
		}
		if err := decodeToolArgs(raw, &a); err != nil {
			return nil, err
		}
		if a.Days < -365000 || a.Days > 365000 || a.Months < -12000 || a.Months > 12000 || a.Years < -1000 || a.Years > 1000 {
			return nil, errToolLimit
		}
		loc, err := effectiveToolZone(a.Zone, userZone)
		if err != nil {
			return nil, err
		}
		date, err := toolDate(a.Date, now, loc)
		if err != nil {
			return nil, err
		}
		month := time.Date(date.Year(), date.Month(), 1, 0, 0, 0, 0, time.UTC).AddDate(a.Years, a.Months, 0)
		last := month.AddDate(0, 1, -1).Day()
		next := month.AddDate(0, 0, min(date.Day(), last)-1+a.Days)
		if next.Year() < 1 || next.Year() > 9999 {
			return nil, errToolLimit
		}
		return object{"date": next.Format(time.DateOnly), "from": date.Format(time.DateOnly), "zone": loc.String(), "rule": "先加年和月，必要时取目标月最后一天，再加日"}, nil
	case "date_diff":
		var a struct {
			Start string `json:"start"`
			End   string `json:"end"`
			Zone  string `json:"zone"`
		}
		if err := decodeToolArgs(raw, &a); err != nil {
			return nil, err
		}
		loc, err := effectiveToolZone(a.Zone, userZone)
		if err != nil {
			return nil, err
		}
		start, err := toolDate(a.Start, now, loc)
		if err != nil {
			return nil, err
		}
		end, err := toolDate(a.End, now, loc)
		if err != nil {
			return nil, err
		}
		return object{"days": (end.Unix() - start.Unix()) / 86400, "start": start.Format(time.DateOnly), "end": end.Format(time.DateOnly), "zone": loc.String(), "rule": "自然日差，结束日期减开始日期"}, nil
	case "timezone_convert":
		var a struct {
			Date       string `json:"date"`
			Time       string `json:"time"`
			From       string `json:"from"`
			To         string `json:"to"`
			Occurrence string `json:"occurrence"`
		}
		if err := decodeToolArgs(raw, &a); err != nil {
			return nil, err
		}
		if a.To == "" || (a.From == "" && userZone == "") {
			return nil, errToolClarify
		}
		from, err := effectiveToolZone(a.From, userZone)
		if err != nil {
			return nil, err
		}
		to, err := loadToolZone(a.To)
		if err != nil {
			return nil, err
		}
		date, err := toolDate(a.Date, now, from)
		if err != nil {
			return nil, err
		}
		clock, err := time.Parse("15:04:05", a.Time)
		if len(a.Time) == 5 {
			clock, err = time.Parse("15:04", a.Time)
		}
		if err != nil || (len(a.Time) != 5 && len(a.Time) != 8) {
			return nil, errToolClarify
		}
		wall := date.Add(time.Duration(clock.Hour()*3600+clock.Minute()*60+clock.Second()) * time.Second)
		instant, err := localToolTime(wall, from, a.Occurrence)
		if err != nil {
			return nil, err
		}
		target := instant.In(to)
		return object{"source": instant.Format(time.RFC3339), "sourceZone": from.String(), "target": target.Format(time.RFC3339), "targetZone": to.String(), "dayOffset": (calendarDate(target).Unix() - date.Unix()) / 86400}, nil
	}
	return nil, errToolInput
}

func calendarDate(t time.Time) time.Time {
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
}

func validateToolRequest(call toolRequest) bool {
	if !oneOf(call.Name, "calculator", "current_time", "date_add", "date_diff", "timezone_convert", "table_read", "table_filter", "table_group", "table_reconcile") {
		return false
	}
	var args map[string]json.RawMessage
	return decodeToolArgs(call.Args, &args) == nil && uniqueToolFields(call.Args)
}

func uniqueToolFields(raw json.RawMessage) bool {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	var scan func(int) error
	scan = func(depth int) error {
		if depth > 8 {
			return errToolInput
		}
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		switch token {
		case json.Delim('{'):
			seen := map[string]bool{}
			for decoder.More() {
				key, err := decoder.Token()
				if err != nil {
					return err
				}
				name, ok := key.(string)
				if !ok || seen[name] {
					return errToolInput
				}
				seen[name] = true
				if err := scan(depth + 1); err != nil {
					return err
				}
			}
			_, err = decoder.Token()
		case json.Delim('['):
			for decoder.More() {
				if err := scan(depth + 1); err != nil {
					return err
				}
			}
			_, err = decoder.Token()
		case nil:
			return errToolInput
		}
		return err
	}
	if err := scan(0); err != nil {
		return false
	}
	_, err := decoder.Token()
	return errors.Is(err, io.EOF)
}

func basicToolFailure(err error) (string, string) {
	var failure *toolError
	if errors.As(err, &failure) {
		return failure.code, failure.message
	}
	return "TOOL_FAILED", "工具执行失败，请重试。"
}
