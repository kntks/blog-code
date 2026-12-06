package store

import (
	"errors"
	"testing"
	"time"

	"oauth-dpop/internal/session"
)

func TestMemorySessionStoreIsolatesSnapshotsAndKeepsMultipleTransactions(t *testing.T) {
	store := NewMemorySessionStore()
	now := time.Now()
	store.now = func() time.Time { return now }
	value := &session.Session{
		ID:           "opaque-session-id",
		CSRFToken:    "csrf-token",
		Transactions: map[string]session.AuthorizationTransaction{},
		ExpiresAt:    now.Add(session.SessionTTL),
	}
	if err := store.Create(value); err != nil {
		t.Fatalf("Create() error = %v", err)
	}

	for _, state := range []string{"state-one", "state-two"} {
		state := state
		err := store.Update(value.ID, func(current *session.Session) error {
			current.Transactions[state] = session.AuthorizationTransaction{
				Nonce: state + "-nonce", ExpiresAt: now.Add(session.TransactionTTL),
			}
			return nil
		})
		if err != nil {
			t.Fatalf("Update(%q) error = %v", state, err)
		}
	}

	snapshot, err := store.Get(value.ID)
	if err != nil {
		t.Fatalf("Get() error = %v", err)
	}
	if len(snapshot.Transactions) != 2 {
		t.Fatalf("transaction count = %d, want 2", len(snapshot.Transactions))
	}
	snapshot.Transactions["state-three"] = session.AuthorizationTransaction{}
	snapshot.CSRFToken = "modified-outside-store"

	stored, err := store.Get(value.ID)
	if err != nil {
		t.Fatalf("second Get() error = %v", err)
	}
	if len(stored.Transactions) != 2 || stored.CSRFToken != "csrf-token" {
		t.Fatalf("store leaked mutable snapshot: %+v", stored)
	}
}

func TestMemorySessionStoreExpiresSessionsAndTransactions(t *testing.T) {
	store := NewMemorySessionStore()
	now := time.Now()
	store.now = func() time.Time { return now }
	value := &session.Session{
		ID: "session-id",
		Transactions: map[string]session.AuthorizationTransaction{
			"expired": {Nonce: "expired", ExpiresAt: now},
			"live":    {Nonce: "live", ExpiresAt: now.Add(time.Second)},
		},
		ExpiresAt: now.Add(session.SessionTTL),
	}
	if err := store.Create(value); err != nil {
		t.Fatal(err)
	}
	got, err := store.Get(value.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := got.Transactions["expired"]; ok {
		t.Fatal("expired transaction was retained")
	}
	if _, ok := got.Transactions["live"]; !ok {
		t.Fatal("live transaction was removed")
	}

	now = value.ExpiresAt
	if _, err := store.Get(value.ID); !errors.Is(err, session.ErrNotFound) {
		t.Fatalf("Get() error = %v, want ErrNotFound", err)
	}
}

func TestMemorySessionStoreUpdateAndDelete(t *testing.T) {
	store := NewMemorySessionStore()
	now := time.Now()
	store.now = func() time.Time { return now }
	value := &session.Session{ID: "session-id", ExpiresAt: now.Add(session.SessionTTL)}
	if err := store.Create(value); err != nil {
		t.Fatal(err)
	}
	if err := store.Update(value.ID, func(current *session.Session) error {
		current.AccessToken = "server-only-token"
		return nil
	}); err != nil {
		t.Fatalf("Update() error = %v", err)
	}
	got, err := store.Get(value.ID)
	if err != nil || got.AccessToken != "server-only-token" {
		t.Fatalf("Get() = %+v, %v", got, err)
	}
	store.Delete(value.ID)
	if _, err := store.Get(value.ID); !errors.Is(err, session.ErrNotFound) {
		t.Fatalf("Get() after Delete error = %v, want ErrNotFound", err)
	}
}
