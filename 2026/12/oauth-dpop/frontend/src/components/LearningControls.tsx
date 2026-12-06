import { useSyncExternalStore } from "react";
import {
  getResourceNonceEnabled,
  setResourceNonceEnabled,
  subscribeResourceNonce,
} from "../features/trace/nonce-mode";
import styles from "./Learning.module.css";

export function LearningControls({ disabled = false }: { disabled?: boolean }) {
  const enabled = useSyncExternalStore(subscribeResourceNonce, getResourceNonceEnabled);
  return (
    <aside className={styles.notice}>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={enabled}
          disabled={disabled}
          onChange={(event) => setResourceNonceEnabled(event.currentTarget.checked)}
        />
        Resource Serverのnonce検証
      </label>
      <p>
        初期設定では有効です。無効にすると、ループバックからのみ利用できる学習用エンドポイントに切り替わります。
        通常のエンドポイントは変わりません。トークン、Proof、リプレイの検証は引き続き行います。
      </p>
      <p>
        このlocalhostデモはHTTPを使います。本番環境ではHTTPSが必要です。 Keycloak
        26.7.3はAuthorization ServerのDPoP nonceに対応していません。この設定はResource
        Serverだけに適用されます。
      </p>
    </aside>
  );
}
