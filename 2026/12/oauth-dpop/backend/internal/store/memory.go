package store

import (
	"sync"
	"time"
)

// NonceStore holds the one-time server nonce associated with a DPoP key.
type NonceStore interface {
	GetNonce(key string) (string, bool)
	SetNonce(key, nonce string, ttl time.Duration)
	CompareAndSetNonce(key, expected, next string, ttl time.Duration) bool
}

// ReplayStore atomically records proof identifiers until their TTL expires.
type ReplayStore interface {
	MarkUsed(key string, ttl time.Duration) bool
}

type nonceEntry struct {
	value     string
	expiresAt time.Time
}

// MemoryNonceStore is a concurrency-safe, process-local nonce store.
type MemoryNonceStore struct {
	mu      sync.Mutex
	entries map[string]nonceEntry
	now     func() time.Time
}

func NewMemoryNonceStore() *MemoryNonceStore {
	return &MemoryNonceStore{entries: make(map[string]nonceEntry), now: time.Now}
}

func (s *MemoryNonceStore) GetNonce(key string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.entries[key]
	if !ok {
		return "", false
	}
	if !entry.expiresAt.After(s.now()) {
		delete(s.entries, key)
		return "", false
	}
	return entry.value, true
}

func (s *MemoryNonceStore) SetNonce(key, nonce string, ttl time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for existingKey, entry := range s.entries {
		if !entry.expiresAt.After(now) {
			delete(s.entries, existingKey)
		}
	}
	if ttl <= 0 {
		delete(s.entries, key)
		return
	}
	s.entries[key] = nonceEntry{value: nonce, expiresAt: now.Add(ttl)}
}

// CompareAndSetNonce rotates a live nonce only if it still matches the value
// presented by the caller, so concurrent requests cannot both consume it.
func (s *MemoryNonceStore) CompareAndSetNonce(key, expected, next string, ttl time.Duration) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	entry, ok := s.entries[key]
	if !ok {
		return false
	}
	if !entry.expiresAt.After(now) {
		delete(s.entries, key)
		return false
	}
	if entry.value != expected || ttl <= 0 {
		return false
	}
	s.entries[key] = nonceEntry{value: next, expiresAt: now.Add(ttl)}
	return true
}

// MemoryReplayStore is a concurrency-safe, process-local replay store.
type MemoryReplayStore struct {
	mu      sync.Mutex
	entries map[string]time.Time
	now     func() time.Time
}

func NewMemoryReplayStore() *MemoryReplayStore {
	return &MemoryReplayStore{entries: make(map[string]time.Time), now: time.Now}
}

func (s *MemoryReplayStore) MarkUsed(key string, ttl time.Duration) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for existingKey, expiresAt := range s.entries {
		if !expiresAt.After(now) {
			delete(s.entries, existingKey)
		}
	}
	if expiresAt, ok := s.entries[key]; ok && expiresAt.After(now) {
		return false
	}
	if ttl <= 0 {
		return false
	}
	s.entries[key] = now.Add(ttl)
	return true
}
