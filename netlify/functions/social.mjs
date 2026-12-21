import {
  json,
  readJsonBody,
  getAuth,
  readPlayerById,
  playerPublic,
  listAllPlayers,
  publicLeaderboard,
  monthKey,
  presenceStatus,
  recordMatchResult,
  readJson,
  writeJson,
  remove,
  listKeys
} from '../lib/ecard-core.mjs';

export const config = { path: '/api/social' };

function fail(status, error) {
  return json(status, { ok: false, error });
}

async function withPresence(player) {
  const presence = await readJson(`presence/${player.id}`);
  const status = presenceStatus(presence);
  return {
    ...playerPublic(player),
    online: status === 'online',
    status,
    lastSeen: presence ? presence.lastSeen || null : null
  };
}

async function friendsPayload(me) {
  const friendKeys = await listKeys(`friend/${me.id}/`);
  const friends = [];
  for (const key of friendKeys) {
    const friendId = key.slice(`friend/${me.id}/`.length);
    const player = await readPlayerById(friendId);
    if (player) friends.push(await withPresence(player));
  }
  friends.sort((a, b) => {
    const rank = { online: 0, busy: 1, offline: 2 };
    const diff = (rank[a.status] ?? 3) - (rank[b.status] ?? 3);
    if (diff) return diff;
    return a.name.localeCompare(b.name);
  });

  const incoming = [];
  for (const key of await listKeys(`friendreq/${me.id}/`)) {
    const record = await readJson(key);
    if (record && record.fromId) {
      incoming.push({
        fromId: record.fromId,
        name: record.name || '',
        code: record.code || '',
        avatar: record.avatar || 'e',
        createdAt: record.createdAt || null
      });
    }
  }
  const outgoing = [];
  for (const key of await listKeys(`friendreqout/${me.id}/`)) {
    const record = await readJson(key);
    if (record && record.toId) {
      outgoing.push({
        toId: record.toId,
        name: record.name || '',
        code: record.code || '',
        avatar: record.avatar || 'e',
        createdAt: record.createdAt || null
      });
    }
  }
  return { ok: true, friends, incoming, outgoing };
}

async function leaderboard(body, me) {
  const month = typeof body.month === 'string' && /^[0-9]{6}$/.test(body.month) ? body.month : monthKey();
  const players = await listAllPlayers();
  return {
    ok: true,
    month,
    ...publicLeaderboard(players, month, me ? me.id : null)
  };
}

async function searchPlayers(me, body) {
  const q = typeof body.q === 'string' ? body.q.normalize('NFKC').trim() : '';
  if (q.length < 2) return { ok: true, players: [] };
  const qLower = q.toLowerCase();
  const players = await listAllPlayers();
  const matches = [];
  for (const player of players) {
    if (player.id === me.id) continue;
    const nameMatch = player.name.toLowerCase().includes(qLower);
    const codeMatch = player.code.toLowerCase().includes(qLower);
    if (!nameMatch && !codeMatch) continue;
    matches.push({ player, exact: player.code.toLowerCase() === qLower || player.name.toLowerCase() === qLower });
  }
  matches.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    return a.player.name.localeCompare(b.player.name);
  });
  const result = [];
  for (const { player } of matches.slice(0, 12)) {
    const relation = await relationTo(me.id, player.id);
    result.push({ ...(await withPresence(player)), relation });
  }
  return { ok: true, players: result };
}

async function relationTo(meId, otherId) {
  if (await readJson(`friend/${meId}/${otherId}`)) return 'friend';
  if (await readJson(`friendreq/${meId}/${otherId}`)) return 'incoming';
  if (await readJson(`friendreqout/${meId}/${otherId}`)) return 'outgoing';
  return 'none';
}

async function sendFriendRequest(me, body) {
  const target = await readPlayerById(body.targetId);
  if (!target) return fail(404, 'target_not_found');
  if (target.id === me.id) return fail(400, 'cannot_add_self');
  if (await readJson(`friend/${me.id}/${target.id}`)) {
    return json(200, { ok: true, status: 'already_friends', friend: await withPresence(target) });
  }

  // The target already requested me: accept immediately.
  const incoming = await readJson(`friendreq/${me.id}/${target.id}`);
  if (incoming) {
    return acceptRequest(me, target);
  }
  const outgoing = await readJson(`friendreqout/${me.id}/${target.id}`);
  if (outgoing) {
    return json(200, { ok: true, status: 'pending', friend: await withPresence(target) });
  }

  const now = new Date().toISOString();
  const mine = { fromId: me.id, name: me.name, code: me.code, avatar: me.avatar, createdAt: now };
  const theirs = { toId: target.id, name: target.name, code: target.code, avatar: target.avatar, createdAt: now };
  const claimed = await writeJson(`friendreq/${target.id}/${me.id}`, mine, { onlyIfNew: true });
  if (!claimed.modified) {
    const again = await readJson(`friendreq/${me.id}/${target.id}`);
    if (again) return acceptRequest(me, target);
    return json(200, { ok: true, status: 'pending', friend: await withPresence(target) });
  }
  await writeJson(`friendreqout/${me.id}/${target.id}`, theirs, { onlyIfNew: true }).catch(() => {});
  return json(201, { ok: true, status: 'pending', friend: await withPresence(target) });
}

async function acceptRequest(me, requester) {
  const now = new Date().toISOString();
  await writeJson(`friend/${me.id}/${requester.id}`, { since: now }, { onlyIfNew: true }).catch(() => {});
  await writeJson(`friend/${requester.id}/${me.id}`, { since: now }, { onlyIfNew: true }).catch(() => {});
  await remove(`friendreq/${me.id}/${requester.id}`).catch(() => {});
  await remove(`friendreqout/${requester.id}/${me.id}`).catch(() => {});
  return json(200, { ok: true, status: 'accepted', friend: await withPresence(requester) });
}

async function respondFriendRequest(me, body) {
  const from = await readPlayerById(body.fromId);
  if (!from) return fail(404, 'player_not_found');
  const request = await readJson(`friendreq/${me.id}/${from.id}`);
  if (!request) return fail(404, 'no_pending_request');
  if (!body.accept) {
    await remove(`friendreq/${me.id}/${from.id}`).catch(() => {});
    await remove(`friendreqout/${from.id}/${me.id}`).catch(() => {});
    return json(200, { ok: true, status: 'declined' });
  }
  return acceptRequest(me, from);
}

async function removeFriend(me, body) {
  if (typeof body.friendId !== 'string' || !body.friendId) return fail(400, 'invalid_friend');
  const target = await readPlayerById(body.friendId);
  if (!target) return fail(404, 'player_not_found');
  await remove(`friend/${me.id}/${target.id}`).catch(() => {});
  await remove(`friend/${target.id}/${me.id}`).catch(() => {});
  return json(200, { ok: true, status: 'removed' });
}

async function recordStoryMatch(me, body) {
  const matchId = typeof body.matchId === 'string' ? body.matchId.trim() : '';
  if (!matchId || matchId.length < 6 || matchId.length > 100) return fail(400, 'invalid_match_id');
  if (body.mode !== 'story') return fail(400, 'invalid_mode');
  if (typeof body.won !== 'boolean') return fail(400, 'invalid_won');
  const chips = Number(body.chips);
  if (!Number.isInteger(chips) || chips < 0 || chips > 100) return fail(400, 'invalid_chips');
  const player = await recordMatchResult(me.id, { matchId, mode: 'story', won: body.won, chips });
  if (!player) return fail(404, 'player_not_found');
  return json(200, { ok: true, player: playerPublic(player) });
}

export default async function handler(request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (request.method !== 'POST') return fail(405, 'method_not_allowed');
  const parsed = await readJsonBody(request);
  if (parsed.error) return fail(400, parsed.error);
  const body = parsed.value;
  const action = body.action;
  const auth = await getAuth(request).catch(() => null);
  const me = auth ? auth.player : null;

  try {
    if (action === 'leaderboard') return json(200, await leaderboard(body, me));
    if (action === 'friends') {
      if (!me) return fail(401, 'unauthorized');
      return json(200, await friendsPayload(me));
    }
    if (action === 'search') {
      if (!me) return fail(401, 'unauthorized');
      return json(200, await searchPlayers(me, body));
    }
    if (action === 'friend-request') {
      if (!me) return fail(401, 'unauthorized');
      return await sendFriendRequest(me, body);
    }
    if (action === 'friend-respond') {
      if (!me) return fail(401, 'unauthorized');
      return await respondFriendRequest(me, body);
    }
    if (action === 'friend-remove') {
      if (!me) return fail(401, 'unauthorized');
      return await removeFriend(me, body);
    }
    if (action === 'record-match') {
      if (!me) return fail(401, 'unauthorized');
      return await recordStoryMatch(me, body);
    }
    return fail(400, 'invalid_action');
  } catch (error) {
    console.error('social handler failed', error && error.stack ? error.stack : error);
    return fail(500, 'server_error');
  }
}
