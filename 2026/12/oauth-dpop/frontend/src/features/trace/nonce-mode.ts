// Tab-local learning preference. Reload returns to nonce validation enabled.
let enabled = true;
const listeners = new Set<() => void>();
export function getResourceNonceEnabled(): boolean {
  return enabled;
}
export function setResourceNonceEnabled(value: boolean): void {
  enabled = value;
  for (const listener of listeners) listener();
}
export function subscribeResourceNonce(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function learningResourceURL(endpoint: string): string {
  const url = new URL(endpoint);
  url.pathname = "/users/me-without-nonce";
  url.search = "";
  url.hash = "";
  return url.toString();
}
