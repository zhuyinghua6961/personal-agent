package backend

import (
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const requirementColumns = "id, title, description, status, due_date, completed_at, revision, created_at, updated_at"

var requirementMissing = problem(http.StatusNotFound, "REQUIREMENT_NOT_FOUND", "Requirement not found")
var requirementBodyTooLarge = problem(http.StatusRequestEntityTooLarge, "REQUEST_TOO_LARGE", "Requirement request is too large")

type requirementRecord struct {
	id, title, status string
	description       *string
	due, completed    *time.Time
	revision          int64
	created, updated  time.Time
}

func scanRequirement(row rowScanner) (requirementRecord, error) {
	var item requirementRecord
	err := row.Scan(&item.id, &item.title, &item.description, &item.status, &item.due, &item.completed,
		&item.revision, &item.created, &item.updated)
	return item, err
}

func (item requirementRecord) public() object {
	var dueDate *string
	if item.due != nil {
		date := item.due.Format(time.DateOnly)
		dueDate = &date
	}
	return object{"id": item.id, "title": item.title, "description": item.description, "status": item.status,
		"dueDate": dueDate, "completedAt": nullableTime(item.completed), "revision": item.revision,
		"createdAt": isoTime(item.created), "updatedAt": isoTime(item.updated)}
}

func (s *Service) requirementRoutes(handle func(string, string, endpoint)) {
	const root = "/v1/admin/requirements"
	handle(http.MethodGet, root, s.listRequirements(false))
	handle(http.MethodPost, root, s.createRequirement)
	handle(http.MethodPatch, root+"/{id}", s.editRequirement)
	handle(http.MethodPut, root+"/{id}/completion", s.completeRequirement)
	handle(http.MethodGet, root+"/candidates", s.listRequirements(true))
	handle(http.MethodPost, root+"/import", s.importRequirements)
}

func (s *Service) listRequirements(candidates bool) endpoint {
	return func(r *request) error {
		status := "pending"
		if candidates {
			status = "candidate"
		} else if selected := r.query("status"); selected != nil {
			if !oneOf(*selected, "pending", "completed") {
				return invalid("Invalid requirement status")
			}
			status = *selected
		}
		limit, ok := pageLimit(r.query("limit"), 20, 3, false)
		if !ok {
			return invalid("limit must be an integer from 1 to 100")
		}
		var query string
		if value := r.query("q"); value != nil && trim(*value) != "" {
			if !validText(*value, 200) {
				return invalid("Invalid requirement search")
			}
			query = trim(*value)
		}
		var after *time.Time
		var afterID *string
		if cursor := r.query("cursor"); cursor != nil {
			var pair []string
			if !decodeCursor(*cursor, 128, &pair) || len(pair) != 2 || !uuidPattern.MatchString(pair[1]) {
				return invalid("Invalid requirement cursor")
			}
			at, err := time.Parse(iso, pair[0])
			if err != nil || at.Year() == 0 {
				return invalid("Invalid requirement cursor")
			}
			after, afterID = &at, &pair[1]
		}
		items, err := queryRows(r.Context(), s.db, `SELECT `+requirementColumns+` FROM requirements
			WHERE status=$1 AND ($2='' OR strpos(lower(title), lower($2))>0)
			AND ($3::timestamptz IS NULL OR (created_at, id)<($3, $4::uuid))
			ORDER BY created_at DESC, id DESC LIMIT $5`, func(row rowScanner) (object, error) {
			item, err := scanRequirement(row)
			return item.public(), err
		}, status, query, after, afterID, limit+1)
		if err != nil {
			return err
		}
		return r.json(http.StatusOK, page(items, limit, func(item object) string {
			return encodeCursor([]any{item["createdAt"], item["id"]})
		}))
	}
}

func readRequirementFields(r *request, input object) (requirementRecord, error) {
	var fields requirementRecord
	if value, present := input["title"]; present {
		if !validText(value, 200) || !wellFormedField(r.rawBody, "title") {
			return fields, invalid("title must contain 1 to 200 characters of text")
		}
		fields.title = trim(textValue(value))
	}
	if value := input["description"]; value != nil {
		if !wellFormedField(r.rawBody, "description") {
			return fields, invalid("description must be text or null")
		}
		description := trim(textValue(value))
		if description != "" {
			if !validText(description, 4000) {
				return fields, invalid("description must contain at most 4000 characters of text")
			}
			fields.description = &description
		}
	}
	if value := input["dueDate"]; value != nil {
		raw := textValue(value)
		date, err := time.Parse(time.DateOnly, raw)
		if err != nil || date.Year() == 0 || date.Format(time.DateOnly) != raw {
			return fields, invalid("dueDate must be a calendar date in YYYY-MM-DD format or null")
		}
		fields.due = &date
	}
	return fields, nil
}

func (s *Service) createRequirement(r *request) error {
	input, err := r.body(32<<10, true, invalid("Expected a JSON object"), requirementBodyTooLarge)
	if err != nil {
		return err
	}
	if !allowedFields(input, "title", "description", "dueDate", "status", "completedAt") {
		return invalid("Unexpected requirement fields")
	}
	fields, err := readRequirementFields(r, input)
	if err != nil {
		return err
	}
	if fields.title == "" {
		return invalid("title is required")
	}
	fields.status = "pending"
	if status, present := input["status"]; present {
		fields.status = textValue(status)
		if !oneOf(fields.status, "pending", "completed") {
			return invalid("Invalid requirement status")
		}
	}
	if value := input["completedAt"]; value != nil {
		at, err := time.Parse(time.RFC3339, textValue(value))
		if fields.status != "completed" || err != nil || at.UTC().Year() < 1 || at.UTC().Year() > 9999 {
			return invalid("completedAt requires completed status and an ISO 8601 timestamp")
		}
		fields.completed = &at
	}
	key := r.Request.Header.Get("Idempotency-Key")
	if !validText(key, 200) {
		return invalid("Idempotency-Key is required and must be at most 200 characters")
	}

	ctx, actor := r.Context(), r.account.ID
	status := http.StatusCreated
	item, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (requirementRecord, error) {
		item, err := scanRequirement(tx.QueryRow(ctx, `INSERT INTO requirements
			(id, title, description, status, due_date, completed_at, created_by, creation_key)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (created_by, creation_key) DO NOTHING RETURNING `+
			requirementColumns, uuid.NewString(), fields.title, fields.description, fields.status, fields.due, fields.completed, actor, key))
		if errors.Is(err, pgx.ErrNoRows) {
			status = http.StatusOK
			return scanRequirement(tx.QueryRow(ctx, "SELECT "+requirementColumns+" FROM requirements WHERE created_by=$1 AND creation_key=$2", actor, key))
		}
		if err != nil {
			return item, err
		}
		return item, audit(ctx, tx, actor, r.id, "requirement.create", item.id, "success", nil, nil)
	})
	if err != nil {
		return err
	}
	return r.json(status, item.public())
}

func (s *Service) editRequirement(r *request) error {
	id := r.param("id")
	if !uuidPattern.MatchString(id) {
		return requirementMissing
	}
	input, err := r.body(32<<10, true, invalid("Expected a JSON object"), requirementBodyTooLarge)
	if err != nil {
		return err
	}
	revision := integer(input["revision"], 1<<31-1)
	if revision == 0 || len(input) < 2 || !allowedFields(input, "revision", "title", "description", "dueDate") {
		return invalid("Expected revision and at least one requirement field")
	}
	fields, err := readRequirementFields(r, input)
	if err != nil {
		return err
	}
	_, updateDescription := input["description"]
	_, updateDueDate := input["dueDate"]

	ctx := r.Context()
	item, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (requirementRecord, error) {
		var currentRevision int64
		err := tx.QueryRow(ctx, "SELECT revision FROM requirements WHERE id=$1 AND status<>'candidate' FOR UPDATE", id).Scan(&currentRevision)
		if errors.Is(err, pgx.ErrNoRows) {
			return requirementRecord{}, requirementMissing
		}
		if err != nil {
			return requirementRecord{}, err
		}
		if currentRevision != revision {
			return requirementRecord{}, problem(http.StatusConflict, "REVISION_CONFLICT", "Requirement has changed")
		}
		item, err := scanRequirement(tx.QueryRow(ctx, `UPDATE requirements
			SET title=COALESCE(NULLIF($2,''), title),
			description=CASE WHEN $3 THEN $4 ELSE description END,
			due_date=CASE WHEN $5 THEN $6 ELSE due_date END,
			revision=revision+1, updated_at=clock_timestamp() WHERE id=$1 RETURNING `+
			requirementColumns, id, fields.title, updateDescription, fields.description, updateDueDate, fields.due))
		if err != nil {
			return item, err
		}
		return item, audit(ctx, tx, r.account.ID, r.id, "requirement.edit", id, "success", nil, nil)
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, item.public())
}

func (s *Service) completeRequirement(r *request) error {
	id := r.param("id")
	if !uuidPattern.MatchString(id) {
		return requirementMissing
	}
	ctx := r.Context()
	item, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (requirementRecord, error) {
		item, err := scanRequirement(tx.QueryRow(ctx, `UPDATE requirements
			SET status='completed', completed_at=clock_timestamp(), updated_at=clock_timestamp(), revision=revision+1
			WHERE id=$1 AND status='pending' RETURNING `+requirementColumns, id))
		if errors.Is(err, pgx.ErrNoRows) {
			item, err = scanRequirement(tx.QueryRow(ctx, "SELECT "+requirementColumns+" FROM requirements WHERE id=$1 AND status='completed'", id))
			if errors.Is(err, pgx.ErrNoRows) {
				return item, requirementMissing
			}
			return item, err
		}
		if err != nil {
			return item, err
		}
		return item, audit(ctx, tx, r.account.ID, r.id, "requirement.complete", id, "success", nil, nil)
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, item.public())
}

func (s *Service) importRequirements(r *request) error {
	input, err := r.body(8<<10, true, invalid("Expected a JSON object"), requirementBodyTooLarge)
	if err != nil {
		return err
	}
	values, ok := input["candidateIds"].([]any)
	if !ok || len(values) < 1 || len(values) > 100 || !allowedFields(input, "candidateIds") {
		return invalid("candidateIds must contain 1 to 100 candidate UUIDs")
	}
	ids := make([]string, 0, len(values))
	for _, value := range values {
		raw := textValue(value)
		if !uuidPattern.MatchString(raw) {
			return invalid("candidateIds must contain candidate UUIDs")
		}
		ids = append(ids, raw)
	}
	ctx := r.Context()
	count, err := transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (int, error) {
		imported, err := queryRows(ctx, tx, `WITH selected AS (
			SELECT id FROM requirements WHERE id=ANY($1::text[]::uuid[]) AND status='candidate' ORDER BY id FOR UPDATE
		) UPDATE requirements
			SET status='pending', revision=revision+1, created_at=clock_timestamp(), updated_at=clock_timestamp()
			FROM selected WHERE requirements.id=selected.id RETURNING requirements.id`, func(row rowScanner) (string, error) {
			var id string
			err := row.Scan(&id)
			return id, err
		}, ids)
		if err != nil {
			return 0, err
		}
		for _, id := range imported {
			if err := audit(ctx, tx, r.account.ID, r.id, "requirement.import", id, "success", nil, nil); err != nil {
				return 0, err
			}
		}
		return len(imported), nil
	})
	if err != nil {
		return err
	}
	return r.json(http.StatusOK, object{"importedCount": count})
}
