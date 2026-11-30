import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, Response as RuntimeResponse, convertV4MiniflareOptions } from "miniflare";
import { PACING_MARGIN_MS } from "./api-client.mjs";

// 実際のworkerd・SQLite保存・Durable Object間通信を使う結合テストです。
// 外部APIはローカルで置き換え、ニコニコへの接続は行いません。
const directory = await mkdtemp(join(tmpdir(), "random-nico-runtime-"));
const calls = [];
let unavailable = false;
let release;
let entered;
const firstStarted = new Promise((resolve) => { entered = resolve; });
const firstGate = new Promise((resolve) => { release = resolve; });
const options = convertV4MiniflareOptions({
  name: "random-niconico-videos",
  rootPath: fileURLToPath(new URL("./", import.meta.url)),
  modules: ["worker.mjs", "app.mjs", "api-client.mjs", "random.mjs", "draw-client.mjs", "draw-cache.mjs"].map((name) => ({
    type: "ESModule", path: fileURLToPath(new URL(name, import.meta.url)),
  })),
  compatibilityDate: "2026-11-29",
  durableObjects: { NICO_API_GATE: { className: "NicoApiCoordinator", useSQLite: true } },
  outboundService: async (request) => {
    assert.equal(new URL(request.url).origin, "https://snapshot.search.nicovideo.jp");
    const call = { started: Date.now() };
    calls.push(call);
    if (calls.length === 1) { entered(); await firstGate; }
    await new Promise((resolve) => setTimeout(resolve, 20));
    call.finished = Date.now();
    return unavailable
      ? new RuntimeResponse("busy", { status: 503 })
      : new RuntimeResponse(JSON.stringify(new URL(request.url).pathname.endsWith("/version")
        ? { last_modified: "2026-11-30T05:00:00+09:00" }
        : { meta: { status: 200, totalCount: 1 }, data: [{ contentId: "sm9" }] }), { headers: { "Content-Type": "application/json" } });
  },
});
options.resourcePersistencePath = directory;
let runtime;
try {
  runtime = new Miniflare(options);
  const home = await runtime.dispatchFetch("https://example.workers.dev/");
  assert.equal(home.status, 200);
  assert.match(await home.text(), /自己の責任で制作・運営/);
  const draw = runtime.dispatchFetch("https://example.workers.dev/?tag=first");
  await firstStarted;
  const busy = await runtime.dispatchFetch("https://example.workers.dev/?tag=second");
  assert.equal(busy.status, 429);
  await busy.text();
  release();
  const selected = await draw;
  assert.equal(selected.status, 200);
  assert.match(await selected.text(), /content="3;url=https:\/\/nico.ms\/sm9"/);
  assert.equal(calls.length, 3);
  for (let i = 1; i < calls.length; i++) assert.ok(calls[i].started - calls[i - 1].finished >= PACING_MARGIN_MS - 5, "API間の待機時間が足りません。");

  const preview = await runtime.dispatchFetch("https://example.workers.dev/?preview=1&tag=first");
  assert.equal(preview.status, 200);
  const previewBody = await preview.text();
  assert.doesNotMatch(previewBody, /http-equiv="refresh"/);
  assert.match(previewBody, /class="video-card" href="https:\/\/nico.ms\/sm9"/);
  assert.match(previewBody, /もう一度抽選する/);
  assert.equal(calls.length, 4);

  await runtime.dispose();
  runtime = new Miniflare(options);
  const cached = await runtime.dispatchFetch("https://example.workers.dev/?preview=1&tag=first&prefetch=1");
  assert.equal(cached.status, 200);
  assert.ok(Number(cached.headers.get("X-Nico-Cache-Expires")) > Date.now());
  await cached.text();
  assert.equal(calls.length, 5, "再起動後も件数キャッシュを利用します。");

  unavailable = true;
  const failed = await runtime.dispatchFetch("https://example.workers.dev/?tag=third");
  assert.equal(failed.status, 503);
  assert.ok(Number(failed.headers.get("Retry-After")) >= 300);
  const body = await failed.text();
  assert.ok(!body.includes('http-equiv="refresh"'));
  assert.equal(calls.length, 6);

  await runtime.dispose();
  runtime = new Miniflare(options);
  const afterRestart = await runtime.dispatchFetch("https://example.workers.dev/?tag=another");
  assert.equal(afterRestart.status, 503);
  assert.ok(Number(afterRestart.headers.get("Retry-After")) >= 295);
  await afterRestart.text();
  assert.equal(calls.length, 6, "再起動後に休止状態を無視してAPIへアクセスしました。");
  const about = await runtime.dispatchFetch("https://example.workers.dev/about");
  assert.match(await about.text(), /営利目的で利用することはできません/);
  console.log("PASS: workerd + SQLite cache persistence + pacing + global concurrency + restart cooldown");
} finally {
  release();
  if (runtime) await runtime.dispose();
  const target = resolve(directory);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("random-nico-runtime-")) {
    throw new Error("テスト用ディレクトリの範囲を確認できません。");
  }
  await rm(target, { recursive: true, force: true });
}
