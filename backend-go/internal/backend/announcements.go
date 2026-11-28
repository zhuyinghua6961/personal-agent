package backend

import (
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const announcementColumns = "id, title, body, status, revision, starts_at, ends_at, created_at, updated_at"

var announcementMissing = problem(404, "ANNOUNCEMENT_NOT_FOUND", "Announcement not found")
var utcDate = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|\+00:00)$`)

type announcement struct {
	id, title, body, status string
	revision                int64
	start, end              *time.Time
	created, updated        time.Time
}

func scanAnnouncement(row rowScanner) (announcement, error) {
	var a announcement
	err := row.Scan(&a.id, &a.title, &a.body, &a.status, &a.revision, &a.start, &a.end, &a.created, &a.updated)
	return a, err
}

func (a announcement) public(now time.Time) object {
	display := a.status
	if a.status == "published" {
		switch {
		case a.start != nil && a.start.After(now):
			display = "scheduled"
		case a.end != nil && !a.end.After(now):
			display = "expired"
		default:
			display = "live"
		}
	}
	return object{"id": a.id, "title": a.title, "body": a.body, "status": a.status, "displayStatus": display,
		"revision": a.revision, "startsAt": nullableTime(a.start), "endsAt": nullableTime(a.end),
		"createdAt": isoTime(a.created), "updatedAt": isoTime(a.updated)}
}

func announcementDate(value any, field string) (time.Time, error) {
	raw := textValue(value)
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil || !utcDate.MatchString(raw) || t.Year() == 0 {
		return time.Time{}, invalid(field + " must be an ISO 8601 UTC timestamp")
	}
	return t, nil
}

func announcementPage(r *request) (int, *time.Time, *string, error) {
	limit, ok := pageLimit(r.query("limit"), 20, 0, true)
	if !ok {
		return 0, nil, nil, invalid("limit must be an integer from 1 to 100")
	}
	if cursor := r.query("cursor"); cursor != nil {
		var pair []string
		if !decodeCursor(*cursor, 128, &pair) || len(pair) != 2 || !uuidPattern.MatchString(pair[1]) {
			return 0, nil, nil, invalid("Invalid announcement cursor")
		}
		date, err := announcementDate(pair[0], "cursor")
		if err != nil {
			return 0, nil, nil, invalid("Invalid announcement cursor")
		}
		return limit, &date, &pair[1], nil
	}
	return limit, nil, nil, nil
}

func announcementText(body object, field string, max int) (string, error) {
	if !validText(body[field], max) {
		return "", invalid(fmt.Sprintf("%s must contain 1 to %d characters of text", field, max))
	}
	raw := textValue(body[field])
	if field == "body" {
		return raw, nil
	}
	return trim(raw), nil
}

func (s *Service) announcementRoutes(handle func(string, string, endpoint)) {
	const root = "/v1/admin/announcements"
	handle("GET", root, s.listAdminAnnouncements)
	handle("POST", root, s.createAnnouncement)
	handle("PATCH", root+"/{id}", s.changeAnnouncement("edit"))
	handle("POST", root+"/{id}/publish", s.changeAnnouncement("publish"))
	handle("POST", root+"/{id}/withdraw", s.changeAnnouncement("withdraw"))
	handle("GET", "/v1/announcements", s.listUserAnnouncements)
	handle("PUT", "/v1/announcements/{id}/read", s.readAnnouncement)
}

func (s *Service) listAdminAnnouncements(r *request) error {
	now := time.Now().Truncate(time.Millisecond)
	status := r.query("status")
	if status != nil && !oneOf(*status, "draft", "published", "withdrawn", "scheduled", "live", "expired") {
		return invalid("Invalid announcement status")
	}
	limit, after, id, err := announcementPage(r)
	if err != nil {
		return err
	}
	items, err := queryRows(r.Context(), s.db, `SELECT `+announcementColumns+` FROM announcements
		WHERE ($1::text IS NULL OR status = $1 OR (status = 'published' AND CASE $1
			WHEN 'scheduled' THEN starts_at > $2 WHEN 'live' THEN starts_at <= $2 AND (ends_at IS NULL OR ends_at > $2)
			WHEN 'expired' THEN ends_at <= $2 ELSE false END))
		AND ($3::timestamptz IS NULL OR (created_at, id) < ($3, $4::uuid))
		ORDER BY created_at DESC, id DESC LIMIT $5`, func(row rowScanner) (object, error) {
		a, err := scanAnnouncement(row)
		return a.public(now), err
	}, status, now, after, id, limit+1)
	if err != nil {
		return err
	}
	return r.json(200, page(items, limit, func(a object) string { return encodeCursor([]any{a["createdAt"], a["id"]}) }))
}

func (s *Service) listUserAnnouncements(r *request) error {
	limit, after, id, err := announcementPage(r)
	if err != nil {
		return err
	}
	items, err := queryRows(r.Context(), s.db, `SELECT a.id, a.title, a.body, a.starts_at, a.ends_at, r.read_at
		FROM announcements a LEFT JOIN announcement_reads r ON r.announcement_id = a.id AND r.account_id = $1
		WHERE a.status = 'published' AND a.starts_at <= $2 AND (a.ends_at IS NULL OR a.ends_at > $2)
		AND ($3::timestamptz IS NULL OR (a.starts_at, a.id) < ($3, $4::uuid))
		ORDER BY a.starts_at DESC, a.id DESC LIMIT $5`, func(row rowScanner) (object, error) {
		var id, title, body string
		var start time.Time
		var end, read *time.Time
		err := row.Scan(&id, &title, &body, &start, &end, &read)
		return object{"id": id, "title": title, "body": body, "startsAt": isoTime(start), "endsAt": nullableTime(end), "readAt": nullableTime(read)}, err
	}, r.account.ID, time.Now().Truncate(time.Millisecond), after, id, limit+1)
	if err != nil {
		return err
	}
	return r.json(200, page(items, limit, func(a object) string { return encodeCursor([]any{a["startsAt"], a["id"]}) }))
}

func (s *Service) createAnnouncement(r *request) error {
	input, err := r.body(0, false, invalid("Expected a JSON object"), nil)
	if err != nil {
		return err
	}
	title, err := announcementText(input, "title", 200)
	if err != nil {
		return err
	}
	body, err := announcementText(input, "body", 20000)
	if err != nil {
		return err
	}
	now := time.Now().Truncate(time.Millisecond)
	a, err := scanAnnouncement(s.db.QueryRow(r.Context(), `INSERT INTO announcements (id, title, body, created_at, updated_at)
		VALUES ($1, $2, $3, $4, $4) RETURNING `+announcementColumns, uuid.NewString(), title, body, now))
	if err != nil {
		return err
	}
	return r.json(201, a.public(now))
}

func (s *Service) changeAnnouncement(action string) endpoint {
	return func(r *request) error {
		id, ctx := r.param("id"), r.Context()
		if !uuidPattern.MatchString(id) {
			return announcementMissing
		}
		input, err := r.body(0, false, invalid("Expected a JSON object"), nil)
		if err != nil {
			return err
		}
		revision := integer(input["revision"], 1<<31-1)
		if revision == 0 {
			return invalid("revision must be a positive integer")
		}
		var reason *string
		var title, body *string
		var start, end *time.Time
		status := "draft"
		switch action {
		case "edit":
			if _, ok := input["title"]; ok {
				t, err := announcementText(input, "title", 200)
				if err != nil {
					return err
				}
				title = &t
			}
			if _, ok := input["body"]; ok {
				b, err := announcementText(input, "body", 20000)
				if err != nil {
					return err
				}
				body = &b
			}
			if title == nil && body == nil {
				return invalid("Expected title or body")
			}
		case "publish":
			if raw, ok := input["startsAt"]; ok {
				t, err := announcementDate(raw, "startsAt")
				if err != nil {
					return err
				}
				start = &t
			}
			if raw := input["endsAt"]; raw != nil {
				t, err := announcementDate(raw, "endsAt")
				if err != nil {
					return err
				}
				end = &t
			}
		case "withdraw":
			status = "published"
			text, err := announcementText(input, "reason", 500)
			if err != nil {
				return err
			}
			reason = &text
		}
		result, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (object, error) {
			a, err := scanAnnouncement(tx.QueryRow(ctx, "SELECT "+announcementColumns+" FROM announcements WHERE id = $1 FOR UPDATE", id))
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, announcementMissing
			}
			if err != nil {
				return nil, err
			}
			if a.revision != revision {
				return nil, problem(409, "REVISION_CONFLICT", "Announcement has changed")
			}
			if a.status != status {
				return nil, problem(409, "INVALID_STATUS_TRANSITION", "Announcement status does not allow this operation")
			}
			now := time.Now().Truncate(time.Millisecond)
			var changes object
			switch action {
			case "edit":
				if title != nil {
					a.title = *title
				}
				if body != nil {
					a.body = *body
				}
			case "publish":
				if start == nil {
					start = &now
				}
				if end != nil && !end.After(*start) {
					return nil, invalid("endsAt must be later than startsAt")
				}
				a.status, a.start, a.end = "published", start, end
				changes = object{"startsAt": isoTime(*start), "endsAt": nullableTime(end)}
			case "withdraw":
				a.status = "withdrawn"
			}
			a, err = scanAnnouncement(tx.QueryRow(ctx, `UPDATE announcements SET title=$2, body=$3, status=$4, starts_at=$5,
				ends_at=$6, updated_at=$7, revision=revision+1 WHERE id=$1 RETURNING `+announcementColumns,
				id, a.title, a.body, a.status, a.start, a.end, now))
			if err == nil && action != "edit" {
				err = audit(ctx, tx, r.account.ID, r.id, "announcement."+action, id, "success", changes, reason)
			}
			return a.public(now), err
		})
		if err != nil {
			return err
		}
		return r.json(200, result)
	}
}

func (s *Service) readAnnouncement(r *request) error {
	id, ctx := r.param("id"), r.Context()
	if !uuidPattern.MatchString(id) {
		return announcementMissing
	}
	read, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (time.Time, error) {
		var status string
		var start, end *time.Time
		err := tx.QueryRow(ctx, "SELECT status, starts_at, ends_at FROM announcements WHERE id=$1 FOR SHARE", id).
			Scan(&status, &start, &end)
		now := time.Now().Truncate(time.Millisecond)
		if errors.Is(err, pgx.ErrNoRows) {
			return time.Time{}, announcementMissing
		}
		if err != nil {
			return time.Time{}, err
		}
		if status != "published" || start == nil || start.After(now) || end != nil && !end.After(now) {
			return time.Time{}, announcementMissing
		}
		var at time.Time
		err = tx.QueryRow(ctx, `INSERT INTO announcement_reads (account_id, announcement_id, read_at)
			VALUES ($1,$2,$3) ON CONFLICT (account_id, announcement_id) DO NOTHING RETURNING read_at`, r.account.ID, id, now).Scan(&at)
		if errors.Is(err, pgx.ErrNoRows) {
			err = tx.QueryRow(ctx, "SELECT read_at FROM announcement_reads WHERE account_id=$1 AND announcement_id=$2", r.account.ID, id).Scan(&at)
		}
		return at, err
	})
	if err != nil {
		return err
	}
	return r.json(200, object{"readAt": isoTime(read)})
}
