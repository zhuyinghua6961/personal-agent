package backend

import (
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
)

func (m *modelConfig) selectPriceSource(r *request) error {
	body, err := modelBody(r, "choiceId", "providerId", "modelId")
	if err != nil {
		return err
	}
	choice := textValue(body["choiceId"])
	if !uuidPattern.MatchString(choice) {
		return modelInvalid
	}
	providerID, providerOK := body["providerId"].(string)
	modelID, modelOK := body["modelId"].(string)
	if !providerOK || !modelOK || (providerID == "") != (modelID == "") {
		return modelInvalid
	}
	ctx := r.Context()
	_, err = asOwner(r, m.db, func(tx pgx.Tx) (struct{}, error) {
		var out struct{}
		settings, err := readPriceSync(ctx, tx, true)
		if err != nil {
			return out, err
		}
		if settings.Running {
			return out, priceSyncBusy
		}
		_, draft, err := readDraft(ctx, tx, true)
		if err != nil {
			return out, err
		}
		version, err := activeVersion(ctx, tx)
		if err != nil {
			return out, err
		}
		if version == nil {
			return out, modelUninitialized
		}
		active, err := modelVersion(ctx, tx, *version)
		if err != nil {
			return out, err
		}

		var routeID, upstream, baseURL string
		var supported bool
		var status syncedPrice
		err = tx.QueryRow(ctx, `SELECT model_id, upstream_model, provider_url, usage_supported, status
			FROM billing_synced_model_prices WHERE status ? 'choiceId' AND status->>'choiceId'=$1`, choice).
			Scan(&routeID, &upstream, &baseURL, &supported, &status)
		if errors.Is(err, pgx.ErrNoRows) {
			return out, modelRevisionConflict
		}
		if err != nil {
			return out, err
		}
		config := active
		if status.DraftOnly {
			config = draft
		}
		if !slices.ContainsFunc(config, func(p provider) bool {
			return p.BaseURL == baseURL && supportsBillingUsage(p.Protocol, p.IncludeUsage) == supported &&
				slices.ContainsFunc(p.Models, func(model providerModel) bool {
					return p.ID+"/"+model.ID == routeID && model.UpstreamModel == upstream
				})
		}) {
			return out, modelRevisionConflict
		}
		var source *catalogEntry
		if providerID != "" {
			candidate := catalogEntry{providerID, modelID}
			if !slices.ContainsFunc(status.Options, func(option catalogPriceOption) bool { return option.catalogEntry == candidate }) {
				return out, modelInvalid
			}
			source = &candidate
		}
		status.SelectedSource = source
		if _, err := tx.Exec(ctx, `UPDATE billing_synced_model_prices SET selected_source=$5,status=$6
			WHERE (model_id, upstream_model, provider_url, usage_supported)=($1,$2,$3,$4)`,
			routeID, upstream, baseURL, supported, source, status); err != nil {
			return out, err
		}
		return out, audit(ctx, tx, r.account.ID, r.id, "billing.price_sync.source", routeID, "success",
			object{"catalogProvider": providerID, "catalogModel": modelID}, nil)
	})
	if err != nil {
		return err
	}
	return r.json(200, object{"providerId": providerID, "modelId": modelID})
}
