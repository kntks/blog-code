import { expect, it } from "vitest";
import { displayText } from "./display-text";

it("translates user-facing errors without altering protocol error codes", () => {
  expect(displayText("Authorization failed: access_denied")).toBe(
    "認可に失敗しました: access_denied",
  );
  expect(displayText("Token endpoint rejected the request: invalid_dpop_proof")).toBe(
    "トークンエンドポイントがリクエストを拒否しました: invalid_dpop_proof",
  );
  expect(displayText("Resource Server returned HTTP 401")).toBe(
    "Resource ServerがHTTP 401を返しました",
  );
  expect(displayText("BFF request failed (502)")).toBe("BFFリクエストに失敗しました（HTTP 502）");
});

it("translates BFF inspection reasons and preserves unknown diagnostics", () => {
  expect(displayText("htu does not match the normalized request URI")).toBe(
    "htuが正規化したリクエストURIと一致しない",
  );
  expect(displayText("body and proof keys differ")).toBe("ボディとProofの鍵が一致していません");
  expect(displayText("HTTP 401")).toBe("HTTP 401");
  expect(displayText("invalid_dpop_proof")).toBe("invalid_dpop_proof");
  expect(displayText("すでに日本語のメッセージです")).toBe("すでに日本語のメッセージです");
});
