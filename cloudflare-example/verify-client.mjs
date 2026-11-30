import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { DRAW_SCRIPT } from "./draw-client.mjs";

// DOMの描画・HTMLの安全性はサーバーテストで検証し、ここでは操作と通信の順序を検証します。
function browser() {
  const listeners = {};
  const input = { value: "音MAD", addEventListener: (type, fn) => { listeners[type] = fn; } };
  const button = {};
  const result = { childNodes: [], setAttribute() {}, querySelector: () => result.childNodes[0], replaceChildren: (...nodes) => { result.childNodes = nodes; } };
  const status = { textContent: "" };
  const form = { action: "https://example.workers.dev/", querySelector: (selector) => selector === "button" ? button : input, addEventListener: (type, fn) => { listeners[type] = fn; } };
  const document = { visibilityState: "visible", importNode: (node) => structuredClone(node), querySelector: (selector) => ({ "#draw-form": form, "#draw-result": result, "#draw-status": status })[selector] };
  const clock = { time: 1_000_000 };
  const calls = [];
  class ClockDate extends Date { static now() { return clock.time; } }
  class DOMParser {
    parseFromString(text) {
      const data = JSON.parse(text);
      return { querySelector: (selector) => selector === "#draw-status" ? { textContent: data.message } : { childNodes: [{ title: data.title }] } };
    }
  }
  runInNewContext(DRAW_SCRIPT, {
    document, DOMParser, Date: ClockDate, URL, URLSearchParams, AbortController,
    fetch: (url, options) => new Promise((resolve, reject) => { calls.push({ url: new URL(url), options, resolve, reject }); }),
  });
  return {
    calls, clock, button, result, status, document,
    submit: () => listeners.submit({ preventDefault() {} }),
    changeTag: (tag) => { input.value = tag; listeners.input(); },
    respond(index, title, { status = 200, retryAfter, expiresAt = clock.time + 60_000 } = {}) {
      calls[index].resolve(Response.json({ title, message: status === 200 ? "動画が決まりました。" : "一時休止しています。" }, {
        status, headers: { "X-Nico-Cache-Expires": String(expiresAt), ...(retryAfter ? { "Retry-After": String(retryAfter) } : {}) },
      }));
    },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function firstDraw(f) {
  const draw = f.submit();
  f.respond(0, "first");
  await draw;
}

test("次の候補は1件だけ先読みし、準備済みなら再抽選時にすぐ表示する", async () => {
  const f = browser();
  await firstDraw(f);
  assert.equal(f.result.childNodes[0].title, "first");
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].url.searchParams.get("prefetch"), "1");
  f.respond(1, "second");
  await settle();
  assert.equal(f.calls.length, 2, "先読み完了から次々と取得し続けません。");
  await f.submit();
  assert.equal(f.result.childNodes[0].title, "second");
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].url.searchParams.get("prefetch"), "1", "再抽選では用意した候補を使い、次の候補だけ取得します。");
});

test("先読み中の再抽選と連打は同じ取得を待ち、候補を二重に消費しない", async () => {
  const f = browser();
  await firstDraw(f);
  const second = f.submit();
  await f.submit();
  assert.equal(f.calls.length, 2);
  assert.equal(f.button.disabled, true);
  f.respond(1, "second");
  await second;
  assert.equal(f.result.childNodes[0].title, "second");
  const third = f.submit();
  assert.equal(f.calls.length, 3);
  f.respond(2, "third");
  await third;
  assert.equal(f.result.childNodes[0].title, "third");
});

test("タグを変更したら先読みを中止し、古いタグの応答を表示しない", async () => {
  const f = browser();
  await firstDraw(f);
  f.changeTag("別タグ");
  assert.equal(f.calls[1].options.signal.aborted, true);
  f.respond(1, "old tag");
  await settle();
  const next = f.submit();
  assert.equal(f.calls[2].url.searchParams.get("tag"), "別タグ");
  assert.equal(f.calls[2].url.searchParams.has("prefetch"), false);
  f.respond(2, "new tag");
  await next;
  assert.equal(f.result.childNodes[0].title, "new tag");
});

test("更新確認の期限を過ぎた先読みは破棄して通常の抽選を行う", async () => {
  const f = browser();
  await firstDraw(f);
  f.respond(1, "expired", { expiresAt: f.clock.time + 1000 });
  await settle();
  f.clock.time += 2000;
  const next = f.submit();
  assert.equal(f.calls[2].url.searchParams.has("prefetch"), false);
  f.respond(2, "fresh");
  await next;
  assert.equal(f.result.childNodes[0].title, "fresh");
});

test("先読みが503なら自動再試行せず、休止中のクリックでもAPIを呼ばない", async () => {
  const f = browser();
  await firstDraw(f);
  f.respond(1, "", { status: 503, retryAfter: 300 });
  await settle();
  await f.submit();
  assert.equal(f.calls.length, 2);
  assert.equal(f.result.childNodes[0].title, "first");
  assert.match(f.status.textContent, /一時休止/);
  f.clock.time += 300_000;
  const next = f.submit();
  f.respond(2, "recovered");
  await next;
  assert.equal(f.result.childNodes[0].title, "recovered");
});

test("ページが非表示のときは先読みを始めない", async () => {
  const f = browser();
  f.document.visibilityState = "hidden";
  await firstDraw(f);
  assert.equal(f.calls.length, 1);
});

test("先読みが混雑で見送られた場合は、次のクリックで通常の抽選を行う", async () => {
  const f = browser();
  await firstDraw(f);
  f.calls[1].resolve(new Response(null, { status: 204 }));
  await settle();
  assert.equal(f.calls.length, 2);
  const next = f.submit();
  assert.equal(f.calls[2].url.searchParams.has("prefetch"), false);
  f.respond(2, "next");
  await next;
  assert.equal(f.result.childNodes[0].title, "next");
});
