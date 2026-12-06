// Package trace defines the sanitized learning events shared by the OAuth
// client scenarios. Events are display data only and must never be used to
// make protocol or authorization decisions.
package trace

import (
	"crypto"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/lestrrat-go/jwx/v3/jwk"
)

const (
	// TTL bounds process-local learning data to the same lifetime as a BFF
	// session.
	TTL      = 30 * time.Minute
	redacted = "[REDACTED]"
)

// ValidationResult records an observable protocol outcome without exposing
// internal errors in an HTTP response.
type ValidationResult struct {
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

// DecodedJWT contains decoded, unverified display data. Verification results
// are represented separately in ValidationResult.
type DecodedJWT struct {
	Header  map[string]any `json:"header"`
	Payload map[string]any `json:"payload"`
}

// Event is the common JSON contract used by Go and browser-owned flows.
type Event struct {
	Actor            string           `json:"actor"`
	Scenario         string           `json:"scenario"`
	ProtocolStep     string           `json:"protocolStep"`
	Request          map[string]any   `json:"request"`
	Response         map[string]any   `json:"response"`
	JWT              DecodedJWT       `json:"jwt"`
	JWKThumbprint    string           `json:"jwkThumbprint"`
	ATH              string           `json:"ath"`
	ConfirmationJKT  string           `json:"cnfJkt"`
	ValidationResult ValidationResult `json:"validationResult"`
	RFCSection       string           `json:"rfcSection"`
	Timestamp        time.Time        `json:"timestamp"`
}

// NewEvent stamps and sanitizes an event before it enters trace storage.
func NewEvent(value Event, now time.Time) Event {
	value.Timestamp = now.UTC()
	for _, field := range []*string{&value.Actor, &value.Scenario, &value.ProtocolStep, &value.JWKThumbprint, &value.ATH, &value.ConfirmationJKT, &value.ValidationResult.Status, &value.ValidationResult.Reason, &value.RFCSection} {
		*field = sanitizeText(*field)
	}
	value.Request = SanitizeMap(value.Request)
	value.Response = SanitizeMap(value.Response)
	value.JWT = DecodedJWT{
		Header:  SanitizeMap(value.JWT.Header),
		Payload: SanitizeMap(value.JWT.Payload),
	}
	return value
}

// SanitizeMap recursively copies JSON-shaped learning data while redacting
// credentials and authorization transaction material by field name.
func SanitizeMap(value map[string]any) map[string]any {
	result := make(map[string]any, len(value))
	for key, item := range value {
		if sensitiveKey(key) {
			result[key] = redacted
			continue
		}
		if stringValue, ok := item.(string); ok && urlKey(key) {
			result[key] = sanitizeURL(stringValue)
			continue
		}
		result[key] = sanitizeValue(item)
	}
	return result
}

func sanitizeValue(value any) any {
	switch typed := value.(type) {
	case map[string]any:
		return SanitizeMap(typed)
	case map[string]string:
		mapped := make(map[string]any, len(typed))
		for key, item := range typed {
			mapped[key] = item
		}
		return SanitizeMap(mapped)
	case map[string][]string:
		mapped := make(map[string]any, len(typed))
		for key, item := range typed {
			mapped[key] = item
		}
		return SanitizeMap(mapped)
	case http.Header:
		mapped := make(map[string]any, len(typed))
		for key, item := range typed {
			mapped[key] = item
		}
		return SanitizeMap(mapped)
	case []any:
		result := make([]any, len(typed))
		for index, item := range typed {
			result[index] = sanitizeValue(item)
		}
		return result
	case []string:
		result := make([]any, len(typed))
		for index, item := range typed {
			result[index] = sanitizeValue(item)
		}
		return result
	case string:
		return sanitizeText(typed)
	default:
		return typed
	}
}

func sanitizeText(value string) string {
	lower := strings.ToLower(strings.TrimSpace(value))
	if strings.HasPrefix(lower, "basic ") || strings.HasPrefix(lower, "bearer ") || strings.HasPrefix(lower, "dpop ") ||
		strings.Contains(lower, "-----begin private key-----") || strings.Contains(lower, "-----begin ec private key-----") || looksLikeJWT(value) {
		return redacted
	}
	return value
}

func sensitiveKey(key string) bool {
	normalized := strings.NewReplacer("_", "", "-", "", ".", "", " ", "").Replace(strings.ToLower(key))
	switch normalized {
	case "authorization", "authorizationurl", "proxyauthorization", "dpop", "cookie", "setcookie",
		"clientsecret", "password", "privatekey", "csrf", "csrftoken",
		"accesstoken", "refreshtoken", "idtoken", "token",
		"code", "codeverifier", "state", "nonce", "requesturi",
		"d", "p", "q", "dp", "dq", "qi", "oth", "k":
		return true
	default:
		return false
	}
}

// urlKey reports fields whose query and fragment must not enter a trace.
func urlKey(key string) bool {
	normalized := strings.NewReplacer("_", "", "-", "", ".", "", " ", "").Replace(strings.ToLower(key))
	return normalized == "url" || normalized == "endpoint" || normalized == "htu" || normalized == "redirecturi"
}

func sanitizeURL(value string) string {
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return redacted
	}
	parsed.User = nil
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String()
}

func looksLikeJWT(value string) bool {
	parts := strings.Split(value, ".")
	if len(parts) != 3 || parts[0] == "" || parts[1] == "" || parts[2] == "" {
		return false
	}
	for _, part := range parts {
		if _, err := base64.RawURLEncoding.DecodeString(part); err != nil {
			return false
		}
	}
	return true
}

// DecodeJWT decodes JWT display fields without verifying the token. Callers
// must separately record the actual validation result.
func DecodeJWT(token string) DecodedJWT {
	result := DecodedJWT{Header: map[string]any{}, Payload: map[string]any{}}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return result
	}
	decodeJSONPart(parts[0], &result.Header)
	decodeJSONPart(parts[1], &result.Payload)
	result.Header = SanitizeMap(result.Header)
	result.Payload = SanitizeMap(result.Payload)
	return result
}

func decodeJSONPart(value string, target *map[string]any) {
	decoded, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		return
	}
	var result map[string]any
	if err := json.Unmarshal(decoded, &result); err == nil && result != nil {
		*target = result
	}
}

// ProofThumbprint computes the public JWK display binding, not authorization.
func ProofThumbprint(jwt DecodedJWT) string {
	encoded, err := json.Marshal(jwt.Header["jwk"])
	if err != nil {
		return ""
	}
	key, err := jwk.ParseKey(encoded)
	if err != nil {
		return ""
	}
	digest, err := key.Thumbprint(crypto.SHA256)
	if err != nil {
		return ""
	}
	return base64.RawURLEncoding.EncodeToString(digest)
}

// ConfirmationThumbprint returns cnf.jkt from decoded display claims.
func ConfirmationThumbprint(jwt DecodedJWT) string {
	confirmation, ok := jwt.Payload["cnf"].(map[string]any)
	if !ok {
		return ""
	}
	thumbprint, _ := confirmation["jkt"].(string)
	return thumbprint
}

// CloneEvents returns a deep, sanitized event copy suitable for snapshots and
// HTTP serialization.
func CloneEvents(events []Event) []Event {
	if len(events) == 0 {
		return []Event{}
	}
	result := make([]Event, len(events))
	for index, event := range events {
		result[index] = NewEvent(event, event.Timestamp)
	}
	return result
}

// Prune removes events whose 30-minute learning lifetime has elapsed.
func Prune(events []Event, now time.Time) []Event {
	result := make([]Event, 0, len(events))
	for _, event := range events {
		if event.Timestamp.Add(TTL).After(now) {
			result = append(result, event)
		}
	}
	return CloneEvents(result)
}
