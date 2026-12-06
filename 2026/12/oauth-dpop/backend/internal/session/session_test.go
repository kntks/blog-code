package session

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"oauth-dpop/internal/trace"
)

func TestSessionPrunesAndClonesLearningTraces(t *testing.T) {
	now := time.Date(2026, 9, 19, 12, 0, 0, 0, time.UTC)
	value := &Session{Traces: []trace.Event{
		trace.NewEvent(trace.Event{ProtocolStep: "expired", Request: map[string]any{"safe": "old"}}, now.Add(-trace.TTL)),
		trace.NewEvent(trace.Event{ProtocolStep: "live", Request: map[string]any{"safe": "new"}}, now),
	}}
	value.PruneTraces(now)
	if len(value.Traces) != 1 || value.Traces[0].ProtocolStep != "live" {
		t.Fatalf("PruneTraces() = %+v", value.Traces)
	}
	clone := value.Clone()
	clone.Traces[0].Request["safe"] = "changed"
	if value.Traces[0].Request["safe"] != "new" {
		t.Fatal("Clone() shared mutable trace data")
	}
}

func TestSessionCannotBeSerializedWithConfidentialFields(t *testing.T) {
	value := &Session{
		ID:           "opaque-id",
		CSRFToken:    "csrf-value",
		AccessToken:  "access-secret",
		RefreshToken: "refresh-secret",
		Transactions: map[string]AuthorizationTransaction{
			"state-value": {Nonce: "nonce-value", PKCEVerifier: "verifier-value"},
		},
		ExpiresAt: time.Now().Add(SessionTTL),
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("json.Marshal() error = %v", err)
	}
	for _, forbidden := range []string{"opaque-id", "csrf-value", "access-secret", "refresh-secret", "state-value", "nonce-value", "verifier-value"} {
		if strings.Contains(string(encoded), forbidden) {
			t.Errorf("serialized session contains confidential field %q", forbidden)
		}
	}
	if string(encoded) != "{}" {
		t.Fatalf("serialized session = %s, want empty object", encoded)
	}
}
