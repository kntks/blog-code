package trace

import (
	"sync"
	"time"
)

// MemoryStore keeps sanitized learning events in process memory.
type MemoryStore struct {
	mu     sync.Mutex
	events []Event
	now    func() time.Time
}

func NewMemoryStore() *MemoryStore {
	return NewMemoryStoreWithClock(time.Now)
}

// NewMemoryStoreWithClock provides deterministic TTL tests without exposing a
// mutable production clock.
func NewMemoryStoreWithClock(now func() time.Time) *MemoryStore {
	if now == nil {
		now = time.Now
	}
	return &MemoryStore{now: now}
}

// Append sanitizes, timestamps, stores, and returns the stored event.
func (s *MemoryStore) Append(value Event) Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.events = Prune(s.events, now)
	stored := NewEvent(value, now)
	s.events = append(s.events, stored)
	return CloneEvents([]Event{stored})[0]
}

// List returns isolated snapshots of all unexpired events.
func (s *MemoryStore) List() []Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = Prune(s.events, s.now())
	return CloneEvents(s.events)
}

func (s *MemoryStore) Clear() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = nil
}
