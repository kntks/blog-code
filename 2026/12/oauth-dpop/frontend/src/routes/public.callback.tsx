/* oxlint-disable react/only-export-components -- TanStack file routes require exporting Route beside the page component. */
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { completePublicCallback } from "../features/public/public-flow";

import { LearningControls } from "../components/LearningControls";
import { TraceTimeline } from "../components/TraceTimeline";
import styles from "../components/Learning.module.css";
import { displayText } from "../components/display-text";

export const Route = createFileRoute("/public/callback")({ component: PublicCallbackPage });

function PublicCallbackPage() {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void completePublicCallback()
      .then((session) => {
        if (!active) return;
        if (!session) {
          setError("認可レスポンスが見つかりません。再ログインしてください。");
          return;
        }
        return navigate({ to: "/public", replace: true });
      })
      .catch((cause: unknown) => {
        if (active)
          setError(cause instanceof Error ? cause.message : "認可コールバックの処理に失敗しました");
      });
    return () => {
      active = false;
    };
  }, [navigate]);

  return (
    <main aria-busy={!error} className={styles.page}>
      <h1>Public Clientのログインを完了しています</h1>
      {error ? (
        <>
          <p role="alert" className={styles.error}>
            {displayText(error)}
          </p>
          <Link to="/public">Public Clientに戻る</Link>
        </>
      ) : (
        <p role="status">認可レスポンスを検証し、認可コードを交換しています…</p>
      )}
      <LearningControls disabled={!error} />
      <TraceTimeline scenario="public" />
    </main>
  );
}
