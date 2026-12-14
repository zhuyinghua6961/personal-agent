package backend

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
)

const maxBillingTokens = 100_000_000

var billingUnavailable = problem(503, "BILLING_UNAVAILABLE", "该模型暂时无法计费，请稍后重试")

type publishedBillingQuote struct {
	Version string `json:"version"`
	billingPrice
}

type billingPriceChanged struct{ quote publishedBillingQuote }

func (e *billingPriceChanged) Error() string { return "BILLING_PRICE_CHANGED" }
func (e *billingPriceChanged) Unwrap() error {
	return problem(409, "BILLING_PRICE_CHANGED", "模型价格已更新，请核对当前价格后重新发送。")
}

type billingPrice struct {
	Currency   string `json:"currency"`
	Format     string `json:"usageFormat"`
	Input      string `json:"input"`
	CacheRead  string `json:"cacheRead"`
	CacheWrite string `json:"cacheWrite"`
	Output     string `json:"output"`
}

func (p billingPrice) amounts() ([]int64, bool) {
	if !oneOf(p.Format, "cache-read", "cache-read-write", "uncached") || p.Currency == "" {
		return nil, false
	}
	rates := make([]int64, 0, 4)
	for _, value := range []string{p.Input, p.CacheRead, p.CacheWrite, p.Output} {
		rate, ok := parseBillingAmount(value)
		if !ok {
			return nil, false
		}
		rates = append(rates, int64(rate))
	}
	if p.Format == "uncached" && rates[1] != 0 || p.Format != "cache-read-write" && rates[2] != 0 {
		return nil, false
	}
	return rates, true
}

func (p billingPrice) free() bool {
	rates, ok := p.amounts()
	return ok && rates[0]+rates[1]+rates[2]+rates[3] == 0
}

func billingCost(rates []int64, counts [4]int, roundUp bool) int64 {
	var total, term, rate big.Int
	for index, count := range counts {
		term.SetInt64(int64(count))
		total.Add(&total, term.Mul(&term, rate.SetInt64(rates[index])))
	}
	rounder := billingMicro / 2
	if roundUp {
		rounder = billingMicro - 1
	}
	total.Add(&total, term.SetInt64(rounder))
	total.Quo(&total, term.SetInt64(billingMicro))
	return total.Int64()
}

func billingCurrency() string { return os.Getenv("BILLING_CURRENCY") }

func billingMode() string {
	if mode := os.Getenv("BILLING_METERING_MODE"); mode != "" {
		return mode
	}
	if billingCurrency() == catalogCurrency && os.Getenv("BILLING_METERING_TOKEN") != "" {
		return "live"
	}
	return "off"
}

func billingPilotAccounts() []string {
	accounts := make([]string, 0)
	for id := range strings.SplitSeq(os.Getenv("BILLING_METERING_ACCOUNTS"), ",") {
		if id = strings.TrimSpace(id); id != "" && !slices.Contains(accounts, id) {
			accounts = append(accounts, id)
		}
	}
	return accounts
}

func billingRolloutPercent() (int, bool) {
	raw := os.Getenv("BILLING_METERING_ROLLOUT_PERCENT")
	if raw == "" {
		if billingMode() == "live" && os.Getenv("BILLING_METERING_MODE") == "" && len(billingPilotAccounts()) == 0 {
			return 100, true
		}
		return 0, true
	}
	percent, err := strconv.Atoi(raw)
	if !digits.MatchString(raw) || err != nil || percent < 0 || percent > 100 {
		return 0, false
	}
	return percent, true
}

func billingPhase(account string) string {
	mode := billingMode()
	if mode == "shadow" {
		return mode
	}
	if mode == "live" && account != "" {
		percent, _ := billingRolloutPercent()
		digest := sha256.Sum256([]byte("personal-agent:billing-rollout:v1:" + account))
		if int(binary.BigEndian.Uint32(digest[:4])%100) < percent || slices.Contains(billingPilotAccounts(), account) {
			return mode
		}
	}
	return ""
}

func validateBillingMetering(currency string) error {
	mode := billingMode()
	token := os.Getenv("BILLING_METERING_TOKEN")
	if !oneOf(mode, "off", "shadow", "live") {
		return fmt.Errorf("BILLING_METERING_MODE must be off, shadow or live")
	}
	if token != "" && (!bearerToken.MatchString(token) || len(token) < 32 ||
		token == os.Getenv("RUNTIME_SERVICE_TOKEN") || token == os.Getenv("MODEL_CONFIG_READ_TOKEN")) {
		return fmt.Errorf("BILLING_METERING_TOKEN must be a distinct service token of at least 32 characters")
	}
	if oneOf(mode, "shadow", "live") && (currency == "" || token == "") {
		return fmt.Errorf("metering requires BILLING_CURRENCY and BILLING_METERING_TOKEN")
	}
	percent, valid := billingRolloutPercent()
	if !valid {
		return fmt.Errorf("BILLING_METERING_ROLLOUT_PERCENT must be an integer from 0 to 100")
	}
	if mode == "live" && percent == 0 && len(billingPilotAccounts()) == 0 {
		return fmt.Errorf("live metering requires BILLING_METERING_ACCOUNTS or a positive BILLING_METERING_ROLLOUT_PERCENT")
	}
	return nil
}

func billingModelPrice(ctx context.Context, db database, version *string, modelID string) (*billingPrice, string, string, error) {
	if version == nil {
		return nil, "", "", nil
	}
	providerID, model, ok := strings.Cut(modelID, "/")
	if !ok {
		return nil, "", "", modelInvalid
	}
	var raw []byte
	var upstream, protocol string
	var usage *bool
	err := db.QueryRow(ctx, `SELECT m->'billingPrice',m->>'upstreamModel',p->>'protocol', (p->>'includeUsage')::boolean
		FROM model_config_versions v, jsonb_array_elements(v.providers) p, jsonb_array_elements(p->'models') m
		WHERE v.id=$1 AND p->>'id'=$2 AND m->>'id'=$3`, *version, providerID, model).Scan(&raw, &upstream, &protocol, &usage)
	if err == pgx.ErrNoRows || err == nil && len(raw) == 0 {
		return nil, "", "", nil
	}
	if err != nil {
		return nil, "", "", err
	}
	var price billingPrice
	if err := json.Unmarshal(raw, &price); err != nil {
		return nil, "", "", err
	}
	if !price.free() && !supportsBillingUsage(protocol, usage) {
		return nil, "", "", billingUnavailable
	}
	return &price, providerID, upstream, nil
}

func supportsBillingUsage(protocol string, usage *bool) bool {
	return protocol == "openai-responses" || protocol == "openai-compatible" && (usage == nil || *usage)
}
