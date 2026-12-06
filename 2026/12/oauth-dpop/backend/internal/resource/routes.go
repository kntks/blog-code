package resource

import "net/http"

const WithoutNoncePath = "/users/me-without-nonce"

// NewMux keeps the normal policy intact and adds a separate local learning route.
// Both routes share the same token/Proof checks and replay store.
func NewMux(handler *Handler) *http.ServeMux {
	mux := http.NewServeMux()
	mux.Handle("/users/me", handler)
	learning := *handler
	learning.NonceEnabled = false // nonce検証だけ無効化
	learning.learningOnly = true  // ローカルアクセスに限定
	mux.Handle(WithoutNoncePath, &learning)
	return mux
}
