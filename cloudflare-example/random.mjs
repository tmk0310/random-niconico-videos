import { ServiceError } from "./api-client.mjs";

const MAX_COUNT = 100_000;
const MAX_SPLITS = 20;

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

export async function chooseVideo(tag, search, random = randomIndex) {
  const initial = await search(tag);
  let count = initial.meta.totalCount;
  if (count === 0) return null;
  let rank = random(count);
  let lower;
  let upper;

  if (count > MAX_COUNT) {
    let leftEdge = Date.UTC(2006, 0, 1);
    let rightEdge = Math.ceil(Date.now() / 1000) * 1000 + 86_400_000;
    for (let split = 0; count > MAX_COUNT; split++) {
      if (split >= MAX_SPLITS || rightEdge - leftEdge < 2000) {
        throw new ServiceError("投稿日時で十分に分割できませんでした。対象を切り捨てずに抽選を中止しました。");
      }
      const midpoint = Math.floor((leftEdge + (rightEdge - leftEdge) / 2) / 1000) * 1000;
      // 同時に発行せず、共有クライアントの待機時間を守って順に検索します。
      const older = await search(tag, lower, midpoint);
      const newer = await search(tag, midpoint, upper);
      const olderCount = older.meta.totalCount;
      const newerCount = newer.meta.totalCount;
      if (olderCount + newerCount !== count) {
        throw new ServiceError("検索件数が一致しませんでした。時間をおいて再度開いてください。");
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
    throw new ServiceError("抽選中に検索結果が変化しました。時間をおいて再度開いてください。");
  }
  return { ...selected.data[0], url: `https://nico.ms/${id}` };
}
