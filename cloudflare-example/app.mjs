// Cloudflare固有の入口から分離し、共有管理と画面を単体でも検証します。
import { NicoApiClient, ServiceError } from "./api-client.mjs";
import { validTag } from "./random.mjs";
import { DRAW_SCRIPT } from "./draw-client.mjs";
import { NicoDrawCache, PrefetchCancelled, VERSION_CHECK_MS } from "./draw-cache.mjs";

const NOTICE = "本サイトは個人の制作者が自己の責任で制作・運営する、非公式・非営利のサービスです。株式会社ドワンゴおよびニコニコ運営が提供するサービスではありません。";

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function page(title, content, { status = 200, target, retryAfter, showRetry = true } = {}) {
  const refresh = target ? `<meta http-equiv="refresh" content="3;url=${escapeHtml(target)}">` : "";
  const retry = retryAfter && showRetry ? `<p>再試行までの目安：${escapeHtml(retryAfter)}秒。自動では再試行しません。</p>` : "";
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'; img-src https://*.nimg.jp https://*.nicovideo.jp https://tn.smilevideo.jp; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  };
  if (retryAfter) headers["Retry-After"] = String(retryAfter);
  return new Response(`<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">${refresh}
<title>${escapeHtml(title)} | ニコニコ タグ抽選</title>
<style>
body{margin:0;font:1rem/1.8 system-ui,sans-serif;background:#f6f6f6;color:#222}
main{max-width:40rem;margin:2rem auto;padding:1.5rem;background:white;border-radius:12px}
input,button{font:inherit;padding:.5rem;max-width:100%;box-sizing:border-box}
button{cursor:pointer}button:disabled{cursor:wait;opacity:.6}a{color:#0756ab}
footer{margin-top:2rem;padding-top:1rem;border-top:1px solid #ddd;font-size:.9rem}code{overflow-wrap:anywhere}
#draw-form{display:flex;flex-wrap:wrap;align-items:end;gap:.75rem}
#draw-form label{flex:1;min-width:0}#draw-form input[name=tag]{display:block;width:100%}
#draw-form button{border:0;border-radius:6px;background:#0756ab;color:white;padding:.6rem 1rem}
#draw-status{color:#555}#draw-result[aria-busy=true]{opacity:.65}
.video-card{display:block;overflow:hidden;border:1px solid #ddd;border-radius:10px;color:inherit;text-decoration:none;transition:border-color .15s,box-shadow .15s}
.video-card:hover{border-color:#0756ab;box-shadow:0 2px 10px #0001}
.video-card:focus-visible{outline:3px solid #0756ab;outline-offset:3px}
.video-thumbnail{position:relative;aspect-ratio:16/9;display:grid;place-items:center;background:#eee;color:#666}
.video-thumbnail img{display:block;width:100%;height:100%;object-fit:contain;position:absolute;inset:0}
.video-duration{position:absolute;right:.6rem;bottom:.6rem;padding:0 .4rem;border-radius:4px;background:#000c;color:white;font-variant-numeric:tabular-nums}
.video-info{padding:1rem}.video-info h2{font-size:1.2rem;line-height:1.5;margin:0 0 .75rem;overflow-wrap:anywhere}
.video-meta{font-size:.85rem;color:#666;margin:.5rem 0}
.video-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.75rem;margin:.75rem 0}
.video-stats dt{font-size:.8rem;color:#666}.video-stats dd{margin:0;font-weight:600;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.video-open{color:#0756ab;font-weight:600}
@media(max-width:480px){main{margin:.75rem;padding:1rem}h1{font-size:1.5rem}#draw-form button{width:100%}.video-stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
</style>
</head><body><main><h1>${escapeHtml(title)}</h1>${content}${retry}
<footer><p>${NOTICE}</p><p>広告・課金・アフィリエイトによる収益化は行っていません。</p>
<p><a href="/about">運営・利用案内</a> · <a href="/">タグの入力画面</a></p></footer></main></body></html>`, { status, headers });
}

function errorPage(error, { preview = false, tag = "" } = {}) {
  if (preview) {
    const message = error instanceof ServiceError ? error.message : "検索の待機状態を確認できないため、APIへのアクセスを停止しています。時間をおいてお試しください。";
    return inputPage({ tag, message, status: error instanceof ServiceError ? error.status : 503, retryAfter: error instanceof ServiceError ? error.retryAfter : 300 });
  }
  if (error instanceof ServiceError) return page("抽選を一時停止しています", `<p>${escapeHtml(error.message)}</p>`, { status: error.status, retryAfter: error.retryAfter });
  return page("抽選を一時停止しています", "<p>検索の待機状態を確認できないため、APIへのアクセスを停止しています。時間をおいてお試しください。</p>", { status: 503, retryAfter: 300 });
}

function thumbnailUrl(value) {
  try {
    const url = new URL(value);
    const trustedHost = /(^|\.)(nimg\.jp|nicovideo\.jp)$/.test(url.hostname) || url.hostname === "tn.smilevideo.jp";
    if (!["https:", "http:"].includes(url.protocol) || !trustedHost) return null;
    url.protocol = "https:";
    return url.href;
  } catch {
    return null;
  }
}

function videoCard(tag, video) {
  const thumbnail = thumbnailUrl(video.thumbnailUrl);
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString("ja-JP") : "—";
  const seconds = video.lengthSeconds;
  const duration = Number.isSafeInteger(seconds) && seconds >= 0
    ? (seconds >= 3600 ? `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}` : String(Math.floor(seconds / 60))) + `:${String(seconds % 60).padStart(2, "0")}`
    : "長さ不明";
  const date = typeof video.startTime === "string" ? new Date(video.startTime) : null;
  const posted = date && Number.isFinite(date.getTime())
    ? `<time datetime="${escapeHtml(date.toISOString())}">${escapeHtml(date.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }))} 投稿</time>` : "投稿日時不明";
  return `<p>「${escapeHtml(tag)}」から選ばれた動画</p>
<a class="video-card" href="${escapeHtml(video.url)}" rel="noreferrer">
<div class="video-thumbnail">${thumbnail ? `<img src="${escapeHtml(thumbnail)}" alt="動画のサムネイル" referrerpolicy="no-referrer">` : "サムネイルなし"}<span class="video-duration">${duration}</span></div>
<div class="video-info"><h2>${escapeHtml(video.title || video.contentId)}</h2>
<p class="video-meta">${posted} · ${escapeHtml(video.contentId)}</p>
<dl class="video-stats"><div><dt>再生数</dt><dd>${count(video.viewCounter)}</dd></div><div><dt>コメント</dt><dd>${count(video.commentCounter)}</dd></div><div><dt>マイリスト</dt><dd>${count(video.mylistCounter)}</dd></div><div><dt>いいね</dt><dd>${count(video.likeCounter)}</dd></div></dl>
<span class="video-open">ニコニコで動画を開く →</span></div></a>`;
}

function inputPage({ tag = "", video, message = "", status = 200, retryAfter } = {}) {
  const retry = retryAfter ? ` 再試行までの目安：${retryAfter}秒。自動では再試行しません。` : "";
  return page("ニコニコ タグ抽選", `<form id="draw-form" method="get" action="/"><input type="hidden" name="preview" value="1"><label>タグ名 <input name="tag" value="${escapeHtml(tag)}" maxlength="200" required></label> <button>${video ? "もう一度抽選する" : "ランダムに開く"}</button></form>
<p>候補を見て、気になる動画を開きましょう。同じタグでもう一度抽選できます。</p>
<p id="draw-status" role="status" aria-live="polite" aria-atomic="true">${escapeHtml(message || (video ? "動画が決まりました。カードを押すと動画を開きます。" : ""))}${escapeHtml(retry)}</p>
<section id="draw-result" aria-label="抽選結果" aria-busy="false">${video ? videoCard(tag, video) : ""}</section>
<script src="/draw.js" defer></script>
<p>共有する入口は、このサイトのURLに <code>?tag=タグ名</code> を付けたURLです。Xに投稿するときは、タグ名をURLエンコードしてください。</p>
<p>検索インデックス内の動画から抽選します。再生数などは検索インデックス時点の値です。直近の投稿・タグ変更には反映の遅れがあります。</p>
<p>API保護のため抽選は順番に行い、同時利用時はお待ちいただく場合があります。</p>`, { status, retryAfter, showRetry: false });
}

// 全利用者・タグ・地域をまたいでAPIの待機時間と障害時の状態を共有します。
export class NicoApiCoordinator {
  constructor(state, env, services = {}) {
    this.client = new NicoApiClient(state.storage, services);
    this.cache = new NicoDrawCache(state.storage, this.client, services);
    this.active = null;
    this.waitingForeground = 0;
    this.ready = state.blockConcurrencyWhile(async () => {
      await this.client.initialize();
      await this.cache.initialize();
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const tag = url.searchParams.get("tag");
    const preview = url.searchParams.get("preview") === "1";
    const prefetch = preview && url.searchParams.get("prefetch") === "1";
    const options = { preview, tag };
    if (request.method !== "GET" || !validTag(tag)) return page("入力内容を確認してください", "<p>有効なタグ名を指定してください。</p>", { status: 400 });
    await this.ready;
    const skipped = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    if (prefetch && (this.active || this.waitingForeground)) return skipped();
    if (!prefetch && this.active?.prefetch) {
      this.waitingForeground++;
      try { await this.active.done; } finally { this.waitingForeground--; }
    }
    if (this.active) return errorPage(new ServiceError("現在ほかの抽選を処理しています。少し待ってから再度お試しください。", 429, 5), options);
    let finish;
    this.active = { prefetch, done: new Promise((resolve) => { finish = resolve; }) };
    try {
      const video = await this.cache.draw(tag, { shouldYield: () => prefetch && this.waitingForeground > 0 });
      if (!video) {
        const message = `「${tag}」タグに一致する動画がありません。`;
        return preview ? inputPage({ tag, message, status: 404 }) : page("動画が見つかりませんでした", `<p>${escapeHtml(message)}</p>`, { status: 404 });
      }
      if (preview) {
        const response = inputPage({ tag, video });
        response.headers.set("X-Nico-Snapshot", this.cache.version);
        response.headers.set("X-Nico-Cache-Expires", String(this.cache.checkedAt + VERSION_CHECK_MS));
        return response;
      }
      const target = video.url;
      return page("動画が決まりました", `<p>「${escapeHtml(tag)}」から動画を選びました。3秒後にニコニコへ移動します。</p>
<p><a href="${escapeHtml(target)}" rel="noreferrer">選ばれた動画を開く</a></p>`, { target });
    } catch (error) {
      if (error instanceof PrefetchCancelled) return skipped();
      return errorPage(error, options);
    } finally {
      this.active = null;
      finish();
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET") return page("利用できない操作です", "<p>GETでアクセスしてください。</p>", { status: 405 });
    if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
    if (url.pathname === "/draw.js") return new Response(DRAW_SCRIPT, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
    if (url.pathname === "/about") {
      return page("運営・利用案内", `<p>${NOTICE}</p>
<p>本サイトの提供および運営についての責任は、本サイトの制作者が負います。</p>
<p>このサービスは無料です。広告、課金、アフィリエイトによる収益化は行いません。ニコニコ検索APIを営利目的で利用することはできません。</p>
<p>公式の検索APIで動画を検索し、動画本体はニコニコのサイトで視聴します。削除・非公開になった動画など、再生できない場合があります。</p>
<p>APIの連続呼び出しには直前の応答時間に25ミリ秒を加えた間隔を設けています。ニコニコ検索APIが503・429を返した場合や通信障害後は最低5分間休止し、自動再試行しません。</p>
<p>APIの待機状態と、タグごとの検索件数・期間分割を保存します。データの切り替えは利用時に全体で30分間隔で確認します。次の動画を1件先読みし、ページを開いている間だけブラウザーのメモリーに保持します。本アプリでは利用者のIPアドレスや閲覧履歴を保存しません。ホスティング事業者側で処理されるアクセス情報は、<a href="https://www.cloudflare.com/privacypolicy/" rel="noreferrer">Cloudflareのプライバシーポリシー</a>を参照してください。</p>
<p><a href="https://site.nicovideo.jp/search-api-docs/snapshot.html" rel="noreferrer">ニコニコ検索APIの公式ガイド・利用規約</a></p>`);
    }
    if (url.pathname !== "/") return page("ページが見つかりません", "<p>入口のURLを開いてください。</p>", { status: 404 });
    const tag = url.searchParams.get("tag");
    const preview = url.searchParams.get("preview") === "1";
    const options = { preview, tag };
    if (tag === null || tag === "") return inputPage();
    if (!validTag(tag)) {
      const message = "200文字以内で指定してください。引用符・バックスラッシュ・制御文字を含むタグには対応していません。";
      return preview ? inputPage({ tag, message, status: 400 }) : page("タグ名を確認してください", `<p>${message}</p>`, { status: 400 });
    }
    if (!env?.NICO_API_GATE) return errorPage(new ServiceError("検索の共有管理が未設定のため、APIへのアクセスを停止しています。"), options);
    try {
      const id = env.NICO_API_GATE.idFromName("nico-api-global-v1");
      return await env.NICO_API_GATE.get(id).fetch(request);
    } catch {
      return errorPage(new ServiceError("検索の共有管理に接続できないため、APIへのアクセスを停止しています。", 503, 300), options);
    }
  },
};
