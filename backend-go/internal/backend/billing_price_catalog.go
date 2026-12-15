package backend

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"personal-agent/backend-go/internal/timeouts"
)

const priceCatalogURL = "https://models.dev/api.json"

var priceCatalogClient = newPriceCatalogClient()

func newPriceCatalogClient() *http.Client {
	settings := timeouts.Current()
	transport := settings.Transport()
	transport.TLSHandshakeTimeout = settings.Standard
	return &http.Client{
		Transport:     transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

var catalogDecimal = regexp.MustCompile(`^[0-9]{1,16}(\.[0-9]{1,24})?([eE][+-]?[0-9]{1,2})?$`)

const catalogCurrency = "CNY"
const catalogUSDRate = 6

type catalogModel struct {
	Cost        map[string]json.RawMessage `json:"cost"`
	CanonicalID string                     `json:"canonical_model_id"`
}

type catalogProvider struct {
	API    string                  `json:"api"`
	Models map[string]catalogModel `json:"models"`
}

type catalogEntry struct {
	ProviderID string `json:"providerId"`
	ModelID    string `json:"modelId"`
}

type catalogPriceOption struct {
	catalogEntry
	Price *billingPrice `json:"price"`
}

type syncedPrice struct {
	ChoiceID       string               `json:"choiceId,omitempty"`
	Options        []catalogPriceOption `json:"options,omitempty"`
	SelectedSource *catalogEntry        `json:"selectedSource,omitempty"`
	ModelID        string               `json:"modelId"`
	Name           string               `json:"name"`
	UpstreamModel  string               `json:"upstreamModel"`
	DraftOnly      bool                 `json:"draftOnly,omitempty"`
	Source         *catalogEntry        `json:"source,omitempty"`
	Price          *billingPrice        `json:"price"`
	Failure        string               `json:"failure,omitempty"`
	Changed        bool                 `json:"changed"`
	SyncedAt       string               `json:"syncedAt"`
}

func loadPriceCatalog(ctx context.Context) (map[string]catalogProvider, string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeouts.Current().Standard)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, priceCatalogURL, nil)
	if err != nil {
		return nil, "", err
	}
	response, err := priceCatalogClient.Do(request)
	if err != nil {
		return nil, "", err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, "", fmt.Errorf("catalog HTTP %d", response.StatusCode)
	}
	const maxSize = 16 << 20
	raw, err := io.ReadAll(io.LimitReader(response.Body, maxSize+1))
	if err != nil {
		return nil, "", err
	}
	var catalog map[string]catalogProvider
	if len(raw) > maxSize || json.Unmarshal(raw, &catalog) != nil || len(catalog) == 0 {
		return nil, "", errors.New("invalid catalog")
	}
	return catalog, fmt.Sprintf("%x", sha256.Sum256(raw)), nil
}

// Matching uses exact upstream IDs. A gateway can use a canonical lab entry
// when the directory identifies that exact model and the lab lists its price.
func matchCatalogPrice(catalog map[string]catalogProvider, p provider, model string) (*catalogEntry, string) {
	if _, found := catalog[strings.ToLower(p.ID)].Models[model]; found {
		return &catalogEntry{strings.ToLower(p.ID), model}, ""
	}
	configURL, _ := url.Parse(p.BaseURL)
	var exactHost, exactID []catalogEntry
	for id, source := range catalog {
		entry, found := source.Models[model]
		if !found {
			continue
		}
		ref := catalogEntry{id, model}
		catalogURL, _ := url.Parse(source.API)
		if configURL != nil && catalogURL != nil && configURL.Host != "" && strings.EqualFold(configURL.Host, catalogURL.Host) {
			exactHost = append(exactHost, ref)
		}
		if entry.CanonicalID != "" {
			lab, name, _ := strings.Cut(entry.CanonicalID, "/")
			if _, present := catalog[lab].Models[name]; present {
				ref = catalogEntry{lab, name}
			}
		}
		if !slices.Contains(exactID, ref) {
			exactID = append(exactID, ref)
		}
	}
	if len(exactHost) == 1 {
		return &exactHost[0], ""
	}
	if len(exactID) == 1 && len(exactHost) == 0 {
		return &exactID[0], ""
	}
	if len(exactID) == 0 {
		return nil, "CATALOG_MODEL_MISSING"
	}
	return nil, "CATALOG_MODEL_AMBIGUOUS"
}

func catalogPriceOptions(catalog map[string]catalogProvider, upstream string) []catalogPriceOption {
	options := make([]catalogPriceOption, 0)
	for providerID, provider := range catalog {
		for _, modelID := range []string{upstream, providerID + "/" + upstream} {
			model, found := provider.Models[modelID]
			if !found {
				continue
			}
			if price, failure := importedPrice(model.Cost); failure == "" {
				options = append(options, catalogPriceOption{catalogEntry{providerID, modelID}, price})
			}
		}
	}
	slices.SortFunc(options, func(a, b catalogPriceOption) int {
		if cmp := strings.Compare(a.ProviderID, b.ProviderID); cmp != 0 {
			return cmp
		}
		return strings.Compare(a.ModelID, b.ModelID)
	})
	return options
}

func importedPrice(cost map[string]json.RawMessage) (*billingPrice, string) {
	if cost == nil {
		return nil, "PRICE_MISSING"
	}
	for key := range cost {
		if !oneOf(key, "input", "cache_read", "cache_write", "output", "reasoning", "input_audio", "output_audio") {
			return nil, "COMPLEX_PRICE"
		}
	}
	// Provider output totals include reasoning. A distinct reasoning price
	// cannot be represented by the current token counters.
	if raw, found := cost["reasoning"]; found {
		reasoning, reasonOK := new(big.Rat).SetString(string(raw))
		output, outputOK := new(big.Rat).SetString(string(cost["output"]))
		if !reasonOK || !outputOK || reasoning.Cmp(output) != 0 {
			return nil, "COMPLEX_PRICE"
		}
	}
	keys := [4]string{"input", "cache_read", "cache_write", "output"}
	values := [4]string{}
	format := "uncached"
	for index, key := range keys {
		raw, found := cost[key]
		if !found && (index == 1 || index == 2) {
			values[index] = "0.000000"
			continue
		}
		if !catalogDecimal.Match(raw) {
			return nil, "PRICE_MISSING"
		}
		amount, ok := new(big.Rat).SetString(string(raw))
		if !ok {
			return nil, "PRICE_MISSING"
		}
		amount.Mul(amount, big.NewRat(catalogUSDRate, 1))
		values[index] = amount.FloatString(6)
		if amount.Sign() > 0 && values[index] == "0.000000" {
			return nil, "PRICE_OUT_OF_RANGE"
		}
		if index == 1 {
			format = "cache-read"
		}
		if index == 2 {
			if format != "cache-read" {
				return nil, "PRICE_MISSING"
			}
			format = "cache-read-write"
		}
	}
	price := billingPrice{catalogCurrency, format, values[0], values[1], values[2], values[3]}
	if _, ok := price.amounts(); !ok {
		return nil, "PRICE_OUT_OF_RANGE"
	}
	return &price, ""
}
