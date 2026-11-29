// ローカル確認: node cloudflare-example/verify.mjs
// 実APIの確認: node cloudflare-example/verify.mjs --live
import assert from "node:assert/strict";
import worker from "./worker.mjs";

const originalFetch = globalThis.fetch;
const originalRandom = crypto.getRandomValues;
const start = Date.UTC(2007, 0, 1);
const step = 30 * 60 * 1000;

async function checkRank(size, rank) {
  const calls = [];
  crypto.getRandomValues = (array) => { array[0] = rank; return array; };
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    assert.equal(url.searchParams.get("q"), '"音 MAD OR タグ"');
    assert.equal(url.searchParams.get("targets"), "tagsExact");
    assert.equal(options.headers["User-Agent"], "RandomNicoVideo/1.0");
    const lower = url.searchParams.get("filters[startTime][gte]");
    const upper = url.searchParams.get("filters[startTime][lt]");
    const begin = Math.max(0, Math.min(size, lower ? Math.ceil((Date.parse(lower) - start) / step) : 0));
    const end = Math.max(begin, Math.min(size, upper ? Math.ceil((Date.parse(upper) - start) / step) : size));
    const offset = Number(url.searchParams.get("_offset"));
    assert.ok(offset >= 0 && offset <= 100_000);
    calls.push({ begin, end, offset });
    const index = end - 1 - offset;
    return Response.json({
      meta: { status: 200, totalCount: end - begin },
      data: index >= begin ? [{ contentId: `sm${index + 1}`, startTime: new Date(start + step * index).toISOString() }] : [],
    });
  };
  const response = await worker.fetch(new Request("https://example.workers.dev/?tag=" + encodeURIComponent("音 MAD OR タグ")));
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const last = calls.at(-1);
  assert.ok(last.begin <= rank && rank < last.end);
  assert.equal(last.offset, rank - last.begin);
  assert.equal(response.headers.get("Location"), `https://nico.ms/sm${last.end - last.offset}`);
  assert.ok(calls.length <= 42);
  if (size <= 100_000) assert.equal(calls.length, 2);
}

try {
  for (const [size, rank] of [[1, 0], [100_000, 0], [100_000, 99_999], [100_001, 100_000], [250_003, 0], [250_003, 99_999], [250_003, 100_000], [250_003, 250_002]]) {
    await checkRank(size, rank);
  }
  crypto.getRandomValues = originalRandom;
  const page = await worker.fetch(new Request("https://example.workers.dev/"));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /name="tag"/);
  assert.equal((await worker.fetch(new Request("https://example.workers.dev/?tag=%22"))).status, 400);

  globalThis.fetch = async () => Response.json({ meta: { status: 200, totalCount: 0 }, data: [] });
  assert.equal((await worker.fetch(new Request("https://example.workers.dev/?tag=missing"))).status, 404);
  globalThis.fetch = async () => new Response("Unavailable", { status: 503 });
  assert.equal((await worker.fetch(new Request("https://example.workers.dev/?tag=test"))).status, 503);

  // 更新途中に件数が変わっても、一部の動画に偏ったフォールバックをしません。
  let changedCalls = 0;
  globalThis.fetch = async () => Response.json({
    meta: { status: 200, totalCount: ++changedCalls === 1 ? 250_003 : 0 },
    data: [],
  });
  assert.equal((await worker.fetch(new Request("https://example.workers.dev/?tag=test"))).status, 503);
  console.log("PASS: selection, partition boundaries, literal tag, redirects, and errors");
} finally {
  globalThis.fetch = originalFetch;
  crypto.getRandomValues = originalRandom;
}

if (process.argv.includes("--live")) {
  for (const tag of ["カレー", "音MAD"]) {
    let count = 0;
    let requests = 0;
    globalThis.fetch = async (...args) => {
      requests++;
      const response = await originalFetch(...args);
      if (requests === 1 && response.ok) count = (await response.clone().json()).meta.totalCount;
      return response;
    };
    const response = await worker.fetch(new Request("https://example.workers.dev/?tag=" + encodeURIComponent(tag)));
    console.log(JSON.stringify({ tag, count, requests, status: response.status, location: response.headers.get("Location"), error: response.status === 302 ? undefined : await response.text() }));
    assert.equal(response.status, 302);
  }
  globalThis.fetch = originalFetch;
}
