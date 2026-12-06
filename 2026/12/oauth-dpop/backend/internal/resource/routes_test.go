package resource

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"oauth-dpop/internal/dpop"
)

func TestLearningResourceKeepsNormalNoncePolicyAndOtherChecks(t *testing.T) {
	handler, key := newTestHandler(t, true)
	mux := NewMux(handler)
	token := newAccessToken(t, handler.Keys, key.Thumbprint(), resourceIssuer, resourceAudience, time.Now().Add(time.Minute))
	send := func(path, remote, origin, scheme, proof string) *httptest.ResponseRecorder {
		t.Helper()
		request := httptest.NewRequest(http.MethodGet, "http://resource.example"+path, nil)
		request.RemoteAddr = remote
		if origin != "" {
			request.Header.Set("Origin", origin)
		}
		request.Header.Set("Authorization", scheme+" "+token)
		request.Header.Set("DPoP", proof)
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, request)
		return response
	}
	sign := func(path string) string {
		t.Helper()
		proof, err := key.CreateProof(dpop.ProofRequest{Method: http.MethodGet, TargetURI: "http://resource.example" + path, AccessToken: token})
		if err != nil {
			t.Fatal(err)
		}
		return proof
	}
	normal := send("/users/me?nonce=false", "127.0.0.1:1234", "", "DPoP", sign("/users/me"))
	if normal.Code != 401 || !strings.Contains(normal.Header().Get("WWW-Authenticate"), "use_dpop_nonce") {
		t.Fatal("normal nonce policy changed")
	}
	proof := sign(WithoutNoncePath)
	success := send(WithoutNoncePath, "127.0.0.1:1234", "http://localhost:5173", "DPoP", proof)
	if success.Code != 200 || success.Header().Get("DPoP-Nonce") != "" || success.Header().Get("Access-Control-Allow-Origin") != "http://localhost:5173" {
		t.Fatalf("learning response = %d %s", success.Code, success.Body.String())
	}
	if send(WithoutNoncePath, "127.0.0.1:1234", "", "DPoP", proof).Code != 401 {
		t.Fatal("learning endpoint accepted replay")
	}
	if send(WithoutNoncePath, "127.0.0.1:1234", "", "Bearer", sign(WithoutNoncePath)).Code != 401 {
		t.Fatal("learning endpoint accepted Bearer")
	}
	if send(WithoutNoncePath, "127.0.0.1:1234", "", "DPoP", sign("/users/me")).Code != 401 {
		t.Fatal("learning endpoint ignored htu")
	}
	if send(WithoutNoncePath, "192.0.2.1:1234", "", "DPoP", sign(WithoutNoncePath)).Code != 403 {
		t.Fatal("learning endpoint accepted non-loopback peer")
	}
	if send(WithoutNoncePath, "127.0.0.1:1234", "https://other.example", "DPoP", sign(WithoutNoncePath)).Code != 403 {
		t.Fatal("learning endpoint accepted foreign Origin")
	}
	if send(WithoutNoncePath, "[::1]:1234", "", "DPoP", sign(WithoutNoncePath)).Code != 200 {
		t.Fatal("learning endpoint rejected IPv6 loopback")
	}
	if !handler.NonceEnabled {
		t.Fatal("normal handler was mutated")
	}
}
