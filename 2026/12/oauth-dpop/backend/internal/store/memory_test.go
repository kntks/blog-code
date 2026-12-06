package store

import (
	"testing"
	"time"
)

func TestMemoryNonceStoreTTL(t *testing.T) {
	now := time.Date(2025, time.January, 2, 3, 4, 5, 0, time.UTC)
	store := NewMemoryNonceStore()
	store.now = func() time.Time { return now }
	store.SetNonce("key", "nonce", time.Minute)
	if got, ok := store.GetNonce("key"); !ok || got != "nonce" {
		t.Fatalf("GetNonce() = %q, %t", got, ok)
	}
	now = now.Add(time.Minute)
	if _, ok := store.GetNonce("key"); ok {
		t.Fatal("expired nonce was returned")
	}
}

func TestMemoryReplayStoreTTL(t *testing.T) {
	now := time.Date(2025, time.January, 2, 3, 4, 5, 0, time.UTC)
	store := NewMemoryReplayStore()
	store.now = func() time.Time { return now }
	if !store.MarkUsed("key+jti", time.Minute) {
		t.Fatal("first replay record was rejected")
	}
	if store.MarkUsed("key+jti", time.Minute) {
		t.Fatal("duplicate replay record was accepted")
	}
	now = now.Add(time.Minute)
	if !store.MarkUsed("key+jti", time.Minute) {
		t.Fatal("expired replay record remained active")
	}
}

func TestMemoryNonceStoreCompareAndSet(t *testing.T) {
	store := NewMemoryNonceStore()
	store.SetNonce("key", "old", time.Minute)
	if !store.CompareAndSetNonce("key", "old", "next", time.Minute) {
		t.Fatal("current nonce was not rotated")
	}
	if store.CompareAndSetNonce("key", "old", "stale", time.Minute) {
		t.Fatal("stale nonce was accepted for rotation")
	}
	if got, ok := store.GetNonce("key"); !ok || got != "next" {
		t.Fatalf("GetNonce() = %q, %t; want next", got, ok)
	}
}
