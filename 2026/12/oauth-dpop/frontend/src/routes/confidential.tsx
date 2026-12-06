/* oxlint-disable react/only-export-components -- TanStack file routes require exporting Route beside the page component. */
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  beginConfidentialLogin,
  BffRequestError,
  loadConfidentialSession,
  logoutConfidentialSession,
  refreshConfidentialSession,
  requestConfidentialResource,
  runConfidentialFailureLab,
  type ConfidentialResource,
  type ConfidentialSession,
} from "../features/confidential/client";

import { FailureLab } from "../components/FailureLab";
import { LearningControls } from "../components/LearningControls";
import { TraceTimeline } from "../components/TraceTimeline";
import styles from "../components/Learning.module.css";
import { displayText } from "../components/display-text";

export const Route = createFileRoute("/confidential")({ component: ConfidentialClientPage });

function ConfidentialClientPage() {
  const [session, setSession] = useState<ConfidentialSession | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(() =>
    new URLSearchParams(window.location.search).get("auth") === "failed"
      ? "ログインを完了できませんでした。もう一度お試しください。"
      : null,
  );
  const [notice, setNotice] = useState<string | null>(() =>
    new URLSearchParams(window.location.search).get("auth") === "success"
      ? "Keycloakへのログインが完了しました。"
      : null,
  );
  const [resource, setResource] = useState<ConfidentialResource | null>(null);

  useEffect(() => {
    const current = new URL(window.location.href);
    const result = current.searchParams.get("auth");
    if (result) {
      current.searchParams.delete("auth");
      window.history.replaceState({}, "", current);
    }
    let active = true;
    void loadConfidentialSession()
      .then((value) => {
        if (active) setSession(value);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause));
      });
    return () => {
      active = false;
    };
  }, []);

  const run = async <T,>(
    progress: string,
    action: () => Promise<T>,
    onSuccess: (value: T) => void,
  ): Promise<void> => {
    setBusy(progress);
    setError(null);
    setNotice(null);
    try {
      onSuccess(await action());
    } catch (cause) {
      setError(errorMessage(cause));
      if (cause instanceof BffRequestError && (cause.status === 401 || cause.status === 403)) {
        // Re-bootstrap only the session, never retry the state-changing action.
        setSession(null);
        setResource(null);
        try {
          setSession(await loadConfidentialSession());
        } catch (recoveryError) {
          setError(errorMessage(recoveryError));
        }
      }
    } finally {
      setBusy(null);
    }
  };

  const login = (): void => {
    void run(
      "Keycloakへのログインを準備しています…",
      beginConfidentialLogin,
      ({ authorizationUrl }) => {
        window.location.assign(authorizationUrl);
      },
    );
  };

  const refresh = (): void => {
    void run("Goサーバーでトークンを更新しています…", refreshConfidentialSession, setSession);
  };

  const callResource = (): void => {
    void run(
      "Go経由でResource Serverにアクセスしています…",
      requestConfidentialResource,
      setResource,
    );
  };

  const logout = (): void => {
    void run(
      "ローカルのBFFセッションを終了しています…",
      async () => {
        await logoutConfidentialSession();
        setSession(null);
        setResource(null);
        return loadConfidentialSession();
      },
      (nextSession) => {
        setSession(nextSession);
        setResource(null);
        setNotice("ローカルのBFFセッションを終了しました。");
      },
    );
  };

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <p className={styles.eyebrow}>Confidential Client · DPoP</p>
        <h1>サーバーが管理する認可</h1>
        <p className={styles.muted}>
          Go BFFがクライアントシークレット、トークン、DPoP鍵を管理します。
          ブラウザーが受け取るのは、内容を読み取れないHttpOnlyセッションCookieとメモリ内に保持するCSRFトークンだけです。
          このローカルHTTPデモは学習専用です。本番環境ではHTTPSが必要です。
        </p>
      </header>

      <section
        aria-labelledby="confidential-session-heading"
        className={styles.card}
        aria-busy={busy !== null}
      >
        <h2 id="confidential-session-heading">BFFセッション</h2>
        {session === null ? (
          error ? (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void run(
                  "クライアントサーバーに接続しています…",
                  loadConfidentialSession,
                  setSession,
                )
              }
            >
              接続を再試行
            </button>
          ) : (
            <p role="status">クライアントサーバーに接続しています…</p>
          )
        ) : session.authenticated ? (
          <div className={styles.stack}>
            <p role="status">
              認証済みです。OAuthトークンとDPoP秘密鍵はGoサーバーが保持しています。
            </p>
            {session.accessTokenExpiresAt && (
              <p>
                アクセストークンの有効期限:{" "}
                {new Date(session.accessTokenExpiresAt).toLocaleTimeString()}
              </p>
            )}
            <div className={styles.actions}>
              <button type="button" disabled={busy !== null} onClick={refresh}>
                トークンを更新
              </button>
              <button type="button" disabled={busy !== null} onClick={callResource}>
                保護されたリソースにアクセス
              </button>
              <button type="button" disabled={busy !== null} onClick={logout}>
                ログアウト
              </button>
            </div>
          </div>
        ) : (
          <div className={styles.stack}>
            <p role="status">未認証です。</p>
            <button type="button" disabled={busy !== null} onClick={login}>
              Keycloakでログイン
            </button>
          </div>
        )}
      </section>

      {busy && <p role="status">{busy}</p>}
      {notice && (
        <p role="status" className={styles.success}>
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {displayText(error)}
        </p>
      )}
      {resource && (
        <section aria-labelledby="confidential-resource-heading" className={styles.card}>
          <h2 id="confidential-resource-heading">Resource Serverのレスポンス</h2>
          <pre className={styles.scroll}>{JSON.stringify(resource, null, 2)}</pre>
        </section>
      )}
      <LearningControls disabled={busy !== null} />
      <FailureLab
        authenticated={session?.authenticated ?? false}
        disabled={busy !== null}
        onBusyChange={(value) => setBusy(value ? "失敗ケースを実行しています…" : null)}
        onRunResource={runConfidentialFailureLab}
      />
      <TraceTimeline scenario="confidential" />
      <aside className={styles.notice}>
        状態を変更するBFFリクエストには、フロントエンドと完全に一致するOriginとメモリ内のCSRFトークンを含めます。
        Goが新しいDPoP Proofでリソースにアクセスし、Resource
        Serverのnonceチャレンジに1回だけ再試行します。
      </aside>
    </main>
  );
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : "リクエストに失敗しました。";
}
