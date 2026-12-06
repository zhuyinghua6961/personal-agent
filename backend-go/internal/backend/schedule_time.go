package backend

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/robfig/cron/v3"
	_ "time/tzdata"
)

type scheduleSpec struct {
	Type            string         `json:"type"`
	Timezone        string         `json:"timeZone"`
	RunAt           *time.Time     `json:"runAt,omitempty"`
	Expression      string         `json:"expression,omitempty"`
	AnchorAt        *time.Time     `json:"anchorAt,omitempty"`
	IntervalSeconds int            `json:"intervalSeconds,omitempty"`
	Frequency       string         `json:"frequency,omitempty"`
	Times           []calendarTime `json:"times,omitempty"`
}

type calendarTime struct {
	Day  int    `json:"day,omitempty"`
	Time string `json:"time"`
}

var scheduleParser = cron.NewParser(cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow)
var invalidSchedule = errors.New("invalid schedule")

func (spec scheduleSpec) next(after time.Time) (time.Time, error) {
	loc, err := time.LoadLocation(spec.Timezone)
	if err != nil || spec.Timezone == "" || spec.Timezone == "Local" {
		return time.Time{}, invalidSchedule
	}
	if spec.Type != "calendar" && (spec.Frequency != "" || len(spec.Times) != 0) {
		return time.Time{}, invalidSchedule
	}
	switch spec.Type {
	case "once":
		if spec.RunAt == nil || spec.RunAt.IsZero() || spec.Expression != "" || spec.AnchorAt != nil || spec.IntervalSeconds != 0 {
			return time.Time{}, invalidSchedule
		}
		if spec.RunAt.After(after) {
			return spec.RunAt.UTC(), nil
		}
	case "interval":
		if spec.AnchorAt == nil || spec.AnchorAt.IsZero() || spec.IntervalSeconds < 300 || spec.IntervalSeconds > 366*86400 ||
			spec.RunAt != nil || spec.Expression != "" {
			return time.Time{}, invalidSchedule
		}
		anchor := spec.AnchorAt.UTC()
		step := time.Duration(spec.IntervalSeconds) * time.Second
		if after.Before(anchor) {
			return anchor, nil
		}
		return anchor.Add((after.Sub(anchor)/step + 1) * step), nil
	case "cron":
		if len(strings.Fields(spec.Expression)) != 5 || len(spec.Expression) > 128 ||
			spec.RunAt != nil || spec.AnchorAt != nil || spec.IntervalSeconds != 0 {
			return time.Time{}, invalidSchedule
		}
		return nextCron(after, loc, spec.Expression)
	case "calendar":
		return spec.nextCalendar(after, loc)
	default:
		return time.Time{}, invalidSchedule
	}
	return time.Time{}, nil
}

func (spec scheduleSpec) nextCalendar(after time.Time, loc *time.Location) (time.Time, error) {
	if len(spec.Times) == 0 || len(spec.Times) > 48 || spec.RunAt != nil || spec.AnchorAt != nil ||
		spec.Expression != "" || spec.IntervalSeconds != 0 {
		return time.Time{}, invalidSchedule
	}
	var next time.Time
	for _, slot := range spec.Times {
		clock, err := time.Parse("15:04", slot.Time)
		if err != nil || clock.Format("15:04") != slot.Time {
			return time.Time{}, invalidSchedule
		}
		dom, dow := "*", "*"
		switch spec.Frequency {
		case "daily":
			if slot.Day != 0 {
				return time.Time{}, invalidSchedule
			}
		case "weekly":
			if slot.Day < 1 || slot.Day > 7 {
				return time.Time{}, invalidSchedule
			}
			dow = fmt.Sprint(slot.Day % 7)
		case "monthly":
			if slot.Day < 1 || slot.Day > 31 {
				return time.Time{}, invalidSchedule
			}
			dom = fmt.Sprint(slot.Day)
		default:
			return time.Time{}, invalidSchedule
		}
		at, err := nextCron(after, loc, fmt.Sprintf("%d %d %s * %s", clock.Minute(), clock.Hour(), dom, dow))
		if err != nil {
			return time.Time{}, err
		}
		if !at.IsZero() && (next.IsZero() || at.Before(next)) {
			next = at
		}
	}
	return next, nil
}

func nextCron(after time.Time, loc *time.Location, expression string) (time.Time, error) {
	plan, err := scheduleParser.Parse("CRON_TZ=" + loc.String() + " " + expression)
	if err != nil {
		return time.Time{}, invalidSchedule
	}
	next := plan.Next(after)
	// Skip the second copy of a local minute at a fall-back transition.
	for !next.IsZero() {
		local := next.In(loc)
		_, offset := local.Zone()
		_, earlier := next.Add(-24 * time.Hour).In(loc).Zone()
		if earlier <= offset {
			break
		}
		previous := next.Add(time.Duration(offset-earlier) * time.Second).In(loc)
		if local.Format("2006-01-02 15:04") != previous.Format("2006-01-02 15:04") {
			break
		}
		next = plan.Next(next)
	}
	return next.UTC(), nil
}
