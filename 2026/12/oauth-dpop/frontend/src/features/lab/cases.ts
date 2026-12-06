export const resourceCases = [
  {
    id: "wrong-key",
    label: "別の鍵で署名",
    mutation: "別の一時鍵で署名する",
    inspection: "Proofの鍵がトークンに紐づけたセッション鍵と異なる",
    rfc: "7",
    statuses: [401],
    errors: ["invalid_dpop_proof"],
    nonce: false,
  },
  {
    id: "reused-proof",
    label: "Proofの再利用",
    mutation: "同じ署名済みProofを2回送信する",
    inspection: "2回目のリクエストが最初のProofとjtiを再利用している",
    rfc: "11.1",
    statuses: [200, 401],
    errors: ["", "invalid_dpop_proof"],
    nonce: false,
  },
  {
    id: "wrong-htm",
    label: "htmの不一致",
    mutation: "POSTで署名し、GETで送信する",
    inspection: "htmがHTTPメソッドと一致しない",
    rfc: "7",
    statuses: [401],
    errors: ["invalid_dpop_proof"],
    nonce: false,
  },
  {
    id: "wrong-htu",
    label: "htuの不一致",
    mutation: "異なる送信先URIで署名する",
    inspection: "htuがリクエストURIと一致しない",
    rfc: "7",
    statuses: [401],
    errors: ["invalid_dpop_proof"],
    nonce: false,
  },
  {
    id: "wrong-ath",
    label: "athの不一致",
    mutation: "別のトークンのハッシュをathに設定する",
    inspection: "athが送信したアクセストークンと一致しない",
    rfc: "7",
    statuses: [401],
    errors: ["invalid_dpop_proof"],
    nonce: false,
  },
  {
    id: "stale-iat",
    label: "古いiat",
    mutation: "iatを6分前に設定する",
    inspection: "iatが許容範囲の5分を超えて古い",
    rfc: "4.3",
    statuses: [401],
    errors: ["invalid_dpop_proof"],
    nonce: false,
  },
  {
    id: "bearer",
    label: "紐づけ済みトークンをBearerで送信",
    mutation: "鍵に紐づけたトークンをBearerとして送信する",
    inspection: "AuthorizationがDPoPではなくBearerを使っている",
    rfc: "7",
    statuses: [401],
    errors: ["invalid_token"],
    nonce: false,
  },
  {
    id: "missing-nonce",
    label: "nonceの欠落",
    mutation: "Resource Serverのnonceを省略する",
    inspection: "最初のProofにResource Serverのnonceがない",
    rfc: "9",
    statuses: [401],
    errors: ["use_dpop_nonce"],
    nonce: true,
  },
  {
    id: "stale-nonce",
    label: "古いnonce",
    mutation: "nonceの更新後に古いnonceを使う",
    inspection: "最後のProofが新しいjtiと前のnonceを使っている",
    rfc: "9",
    statuses: [401, 200, 401],
    errors: ["use_dpop_nonce", "", "use_dpop_nonce"],
    nonce: true,
  },
  {
    id: "nonce-retry",
    label: "チャレンジと新しいProofでの再試行",
    mutation: "新しく署名したProofでチャレンジに再試行する",
    inspection: "再試行に新しいjtiとチャレンジで受け取ったnonceがある",
    rfc: "9",
    statuses: [401, 200],
    errors: ["use_dpop_nonce", ""],
    nonce: true,
  },
] as const;
export type ResourceFailureCase = (typeof resourceCases)[number]["id"];
export type FailureCase = ResourceFailureCase | "par-mismatch";
export const parMismatch = {
  id: "par-mismatch",
  label: "PARボディとヘッダーの鍵の不一致",
  mutation: "PARボディとProofを異なる鍵に紐づける",
  inspection: "PARボディとヘッダーの鍵が異なるため、PAR送信前にローカルで拒否する",
  rfc: "10.1",
  statuses: [400],
  errors: ["par_binding_mismatch"],
  nonce: false,
} as const;
export function failureSpec(id: FailureCase) {
  const spec = id === "par-mismatch" ? parMismatch : resourceCases.find((value) => value.id === id);
  if (!spec) throw new Error("Unknown failure case");
  return spec;
}
export type FailureResponse = { status: number; error: string; nonceIssued: boolean };
export type FailureResult = { case: FailureCase; matched: boolean; responses: FailureResponse[] };
export function failureResult(id: FailureCase, responses: FailureResponse[]): FailureResult {
  const spec = failureSpec(id);
  return {
    case: id,
    responses,
    matched:
      responses.length === spec.statuses.length &&
      responses.every(
        (response, index) =>
          response.status === spec.statuses[index] &&
          response.error === spec.errors[index] &&
          (response.error !== "use_dpop_nonce" || response.nonceIssued),
      ),
  };
}
