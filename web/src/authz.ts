/**
 * authz.ts — ギルド内ロールによる認可
 *
 * ログインユーザーの OAuth アクセストークンを使い、
 * 対象ギルドのメンバー情報(ロール一覧)を取得して、
 * guild_config.required_role_id を保有しているか判定する。
 *
 * guilds.members.read スコープが必要(auth.ts で取得済み)。
 *
 * 注意: 一覧/詳細/DL の遷移ごとに Discord API を叩くと簡単にレート制限(429)に
 * かかり「アクセスできません」になる。そこで userId:guildId 単位で短時間キャッシュする。
 */
import type { AccessResult, SessionPayload } from './types.ts';
import { legacyPayload } from './boundaries.ts';
import { getRequiredRole } from './db.ts';

// Worker isolate 内の簡易キャッシュ。連続クリックの 429 を吸収する。
// key = `${userId}:${guildId}` -> { allowed, reason, exp, requiredRoleId }
const cache = new Map<string, AccessResult & { exp: number; requiredRoleId: string }>();
const TTL_MS = 5 * 60 * 1000; // 5分
// 429 時に期限切れの許可判定を使ってよい期間(期限切れから)。判定から最大 TTL_MS + STALE_MS まで。
const STALE_MS = 5 * 60 * 1000; // 5分

/**
 * @returns {Promise<{ allowed: boolean, reason?: string }>}
 */
export async function canAccessGuild(session: SessionPayload | null, guildId: string, env: Pick<Env, 'DB'>): Promise<AccessResult> {
  if (!session) return { allowed: false, reason: 'not_logged_in' };

  const key = `${session.userId}:${guildId}`;
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) {
    return { allowed: hit.allowed, reason: hit.reason };
  }

  const requiredRoleId = await getRequiredRole(env.DB, guildId);
  if (!requiredRoleId) {
    return { allowed: false, reason: 'no_role_configured' };
  }

  const res = await fetch(
    `https://discord.com/api/users/@me/guilds/${guildId}/member`,
    { headers: { Authorization: `Bearer ${session.accessToken}` } },
  );

  let result: AccessResult;
  if (res.status === 401) result = { allowed: false, reason: 'token_expired' };
  else if (res.status === 404) result = { allowed: false, reason: 'not_a_member' };
  else if (res.status === 429) {
    // レート制限。キャッシュは更新せず、期限切れから STALE_MS 以内で閲覧ロールが変わっていない
    // 直前の成功判定があればそれを使う(なければ rate_limited)。
    // 古い拒否判定は使わない(ロール付与や再ログインの後も missing_role / token_expired を出し続けるため)。
    // 古さと閲覧ロールを見るのは、ロール剥奪や /setup の変更を 429 が続く間も無期限に無視しないため。
    if (hit?.allowed && Date.now() - hit.exp < STALE_MS && hit.requiredRoleId === requiredRoleId) {
      return { allowed: true };
    }
    return { allowed: false, reason: 'rate_limited' };
  } else if (!res.ok) result = { allowed: false, reason: `discord_error_${res.status}` };
  else {
    const raw: unknown = await res.json();
    const member = legacyPayload('member', raw);
    const roles = member.roles || [];
    result = roles.includes(requiredRoleId)
      ? { allowed: true }
      : { allowed: false, reason: 'missing_role' };
  }

  cache.set(key, { ...result, exp: Date.now() + TTL_MS, requiredRoleId });
  return result;
}
