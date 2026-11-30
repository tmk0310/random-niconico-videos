// 同一オリジンの外部スクリプトとして配信し、画面内の抽選結果だけを更新します。
export const DRAW_SCRIPT = String.raw`
const form = document.querySelector("#draw-form");
const button = form.querySelector("button");
const result = document.querySelector("#draw-result");
const status = document.querySelector("#draw-status");
let drawing = false;

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (drawing) return;
  const url = new URL(form.action);
  url.search = new URLSearchParams(new FormData(form)).toString();
  drawing = true;
  button.disabled = true;
  button.textContent = "抽選中…";
  result.setAttribute("aria-busy", "true");
  status.textContent = "動画を抽選しています。少しお待ちください。";
  try {
    const response = await fetch(url, { cache: "no-store" });
    const next = new DOMParser().parseFromString(await response.text(), "text/html");
    const nextStatus = next.querySelector("#draw-status");
    const nextResult = next.querySelector("#draw-result");
    if (!nextStatus || !nextResult) throw new Error("Unexpected response");
    if (response.ok) {
      result.replaceChildren(...Array.from(nextResult.childNodes, (node) => document.importNode(node, true)));
    }
    status.textContent = nextStatus.textContent;
  } catch {
    status.textContent = "抽選結果を取得できませんでした。時間をおいて、もう一度お試しください。";
  } finally {
    drawing = false;
    button.disabled = false;
    button.textContent = result.querySelector("a") ? "もう一度抽選する" : "ランダムに開く";
    result.setAttribute("aria-busy", "false");
  }
});
`;
