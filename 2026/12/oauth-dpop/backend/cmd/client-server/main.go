package main

import (
	"context"
	"log"
	"net/http"
	"time"

	"oauth-dpop/internal/bff"
	"oauth-dpop/internal/config"
	"oauth-dpop/internal/oauth"
	"oauth-dpop/internal/oidc"
	"oauth-dpop/internal/store"
)

func main() {
	appConfig, err := config.LoadClientConfig()
	if err != nil {
		log.Fatal(err)
	}
	if appConfig.Profile == config.ProfilePublic {
		log.Fatal("the public profile is browser-owned and cannot run in client-server")
	}
	if appConfig.Profile != config.ProfileConfidential && appConfig.Profile != config.ProfileConfidentialPAR {
		log.Fatal("the BFF flow requires OAUTH_PROFILE=confidential or confidential-par")
	}

	providerClient := &http.Client{
		Timeout: 5 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	discovery, err := oauth.FetchDiscovery(ctx, providerClient, appConfig.IssuerURL)
	if err != nil {
		log.Fatalf("OIDC discovery failed: %v", err)
	}
	keys, err := oidc.FetchJWKS(ctx, providerClient, discovery.JWKSURI)
	if err != nil {
		log.Fatalf("OIDC signing keys could not be loaded: %v", err)
	}

	handler, err := bff.NewHandler(bff.Options{
		Config:     appConfig,
		Discovery:  discovery,
		JWKS:       keys,
		HTTPClient: providerClient,
		Sessions:   store.NewMemorySessionStore(),
	})
	if err != nil {
		log.Fatal(err)
	}
	server := &http.Server{
		Addr:              ":8081",
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	log.Printf("%s client BFF listening on %s", appConfig.Profile, server.Addr)
	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}
