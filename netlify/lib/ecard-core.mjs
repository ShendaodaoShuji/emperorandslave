import crypto from 'node:crypto';
import {
  db,
  readJson,
  readJsonWithMeta,
  writeJson,
  writeText,
  remove,
  listKeys
} from './store.mjs';

export const AVATARS = ['e', 'crown', 'slave', 'citizen', 'zero', 'ghost', 'king', 'crow'];
export const NAME_RE = /^[\w\u4e00-\u9fa5-]{2,12}$/;
export const SESSION_DAYS = 30;
export const PRESENCE_TTL_MS = 90 * 1000;
export const LOCATION_TTL_MS = 10 * 60 * 1000;
export const CHALLENGE_TTL_MS = 60 * 1000;
export const DRAW_RESOLVE_MS = 1700;
export const MATCH_GAMES = 12;
export const MAX_MATCH_CHIPS = 120;

export function json(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      vary: 'origin',
      ...extraHeaders
    }
  });
}

export async function readJsonBody(request, maxBytes = 64 * 1024) {
  let text = '';
  try {
    text = await request.text();
  } catch (error) {
    return { ok: false, error: 'invalid_body' };
  }
  if (text.length > maxBytes) return { ok: false, error: 'body_too_large' };
  if (!text) return { ok: true, value: {} };
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: 'invalid_json' };
    }
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: 'invalid_json' };
  }
}

export function monthKey(date = new Date()) {
  const d = new Date(date.getTime() + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 7).replace('-', '');
}

export function normalizeName(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKC').trim();
}

export function nameKeyOf(value) {
  return normalizeName(value).toLowerCase();
}

export function validName(value) {
  const name = normalizeName(value);
  return NAME_RE.test(name) && Array.from(name).length >= 2 && Array.from(name).length <= 12;
}

export function validPassword(value) {
  if (typeof value !== 'string') return false;
  if (value.length < 8 || value.length > 64) return false;
  return /[A-Za-z]/.test(value) && /\d/.test(value);
}

export function validAvatar(value) {
  return typeof value === 'string' && AVATARS.includes(value);
}

export function hashPassword(password, saltHex) {
  const salt = Buffer.from(saltHex, 'hex');
  return crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
}

export function makeSalt() {
  return crypto.randomBytes(16).toString('hex');
}

export function sameHash(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aa = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

export function makeToken() {
  return crypto.randomBytes(32).toString('hex');
}

export function validToken(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
}

export function makePlayerCode() {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = 'E-';
  for (let i = 0; i < 6; i += 1) {
    code += alphabet[crypto.randomInt(alphabet.length)];
  }
  return code;
}

export function initialStats() {
  return {
    matches: 0,
    wins: 0,
    losses: 0,
    onlineMatches: 0,
    onlineWins: 0,
    onlineLosses: 0,
    chips: 0,
    month: monthKey(),
    monthChips: 0,
    streak: 0,
    bestStreak: 0,
    appliedIds: []
  };
}

export function normalizedStats(raw) {
  const base = initialStats();
  const stats = raw && typeof raw === 'object' ? raw : {};
  for (const key of Object.keys(base)) {
    if (key === 'appliedIds') {
      base.appliedIds = Array.isArray(stats.appliedIds)
        ? stats.appliedIds.filter(item => typeof item === 'string').slice(-60)
        : [];
    } else if (typeof base[key] === 'number') {
      base[key] = Number.isFinite(Number(stats[key])) ? Number(stats[key]) : base[key];
    }
  }
  if (typeof stats.month === 'string' && /^[0-9]{6}$/.test(stats.month)) {
    base.month = stats.month;
  }
  return base;
}

export function playerPublic(player) {
  if (!player) return null;
  const stats = normalizedStats(player.stats);
  delete stats.appliedIds;
  return {
    id: player.id,
    name: player.name,
    code: player.code,
    avatar: player.avatar,
    createdAt: player.createdAt,
    stats
  };
}

export async function readPlayerById(id) {
  if (typeof id !== 'string' || !id) return null;
  return readJson(`player/${id}`);
}

export async function readPlayerByName(name) {
  const key = nameKeyOf(name);
  if (!key) return null;
  const auth = await readJson(`auth/${key}`);
  if (!auth || !auth.id) return null;
  return readPlayerById(auth.id);
}

export async function getAuth(request) {
  const header = request.headers.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const token = match ? match[1].trim() : '';
  if (!validToken(token)) return null;
  const session = await readJson(`session/${token.toLowerCase()}`);
  if (!session || !session.playerId) return null;
  if (!session.expiresAt || Date.parse(session.expiresAt) <= Date.now()) {
    await remove(`session/${token.toLowerCase()}`).catch(() => {});
    return null;
  }
  const player = await readPlayerById(session.playerId);
  if (!player) {
    await remove(`session/${token.toLowerCase()}`).catch(() => {});
    return null;
  }
  return { token: token.toLowerCase(), session, player };
}

export async function createSession(playerId) {
  const token = makeToken();
  const now = new Date();
  await writeJson(`session/${token}`, {
    playerId,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SESSION_DAYS * 86400000).toISOString()
  });
  return token;
}

export async function destroySession(token) {
  if (!validToken(token)) return;
  await remove(`session/${token.toLowerCase()}`).catch(() => {});
}

/**
 * Conditional write loop for a player record. The mutator receives a fresh
 * clone for every attempt and returns false to abort without writing.
 */
export async function updatePlayerRecord(playerId, mutator) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const key = `player/${playerId}`;
    const existing = await readJsonWithMeta(key);
    if (!existing || !existing.data) return null;
    const next = structuredClone(existing.data);
    const changed = mutator(next);
    if (changed === false) return { player: existing.data, changed: false };
    next.updatedAt = new Date().toISOString();
    const result = await writeJson(key, next, { onlyIfMatch: existing.etag });
    if (result.modified) return { player: next, changed: true };
  }
  throw new Error('player_update_conflict');
}

export function applyMatchToPlayer(player, match) {
  const month = monthKey();
  const stats = normalizedStats(player.stats);
  if (stats.month !== month) {
    stats.month = month;
    stats.monthChips = 0;
  }
  const appliedToken = match.matchId ? `${match.mode || 'story'}:${match.matchId}` : '';
  if (appliedToken && stats.appliedIds.includes(appliedToken)) return false;
  const chips = Math.max(0, Math.min(MAX_MATCH_CHIPS, Math.floor(Number(match.chips) || 0)));
  const won = !!match.won;
  stats.matches += 1;
  if (won) {
    stats.wins += 1;
    stats.streak += 1;
    stats.bestStreak = Math.max(stats.bestStreak, stats.streak);
  } else {
    stats.losses += 1;
    stats.streak = 0;
  }
  if (match.mode === 'online') {
    stats.onlineMatches += 1;
    if (won) stats.onlineWins += 1;
    else stats.onlineLosses += 1;
  }
  stats.chips += chips;
  stats.monthChips += chips;
  if (appliedToken) stats.appliedIds.push(appliedToken);
  stats.appliedIds = stats.appliedIds.slice(-60);
  player.stats = stats;
  return true;
}

export async function recordMatchResult(playerId, match) {
  const result = await updatePlayerRecord(playerId, player => applyMatchToPlayer(player, match));
  return result ? result.player : null;
}

export async function listAllPlayers() {
  const keys = await listKeys('player/');
  const players = [];
  for (const key of keys) {
    try {
      const player = await readJson(key);
      if (player && player.id) players.push(player);
    } catch (error) {
      /* A single broken row must not take down the board. */
    }
  }
  return players;
}

export function publicLeaderboard(players, month, meId) {
  const entries = players
    .filter(player => {
      const stats = normalizedStats(player.stats);
      return stats.month === month && stats.monthChips > 0;
    })
    .map(player => {
      const stats = normalizedStats(player.stats);
      return {
        id: player.id,
        name: player.name,
        code: player.code,
        avatar: player.avatar,
        chips: stats.monthChips,
        wins: stats.wins,
        onlineWins: stats.onlineWins,
        self: !!meId && player.id === meId
      };
    })
    .sort((a, b) => {
      if (b.chips !== a.chips) return b.chips - a.chips;
      if (b.wins !== a.wins) return b.wins - a.wins;
      if (b.onlineWins !== a.onlineWins) return b.onlineWins - a.onlineWins;
      return a.code.localeCompare(b.code);
    });
  entries.forEach((entry, index) => {
    entry.rank = index + 1;
  });
  const me = meId ? entries.find(entry => entry.id === meId) || null : null;
  return {
    total: entries.length,
    entries: entries.slice(0, 100).map(entry => ({
      rank: entry.rank,
      name: entry.name,
      code: entry.code,
      avatar: entry.avatar,
      chips: entry.chips,
      wins: entry.wins,
      onlineWins: entry.onlineWins,
      self: entry.self
    })),
    me: me
      ? {
          rank: me.rank,
          name: me.name,
          code: me.code,
          avatar: me.avatar,
          chips: me.chips,
          wins: me.wins,
          onlineWins: me.onlineWins,
          self: true
        }
      : null
  };
}

export function presenceStatus(presence, now = Date.now()) {
  if (!presence || !presence.lastSeen) return 'offline';
  const age = now - Date.parse(presence.lastSeen);
  if (!Number.isFinite(age) || age > PRESENCE_TTL_MS) return 'offline';
  return presence.state === 'busy' ? 'busy' : 'online';
}

export function locationFresh(location, now = Date.now()) {
  if (!location || !location.updatedAt) return false;
  const age = now - Date.parse(location.updatedAt);
  if (!Number.isFinite(age) || age > LOCATION_TTL_MS) return false;
  return Number.isFinite(location.lat) && Number.isFinite(location.lng);
}

export function quantizeCoord(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

export function haversineKm(a, b) {
  const toRad = value => (value * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export { db, readJson, readJsonWithMeta, writeJson, writeText, remove, listKeys };
