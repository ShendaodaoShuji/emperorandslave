import crypto from 'node:crypto';
import {
  MATCH_GAMES,
  DRAW_RESOLVE_MS,
  monthKey,
  readJsonWithMeta,
  writeJson
} from './ecard-core.mjs';

const ROLE_NAMES = { emperor: '皇帝方', slave: '奴隶方' };

export const opposite = role => (role === 'emperor' ? 'slave' : 'emperor');

export function buildRoles(firstRole) {
  const first = firstRole === 'slave' ? 'slave' : 'emperor';
  const second = opposite(first);
  return [
    first, first, first, second, second, second,
    first, first, first, second, second, second
  ];
}

function shuffled(list) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function makeHand(role) {
  const special = role === 'emperor' ? 'emperor' : 'slave';
  const specialId = role === 'emperor' ? 'e' : 's';
  const cards = [{ id: specialId, type: special }];
  for (let i = 1; i <= 4; i += 1) cards.push({ id: 'c' + i, type: 'citizen' });
  return shuffled(cards);
}

function roleForGame(room, gameNumber, playerIndex) {
  if (gameNumber >= 13) {
    const roleA = room.extraRoleA;
    return playerIndex === 0 ? roleA : opposite(roleA);
  }
  const roleA = room.rolesA[gameNumber - 1];
  return playerIndex === 0 ? roleA : opposite(roleA);
}

export function createRoomData(id, playerA, playerB) {
  const startRoleA = crypto.randomInt(2) === 0 ? 'emperor' : 'slave';
  const extraRoleA = crypto.randomInt(2) === 0 ? 'emperor' : 'slave';
  const rolesA = buildRoles(startRoleA);
  const games = [];
  for (let number = 1; number <= MATCH_GAMES + 1; number += 1) {
    const role0 = roleForGame({ extraRoleA, rolesA }, number, 0);
    const role1 = opposite(role0);
    games.push({
      number,
      roles: [role0, role1],
      hands: [makeHand(role0), makeHand(role1)],
      round: 0,
      moves: [null, null],
      rounds: [],
      phase: 'pending',
      result: null,
      finished: false,
      winnerIndex: null,
      chipsAwarded: 0,
      nextAction: null,
      roundResolvedAt: null,
      startedAt: null,
      finishedAt: null
    });
  }
  const players = [playerA, playerB].map((player, index) => ({
    id: player.id,
    name: player.name,
    code: player.code,
    avatar: player.avatar,
    index
  }));
  const now = new Date().toISOString();
  return {
    id,
    createdAt: now,
    version: 1,
    mode: 'online',
    players,
    startRoleA,
    extraRoleA,
    rolesA,
    games,
    chips: [0, 0],
    stage: 'ready',
    gameNumber: 0,
    ready: [false, false],
    history: [],
    finishedAt: null,
    matchWinnerIndex: null,
    statsRecorded: false,
    abandonedBy: null
  };
}

export function playerIndex(room, playerId) {
  return room.players.findIndex(player => player.id === playerId);
}

export function leadIndexForGame(game, round) {
  const leadRole = round % 2 === 1 ? 'emperor' : 'slave';
  return game.roles[0] === leadRole ? 0 : 1;
}

function outcomeForTypes(type0, type1) {
  if (type0 === 'citizen' && type1 === 'citizen') {
    return {
      draw: true,
      stamp: '和',
      label: '市民对市民',
      detail: '市民对市民 · 和局，双方弃牌',
      side: null,
      short: '和',
      cls: 'draw'
    };
  }
  const hasSlave = type0 === 'slave' || type1 === 'slave';
  const hasEmperor = type0 === 'emperor' || type1 === 'emperor';
  if (hasSlave && hasEmperor) {
    return {
      draw: false,
      stamp: '弑',
      label: '奴隶弑君',
      detail: '奴隶弑君 · 奴隶方胜',
      side: 'slave',
      short: '弑',
      cls: 'slave'
    };
  }
  if (hasSlave) {
    return {
      draw: false,
      stamp: '刑',
      label: '市民处决奴隶',
      detail: '市民处决奴隶 · 皇帝方胜',
      side: 'emperor',
      short: '刑',
      cls: 'emperor'
    };
  }
  return {
    draw: false,
    stamp: '避',
    label: '皇帝击破市民',
    detail: '皇帝击破市民 · 皇帝方胜',
    side: 'emperor',
    short: '避',
    cls: 'emperor'
  };
}

function startGame(room, number) {
  const game = room.games[number - 1];
  if (!game) return false;
  game.round = 1;
  game.moves = [null, null];
  game.rounds = [];
  game.result = null;
  game.finished = false;
  game.winnerIndex = null;
  game.chipsAwarded = 0;
  game.nextAction = null;
  game.roundResolvedAt = null;
  game.startedAt = new Date().toISOString();
  game.finishedAt = null;
  game.phase = 'waiting-lead';
  room.gameNumber = number;
  room.stage = 'playing';
  room.ready = [false, false];
  return true;
}

function startNextRound(room, game) {
  game.round += 1;
  game.moves = [null, null];
  game.result = null;
  game.roundResolvedAt = null;
  game.phase = 'waiting-lead';
  return true;
}

function finishRound(room, game, outcome, now) {
  game.result = outcome;
  if (outcome.draw) {
    game.phase = 'resolved';
    game.roundResolvedAt = now;
    return;
  }

  const winningRole = outcome.side;
  const winnerIndex = game.roles[0] === winningRole ? 0 : 1;
  const chipsAwarded = winningRole === 'slave' ? 5 : 1;
  room.chips[winnerIndex] += chipsAwarded;
  game.winnerIndex = winnerIndex;
  game.chipsAwarded = chipsAwarded;
  game.finished = true;
  game.finishedAt = new Date(now).toISOString();
  room.ready = [false, false];

  if (game.number < MATCH_GAMES) {
    game.nextAction = 'continue';
    game.phase = 'game-ended';
    return;
  }

  if (game.number === MATCH_GAMES) {
    if (room.chips[0] === room.chips[1]) {
      game.nextAction = 'tiebreak';
      game.phase = 'game-ended';
      return;
    }
    game.nextAction = 'end';
    game.phase = 'finished';
    room.stage = 'finished';
    room.finishedAt = new Date(now).toISOString();
    room.matchWinnerIndex = room.chips[0] > room.chips[1] ? 0 : 1;
    return;
  }

  game.nextAction = 'end';
  game.phase = 'finished';
  room.stage = 'finished';
  room.finishedAt = new Date(now).toISOString();
  room.matchWinnerIndex = room.chips[0] > room.chips[1] ? 0 : 1;
}

function resolveRound(room, game, now) {
  const card0 = game.moves[0];
  const card1 = game.moves[1];
  if (!card0 || !card1) return false;
  const outcome = outcomeForTypes(card0.type, card1.type);
  // Keep a slightly trimmed outcome in the persisted log.
  const cleanOutcome = { ...outcome };
  delete cleanOutcome._hasCitizen;
  game.rounds.push({
    round: game.round,
    cards: [card0.type, card1.type],
    outcome: cleanOutcome
  });
  finishRound(room, game, cleanOutcome, now);
  return true;
}

export function normalizeRoom(room, now = Date.now()) {
  if (room.stage !== 'playing' || !room.gameNumber) return false;
  const game = room.games[room.gameNumber - 1];
  if (!game || game.phase !== 'resolved' || !game.roundResolvedAt) return false;
  if (now - game.roundResolvedAt < DRAW_RESOLVE_MS) return false;
  startNextRound(room, game);
  return true;
}

export function applyReady(room, viewerIndex) {
  if (room.stage === 'abandoned' || room.stage === 'finished') {
    return { error: 'room_over' };
  }

  if (room.stage === 'ready') {
    if (room.ready[viewerIndex]) return { changed: false, waiting: true };
    room.ready[viewerIndex] = true;
    if (room.ready[0] && room.ready[1]) {
      startGame(room, 1);
    }
    return { changed: true };
  }

  if (room.stage === 'playing') {
    const game = room.games[room.gameNumber - 1];
    if (!game || game.phase !== 'game-ended') return { error: 'not_between_games' };
    if (room.ready[viewerIndex]) return { changed: false, waiting: true };
    room.ready[viewerIndex] = true;
    if (room.ready[0] && room.ready[1]) {
      const nextNumber = room.gameNumber + 1;
      if (nextNumber > MATCH_GAMES + 1) return { error: 'room_over' };
      startGame(room, nextNumber);
    }
    return { changed: true };
  }

  return { error: 'room_unavailable' };
}

export function applyMove(room, viewerIndex, gameNumber, roundNumber, cardId) {
  if (room.stage !== 'playing') return { error: 'not_playing' };
  const game = room.games[room.gameNumber - 1];
  if (!game) return { error: 'no_game' };
  if (game.phase !== 'waiting-lead' && game.phase !== 'waiting-follow') {
    return { error: 'not_move_phase' };
  }
  if (Number(gameNumber) !== game.number || Number(roundNumber) !== game.round) {
    return { error: 'stale_move' };
  }
  const leadIndex = leadIndexForGame(game, game.round);
  if (game.phase === 'waiting-lead' && viewerIndex !== leadIndex) {
    return { error: 'waiting_for_leader' };
  }
  if (game.phase === 'waiting-follow' && viewerIndex === leadIndex) {
    return { error: 'waiting_for_follower' };
  }
  if (game.moves[viewerIndex]) return { error: 'already_moved' };
  if (typeof cardId !== 'string') return { error: 'invalid_card' };
  const hand = game.hands[viewerIndex];
  const cardIndex = hand.findIndex(card => card.id === cardId);
  if (cardIndex < 0) return { error: 'card_not_in_hand' };
  const [card] = hand.splice(cardIndex, 1);
  game.moves[viewerIndex] = { ...card, at: new Date().toISOString() };

  if (game.phase === 'waiting-lead') {
    game.phase = 'waiting-follow';
  } else {
    resolveRound(room, game, Date.now());
  }
  return { changed: true };
}

export function applyLeave(room, viewerIndex) {
  if (room.stage === 'finished' || room.stage === 'abandoned') {
    return { changed: false };
  }
  room.stage = 'abandoned';
  room.abandonedBy = room.players[viewerIndex].id;
  return { changed: true };
}

function roundView(round, viewerIndex) {
  const outcome = round.outcome;
  return {
    round: round.round,
    playerType: round.cards[viewerIndex],
    aiType: round.cards[1 - viewerIndex],
    draw: outcome.draw,
    winningRole: outcome.side,
    label: outcome.label,
    detail: outcome.detail,
    stamp: outcome.stamp
  };
}

function gameView(game, viewerIndex) {
  return {
    number: game.number,
    playerRole: game.roles[viewerIndex],
    opponentRole: game.roles[1 - viewerIndex],
    finished: !!game.finished,
    playerWon: game.finished ? game.winnerIndex === viewerIndex : false,
    chipsAwarded: game.chipsAwarded || 0,
    rounds: game.rounds.map(round => roundView(round, viewerIndex)),
    nextAction: game.nextAction || null,
    phase: game.phase
  };
}

function currentView(room, game, viewerIndex) {
  const opponentIndex = 1 - viewerIndex;
  const revealed = ['resolved', 'game-ended', 'finished'].includes(game.phase);
  const leadIndex = leadIndexForGame(game, game.round);
  const yourMove = game.moves[viewerIndex];
  const opponentMove = game.moves[opponentIndex];
  const youCanMove =
    (game.phase === 'waiting-lead' && leadIndex === viewerIndex) ||
    (game.phase === 'waiting-follow' && leadIndex !== viewerIndex);

  return {
    number: game.number,
    round: game.round,
    yourRole: game.roles[viewerIndex],
    opponentRole: game.roles[opponentIndex],
    leadRole: game.round % 2 === 1 ? 'emperor' : 'slave',
    leaderIndex: leadIndex,
    youAreLeader: leadIndex === viewerIndex,
    youCanMove,
    yourHand: game.hands[viewerIndex].map(card => ({ id: card.id, type: card.type })),
    opponentHandCount: game.hands[opponentIndex].length,
    yourPlayed: yourMove ? { id: yourMove.id, type: yourMove.type } : null,
    opponentPlayed: revealed && opponentMove ? { id: opponentMove.id, type: opponentMove.type } : null,
    opponentHasPlayed: !!opponentMove,
    revealed,
    result: game.result || null,
    rounds: game.rounds.map(round => roundView(round, viewerIndex)),
    finished: !!game.finished,
    yourWon: game.finished ? game.winnerIndex === viewerIndex : false,
    chipsAwarded: game.chipsAwarded || 0,
    nextAction: game.nextAction || null,
    phase: game.phase
  };
}

export function buildRoomView(room, viewerId) {
  const viewerIndex = playerIndex(room, viewerId);
  if (viewerIndex < 0) return null;
  const opponentIndex = 1 - viewerIndex;
  const viewer = room.players[viewerIndex];
  const opponent = room.players[opponentIndex];
  const activeGame = room.gameNumber > 0 ? room.games[room.gameNumber - 1] : null;

  const roleA = room.rolesA;
  const baseRoles = viewerIndex === 0 ? roleA : roleA.map(opposite);
  const extraAllocated = !!(
    room.gameNumber >= MATCH_GAMES + 1 ||
    (activeGame && activeGame.number === MATCH_GAMES &&
      activeGame.phase === 'game-ended' && activeGame.nextAction === 'tiebreak')
  );
  const roles = extraAllocated
    ? baseRoles.concat([viewerIndex === 0 ? room.extraRoleA : opposite(room.extraRoleA)])
    : baseRoles;

  const games = [];
  for (let i = 0; i < room.gameNumber; i += 1) {
    const game = room.games[i];
    if (!game || game.phase === 'pending') continue;
    games.push(gameView(game, viewerIndex));
  }

  const current = activeGame ? currentView(room, activeGame, viewerIndex) : null;
  const stagePhase = room.stage === 'ready'
    ? 'waiting-start'
    : (room.stage === 'abandoned' ? 'abandoned' : (room.stage === 'finished' ? 'finished' : (activeGame ? activeGame.phase : 'waiting-start')));

  return {
    roomId: room.id,
    version: Number(room.version) || 1,
    createdAt: room.createdAt,
    mode: room.mode,
    stage: room.stage,
    phase: stagePhase,
    gameNumber: room.gameNumber,
    you: {
      id: viewer.id,
      name: viewer.name,
      code: viewer.code,
      avatar: viewer.avatar,
      seat: viewerIndex,
      chips: room.chips[viewerIndex],
      ready: !!room.ready[viewerIndex]
    },
    opponent: {
      id: opponent.id,
      name: opponent.name,
      code: opponent.code,
      avatar: opponent.avatar,
      seat: opponentIndex,
      chips: room.chips[opponentIndex],
      ready: !!room.ready[opponentIndex]
    },
    chips: [room.chips[viewerIndex], room.chips[opponentIndex]],
    ready: {
      you: !!room.ready[viewerIndex],
      opponent: !!room.ready[opponentIndex],
      both: !!(room.ready[0] && room.ready[1])
    },
    roles,
    extraRole: extraAllocated
      ? (viewerIndex === 0 ? room.extraRoleA : opposite(room.extraRoleA))
      : null,
    suddenDeath: room.gameNumber > MATCH_GAMES,
    games,
    current,
    matchOver: room.stage === 'finished',
    abandonedBy: room.abandonedBy || null,
    createdAt: room.createdAt,
    finishedAt: room.finishedAt || null
  };
}

/**
 * Conditional read-modify-write helper. The handler should return
 * { changed: true } after mutating the draft. Errors are returned without
 * writing the draft.
 */
export async function mutateRoom(roomId, handler) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const key = `room/${roomId}`;
    const existing = await readJsonWithMeta(key);
    if (!existing || !existing.data) return null;
    const draft = structuredClone(existing.data);
    let outcome;
    try {
      outcome = handler(draft) || {};
    } catch (error) {
      console.error('room handler error', error && error.stack ? error.stack : error);
      return { room: existing.data, error: 'room_error' };
    }
    if (outcome.error) return { room: existing.data, ...outcome };
    if (!outcome.changed) return { room: existing.data, changed: false };
    draft.version = (Number(draft.version) || 0) + 1;
    const result = await writeJson(key, draft, { onlyIfMatch: existing.etag });
    if (result.modified) return { room: draft, changed: true, ...outcome };
  }
  throw new Error('room_update_conflict');
}

export async function readRoom(roomId) {
  const key = `room/${roomId}`;
  const existing = await readJsonWithMeta(key);
  return existing && existing.data ? existing.data : null;
}

export async function writeRoom(room) {
  await writeJson(`room/${room.id}`, room);
}

export { ROLE_NAMES };
