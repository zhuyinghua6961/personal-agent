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
	"regexp"
	"time"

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

type priceSource struct {
	ProviderID    string `json:"providerId"`
	ModelID       string `json:"modelId"`
	UsageFormat   string `json:"usageFormat"`
	Automatic     bool   `json:"automatic"`
	UpstreamModel string `json:"upstreamModel"`
}

type catalogProvider struct {
	Models map[string]struct {
		Cost map[string]json.RawMessage `json:"cost"`
	} `json:"models"`
}

type priceCandidate struct {
	Source        priceSource       `json:"source"`
	Original      map[string]string `json:"original"`
	Price         *billingPrice     `json:"price"`
	Previous      *billingPrice     `json:"previous"`
	USDRate       string            `json:"usdRate"`
	RateUpdatedAt *time.Time        `json:"rateUpdatedAt"`
	Upstream      string            `json:"upstreamModel"`
	Failure       string            `json:"failure,omitempty"`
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

func importedPrice(cost map[string]json.RawMessage, source priceSource, currency, usdRate string, updated *time.Time) priceCandidate {
	result := priceCandidate{Source: source, Original: make(map[string]string), USDRate: usdRate, RateUpdatedAt: updated}
	if currency == "USD" {
		result.USDRate, result.RateUpdatedAt = "1", nil
	}
	keys := [4]string{"input", "cache_read", "cache_write", "output"}
	for _, key := range keys {
		if value := string(cost[key]); catalogDecimal.MatchString(value) {
			result.Original[key] = value
		}
	}
	if cost == nil {
		result.Failure = "PRICE_MISSING"
		return result
	}
	for key := range cost {
		if !oneOf(key, "input", "cache_read", "cache_write", "output") {
			result.Failure = "COMPLEX_PRICE"
			return result
		}
	}
	rate, ok := new(big.Rat).SetString(result.USDRate)
	if !ok || rate.Sign() <= 0 {
		result.Failure = "EXCHANGE_RATE_REQUIRED"
		return result
	}
	values := [4]string{}
	for index, key := range keys {
		if index == 1 && source.UsageFormat == "uncached" || index == 2 && source.UsageFormat != "cache-read-write" {
			values[index] = "0.000000"
			continue
		}
		amount, ok := new(big.Rat).SetString(result.Original[key])
		if !ok {
			result.Failure = "PRICE_MISSING"
			return result
		}
		amount.Mul(amount, rate)
		values[index] = amount.FloatString(6)
		if amount.Sign() > 0 && values[index] == "0.000000" {
			result.Failure = "PRICE_OUT_OF_RANGE"
			return result
		}
	}
	price := billingPrice{currency, source.UsageFormat, values[0], values[1], values[2], values[3]}
	if _, ok := price.amounts(); !ok {
		result.Failure = "PRICE_OUT_OF_RANGE"
		return result
	}
	result.Price = &price
	return result
}
