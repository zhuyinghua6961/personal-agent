package backend

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/json"
	"hash"
	"strings"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/pbkdf2"
)

type passwordCredential struct {
	Algorithm   string `json:"algorithm"`
	Salt        []byte `json:"salt"`
	Value       []byte `json:"value"`
	Iterations  uint32 `json:"iterations"`
	Memory      uint32 `json:"memory,omitempty"`
	Parallelism uint8  `json:"parallelism,omitempty"`
}

// Bound concurrent memory-hard password operations across all account endpoints.
var passwordSlots = make(chan struct{}, 4)

func (p passwordCredential) supported() bool {
	if len(p.Salt) < 8 || len(p.Salt) > 128 || len(p.Value) < 16 || len(p.Value) > 128 {
		return false
	}
	switch p.Algorithm {
	case "argon2id":
		return p.Iterations >= 2 && p.Iterations <= 10 && p.Memory >= 7168 && p.Memory <= 65536 &&
			p.Parallelism >= 1 && p.Parallelism <= 4
	case "pbkdf2-sha256", "pbkdf2-sha512":
		return p.Iterations >= 100000 && p.Iterations <= 1000000
	}
	return false
}

func (p passwordCredential) derive(password string) []byte {
	if p.Algorithm == "argon2id" {
		return argon2.IDKey([]byte(password), p.Salt, p.Iterations, p.Memory, p.Parallelism, uint32(len(p.Value)))
	}
	var digest func() hash.Hash = sha256.New
	if p.Algorithm == "pbkdf2-sha512" {
		digest = sha512.New
	}
	return pbkdf2.Key([]byte(password), p.Salt, int(p.Iterations), len(p.Value), digest)
}

func verifyPassword(raw []byte, password string) (passwordCredential, bool, error) {
	dummy := passwordCredential{"argon2id", make([]byte, 16), make([]byte, 32), 3, 32768, 1}
	var p passwordCredential
	valid := json.Unmarshal(raw, &p) == nil && p.supported()
	if !valid {
		p = dummy
	}
	select {
	case passwordSlots <- struct{}{}:
		defer func() { <-passwordSlots }()
	default:
		return p, false, authUnavailable
	}
	match := subtle.ConstantTimeCompare(p.derive(password), p.Value) == 1
	return p, match && valid, nil
}

func newPassword(password string) ([]byte, error) {
	select {
	case passwordSlots <- struct{}{}:
		defer func() { <-passwordSlots }()
	default:
		return nil, authUnavailable
	}
	p := passwordCredential{"argon2id", make([]byte, 16), make([]byte, 32), 3, 32768, 1}
	if _, err := rand.Read(p.Salt); err != nil {
		return nil, err
	}
	p.Value = p.derive(password)
	return json.Marshal(p)
}

func (p passwordCredential) needsUpgrade() bool {
	return p.Algorithm != "argon2id" || p.Iterations < 3 || p.Memory < 32768 || len(p.Salt) < 16 || len(p.Value) < 32
}

func validNewPassword(password string) bool {
	count := utf8.RuneCountInString(password)
	return count >= 12 && count <= 128 && strings.TrimSpace(password) != "" && !strings.ContainsAny(password, "\x00\r\n")
}
