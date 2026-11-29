// Cloudflare Workers の編集画面に、このファイル全体を貼り付けて公開します。
// 共有する URL: https://<Worker名>.<サブドメイン>.workers.dev/?tag=音MAD
// 外部ライブラリ、APIキー、データベース、独自ドメインは不要です。

const API = "https://snapshot.search.nicovideo.jp/api/v2/snapshot/video/contents/search";
const MAX_COUNT = 100_000;
const MAX_SPLITS = 20;

// 32 bit の乱数から、剰余による偏りを避けて整数を選びます。
function randomIndex(count) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 2 ** 32) {
    throw new Error("抽選対象の件数を処理できません。");
  }
  const cutoff = 2 ** 32 - (2 ** 32 % count);
  const value = new Uint32Array(1);
  do {
    crypto.getRandomValues(value);
  } while (value[0] >= cutoff);
  return value[0] % count;
}

function reply(body, status = 200, type = "text/plain; charset=utf-8") {
  return new Response(body, {
    status,
    headers: { "Content-Type": type, "Cache-Control": "no-store" },
  });
}

function dateString(time) {
  return new Date(time).toISOString().replace(".000Z", "+00:00");
}

async function search(tag, lower, upper, offset = 0) {
  const params = new URLSearchParams({
    // 引用符で囲み、空白や OR などを検索演算子として扱わせません。
    q: `"${tag}"`,
    targets: "tagsExact",
    fields: "contentId,startTime",
    _sort: "-startTime",
    _limit: "1",
    _offset: String(offset),
    _context: "RandomNicoVideo",
  });
  if (lower !== undefined) params.set("filters[startTime][gte]", dateString(lower));
  if (upper !== undefined) params.set("filters[startTime][lt]", dateString(upper));

  const response = await fetch(`${API}?${params}`, {
    headers: { "User-Agent": "RandomNicoVideo/1.0" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`ニコニコ検索APIがエラーを返しました (${response.status})。`);
  const result = await response.json();
  if (result.meta?.status !== 200 || !Number.isSafeInteger(result.meta.totalCount)) {
    throw new Error("ニコニコ検索APIから正常な検索結果を取得できませんでした。");
  }
  return result;
}

async function chooseVideo(tag) {
  const initial = await search(tag);
  let count = initial.meta.totalCount;
  if (count === 0) return null;
  let rank = randomIndex(count);
  let lower;
  let upper;

  if (count > MAX_COUNT) {
    // 端の期間は無制限にし、古い投稿や未来の日時も切り捨てません。
    let leftEdge = Date.UTC(2006, 0, 1);
    let rightEdge = Math.ceil(Date.now() / 1000) * 1000 + 86_400_000;

    for (let split = 0; count > MAX_COUNT; split++) {
      if (split >= MAX_SPLITS || rightEdge - leftEdge < 2000) {
        throw new Error("投稿日時で十分に分割できませんでした。対象を切り捨てずに抽選を中止しました。");
      }
      const midpoint = Math.floor((leftEdge + (rightEdge - leftEdge) / 2) / 1000) * 1000;
      const older = await search(tag, lower, midpoint);
      const newer = await search(tag, midpoint, upper);
      const olderCount = older.meta.totalCount;
      const newerCount = newer.meta.totalCount;

      // 更新をまたいだ場合や投稿日時が欠けたデータがある場合に偏った抽選を防ぎます。
      if (olderCount + newerCount !== count) {
        throw new Error("検索件数が一致しませんでした。時間をおいて再度開いてください。");
      }
      if (rank < olderCount) {
        upper = midpoint;
        rightEdge = midpoint;
        count = olderCount;
      } else {
        rank -= olderCount;
        lower = midpoint;
        leftEdge = midpoint;
        count = newerCount;
      }
    }
  }

  const selected = await search(tag, lower, upper, rank);
  const id = selected.data?.[0]?.contentId;
  if (selected.meta.totalCount !== count || typeof id !== "string" || !/^[a-z]+\d+$/.test(id)) {
    throw new Error("抽選中に検索結果が変化しました。時間をおいて再度開いてください。");
  }
  return `https://nico.ms/${id}`;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "GET") return reply("GETでアクセスしてください。", 405);
    if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
    const tag = url.searchParams.get("tag");
    if (!tag) {
      return reply(`<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ニコニコ タグ抽選</title>
<main style="max-width:36rem;margin:3rem auto;padding:1rem;font:1rem/1.8 sans-serif">
<h1>ニコニコ タグ抽選</h1>
<form method="get" action="/"><label>タグ名 <input name="tag" required></label>
<button>ランダムに開く</button></form>
<p>共有する入口は、このサイトのURLに <code>?tag=タグ名</code> を付けたURLです。</p>
<p>検索インデックス内の動画から抽選します。直近の投稿・タグ変更には反映の遅れがあります。</p>
</main></html>`, 200, "text/html; charset=utf-8");
    }
    if (tag.length > 200 || /["\u0000-\u001f\u007f]/.test(tag)) {
      return reply("タグ名を確認してください。このサンプルでは引用符や制御文字を含むタグには対応していません。", 400);
    }
    try {
      const target = await chooseVideo(tag);
      if (!target) return reply("このタグに一致する動画が見つかりませんでした。", 404);
      // 恒久転送やキャッシュを使わず、開くたびに抽選します。
      return new Response(null, {
        status: 302,
        headers: { Location: target, "Cache-Control": "no-store" },
      });
    } catch (error) {
      const message = error.name === "TimeoutError" ? "検索がタイムアウトしました。" : error.message;
      return reply(`${message}\n時間をおいて入口のURLを再度開いてください。`, 503);
    }
  },
};
