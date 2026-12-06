/* oxlint-disable react/only-export-components -- TanStack file routes require exporting Route beside the page component. */
import { createFileRoute, Outlet, useLocation } from "@tanstack/react-router";
import { useState, useSyncExternalStore } from "react";
import {
  getPublicSessionSnapshot,
  logoutPublicSession,
  refreshPublicSession,
  requestPublicResource,
  runPublicFailureLab,
  startPublicLogin,
  subscribePublicSession,
} from "../features/public/public-flow";

import { FailureLab } from "../components/FailureLab";
import { LearningControls } from "../components/LearningControls";
import { TraceTimeline } from "../components/TraceTimeline";
import styles from "../components/Learning.module.css";
import { displayText } from "../components/display-text";

export const Route = createFileRoute("/public")({ component: PublicClientPage });

type PublicAction = "login" | "refresh" | "resource" | "logout";
const actionMessages: Record<PublicAction, string> = {
  login: "Keycloakへのログインを準備しています…",
  refresh: "トークンを更新しています…",
  resource: "保護されたリソースにアクセスしています…",
  logout: "ブラウザーのセッションを削除しています…",
};

function PublicClientPage() {
  const pathname = useLocation({ select: (location) => location.pathname });
  const session = useSyncExternalStore(
    subscribePublicSession,
    getPublicSessionSnapshot,
    getPublicSessionSnapshot,
  );
  const [pendingAction, setPendingAction] = useState<PublicAction | null>(null);
  const [labBusy, setLabBusy] = useState(false);
  const busy = pendingAction !== null || labBusy;
  const [error, setError] = useState<string | null>(null);
  const [resourceResult, setResourceResult] = useState<unknown>(null);

  const run = async (action: PublicAction): Promise<void> => {
    if (busy) return;
    setPendingAction(action);
    setError(null);
    if (action === "resource" || action === "logout") setResourceResult(null);
    try {
      switch (action) {
        case "login":
          await startPublicLogin();
          break;
        case "refresh":
          await refreshPublicSession();
          break;
        case "resource":
          setResourceResult(await requestPublicResource());
          break;
        case "logout":
          await logoutPublicSession();
          break;
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "リクエストに失敗しました");
    } finally {
      setPendingAction(null);
    }
  };

  if (pathname === "/public/callback") return <Outlet />;

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <p className={styles.eyebrow}>Public Client · DPoP</p>
        <h1>ブラウザーが管理する認可</h1>
        <p className={styles.muted}>
          ブラウザーがエクスポート不可のES256鍵を生成し、PKCEを実行してResource
          Serverへ直接アクセスします。
          このローカルHTTPデモは学習専用です。本番環境ではHTTPSが必要です。
        </p>
      </header>

      <section aria-labelledby="public-status-heading" aria-busy={busy} className={styles.card}>
        <h2 id="public-status-heading">セッション</h2>
        {session ? (
          <div className={styles.stack}>
            <p aria-live="polite">
              認証済みのsubject: <code>{session.subject}</code>
            </p>
            <p>
              アクセストークンの有効期限:{" "}
              <time dateTime={new Date(session.expiresAt).toISOString()}>
                {new Date(session.expiresAt).toLocaleTimeString()}
              </time>
            </p>
            <p className={styles.small}>
              アクセストークンとリフレッシュトークンはメモリ内にのみ保持します。ページを再読み込みすると、再ログインが必要です。
            </p>
            <div className={styles.actions}>
              <button type="button" disabled={busy} onClick={() => void run("refresh")}>
                トークンを更新
              </button>
              <button type="button" disabled={busy} onClick={() => void run("resource")}>
                保護されたリソースにアクセス
              </button>
              <button type="button" disabled={busy} onClick={() => void run("logout")}>
                ログアウトしてブラウザーの状態を削除
              </button>
            </div>
          </div>
        ) : (
          <div className={styles.stack}>
            <p aria-live="polite">未認証です。</p>
            <button type="button" disabled={busy} onClick={() => void run("login")}>
              Keycloakでログイン
            </button>
          </div>
        )}
      </section>

      {pendingAction && <p role="status">{actionMessages[pendingAction]}</p>}
      {error && (
        <p role="alert" className={styles.error}>
          {displayText(error)}
        </p>
      )}
      {session && resourceResult !== null && (
        <section aria-labelledby="resource-result-heading" className={styles.card}>
          <h2 id="resource-result-heading">Resource Serverのレスポンス</h2>
          <pre className={styles.scroll}>{JSON.stringify(resourceResult, null, 2)}</pre>
        </section>
      )}
      <LearningControls disabled={busy} />
      <FailureLab
        authenticated={session !== null}
        disabled={busy}
        onBusyChange={setLabBusy}
        onRunResource={runPublicFailureLab}
      />
      <TraceTimeline scenario="public" />
      <aside className={styles.notice}>
        nonceチャレンジを受けると、新しく署名したProofで1回だけ再試行します。DPoP Proofには新しい
        jti、リクエストとの紐づけ、トークンのハッシュ、サーバーのnonceを含めます。
        
        ブラウザーの認証情報はResource Serverへ送信しません。
      </aside>
    </main>
  );
}
