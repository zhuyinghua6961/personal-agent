package backend

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

type priceSyncConfig struct {
	Hours     int                    `json:"hours"`
	Automatic bool                   `json:"automatic"`
	USDRate   string                 `json:"usdRate"`
	Mappings  map[string]priceSource `json:"mappings"`
}

type priceSyncSettings struct {
	Revision  int64           `json:"revision"`
	Config    priceSyncConfig `json:"config"`
	UpdatedAt *time.Time      `json:"rateUpdatedAt"`
	NextAt    *time.Time      `json:"nextAt"`
	Running   bool            `json:"running"`
}

type priceSyncRun struct {
	ID         string     `json:"id"`
	Actor      *string    `json:"actorId"`
	StartedAt  time.Time  `json:"startedAt"`
	FinishedAt *time.Time `json:"finishedAt"`
	Digest     *string    `json:"digest"`
	Failure    *string    `json:"failure"`
}

type syncCandidateView struct {
	ID            string         `json:"id"`
	ModelID       string         `json:"modelId"`
	DraftRevision int64          `json:"draftRevision"`
	Details       priceCandidate `json:"details"`
	FetchedAt     time.Time      `json:"fetchedAt"`
	AppliedAt     *time.Time     `json:"appliedAt"`
}

func (m *modelConfig) priceSyncRoutes(handle func(string, string, endpoint), root string) {
	path := root + "/price-sync"
	handle("GET", path, ownerOnly(m.getPriceSync))
	handle("PUT", path, ownerOnly(m.savePriceSync))
	handle("POST", path+"/runs", ownerOnly(m.runPriceSync))
	handle("POST", path+"/apply", ownerOnly(m.applyCatalogPrices))
	handle("POST", root+"/draft/price-preview", ownerOnly(previewBillingPrice))
}

func previewBillingPrice(r *request) error {
	var input struct {
		Price  billingPrice `json:"price"`
		Counts []int        `json:"counts"`
	}
	if _, err := modelBody(r, "price", "counts"); err != nil {
		return err
	}
	if json.Unmarshal(r.rawBody, &input) != nil || len(input.Counts) != 4 || input.Price.Currency != billingCurrency() {
		return modelInvalid
	}
	rates, ok := input.Price.amounts()
	if !ok {
		return modelInvalid
	}
	for i, count := range input.Counts {
		if count < 0 || count > maxBillingTokens || (i == 1 && input.Price.Format == "uncached" || i == 2 && input.Price.Format != "cache-read-write") && count != 0 {
			return modelInvalid
		}
	}
	return r.json(200, object{"currency": input.Price.Currency, "amount": billingAmount(billingCost(rates, [4]int(input.Counts), false))})
}

func readPriceSync(ctx context.Context, db database, lock bool) (priceSyncSettings, error) {
	var settings priceSyncSettings
	query := `SELECT revision,config,updated_at,next_at,COALESCE(lease_until>clock_timestamp(),false)
		FROM billing_price_sync_settings WHERE singleton`
	if lock {
		query += " FOR UPDATE"
	}
	err := db.QueryRow(ctx, query).Scan(&settings.Revision, &settings.Config, &settings.UpdatedAt, &settings.NextAt, &settings.Running)
	return settings, err
}

func (m *modelConfig) getPriceSync(r *request) error {
	ctx := r.Context()
	result, err := transaction(ctx, m.db, snapshot, func(tx pgx.Tx) (object, error) {
		settings, err := readPriceSync(ctx, tx, false)
		if err != nil {
			return nil, err
		}
		runs, err := queryRows(ctx, tx, `SELECT id,actor_id,started_at,finished_at,digest,failure
			FROM billing_price_sync_runs ORDER BY started_at DESC,id DESC LIMIT 12`, func(row rowScanner) (priceSyncRun, error) {
			var run priceSyncRun
			err := row.Scan(&run.ID, &run.Actor, &run.StartedAt, &run.FinishedAt, &run.Digest, &run.Failure)
			return run, err
		})
		if err != nil {
			return nil, err
		}
		candidates, err := queryRows(ctx, tx, `SELECT c.id,c.model_id,c.draft_revision,c.details,r.finished_at,c.applied_at
			FROM billing_price_candidates c JOIN billing_price_sync_runs r ON r.id=c.run_id
			WHERE c.settings_revision=$1 ORDER BY c.model_id`, func(row rowScanner) (syncCandidateView, error) {
			var candidate syncCandidateView
			err := row.Scan(&candidate.ID, &candidate.ModelID, &candidate.DraftRevision, &candidate.Details, &candidate.FetchedAt, &candidate.AppliedAt)
			return candidate, err
		}, settings.Revision)
		return object{"settings": settings, "runs": runs, "candidates": candidates}, err
	})
	if err != nil {
		return err
	}
	return r.json(200, result)
}

func draftPriceModels(providers []provider) map[string]*providerModel {
	models := make(map[string]*providerModel)
	for i := range providers {
		p := &providers[i]
		for j := range p.Models {
			entry := &p.Models[j]
			models[p.ID+"/"+entry.ID] = entry
		}
	}
	return models
}

func (m *modelConfig) savePriceSync(r *request) error {
	body, err := modelBody(r, "revision", "config")
	if err != nil {
		return err
	}
	var config priceSyncConfig
	raw, err := json.Marshal(body["config"])
	if err != nil || json.Unmarshal(raw, &config) != nil || config.Hours < 1 || config.Hours > 168 || config.Mappings == nil || len(config.Mappings) > 500 {
		return modelInvalid
	}
	if config.USDRate != "" {
		if rate, ok := parseBillingAmount(config.USDRate); !ok || rate == 0 {
			return modelInvalid
		}
	}
	ctx := r.Context()
	if err := m.prepare(ctx); err != nil {
		return err
	}
	err = pgx.BeginFunc(ctx, m.db, func(tx pgx.Tx) error {
		settings, err := readPriceSync(ctx, tx, true)
		if err != nil {
			return err
		}
		if settings.Revision != integer(body["revision"], 1<<31-1) {
			return modelRevisionConflict
		}
		_, providers, err := readDraft(ctx, tx, false)
		if err != nil {
			return err
		}
		models := draftPriceModels(providers)
		for id, source := range config.Mappings {
			model := models[id]
			if model == nil || strings.TrimSpace(source.ProviderID) != source.ProviderID || strings.TrimSpace(source.ModelID) != source.ModelID ||
				source.ProviderID == "" || source.ModelID == "" || len(source.ProviderID) > 200 || len(source.ModelID) > 200 ||
				!oneOf(source.UsageFormat, "uncached", "cache-read", "cache-read-write") {
				return modelInvalid
			}
			if source.UpstreamModel == "" {
				source.UpstreamModel = model.UpstreamModel
			}
			if source.UpstreamModel != model.UpstreamModel && source != settings.Config.Mappings[id] {
				return modelRevisionConflict
			}
			config.Mappings[id] = source
		}
		_, err = tx.Exec(ctx, `UPDATE billing_price_sync_settings SET config=$1, revision=revision+1,
			updated_at=CASE WHEN config->>'usdRate' IS DISTINCT FROM $2 THEN clock_timestamp() ELSE updated_at END,
			next_at=CASE WHEN $3 THEN clock_timestamp() ELSE NULL END WHERE singleton`, config, config.USDRate, config.Automatic)
		if err != nil {
			return err
		}
		return audit(ctx, tx, r.account.ID, r.id, "model_config.price_sync_settings", "models.dev", "success",
			object{"previous": settings.Config, "current": config}, nil)
	})
	if err != nil {
		return err
	}
	return m.getPriceSync(r)
}

type catalogSyncJob struct {
	ID            string
	Settings      priceSyncSettings
	DraftRevision int64
	Models        map[string]*providerModel
	Selections    []string
}

var priceSyncBusy = problem(409, "PRICE_SYNC_BUSY", "正在同步 models.dev，请稍后刷新")

func (m *modelConfig) claimPriceSync(ctx context.Context, actor *string, selection []string) (catalogSyncJob, error) {
	return transaction(ctx, m.db, pgx.TxOptions{}, func(tx pgx.Tx) (catalogSyncJob, error) {
		var job catalogSyncJob
		settings, err := readPriceSync(ctx, tx, true)
		if err != nil {
			return job, err
		}
		if settings.Running {
			if actor == nil {
				return job, nil
			}
			return job, priceSyncBusy
		}
		if _, err := tx.Exec(ctx, `UPDATE billing_price_sync_runs SET finished_at=clock_timestamp(),failure='INTERRUPTED'
			WHERE id=(SELECT lease_id FROM billing_price_sync_settings WHERE singleton) AND finished_at IS NULL`); err != nil {
			return job, err
		}
		if actor == nil {
			if !settings.Config.Automatic || settings.NextAt == nil || settings.NextAt.After(time.Now()) {
				return job, nil
			}
			for id, mapping := range settings.Config.Mappings {
				if mapping.Automatic {
					selection = append(selection, id)
				}
			}
			if len(selection) == 0 {
				_, err = tx.Exec(ctx, `UPDATE billing_price_sync_settings SET next_at=clock_timestamp()+make_interval(hours=>$1) WHERE singleton`, settings.Config.Hours)
				return job, err
			}
		}
		slices.Sort(selection)
		revision, providers, err := readDraft(ctx, tx, false)
		if err != nil {
			return job, err
		}
		models := draftPriceModels(providers)
		for _, id := range selection {
			if _, ok := settings.Config.Mappings[id]; !ok || actor != nil && models[id] == nil {
				return job, modelInvalid
			}
		}
		id := uuid.NewString()
		if _, err := tx.Exec(ctx, `INSERT INTO billing_price_sync_runs(id,actor_id) VALUES($1,$2)`, id, actor); err != nil {
			return job, err
		}
		var hours *int
		if actor == nil {
			hours = &settings.Config.Hours
		}
		_, err = tx.Exec(ctx, `UPDATE billing_price_sync_settings SET lease_id=$1,lease_until=clock_timestamp()+$2*interval '1 millisecond',
			next_at=CASE WHEN $3::int IS NULL THEN next_at ELSE clock_timestamp()+make_interval(hours=>$3) END WHERE singleton`,
			id, (timeouts.Current().Standard + 2*timeouts.Current().Control).Milliseconds(), hours)
		return catalogSyncJob{id, settings, revision, models, selection}, err
	})
}

func (m *modelConfig) completePriceSync(ctx context.Context, job catalogSyncJob) error {
	catalog, digest, fetchErr := loadPriceCatalog(ctx)
	return m.finishPriceSync(ctx, job, catalog, digest, fetchErr)
}

func (m *modelConfig) finishPriceSync(ctx context.Context, job catalogSyncJob, catalog map[string]catalogProvider, digest string, fetchErr error) error {
	results := make(map[string]priceCandidate, len(job.Selections))
	if fetchErr == nil {
		for _, id := range job.Selections {
			source := job.Settings.Config.Mappings[id]
			entry, present := catalog[source.ProviderID].Models[source.ModelID]
			result := importedPrice(entry.Cost, source, billingCurrency(), job.Settings.Config.USDRate, job.Settings.UpdatedAt)
			model := job.Models[id]
			switch {
			case model == nil:
				result.Price, result.Failure = nil, "DRAFT_MODEL_REMOVED"
			case source.UpstreamModel != model.UpstreamModel:
				result.Price, result.Failure = nil, "DRAFT_MODEL_ROUTE_CHANGED"
			case !present:
				result.Failure = "CATALOG_MODEL_MISSING"
			}
			if model != nil {
				result.Upstream, result.Previous = model.UpstreamModel, model.BillingPrice
			}
			results[id] = result
		}
	}
	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), timeouts.Current().Control)
	defer cancel()
	return pgx.BeginFunc(work, m.db, func(tx pgx.Tx) error {
		var revision int64
		err := tx.QueryRow(work, `SELECT revision FROM billing_price_sync_settings WHERE singleton AND lease_id=$1 FOR UPDATE`, job.ID).Scan(&revision)
		if errors.Is(err, pgx.ErrNoRows) {
			return priceSyncBusy
		}
		if err != nil {
			return err
		}
		failure := ""
		switch {
		case fetchErr != nil:
			failure = "CATALOG_UNAVAILABLE"
		case revision != job.Settings.Revision:
			failure = "SETTINGS_CHANGED"
		default:
			for _, id := range job.Selections {
				_, err = tx.Exec(work, `INSERT INTO billing_price_candidates(model_id,id,run_id,settings_revision,draft_revision,details)
					VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(model_id) DO UPDATE SET id=EXCLUDED.id,run_id=EXCLUDED.run_id,
					settings_revision=EXCLUDED.settings_revision,draft_revision=EXCLUDED.draft_revision,details=EXCLUDED.details,applied_at=NULL
					WHERE (billing_price_candidates.details,billing_price_candidates.settings_revision,billing_price_candidates.draft_revision)
					IS DISTINCT FROM (EXCLUDED.details,EXCLUDED.settings_revision,EXCLUDED.draft_revision)`,
					id, uuid.NewString(), job.ID, revision, job.DraftRevision, results[id])
				if err != nil {
					return err
				}
			}
		}
		if _, err = tx.Exec(work, `UPDATE billing_price_sync_runs SET finished_at=clock_timestamp(),digest=NULLIF($2,''),failure=NULLIF($3,''),result=$4 WHERE id=$1`,
			job.ID, digest, failure, results); err != nil {
			return err
		}
		_, err = tx.Exec(work, `UPDATE billing_price_sync_settings SET lease_id=NULL,lease_until=NULL WHERE singleton AND lease_id=$1`, job.ID)
		return err
	})
}

func (m *modelConfig) runPriceSync(r *request) error {
	if _, err := modelBody(r, "modelIds"); err != nil {
		return err
	}
	var body struct {
		ModelIDs []string `json:"modelIds"`
	}
	if json.Unmarshal(r.rawBody, &body) != nil || len(body.ModelIDs) == 0 || len(body.ModelIDs) > 500 {
		return modelInvalid
	}
	slices.Sort(body.ModelIDs)
	if len(slices.Compact(body.ModelIDs)) != len(body.ModelIDs) {
		return modelInvalid
	}
	ctx := r.Context()
	if err := m.prepare(ctx); err != nil {
		return err
	}
	job, err := m.claimPriceSync(ctx, &r.account.ID, body.ModelIDs)
	if err != nil {
		return err
	}
	if err := m.completePriceSync(ctx, job); err != nil {
		return err
	}
	return m.getPriceSync(r)
}

func (m *modelConfig) applyCatalogPrices(r *request) error {
	if _, err := modelBody(r, "revision", "candidateIds"); err != nil {
		return err
	}
	var input struct {
		Revision     int64    `json:"revision"`
		CandidateIDs []string `json:"candidateIds"`
	}
	if json.Unmarshal(r.rawBody, &input) != nil || input.Revision < 1 || len(input.CandidateIDs) == 0 || len(input.CandidateIDs) > 500 ||
		!billingKeyPattern.MatchString(r.Request.Header.Get("Idempotency-Key")) {
		return modelInvalid
	}
	slices.Sort(input.CandidateIDs)
	for i, id := range input.CandidateIDs {
		if !uuidPattern.MatchString(id) || i > 0 && id == input.CandidateIDs[i-1] {
			return modelInvalid
		}
	}
	ctx := r.Context()
	result, err := transaction(ctx, m.db, pgx.TxOptions{}, func(tx pgx.Tx) (object, error) {
		settings, err := readPriceSync(ctx, tx, true)
		if err != nil {
			return nil, err
		}
		result, _, err := billingAdminMutation(r, tx, "model_config.price_sync_apply", input, func() (object, error) {
			revision, providers, err := readDraft(ctx, tx, true)
			if err != nil {
				return nil, err
			}
			if revision != input.Revision {
				return nil, modelRevisionConflict
			}
			models := draftPriceModels(providers)
			for _, id := range input.CandidateIDs {
				var modelID string
				var candidate priceCandidate
				err := tx.QueryRow(ctx, `SELECT model_id,details FROM billing_price_candidates WHERE id=$1
					AND settings_revision=$2 AND draft_revision=$3 AND applied_at IS NULL`, id, settings.Revision, revision).Scan(&modelID, &candidate)
				if errors.Is(err, pgx.ErrNoRows) {
					return nil, modelRevisionConflict
				}
				if err != nil {
					return nil, err
				}
				model := models[modelID]
				if model == nil || model.UpstreamModel != candidate.Upstream || candidate.Price == nil || candidate.Price.Currency != billingCurrency() {
					return nil, modelRevisionConflict
				}
				model.BillingPrice = candidate.Price
				if _, err := tx.Exec(ctx, "UPDATE billing_price_candidates SET applied_at=clock_timestamp() WHERE id=$1", id); err != nil {
					return nil, err
				}
			}
			revision, err = replaceDraft(ctx, tx, providers)
			if err != nil {
				return nil, err
			}
			err = audit(ctx, tx, r.account.ID, r.id, "model_config.price_sync_apply", "models.dev", "success", object{"candidateIds": input.CandidateIDs, "revision": revision}, nil)
			return object{"revision": revision, "providers": publicProviders(providers)}, err
		})
		return result, err
	})
	if err != nil {
		return err
	}
	return r.json(200, result)
}

func (s *Service) MaintainPriceSync(ctx context.Context) {
	if s.models == nil || s.billing == nil {
		return
	}
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		work, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
		job, err := s.models.claimPriceSync(work, nil, nil)
		cancel()
		if err == nil && job.ID != "" {
			err = s.models.completePriceSync(ctx, job)
		}
		if err != nil && !errors.Is(err, modelUninitialized) && ctx.Err() == nil {
			log.Printf("billing price sync sweep failed (%T)", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
