import crypto from 'node:crypto';
import {
  json,
  readJsonBody,
  normalizeName,
  nameKeyOf,
  validName,
  validPassword,
  validAvatar,
  makeSalt,
  hashPassword,
  sameHash,
  initialStats,
  playerPublic,
  getAuth,
  readPlayerById,
  createSession,
  destroySession,
  updatePlayerRecord,
  readJson,
  writeJson,
  remove,
  db,
  validToken
} from '../lib/ecard-core.mjs';

export const config = { path: '/api/auth' };

function fail(status, error) {
  return json(status, { ok: false, error });
}

function tokenFrom(request) {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') || '');
  return match ? match[1].trim() : '';
}

async function uniqueCode(id) {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    let code = 'E-';
    for (let i = 0; i < 6; i += 1) code += alphabet[crypto.randomInt(alphabet.length)];
    const result = await db().set(`code/${code}`, id, { onlyIfNew: true });
    if (result.modified) return code;
  }
  return null;
}

async function register(body) {
  const name = normalizeName(body.name);
  if (!validName(name)) return fail(400, 'invalid_name');
  const password = typeof body.password === 'string' ? body.password : '';
  if (!validPassword(password)) return fail(400, 'invalid_password');
  const nameKey = nameKeyOf(name);
  const avatar = validAvatar(body.avatar) ? body.avatar : 'e';
  const id = crypto.randomUUID();
  const salt = makeSalt();
  const hash = hashPassword(password, salt);
  const now = new Date().toISOString();

  const authResult = await writeJson(`auth/${nameKey}`, { id, salt, hash, createdAt: now }, { onlyIfNew: true });
  if (!authResult.modified) return fail(409, 'name_taken');

  let code = null;
  try {
    code = await uniqueCode(id);
    if (!code) {
      await remove(`auth/${nameKey}`).catch(() => {});
      return fail(503, 'code_unavailable');
    }
    const player = {
      id,
      name,
      nameKey,
      code,
      avatar,
      createdAt: now,
      updatedAt: now,
      stats: initialStats()
    };
    await writeJson(`player/${id}`, player);
    const token = await createSession(id);
    return json(201, { ok: true, token, player: playerPublic(player) });
  } catch (error) {
    console.error('register failed', error && error.stack ? error.stack : error);
    await remove(`auth/${nameKey}`).catch(() => {});
    if (code) await remove(`code/${code}`).catch(() => {});
    return fail(500, 'server_error');
  }
}

async function login(body) {
  const name = normalizeName(body.name);
  const nameKey = nameKeyOf(name);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!nameKey || !password) return fail(400, 'invalid_input');
  const auth = await readJson(`auth/${nameKey}`);
  const candidate = auth && auth.salt && auth.hash ? hashPassword(password, auth.salt) : null;
  if (!auth || !candidate || !sameHash(candidate, auth.hash)) {
    await new Promise(resolve => setTimeout(resolve, 160));
    return fail(401, 'invalid_credentials');
  }
  const player = await readPlayerById(auth.id);
  if (!player) return fail(500, 'player_missing');
  const token = await createSession(player.id);
  return json(200, { ok: true, token, player: playerPublic(player) });
}

async function update(body, auth) {
  if (!auth) return fail(401, 'unauthorized');
  if (!validAvatar(body.avatar)) return fail(400, 'invalid_avatar');
  const result = await updatePlayerRecord(auth.player.id, player => {
    player.avatar = body.avatar;
    return true;
  });
  if (!result) return fail(404, 'player_not_found');
  return json(200, { ok: true, player: playerPublic(result.player) });
}

export default async function handler(request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (request.method !== 'POST') return fail(405, 'method_not_allowed');
  const parsed = await readJsonBody(request);
  if (parsed.error) return fail(400, parsed.error);
  const body = parsed.value;
  const action = body.action;

  try {
    if (action === 'register') return await register(body);
    if (action === 'login') return await login(body);
    if (action === 'me') {
      const auth = await getAuth(request);
      if (!auth) return fail(401, 'unauthorized');
      return json(200, { ok: true, player: playerPublic(auth.player) });
    }
    if (action === 'logout') {
      const raw = tokenFrom(request);
      if (raw && validToken(raw)) await destroySession(raw);
      return json(200, { ok: true });
    }
    if (action === 'update') {
      const auth = await getAuth(request);
      return await update(body, auth);
    }
    return fail(400, 'invalid_action');
  } catch (error) {
    console.error('auth handler failed', error && error.stack ? error.stack : error);
    return fail(500, 'server_error');
  }
}
