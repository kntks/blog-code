package session

import (
	"errors"
	"time"

	"oauth-dpop/internal/dpop"
	"oauth-dpop/internal/trace"
)

const (
	SessionTTL       = 30 * time.Minute
	TransactionTTL   = 5 * time.Minute
	ResourceNonceTTL = 5 * time.Minute
)

var (
	ErrNotFound       = errors.New("session not found")
	ErrInvalidSession = errors.New("invalid session")
	ErrAlreadyExists  = errors.New("session already exists")
)

// Store keeps confidential OAuth state exclusively on the Go server.
type Store interface {
	Create(*Session) error
	Get(id string) (*Session, error)
	Update(id string, update func(*Session) error) error
	Delete(id string)
}

// AuthorizationTransaction holds one pending state-keyed authorization flow.
type AuthorizationTransaction struct {
	Nonce         string
	PKCEVerifier  string
	KeyThumbprint string
	ExpiresAt     time.Time
}

// Session contains all confidential-client state. It must never be serialized
// into an HTTP response.
type Session struct {
	ID                     string                              `json:"-"`
	CSRFToken              string                              `json:"-"`
	DPoPKey                *dpop.KeyPair                       `json:"-"`
	AccessToken            string                              `json:"-"`
	RefreshToken           string                              `json:"-"`
	AccessTokenExpiresAt   time.Time                           `json:"-"`
	ResourceNonce          string                              `json:"-"`
	ResourceNonceExpiresAt time.Time                           `json:"-"`
	Transactions           map[string]AuthorizationTransaction `json:"-"`
	Traces                 []trace.Event                       `json:"-"`
	ExpiresAt              time.Time                           `json:"-"`
}

// Clone makes an isolated copy of mutable session state. KeyPair is immutable
// after creation, so its pointer can safely be shared by snapshots.
func (s *Session) Clone() *Session {
	if s == nil {
		return nil
	}
	clone := *s
	clone.Transactions = make(map[string]AuthorizationTransaction, len(s.Transactions))
	for state, transaction := range s.Transactions {
		clone.Transactions[state] = transaction
	}
	clone.Traces = trace.CloneEvents(s.Traces)
	return &clone
}

// PruneTransactions removes expired OAuth transactions before reads or writes.
func (s *Session) PruneTransactions(now time.Time) {
	for state, transaction := range s.Transactions {
		if !transaction.ExpiresAt.After(now) {
			delete(s.Transactions, state)
		}
	}
}

// PruneTraces removes expired learning data independently of OAuth state.
func (s *Session) PruneTraces(now time.Time) {
	s.Traces = trace.Prune(s.Traces, now)
}
