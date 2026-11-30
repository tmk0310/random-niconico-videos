import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { NicoApiCoordinator } from "./app.mjs";
import { NicoApiClient, BACKOFF_MS, PACING_MARGIN_MS, TIMEOUT_MS } from "./api-client.mjs";
import { NicoDrawCache, VERSION_CHECK_MS } from "./draw-cache.mjs";
import { chooseVideo, validTag } from "./random.mjs";
import { DRAW_SCRIPT } from "./draw-client.mjs";
import { Script } from "node:vm";

function storage() {
  const values = new Map();
  return {
    async get(key) { return structuredClone(values.get(key)); },
    async put(key, value) { values.set(key, structuredClone(value)); },
  };
}

function state(saved = storage()) {
  return { storage: saved, blockConcurrencyWhile: (fn) => fn() };
}

const result = (count = 1, id = "sm9") => ({ meta: { status: 200, totalCount: count }, data: count ? [{ contentId: id }] : [] });
const request = (tag = "音MAD", preview = false) => new Request("https://example.workers.dev/?" + new URLSearchParams({ tag, ...(preview ? { preview: "1" } : {}) }));
const prefetchRequest = (tag) => new Request(request(tag, true).url + "&prefetch=1");

function fixture({ duration = 1500, response, version = "2026-11-30T05:00:00+09:00" } = {}) {
  const clock = { time: 1_000_000 };
  const calls = [];
  const sleeps = [];
  let searches = 0;
  const services = {
    now: () => clock.time,
    sleep: async (ms) => { sleeps.push(ms); clock.time += ms; },
    fetch: async (url, options) => {
      calls.push({ url: new URL(url), options, started: clock.time });
      clock.time += duration;
      if (new URL(url).pathname.endsWith("/version")) return Response.json({ last_modified: typeof version === "function" ? version() : version });
      return response ? response(++searches, calls.at(-1)) : Response.json(result());
    },
  };
  return { clock, calls, sleeps, services };
}

async function drawCache(saved, f) {
  const client = new NicoApiClient(saved, f.services);
  await client.initialize();
  const cache = new NicoDrawCache(saved, client, { ...f.services, random: () => 0 });
  await cache.initialize();
  return cache;
}

test("件数キャッシュを再起動後も使い、通常の再抽選は動画取得1回で済む", async () => {
  const saved = storage();
  const f = fixture({ duration: 10 });
  const cache = await drawCache(saved, f);
  await cache.draw("音MAD");
  assert.equal(f.calls.length, 3);
  await cache.draw("音MAD");
  assert.equal(f.calls.length, 4);
  const restarted = await drawCache(saved, f);
  assert.equal((await restarted.draw("音MAD")).url, "https://nico.ms/sm9");
  assert.equal(f.calls.length, 5);
  assert.equal(f.calls.filter((call) => call.url.pathname.endsWith("/version")).length, 1);
  assert.equal(f.calls.filter((call) => call.url.searchParams.get("fields") === "contentId,startTime").length, 1);
});

test("更新確認は全タグで30分に1回、バージョン変更後は使ったタグだけ再取得する", async () => {
  let version = "2026-11-30T05:00:00+09:00";
  const f = fixture({ duration: 10, version: () => version });
  const cache = await drawCache(storage(), f);
  await cache.draw("a");
  await cache.draw("b");
  assert.equal(f.calls.length, 5);
  f.clock.time += VERSION_CHECK_MS;
  await cache.draw("a");
  assert.equal(f.calls.length, 7, "同じバージョンなら件数を再取得しません。");
  assert.equal(cache.tags.size, 2);
  version = "2026-12-01T05:00:00+09:00";
  f.clock.time += VERSION_CHECK_MS;
  await cache.draw("a");
  assert.equal(f.calls.length, 10);
  assert.deepEqual([...cache.tags.keys()], ["a"]);
  await cache.draw("b");
  assert.equal(f.calls.length, 12);
  assert.equal(f.calls.filter((call) => call.url.pathname.endsWith("/version")).length, 3);
});

test("件数が変化した場合だけ一度再構築し、API障害では再試行しない", async () => {
  let changed = false;
  let unavailable = false;
  const f = fixture({ duration: 10, response: () => unavailable ? new Response("busy", { status: 503 }) : Response.json(result(changed ? 2 : 1)) });
  const cache = await drawCache(storage(), f);
  await cache.draw("a");
  changed = true;
  await cache.draw("a");
  assert.equal(f.calls.length, 6, "不一致の取得1回と、件数・動画の再取得2回です。");
  assert.equal(cache.tags.get("a").count, 2);
  unavailable = true;
  await assert.rejects(cache.draw("a"), (error) => error.status === 503);
  assert.equal(f.calls.length, 7);
  await assert.rejects(cache.draw("b"), (error) => error.status === 503);
  assert.equal(f.calls.length, 7);
});

test("更新確認APIにも共有の待機・休止を適用する", async () => {
  const saved = storage();
  const f = fixture({ duration: 10 });
  const transport = f.services.fetch;
  f.services.fetch = async (...args) => {
    if (String(args[0]).endsWith("/version")) { f.calls.push({ url: new URL(args[0]) }); return new Response("busy", { status: 503 }); }
    return transport(...args);
  };
  const cache = await drawCache(saved, f);
  await assert.rejects(cache.draw("a"), (error) => error.retryAfter === 300);
  const restarted = await drawCache(saved, f);
  await assert.rejects(restarted.draw("b"), (error) => error.status === 503);
  assert.equal(f.calls.length, 1);
});

test("大きなタグの分割木を再利用しても、全範囲の順位と境界を保つ", async () => {
  const size = 500_003;
  const start = Date.UTC(2007, 0, 1);
  const step = 15 * 60 * 1000;
  const tree = {};
  let calls = 0;
  let selected;
  const search = async (tag, lower, upper, offset = 0) => {
    calls++;
    const begin = Math.max(0, Math.min(size, lower === undefined ? 0 : Math.ceil((lower - start) / step)));
    const end = Math.max(begin, Math.min(size, upper === undefined ? size : Math.ceil((upper - start) / step)));
    selected = { begin, end, offset };
    return result(end - begin, `sm${end - offset}`);
  };
  const seen = new Set();
  for (const rank of [0, 0, size - 1, size - 1, 100_000, 100_000]) {
    const before = calls;
    await chooseVideo("large", search, () => rank, tree);
    assert.equal(selected.offset, rank - selected.begin);
    assert.ok(selected.begin <= rank && rank < selected.end);
    assert.ok(selected.offset <= 100_000);
    if (seen.has(rank)) assert.equal(calls - before, 1);
    seen.add(rank);
  }
  const before = calls;
  await chooseVideo("large", search, () => size - 1, tree);
  assert.equal(calls - before, 1, "確認済みの経路では動画取得だけ行います。");
});

test("キャッシュの件数と保存サイズを制限し、保存内容に動画や履歴を含めない", async () => {
  const saved = storage();
  const f = fixture({ duration: 10 });
  const cache = await drawCache(saved, f);
  for (let i = 0; i < 20; i++) await cache.draw(`tag${i}`);
  assert.equal(cache.tags.size, 16);
  const value = await saved.get("nico-draw-cache-v1");
  assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 64_000);
  assert.doesNotMatch(JSON.stringify(value), /sm9|thumbnailUrl|viewCounter/);
});

test("10万件前後の境界でも、全範囲から選んだ順位を正しく保持する", async () => {
  const start = Date.UTC(2007, 0, 1);
  const step = 30 * 60 * 1000;
  for (const [size, rank] of [[1, 0], [100_000, 0], [100_000, 99_999], [100_001, 100_000], [250_003, 0], [250_003, 99_999], [250_003, 100_000], [250_003, 250_002]]) {
    const calls = [];
    const search = async (tag, lower, upper, offset = 0) => {
      assert.equal(tag, "音MAD");
      const begin = Math.max(0, Math.min(size, lower === undefined ? 0 : Math.ceil((lower - start) / step)));
      const end = Math.max(begin, Math.min(size, upper === undefined ? size : Math.ceil((upper - start) / step)));
      calls.push({ begin, end, offset });
      assert.ok(offset >= 0 && offset <= 100_000);
      return result(end - begin, `sm${end - offset}`);
    };
    const video = await chooseVideo("音MAD", search, () => rank);
    const last = calls.at(-1);
    assert.ok(last.begin <= rank && rank < last.end);
    assert.equal(last.offset, rank - last.begin);
    assert.equal(video.url, `https://nico.ms/sm${last.end - last.offset}`);
    assert.ok(calls.length <= 42);
    if (size <= 100_000) assert.equal(calls.length, 2);
  }
});

test("API応答時間以上の待機を、別タグ・再起動後も引き継ぐ", async () => {
  const saved = storage();
  const f = fixture();
  const client = new NicoApiClient(saved, f.services);
  await client.initialize();
  await client.search("音 MAD OR タグ");
  await client.search("別のタグ");
  const restarted = new NicoApiClient(saved, f.services);
  await restarted.initialize();
  await restarted.search("三つ目");
  assert.deepEqual(f.sleeps, [1500 + PACING_MARGIN_MS, 1500 + PACING_MARGIN_MS]);
  assert.equal(f.calls[1].started - (f.calls[0].started + 1500), 1500 + PACING_MARGIN_MS);
  assert.equal(f.calls[0].url.searchParams.get("q"), '"音 MAD OR タグ"');
  assert.equal(f.calls[0].url.searchParams.get("targets"), "tagsExact");
  assert.equal(f.calls[0].options.headers["User-Agent"], "RandomNicoVideo/2.0");
});

test("速い応答は1秒未満で次へ進み、応答時間と余裕分は待つ", async () => {
  const f = fixture({ duration: 10 });
  const client = new NicoApiClient(storage(), f.services);
  await client.initialize();
  await client.search("a");
  await client.search("b");
  assert.deepEqual(f.sleeps, [10 + PACING_MARGIN_MS]);
  assert.ok(f.calls[1].started - f.calls[0].started < 1000);
});

for (const status of [503, 429]) {
  test(`${status}後は最低5分間、別タグ・再起動・連打でもAPIを再呼び出ししない`, async () => {
    const saved = storage();
    const f = fixture({ duration: 10, response: (n) => n === 1 ? new Response("busy", { status }) : Response.json(result()) });
    const client = new NicoApiClient(saved, f.services);
    await client.initialize();
    await assert.rejects(client.search("a"), (e) => e.status === 503 && e.retryAfter === 300);
    const finished = f.clock.time;
    const restarted = new NicoApiClient(saved, f.services);
    await restarted.initialize();
    for (let i = 0; i < 5; i++) await assert.rejects(restarted.search("another"), (e) => e.status === 503);
    f.clock.time = finished + BACKOFF_MS - 1;
    await assert.rejects(restarted.search("b"));
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.sleeps, []);
    f.clock.time++;
    await restarted.search("b");
    assert.equal(f.calls.length, 2);
  });
}

test("Retry-Afterが5分より長い場合は長い方を守る", async () => {
  const f = fixture({ response: () => new Response("busy", { status: 503, headers: { "Retry-After": "600" } }) });
  const client = new NicoApiClient(storage(), f.services);
  await client.initialize();
  await assert.rejects(client.search("a"), (e) => e.retryAfter === 600);
  f.clock.time += BACKOFF_MS;
  await assert.rejects(client.search("b"), (e) => e.retryAfter === 300);
  assert.equal(f.calls.length, 1);
});

test("通信障害でも休止し、エラーを自動再試行しない", async () => {
  const f = fixture();
  f.services.fetch = async () => { f.calls.push("network"); throw new Error("network failure"); };
  const client = new NicoApiClient(storage(), f.services);
  await client.initialize();
  await assert.rejects(client.search("a"), (e) => e.retryAfter >= 300);
  await assert.rejects(client.search("b"));
  assert.equal(f.calls.length, 1);
});

test("HTTPが200でもAPI本文が503なら休止する", async () => {
  const f = fixture({ response: () => Response.json({ meta: { status: 503 } }) });
  const client = new NicoApiClient(storage(), f.services);
  await client.initialize();
  await assert.rejects(client.search("a"), (e) => e.retryAfter >= 300);
  await assert.rejects(client.search("b"));
  assert.equal(f.calls.length, 1);
});

test("応答後の状態保存に失敗しても、再起動後に休止を飛ばさない", async () => {
  const saved = storage();
  const write = saved.put.bind(saved);
  let writes = 0;
  saved.put = async (...args) => { if (++writes === 2) throw new Error("storage failed"); await write(...args); };
  const f = fixture({ response: () => new Response("busy", { status: 503 }) });
  const client = new NicoApiClient(saved, f.services);
  await client.initialize();
  await assert.rejects(client.search("a"));
  const restarted = new NicoApiClient(saved, f.services);
  await restarted.initialize();
  await assert.rejects(restarted.search("b"), (e) => e.retryAfter >= 300);
  assert.equal(f.calls.length, 1);
});

test("API呼び出し中に停止した状態は、再起動時から安全側に休止する", async () => {
  const saved = storage();
  await saved.put("nico-api-schedule", { nextAllowedAt: 1, cooldownUntil: 1, recovering: true });
  const f = fixture();
  const client = new NicoApiClient(saved, f.services);
  await client.initialize();
  await assert.rejects(client.search("a"), (e) => e.retryAfter >= (TIMEOUT_MS + BACKOFF_MS) / 1000);
  assert.equal(f.calls.length, 0);
  assert.equal((await saved.get("nico-api-schedule")).recovering, undefined);
});

test("待機状態を保存できなければAPIを呼ばない", async () => {
  const f = fixture();
  const saved = { get: async () => undefined, put: async () => { throw new Error("storage unavailable"); } };
  const client = new NicoApiClient(saved, f.services);
  await client.initialize();
  await assert.rejects(client.search("a"));
  assert.equal(f.calls.length, 0);
});

test("同時利用を拒否し、同時にAPI接続しない", async () => {
  let release;
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  const pending = new Promise((resolve) => { release = resolve; });
  const f = fixture({ duration: 10 });
  const transport = f.services.fetch;
  let calls = 0;
  f.services.fetch = async (...args) => {
    if (++calls === 1) { started(); await pending; }
    return transport(...args);
  };
  const coordinator = new NicoApiCoordinator(state(), {}, f.services);
  const first = coordinator.fetch(request());
  await entered;
  const concurrent = await coordinator.fetch(request("another"));
  assert.equal(concurrent.status, 429);
  assert.equal(concurrent.headers.get("Retry-After"), "5");
  assert.match(await concurrent.text(), /非公式・非営利/);
  const skipped = await coordinator.fetch(prefetchRequest("background"));
  assert.equal(skipped.status, 204);
  assert.equal(calls, 1);
  release();
  const response = await first;
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /http-equiv="refresh" content="3;url=https:\/\/nico.ms\/sm9"/);
  assert.match(body, /自己の責任で制作・運営/);
  assert.equal(calls, 3);
});

test("通常の抽選が来たら先読みを次のAPI呼び出し前に譲る", async () => {
  const f = fixture({ duration: 10 });
  const coordinator = new NicoApiCoordinator(state(), {}, f.services);
  await coordinator.fetch(request("front", true));
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const transport = f.services.fetch;
  f.services.fetch = async (...args) => {
    if (new URL(args[0]).searchParams.get("q") === '"back"') { entered(); await gate; }
    return transport(...args);
  };
  // クライアントは作成時にトランスポートを保持するため、ここで置き換えます。
  coordinator.client.transport = f.services.fetch;
  const background = coordinator.fetch(prefetchRequest("back"));
  await started;
  const foreground = coordinator.fetch(request("front", true));
  release();
  assert.equal((await background).status, 204);
  assert.equal((await foreground).status, 200);
  const back = f.calls.filter((call) => call.url.searchParams.get("q") === '"back"');
  assert.equal(back.length, 1, "先読みの動画取得へ進む前に通常の抽選へ譲ります。");
  assert.equal(f.calls.length, 5);
});

test("API間隔の待機中に通常の抽選が来ても、先読みのAPI接続を見送る", async () => {
  const f = fixture({ duration: 10 });
  const coordinator = new NicoApiCoordinator(state(), {}, f.services);
  await coordinator.fetch(request("front", true));
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  coordinator.client.sleep = async (ms) => { entered(); await gate; f.clock.time += ms; };
  const background = coordinator.fetch(prefetchRequest("front"));
  await started;
  const foreground = coordinator.fetch(request("front", true));
  release();
  assert.equal((await background).status, 204);
  assert.equal((await foreground).status, 200);
  assert.equal(f.calls.length, 4, "間隔の待機後に行うのは通常の抽選のAPI接続だけです。");
});

test("各画面に運営責任を表示し、入力をHTMLとして実行させない", async () => {
  for (const path of ["/", "/about", "/missing"]) {
    const response = await worker.fetch(new Request("https://example.workers.dev" + path));
    assert.match(await response.text(), /自己の責任で制作・運営/);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
  }
  const f = fixture({ duration: 10 });
  const coordinator = new NicoApiCoordinator(state(), {}, f.services);
  const response = await coordinator.fetch(request("<svg/onload=alert(1)>"));
  const body = await response.text();
  assert.ok(!body.includes("<svg"));
  assert.match(body, /&lt;svg/);
  for (const tag of ['"', "\\", " ", "\n", "a".repeat(201)]) assert.equal(validTag(tag), false);
});

test("ルートのフォームはプレビューを要求し、ブラウザー用スクリプトを配信する", async () => {
  const response = await worker.fetch(new Request("https://example.workers.dev/"));
  const body = await response.text();
  assert.match(body, /name="preview" value="1"/);
  assert.match(body, /id="draw-result"/);
  assert.match(body, /src="\/draw.js" defer/);
  assert.doesNotMatch(body, /http-equiv="refresh"/);
  const policy = response.headers.get("Content-Security-Policy");
  assert.match(policy, /script-src 'self'/);
  assert.match(policy, /connect-src 'self'/);
  assert.match(policy, /img-src https:\/\/\*\.nimg.jp/);
  const script = await worker.fetch(new Request("https://example.workers.dev/draw.js"));
  assert.match(script.headers.get("Content-Type"), /text\/javascript/);
  assert.equal(await script.text(), DRAW_SCRIPT);
  new Script(DRAW_SCRIPT);
});

test("プレビューに動画情報と再抽選フォームを表示し、自動転送しない", async () => {
  const f = fixture({ duration: 10, response: () => Response.json({
    meta: { status: 200, totalCount: 1 },
    data: [{ contentId: "sm9", title: "テスト <動画> & タイトル", thumbnailUrl: "https://nicovideo.cdn.nimg.jp/thumbnails/9/9",
      startTime: "2007-03-06T00:33:00+09:00", lengthSeconds: 3661, viewCounter: 123456, commentCounter: 2345, mylistCounter: 123, likeCounter: 0 }],
  }) });
  const coordinator = new NicoApiCoordinator(state(), {}, f.services);
  const env = { NICO_API_GATE: { idFromName: (name) => name, get: () => coordinator } };
  for (let i = 0; i < 2; i++) {
    const response = await worker.fetch(request("音MAD", true), env);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.doesNotMatch(body, /http-equiv="refresh"/);
    assert.match(body, /class="video-card" href="https:\/\/nico.ms\/sm9"/);
    assert.match(body, /テスト &lt;動画&gt; &amp; タイトル/);
    assert.match(body, /<img src="https:\/\/nicovideo.cdn.nimg.jp\/thumbnails\/9\/9"/);
    assert.match(body, /123,456/);
    assert.match(body, /2,345/);
    assert.match(body, /<dt>いいね<\/dt><dd>0<\/dd>/);
    assert.match(body, /1:01:01/);
    assert.match(body, /2007\/3\/6 0:33:00/);
    assert.match(body, /name="tag" value="音MAD"/);
    assert.match(body, /もう一度抽選する/);
  }
  assert.equal(f.calls.length, 4, "初回は更新確認と検索2回、次回は動画取得1回です。");
  assert.equal(f.calls[1].url.searchParams.get("fields"), "contentId,startTime");
  assert.ok(f.calls[2].url.searchParams.get("fields").includes("thumbnailUrl"));
  assert.deepEqual(f.sleeps, [10 + PACING_MARGIN_MS, 10 + PACING_MARGIN_MS, 10 + PACING_MARGIN_MS]);
});

test("欠けた動画情報には代替表示を使い、不正な画像URL・HTMLを出力しない", async () => {
  for (const thumbnailUrl of [undefined, "javascript:alert(1)", "https://nicovideo.jp.evil.example/image", "data:image/svg+xml,<svg onload=alert(1)>"]) {
    const f = fixture({ response: () => Response.json({ meta: { status: 200, totalCount: 1 }, data: [{ contentId: "sm9", title: '<img src=x onerror="alert(1)">', thumbnailUrl, viewCounter: -1 }] }) });
    const response = await new NicoApiCoordinator(state(), {}, f.services).fetch(request("<タグ>", true));
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.match(body, /サムネイルなし/);
    assert.match(body, /長さ不明/);
    assert.match(body, /投稿日時不明/);
    assert.match(body, /<dt>再生数<\/dt><dd>—<\/dd>/);
    assert.match(body, /&lt;タグ&gt;/);
    assert.match(body, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
    assert.doesNotMatch(body, /<img /);
  }
});

test("プレビューの対象なし・休止・入力不正・共有管理エラーもフォーム内で表示できる", async () => {
  const empty = fixture({ response: () => Response.json(result(0)) });
  const down = fixture({ response: () => new Response("busy", { status: 503 }) });
  const responses = [
    await new NicoApiCoordinator(state(), {}, empty.services).fetch(request("なし", true)),
    await new NicoApiCoordinator(state(), {}, down.services).fetch(request("休止", true)),
    await worker.fetch(request('"', true)),
    await worker.fetch(request("未設定", true)),
    await worker.fetch(request("接続失敗", true), { NICO_API_GATE: { idFromName: () => { throw new Error("unavailable"); } } }),
  ];
  assert.deepEqual(responses.map((response) => response.status), [404, 503, 400, 503, 503]);
  for (const response of responses) {
    const body = await response.text();
    assert.match(body, /id="draw-form"/);
    assert.match(body, /id="draw-status"[^>]*>[^<]+<\/p>/);
    assert.match(body, /id="draw-result"/);
    assert.doesNotMatch(body, /http-equiv="refresh"/);
    if (response.headers.has("Retry-After")) assert.equal(body.match(/再試行までの目安/g).length, 1);
  }
  assert.equal(down.calls.length, 2);
});

test("共有管理が未設定なら、直接APIを呼ぶフォールバックをしない", async () => {
  const response = await worker.fetch(request());
  assert.equal(response.status, 503);
  assert.match(await response.text(), /未設定/);
  const ids = [];
  const env = { NICO_API_GATE: { idFromName: (name) => { ids.push(name); return name; }, get: () => ({ fetch: async () => new Response("ok") }) } };
  await worker.fetch(request("a"), env);
  await worker.fetch(request("b"), env);
  assert.deepEqual(ids, ["nico-api-global-v1", "nico-api-global-v1"]);
});

test("対象なし・件数不一致・不正な動画IDを安全に処理する", async () => {
  assert.equal(await chooseVideo("none", async () => result(0)), null);
  let calls = 0;
  await assert.rejects(chooseVideo("test", async () => result(++calls === 1 ? 250_003 : 0), () => 0), /一致/);
  await assert.rejects(chooseVideo("test", async () => result(1, "https://evil.example"), () => 0));
});

if (process.argv.includes("--live")) {
  test("公開済みWorker経由で動作確認（共有API制限を迂回しない）", async () => {
    const base = process.env.TEST_BASE_URL;
    assert.ok(base, "TEST_BASE_URLに公開済みWorkerのURLを指定してください。");
    const url = new URL(base);
    assert.equal(url.protocol, "https:");
    for (const tag of ["カレー", "音MAD"]) {
      url.pathname = "/";
      url.search = new URLSearchParams({ tag }).toString();
      const response = await fetch(url, { headers: { "User-Agent": "RandomNicoVideoVerification/2.0" } });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.match(body, /content="3;url=https:\/\/nico.ms\/[a-z]+\d+"/);
      assert.match(body, /自己の責任で制作・運営/);
      console.log(JSON.stringify({ tag, status: response.status, target: body.match(/content="3;url=([^"]+)"/)[1] }));
    }
  });
}
