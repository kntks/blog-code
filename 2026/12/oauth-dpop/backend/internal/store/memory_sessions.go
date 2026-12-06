package store

import (
	"sync"
	"time"

	"oauth-dpop/internal/session"
)

// MemorySessionStore is a process-local session store for the single-instance
// learning application. A shared store is intentionally out of scope.
type MemorySessionStore struct {
	mu       sync.Mutex
	sessions map[string]*session.Session
	now      func() time.Time
}

func NewMemorySessionStore() *MemorySessionStore {
	return &MemorySessionStore{
		sessions: make(map[string]*session.Session),
		now:      time.Now,
	}
}

// Create stores a new session without retaining the caller's mutable maps.
func (s *MemorySessionStore) Create(value *session.Session) error {
	if value == nil || value.ID == "" {
		return session.ErrInvalidSession
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.pruneExpiredLocked(now)
	if _, exists := s.sessions[value.ID]; exists {
		return session.ErrAlreadyExists
	}
	stored := value.Clone()
	stored.PruneTransactions(now)
	stored.PruneTraces(now)
	s.sessions[value.ID] = stored
	return nil
}

// Get returns an isolated, unexpired session snapshot.
func (s *MemorySessionStore) Get(id string) (*session.Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.pruneExpiredLocked(now)
	stored, ok := s.sessions[id]
	if !ok {
		return nil, session.ErrNotFound
	}
	if !stored.ExpiresAt.After(now) {
		delete(s.sessions, id)
		return nil, session.ErrNotFound
	}
	stored = stored.Clone()
	stored.PruneTransactions(now)
	stored.PruneTraces(now)
	s.sessions[id] = stored.Clone()
	return stored, nil
}

// Update atomically applies a mutation to an unexpired session.
func (s *MemorySessionStore) Update(id string, update func(*session.Session) error) error {
	if update == nil {
		return session.ErrNotFound
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.pruneExpiredLocked(now)
	stored, ok := s.sessions[id]
	if !ok {
		return session.ErrNotFound
	}
	if !stored.ExpiresAt.After(now) {
		delete(s.sessions, id)
		return session.ErrNotFound
	}
	updated := stored.Clone()
	updated.PruneTransactions(now)
	updated.PruneTraces(now)
	if err := update(updated); err != nil {
		return err
	}
	s.sessions[id] = updated.Clone()
	return nil
}

// Delete removes a session and releases its server-side OAuth state.
func (s *MemorySessionStore) Delete(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.sessions, id)
}

func (s *MemorySessionStore) pruneExpiredLocked(now time.Time) {
	for id, stored := range s.sessions {
		if !stored.ExpiresAt.After(now) {
			delete(s.sessions, id)
		}
	}
}
