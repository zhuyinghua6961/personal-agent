package backend

import (
	"context"
	"errors"
	"log"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

type priceSyncConfig struct {
	Hours     int  `json:"hours"`
	Automatic bool `json:"automatic"`
}

type priceSyncSettings struct {
	Revision int64           `json:"revision"`
	Config   priceSyncConfig `json:"config"`
	NextAt   *time.Time      `json:"nextAt"`
	Running  bool            `json:"running"`
}

type priceSyncRun struct {
	ID         string        `json:"id"`
	Manual     bool          `json:"manual"`
	FinishedAt *time.Time    `json:"finishedAt"`
	Failure    *string       `json:"failure"`
	Models     []syncedPrice `json:"models"`
}

var priceSyncBusy = problem(409, "PRICE_SYNC_BUSY", "正在同步 models.dev，请稍后刷新")

func (m *modelConfig) priceSyncRoutes(handle func(string, string, endpoint)) {
	const path = "/v1/admin/billing/price-sync"
	handle("GET", path, ownerOnly(m.getPriceSync))
	handle("PUT", path, ownerOnly(m.savePriceSync))
	handle("POST", path+"/runs", ownerOnly(m.runPriceSync))
	handle("PUT", path+"/source", ownerOnly(m.selectPriceSource))
}

func readPriceSync(ctx context.Context, db database, lock bool) (priceSyncSettings, error) {
	var settings priceSyncSettings
	query := `SELECT revision,config,next_at,coalesce(lease_until>clock_timestamp(),false)
		FROM billing_price_sync_settings WHERE singleton`
	if lock {
		query += " FOR UPDATE"
	}
	err := db.QueryRow(ctx, query).Scan(&settings.Revision, &settings.Config, &settings.NextAt, &settings.Running)
	return settings, err
}

func (m *modelConfig) getPriceSync(r *request) error {
	ctx := r.Context()
	result, err := transaction(ctx, m.db, snapshot, func(tx pgx.Tx) (object, error) {
		settings, err := readPriceSync(ctx, tx, false)
		if err != nil {
			return nil, err
		}
		var latest priceSyncRun
		err = tx.QueryRow(ctx, `SELECT id,actor_id IS NOT NULL,finished_at,failure,
				(SELECT coalesce(jsonb_agg(coalesce(s.status, item.value) ORDER BY item.ordinality), '[]')
				 FROM jsonb_array_elements(result) WITH ORDINALITY item
				 LEFT JOIN billing_synced_model_prices s
				   ON s.status ? 'choiceId' AND s.status->>'choiceId'=item.value->>'choiceId')
			FROM billing_price_sync_runs WHERE automatic_pricing AND finished_at IS NOT NULL
			ORDER BY started_at DESC,id DESC LIMIT 1`).
			Scan(&latest.ID, &latest.Manual, &latest.FinishedAt, &latest.Failure, &latest.Models)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
		out := object{"settings": settings, "latest": nil, "currency": catalogCurrency, "usdRate": catalogUSDRate}
		if latest.ID != "" {
			out["latest"] = latest
		}
		return out, nil
	})
	if err != nil {
		return err
	}
	return r.json(200, result)
}

func (m *modelConfig) savePriceSync(r *request) error {
	body, err := modelBody(r, "revision", "hours", "automatic")
	if err != nil {
		return err
	}
	config := priceSyncConfig{Hours: int(integer(body["hours"], 168))}
	automatic, ok := body["automatic"].(bool)
	revision := integer(body["revision"], 1<<31-1)
	if !ok || config.Hours < 1 || revision < 1 {
		return modelInvalid
	}
	config.Automatic = automatic
	ctx := r.Context()
	_, err = asOwner(r, m.db, func(tx pgx.Tx) (struct{}, error) {
		tag, err := tx.Exec(ctx, `UPDATE billing_price_sync_settings
			SET revision=revision+1,config=$2,next_at=CASE WHEN $3 THEN clock_timestamp()+make_interval(hours=>$4) END
			WHERE singleton AND revision=$1`, revision, config, automatic, config.Hours)
		if err != nil {
			return struct{}{}, err
		}
		if tag.RowsAffected() == 0 {
			return struct{}{}, modelRevisionConflict
		}
		return struct{}{}, audit(ctx, tx, r.account.ID, r.id, "billing.price_sync.settings", "models.dev", "success",
			object{"automatic": automatic, "hours": config.Hours}, nil)
	})
	if err != nil {
		return err
	}
	return m.getPriceSync(r)
}

func (m *modelConfig) claimPriceSync(ctx context.Context, actor *string) (string, error) {
	return transaction(ctx, m.db, pgx.TxOptions{}, func(tx pgx.Tx) (string, error) {
		settings, err := readPriceSync(ctx, tx, true)
		if err != nil {
			return "", err
		}
		if settings.Running {
			if actor == nil {
				return "", nil
			}
			return "", priceSyncBusy
		}
		if _, err := tx.Exec(ctx, `UPDATE billing_price_sync_runs SET finished_at=clock_timestamp(),failure='INTERRUPTED'
			WHERE id=(SELECT lease_id FROM billing_price_sync_settings WHERE singleton) AND finished_at IS NULL`); err != nil {
			return "", err
		}
		if actor == nil && (!settings.Config.Automatic || settings.NextAt == nil || settings.NextAt.After(time.Now())) {
			return "", nil
		}
		id := uuid.NewString()
		if _, err := tx.Exec(ctx, `INSERT INTO billing_price_sync_runs(id,actor_id,automatic_pricing) VALUES($1,$2,true)`, id, actor); err != nil {
			return "", err
		}
		_, err = tx.Exec(ctx, `UPDATE billing_price_sync_settings
			SET lease_id=$1,lease_until=clock_timestamp()+$2*interval '1 millisecond',
			next_at=CASE WHEN $3 THEN clock_timestamp()+make_interval(hours=>$4) ELSE next_at END WHERE singleton`,
			id, (timeouts.Current().Standard + 2*timeouts.Current().Control).Milliseconds(), actor == nil, settings.Config.Hours)
		return id, err
	})
}

func (m *modelConfig) completePriceSync(ctx context.Context, id string) error {
	catalog, digest, fetchErr := loadPriceCatalog(ctx)
	work, cancel := context.WithTimeout(context.WithoutCancel(ctx), timeouts.Current().Control)
	defer cancel()
	return m.finishPriceSync(work, id, catalog, digest, fetchErr)
}

func (m *modelConfig) finishPriceSync(ctx context.Context, id string, catalog map[string]catalogProvider, digest string, fetchErr error) error {
	return pgx.BeginFunc(ctx, m.db, func(tx pgx.Tx) error {
		var actor *string
		err := tx.QueryRow(ctx, `SELECT r.actor_id FROM billing_price_sync_settings s
			JOIN billing_price_sync_runs r ON r.id=s.lease_id WHERE s.singleton AND r.id=$1 FOR UPDATE OF s`, id).Scan(&actor)
		if errors.Is(err, pgx.ErrNoRows) {
			return priceSyncBusy
		}
		if err != nil {
			return err
		}
		results := make([]syncedPrice, 0)
		failure := ""
		if fetchErr != nil {
			failure = "CATALOG_UNAVAILABLE"
		} else {
			results, err = m.syncConfiguredPrices(ctx, tx, id, actor, catalog)
			if err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE billing_price_sync_runs SET finished_at=clock_timestamp(),digest=NULLIF($2,''),
			failure=NULLIF($3,''),result=$4 WHERE id=$1`, id, digest, failure, results); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE billing_price_sync_settings SET lease_id=NULL,lease_until=NULL WHERE singleton`)
		return err
	})
}

func (m *modelConfig) syncConfiguredPrices(ctx context.Context, tx pgx.Tx, runID string, actor *string, catalog map[string]catalogProvider) ([]syncedPrice, error) {
	// Publish and draft edits use the same lock. Resolve current models after fetching the catalog.
	_, draft, err := readDraft(ctx, tx, true)
	if err != nil {
		return nil, err
	}
	version, err := activeVersion(ctx, tx)
	if err != nil {
		return nil, err
	}
	if version == nil {
		return nil, modelUninitialized
	}
	active, err := modelVersion(ctx, tx, *version)
	if err != nil {
		return nil, err
	}
	type route struct {
		id, upstream, url string
		usageSupported    bool
	}
	type selection struct {
		route
		source catalogEntry
	}
	selections, err := queryRows(ctx, tx, `SELECT model_id, upstream_model, provider_url, usage_supported, selected_source
		FROM billing_synced_model_prices WHERE selected_source IS NOT NULL`, func(row rowScanner) (selection, error) {
		var item selection
		err := row.Scan(&item.id, &item.upstream, &item.url, &item.usageSupported, &item.source)
		return item, err
	})
	if err != nil {
		return nil, err
	}
	selected := make(map[route]*catalogEntry, len(selections))
	for _, item := range selections {
		selected[item.route] = &item.source
	}
	results := make([]syncedPrice, 0)
	seen := make(map[route]syncedPrice)
	at := isoTime(time.Now())
	for index, providers := range [][]provider{active, draft} {
		changed := false
		for _, p := range providers {
			for i := range p.Models {
				model := &p.Models[i]
				key := route{p.ID + "/" + model.ID, model.UpstreamModel, p.BaseURL, supportsBillingUsage(p.Protocol, p.IncludeUsage)}
				entry, exists := seen[key]
				if !exists {
					entry = resolveSyncedPrice(p, *model, catalog, selected[key], at, index == 1)
				}
				if entry.Failure == "" && (model.BillingPrice == nil || *model.BillingPrice != *entry.Price) {
					model.BillingPrice = entry.Price
					entry.Changed = true
					changed = true
				}
				if exists {
					continue
				}
				if _, err := tx.Exec(ctx, `INSERT INTO billing_synced_model_prices(model_id,upstream_model,provider_url,usage_supported,status)
					VALUES($1,$2,$3,$4,$5) ON CONFLICT(model_id,upstream_model,provider_url,usage_supported) DO UPDATE SET status=EXCLUDED.status`,
					key.id, key.upstream, key.url, key.usageSupported, entry); err != nil {
					return nil, err
				}
				seen[key] = entry
				results = append(results, entry)
			}
		}
		if !changed {
			continue
		}
		if index == 0 {
			publisher := "models.dev"
			if actor != nil {
				publisher = *actor
			}
			if _, err := publishModelVersion(ctx, tx, active, publisher, runID, "自动同步 models.dev 模型价格", version, nil); err != nil {
				return nil, err
			}
		} else if _, err := replaceDraft(ctx, tx, draft); err != nil {
			return nil, err
		}
	}
	slices.SortStableFunc(results, func(a, b syncedPrice) int {
		if a.DraftOnly != b.DraftOnly {
			if a.DraftOnly {
				return 1
			}
			return -1
		}
		if a.ModelID < b.ModelID {
			return -1
		}
		if a.ModelID > b.ModelID {
			return 1
		}
		return 0
	})
	return results, nil
}

func resolveSyncedPrice(p provider, m providerModel, catalog map[string]catalogProvider, selected *catalogEntry, at string, draftOnly bool) syncedPrice {
	result := syncedPrice{ModelID: p.ID + "/" + m.ID, Name: m.Name, UpstreamModel: m.UpstreamModel, DraftOnly: draftOnly, Price: m.BillingPrice, SyncedAt: at}
	if !supportsBillingUsage(p.Protocol, p.IncludeUsage) {
		result.Failure = "METERING_UNSUPPORTED"
		return result
	}
	result.SelectedSource = selected
	if selected != nil {
		result.Source = selected
		if _, found := catalog[selected.ProviderID].Models[selected.ModelID]; !found {
			result.Failure = "CATALOG_SOURCE_MISSING"
		}
	} else {
		result.Source, result.Failure = matchCatalogPrice(catalog, p, m.UpstreamModel)
	}
	if selected != nil || result.Failure == "CATALOG_MODEL_AMBIGUOUS" {
		result.Options = catalogPriceOptions(catalog, m.UpstreamModel)
		result.ChoiceID = uuid.NewString()
	}
	if result.Failure != "" {
		return result
	}
	price, failure := importedPrice(catalog[result.Source.ProviderID].Models[result.Source.ModelID].Cost)
	result.Failure = failure
	if failure == "" {
		result.Price = price
	}
	return result
}

func (m *modelConfig) runPriceSync(r *request) error {
	if _, err := modelBody(r); err != nil {
		return err
	}
	if err := m.prepare(r.Context()); err != nil {
		return err
	}
	id, err := m.claimPriceSync(r.Context(), &r.account.ID)
	if err != nil {
		return err
	}
	if err := m.completePriceSync(r.Context(), id); err != nil {
		return err
	}
	return m.getPriceSync(r)
}

func (s *Service) MaintainPriceSync(ctx context.Context) {
	if s.models == nil || s.billing == nil || s.billing.currency != catalogCurrency {
		return
	}
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		work, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
		id, err := s.models.claimPriceSync(work, nil)
		cancel()
		if err == nil && id != "" {
			err = s.models.completePriceSync(ctx, id)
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

func retainConfiguredPrices(providers, previous []provider, rollback bool) {
	type route struct {
		id, url, upstream string
		usageSupported    bool
	}
	prices := make(map[route]*billingPrice)
	for _, p := range previous {
		for _, model := range p.Models {
			prices[route{p.ID + "/" + model.ID, p.BaseURL, model.UpstreamModel, supportsBillingUsage(p.Protocol, p.IncludeUsage)}] = model.BillingPrice
		}
	}
	for _, p := range providers {
		for i := range p.Models {
			model := &p.Models[i]
			price, found := prices[route{p.ID + "/" + model.ID, p.BaseURL, model.UpstreamModel, supportsBillingUsage(p.Protocol, p.IncludeUsage)}]
			if found || !rollback {
				model.BillingPrice = price
			}
		}
	}
}

func readSyncedModelPrices(ctx context.Context, db database, active, draft []provider) (object, error) {
	// Only fetch metadata for routes currently present in the configuration.
	out := object{}
	for _, view := range []struct {
		name      string
		providers []provider
	}{{"active", active}, {"draft", draft}} {
		ids, upstreams, urls := []string{}, []string{}, []string{}
		support := []bool{}
		for _, p := range view.providers {
			for _, m := range p.Models {
				ids = append(ids, p.ID+"/"+m.ID)
				upstreams = append(upstreams, m.UpstreamModel)
				urls = append(urls, p.BaseURL)
				support = append(support, supportsBillingUsage(p.Protocol, p.IncludeUsage))
			}
		}
		var prices map[string]syncedPrice
		err := db.QueryRow(ctx, `SELECT coalesce(jsonb_object_agg(p.model_id,p.status - 'options'),'{}')
			FROM unnest($1::text[],$2::text[],$3::text[],$4::boolean[]) r(id,model,url,usage)
			JOIN billing_synced_model_prices p ON (p.model_id,p.upstream_model,p.provider_url,p.usage_supported)=(r.id,r.model,r.url,r.usage)`,
			ids, upstreams, urls, support).Scan(&prices)
		if err != nil {
			return nil, err
		}
		out[view.name] = prices
	}
	return out, nil
}
