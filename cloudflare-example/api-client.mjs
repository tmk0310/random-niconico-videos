const API = "https://snapshot.search.nicovideo.jp/api/v2/snapshot/video/contents/search";
export const TIMEOUT_MS = 10_000;
export const MIN_GAP_MS = 1_000;
export const BACKOFF_MS = 5 * 60_000;
const STATE_KEY = "nico-api-schedule";

export class ServiceError extends Error {
  constructor(message, status = 503, retryAfter = 0) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

function dateString(time) {
  return new Date(time).toISOString().replace(".000Z", "+00:00");
}

function retryDelay(value, now) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

// 全利用者で共有する1つのDurable Object内だけで使用します。
export class NicoApiClient {
  constructor(storage, services = {}) {
    this.storage = storage;
    this.now = services.now ?? Date.now;
    this.sleep = services.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.transport = services.fetch ?? ((...args) => fetch(...args));
    this.schedule = { nextAllowedAt: 0, cooldownUntil: 0 };
    this.inFlight = false;
  }

  async initialize() {
    const saved = await this.storage.get(STATE_KEY);
    if (saved !== undefined) {
      if (!Number.isSafeInteger(saved.nextAllowedAt) || !Number.isSafeInteger(saved.cooldownUntil)) {
        throw new Error("APIの待機状態を読み込めませんでした。");
      }
      this.schedule = saved;
      if (saved.recovering) {
        const until = this.now() + TIMEOUT_MS + BACKOFF_MS;
        await this.persist({ nextAllowedAt: until, cooldownUntil: until });
      }
    }
  }

  async persist(schedule) {
    // 保存に失敗した場合にはAPIを呼びません。
    this.schedule = schedule;
    await this.storage.put(STATE_KEY, schedule);
  }

  async search(tag, lower, upper, offset = 0) {
    if (this.inFlight) throw new ServiceError("現在ほかの検索を処理しています。", 429, 2);
    this.inFlight = true;
    try {
      return await this.searchOnce(tag, lower, upper, offset);
    } finally {
      this.inFlight = false;
    }
  }

  async searchOnce(tag, lower, upper, offset) {
    if (this.schedule.cooldownUntil > this.now()) {
      throw new ServiceError(
        "ニコニコ検索APIへのアクセスを一時休止しています。表示の時間が過ぎてから再度お試しください。",
        503,
        Math.ceil((this.schedule.cooldownUntil - this.now()) / 1000),
      );
    }
    while (this.schedule.nextAllowedAt > this.now()) {
      await this.sleep(this.schedule.nextAllowedAt - this.now());
    }

    const params = new URLSearchParams({
      q: `"${tag}"`,
      targets: "tagsExact",
      fields: "contentId,title,startTime,thumbnailUrl,lengthSeconds,viewCounter,commentCounter,mylistCounter,likeCounter",
      _sort: "-startTime",
      _limit: "1",
      _offset: String(offset),
      _context: "RandomNicoVideo",
    });
    if (lower !== undefined) params.set("filters[startTime][gte]", dateString(lower));
    if (upper !== undefined) params.set("filters[startTime][lt]", dateString(upper));

    const started = this.now();
    // 呼び出し中の停止・再デプロイでも、結果不明の呼び出し直後に再試行しません。
    const recoveryUntil = started + TIMEOUT_MS + BACKOFF_MS;
    await this.persist({ nextAllowedAt: recoveryUntil, cooldownUntil: recoveryUntil, recovering: true });

    let response;
    let result;
    let transportError;
    const requested = this.now();
    try {
      response = await this.transport(`${API}?${params}`, {
        headers: { "User-Agent": "RandomNicoVideo/2.0" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) result = await response.json();
      else await response.body?.cancel();
    } catch (error) {
      transportError = error;
    }

    const finished = this.now();
    const duration = Math.max(1, finished - requested);
    const coolingDown = Boolean(transportError) || response?.status === 503 || response?.status === 429 || result?.meta?.status === 503 || result?.meta?.status === 429;
    const delay = Math.max(
      MIN_GAP_MS,
      duration,
      coolingDown ? BACKOFF_MS : 0,
      retryDelay(response?.headers.get("Retry-After"), finished),
    );
    await this.persist({ nextAllowedAt: finished + delay, cooldownUntil: coolingDown ? finished + delay : 0 });

    if (coolingDown) {
      throw new ServiceError(
        "ニコニコ検索APIが混雑しているか、接続できませんでした。API保護のため最低5分間、検索を休止します。",
        503,
        Math.ceil(delay / 1000),
      );
    }
    if (!response.ok) throw new ServiceError(`ニコニコ検索APIがエラーを返しました (${response.status})。`, 503, Math.ceil(delay / 1000));
    if (result.meta?.status !== 200 || !Number.isSafeInteger(result.meta.totalCount) || result.meta.totalCount < 0) {
      throw new ServiceError("正常な検索結果を取得できませんでした。", 503, Math.ceil(delay / 1000));
    }
    return result;
  }
}
