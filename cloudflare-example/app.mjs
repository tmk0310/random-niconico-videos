// Cloudflare固有の入口から分離し、共有管理と画面を単体でも検証します。
import { NicoApiClient, ServiceError } from "./api-client.mjs";
import { chooseVideo, validTag } from "./random.mjs";

const NOTICE = "本サイトは個人の制作者が自己の責任で制作・運営する、非公式・非営利のサービスです。株式会社ドワンゴおよびニコニコ運営が提供するサービスではありません。";

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function page(title, content, { status = 200, target, retryAfter } = {}) {
  const refresh = target ? `<meta http-equiv="refresh" content="3;url=${escapeHtml(target)}">` : "";
  const retry = retryAfter ? `<p>再試行までの目安：${escapeHtml(retryAfter)}秒。自動では再試行しません。</p>` : "";
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  };
  if (retryAfter) headers["Retry-After"] = String(retryAfter);
  return new Response(`<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">${refresh}
<title>${escapeHtml(title)} | ニコニコ タグ抽選</title>
<style>body{margin:0;font:1rem/1.8 system-ui,sans-serif;background:#f6f6f6;color:#222}main{max-width:40rem;margin:2rem auto;padding:1.5rem;background:white;border-radius:12px}input,button{font:inherit;padding:.5rem;max-width:100%;box-sizing:border-box}button{cursor:pointer}a{color:#0756ab}footer{margin-top:2rem;padding-top:1rem;border-top:1px solid #ddd;font-size:.9rem}code{overflow-wrap:anywhere}</style>
</head><body><main><h1>${escapeHtml(title)}</h1>${content}${retry}
<footer><p>${NOTICE}</p><p>広告・課金・アフィリエイトによる収益化は行っていません。</p>
<p><a href="/about">運営・利用案内</a> · <a href="/">タグの入力画面</a></p></footer></main></body></html>`, { status, headers });
}

function errorPage(error) {
  if (error instanceof ServiceError) return page("抽選を一時停止しています", `<p>${escapeHtml(error.message)}</p>`, { status: error.status, retryAfter: error.retryAfter });
  return page("抽選を一時停止しています", "<p>検索の待機状態を確認できないため、APIへのアクセスを停止しています。時間をおいてお試しください。</p>", { status: 503, retryAfter: 300 });
}

function inputPage() {
  return page("ニコニコ タグ抽選", `<form method="get" action="/"><label>タグ名 <input name="tag" maxlength="200" required></label> <button>ランダムに開く</button></form>
<p>共有する入口は、このサイトのURLに <code>?tag=タグ名</code> を付けたURLです。Xに投稿するときは、タグ名をURLエンコードしてください。</p>
<p>検索インデックス内の動画から抽選します。直近の投稿・タグ変更には反映の遅れがあります。</p>
<p>API保護のため抽選は順番に行い、同時利用時はお待ちいただく場合があります。</p>`);
}

// 全利用者・タグ・地域をまたいでAPIの待機時間と障害時の状態を共有します。
export class NicoApiCoordinator {
  constructor(state, env, services = {}) {
    this.client = new NicoApiClient(state.storage, services);
    this.busy = false;
    this.ready = state.blockConcurrencyWhile(() => this.client.initialize());
  }

  async fetch(request) {
    const tag = new URL(request.url).searchParams.get("tag");
    if (request.method !== "GET" || !validTag(tag)) return page("入力内容を確認してください", "<p>有効なタグ名を指定してください。</p>", { status: 400 });
    await this.ready;
    if (this.busy) return errorPage(new ServiceError("現在ほかの抽選を処理しています。少し待ってから再度お試しください。", 429, 5));
    this.busy = true;
    try {
      const target = await chooseVideo(tag, this.client.search.bind(this.client));
      if (!target) return page("動画が見つかりませんでした", `<p>「${escapeHtml(tag)}」タグに一致する動画がありません。</p>`, { status: 404 });
      return page("動画が決まりました", `<p>「${escapeHtml(tag)}」から動画を選びました。3秒後にニコニコへ移動します。</p>
<p><a href="${escapeHtml(target)}" rel="noreferrer">選ばれた動画を開く</a></p>`, { target });
    } catch (error) {
      return errorPage(error);
    } finally {
      this.busy = false;
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET") return page("利用できない操作です", "<p>GETでアクセスしてください。</p>", { status: 405 });
    if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
    if (url.pathname === "/about") {
      return page("運営・利用案内", `<p>${NOTICE}</p>
<p>本サイトの提供および運営についての責任は、本サイトの制作者が負います。</p>
<p>このサービスは無料です。広告、課金、アフィリエイトによる収益化は行いません。ニコニコ検索APIを営利目的で利用することはできません。</p>
<p>公式の検索APIで動画を検索し、動画本体はニコニコのサイトで視聴します。削除・非公開になった動画など、再生できない場合があります。</p>
<p>APIの連続呼び出しには直前の応答時間以上（最低1秒）の間隔を設けています。ニコニコ検索APIが503・429を返した場合や通信障害後は最低5分間休止し、自動再試行しません。</p>
<p>APIの待機状態のみを保存します。本アプリでは利用者のIPアドレスや閲覧履歴を保存しません。ホスティング事業者側で処理されるアクセス情報は、<a href="https://www.cloudflare.com/privacypolicy/" rel="noreferrer">Cloudflareのプライバシーポリシー</a>を参照してください。</p>
<p><a href="https://site.nicovideo.jp/search-api-docs/snapshot.html" rel="noreferrer">ニコニコ検索APIの公式ガイド・利用規約</a></p>`);
    }
    if (url.pathname !== "/") return page("ページが見つかりません", "<p>入口のURLを開いてください。</p>", { status: 404 });
    const tag = url.searchParams.get("tag");
    if (tag === null || tag === "") return inputPage();
    if (!validTag(tag)) return page("タグ名を確認してください", "<p>200文字以内で指定してください。引用符・バックスラッシュ・制御文字を含むタグには対応していません。</p>", { status: 400 });
    if (!env?.NICO_API_GATE) return errorPage(new ServiceError("検索の共有管理が未設定のため、APIへのアクセスを停止しています。"));
    try {
      const id = env.NICO_API_GATE.idFromName("nico-api-global-v1");
      return await env.NICO_API_GATE.get(id).fetch(request);
    } catch {
      return errorPage(new ServiceError("検索の共有管理に接続できないため、APIへのアクセスを停止しています。", 503, 300));
    }
  },
};
