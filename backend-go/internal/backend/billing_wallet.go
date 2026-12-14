package backend

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"golang.org/x/text/currency"
	"personal-agent/backend-go/internal/timeouts"
)

const (
	billingMicro      = int64(1_000_000)
	billingMaxBalance = int64(1_000_000_000_000_000)
)

var (
	billingConflict         = problem(409, "IDEMPOTENCY_CONFLICT", "此提交键已用于其他计费操作")
	billingRevisionConflict = problem(409, "REVISION_CONFLICT", "钱包已更新，请重新核对余额")
	billingInsufficient     = problem(409, "BILLING_INSUFFICIENT_FUNDS", "可用额度不足")
	billingBalanceLimit     = problem(409, "BILLING_BALANCE_LIMIT", "到账后将超过钱包额度上限")
	billingAmountPattern    = regexp.MustCompile("^(0|[1-9][0-9]{0,9})([.][0-9]{1,6})?$")
)

type billingConfig struct {
	currency   string
	redemption redemptionKeys
}

func loadBillingConfig() (*billingConfig, error) {
	code := billingCurrency()
	if err := validateBillingMetering(code); err != nil {
		return nil, err
	}
	if code == "" {
		return nil, nil
	}
	if _, err := currency.ParseISO(code); err != nil || code == "XXX" || strings.ToUpper(code) != code {
		return nil, fmt.Errorf("BILLING_CURRENCY must be an ISO 4217 currency code")
	}
	keys, err := loadRedemptionKeys(os.Getenv("BILLING_REDEMPTION_KEY_ID"), os.Getenv("BILLING_REDEMPTION_KEYS"))
	if err != nil {
		return nil, err
	}
	return &billingConfig{currency: code, redemption: keys}, nil
}

type billingAmount int64

func parseBillingAmount(raw string) (billingAmount, bool) {
	if !billingAmountPattern.MatchString(raw) {
		return 0, false
	}
	whole, fraction, _ := strings.Cut(raw, ".")
	units, _ := strconv.ParseInt(whole, 10, 64)
	micros, _ := strconv.ParseInt(fraction+strings.Repeat("0", 6-len(fraction)), 10, 64)
	value := units*billingMicro + micros
	return billingAmount(value), value <= billingMaxBalance
}

func (a billingAmount) decimal() string {
	value := int64(a)
	sign := ""
	if value < 0 {
		sign, value = "-", -value
	}
	return fmt.Sprintf("%s%d.%06d", sign, value/billingMicro, value%billingMicro)
}

func (a billingAmount) MarshalJSON() ([]byte, error) {
	return json.Marshal(a.decimal())
}

type billingCursor struct {
	At time.Time
	ID string
}

func billingPage(r *request) (int, billingCursor, error) {
	limit, ok := pageLimit(r.query("limit"), 30, 3, false)
	var cursor billingCursor
	if value := r.query("cursor"); value != nil {
		ok = ok && decodeCursor(*value, 256, &cursor) && !cursor.At.IsZero() && uuidPattern.MatchString(cursor.ID)
	}
	if !ok {
		return 0, cursor, invalid("分页参数无效")
	}
	return limit, cursor, nil
}

func (c billingCursor) timeArg() *time.Time {
	if c.At.IsZero() {
		return nil
	}
	return &c.At
}

type walletTotals struct {
	Currency  string        `json:"currency"`
	Revision  int64         `json:"revision"`
	Available billingAmount `json:"available"`
	Reserved  billingAmount `json:"reserved"`
	Expiring  billingAmount `json:"expiring"`
}

type billingGrant struct {
	ID        string        `json:"id"`
	Source    string        `json:"source"`
	Original  billingAmount `json:"original"`
	Remaining billingAmount `json:"remaining"`
	Reserved  billingAmount `json:"reserved"`
	CreatedAt time.Time     `json:"createdAt"`
	ExpiresAt *time.Time    `json:"expiresAt"`
}

type walletView struct {
	walletTotals
	Grants object `json:"grants"`
}

func readWalletTotals(ctx context.Context, db database, accountID, code string, at time.Time) (walletTotals, error) {
	wallet := walletTotals{Currency: code}
	err := db.QueryRow(ctx, `SELECT COALESCE(w.currency,$2),COALESCE(w.revision,0),
		(SELECT COALESCE(sum(remaining-reserved) FILTER (WHERE expires_at IS NULL OR expires_at>$3),0) FROM billing_grants WHERE account_id=$1),
		(SELECT COALESCE(sum(reserved),0) FROM billing_grants WHERE account_id=$1),
		(SELECT COALESCE(sum(remaining-reserved) FILTER (WHERE expires_at>$3 AND expires_at<=$3::timestamptz+interval '168 hours'),0)
		 FROM billing_grants WHERE account_id=$1)
		FROM (SELECT 1) AS singleton LEFT JOIN billing_wallets w ON w.account_id=$1`,
		accountID, code, at).Scan(&wallet.Currency, &wallet.Revision, &wallet.Available, &wallet.Reserved, &wallet.Expiring)
	return wallet, err
}

func readBillingWallet(ctx context.Context, db database, accountID, code string, limit int, cursor billingCursor) (walletView, error) {
	var at time.Time
	if err := db.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&at); err != nil {
		return walletView{}, err
	}
	totals, err := readWalletTotals(ctx, db, accountID, code, at)
	if err != nil {
		return walletView{}, err
	}
	items, err := queryRows(ctx, db, `SELECT id,source,original,
		CASE WHEN expires_at<=$2 THEN reserved ELSE remaining END,reserved,created_at,expires_at
		FROM billing_grants WHERE account_id=$1 AND
		($3::timestamptz IS NULL OR (created_at,id)<($3,NULLIF($4,'')::uuid))
		ORDER BY created_at DESC,id DESC LIMIT $5`, func(row rowScanner) (billingGrant, error) {
		var item billingGrant
		err := row.Scan(&item.ID, &item.Source, &item.Original, &item.Remaining, &item.Reserved, &item.CreatedAt, &item.ExpiresAt)
		return item, err
	}, accountID, at, cursor.timeArg(), cursor.ID, limit+1)
	return walletView{totals, page(items, limit, func(item billingGrant) string {
		return encodeCursor(billingCursor{item.CreatedAt, item.ID})
	})}, err
}

func ensureBillingCurrency(ctx context.Context, tx pgx.Tx, code string) error {
	if _, err := tx.Exec(ctx, `INSERT INTO billing_wallet_currency(currency)
		SELECT $1 WHERE NOT EXISTS (SELECT 1 FROM billing_wallet_currency) ON CONFLICT DO NOTHING`, code); err != nil {
		return err
	}
	var persisted string
	if err := tx.QueryRow(ctx, "SELECT currency FROM billing_wallet_currency WHERE singleton").Scan(&persisted); err != nil {
		return err
	}
	if persisted != code {
		return fmt.Errorf("configured billing currency differs from stored wallet currency")
	}
	return nil
}

func lockBillingWallet(ctx context.Context, tx pgx.Tx, accountID, code string) (int64, error) {
	if err := ensureBillingCurrency(ctx, tx, code); err != nil {
		return 0, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO billing_wallets(account_id,currency)
		VALUES($1,$2) ON CONFLICT(account_id) DO NOTHING`, accountID, code); err != nil {
		return 0, err
	}
	var revision int64
	err := tx.QueryRow(ctx, "SELECT revision FROM billing_wallets WHERE account_id=$1 FOR UPDATE", accountID).Scan(&revision)
	return revision, err
}

type billingAllocation struct {
	grantID string
	amount  billingAmount
}

func writeBillingEntry(ctx context.Context, tx pgx.Tx, accountID, kind string, actor *string, at time.Time, allocations []billingAllocation) (string, error) {
	id := uuid.NewString()
	var total billingAmount
	for _, allocation := range allocations {
		total += allocation.amount
	}
	if _, err := tx.Exec(ctx, `INSERT INTO billing_ledger_entries(id,account_id,kind,amount,actor_id,created_at)
		VALUES($1,$2,$3,$4,$5,$6)`, id, accountID, kind, total, actor, at); err != nil {
		return "", err
	}
	for _, allocation := range allocations {
		if _, err := tx.Exec(ctx, `INSERT INTO billing_ledger_allocations(account_id,entry_id,grant_id,amount)
			VALUES($1,$2,$3,$4)`, accountID, id, allocation.grantID, allocation.amount); err != nil {
			return "", err
		}
	}
	_, err := tx.Exec(ctx, "UPDATE billing_wallets SET revision=revision+1 WHERE account_id=$1", accountID)
	return id, err
}

func expireBillingGrants(ctx context.Context, tx pgx.Tx, accountID string, at time.Time) error {
	grants, err := queryRows(ctx, tx, `SELECT id,reserved-remaining FROM billing_grants
		WHERE account_id=$1 AND expires_at<=$2 AND remaining>reserved ORDER BY expires_at,created_at,id`,
		func(row rowScanner) (billingAllocation, error) {
			var item billingAllocation
			err := row.Scan(&item.grantID, &item.amount)
			return item, err
		}, accountID, at)
	if err != nil {
		return err
	}
	for _, grant := range grants {
		if _, err := tx.Exec(ctx, "UPDATE billing_grants SET remaining=reserved WHERE id=$1", grant.grantID); err != nil {
			return err
		}
		if _, err := writeBillingEntry(ctx, tx, accountID, "expiration", nil, at, []billingAllocation{grant}); err != nil {
			return err
		}
	}
	return nil
}

func creditBillingWallet(ctx context.Context, tx pgx.Tx, accountID, code, source string, actor *string,
	amount billingAmount, at time.Time, expires *time.Time) (grantID, entryID string, err error) {
	wallet, err := readWalletTotals(ctx, tx, accountID, code, at)
	if err != nil {
		return "", "", err
	}
	if wallet.Available+wallet.Reserved+amount > billingAmount(billingMaxBalance) {
		return "", "", billingBalanceLimit
	}
	grantID = uuid.NewString()
	if _, err := tx.Exec(ctx, `INSERT INTO billing_grants(id,account_id,source,original,remaining,created_at,expires_at)
		VALUES($1,$2,$3,$4,$4,$5,$6)`, grantID, accountID, source, amount, at, expires); err != nil {
		return "", "", err
	}
	entryID, err = writeBillingEntry(ctx, tx, accountID, source, actor, at, []billingAllocation{{grantID, amount}})
	return grantID, entryID, err
}

func deductBillingWallet(ctx context.Context, tx pgx.Tx, accountID, actor string, amount billingAmount, at time.Time) (string, error) {
	grants, err := queryRows(ctx, tx, `SELECT id,remaining-reserved FROM billing_grants
		WHERE account_id=$1 AND remaining>reserved AND (expires_at IS NULL OR expires_at>$2)
		ORDER BY expires_at NULLS LAST,created_at,id`, func(row rowScanner) (billingAllocation, error) {
		var item billingAllocation
		err := row.Scan(&item.grantID, &item.amount)
		return item, err
	}, accountID, at)
	if err != nil {
		return "", err
	}
	var allocations []billingAllocation
	pending := amount
	for _, grant := range grants {
		used := min(pending, grant.amount)
		pending -= used
		allocations = append(allocations, billingAllocation{grant.grantID, -used})
		if pending == 0 {
			break
		}
	}
	if pending != 0 {
		return "", billingInsufficient
	}
	for _, allocation := range allocations {
		if _, err := tx.Exec(ctx, "UPDATE billing_grants SET remaining=remaining+$2 WHERE id=$1", allocation.grantID, allocation.amount); err != nil {
			return "", err
		}
	}
	return writeBillingEntry(ctx, tx, accountID, "deduction", &actor, at, allocations)
}

// The owner transaction serializes admin mutations, including the first use of an idempotency key.
func billingAdminMutation(r *request, tx pgx.Tx, operation string, input any, run func() (object, error)) (object, bool, error) {
	payload, err := json.Marshal(input)
	if err != nil {
		return nil, false, err
	}
	hash := sha256.Sum256(payload)
	ctx, actor, key := r.Context(), r.account.ID, r.Request.Header.Get("Idempotency-Key")
	var previous []byte
	var result object
	err = tx.QueryRow(ctx, `SELECT input_hash,result FROM billing_admin_operations
		WHERE actor_id=$1 AND operation=$2 AND idempotency_key=$3`, actor, operation, key).Scan(&previous, &result)
	if err == nil {
		if [32]byte(previous) != hash {
			return nil, false, billingConflict
		}
		return result, true, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return nil, false, err
	}
	result, err = run()
	if err != nil {
		return nil, false, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO billing_admin_operations(actor_id,operation,idempotency_key,input_hash,result)
		VALUES($1,$2,$3,$4,$5)`, actor, operation, key, hash[:], result)
	return result, false, err
}

func (s *Service) MaintainBillingWallets(ctx context.Context) {
	if s.billing == nil {
		return
	}
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		work, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
		if err := s.sweepBillingWallets(work); err != nil && ctx.Err() == nil {
			log.Printf("billing expiration sweep failed (%T)", err)
		}
		cancel()
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *Service) sweepBillingWallets(ctx context.Context) error {
	accounts, err := queryRows(ctx, s.db, `SELECT account_id FROM billing_grants
		WHERE expires_at<=statement_timestamp() AND remaining>reserved
		GROUP BY account_id ORDER BY min(expires_at),account_id LIMIT 40`, func(row rowScanner) (string, error) {
		var id string
		err := row.Scan(&id)
		return id, err
	})
	if err != nil {
		return err
	}
	for _, id := range accounts {
		err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
			var locked string
			err := tx.QueryRow(ctx, "SELECT account_id FROM billing_wallets WHERE account_id=$1 FOR UPDATE SKIP LOCKED", id).Scan(&locked)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			if err != nil {
				return err
			}
			var at time.Time
			if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&at); err != nil {
				return err
			}
			return expireBillingGrants(ctx, tx, id, at)
		})
		if err != nil {
			return err
		}
	}
	return nil
}
