import { Link } from "@tanstack/react-router";
import { LearningControls } from "./LearningControls";
import styles from "./Learning.module.css";

export function HomePage() {
  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <p className={styles.eyebrow}>OAuth 2.0 · RFC 9449</p>
        <h1>DPoP学習ラボ</h1>
        <p className={styles.muted}>
          送信者に紐づけたトークンを使って、ブラウザーとサーバーがそれぞれ管理するOAuthクライアントを比較します。
        </p>
      </header>
      <section className={styles.card}>
        <h2>シナリオの比較</h2>
        <p className={styles.tableHint}>
          表を横にスクロールすると、すべてのシナリオを確認できます。
        </p>
        <div className={styles.scroll} tabIndex={0} role="region" aria-label="シナリオ比較表">
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">比較項目</th>
                <th scope="col">Public</th>
                <th scope="col">Confidential</th>
                <th scope="col">Confidential + PAR</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">トークンと鍵の管理者</th>
                <td>ブラウザー</td>
                <td>Go BFF</td>
                <td>Go BFF</td>
              </tr>
              <tr>
                <th scope="row">クライアント認証</th>
                <td>なし</td>
                <td>client_secret_basic</td>
                <td>client_secret_basic</td>
              </tr>
              <tr>
                <th scope="row">認可コードと鍵の紐づけ</th>
                <td>dpop_jkt</td>
                <td>dpop_jkt</td>
                <td>PARのボディ、Proofヘッダー、または両方</td>
              </tr>
              <tr>
                <th scope="row">リソースへのアクセス</th>
                <td>直接アクセス（Cookieなし）</td>
                <td>BFF経由</td>
                <td>BFF経由</td>
              </tr>
              <tr>
                <th scope="row">PAR</th>
                <td>使用しない</td>
                <td>使用しない</td>
                <td>必須</td>
              </tr>
              <tr>
                <th scope="row">PKCE</th>
                <td>S256</td>
                <td>S256</td>
                <td>S256</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className={styles.small}>
          すべてのシナリオでopenid profile
          emailを要求し、dpop-apiに紐づけたアクセストークンを使います。
          各シナリオを開くと、プロトコルの履歴と鍵の紐づけを確認できます。
        </p>
      </section>
      <LearningControls />
      <section className={styles.card}>
        <h2>Public Client + DPoP</h2>
        <p>
          Authorization
          CodeとPKCEを使います。ブラウザーはエクスポート不可の鍵を保持し、保護されたリソースへ直接アクセスします。
        </p>
        <Link to="/public">Public Clientを開く</Link>
      </section>
      <section className={styles.card}>
        <h2>Confidential Client + DPoP</h2>
        <p>
          Go
          BFFがクライアントシークレット、トークン、DPoP鍵をサーバーで管理します。セッションはCSRF対策で保護します。
        </p>
        <Link to="/confidential">Confidential Clientを開く</Link>
      </section>
      <section className={styles.card}>
        <h2>Confidential Client + PAR + DPoP</h2>
        <p>
          PARを必須にし、ボディ、DPoPヘッダー、両方の組み合わせによる認可コードと鍵の紐づけを比較します。
        </p>
        <Link to="/confidential-par">Confidential Client + PARを開く</Link>
      </section>
      <p className={styles.small}>
        localhost上のHTTPデモは学習専用です。本番環境ではHTTPSを使ってください。
      </p>
    </main>
  );
}
