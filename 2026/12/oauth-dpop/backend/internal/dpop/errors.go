package dpop

import "fmt"

// ValidationError identifies a rejected DPoP Proof without exposing details
// that an HTTP handler should return directly to a remote caller.
type ValidationError struct {
	Reason string
}

func (e *ValidationError) Error() string {
	return fmt.Sprintf("invalid DPoP Proof: %s", e.Reason)
}

func invalid(reason string) error {
	return &ValidationError{Reason: reason}
}
