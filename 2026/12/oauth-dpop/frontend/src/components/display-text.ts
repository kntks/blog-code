// Translate presentation text only. Protocol values, JSON and error identities stay intact.
const labels: Record<string, string> = {
  "session unavailable": "セッションを取得できません。接続を再試行してください。",
  "session expired": "セッションの有効期限が切れました。再ログインしてください。",
  "refresh failed": "トークンの更新に失敗しました。",
  "login failed": "ログインに失敗しました。",
  "resource request failed": "リソースへのリクエストに失敗しました。",
  "csrf rejected": "CSRF検証で拒否されました。ページを再読み込みしてください。",
  "The BFF session is not initialized. Reload the page and try again.":
    "BFFセッションが初期化されていません。ページを再読み込みしてお試しください。",
  "PAR key binding mismatch: the body thumbprint and DPoP proof identify different keys.":
    "PARの鍵が一致しません。ボディのサムプリントとDPoP Proofが異なる鍵を指定しています。",
  "Select a valid PAR key-binding mode.": "有効なPARの鍵の紐づけ方式を選んでください。",
  "The authorization server rejected the pushed authorization request.":
    "Authorization ServerがPARリクエストを拒否しました。",
  "Your session ended; log in again": "セッションが終了しました。再ログインしてください。",
  "OAuth callback contains duplicate parameters":
    "OAuthコールバックに重複したパラメーターがあります。",
  "OAuth callback is missing state": "OAuthコールバックにstateがありません。",
  "OAuth state is missing, expired, or already used. Please log in again.":
    "OAuth stateが存在しないか、有効期限切れ、または使用済みです。再ログインしてください。",
  "OAuth callback is missing authorization code": "OAuthコールバックに認可コードがありません。",
  "The DPoP key for this authorization transaction is unavailable":
    "この認可処理のDPoP鍵を利用できません。",
  "The token response did not include an ID Token": "トークンレスポンスにID Tokenがありません。",
  "No refresh token is available; log in again":
    "リフレッシュトークンがありません。再ログインしてください。",
  "Not authenticated; log in to continue": "未認証です。ログインしてください。",
  "The resource session ended": "リソースのセッションが終了しました。",
  "Token endpoint returned an invalid DPoP token response":
    "トークンエンドポイントが不正なDPoPトークンレスポンスを返しました。",
  "The ID Token nonce does not match the authorization transaction":
    "ID Tokenのnonceが認可処理と一致しません。",
  "The ID Token does not contain a subject": "ID Tokenにsubjectがありません。",
  "Failed to fetch": "サーバーに接続できません。接続先とネットワークを確認してください。",
  "Load failed": "サーバーに接続できません。接続先とネットワークを確認してください。",
  "NetworkError when attempting to fetch resource.":
    "サーバーに接続できません。接続先とネットワークを確認してください。",
  "Resource Server requires a fresh nonce": "Resource Serverが新しいnonceを要求しています",
  "body and proof keys differ": "ボディとProofの鍵が一致していません",
  "First request uses a fresh Proof": "最初のリクエストは新しいProofを使っています",
  "Initial Proof has no Resource Server nonce": "最初のProofにResource Serverのnonceがありません",
  "Retry uses a newly signed Proof and the challenged nonce":
    "再試行には新しく署名したProofとチャレンジで受け取ったnonceを使っています",
  "local inspection": "ローカルでの確認",
  "Proof key differs from the token-bound session key":
    "Proofの鍵がトークンに紐づけたセッション鍵と異なる",
  "The second request reuses the first Proof and jti":
    "2回目のリクエストが最初のProofとjtiを再利用している",
  "htm does not match the HTTP method": "htmがHTTPメソッドと一致しない",
  "htu does not match the request URI": "htuがリクエストURIと一致しない",
  "htu does not match the normalized request URI": "htuが正規化したリクエストURIと一致しない",
  "ath does not match the transmitted access token": "athが送信したアクセストークンと一致しない",
  "ath does not match the access token": "athがアクセストークンと一致しない",
  "iat is older than the five-minute acceptance window": "iatが許容範囲の5分を超えて古い",
  "iat is older than five minutes": "iatが5分を超えて古い",
  "iat is more than 60 seconds in the future": "iatが現在時刻より60秒を超えて未来になっている",
  "Authorization uses Bearer rather than DPoP": "AuthorizationがDPoPではなくBearerを使っている",
  "The initial Proof has no Resource Server nonce": "最初のProofにResource Serverのnonceがない",
  "Final Proof uses the previous nonce with a fresh jti":
    "最後のProofが新しいjtiと前のnonceを使っている",
  "Retry has a new jti and the challenged nonce":
    "再試行に新しいjtiとチャレンジで受け取ったnonceがある",
  "PAR body and header keys differ; rejected locally before PAR is sent":
    "PARボディとヘッダーの鍵が異なるため、PAR送信前にローカルで拒否する",
  "nonce does not match the expected nonce": "nonceが期待する値と一致しない",
  "Stored DPoP key does not meet the non-extractable ES256 requirement":
    "保存済みのDPoP鍵がエクスポート不可のES256鍵という要件を満たしていません。",
  "The browser did not create a non-extractable ES256 key pair":
    "ブラウザーでエクスポート不可のES256鍵ペアを生成できませんでした。",
  "not authenticated": "未認証です。ログインしてください。",
  "access token expired": "アクセストークンの有効期限が切れました。トークンを更新してください。",
  "session required": "セッションが必要です。ページを再読み込みしてください。",
  "lab request failed": "失敗ケースのリクエストに失敗しました。",
  "resource response invalid": "リソースのレスポンスが不正です。",
  "invalid resource selection": "リソースの選択が不正です。",
  "invalid failure case": "失敗ケースの選択が不正です。",
};

export function displayText(value: string): string {
  if (Object.hasOwn(labels, value)) return labels[value]!;
  const resourceStatus = /^Resource Server returned HTTP (\d+)$/.exec(value);
  if (resourceStatus) return `Resource ServerがHTTP ${resourceStatus[1]}を返しました`;
  const bffStatus = /^BFF request failed \((\d+)\)$/.exec(value);
  if (bffStatus) return `BFFリクエストに失敗しました（HTTP ${bffStatus[1]}）`;
  const authorizationError = /^Authorization failed: (.+)$/.exec(value);
  if (authorizationError) return `認可に失敗しました: ${authorizationError[1]}`;
  const tokenError = /^Token endpoint rejected the request: (.+)$/.exec(value);
  if (tokenError) return `トークンエンドポイントがリクエストを拒否しました: ${tokenError[1]}`;
  return value;
}
