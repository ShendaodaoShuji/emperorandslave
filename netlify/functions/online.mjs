import crypto from 'node:crypto';
import {
  json,
  readJsonBody,
  getAuth,
  readPlayerById,
  presenceStatus,
  quantizeCoord,
  locationFresh,
  haversineKm,
  recordMatchResult,
  readJson,
  writeJson,
  writeText,
  remove,
  listKeys,
  CHALLENGE_TTL_MS,
  PRESENCE_TTL_MS
} from '../lib/ecard-core.mjs';
import {
  createRoomData,
  buildRoomView,
  mutateRoom,
  playerIndex,
  applyReady,
  applyMove,
  applyLeave,
  normalizeRoom
} from '../lib/ecard-game.mjs';

export const config = { path: '/api/online' };

function fail(status, error, extra = {}) {
  return json(status, { ok: false, error, ...extra });
}

function validRoomId(value) {
  return typeof value === 'string' && value.length >= 8 && value.length <= 100;
}

async function readPresence(playerId) {
  return readJson(`presence/${playerId}`);
}

async function clearOwnChallenges(playerId, statusWhenIncoming = 'cancelled') {
  const incoming = await readJson(`challenge/${playerId}`);
  if (incoming) {
    await remove(`challenge/${playerId}`).catch(() => {});
    if (incoming.fromId) {
      const outgoing = await readJson(`chalout/${incoming.fromId}`);
      if (outgoing && outgoing.id === incoming.id) {
        outgoing.status = statusWhenIncoming;
        outgoing.respondedAt = new Date().toISOString();
        await writeJson(`chalout/${incoming.fromId}`, outgoing).catch(() => {});
      }
    }
  }
  const outgoing = await readJson(`chalout/${playerId}`);
  if (outgoing) {
    await remove(`chalout/${playerId}`).catch(() => {});
    if (outgoing.toId) {
      const incomingTarget = await readJson(`challenge/${outgoing.toId}`);
      if (incomingTarget && incomingTarget.id === outgoing.id) {
        await remove(`challenge/${outgoing.toId}`).catch(() => {});
      }
    }
  }
}

async function heartbeat(player, body) {
  const state = typeof body.state === 'string' && ['idle', 'lobby', 'busy'].includes(body.state)
    ? body.state
    : 'idle';
  const now = new Date();
  const lastSeen = now.toISOString();
  await writeJson(`presence/${player.id}`, {
    id: player.id,
    name: player.name,
    code: player.code,
    avatar: player.avatar,
    state,
    lastSeen
  });

  if (state === 'lobby') {
    const lat = quantizeCoord(body.lat);
    const lng = quantizeCoord(body.lng);
    if (lat !== null && lng !== null && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      await writeJson(`loc/${player.id}`, { lat, lng, updatedAt: lastSeen });
    } else {
      await remove(`loc/${player.id}`).catch(() => {});
    }
  } else {
    await remove(`loc/${player.id}`).catch(() => {});
  }

  if (state === 'busy') {
    await clearOwnChallenges(player.id).catch(() => {});
  }
  return json(200, { ok: true, state, lastSeen });
}

async function liveIncoming(playerId) {
  const challenge = await readJson(`challenge/${playerId}`);
  if (!challenge) return null;
  const now = Date.now();
  if (challenge.status !== 'pending' || !challenge.expiresAt || Date.parse(challenge.expiresAt) <= now) {
    await remove(`challenge/${playerId}`).catch(() => {});
    return null;
  }
  return challenge;
}

async function liveOutgoing(playerId) {
  const outgoing = await readJson(`chalout/${playerId}`);
  if (!outgoing) return null;
  if (outgoing.status === 'pending' && outgoing.expiresAt && Date.parse(outgoing.expiresAt) <= Date.now()) {
    outgoing.status = 'expired';
    outgoing.respondedAt = new Date().toISOString();
    await writeJson(`chalout/${playerId}`, outgoing).catch(() => {});
    if (outgoing.toId) {
      const targetChallenge = await readJson(`challenge/${outgoing.toId}`);
      if (targetChallenge && targetChallenge.id === outgoing.id) {
        await remove(`challenge/${outgoing.toId}`).catch(() => {});
      }
    }
  }
  return outgoing;
}

async function poll(player) {
  const incoming = await liveIncoming(player.id);
  const outgoing = await liveOutgoing(player.id);
  return json(200, { ok: true, incoming, outgoing });
}

async function nearby(player, body) {
  const now = Date.now();
  const mine = await readJson(`loc/${player.id}`);
  const myPresence = await readPresence(player.id);
  if (!locationFresh(mine, now) || presenceStatus(myPresence, now) !== 'online') {
    return fail(409, 'no_location');
  }
  const radiusRaw = Number(body.radiusKm);
  const radiusKm = Number.isFinite(radiusRaw) ? Math.min(5000, Math.max(1, radiusRaw)) : 100;
  const results = [];
  for (const key of await listKeys('loc/')) {
    const otherId = key.slice('loc/'.length);
    if (otherId === player.id) continue;
    const loc = await readJson(key);
    if (!locationFresh(loc, now)) continue;
    const presence = await readPresence(otherId);
    if (presenceStatus(presence, now) !== 'online' || !presence || presence.state !== 'lobby') continue;
    const km = haversineKm(mine, loc);
    if (!Number.isFinite(km) || km > radiusKm) continue;
    results.push({
      id: otherId,
      name: presence.name,
      code: presence.code,
      avatar: presence.avatar,
      distanceKm: Math.round(km * 10) / 10
    });
  }
  results.sort((a, b) => a.distanceKm - b.distanceKm || a.name.localeCompare(b.name));
  return json(200, { ok: true, radiusKm, players: results.slice(0, 30) });
}

async function createChallenge(me, body) {
  const targetId = typeof body.targetId === 'string' ? body.targetId : '';
  if (!targetId) return fail(400, 'invalid_target');
  if (targetId === me.id) return fail(400, 'cannot_challenge_self');
  const target = await readPlayerById(targetId);
  if (!target) return fail(404, 'target_not_found');
  const now = Date.now();

  const targetPresence = await readPresence(target.id);
  const targetStatus = presenceStatus(targetPresence, now);
  if (targetStatus === 'offline') return fail(409, 'target_offline');
  if (targetStatus === 'busy') return fail(409, 'target_busy');

  const myIncoming = await liveIncoming(me.id);
  if (myIncoming) return fail(409, 'incoming_pending');
  const myOutgoing = await liveOutgoing(me.id);
  if (myOutgoing && myOutgoing.status === 'pending') return fail(409, 'already_challenging');
  if (myOutgoing) await remove(`chalout/${me.id}`).catch(() => {});

  const targetIncoming = await liveIncoming(target.id);
  if (targetIncoming) return fail(409, 'target_busy');
  const targetOutgoing = await liveOutgoing(target.id);
  if (targetOutgoing && targetOutgoing.status === 'pending') return fail(409, 'target_busy');

  const nowIso = new Date(now).toISOString();
  const id = crypto.randomUUID();
  const record = {
    id,
    fromId: me.id,
    fromName: me.name,
    fromCode: me.code,
    fromAvatar: me.avatar,
    toId: target.id,
    toName: target.name,
    toCode: target.code,
    toAvatar: target.avatar,
    mode: body.mode === 'nearby' ? 'nearby' : 'friend',
    createdAt: nowIso,
    expiresAt: new Date(now + CHALLENGE_TTL_MS).toISOString(),
    status: 'pending',
    roomId: null
  };

  const claimedTarget = await writeJson(`challenge/${target.id}`, record, { onlyIfNew: true });
  if (!claimedTarget.modified) return fail(409, 'target_busy');
  const claimedMine = await writeJson(`chalout/${me.id}`, record, { onlyIfNew: true });
  if (!claimedMine.modified) {
    await remove(`challenge/${target.id}`).catch(() => {});
    return fail(409, 'already_challenging');
  }
  return json(201, { ok: true, challenge: record });
}

async function updateOutgoingStatus(playerId, challengeId, status, roomId = null) {
  const outgoing = await readJson(`chalout/${playerId}`);
  if (!outgoing || outgoing.id !== challengeId) return;
  outgoing.status = status;
  outgoing.respondedAt = new Date().toISOString();
  if (roomId) outgoing.roomId = roomId;
  await writeJson(`chalout/${playerId}`, outgoing).catch(() => {});
}

async function respondToChallenge(me, body) {
  const challengeId = typeof body.challengeId === 'string' ? body.challengeId : '';
  const incoming = await readJson(`challenge/${me.id}`);
  if (!incoming) return fail(404, 'no_pending_request');
  if (challengeId && incoming.id !== challengeId) return fail(409, 'stale_challenge');
  if (incoming.status !== 'pending') return fail(409, 'stale_challenge');
  if (!incoming.expiresAt || Date.parse(incoming.expiresAt) <= Date.now()) {
    await remove(`challenge/${me.id}`).catch(() => {});
    return fail(410, 'challenge_expired');
  }

  if (!body.accept) {
    await remove(`challenge/${me.id}`).catch(() => {});
    await updateOutgoingStatus(incoming.fromId, incoming.id, 'declined');
    return json(200, { ok: true, status: 'declined' });
  }

  const lockKey = `challenge-lock/${incoming.id}`;
  const lock = await writeText(lockKey, new Date().toISOString(), { onlyIfNew: true }).catch(() => null);
  if (!lock || !lock.modified) {
    const current = await readJson(`chalout/${incoming.fromId}`);
    if (current && current.id === incoming.id && current.status === 'accepted' && current.roomId) {
      const roomData = await readJson(`room/${current.roomId}`);
      return json(200, { ok: true, status: 'accepted', roomId: current.roomId, room: roomData ? buildRoomView(roomData, me.id) : null });
    }
    return fail(409, 'already_handled');
  }

  try {
    const challenger = await readPlayerById(incoming.fromId);
    if (!challenger) {
      await remove(lockKey).catch(() => {});
      return fail(404, 'challenger_missing');
    }
    const challengerPresence = await readPresence(challenger.id);
    const status = presenceStatus(challengerPresence, Date.now());
    if (status === 'offline' || status === 'busy') {
      await remove(`challenge/${me.id}`).catch(() => {});
      await updateOutgoingStatus(challenger.id, incoming.id, 'cancelled');
      await remove(lockKey).catch(() => {});
      return fail(409, 'challenger_unavailable');
    }

    const roomId = crypto.randomUUID();
    const room = createRoomData(roomId, challenger, me);
    await writeJson(`room/${roomId}`, room);
    await remove(`challenge/${me.id}`).catch(() => {});
    await updateOutgoingStatus(challenger.id, incoming.id, 'accepted', roomId);
    return json(200, { ok: true, status: 'accepted', roomId, room: buildRoomView(room, me.id) });
  } catch (error) {
    console.error('accept challenge failed', error && error.stack ? error.stack : error);
    await remove(lockKey).catch(() => {});
    return fail(500, 'server_error');
  }
}

async function cancelChallenge(me, body) {
  const outgoing = await readJson(`chalout/${me.id}`);
  if (!outgoing) return json(200, { ok: true, status: 'none' });
  if (body.challengeId && outgoing.id !== body.challengeId) return fail(409, 'stale_challenge');
  if (outgoing.status !== 'pending') return fail(409, 'stale_challenge');
  await remove(`chalout/${me.id}`).catch(() => {});
  const targetChallenge = await readJson(`challenge/${outgoing.toId}`);
  if (targetChallenge && targetChallenge.id === outgoing.id) {
    await remove(`challenge/${outgoing.toId}`).catch(() => {});
  }
  return json(200, { ok: true, status: 'cancelled' });
}

async function clearChallenges(me) {
  const incoming = await readJson(`challenge/${me.id}`);
  if (incoming) {
    const expired = !incoming.expiresAt || Date.parse(incoming.expiresAt) <= Date.now();
    if (incoming.status !== 'pending' || expired) await remove(`challenge/${me.id}`).catch(() => {});
  }
  const outgoing = await readJson(`chalout/${me.id}`);
  if (outgoing) {
    const expired = !outgoing.expiresAt || Date.parse(outgoing.expiresAt) <= Date.now();
    if (outgoing.status !== 'pending' || expired) await remove(`chalout/${me.id}`).catch(() => {});
  }
  return json(200, { ok: true });
}

async function ensureOnlineStats(room) {
  if (!room || room.stage !== 'finished' || room.statsRecorded) return;
  try {
    for (let index = 0; index < 2; index += 1) {
      const player = room.players[index];
      await recordMatchResult(player.id, {
        matchId: room.id,
        mode: 'online',
        won: room.matchWinnerIndex === index,
        chips: room.chips[index]
      });
    }
    await mutateRoom(room.id, draft => {
      if (draft.stage === 'finished' && !draft.statsRecorded) {
        draft.statsRecorded = true;
        return { changed: true };
      }
      return { changed: false };
    });
  } catch (error) {
    console.error('online stats failed', error && error.stack ? error.stack : error);
  }
}

async function advanceRoom(roomId) {
  return mutateRoom(roomId, room => ({ changed: normalizeRoom(room, Date.now()) }));
}

async function roomState(player, body) {
  const roomId = body.roomId;
  if (!validRoomId(roomId)) return fail(400, 'invalid_room');
  const advanced = await advanceRoom(roomId);
  if (!advanced) return fail(404, 'room_not_found');
  const room = advanced.room;
  const index = playerIndex(room, player.id);
  if (index < 0) return fail(403, 'not_in_room');
  if (room.stage === 'finished') await ensureOnlineStats(room);
  return json(200, { ok: true, room: buildRoomView(room, player.id) });
}

async function makeMove(player, body) {
  const roomId = body.roomId;
  if (!validRoomId(roomId)) return fail(400, 'invalid_room');
  const before = await advanceRoom(roomId);
  if (!before) return fail(404, 'room_not_found');
  const earlyIndex = playerIndex(before.room, player.id);
  if (earlyIndex < 0) return fail(403, 'not_in_room');
  const gameNumber = Number(body.game);
  const roundNumber = Number(body.round);
  const result = await mutateRoom(roomId, room => {
    const index = playerIndex(room, player.id);
    if (index < 0) return { error: 'not_in_room' };
    return applyMove(room, index, gameNumber, roundNumber, body.cardId);
  });
  if (!result) return fail(404, 'room_not_found');
  if (result.error) {
    const code = result.error === 'room_over' ? 409 : 409;
    return fail(code, result.error);
  }
  if (result.room.stage === 'finished') await ensureOnlineStats(result.room);
  const index = playerIndex(result.room, player.id);
  if (index < 0) return fail(403, 'not_in_room');
  return json(200, { ok: true, room: buildRoomView(result.room, player.id) });
}

async function markReady(player, body) {
  const roomId = body.roomId;
  if (!validRoomId(roomId)) return fail(400, 'invalid_room');
  const before = await advanceRoom(roomId);
  if (!before) return fail(404, 'room_not_found');
  const earlyIndex = playerIndex(before.room, player.id);
  if (earlyIndex < 0) return fail(403, 'not_in_room');
  const result = await mutateRoom(roomId, room => {
    const index = playerIndex(room, player.id);
    if (index < 0) return { error: 'not_in_room' };
    return applyReady(room, index);
  });
  if (!result) return fail(404, 'room_not_found');
  if (result.error) return fail(409, result.error);
  return json(200, { ok: true, room: buildRoomView(result.room, player.id) });
}

async function leaveRoom(player, body) {
  const roomId = body.roomId;
  if (!validRoomId(roomId)) return fail(400, 'invalid_room');
  const before = await advanceRoom(roomId);
  if (!before) return fail(404, 'room_not_found');
  const earlyIndex = playerIndex(before.room, player.id);
  if (earlyIndex < 0) return fail(403, 'not_in_room');
  const result = await mutateRoom(roomId, room => {
    const index = playerIndex(room, player.id);
    if (index < 0) return { error: 'not_in_room' };
    return applyLeave(room, index);
  });
  if (!result) return fail(404, 'room_not_found');
  if (result.error) return fail(409, result.error);
  return json(200, { ok: true, room: buildRoomView(result.room, player.id) });
}

export default async function handler(request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (request.method !== 'POST') return fail(405, 'method_not_allowed');
  const parsed = await readJsonBody(request);
  if (parsed.error) return fail(400, parsed.error);
  const body = parsed.value;
  const action = body.action;
  const auth = await getAuth(request).catch(() => null);
  if (!auth) return fail(401, 'unauthorized');
  const me = auth.player;

  try {
    if (action === 'heartbeat') return await heartbeat(me, body);
    if (action === 'poll') return await poll(me);
    if (action === 'nearby') return await nearby(me, body);
    if (action === 'challenge') return await createChallenge(me, body);
    if (action === 'respond') return await respondToChallenge(me, body);
    if (action === 'cancel') return await cancelChallenge(me, body);
    if (action === 'clear') return await clearChallenges(me);
    if (action === 'room') return await roomState(me, body);
    if (action === 'move') return await makeMove(me, body);
    if (action === 'ready') return await markReady(me, body);
    if (action === 'leave') return await leaveRoom(me, body);
    return fail(400, 'invalid_action');
  } catch (error) {
    console.error('online handler failed', error && error.stack ? error.stack : error);
    return fail(500, 'server_error');
  }
}
