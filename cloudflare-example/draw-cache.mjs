import { chooseVideo, randomIndex, SearchResultChanged, validTag } from "./random.mjs";

export const VERSION_CHECK_MS = 30 * 60_000;
const CACHE_KEY = "nico-draw-cache-v1";
const MAX_TAGS = 16;
const MAX_BYTES = 64_000;

export class PrefetchCancelled extends Error {}

function validTree(tree, left, right, depth = 0) {
  if (!tree || !Number.isSafeInteger(tree.count) || tree.count < 0 || depth > 20) return false;
  if (!tree.split) return true;
  const { midpoint, older, newer } = tree.split;
  return Number.isSafeInteger(midpoint) && left < midpoint && midpoint < right
    && older?.count + newer?.count === tree.count
    && validTree(older, left, midpoint, depth + 1) && validTree(newer, midpoint, right, depth + 1);
}

// 動画や利用者の履歴は保存せず、検索件数と分割境界だけを共有・永続化します。
export class NicoDrawCache {
  constructor(storage, client, { now = Date.now, random = randomIndex } = {}) {
    this.storage = storage;
    this.client = client;
    this.now = now;
    this.random = random;
    this.version = null;
    this.checkedAt = 0;
    this.tags = new Map();
  }

  async initialize() {
    const saved = await this.storage.get(CACHE_KEY);
    if (!saved || typeof saved.version !== "string" || !Number.isFinite(Date.parse(saved.version))
      || !Number.isSafeInteger(saved.checkedAt) || !Array.isArray(saved.tags)) return;
    this.version = saved.version;
    this.checkedAt = saved.checkedAt;
    for (const [tag, tree] of saved.tags.slice(-MAX_TAGS)) {
      if (validTag(tag) && Number.isSafeInteger(tree?.leftEdge) && Number.isSafeInteger(tree?.rightEdge)
        && tree.leftEdge < tree.rightEdge && validTree(tree, tree.leftEdge, tree.rightEdge)) this.tags.set(tag, tree);
    }
  }

  async persist() {
    let tags = [...this.tags];
    const saved = () => ({ version: this.version, checkedAt: this.checkedAt, tags });
    const size = () => new TextEncoder().encode(JSON.stringify(saved())).byteLength;
    // 小さな上限内で最近使ったタグを残し、単一タグの巨大な分割木も抑制します。
    while (tags.length > 1 && (tags.length > MAX_TAGS || size() > MAX_BYTES)) tags.shift();
    if (tags.length && size() > MAX_BYTES) {
      const [tag, tree] = tags[0];
      tags = [[tag, { count: tree.count, leftEdge: tree.leftEdge, rightEdge: tree.rightEdge }]];
    }
    this.tags = new Map(tags);
    await this.storage.put(CACHE_KEY, saved());
  }

  async draw(tag, { shouldYield = () => false } = {}) {
    const check = () => { if (shouldYield()) throw new PrefetchCancelled(); };
    check();
    if (!this.version || this.now() < this.checkedAt || this.now() - this.checkedAt >= VERSION_CHECK_MS) {
      const version = await this.client.version({ beforeRequest: check });
      check();
      if (version !== this.version) this.tags.clear();
      this.version = version;
      this.checkedAt = this.now();
      await this.persist();
    }
    const search = (tag, lower, upper, offset, options = {}) => {
      check();
      return this.client.search(tag, lower, upper, offset, { ...options, beforeRequest: check });
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const tree = this.tags.get(tag) ?? {};
      try {
        const video = await chooseVideo(tag, search, this.random, tree);
        check();
        this.tags.delete(tag);
        this.tags.set(tag, tree);
        await this.persist();
        return video;
      } catch (error) {
        if (!(error instanceof SearchResultChanged)) throw error;
        // 件数の変化だけを一度取り直します。API障害・休止は再試行しません。
        this.tags.delete(tag);
        await this.persist();
        if (attempt === 1) throw error;
      }
    }
  }
}
