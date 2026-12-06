import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

const capture = fileURLToPath(new URL('./capture/', import.meta.url));
const video = `${capture}browser.webm`;
const app = 'http://localhost:5173';
const api = 'http://localhost:8081/api/confidential';
const viewport = {width: 1280, height: 800};
const fps = 30;
const username = process.env.TF_VAR_demo_user_username ?? 'myuser';
const password = process.env.TF_VAR_demo_user_password;
assert(password, 'Set TF_VAR_demo_user_password for the local Keycloak demo user.');
await mkdir(capture, {recursive: true});
await rm(`${capture}timeline.json`, {force: true});

const browser = await chromium.launch({executablePath: process.env.CHROME_EXECUTABLE});
try {
  const page = await browser.newPage({viewport, colorScheme: 'light', reducedMotion: 'reduce'});
  page.setDefaultTimeout(10_000);
  const button = (name) => page.getByRole('button', {name, exact: true});
  const history = page.getByRole('region', {name: 'プロトコルの履歴'});
  const event = (name) => history.getByRole('listitem').filter({
    has: page.getByRole('heading', {name, exact: true}),
  }).last();
  const result = page.getByRole('region', {name: 'Resource Serverのレスポンス'});
  const access = () => button('保護されたリソースにアクセス');
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  await page.goto(`${app}/confidential`);
  await button('Keycloakでログイン').click();
  await page.waitForURL('http://localhost:8080/realms/myrealm/**');
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
  await page.waitForURL(`${app}/confidential**`);
  const authenticated = page.getByText(/^認証済みです。OAuthトークン/);
  await authenticated.waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));

  // Start only after the callback so the published footage never shows the login form.
  await page.screencast.start({path: video, size: viewport, fps});
  const start = performance.now();
  const at = () => Math.round(performance.now() - start);
  const scenes = [];
  const clicks = [];
  function scene(title, detail, focus) {
    scenes.push({at: at(), title, detail, focus});
  }
  async function show(locator) {
    await locator.waitFor();
    await locator.evaluate((el) => el.scrollIntoView({block: 'center', behavior: 'instant'}));
    const box = await locator.boundingBox();
    assert(box, 'Expected an on-screen demo element');
    return box;
  }
  async function click(locator, path) {
    const box = await show(locator);
    await pause(250);
    const response = path && page.waitForResponse((r) =>
      r.url() === `${api}/${path}` && r.request().method() === 'POST');
    clicks.push({at: at(), box});
    await locator.click();
    if (response) {
      const r = await response;
      assert(r.ok(), `BFF ${path} returned HTTP ${r.status()}`);
      return r;
    }
  }

  scene('Keycloak でログイン済み', 'この画面の操作を受け、Go BFF がトークンと DPoP 鍵を使います。');
  await pause(2400);

  scene('保護されたリソースを取得', 'ブラウザが BFF を呼び、BFF が Resource Server にアクセスします。');
  const first = await (await click(access(), 'resource')).json();
  assert.equal(first.resource, 'dpop-api');
  assert(first.traces.some((e) => e.protocolStep === 'nonce_challenge' &&
    e.response?.status === 401 && e.response?.freshProofRetry === true), 'No Resource Server nonce retry in the trace');
  await result.waitFor();
  await pause(1500);

  const nonce = event('nonceチャレンジ');
  const details = nonce.getByText('機密情報をマスクしたリクエストとレスポンス', {exact: true});
  await click(details);
  await nonce.getByText(/"error": "use_dpop_nonce"/).waitFor();
  const nonceBox = await show(nonce);
  scene('401: Resource Server が nonce を要求', 'BFF は nonce を入れた新しい Proof を作り、同じリクエストを再送します。', nonceBox);
  await pause(3600);

  const resourceEvent = event('リソースへのリクエスト');
  const binding = resourceEvent.getByText('鍵の紐づけが一致しています', {exact: true});
  await binding.waitFor();
  const bindingBox = await show(resourceEvent);
  scene('再試行に成功: Proof の鍵と cnf.jkt が一致', '履歴の JWK サムプリントと Access Token の cnf.jkt が同じです。', bindingBox);
  await pause(3700);

  const refresh = button('トークンを更新');
  await show(refresh);
  scene('Access Token を更新', 'BFF が Keycloak に Client 認証と Refresh Token、DPoP Proof を送ります。');
  const refreshed = await (await click(refresh, 'refresh')).json();
  assert(refreshed.traces.some((e) => e.protocolStep === 'token_refresh' &&
    e.validationResult?.status === 'success'), 'No successful token refresh in the trace');
  await refresh.waitFor();
  await pause(2500);

  scene('更新後の Access Token で再取得', '再ログインせず、BFF 経由でもう一度リソースを取得します。');
  const second = await (await click(access(), 'resource')).json();
  assert.equal(second.resource, 'dpop-api');
  assert(second.traces.filter((e) => e.protocolStep === 'resource_request' &&
    e.validationResult?.status === 'success').length >= 2, 'Missing successful resource request after refresh');
  await show(result);
  await pause(2700);

  const logout = button('ログアウト');
  await show(logout);
  scene('BFF からログアウト', 'BFF のセッションが終了し、操作画面は未認証に戻ります。');
  await click(logout, 'logout');
  await page.getByText('未認証です。', {exact: true}).waitFor();
  await pause(2600);

  await page.screencast.stop();
  const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1', video], {encoding: 'utf8'}).trim());
  assert(Number.isFinite(seconds) && seconds * 1000 > scenes.at(-1).at + 1800, 'Recording ended early');
  await writeFile(`${capture}timeline.json`, JSON.stringify({fps, viewport, seconds, scenes, clicks}, null, 2));
  console.log(`Recorded ${seconds.toFixed(1)} seconds of live Keycloak demo.`);
} finally {
  await browser.close();
}
