package resource

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/lestrrat-go/jwx/v3/jwk"
	"oauth-dpop/internal/dpop"
	"oauth-dpop/internal/oidc"
	"oauth-dpop/internal/store"
)

const (
	NonceTTL  = 5 * time.Minute
	ReplayTTL = 5 * time.Minute
)

// Handler enforces access-token and DPoP Proof validation for one protected
// Resource Server endpoint.
type Handler struct {
	Issuer       string
	Audience     string
	Keys         jwk.Set
	NonceEnabled bool
	Nonces       store.NonceStore
	Replays      store.ReplayStore
	Now          func() time.Time
	OnReject     func(category string)
	learningOnly bool
}

// ServeHTTP applies the Resource Server CORS policy before authenticating the
// request so browser clients can read challenge and error responses.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Add("Vary", "Origin")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Authorization, DPoP, Content-Type, X-CSRF-Token")
	w.Header().Set("Access-Control-Expose-Headers", "DPoP-Nonce, WWW-Authenticate")
	origins := r.Header.Values("Origin")
	originAllowed := len(origins) == 1 && origins[0] == "http://localhost:5173"
	if originAllowed {
		origin := origins[0]
		w.Header().Set("Access-Control-Allow-Origin", origin)
	}
	if h.learningOnly {
		host, _, err := net.SplitHostPort(r.RemoteAddr)
		ip := net.ParseIP(host)
		if err != nil || ip == nil || !ip.IsLoopback() || (len(origins) != 0 && !originAllowed) {
			http.Error(w, "learning endpoint requires a local request", http.StatusForbidden)
			return
		}
	}
	if r.Method == http.MethodOptions {
		if !originAllowed {
			http.Error(w, "origin not allowed", http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		w.Header().Set("Allow", "GET, POST, OPTIONS")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	h.serveResource(w, r)
}

func (h *Handler) serveResource(w http.ResponseWriter, r *http.Request) {
	authorization := r.Header.Values("Authorization")
	if len(authorization) != 1 {
		h.reportReject("authorization_header")
		h.writeAuthError(w, http.StatusUnauthorized, "invalid_token", "DPoP")
		return
	}
	authParts := strings.Fields(authorization[0])
	if len(authParts) != 2 || !strings.EqualFold(authParts[0], "DPoP") {
		// Access tokens issued to this resource are DPoP-bound and are never
		// accepted with the Bearer authorization scheme.
		h.reportReject("authorization_scheme")
		h.writeAuthError(w, http.StatusUnauthorized, "invalid_token", "DPoP")
		return
	}
	accessToken := authParts[1]
	proofHeaders := r.Header.Values("DPoP")
	if len(proofHeaders) != 1 {
		h.reportReject("proof_header")
		h.writeAuthError(w, http.StatusUnauthorized, "invalid_dpop_proof", "DPoP")
		return
	}
	token, tokenJKT, err := oidc.VerifyResourceAccessToken(accessToken, h.Keys, h.Issuer, h.Audience)
	if err != nil {
		h.reportReject("access_token")
		h.writeAuthError(w, http.StatusUnauthorized, "invalid_token", "DPoP")
		return
	}
	proof, err := dpop.ValidateProof(proofHeaders[0], dpop.ValidationContext{
		Method: r.Method, TargetURI: requestTargetURI(r), AccessToken: accessToken, Now: h.now(),
	})
	if err != nil || proof.Thumbprint != tokenJKT {
		h.reportReject("proof_validation")
		h.writeAuthError(w, http.StatusUnauthorized, "invalid_dpop_proof", "DPoP")
		return
	}
	replayKey := proof.Thumbprint + ":" + proof.Claims.JTI
	if h.Replays == nil || !h.Replays.MarkUsed(replayKey, ReplayTTL) {
		h.reportReject("proof_replay")
		h.writeAuthError(w, http.StatusUnauthorized, "invalid_dpop_proof", "DPoP")
		return
	}
	if h.NonceEnabled {
		if h.Nonces == nil {
			h.reportReject("nonce_store")
			http.Error(w, "resource server nonce store is unavailable", http.StatusInternalServerError)
			return
		}
		expected, exists := h.Nonces.GetNonce(proof.Thumbprint)
		if !exists || proof.Claims.Nonce != expected {
			h.reportReject("nonce_challenge")
			h.challengeNonce(w, proof.Thumbprint)
			return
		}
		nextNonce, err := newNonce()
		if err != nil {
			h.reportReject("nonce_generation")
			http.Error(w, "resource server could not rotate nonce", http.StatusInternalServerError)
			return
		}
		if !h.Nonces.CompareAndSetNonce(proof.Thumbprint, expected, nextNonce, NonceTTL) {
			h.reportReject("nonce_challenge")
			h.challengeNonce(w, proof.Thumbprint)
			return
		}
		w.Header().Set("DPoP-Nonce", nextNonce)
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	var subject string
	if value, ok := token.Subject(); ok {
		subject = value
	}
	if err := json.NewEncoder(w).Encode(map[string]string{
		"sub": subject, "audience": h.Audience, "resource": "dpop-api",
	}); err != nil {
		return
	}
}

// challengeNonce は DPoP-Nonce レスポンスヘッダーでリソースサーバーの nonce を発行し、
// nonce を含む proof での再試行をクライアントに要求する（RFC 9449 Section 9）。
func (h *Handler) challengeNonce(w http.ResponseWriter, thumbprint string) {
	nonce, err := newNonce()
	if err != nil {
		h.reportReject("nonce_generation")
		http.Error(w, "resource server could not issue nonce", http.StatusInternalServerError)
		return
	}
	h.Nonces.SetNonce(thumbprint, nonce, NonceTTL)
	w.Header().Set("DPoP-Nonce", nonce)
	h.writeAuthError(w, http.StatusUnauthorized, "use_dpop_nonce", "DPoP")
}

func (h *Handler) writeAuthError(w http.ResponseWriter, status int, code, scheme string) {
	w.Header().Set("WWW-Authenticate", fmt.Sprintf(`%s error="%s"`, scheme, code))
	http.Error(w, "request could not be authenticated", status)
}

func (h *Handler) now() time.Time {
	if h.Now != nil {
		return h.Now()
	}
	return time.Now()
}

func (h *Handler) reportReject(category string) {
	if h.OnReject != nil {
		h.OnReject(category)
	}
}

func requestTargetURI(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	requestURI := r.URL.RequestURI()
	if requestURI == "" {
		requestURI = "/"
	}
	return scheme + "://" + r.Host + requestURI
}

// newNonce は DPoP-Nonce レスポンスヘッダーで使用する、予測困難な nonce を生成する
//（RFC 9449 Sections 8.2 および 9）。
func newNonce() (string, error) {
	value := make([]byte, 32)
	if _, err := rand.Read(value); err != nil {
		return "", fmt.Errorf("generate nonce: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(value), nil
}
