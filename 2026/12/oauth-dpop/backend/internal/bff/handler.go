package bff

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/lestrrat-go/jwx/v3/jwk"
	"oauth-dpop/internal/config"
	"oauth-dpop/internal/dpop"
	"oauth-dpop/internal/oauth"
	"oauth-dpop/internal/oidc"
	"oauth-dpop/internal/resource"
	"oauth-dpop/internal/session"
	"oauth-dpop/internal/trace"
)

const (
	allowedOrigin   = "http://localhost:5173"
	sessionCookie   = "oauth_session"
	csrfHeader      = "X-CSRF-Token"
	maxResourceBody = 1 << 20
	maxTraceEvents  = 200
)

type Options struct {
	Config     config.ClientConfig
	Discovery  *oauth.Discovery
	JWKS       jwk.Set
	HTTPClient *http.Client
	Sessions   session.Store
	Now        func() time.Time
}

type Handler struct {
	config      config.ClientConfig
	discovery   *oauth.Discovery
	jwks        jwk.Set
	httpClient  *http.Client
	sessions    session.Store
	now         func() time.Time
	apiPrefix   string
	frontendURL string
}

type sessionResponse struct {
	CSRFToken            string        `json:"csrfToken"`
	Authenticated        bool          `json:"authenticated"`
	AccessTokenExpiresAt string        `json:"accessTokenExpiresAt,omitempty"`
	Traces               []trace.Event `json:"traces"`
}

type authorizationResponse struct {
	AuthorizationURL  string               `json:"authorizationUrl"`
	PARBindingMode    oauth.PARBindingMode `json:"parBindingMode,omitempty"`
	RequestURIExpires int                  `json:"requestUriExpiresIn,omitempty"`
}

type parLoginRequest struct {
	BindingMode      oauth.PARBindingMode `json:"bindingMode"`
	SimulateMismatch bool                 `json:"simulateMismatch,omitempty"`
}

type resourceResponse struct {
	Subject  string        `json:"sub,omitempty"`
	Audience string        `json:"audience,omitempty"`
	Resource string        `json:"resource,omitempty"`
	Traces   []trace.Event `json:"traces,omitempty"`
}

// NewHandler configures the server-owned confidential-client API.
func NewHandler(options Options) (*Handler, error) {
	if options.Config.Profile != config.ProfileConfidential && options.Config.Profile != config.ProfileConfidentialPAR {
		return nil, errors.New("the BFF flow requires a confidential profile")
	}
	if options.Discovery == nil || options.Discovery.Issuer == "" || options.Discovery.AuthorizationEndpoint == "" || options.Discovery.TokenEndpoint == "" {
		return nil, errors.New("OIDC discovery metadata is incomplete")
	}
	if options.Config.Profile == config.ProfileConfidentialPAR {
		if _, err := absoluteHTTPURL(options.Discovery.PushedAuthorizationRequestEndpoint); err != nil {
			return nil, errors.New("PAR profile requires a valid pushed authorization request endpoint")
		}
	}
	if options.Config.ClientID == "" || options.Config.ClientSecret == "" {
		return nil, errors.New("confidential client credentials are required")
	}
	if strings.TrimRight(options.Config.IssuerURL, "/") != options.Discovery.Issuer {
		return nil, errors.New("configured issuer does not match OIDC discovery")
	}
	if options.JWKS == nil {
		return nil, errors.New("OIDC signing keys are required")
	}
	if options.Sessions == nil {
		return nil, errors.New("a server-side session store is required")
	}
	if _, err := absoluteHTTPURL(options.Config.RedirectURL()); err != nil {
		return nil, err
	}
	if _, err := absoluteHTTPURL(options.Config.ResourceServerURL); err != nil {
		return nil, err
	}
	if options.Discovery.RevocationEndpoint != "" {
		if _, err := absoluteHTTPURL(options.Discovery.RevocationEndpoint); err != nil {
			return nil, err
		}
	}
	if options.HTTPClient == nil {
		options.HTTPClient = &http.Client{
			Timeout: 5 * time.Second,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	apiPrefix, frontendPath := "/api/confidential", "/confidential"
	if options.Config.Profile == config.ProfileConfidentialPAR {
		apiPrefix, frontendPath = "/api/confidential-par", "/confidential-par"
	}
	return &Handler{
		config:      options.Config,
		discovery:   options.Discovery,
		jwks:        options.JWKS,
		httpClient:  options.HTTPClient,
		sessions:    options.Sessions,
		now:         options.Now,
		apiPrefix:   apiPrefix,
		frontendURL: allowedOrigin + frontendPath,
	}, nil
}

// ServeHTTP routes the confidential-client callback and CSRF-protected BFF API.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Add("Vary", "Origin")

	if r.URL.Path == "/callback" {
		h.handleCallback(w, r)
		return
	}
	if r.URL.Path == "/healthz" && r.Method == http.MethodGet {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, "client-server ready\n")
		return
	}
	if !strings.HasPrefix(r.URL.Path, h.apiPrefix+"/") {
		h.writeError(w, http.StatusNotFound, "not_found")
		return
	}

	if !h.applyCORS(w, r) {
		h.writeError(w, http.StatusForbidden, "origin_not_allowed")
		return
	}
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	switch {
	case r.URL.Path == h.apiPrefix+"/session" && r.Method == http.MethodGet:
		h.handleSession(w, r)
	case r.URL.Path == h.apiPrefix+"/login" && r.Method == http.MethodPost:
		h.handleLogin(w, r)
	case r.URL.Path == h.apiPrefix+"/refresh" && r.Method == http.MethodPost:
		h.handleRefresh(w, r)
	case r.URL.Path == h.apiPrefix+"/resource" && r.Method == http.MethodPost:
		h.handleResource(w, r)
	case r.URL.Path == h.apiPrefix+"/logout" && r.Method == http.MethodPost:
		h.handleLogout(w, r)
	default:
		w.Header().Set("Allow", "GET, POST, OPTIONS")
		h.writeError(w, http.StatusMethodNotAllowed, "method_not_allowed")
	}
}

func (h *Handler) applyCORS(w http.ResponseWriter, r *http.Request) bool {
	origins := r.Header.Values("Origin")
	if len(origins) != 1 || origins[0] != allowedOrigin {
		return false
	}
	w.Header().Set("Access-Control-Allow-Origin", allowedOrigin)
	w.Header().Set("Access-Control-Allow-Credentials", "true")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Authorization, DPoP, Content-Type, X-CSRF-Token")
	w.Header().Set("Access-Control-Expose-Headers", "DPoP-Nonce, WWW-Authenticate")
	return true
}

func (h *Handler) handleSession(w http.ResponseWriter, r *http.Request) {
	value, err := h.getOrCreateSession(w, r)
	if err != nil {
		h.writeError(w, http.StatusInternalServerError, "session_unavailable")
		return
	}
	h.writeJSON(w, http.StatusOK, sessionResponseFor(value))
}

func (h *Handler) handleLogin(w http.ResponseWriter, r *http.Request) {
	value, ok := h.requireCSRFSession(w, r)
	if !ok {
		return
	}
	var parRequest parLoginRequest
	if h.config.Profile == config.ProfileConfidentialPAR {
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&parRequest); err != nil || !validPARBindingMode(parRequest.BindingMode) {
			h.writeError(w, http.StatusBadRequest, "invalid_par_binding")
			return
		}
		if err := decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
			h.writeError(w, http.StatusBadRequest, "invalid_par_binding")
			return
		}
		if parRequest.SimulateMismatch && parRequest.BindingMode != oauth.PARBindingBoth {
			h.writeError(w, http.StatusBadRequest, "invalid_par_binding")
			return
		}
	}
	state, err := oauth.RandomString(32)
	if err != nil {
		h.writeError(w, http.StatusInternalServerError, "login_unavailable")
		return
	}
	nonce, err := oauth.RandomString(32)
	if err != nil {
		h.writeError(w, http.StatusInternalServerError, "login_unavailable")
		return
	}
	verifier, err := oauth.RandomString(64)
	if err != nil {
		h.writeError(w, http.StatusInternalServerError, "login_unavailable")
		return
	}
	candidateKey, err := dpop.GenerateKeyPair()
	if err != nil {
		h.writeError(w, http.StatusInternalServerError, "login_unavailable")
		return
	}

	var key *dpop.KeyPair
	err = h.sessions.Update(value.ID, func(current *session.Session) error {
		if current.Transactions == nil {
			current.Transactions = make(map[string]session.AuthorizationTransaction)
		}
		if current.DPoPKey == nil {
			current.DPoPKey = candidateKey
		}
		key = current.DPoPKey
		current.Transactions[state] = session.AuthorizationTransaction{
			Nonce:         nonce,
			PKCEVerifier:  verifier,
			KeyThumbprint: key.Thumbprint(),
			ExpiresAt:     h.now().Add(session.TransactionTTL),
		}
		return nil
	})
	if err != nil || key == nil {
		h.writeError(w, http.StatusUnauthorized, "session_expired")
		return
	}
	var authorizationURL string
	var parExpiry int
	if h.config.Profile == config.ProfileConfidentialPAR {
		var bodyKey, proofKey *dpop.KeyPair
		switch parRequest.BindingMode {
		case oauth.PARBindingBody:
			bodyKey = key
		case oauth.PARBindingHeader:
			proofKey = key
		case oauth.PARBindingBoth:
			bodyKey, proofKey = key, key
		}
		if parRequest.SimulateMismatch {
			proofKey, err = dpop.GenerateKeyPair()
			if err != nil {
				h.removeTransaction(value.ID, state)
				h.writeError(w, http.StatusInternalServerError, "par_request_failed")
				return
			}
		}
		pushed, pushErr := oauth.PushAuthorizationRequestDPoP(
			r.Context(), h.httpClient, h.discovery.PushedAuthorizationRequestEndpoint,
			h.config.ClientID, h.config.ClientSecret, h.config.RedirectURL(), state, nonce,
			oauth.PKCEChallengeS256(verifier), parRequest.BindingMode, bodyKey, proofKey,
		)
		if errors.Is(pushErr, oauth.ErrPARBindingMismatch) {
			h.removeTransaction(value.ID, state)
			h.recordTrace(value.ID, trace.Event{
				Actor: "client-server", ProtocolStep: "pushed_authorization_request",
				Request:       map[string]any{"method": http.MethodPost, "endpoint": h.discovery.PushedAuthorizationRequestEndpoint, "bindingMode": string(parRequest.BindingMode)},
				Response:      map[string]any{"status": http.StatusBadRequest, "error": "par_binding_mismatch"},
				JWKThumbprint: key.Thumbprint(), ValidationResult: trace.ValidationResult{Status: "rejected", Reason: "body and proof keys differ"},
				RFCSection: "RFC 9449 §10.1",
			})
			h.writeError(w, http.StatusBadRequest, "par_binding_mismatch")
			return
		}
		if pushErr != nil {
			h.removeTransaction(value.ID, state)
			h.writeError(w, http.StatusBadGateway, "par_request_failed")
			return
		}
		parExpiry = pushed.ExpiresIn
		authorizationURL, err = oauth.BuildPARAuthorizationURL(h.discovery.AuthorizationEndpoint, h.config.ClientID, pushed.RequestURI)
	} else {
		authorizationURL, err = oauth.BuildDPoPAuthorizationURL(
			h.discovery.AuthorizationEndpoint,
			h.config.ClientID,
			h.config.RedirectURL(),
			state,
			nonce,
			oauth.PKCEChallengeS256(verifier),
			key.Thumbprint(),
		)
	}
	if err != nil {
		h.removeTransaction(value.ID, state)
		h.writeError(w, http.StatusInternalServerError, "login_unavailable")
		return
	}
	response := authorizationResponse{AuthorizationURL: authorizationURL}
	traceStep := "authorization_request"
	traceRequest := map[string]any{"method": http.MethodGet, "endpoint": h.discovery.AuthorizationEndpoint, "pkce": "S256", "dpopJkt": true}
	traceResponse := map[string]any{"status": http.StatusOK, "redirectPrepared": true}
	rfcSection := "RFC 9449 §10"
	if h.config.Profile == config.ProfileConfidentialPAR {
		response.PARBindingMode = parRequest.BindingMode
		response.RequestURIExpires = parExpiry
		traceStep = "pushed_authorization_request"
		traceRequest = map[string]any{"method": http.MethodPost, "endpoint": h.discovery.PushedAuthorizationRequestEndpoint, "bindingMode": string(parRequest.BindingMode), "pkce": "S256"}
		traceResponse = map[string]any{"status": http.StatusCreated, "requestUriExpiresIn": parExpiry}
		rfcSection = "RFC 9449 §10.1"
	}
	h.recordTrace(value.ID, trace.Event{
		Actor: "client-server", ProtocolStep: traceStep, Request: traceRequest, Response: traceResponse,
		JWKThumbprint: key.Thumbprint(), ValidationResult: trace.ValidationResult{Status: "success"}, RFCSection: rfcSection,
	})
	h.writeJSON(w, http.StatusOK, response)
}

func (h *Handler) handleCallback(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		h.redirectCallbackError(w, r)
		return
	}
	query := r.URL.Query()
	states, codes := query["state"], query["code"]
	if len(states) != 1 || states[0] == "" {
		h.redirectCallbackError(w, r)
		return
	}
	sessionID, ok := h.sessionCookie(r)
	if !ok {
		h.redirectCallbackError(w, r)
		return
	}
	value, err := h.sessions.Get(sessionID)
	if err != nil {
		h.redirectCallbackError(w, r)
		return
	}

	var transaction session.AuthorizationTransaction
	err = h.sessions.Update(sessionID, func(current *session.Session) error {
		found, exists := current.Transactions[states[0]]
		if !exists || !found.ExpiresAt.After(h.now()) {
			return session.ErrNotFound
		}
		transaction = found
		delete(current.Transactions, states[0])
		return nil
	})
	if err != nil || value.DPoPKey == nil || value.DPoPKey.Thumbprint() != transaction.KeyThumbprint {
		h.redirectCallbackError(w, r)
		return
	}
	if query.Get("error") != "" || len(codes) != 1 || codes[0] == "" {
		h.redirectCallbackError(w, r)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	tokens, err := oauth.ExchangeCodeDPoP(
		ctx,
		h.httpClient,
		h.discovery.TokenEndpoint,
		h.config.ClientID,
		h.config.ClientSecret,
		codes[0],
		h.config.RedirectURL(),
		transaction.PKCEVerifier,
		value.DPoPKey,
	)
	if err != nil || !validTokenResponse(tokens, true) || !strings.EqualFold(tokens.TokenType, "DPoP") {
		h.redirectCallbackError(w, r)
		return
	}
	if _, err := oidc.VerifyIDToken(tokens.IDToken, h.jwks, h.config.ClientID, h.discovery.Issuer, transaction.Nonce); err != nil {
		h.redirectCallbackError(w, r)
		return
	}

	expiresAt := h.now().Add(time.Duration(tokens.ExpiresIn) * time.Second)
	accessJWT := trace.DecodeJWT(tokens.AccessToken)
	err = h.sessions.Update(sessionID, func(current *session.Session) error {
		if current.DPoPKey == nil || current.DPoPKey.Thumbprint() != transaction.KeyThumbprint {
			return session.ErrNotFound
		}
		current.AccessToken = tokens.AccessToken
		current.RefreshToken = tokens.RefreshToken
		current.AccessTokenExpiresAt = expiresAt
		current.ResourceNonce = ""
		current.ResourceNonceExpiresAt = time.Time{}
		h.appendTrace(current, trace.Event{
			Actor: "client-server", ProtocolStep: "token_exchange",
			Request:  map[string]any{"method": http.MethodPost, "endpoint": h.discovery.TokenEndpoint, "grantType": "authorization_code", "clientAuthentication": "client_secret_basic"},
			Response: map[string]any{"status": http.StatusOK, "tokenType": tokens.TokenType, "expiresIn": tokens.ExpiresIn},
			JWT:      accessJWT, JWKThumbprint: current.DPoPKey.Thumbprint(), ConfirmationJKT: trace.ConfirmationThumbprint(accessJWT),
			ValidationResult: trace.ValidationResult{Status: "success"}, RFCSection: "RFC 9449 §5",
		})
		return nil
	})
	if err != nil {
		h.redirectCallbackError(w, r)
		return
	}
	h.redirectCallbackSuccess(w, r)
}

func (h *Handler) handleRefresh(w http.ResponseWriter, r *http.Request) {
	value, ok := h.requireCSRFSession(w, r)
	if !ok {
		return
	}
	if value.RefreshToken == "" || value.DPoPKey == nil {
		h.writeError(w, http.StatusUnauthorized, "not_authenticated")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	tokens, err := oauth.RefreshTokenDPoP(
		ctx,
		h.httpClient,
		h.discovery.TokenEndpoint,
		h.config.ClientID,
		h.config.ClientSecret,
		value.RefreshToken,
		value.DPoPKey,
	)
	if err != nil || !validTokenResponse(tokens, false) || !strings.EqualFold(tokens.TokenType, "DPoP") {
		h.writeError(w, http.StatusBadGateway, "refresh_failed")
		return
	}
	if tokens.RefreshToken == "" {
		tokens.RefreshToken = value.RefreshToken
	}
	expiresAt := h.now().Add(time.Duration(tokens.ExpiresIn) * time.Second)
	accessJWT := trace.DecodeJWT(tokens.AccessToken)
	if err := h.sessions.Update(value.ID, func(current *session.Session) error {
		// A late or concurrent refresh must not overwrite a newer token rotation.
		if current.RefreshToken != value.RefreshToken || current.DPoPKey != value.DPoPKey {
			return session.ErrNotFound
		}
		current.AccessToken = tokens.AccessToken
		current.RefreshToken = tokens.RefreshToken
		current.AccessTokenExpiresAt = expiresAt
		h.appendTrace(current, trace.Event{
			Actor: "client-server", ProtocolStep: "token_refresh",
			Request:  map[string]any{"method": http.MethodPost, "endpoint": h.discovery.TokenEndpoint, "grantType": "refresh_token", "clientAuthentication": "client_secret_basic"},
			Response: map[string]any{"status": http.StatusOK, "tokenType": tokens.TokenType, "expiresIn": tokens.ExpiresIn},
			JWT:      accessJWT, JWKThumbprint: current.DPoPKey.Thumbprint(), ConfirmationJKT: trace.ConfirmationThumbprint(accessJWT),
			ValidationResult: trace.ValidationResult{Status: "success"}, RFCSection: "RFC 9449 §5",
		})
		return nil
	}); err != nil {
		h.writeError(w, http.StatusUnauthorized, "session_expired")
		return
	}
	updated, err := h.sessions.Get(value.ID)
	if err != nil {
		h.writeError(w, http.StatusUnauthorized, "session_expired")
		return
	}
	h.writeJSON(w, http.StatusOK, sessionResponseFor(updated))
}

func (h *Handler) handleResource(w http.ResponseWriter, r *http.Request) {
	value, ok := h.requireCSRFSession(w, r)
	if !ok {
		return
	}
	if value.AccessToken == "" || value.DPoPKey == nil {
		h.writeError(w, http.StatusUnauthorized, "not_authenticated")
		return
	}
	if !value.AccessTokenExpiresAt.After(h.now()) {
		h.writeError(w, http.StatusUnauthorized, "access_token_expired")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	var selection struct {
		NonceEnabled *bool            `json:"nonceEnabled"`
		FailureCase  dpop.FailureCase `json:"failureCase"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&selection); err != nil && !errors.Is(err, io.EOF) {
		h.writeError(w, http.StatusBadRequest, "invalid_resource_selection")
		return
	}
	if err := decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		h.writeError(w, http.StatusBadRequest, "invalid_resource_selection")
		return
	}
	nonceEnabled := selection.NonceEnabled == nil || *selection.NonceEnabled
	if selection.FailureCase != "" {
		spec, valid := selection.FailureCase.Spec()
		if !valid {
			h.writeError(w, http.StatusBadRequest, "invalid_failure_case")
			return
		}
		nonceEnabled = spec.NeedsNonce
	}
	endpoint := h.config.ResourceServerURL
	if !nonceEnabled {
		parsed, err := absoluteHTTPURL(endpoint)
		if err != nil {
			h.writeError(w, http.StatusInternalServerError, "resource_request_failed")
			return
		}
		parsed.Path, parsed.RawPath, parsed.RawQuery, parsed.Fragment = resource.WithoutNoncePath, "", "", ""
		endpoint = parsed.String()
		value.ResourceNonce = ""
		value.ResourceNonceExpiresAt = time.Time{}
	}
	if selection.FailureCase != "" {
		result, err := h.runFailureLab(ctx, value, selection.FailureCase, endpoint)
		if err != nil {
			if errors.Is(err, session.ErrNotFound) {
				h.writeError(w, http.StatusUnauthorized, "session_expired")
			} else {
				h.writeError(w, http.StatusBadGateway, "lab_request_failed")
			}
			return
		}
		h.writeJSON(w, http.StatusOK, result)
		return
	}
	body, nextNonce, err := h.fetchResource(ctx, value, endpoint)
	if err != nil {
		h.writeError(w, http.StatusBadGateway, "resource_request_failed")
		return
	}
	accessJWT := trace.DecodeJWT(value.AccessToken)
	if err := h.sessions.Update(value.ID, func(current *session.Session) error {
		if current.DPoPKey != value.DPoPKey {
			return session.ErrNotFound
		}
		if nonceEnabled {
			current.ResourceNonce = nextNonce
			if nextNonce == "" {
				current.ResourceNonceExpiresAt = time.Time{}
			} else {
				current.ResourceNonceExpiresAt = h.now().Add(session.ResourceNonceTTL)
			}
		}
		h.appendTrace(current, trace.Event{
			Actor: "client-server", ProtocolStep: "resource_request",
			Request:  map[string]any{"method": http.MethodGet, "endpoint": endpoint, "authorizationScheme": "DPoP", "nonceUsed": value.ResourceNonce != "", "nonceEnabled": nonceEnabled},
			Response: map[string]any{"status": http.StatusOK, "nextNonceIssued": nextNonce != ""},
			JWT:      accessJWT, JWKThumbprint: value.DPoPKey.Thumbprint(), ATH: dpop.AccessTokenHash(value.AccessToken), ConfirmationJKT: trace.ConfirmationThumbprint(accessJWT),
			ValidationResult: trace.ValidationResult{Status: "success"}, RFCSection: "RFC 9449 §7",
		})
		return nil
	}); err != nil {
		h.writeError(w, http.StatusUnauthorized, "session_expired")
		return
	}
	var result resourceResponse
	if err := json.Unmarshal(body, &result); err != nil {
		h.writeError(w, http.StatusBadGateway, "resource_response_invalid")
		return
	}
	updated, err := h.sessions.Get(value.ID)
	if err != nil {
		h.writeError(w, http.StatusUnauthorized, "session_expired")
		return
	}
	result.Traces = trace.CloneEvents(updated.Traces)
	h.writeJSON(w, http.StatusOK, result)
}

func (h *Handler) fetchResource(ctx context.Context, value *session.Session, endpoint string) ([]byte, string, error) {
	nonce := ""
	if value.ResourceNonce != "" && value.ResourceNonceExpiresAt.After(h.now()) {
		nonce = value.ResourceNonce
	}
	for attempt := 0; attempt < 2; attempt++ {
		result, err := h.resourceAttempt(ctx, value, nonce, endpoint)
		if err != nil {
			return nil, "", err
		}
		if !result.challenge {
			return result.body, result.nonce, nil
		}
		h.recordTrace(value.ID, trace.Event{
			Actor: "client-server", ProtocolStep: "nonce_challenge",
			Request:       map[string]any{"method": http.MethodGet, "endpoint": endpoint, "attempt": attempt + 1},
			Response:      map[string]any{"status": http.StatusUnauthorized, "error": "use_dpop_nonce", "freshProofRetry": attempt == 0},
			JWKThumbprint: value.DPoPKey.Thumbprint(), ATH: dpop.AccessTokenHash(value.AccessToken),
			ValidationResult: trace.ValidationResult{Status: "rejected", Reason: "Resource Server requires a fresh nonce"}, RFCSection: "RFC 9449 §9",
		})
		nonce = result.nonce
	}
	return nil, "", errors.New("resource server rejected nonce retry")
}

type resourceAttemptResult struct {
	body      []byte
	nonce     string
	challenge bool
}

// resourceAttempt owns and closes each response before a fresh-Proof retry.
func (h *Handler) resourceAttempt(ctx context.Context, value *session.Session, nonce, endpoint string) (*resourceAttemptResult, error) {
	response, err := h.sendResourceRequest(ctx, value, nonce, endpoint)
	if err != nil {
		return nil, err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxResourceBody))
		_ = response.Body.Close()
	}()
	if response.StatusCode == http.StatusUnauthorized && requiresDPoPNonce(response.Header) {
		values := response.Header.Values("DPoP-Nonce")
		if len(values) != 1 || values[0] == "" || len(values[0]) > 4096 {
			return nil, errors.New("invalid resource nonce challenge")
		}
		return &resourceAttemptResult{nonce: values[0], challenge: true}, nil
	}
	if response.StatusCode != http.StatusOK {
		return nil, errors.New("resource server rejected request")
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxResourceBody+1))
	if err != nil {
		return nil, errors.New("resource response could not be read")
	}
	if len(body) > maxResourceBody {
		return nil, errors.New("resource response is too large")
	}
	result := &resourceAttemptResult{body: body}
	if values := response.Header.Values("DPoP-Nonce"); len(values) == 1 && len(values[0]) <= 4096 {
		result.nonce = values[0]
	}
	return result, nil
}

func (h *Handler) sendResourceRequest(ctx context.Context, value *session.Session, nonce, endpoint string) (*http.Response, error) {
	proof, err := value.DPoPKey.CreateProof(dpop.ProofRequest{
		Method:      http.MethodGet,
		TargetURI:   endpoint,
		AccessToken: value.AccessToken,
		Nonce:       nonce,
	})
	if err != nil {
		return nil, errors.New("resource Proof could not be created")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, errors.New("resource request could not be created")
	}
	req.Header.Set("Authorization", "DPoP "+value.AccessToken)
	req.Header.Set("DPoP", proof)
	return h.httpClient.Do(req)
}

func (h *Handler) handleLogout(w http.ResponseWriter, r *http.Request) {
	value, ok := h.requireCSRFSession(w, r)
	if !ok {
		return
	}
	// Invalidate locally before any network I/O, including slow/failed revocation.
	// In-flight callback, refresh and resource responses can no longer update it.
	h.sessions.Delete(value.ID)
	h.clearSessionCookie(w)
	if h.discovery.RevocationEndpoint != "" && value.RefreshToken != "" && value.DPoPKey != nil {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		_ = oauth.RevokeRefreshTokenDPoP(
			ctx,
			h.httpClient,
			h.discovery.RevocationEndpoint,
			h.config.ClientID,
			h.config.ClientSecret,
			value.RefreshToken,
			value.DPoPKey,
		)
		cancel()
	}
	h.appendTrace(value, trace.Event{
		Actor: "client-server", ProtocolStep: "logout",
		Request:  map[string]any{"method": http.MethodPost, "revocationAttempted": h.discovery.RevocationEndpoint != "" && value.RefreshToken != ""},
		Response: map[string]any{"status": http.StatusOK, "sessionDeleted": true},
		JWKThumbprint: func() string {
			if value.DPoPKey == nil {
				return ""
			}
			return value.DPoPKey.Thumbprint()
		}(),
		ValidationResult: trace.ValidationResult{Status: "success"}, RFCSection: "RFC 9449 §5",
	})
	h.writeJSON(w, http.StatusOK, map[string]any{"authenticated": false, "traces": trace.CloneEvents(value.Traces)})
}

func (h *Handler) requireCSRFSession(w http.ResponseWriter, r *http.Request) (*session.Session, bool) {
	sessionID, hasCookie := h.sessionCookie(r)
	if !hasCookie {
		h.writeError(w, http.StatusUnauthorized, "session_required")
		return nil, false
	}
	value, err := h.sessions.Get(sessionID)
	if err != nil {
		h.clearSessionCookie(w)
		h.writeError(w, http.StatusUnauthorized, "session_expired")
		return nil, false
	}
	csrfValues := r.Header.Values(csrfHeader)
	if len(csrfValues) != 1 || subtle.ConstantTimeCompare([]byte(value.CSRFToken), []byte(csrfValues[0])) != 1 {
		h.writeError(w, http.StatusForbidden, "csrf_rejected")
		return nil, false
	}
	return value, true
}

func (h *Handler) getOrCreateSession(w http.ResponseWriter, r *http.Request) (*session.Session, error) {
	if sessionID, ok := h.sessionCookie(r); ok {
		value, err := h.sessions.Get(sessionID)
		if err == nil {
			h.setSessionCookie(w, value)
			return value, nil
		}
	}
	id, err := oauth.RandomString(32)
	if err != nil {
		return nil, err
	}
	csrfToken, err := oauth.RandomString(32)
	if err != nil {
		return nil, err
	}
	value := &session.Session{
		ID:           id,
		CSRFToken:    csrfToken,
		Transactions: make(map[string]session.AuthorizationTransaction),
		Traces:       []trace.Event{},
		ExpiresAt:    h.now().Add(session.SessionTTL),
	}
	if err := h.sessions.Create(value); err != nil {
		return nil, err
	}
	h.setSessionCookie(w, value)
	return value, nil
}

func (h *Handler) sessionCookie(r *http.Request) (string, bool) {
	var value string
	for _, cookie := range r.Cookies() {
		if cookie.Name != sessionCookie {
			continue
		}
		if value != "" || cookie.Value == "" {
			return "", false
		}
		value = cookie.Value
	}
	return value, value != ""
}

func (h *Handler) setSessionCookie(w http.ResponseWriter, value *session.Session) {
	maxAge := int(value.ExpiresAt.Sub(h.now()).Seconds())
	if maxAge < 1 {
		maxAge = 1
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    value.ID,
		Path:     "/",
		Expires:  value.ExpiresAt,
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   false,
		SameSite: http.SameSiteLaxMode,
	})
}

func (h *Handler) clearSessionCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    "",
		Path:     "/",
		Expires:  time.Unix(0, 0),
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   false,
		SameSite: http.SameSiteLaxMode,
	})
}

func (h *Handler) redirectCallbackSuccess(w http.ResponseWriter, r *http.Request) {
	http.Redirect(w, r, h.frontendURL+"?auth=success", http.StatusSeeOther)
}

func (h *Handler) redirectCallbackError(w http.ResponseWriter, r *http.Request) {
	http.Redirect(w, r, h.frontendURL+"?auth=failed", http.StatusSeeOther)
}

func (h *Handler) removeTransaction(sessionID, state string) {
	_ = h.sessions.Update(sessionID, func(current *session.Session) error {
		delete(current.Transactions, state)
		return nil
	})
}

func (h *Handler) recordTrace(sessionID string, value trace.Event) {
	_ = h.sessions.Update(sessionID, func(current *session.Session) error {
		h.appendTrace(current, value)
		return nil
	})
}

func (h *Handler) appendTrace(current *session.Session, value trace.Event) {
	value.Scenario = string(h.config.Profile)
	current.Traces = append(current.Traces, trace.NewEvent(value, h.now()))
	if len(current.Traces) > maxTraceEvents {
		current.Traces = append([]trace.Event(nil), current.Traces[len(current.Traces)-maxTraceEvents:]...)
	}
}

func validPARBindingMode(mode oauth.PARBindingMode) bool {
	return mode == oauth.PARBindingBody || mode == oauth.PARBindingHeader || mode == oauth.PARBindingBoth
}

func (h *Handler) writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func (h *Handler) writeError(w http.ResponseWriter, status int, code string) {
	h.writeJSON(w, status, map[string]string{"error": code})
}

func sessionResponseFor(value *session.Session) sessionResponse {
	result := sessionResponse{
		CSRFToken:     value.CSRFToken,
		Authenticated: value.AccessToken != "" && value.RefreshToken != "",
		Traces:        trace.CloneEvents(value.Traces),
	}
	if !value.AccessTokenExpiresAt.IsZero() {
		result.AccessTokenExpiresAt = value.AccessTokenExpiresAt.UTC().Format(time.RFC3339)
	}
	return result
}

func validTokenResponse(value *oauth.TokenResponse, requireIDToken bool) bool {
	if value == nil || value.AccessToken == "" || value.ExpiresIn <= 0 {
		return false
	}
	if requireIDToken && (value.IDToken == "" || value.RefreshToken == "") {
		return false
	}
	return true
}

func requiresDPoPNonce(headers http.Header) bool {
	for _, value := range headers.Values("WWW-Authenticate") {
		lower := strings.ToLower(value)
		if strings.HasPrefix(strings.TrimSpace(lower), "dpop ") && strings.Contains(lower, `error="use_dpop_nonce"`) {
			return true
		}
	}
	return false
}

func absoluteHTTPURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.User != nil {
		return nil, errors.New("BFF endpoint URLs must be absolute HTTP(S) URLs")
	}
	return parsed, nil
}
