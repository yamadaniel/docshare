// IP 単位のレート制限。Rate Limiting バインディングを使い、使えないときは isolate 内の簡易カウンターで代替する。
import type { Env } from "./env";

export type Scope = "docs" | "users" | "ws" | "images";

/** 60 秒あたりの回数。wrangler.jsonc の ratelimits と揃える */
const LIMITS: Record<Scope, number> = { docs: 10, users: 10, ws: 60, images: 10 };
const PERIOD_MS = 60_000;

// Rate Limiting バインディングが使えない場合の簡易カウンター（isolate 単位）
const counters = new Map<string, { at: number; count: number }>();

function allowLocal(key: string, limit: number): boolean {
  const now = Date.now();
  // 数が増えすぎたら、期間の過ぎたものをまとめて捨てる（メモリを使い続けないように）
  if (counters.size > 10_000) {
    for (const [k, v] of counters) if (now - v.at >= PERIOD_MS) counters.delete(k);
  }
  const c = counters.get(key);
  // 初回か、前の期間が終わっていれば数え直す（最初の要求から 60 秒の固定窓）
  if (!c || now - c.at >= PERIOD_MS) {
    counters.set(key, { at: now, count: 1 });
    return true;
  }
  return ++c.count <= limit;
}

/** IP 単位のレート制限（scope ごとに 60 秒あたり LIMITS 回） */
export async function allowRequest(env: Env, scope: Scope, request: Request): Promise<boolean> {
  const key = `${scope}:${request.headers.get("CF-Connecting-IP") ?? "unknown"}`;
  // バインディングは 2 つだけ。ws 以外（docs・users・images）は CREATE_LIMITER を共用し、key の scope で数を分ける
  const limiter = scope === "ws" ? env.WS_LIMITER : env.CREATE_LIMITER;
  if (limiter) {
    try {
      return (await limiter.limit({ key })).success;
    } catch {
      // バインディングが応答しない場合は簡易カウンターで代替
    }
  }
  return allowLocal(key, LIMITS[scope]);
}
