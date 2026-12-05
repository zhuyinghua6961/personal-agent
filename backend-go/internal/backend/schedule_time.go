package backend

import (
	"errors"
	"strings"
	"time"

	"github.com/robfig/cron/v3"
	_ "time/tzdata"
)

type scheduleSpec struct {
	Type            string     `json:"type"`
	Timezone        string     `json:"timeZone"`
	RunAt           *time.Time `json:"runAt,omitempty"`
	Expression      string     `json:"expression,omitempty"`
	AnchorAt        *time.Time `json:"anchorAt,omitempty"`
	IntervalSeconds int        `json:"intervalSeconds,omitempty"`
}

var scheduleParser = cron.NewParser(cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow)
var invalidSchedule = errors.New("invalid schedule")

func (spec scheduleSpec) next(after time.Time) (time.Time, error) {
	loc, err := time.LoadLocation(spec.Timezone)
	if err != nil || spec.Timezone == "" || spec.Timezone == "Local" {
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
		plan, err := scheduleParser.Parse("CRON_TZ=" + loc.String() + " " + spec.Expression)
		if err != nil {
			return time.Time{}, invalidSchedule
		}
		next := plan.Next(after)
		// A fall-back transition can expose a second instant for the same local minute.
		// Skip the second copy even when the scheduler restarted in between.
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
	default:
		return time.Time{}, invalidSchedule
	}
	return time.Time{}, nil
}
