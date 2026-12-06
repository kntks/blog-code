package trace

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestTraceSchemaUsesTheSharedJSONContract(t *testing.T) {
	now := time.Date(2026, 9, 19, 12, 0, 0, 0, time.FixedZone("test", 9*60*60))
	value := NewEvent(Event{
		Actor: "public-client", Scenario: "public", ProtocolStep: "token_exchange",
		Request: map[string]any{"method": "POST"}, Response: map[string]any{"status": 200},
		JWT:           DecodedJWT{Header: map[string]any{"typ": "dpop+jwt"}, Payload: map[string]any{"htm": "POST"}},
		JWKThumbprint: "jkt", ATH: "ath", ConfirmationJKT: "cnf",
		ValidationResult: ValidationResult{Status: "success"}, RFCSection: "RFC 9449 §5",
	}, now)
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"actor", "scenario", "protocolStep", "request", "response", "jwt", "header", "payload", "jwkThumbprint", "ath", "cnfJkt", "validationResult", "rfcSection", "timestamp"} {
		if !strings.Contains(string(encoded), `"`+field+`"`) {
			t.Errorf("trace schema is missing %q: %s", field, encoded)
		}
	}
	if value.Timestamp.Location() != time.UTC {
		t.Fatalf("timestamp location = %v, want UTC", value.Timestamp.Location())
	}
}

func TestTraceSanitizationNeverStoresProtectedMaterial(t *testing.T) {
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"ES256","jwk":{"kty":"EC","d":"private-key"}}`))
	payload := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"user","access_token":"payload-token"}`))
	jwt := header + "." + payload + ".c2lnbmF0dXJl"
	value := NewEvent(Event{
		Request: map[string]any{
			"headers":  http.Header{"Authorization": {"DPoP access-secret"}, "DPoP": {jwt}, "Cookie": {"oauth_session=value"}},
			"body":     map[string]any{"client_secret": "client-secret", "code_verifier": "verifier-value", "safe": "visible", "material": "-----BEGIN" + " PRIVATE KEY-----\nprivate-key"},
			"endpoint": "https://issuer.example/authorize?code=authorization-code&state=state-value#fragment",
		},
		Response: map[string]any{"access_token": "access-secret", "nested": []any{map[string]any{"privateKey": "key"}}},
		JWT:      DecodeJWT(jwt),
	}, time.Now())
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	text := string(encoded)
	for _, forbidden := range []string{"access-secret", "client-secret", "verifier-value", "oauth_session=value", "private-key", "payload-token", "authorization-code", "state-value", "fragment", jwt} {
		if strings.Contains(text, forbidden) {
			t.Errorf("sanitized trace contains %q: %s", forbidden, text)
		}
	}
	if !strings.Contains(text, "visible") || !strings.Contains(text, redacted) {
		t.Fatalf("sanitized trace lost safe fields or did not redact: %s", text)
	}
}

func TestTraceSanitizationCoversURLsAndSnapshotMetadata(t *testing.T) {
	value := Event{
		Request:       map[string]any{"endpoint": "https://user:url-password@example.com/api?token=secret", "nonce": "oidc-secret"},
		Response:      map[string]any{"raw": "Basic credential-value"},
		JWKThumbprint: "Bearer hidden-value", ValidationResult: ValidationResult{Status: "rejected", Reason: "DPoP hidden-value"},
	}
	snapshot := CloneEvents([]Event{value})
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"url-password", "oidc-secret", "credential-value", "hidden-value"} {
		if strings.Contains(string(encoded), secret) {
			t.Errorf("snapshot leaked %q", secret)
		}
	}
	if snapshot[0].Request["endpoint"] != "https://example.com/api" {
		t.Fatal("URL was not sanitized")
	}
	snapshot[0].Request["changed"] = true
	if _, exists := value.Request["changed"]; exists {
		t.Fatal("snapshot aliases source")
	}
}

func TestTraceTTLExpiresAfterThirtyMinutes(t *testing.T) {
	now := time.Date(2026, 9, 19, 12, 0, 0, 0, time.UTC)
	store := NewMemoryStoreWithClock(func() time.Time { return now })
	store.Append(Event{Actor: "client", Scenario: "public", ProtocolStep: "authorization"})
	if got := store.List(); len(got) != 1 {
		t.Fatalf("List() count = %d, want 1", len(got))
	}
	now = now.Add(TTL)
	if got := store.List(); len(got) != 0 {
		t.Fatalf("expired List() count = %d, want 0", len(got))
	}
}
