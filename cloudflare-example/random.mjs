import { ServiceError } from "./api-client.mjs";

const MAX_COUNT = 100_000;
const MAX_SPLITS = 20;

export class SearchResultChanged extends ServiceError {}

export function validTag(tag) {
  return typeof tag === "string" && tag.trim().length > 0 && tag.length <= 200 && !/["\\\u0000-\u001f\u007f]/.test(tag);
}

export function randomIndex(count) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 2 ** 32) {
    throw new ServiceError("抽選対象の件数を処理できません。");
  }
  const cutoff = 2 ** 32 - (2 ** 32 % count);
  const value = new Uint32Array(1);
  do {
    crypto.getRandomValues(value);
  } while (value[0] >= cutoff);
  return value[0] % count;
}

export async function chooseVideo(tag, search, random = randomIndex, tree = {}) {
  if (tree.count === undefined) {
    const initial = await search(tag, undefined, undefined, 0, { details: false });
    tree.count = initial.meta.totalCount;
    tree.leftEdge = Date.UTC(2006, 0, 1);
    tree.rightEdge = Math.ceil(Date.now() / 1000) * 1000 + 86_400_000;
  }
  let node = tree;
  let count = node.count;
  if (count === 0) return null;
  let rank = random(count);
  let lower;
  let upper;

  if (count > MAX_COUNT) {
    let leftEdge = tree.leftEdge;
    let rightEdge = tree.rightEdge;
    for (let split = 0; count > MAX_COUNT; split++) {
      if (split >= MAX_SPLITS || rightEdge - leftEdge < 2000) {
        throw new ServiceError("投稿日時で十分に分割できませんでした。対象を切り捨てずに抽選を中止しました。");
      }
      if (!node.split) {
        const midpoint = Math.floor((leftEdge + (rightEdge - leftEdge) / 2) / 1000) * 1000;
        // 未取得の分岐だけを順に検索し、確認済みの件数を再利用します。
        const older = await search(tag, lower, midpoint, 0, { details: false });
        const newer = await search(tag, midpoint, upper, 0, { details: false });
        if (older.meta.totalCount + newer.meta.totalCount !== count) {
          throw new SearchResultChanged("検索件数が一致しませんでした。時間をおいて再度開いてください。");
        }
        node.split = { midpoint, older: { count: older.meta.totalCount }, newer: { count: newer.meta.totalCount } };
      }
      const { midpoint, older, newer } = node.split;
      if (rank < older.count) {
        upper = midpoint;
        rightEdge = midpoint;
        node = older;
      } else {
        rank -= older.count;
        lower = midpoint;
        leftEdge = midpoint;
        node = newer;
      }
      count = node.count;
    }
  }

  const selected = await search(tag, lower, upper, rank);
  const id = selected.data?.[0]?.contentId;
  if (selected.meta.totalCount !== count || id === undefined) {
    throw new SearchResultChanged("抽選中に検索結果が変化しました。時間をおいて再度開いてください。");
  }
  if (typeof id !== "string" || !/^[a-z]+\d+$/.test(id)) throw new ServiceError("正常な動画IDを取得できませんでした。");
  return { ...selected.data[0], url: `https://nico.ms/${id}` };
}
