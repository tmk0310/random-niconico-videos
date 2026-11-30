// 同一オリジンで配信します。先読みはページのメモリー内に次の1件だけ保持します。
export const DRAW_SCRIPT = String.raw`
const form = document.querySelector("#draw-form");
const input = form.querySelector("input[name=tag]");
const button = form.querySelector("button");
const result = document.querySelector("#draw-result");
const status = document.querySelector("#draw-status");
let drawing = false;
let generation = 0;
let prepared = null;
let pending = null;
let retryUntil = 0;
let retryMessage = "";
const networkMessage = "抽選結果を取得できませんでした。時間をおいて、もう一度お試しください。";

async function load(tag, prefetch, signal) {
  const url = new URL(form.action);
  url.search = new URLSearchParams({ tag, preview: "1", ...(prefetch ? { prefetch: "1" } : {}) }).toString();
  const response = await fetch(url, { cache: "no-store", signal });
  if (response.status === 204) return null;
  const next = new DOMParser().parseFromString(await response.text(), "text/html");
  const nextStatus = next.querySelector("#draw-status");
  const nextResult = next.querySelector("#draw-result");
  if (!nextStatus || !nextResult) throw new Error("Unexpected response");
  if (!response.ok) {
    const seconds = Number(response.headers.get("Retry-After"));
    if (seconds > 0) {
      retryUntil = Math.max(retryUntil, Date.now() + seconds * 1000);
      retryMessage = nextStatus.textContent;
    }
  }
  return { ok: response.ok, result: nextResult, message: nextStatus.textContent, tag,
    expiresAt: Number(response.headers.get("X-Nico-Cache-Expires")) || Date.now() };
}

function prepareNext(tag, current) {
  if (pending || retryUntil > Date.now() || document.visibilityState !== "visible") return;
  const controller = new AbortController();
  const task = { tag, generation: current, controller, promise: null };
  pending = task;
  task.promise = load(tag, true, controller.signal)
    .then((candidate) => {
      if (generation === current && candidate?.ok && candidate.expiresAt > Date.now()) prepared = candidate;
      return candidate;
    })
    .catch((error) => error.name === "AbortError" ? null : { ok: false, message: networkMessage })
    .finally(() => { if (pending === task) pending = null; });
}

input.addEventListener("input", () => {
  generation++;
  prepared = null;
  pending?.controller.abort();
  pending = null;
  status.textContent = "";
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (drawing) return;
  const tag = input.value;
  const current = generation;
  drawing = true;
  button.disabled = true;
  button.textContent = "抽選中…";
  result.setAttribute("aria-busy", "true");
  status.textContent = "動画を抽選しています。少しお待ちください。";
  try {
    let candidate = prepared?.tag === tag && prepared.expiresAt > Date.now() ? prepared : null;
    prepared = null;
    if (!candidate && pending?.tag === tag && pending.generation === current) {
      candidate = await pending.promise;
      prepared = null;
      if (candidate?.ok && candidate.expiresAt <= Date.now()) candidate = null;
    }
    if (!candidate) {
      if (retryUntil > Date.now()) { status.textContent = retryMessage; return; }
      candidate = await load(tag, false);
    }
    if (generation !== current) return;
    if (!candidate) throw new Error("Unexpected response");
    if (candidate.ok) {
      result.replaceChildren(...Array.from(candidate.result.childNodes, (node) => document.importNode(node, true)));
      prepareNext(tag, current);
    }
    status.textContent = candidate.message;
  } catch {
    if (generation === current) status.textContent = networkMessage;
  } finally {
    drawing = false;
    button.disabled = false;
    button.textContent = result.querySelector("a") ? "もう一度抽選する" : "ランダムに開く";
    result.setAttribute("aria-busy", "false");
  }
});
`;
