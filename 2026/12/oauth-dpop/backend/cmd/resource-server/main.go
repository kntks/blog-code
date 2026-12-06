package main

import (
	"context"
	"log"
	"net/http"
	"time"

	"oauth-dpop/internal/config"
	"oauth-dpop/internal/oauth"
	"oauth-dpop/internal/oidc"
	"oauth-dpop/internal/resource"
	"oauth-dpop/internal/store"
)

func main() {
	serverConfig, err := config.LoadResourceServerConfig()
	if err != nil {
		log.Fatal(err)
	}
	providerClient := &http.Client{Timeout: 5 * time.Second}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	discovery, err := oauth.FetchDiscovery(ctx, providerClient, serverConfig.IssuerURL)
	if err != nil {
		log.Fatalf("load provider discovery: %v", err)
	}
	keys, err := oidc.FetchJWKS(ctx, providerClient, discovery.JWKSURI)
	if err != nil {
		log.Fatalf("load provider JWKS: %v", err)
	}
	mux := resource.NewMux(&resource.Handler{
		Issuer:       serverConfig.IssuerURL,
		Audience:     serverConfig.Audience,
		Keys:         keys,
		NonceEnabled: serverConfig.NonceEnabled,
		Nonces:       store.NewMemoryNonceStore(),
		Replays:      store.NewMemoryReplayStore(),
		OnReject: func(category string) {
			// Only a fixed category is logged; tokens, proofs, and headers are never emitted.
			log.Printf("resource request rejected: %s", category)
		},
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("resource-server ready\n"))
	})

	server := &http.Server{
		Addr:              serverConfig.Address,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	log.Printf("resource-server listening on %s (issuer %s, audience %s, nonce enabled %t)", server.Addr, serverConfig.IssuerURL, serverConfig.Audience, serverConfig.NonceEnabled)
	if err := server.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}
