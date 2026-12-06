package dpop

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestNegativeFailureProofConstruction(t *testing.T) {
	key, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	for _, c := range []FailureCase{WrongKey, ReusedProof, WrongHTM, WrongHTU, WrongATH, StaleIAT, TokenAsBearer, MissingNonce, StaleNonce, NonceRetry} {
		t.Run(string(c), func(t *testing.T) {
			proof, err := CreateFailureProof(c, key, "http://localhost:8082/users/me", "test-token", "", now)
			if err != nil {
				t.Fatal(err)
			}
			validated, err := ValidateProof(proof, ValidationContext{Method: "GET", TargetURI: "http://localhost:8082/users/me", AccessToken: "test-token", Now: now})
			switch c {
			case WrongHTM, WrongHTU, WrongATH, StaleIAT:
				var rejected *ValidationError
				if !errors.As(err, &rejected) {
					t.Fatalf("mutation was not rejected: %v", err)
				}
				expected := map[FailureCase]string{WrongHTM: "htm", WrongHTU: "htu", WrongATH: "ath", StaleIAT: "iat"}[c]
				if !strings.Contains(rejected.Reason, expected) {
					t.Fatalf("wrong diagnostic: %s", rejected.Reason)
				}
			case WrongKey, ReusedProof, TokenAsBearer, MissingNonce, StaleNonce, NonceRetry:
				if err != nil {
					t.Fatal(err)
				}
				if (validated.Thumbprint != key.Thumbprint()) != (c == WrongKey) {
					t.Fatal("unexpected signing key")
				}
			}
		})
	}
	if _, err := CreateFailureProof("arbitrary-claims", key, "http://localhost", "token", "", now); err == nil {
		t.Fatal("unknown mutation accepted")
	}
}
