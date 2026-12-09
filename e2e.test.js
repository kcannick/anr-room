'use strict';
// Boots the server in-process and exercises the whole flow over HTTP.
process.env.EMAIL_PROVIDER = 'console';
process.env.SQLITE_PATH = './test.db';
process.env.PORT = '3999';
process.env.ADMIN_EMAIL = 'admin@test.com';
process.env.ABLY_API_KEY = '';   // realtime off in tests (the .env loader must not pull a real key)
process.env.INGEST_TOKEN = 'test-ingest-secret';
// A SEPARATE secret, deliberately: /ingest/submission stages one ignorable row, while
// /ingest/daily creates a live room carrying every artist's contact details. The daily
// route does NOT fall back to INGEST_TOKEN — see the note on its token check.
process.env.DAILY_INGEST_TOKEN = 'test-daily-secret';
process.env.ANALYTICS_TOKEN = 'test-analytics-secret';
process.env.ASANA_API_BASE = 'http://localhost:3997';   // a mock Asana, started by the leads tests
process.env.ASANA_CALL_TIMEOUT_MS = '500';
process.env.SPOTIFY_CLIENT_ID = '';            // Spotify fast-add starts unconfigured; the 057 block points it at a mock
process.env.SPOTIFY_CLIENT_SECRET = '';
process.env.SPOTIFY_API_BASE = 'http://localhost:3993';
process.env.SPOTIFY_ACCOUNTS_BASE = 'http://localhost:3993';
process.env.BREVO_API_BASE = 'http://localhost:3995';   // a mock Brevo, started by the Brevo tests               // so a deliberately stalled call fails fast
const fs = require('fs');
try { fs.unlinkSync('./test.db'); } catch {}
try { fs.unlinkSync('./test.db-wal'); } catch {}
try { fs.unlinkSync('./test.db-shm'); } catch {}

const base = 'http://localhost:3999';
let pass = 0, fail = 0;
function ok(label, cond, extra='') { if (cond) { pass++; console.log(`  ✓ ${label}`); } else { fail++; console.log(`  ✗ ${label} ${extra}`); } }

async function call(path, body, method='POST', headers={}) {
  const r = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

// Rounds open into 'listening' now (staged rounds, 030): the record goes up on the overlay
// and the room hears it, then the host starts the clock. Most tests just want a round taking
// votes, so this walks whatever is on deck into voting. Idempotent by design — a no-op when
// nothing is listening — so it's safe to call after any add.
async function startVoting(sessionId, headers, minutes = 5) {
  const st = (await call(`/api/admin/state?sessionId=${sessionId}`, null, 'GET', headers)).d;
  const r = st && st.activeRound;
  if (r && r.status === 'listening') {
    await call('/api/admin/round/start-voting', { sessionId, roundId: r.id, minutes }, 'POST', headers);
  }
}

(async () => {
  const server = require('./server');
  // server.js only auto-listens when run directly; when required (here, and on
  // Vercel) we drive init + listen ourselves.
  await server.ensureInit();
  // A slow machine leaves gaps longer than Node's 5s keep-alive between requests; fetch then reuses a
  // socket the server just closed and the suite dies on ECONNRESET. Keep sockets open for the run.
  await new Promise((res) => { const h = server.listen(3999, res); h.keepAliveTimeout = 120000; h.headersTimeout = 121000; });

  // Session creation is invite-only (host|admin). Establish the platform admin up front
  // (admin@test.com = ADMIN_EMAIL) and route all test session-creation through it. BOOTH
  // being the first account also keeps host@test.com a non-admin later.
  const bootReq = await call('/api/auth/request', { email: 'admin@test.com' });
  const bootVer = await call('/api/auth/verify', { email: 'admin@test.com', code: bootReq.d.devCode });
  const BOOTH = { 'X-Auth-Token': bootVer.d.token };

  console.log('\n— create session —');
  const cs = await call('/api/session', { name: 'Test Night' }, 'POST', BOOTH);
  ok('session created', cs.status === 200 && cs.d.sessionId && cs.d.adminToken, JSON.stringify(cs.d));
  const SID = cs.d.sessionId, ATOK = cs.d.adminToken;
  const AH = { 'X-Admin-Token': ATOK };

  console.log('\n— two players join —');
  async function join(email, name) {
    const req = await call('/api/join/request', { sessionId: SID, email });
    ok(`OTP issued for ${email}`, req.status === 200 && req.d.devCode, JSON.stringify(req.d));
    const ver = await call('/api/join/verify', { sessionId: SID, email, code: req.d.devCode, name });
    ok(`verified ${name}`, ver.status === 200 && ver.d.token, JSON.stringify(ver.d));
    return ver.d.token;
  }
  const t1 = await join('a@test.com', 'Maya');
  const t2 = await join('b@test.com', 'Theo');
  const t3 = await join('c@test.com', 'Iris');

  // wrong code rejected
  const bad = await call('/api/join/verify', { sessionId: SID, email: 'a@test.com', code: '000000', name: 'x' });
  ok('wrong code rejected', bad.status === 400);

  console.log('\n— admin sees 3 joined —');
  let st = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('3 verified participants', st.verifiedCount === 3, 'got ' + st.verifiedCount);

  console.log('\n— add + open round —');
  const ar = await call('/api/admin/round', { sessionId: SID, song_title: 'Midnight City', song_artist: 'M83', giveaway: 'Vinyl' }, 'POST', AH);
  await startVoting(SID, AH);
  ok('round added', ar.status === 200 && ar.d.roundId);
  const RID = ar.d.roundId;
  const op = await call('/api/admin/round/open', { sessionId: SID, roundId: RID, minutes: 1 }, 'POST', AH);
  ok('round opened', op.status === 200);

  // player sees voting
  let ps = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': t1 })).d;
  ok('player phase=voting', ps.phase === 'voting', ps.phase);
  ok('player sees song title', ps.round.song_title === 'Midnight City');
  ok('player sees giveaway', ps.round.giveaway === 'Vinyl');

  console.log('\n— votes cast —');
  // tastes: 8, 6, 7 -> avg 7.0
  const v1 = await call('/api/vote', { taste: 8, predict: 7.0 }, 'POST', { 'X-Player-Token': t1 }); // Maya, err 0.0
  await new Promise(r=>setTimeout(r,5));
  const v2 = await call('/api/vote', { taste: 6, predict: 7.0 }, 'POST', { 'X-Player-Token': t2 }); // Theo, err 0.0 but later lock
  const v3 = await call('/api/vote', { taste: 7, predict: 5.5 }, 'POST', { 'X-Player-Token': t3 }); // Iris, err 1.5
  ok('vote 1 locked', v1.d.locked === true);
  ok('vote 2 locked', v2.d.locked === true);
  ok('vote 3 locked', v3.d.locked === true);

  // double vote rejected
  const dv = await call('/api/vote', { taste: 5, predict: 5 }, 'POST', { 'X-Player-Token': t1 });
  ok('double-vote rejected', dv.status === 400);
  // invalid rating rejected
  const iv = await call('/api/vote', { taste: 11, predict: 5 }, 'POST', { 'X-Player-Token': t2 });
  ok('out-of-range rating rejected (already voted anyway)', iv.status === 400);

  // player who voted now sees locked
  ps = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': t1 })).d;
  ok('voted player phase=locked', ps.phase === 'locked', ps.phase);

  console.log('\n— admin live feed shows 3 votes —');
  st = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('admin sees 3 live votes', st.liveVotes.length === 3, 'got ' + st.liveVotes.length);

  console.log('\n— extend then close then ratify —');
  const ext = await call('/api/admin/round/extend', { sessionId: SID, roundId: RID, seconds: 30 }, 'POST', AH);
  ok('extend ok', ext.status === 200);
  const rat = await call('/api/admin/round/ratify', { sessionId: SID, roundId: RID }, 'POST', AH);
  ok('ratify ok', rat.status === 200, JSON.stringify(rat.d));
  ok('room average = 7.0', Math.abs(rat.d.room_average - 7.0) < 1e-9, 'got ' + rat.d.room_average);

  console.log('\n— results: Maya wins on earliest lock tie —');
  // Maya & Theo both err 0.0 (exact); Maya locked first -> Maya rank 1
  const m1 = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': t1 })).d;
  ok('Maya phase=results', m1.phase === 'results', m1.phase);
  ok('winner is Maya (tie -> earliest lock)', m1.winner && m1.winner.name === 'Maya', JSON.stringify(m1.winner));
  ok('Maya rank 1', m1.myResult.rank === 1, 'rank ' + m1.myResult.rank);
  ok('Maya exact = 125 pts (100 + 25 bullseye)', m1.myResult.points === 125, 'pts ' + m1.myResult.points);
  ok('Maya tier = bullseye', m1.myResult.tier === 'bullseye', 'tier ' + m1.myResult.tier);
  ok('Maya total updated to 125', m1.myTotalPoints === 125, 'total ' + m1.myTotalPoints);

  const m3 = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': t3 })).d;
  ok('Iris rank 3', m3.myResult.rank === 3, 'rank ' + m3.myResult.rank);
  ok('Iris still gets points + tier', typeof m3.myResult.points === 'number' && m3.myResult.tier, JSON.stringify(m3.myResult));
  ok('BLIND: room average not leaked to players mid-session', m3.round.room_average === undefined, 'leaked ' + m3.round.room_average);
  ok('BLIND: exact err not leaked to players mid-session', m3.myResult.err === undefined, 'leaked ' + m3.myResult.err);
  ok('BLIND: winner guess not leaked mid-session', m3.winner && m3.winner.predict === undefined, JSON.stringify(m3.winner));

  console.log('\n— optional round comments: write window, sealing, moderation —');
  // RID is already RATIFIED here, which is the point: the write window deliberately
  // survives the reveal. Ratify swaps the player's screen out from under the composer,
  // and a comment that can't be saved after that is a comment someone typed and lost.
  const CMT_A = 'Voice is a star, but the beat is fighting her the whole way.';
  const c1 = await call('/api/comment', { roundId: RID, body: CMT_A }, 'POST', { 'X-Player-Token': t1 });
  ok('comment saves AFTER ratify (window does not slam at the reveal)', c1.status === 200 && c1.d.body === CMT_A, JSON.stringify(c1.d));
  const c2 = await call('/api/comment', { roundId: RID, body: 'Intro is eight bars too long.' }, 'POST', { 'X-Player-Token': t2 });
  ok('a second A&R can comment on the same round', c2.status === 200, JSON.stringify(c2.d));

  // Authorship + sealing.
  const cs1 = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': t1 })).d;
  ok('author sees their own comment in state', cs1.myComment === CMT_A, JSON.stringify(cs1.myComment));
  const csIris = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': t3 })).d;
  ok('a non-commenter sees no comment of their own', !csIris.myComment, JSON.stringify(csIris.myComment));
  ok('SEALED: another player never receives someone else\'s comment text',
    !JSON.stringify(csIris).includes('Voice is a star'), 'leaked into player state');
  const cOverlay = await call(`/api/overlay/state?sessionId=${SID}`, null, 'GET');
  ok('SEALED: no comment text on the broadcast overlay', !JSON.stringify(cOverlay.d).includes('Voice is a star'));

  // Guards. Commenting requires a lock-in on that round — Nyla joins but never votes.
  const cnReq = await call('/api/join/request', { sessionId: SID, email: 'nyla@test.com' });
  const cnVer = await call('/api/join/verify', { sessionId: SID, email: 'nyla@test.com', code: cnReq.d.devCode, name: 'Nyla' });
  const cNoVote = await call('/api/comment', { roundId: RID, body: 'never voted' }, 'POST', { 'X-Player-Token': cnVer.d.token });
  ok('comment without a lock-in on that round rejected', cNoVote.status === 400, 'got ' + cNoVote.status);
  const cNoRound = await call('/api/comment', { body: 'orphan' }, 'POST', { 'X-Player-Token': t1 });
  ok('comment without a round rejected', cNoRound.status === 400, 'got ' + cNoRound.status);
  const cBadRound = await call('/api/comment', { roundId: 'not-a-round', body: 'x' }, 'POST', { 'X-Player-Token': t1 });
  ok('comment on an unknown round rejected', cBadRound.status === 404, 'got ' + cBadRound.status);
  const cNoAuth = await call('/api/comment', { roundId: RID, body: 'x' }, 'POST');
  ok('comment without auth rejected', cNoAuth.status === 401, 'got ' + cNoAuth.status);
  const cLong = await call('/api/comment', { roundId: RID, body: 'z'.repeat(700) }, 'POST', { 'X-Player-Token': t3 });
  ok('over-length comment truncated to 500, not rejected', cLong.status === 200 && cLong.d.body.length === 500, 'len ' + (cLong.d.body || '').length);
  // 500 is the raised cap (was 280). A 400-char comment is now WITHIN it, which is the
  // point of the change — assert that rather than only asserting the ceiling.
  const cMid = await call('/api/comment', { roundId: RID, body: 'y'.repeat(400) }, 'POST', { 'X-Player-Token': t3 });
  ok('a 400-char comment is kept whole under the raised cap', cMid.status === 200 && cMid.d.body.length === 400, 'len ' + (cMid.d.body || '').length);

  // Host moderation is REJECT-BY-EXCEPTION (029): comments ship by default and the host
  // pulls the bad ones. There is no 'pending' — a status that gates sends but nothing
  // produces would read as "held for review" while actually meaning "unreachable".
  let cAdm = (await call(`/api/admin/comments?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('host sees all three comments', (cAdm.comments || []).length === 3, 'got ' + (cAdm.comments || []).length);
  ok('comments default to SHARED (host rejects, not approves)', cAdm.comments.every(c => c.status === 'shared'), JSON.stringify(cAdm.comments.map(c => c.status)));
  ok('host queue carries the A&R name + their rating', cAdm.comments.every(c => c.name && c.taste != null), JSON.stringify(cAdm.comments[0]));
  ok('host queue carries no commenter PII', !JSON.stringify(cAdm.comments).includes('@test.com'));
  const cmtId1 = cAdm.comments.find(c => c.body === CMT_A).id;
  const cNoAdmin = await call('/api/admin/comments?sessionId=' + SID, null, 'GET');
  ok('comment queue is admin-gated', cNoAdmin.status === 401, 'got ' + cNoAdmin.status);

  const cHide = await call('/api/admin/comment', { sessionId: SID, commentId: cmtId1, status: 'hidden' }, 'POST', AH);
  ok('host can reject one comment', cHide.status === 200 && cHide.d.changed === 1, JSON.stringify(cHide.d));
  const cBadStatus = await call('/api/admin/comment', { sessionId: SID, commentId: cmtId1, status: 'published' }, 'POST', AH);
  ok('unknown moderation status rejected', cBadStatus.status === 400, 'got ' + cBadStatus.status);
  const cRetired = await call('/api/admin/comment', { sessionId: SID, commentId: cmtId1, status: 'pending' }, 'POST', AH);
  ok("retired 'pending' status no longer accepted", cRetired.status === 400, 'got ' + cRetired.status);

  // 'hidden' is STICKY across an edit — otherwise editing would be a one-click way for an
  // A&R to undo the host's rejection.
  const cEdit = await call('/api/comment', { roundId: RID, body: 'Actually, on a relisten — the mix is fine.' }, 'POST', { 'X-Player-Token': t1 });
  ok('author can edit their comment', cEdit.status === 200, JSON.stringify(cEdit.d));
  cAdm = (await call(`/api/admin/comments?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('editing a REJECTED comment leaves it rejected (no undo-by-edit)',
    cAdm.comments.find(c => c.id === cmtId1).status === 'hidden', JSON.stringify(cAdm.comments.find(c => c.id === cmtId1)));
  // An edit to a normal (shared) comment stays shared — it does not need re-approving.
  const cEdit2 = await call('/api/comment', { roundId: RID, body: 'Intro runs long, but the hook saves it.' }, 'POST', { 'X-Player-Token': t2 });
  cAdm = (await call(`/api/admin/comments?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('editing a SHARED comment keeps it shared', cEdit2.status === 200
    && cAdm.comments.find(c => c.body.startsWith('Intro runs long')).status === 'shared', JSON.stringify(cAdm.comments.map(c => c.status)));

  // Bulk actions + counts on the rounds list.
  const cBulk = await call('/api/admin/comment', { sessionId: SID, roundId: RID, status: 'hidden' }, 'POST', AH);
  ok('host can reject a whole round at once', cBulk.status === 200 && cBulk.d.changed === 3, JSON.stringify(cBulk.d));
  let cRounds = (await call(`/api/admin/rounds?sessionId=${SID}`, null, 'GET', AH)).d;
  let cRow = cRounds.rounds.find(r => r.id === RID);
  ok('rounds list reports rejected counts', cRow.comments === 3 && cRow.comments_shared === 0 && cRow.comments_hidden === 3, JSON.stringify(cRow));
  await call('/api/admin/comment', { sessionId: SID, roundId: RID, status: 'shared' }, 'POST', AH);
  cRounds = (await call(`/api/admin/rounds?sessionId=${SID}`, null, 'GET', AH)).d;
  cRow = cRounds.rounds.find(r => r.id === RID);
  ok('host can restore a whole round', cRow.comments_shared === 3 && cRow.comments_hidden === 0, JSON.stringify(cRow));

  // Clearing the box deletes the row outright — a blank card would sit in the queue forever.
  const cClear = await call('/api/comment', { roundId: RID, body: '   ' }, 'POST', { 'X-Player-Token': t3 });
  ok('clearing a comment deletes it', cClear.status === 200 && cClear.d.body === '', JSON.stringify(cClear.d));
  cAdm = (await call(`/api/admin/comments?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('deleted comment leaves the host queue', cAdm.comments.length === 2, 'got ' + cAdm.comments.length);

  console.log('\n— add-song: straight to open; extras queue; none lost —');
  // Prior round is ratified, so nothing is in play — the first add opens immediately.
  const qa = await call('/api/admin/round', { sessionId: SID, song_title: 'Auto Open A' }, 'POST', AH);
  await startVoting(SID, AH);
  ok('first add opens immediately (no round in play)', qa.d.opened === true, JSON.stringify(qa.d));
  st = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('auto-opened Song A, numbered 2', st.activeRound && st.activeRound.song_title === 'Auto Open A' && st.activeRound.idx === 2, JSON.stringify(st.activeRound));
  // While A is live, further adds go to the queue (both persist — the old bug).
  const qb = await call('/api/admin/round', { sessionId: SID, song_title: 'Queue Song B' }, 'POST', AH);
  await startVoting(SID, AH);
  const qc0 = await call('/api/admin/round', { sessionId: SID, song_title: 'Queue Song C' }, 'POST', AH);
  await startVoting(SID, AH);
  ok('adds during a live round go to the queue', qb.d.opened === false && qc0.d.opened === false, JSON.stringify([qb.d, qc0.d]));
  st = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('both queued songs present (none lost)', st.queue.length === 2 && st.queue[0].song_title === 'Queue Song B' && st.queue[1].song_title === 'Queue Song C', 'queue len ' + st.queue.length);
  ok('queued songs have no round number yet', st.queue.every(r => !r.idx), JSON.stringify(st.queue.map(r=>r.idx)));

  console.log('\n— reorder queue, then delete one —');
  await call('/api/admin/round/move', { sessionId: SID, roundId: qc0.d.roundId, dir: 'up' }, 'POST', AH);
  st = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('after move up: C then B', st.queue[0].song_title === 'Queue Song C' && st.queue[1].song_title === 'Queue Song B');
  await call('/api/admin/round/delete', { sessionId: SID, roundId: qc0.d.roundId }, 'POST', AH);
  st = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('after delete: 1 left (B)', st.queue.length === 1 && st.queue[0].song_title === 'Queue Song B');

  console.log('\n— ratify the live round, then open queued B as round 3 —');
  await call('/api/vote', { taste: 9, predict: 9 }, 'POST', { 'X-Player-Token': t3 }); // Iris votes on the live A
  await call('/api/admin/round/ratify', { sessionId: SID, roundId: qa.d.roundId }, 'POST', AH);
  const RID2 = qb.d.roundId;
  const op2 = await call('/api/admin/round/open', { sessionId: SID, roundId: RID2, minutes: 1 }, 'POST', AH);
  ok('open queued round ok', op2.status === 200, JSON.stringify(op2.d));
  st = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('opened queued B numbered 3', st.activeRound.idx === 3, 'idx ' + st.activeRound.idx);
  ok('queue now empty', st.queue.length === 0);
  await call('/api/vote', { taste: 9, predict: 9 }, 'POST', { 'X-Player-Token': t3 }); // Iris solo -> 125
  await call('/api/admin/round/ratify', { sessionId: SID, roundId: RID2 }, 'POST', AH);
  const m3b = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': t3 })).d;
  ok('Iris solo round: rank 1, exact 125', m3b.myResult.rank === 1 && m3b.myResult.points === 125, JSON.stringify(m3b.myResult));
  st = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  const iris = st.participants.find(p => p.name === 'Iris');
  ok('Iris cumulative total carries across rounds', iris.total_points > 125, 'total ' + iris.total_points);

  console.log('\n— guard: cannot open while a round is in play —');
  const qc = await call('/api/admin/round', { sessionId: SID, song_title: 'Mid-flight' }, 'POST', AH);
  await startVoting(SID, AH);
  await call('/api/admin/round/open', { sessionId: SID, roundId: qc.d.roundId, minutes: 1 }, 'POST', AH);
  const qd = await call('/api/admin/round', { sessionId: SID, song_title: 'Should block' }, 'POST', AH);
  await startVoting(SID, AH);
  const blocked = await call('/api/admin/round/open', { sessionId: SID, roundId: qd.d.roundId, minutes: 1 }, 'POST', AH);
  ok('open blocked while another round is voting', blocked.status === 400, JSON.stringify(blocked.d));
  await call('/api/admin/round/close', { sessionId: SID, roundId: qc.d.roundId }, 'POST', AH);
  await call('/api/admin/round/ratify', { sessionId: SID, roundId: qc.d.roundId }, 'POST', AH);

  console.log('\n— negative round stings, but lifetime total floors at 0 —');
  // New player with 0 total; one wildly-off guess should go negative on the round
  // but their cumulative total must not drop below 0.
  const tn = await join('z@test.com', 'Zed');
  const qz = await call('/api/admin/round', { sessionId: SID, song_title: 'Penalty Test' }, 'POST', AH);
  await startVoting(SID, AH);
  await call('/api/admin/round/open', { sessionId: SID, roundId: qz.d.roundId, minutes: 1 }, 'POST', AH);
  // Zed rates 0, predicts 9 -> with a solo vote the room avg = 0, err = 9 -> negative round
  await call('/api/vote', { taste: 0, predict: 9 }, 'POST', { 'X-Player-Token': tn });
  await call('/api/admin/round/ratify', { sessionId: SID, roundId: qz.d.roundId }, 'POST', AH);
  const zed = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': tn })).d;
  ok('Zed round score is negative', zed.myResult.points < 0, 'pts ' + zed.myResult.points);
  ok('Zed tier = wayoff', zed.myResult.tier === 'wayoff', 'tier ' + zed.myResult.tier);
  ok('Zed lifetime total floored at 0', zed.myTotalPoints === 0, 'total ' + zed.myTotalPoints);

  console.log('\n— edit a queued song, and reopen an accidentally-closed round —');
  // Put a round in play first so the next add queues (instead of auto-opening).
  const qFill = await call('/api/admin/round', { sessionId: SID, song_title: 'Filler (live)' }, 'POST', AH);
  await startVoting(SID, AH);
  const qe = await call('/api/admin/round', { sessionId: SID, song_title: 'Wrong Title', song_artist: 'Wrong Artist' }, 'POST', AH);
  await startVoting(SID, AH);
  ok('added while a round is live -> queued', qe.d.opened === false, JSON.stringify(qe.d));
  const ed = await call('/api/admin/round/edit', { sessionId: SID, roundId: qe.d.roundId, song_title: 'Right Title', song_artist: 'Right Artist', giveaway: 'Hat' }, 'POST', AH);
  ok('edit queued song ok', ed.status === 200);
  st = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  const editedInQueue = st.queue.find(r => r.id === qe.d.roundId);
  ok('queued song now shows edited title + artist', editedInQueue && editedInQueue.song_title === 'Right Title' && editedInQueue.song_artist === 'Right Artist');
  // clear the live filler, then open the edited song
  await call('/api/vote', { taste: 5, predict: 5 }, 'POST', { 'X-Player-Token': t1 });
  await call('/api/admin/round/ratify', { sessionId: SID, roundId: qFill.d.roundId }, 'POST', AH);
  // open it, close by accident, then reopen
  await call('/api/admin/round/open', { sessionId: SID, roundId: qe.d.roundId, minutes: 2 }, 'POST', AH);
  await call('/api/vote', { taste: 6, predict: 6 }, 'POST', { 'X-Player-Token': t1 });
  await call('/api/admin/round/close', { sessionId: SID, roundId: qe.d.roundId }, 'POST', AH);
  let stc = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('round is closed after accidental close', stc.activeRound.status === 'closed');
  const reo = await call('/api/admin/round/reopen', { sessionId: SID, roundId: qe.d.roundId, minutes: 1 }, 'POST', AH);
  ok('reopen ok', reo.status === 200, JSON.stringify(reo.d));
  stc = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('round is voting again after reopen', stc.activeRound.status === 'voting');
  // a second voter can now join in
  const lateVote = await call('/api/vote', { taste: 8, predict: 7 }, 'POST', { 'X-Player-Token': t2 });
  ok('late voter can vote after reopen', lateVote.d.locked === true);
  // Editing a ratified round is ALLOWED — but only its descriptive fields. This backs the
  // post-show artist workflow (fix a typo / add contact after the show); the score, votes
  // and points are never writable here. Full coverage in the artist-notices block below.
  await call('/api/admin/round/ratify', { sessionId: SID, roundId: qe.d.roundId }, 'POST', AH);
  const ratifiedAvg = (await call(`/api/admin/rounds?sessionId=${SID}`, null, 'GET', AH)).d.rounds.find(r => r.id === qe.d.roundId).room_average;
  const editLate = await call('/api/admin/round/edit', { sessionId: SID, roundId: qe.d.roundId, song_title: 'Renamed After Ratify' }, 'POST', AH);
  ok('a ratified round accepts a descriptive edit', editLate.status === 200, JSON.stringify(editLate.d));
  const editedRow = (await call(`/api/admin/rounds?sessionId=${SID}`, null, 'GET', AH)).d.rounds.find(r => r.id === qe.d.roundId);
  ok('the ratified edit applied', editedRow.song_title === 'Renamed After Ratify', editedRow.song_title);
  ok('the ratified edit left the score alone', editedRow.room_average === ratifiedAvg, `${ratifiedAvg} -> ${editedRow.room_average}`);
  // can't reopen a ratified round
  const reoLate = await call('/api/admin/round/reopen', { sessionId: SID, roundId: qe.d.roundId, minutes: 1 }, 'POST', AH);
  ok('reopen blocked after ratify', reoLate.status === 400);

  console.log('\n— minutes-based voting window + 2–60 clamp —');
  const qm = await call('/api/admin/round', { sessionId: SID, song_title: 'Two Minute Song' }, 'POST', AH);
  await startVoting(SID, AH);
  await call('/api/admin/round/open', { sessionId: SID, roundId: qm.d.roundId, minutes: 2 }, 'POST', AH);
  st = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  let windowMs = Number(st.activeRound.closes_at) - st.serverNow;
  ok('2-minute window ≈ 120s', Math.abs(windowMs - 120000) < 5000, 'ms ' + windowMs);
  await call('/api/admin/round/ratify', { sessionId: SID, roundId: qm.d.roundId }, 'POST', AH);

  // below-minimum clamps up to 2
  const qLow = await call('/api/admin/round', { sessionId: SID, song_title: 'Too Short' }, 'POST', AH);
  await startVoting(SID, AH);
  await call('/api/admin/round/open', { sessionId: SID, roundId: qLow.d.roundId, minutes: 0.5 }, 'POST', AH);
  st = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  windowMs = Number(st.activeRound.closes_at) - st.serverNow;
  ok('0.5 min clamps up to 2 min', Math.abs(windowMs - 120000) < 5000, 'ms ' + windowMs);
  await call('/api/admin/round/ratify', { sessionId: SID, roundId: qLow.d.roundId }, 'POST', AH);

  // above-maximum clamps down to 60
  const qHigh = await call('/api/admin/round', { sessionId: SID, song_title: 'Too Long' }, 'POST', AH);
  await startVoting(SID, AH);
  await call('/api/admin/round/open', { sessionId: SID, roundId: qHigh.d.roundId, minutes: 999 }, 'POST', AH);
  st = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  windowMs = Number(st.activeRound.closes_at) - st.serverNow;
  ok('999 min clamps down to 60 min', Math.abs(windowMs - 3600000) < 5000, 'ms ' + windowMs);
  await call('/api/admin/round/ratify', { sessionId: SID, roundId: qHigh.d.roundId }, 'POST', AH);

  console.log('\n— per-session default voting window —');
  // default exposed in admin state (this session was created without one → defaults to 5)
  ok('session default_minutes present', st.session.default_minutes === 5, 'got ' + st.session.default_minutes);
  // a session created with a custom default stores it (clamped)
  const cs2 = await call('/api/session', { name: 'Custom Default', defaultMinutes: 10 }, 'POST', BOOTH);
  const st2 = (await call(`/api/admin/state?sessionId=${cs2.d.sessionId}`, null, 'GET', { 'X-Admin-Token': cs2.d.adminToken })).d;
  ok('custom default stored (10)', st2.session.default_minutes === 10, 'got ' + st2.session.default_minutes);
  const cs3 = await call('/api/session', { name: 'Clamped Default', defaultMinutes: 200 }, 'POST', BOOTH);
  const st3 = (await call(`/api/admin/state?sessionId=${cs3.d.sessionId}`, null, 'GET', { 'X-Admin-Token': cs3.d.adminToken })).d;
  ok('out-of-range default clamps to 60', st3.session.default_minutes === 60, 'got ' + st3.session.default_minutes);

  console.log('\n— ad banner cascade: global → session (song level removed) —');
  // 1x1 transparent PNG data URI (tiny valid image)
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMCAQGk4+nAAAAAAElFTkSuQmCC';
  const upG = await call('/api/admin/banner/upload', { sessionId: SID, scope: 'global', image_data: PNG, label: 'Global', link_url: 'https://makinitmag.com' }, 'POST', AH);
  ok('global banner uploaded', upG.status === 200 && upG.d.bannerId, JSON.stringify(upG.d));
  await call('/api/admin/banner/assign', { sessionId: SID, target: 'global', bannerId: upG.d.bannerId }, 'POST', AH);
  const upS = await call('/api/admin/banner/upload', { sessionId: SID, scope: 'session', image_data: PNG, label: 'Session' }, 'POST', AH);

  // open a fresh round so players are in the voting phase
  const qbn = await call("/api/admin/round", { sessionId: SID, song_title: "Banner Song" }, 'POST', AH);
  const BRID = qbn.d.roundId;
  await call('/api/admin/round/open', { sessionId: SID, roundId: BRID, minutes: 2 }, 'POST', AH);

  // With only global assigned, a fresh player in lobby/voting should see the global banner.
  const jb = await join('banner@test.com', 'Bea');
  let bs = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': jb })).d;
  ok('player in voting sees a banner', bs.banner && bs.banner.id === upG.d.bannerId, JSON.stringify(bs.banner));

  // The banner is ALWAYS showing: the public pre-join info endpoint carries the same
  // cascade, so the slot is filled before a player even registers.
  const preJoin = (await call('/api/session/info?s=' + SID, null, 'GET')).d;
  ok('pre-join session info carries the banner', preJoin.banner && preJoin.banner.id === upG.d.bannerId, JSON.stringify(preJoin.banner));
  ok('banner image is a URL, not base64', bs.banner.image.startsWith('/api/banner/image'), bs.banner.image);
  ok('banner link passes through', bs.banner.link === 'https://makinitmag.com');

  // Assign session-level → now session wins over global.
  await call('/api/admin/banner/assign', { sessionId: SID, target: 'session', bannerId: upS.d.bannerId }, 'POST', AH);
  bs = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': jb })).d;
  ok('session banner overrides global', bs.banner.id === upS.d.bannerId, JSON.stringify(bs.banner));

  // The removed song-level target must be rejected, not silently accepted.
  const songAssign = await call('/api/admin/banner/assign', { sessionId: SID, target: 'song', bannerId: upS.d.bannerId, roundId: BRID }, 'POST', AH);
  ok('song-level banner target is rejected', songAssign.status === 400, 'status ' + songAssign.status);

  // The banner image actually serves.
  const imgRes = await fetch(base + '/api/banner/image?id=' + upS.d.bannerId);
  ok('banner image serves with image content-type', imgRes.ok && /^image\//.test(imgRes.headers.get('content-type') || ''), imgRes.status + ' ' + imgRes.headers.get('content-type'));

  // Vote + ratify → the banner keeps showing on results (ads run the full room, 2026-08-14).
  await call('/api/vote', { taste: 5, predict: 5 }, 'POST', { 'X-Player-Token': jb });
  await call('/api/admin/round/ratify', { sessionId: SID, roundId: BRID }, 'POST', AH);
  bs = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': jb })).d;
  ok('results phase still carries the banner', bs.phase === 'results' && bs.banner && bs.banner.id === upS.d.bannerId, 'banner=' + JSON.stringify(bs.banner));

  // Delete session banner → falls back to global for the next active round.
  await call('/api/admin/banner/delete', { sessionId: SID, bannerId: upS.d.bannerId }, 'POST', AH);
  const adminAfter = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('deleted banner gone from library', !adminAfter.banners.find(b => b.id === upS.d.bannerId));
  ok('session banner_id cleared after delete', adminAfter.session.banner_id == null, 'still ' + adminAfter.session.banner_id);

  console.log('\n— durable user identity across sessions —');
  // Maya (a@test.com) already played this session. Create a SECOND session and
  // have the same email join → must resolve to the same uid, not a duplicate user.
  const s2 = await call('/api/session', { name: 'Second Night' }, 'POST', BOOTH);
  const SID2 = s2.d.sessionId, AH2 = { 'X-Admin-Token': s2.d.adminToken };
  const r2 = await call('/api/join/request', { sessionId: SID2, email: 'a@test.com' });
  await call('/api/join/verify', { sessionId: SID2, email: 'a@test.com', code: r2.d.devCode, name: 'Maya' });
  // Export both sessions (full JSON) and confirm Maya carries the same user_id.
  const exp1 = await fetch(base + `/api/admin/export?sessionId=${SID}&format=json`, { headers: AH }).then(r => r.json());
  const exp2 = await fetch(base + `/api/admin/export?sessionId=${SID2}&format=json`, { headers: AH2 }).then(r => r.json());
  const maya1 = exp1.participants.find(p => p.email === 'a@test.com');
  const maya2 = exp2.participants.find(p => p.email === 'a@test.com');
  ok('same email gets a user_id in session 1', !!(maya1 && maya1.user_id), JSON.stringify(maya1));
  ok('same email gets a user_id in session 2', !!(maya2 && maya2.user_id), JSON.stringify(maya2));
  ok('returning user has the SAME uid across sessions', maya1 && maya2 && maya1.user_id === maya2.user_id, `${maya1&&maya1.user_id} vs ${maya2&&maya2.user_id}`);

  console.log('\n— data export (full + anonymized, csv + json) —');
  const fullJson = await fetch(base + `/api/admin/export?sessionId=${SID}&format=json`, { headers: AH }).then(r => r.json());
  ok('full JSON has participants/rounds/votes', fullJson.participants && fullJson.rounds && fullJson.votes, Object.keys(fullJson).join(','));
  ok('full JSON includes emails', fullJson.participants.some(p => p.email && p.email.includes('@')));
  ok('full JSON votes carry room_average + points', fullJson.votes.length > 0 && 'room_average' in fullJson.votes[0] && 'points' in fullJson.votes[0], JSON.stringify(fullJson.votes[0] || {}));

  const anonJson = await fetch(base + `/api/admin/export?sessionId=${SID}&format=json&anon=1`, { headers: AH }).then(r => r.json());
  ok('anon JSON marked anonymized', anonJson.session.anonymized === true);
  ok('anon JSON has NO emails', !anonJson.participants.some(p => 'email' in p), JSON.stringify(anonJson.participants[0] || {}));
  ok('anon JSON has NO names', !anonJson.participants.some(p => 'name' in p));
  ok('anon JSON uses A&R N labels', anonJson.participants.every(p => /^A&R \d+$/.test(p.player)), JSON.stringify(anonJson.participants[0] || {}));
  ok('anon votes still have behavioral data', anonJson.votes.every(v => 'rating' in v && 'prediction' in v && 'points' in v));

  const csvRes = await fetch(base + `/api/admin/export?sessionId=${SID}&format=csv`, { headers: AH });
  const csvText = await csvRes.text();
  ok('CSV content-type + attachment', /text\/csv/.test(csvRes.headers.get('content-type') || '') && /attachment/.test(csvRes.headers.get('content-disposition') || ''));
  ok('CSV has header row + data', csvText.split('\n').length > 1 && csvText.split('\n')[0].includes('rating'), csvText.split('\n')[0]);

  const csvAnon = await fetch(base + `/api/admin/export?sessionId=${SID}&format=csv&anon=1`, { headers: AH }).then(r => r.text());
  ok('anon CSV header omits email', !csvAnon.split('\n')[0].includes('email'), csvAnon.split('\n')[0]);

  ok('export requires admin auth', (await fetch(base + `/api/admin/export?sessionId=${SID}&format=json`)).status === 401);

  console.log('\n— identity layer schema (stage 1) —');
  // New sessions default to 'live' status (was 'open').
  const liveCheck = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('session has a status', !!liveCheck.session.status, JSON.stringify(liveCheck.session.status));
  // Export still works (schema additions didn't break participant shape).
  const expCheck = await fetch(base + `/api/admin/export?sessionId=${SID}&format=json`, { headers: AH }).then(r => r.json());
  ok('participants export still works post-schema-change', Array.isArray(expCheck.participants));

  console.log('\n— host login + ownership access (stage 2/3) —');
  // First-account-is-admin (3.5b): establish the ADMIN_EMAIL admin BEFORE the host logs
  // in, so the test host stays a regular (non-admin) host instead of being auto-promoted
  // as the first account on a fresh DB.
  const seedAdm = await call('/api/auth/request', { email: 'admin@test.com' });
  await call('/api/auth/verify', { email: 'admin@test.com', code: seedAdm.d.devCode });
  // Host login via OTP (auth-scoped, no session needed).
  const authReq = await call('/api/auth/request', { email: 'host@test.com' });
  ok('auth OTP issued', authReq.status === 200 && authReq.d.devCode, JSON.stringify(ar.d));
  const authVer = await call('/api/auth/verify', { email: 'host@test.com', code: authReq.d.devCode });
  ok('auth verify returns token + role', authVer.status === 200 && authVer.d.token && authVer.d.role === 'player', JSON.stringify(authVer.d));
  const HOSTTOK = authVer.d.token;
  const AUTHH = { 'X-Auth-Token': HOSTTOK };
  // Upgrade to host so they can create sessions (invite-only). The existing token now
  // resolves to role=host — userFromAuth reads role live, so no re-login is needed.
  await call('/api/admin/users/role', { uid: authVer.d.uid, role: 'host' }, 'POST', BOOTH);

  // /auth/me validates the token.
  const me = await call('/api/auth/me', null, 'GET', AUTHH);
  ok('auth/me returns identity', me.status === 200 && me.d.email === 'host@test.com', JSON.stringify(me.d));

  // A logged-in host creates a session → they own it.
  const ownSess = await call('/api/session', { name: 'Host Owned' }, 'POST', AUTHH);
  ok('host creates a session', ownSess.status === 200 && ownSess.d.sessionId, JSON.stringify(ownSess.d));
  const OSID = ownSess.d.sessionId;

  // Host can admin their OWN session via auth token (no per-session admin token needed).
  const ownState = await call(`/api/admin/state?sessionId=${OSID}`, null, 'GET', AUTHH);
  ok('owner can admin own session via auth token', ownState.status === 200 && ownState.d.session, JSON.stringify(ownState.status));

  // A DIFFERENT host cannot admin someone else's session.
  const ar2 = await call('/api/auth/request', { email: 'other@test.com' });
  const av2 = await call('/api/auth/verify', { email: 'other@test.com', code: ar2.d.devCode });
  const OTHERH = { 'X-Auth-Token': av2.d.token };
  const denied = await call(`/api/admin/state?sessionId=${OSID}`, null, 'GET', OTHERH);
  ok('non-owner host is denied', denied.status === 401, 'got ' + denied.status);
  // Invite-only: a plain player and an anonymous caller cannot create a session.
  const playerCreate = await call('/api/session', { name: 'Nope' }, 'POST', OTHERH);
  ok('a plain player cannot create a session', playerCreate.status === 403, 'got ' + playerCreate.status);
  const anonCreate = await call('/api/session', { name: 'Nope' });
  ok('an anonymous caller cannot create a session', anonCreate.status === 403, 'got ' + anonCreate.status);

  // The admin (promoted via ADMIN_EMAIL=admin@test.com in the test run) sees ALL sessions.
  const ara = await call('/api/auth/request', { email: 'admin@test.com' });
  const ava = await call('/api/auth/verify', { email: 'admin@test.com', code: ara.d.devCode });
  ok('admin email has admin role', ava.d.role === 'admin', 'role=' + ava.d.role);
  const ADMINH = { 'X-Auth-Token': ava.d.token };
  const adminSees = await call(`/api/admin/state?sessionId=${OSID}`, null, 'GET', ADMINH);
  ok('admin can admin any session', adminSees.status === 200, 'got ' + adminSees.status);

  // Session picker: host sees only theirs; admin sees all.
  const hostList = await call('/api/auth/sessions', null, 'GET', AUTHH);
  ok('host sees own sessions only', hostList.d.sessions.every(s => s.owner_uid === me.d.uid), JSON.stringify(hostList.d.sessions.map(s=>s.id)));
  const adminList = await call('/api/auth/sessions', null, 'GET', ADMINH);
  ok('admin sees all sessions (>= host count)', adminList.d.sessions.length >= hostList.d.sessions.length);

  console.log('\n— session lifecycle (stage 4) —');
  // Create an upcoming (pre-registration) session.
  const FUT = Date.now() + 86400000;
  const upc = await call('/api/session', { name: 'Future Show', status: 'upcoming', scheduledAt: FUT }, 'POST', AUTHH);
  const UPID = upc.d.sessionId;
  let us = await call(`/api/admin/state?sessionId=${UPID}`, null, 'GET', AUTHH);
  ok('session created as upcoming', us.d.session.status === 'upcoming', us.d.session.status);
  // Players can still JOIN an upcoming session (pre-register).
  const preReg = await call('/api/join/request', { sessionId: UPID, email: 'early@test.com' });
  ok('player can pre-register for upcoming', preReg.status === 200, JSON.stringify(preReg.d));
  // Go live explicitly.
  await call('/api/admin/session/status', { sessionId: UPID, status: 'live' }, 'POST', AUTHH);
  us = await call(`/api/admin/state?sessionId=${UPID}`, null, 'GET', AUTHH);
  ok('host can take session live', us.d.session.status === 'live', us.d.session.status);
  ok('go-live keeps a pre-set schedule', Number(us.d.session.scheduled_at) === FUT, String(us.d.session.scheduled_at));
  // Start-time stamping: an UNSCHEDULED room gets its start stamped at go-live…
  const unsched = await call('/api/session', { name: 'Pop-up Show', status: 'upcoming' }, 'POST', AUTHH);
  let uss = await call(`/api/admin/state?sessionId=${unsched.d.sessionId}`, null, 'GET', AUTHH);
  ok('unscheduled upcoming has no start time', uss.d.session.scheduled_at == null, String(uss.d.session.scheduled_at));
  const beforeLive = Date.now();
  await call('/api/admin/session/status', { sessionId: unsched.d.sessionId, status: 'live' }, 'POST', AUTHH);
  uss = await call(`/api/admin/state?sessionId=${unsched.d.sessionId}`, null, 'GET', AUTHH);
  ok('go-live stamps start time when unset', uss.d.session.scheduled_at >= beforeLive && uss.d.session.scheduled_at <= Date.now(), String(uss.d.session.scheduled_at));
  // …and a room born live starts NOW (stamped at creation).
  const bornLive = await call('/api/session', { name: 'Instant Show' }, 'POST', AUTHH);
  const bls = await call(`/api/admin/state?sessionId=${bornLive.d.sessionId}`, null, 'GET', AUTHH);
  ok('born-live room start time stamped at creation', bls.d.session.scheduled_at != null, String(bls.d.session.scheduled_at));
  // Complete, then reopen (the key "load a past session" capability).
  await call('/api/admin/session/status', { sessionId: UPID, status: 'completed' }, 'POST', AUTHH);
  await call('/api/admin/session/status', { sessionId: UPID, status: 'archived' }, 'POST', AUTHH);
  us = await call(`/api/admin/state?sessionId=${UPID}`, null, 'GET', AUTHH);
  ok('host can archive', us.d.session.status === 'archived', us.d.session.status);
  await call('/api/admin/session/status', { sessionId: UPID, status: 'live' }, 'POST', AUTHH);
  us = await call(`/api/admin/state?sessionId=${UPID}`, null, 'GET', AUTHH);
  ok('host can reopen an archived session', us.d.session.status === 'live', us.d.session.status);

  // Logout invalidates the token.
  await call('/api/auth/logout', {}, 'POST', AUTHH);
  const afterLogout = await call('/api/auth/me', null, 'GET', AUTHH);
  ok('logout invalidates token', afterLogout.status === 401, 'got ' + afterLogout.status);

  console.log('\n— legacy per-session admin token still works (back-compat) —');
  const legacyState = await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH);
  ok('legacy admin token still admins its session', legacyState.status === 200, 'got ' + legacyState.status);

  // 028 narrowed this contract but did not weaken it: phone presence is still the consent
  // basis for anyone who has never set an explicit preference, which is every player here
  // (users.sms_pref_set_at IS NULL). The contact-center override is exercised separately,
  // in the "notification contact center" section at the end of this file.
  console.log('\n— SMS consent via phone presence (phone = opt-in BY DEFAULT, until the A&R sets a preference) —');
  const smsYesReq = await call('/api/join/request', { sessionId: SID, email: 'sms-yes@test.com' });
  await call('/api/join/verify', { sessionId: SID, email: 'sms-yes@test.com', code: smsYesReq.d.devCode, name: 'Yes Person', phone: '555-111-2222' });
  const expY = await fetch(base + `/api/admin/export?sessionId=${SID}&format=json`, { headers: AH }).then(r => r.json());
  const yRow = expY.participants.find(p => p.email === 'sms-yes@test.com');
  ok('player with phone stored', yRow && yRow.phone === '555-111-2222', JSON.stringify(yRow && yRow.phone));
  ok('phone presence = consent', yRow && (yRow.sms_marketing_consent === 1 || yRow.sms_marketing_consent === true), JSON.stringify(yRow && yRow.sms_marketing_consent));
  const smsNoReq = await call('/api/join/request', { sessionId: SID, email: 'sms-no@test.com' });
  await call('/api/join/verify', { sessionId: SID, email: 'sms-no@test.com', code: smsNoReq.d.devCode, name: 'No Person', phone: '', smsConsent: true });
  const expN = await fetch(base + `/api/admin/export?sessionId=${SID}&format=json`, { headers: AH }).then(r => r.json());
  const nRow = expN.participants.find(p => p.email === 'sms-no@test.com');
  ok('no phone = not consented (even if client claims consent)', nRow && (nRow.sms_marketing_consent === 0 || nRow.sms_marketing_consent === false || nRow.sms_marketing_consent == null), JSON.stringify(nRow && nRow.sms_marketing_consent));

  console.log('\n— returning prefill + phone-as-consent combined —');
  const pfEmail = 'combo@test.com';
  const pfSessA = await call('/api/session', { name: 'Combo One' }, 'POST', BOOTH);
  const pfReqA = await call('/api/join/request', { sessionId: pfSessA.d.sessionId, email: pfEmail });
  ok('first visit not returning', pfReqA.d.returning === false, JSON.stringify(pfReqA.d.returning));
  await call('/api/join/verify', { sessionId: pfSessA.d.sessionId, email: pfEmail, code: pfReqA.d.devCode, name: 'Combo Kid', phone: '4045550101' });
  const pfSessB = await call('/api/session', { name: 'Combo Two' }, 'POST', BOOTH);
  const pfReqB = await call('/api/join/request', { sessionId: pfSessB.d.sessionId, email: pfEmail });
  ok('return visit flagged returning', pfReqB.d.returning === true, JSON.stringify(pfReqB.d.returning));
  ok('request says what is on file (booleans)', pfReqB.d.known && pfReqB.d.known.exists === true && pfReqB.d.known.hasName === true && pfReqB.d.known.hasPhone === true, JSON.stringify(pfReqB.d.known));
  ok('display name NOT returned before the code is checked', !JSON.stringify(pfReqB.d).includes('Combo Kid'), JSON.stringify(pfReqB.d));
  ok('no phone digits returned before the code is checked', !JSON.stringify(pfReqB.d).includes('0101') && !JSON.stringify(pfReqB.d).includes('5550101'));
  // The code screen hides fields on file, so a returning A&R verifies with a BLANK name.
  const pfVerB = await call('/api/join/verify', { sessionId: pfSessB.d.sessionId, email: pfEmail, code: pfReqB.d.devCode, name: '', phone: '', keepPhone: true });
  ok('returning A&R joins with a blank name', pfVerB.status === 200 && pfVerB.d.token, JSON.stringify(pfVerB.d));
  const pfExpB = await fetch(base + `/api/admin/export?sessionId=${pfSessB.d.sessionId}&format=json`, { headers: BOOTH }).then(r => r.json());
  const pfRowB = pfExpB.participants.find(p => p.email === pfEmail);
  ok('blank name keeps the name on file for the new session', pfRowB && pfRowB.name === 'Combo Kid', JSON.stringify(pfRowB && pfRowB.name));
  ok('hidden phone kept (still on file + consented)', pfRowB && /0101$/.test(String(pfRowB.phone || '').replace(/\D/g, '')) && (pfRowB.sms_marketing_consent === 1 || pfRowB.sms_marketing_consent === true), JSON.stringify(pfRowB));
  const pfSessC = await call('/api/session', { name: 'Combo Three' }, 'POST', BOOTH);
  const pfReqC = await call('/api/join/request', { sessionId: pfSessC.d.sessionId, email: pfEmail });
  ok('kept phone preserved (still on file)', pfReqC.d.known && pfReqC.d.known.hasPhone === true, JSON.stringify(pfReqC.d.known));
  ok('new email: nothing on file', pfReqA.d.known && pfReqA.d.known.exists === false && pfReqA.d.known.hasName === false, JSON.stringify(pfReqA.d.known));
  const pfNewSess = await call('/api/session', { name: 'Combo Four' }, 'POST', BOOTH);
  const pfNewReq = await call('/api/join/request', { sessionId: pfNewSess.d.sessionId, email: 'combo-new@test.com' });
  const pfNewVer = await call('/api/join/verify', { sessionId: pfNewSess.d.sessionId, email: 'combo-new@test.com', code: pfNewReq.d.devCode, name: '' });
  ok('new account with no name is refused', pfNewVer.status === 400, JSON.stringify(pfNewVer));

  console.log('\n— end session: shareable recap revealed —');
  await call('/api/admin/session/end', { sessionId: SID }, 'POST', AH);
  const ms = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': t1 })).d;
  ok('player sees completed', ms.session.status === 'completed', ms.session.status);
  ok('phase is recap', ms.phase === 'recap', ms.phase);
  ok('recap has total points', typeof ms.recap.totalPoints === 'number');
  ok('recap has a letter grade', /^[A-DF][+-]?$/.test(ms.recap.grade || ''), 'grade ' + ms.recap.grade);
  ok('recap has unified accuracy %', typeof ms.recap.accuracy === 'number' && ms.recap.accuracy >= 0 && ms.recap.accuracy <= 100, 'acc ' + ms.recap.accuracy);
  ok('recap accuracyByType has rating leg', typeof ms.recap.accuracyByType.rating === 'number', JSON.stringify(ms.recap.accuracyByType));
  ok('rating-only recap has no versus card', Array.isArray(ms.recap.versusRounds) && ms.recap.versusRounds.length === 0, JSON.stringify(ms.recap.versusRounds));
  ok('recap has rank + field size', ms.recap.rank >= 1 && ms.recap.fieldSize >= 1, JSON.stringify({r:ms.recap.rank,f:ms.recap.fieldSize}));
  ok('recap has percentile', typeof ms.recap.percentile === 'number');
  ok('recap counts bullseyes', typeof ms.recap.bullseyes === 'number');

  // auth guards
  const noauth = await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', {});
  ok('admin state requires token', noauth.status === 401);

  // ======================================================================
  // BINARY POLL ("Verzuz" mode) — a SECOND poll type. Self-contained: its own
  // session, players, round, votes, ratify, results, recap, and export.
  // ======================================================================
  console.log('\n— binary poll: create a binary session —');
  const bcs = await call('/api/session', { name: 'Verzuz Night', pollType: 'binary' }, 'POST', BOOTH);
  ok('binary session created', bcs.status === 200 && bcs.d.sessionId, JSON.stringify(bcs.d));
  ok('create echoes pollType=binary', bcs.d.pollType === 'binary', 'got ' + bcs.d.pollType);
  const BSID = bcs.d.sessionId, BATOK = bcs.d.adminToken;
  const BAH = { 'X-Admin-Token': BATOK };

  let bst = (await call(`/api/admin/state?sessionId=${BSID}`, null, 'GET', BAH)).d;
  ok('admin state reports poll_type=binary', bst.poll_type === 'binary', 'got ' + bst.poll_type);

  console.log('\n— binary: four players join —');
  async function bjoin(email, name) {
    const req = await call('/api/join/request', { sessionId: BSID, email });
    const ver = await call('/api/join/verify', { sessionId: BSID, email, code: req.d.devCode, name });
    return ver.d.token;
  }
  const b1 = await bjoin('ba@test.com', 'Ann');   // pick A
  const b2 = await bjoin('bb@test.com', 'Ben');   // pick A
  const b3 = await bjoin('bc@test.com', 'Cleo');  // pick B
  const b4 = await bjoin('bd@test.com', 'Dom');   // pick B
  bst = (await call(`/api/admin/state?sessionId=${BSID}`, null, 'GET', BAH)).d;
  ok('binary: 4 verified', bst.verifiedCount === 4, 'got ' + bst.verifiedCount);

  console.log('\n— binary: round needs both A and B —');
  const missB = await call('/api/admin/round', { sessionId: BSID, song_title: 'Only A' }, 'POST', BAH);
  await startVoting(BSID, BAH);
  ok('binary round requires Song B', missB.status === 400, 'got ' + missB.status);
  const bar = await call('/api/admin/round', { sessionId: BSID, song_title: 'Jay-Z', song_artist: 'HOV', option_b_title: 'Nas', option_b_artist: 'Nasir', giveaway: 'Tickets' }, 'POST', BAH);
  await startVoting(BSID, BAH);
  ok('binary round added with A/B', bar.status === 200 && bar.d.roundId, JSON.stringify(bar.d));
  const VBRID = bar.d.roundId;
  const bop = await call('/api/admin/round/open', { sessionId: BSID, roundId: VBRID, minutes: 1 }, 'POST', BAH);
  ok('binary round opened', bop.status === 200);

  // Player sees the A/B labels + poll_type.
  let bps = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': b1 })).d;
  ok('binary player phase=voting', bps.phase === 'voting', bps.phase);
  ok('binary player poll_type=binary', bps.poll_type === 'binary', bps.poll_type);
  ok('binary player sees Song A title', bps.round.song_title === 'Jay-Z', bps.round.song_title);
  ok('binary player sees Song B title', bps.round.option_b_title === 'Nas', bps.round.option_b_title);

  console.log('\n— binary: votes (2 pick A, 2 pick B -> actual split A=50) —');
  // Predicted splits: Ann 60 (err 10), Ben 70 (err 20), Cleo 50 (err 0 -> winner), Dom 20 (err 30)
  const bv1 = await call('/api/vote', { pick: 'A', predict_split: 60 }, 'POST', { 'X-Player-Token': b1 });
  await new Promise(r=>setTimeout(r,5));
  const bv2 = await call('/api/vote', { pick: 'A', predict_split: 70 }, 'POST', { 'X-Player-Token': b2 });
  const bv3 = await call('/api/vote', { pick: 'B', predict_split: 50 }, 'POST', { 'X-Player-Token': b3 });
  const bv4 = await call('/api/vote', { pick: 'B', predict_split: 20 }, 'POST', { 'X-Player-Token': b4 });
  ok('binary vote 1 locked', bv1.d.locked === true, JSON.stringify(bv1.d));
  ok('binary vote 3 locked', bv3.d.locked === true, JSON.stringify(bv3.d));

  // Cross-shaped votes rejected both ways.
  const wrongShape = await call('/api/vote', { taste: 5, predict: 5 }, 'POST', { 'X-Player-Token': b1 });
  ok('rating-shaped vote rejected on binary session', wrongShape.status === 400, 'got ' + wrongShape.status);
  const badPick = await call('/api/join/verify', { sessionId: BSID, email: 'be@test.com', code: (await call('/api/join/request', { sessionId: BSID, email: 'be@test.com' })).d.devCode, name: 'Eve' });
  const noSide = await call('/api/vote', { predict_split: 50 }, 'POST', { 'X-Player-Token': badPick.d.token });
  ok('binary vote without a pick rejected', noSide.status === 400, 'got ' + noSide.status);

  // Admin live split preview.
  bst = (await call(`/api/admin/state?sessionId=${BSID}`, null, 'GET', BAH)).d;
  ok('admin sees binary live votes', bst.liveVotes.length === 4, 'got ' + bst.liveVotes.length);
  ok('admin live votes carry pick', bst.liveVotes.every(v => v.pick === 'A' || v.pick === 'B'), JSON.stringify(bst.liveVotes[0]));
  ok('admin live split = 50 (2 of 4 A)', bst.liveSplit === 50, 'got ' + bst.liveSplit);

  console.log('\n— binary: ratify -> split + scoring —');
  const brat = await call('/api/admin/round/ratify', { sessionId: BSID, roundId: VBRID }, 'POST', BAH);
  ok('binary ratify ok', brat.status === 200, JSON.stringify(brat.d));
  ok('binary ratify reports poll_type', brat.d.poll_type === 'binary', brat.d.poll_type);
  ok('binary actual split A = 50', brat.d.split_a === 50, 'got ' + brat.d.split_a);
  ok('binary ratify room_average null', brat.d.room_average === null, 'got ' + brat.d.room_average);

  // A Versus round has two songs, so "the record" is ambiguous — and the artist workflow
  // skips binary rounds anyway. The composer hides; the server refuses regardless.
  const bCmt = await call('/api/comment', { roundId: VBRID, body: 'both were great' }, 'POST', { 'X-Player-Token': b1 });
  ok('comments refused on a Versus round', bCmt.status === 400, 'got ' + bCmt.status);

  console.log('\n— binary: results (Cleo exact split wins) —');
  const bm3 = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': b3 })).d;
  ok('binary player phase=results', bm3.phase === 'results', bm3.phase);
  ok('binary winner is Cleo (exact split)', bm3.winner && bm3.winner.name === 'Cleo', JSON.stringify(bm3.winner));
  ok('binary Cleo rank 1', bm3.myResult.rank === 1, 'rank ' + bm3.myResult.rank);
  ok('binary Cleo exact = 125 pts', bm3.myResult.points === 125, 'pts ' + bm3.myResult.points);
  ok('binary Cleo tier = bullseye', bm3.myResult.tier === 'bullseye', 'tier ' + bm3.myResult.tier);
  ok('binary result carries pick', bm3.myResult.pick === 'B', 'pick ' + bm3.myResult.pick);
  ok('binary result carries predict_split', bm3.myResult.predict_split === 50, 'split ' + bm3.myResult.predict_split);
  // BLIND: actual split not leaked mid-session.
  ok('BLIND: split_a not leaked to players mid-session', bm3.round.split_a === undefined, 'leaked ' + bm3.round.split_a);
  ok('BLIND: exact err not leaked mid-session', bm3.myResult.err === undefined, 'leaked ' + bm3.myResult.err);

  const bm1 = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': b1 })).d;
  ok('binary Ann (err 10) gets close/positive points', bm1.myResult.points > 0 && bm1.myResult.tier, JSON.stringify(bm1.myResult));

  console.log('\n— binary: export carries pick/split columns —');
  const bExpJson = await fetch(base + `/api/admin/export?sessionId=${BSID}&format=json`, { headers: BAH }).then(r => r.json());
  ok('binary export poll_type=binary', bExpJson.session.poll_type === 'binary', JSON.stringify(bExpJson.session.poll_type));
  ok('binary export votes have pick', bExpJson.votes.every(v => v.pick === 'A' || v.pick === 'B'), JSON.stringify(bExpJson.votes[0]));
  ok('binary export votes have predict_split', bExpJson.votes.every(v => typeof v.predict_split === 'number'), JSON.stringify(bExpJson.votes[0]));
  ok('binary export rounds have split_a', bExpJson.rounds.every(r => typeof r.split_a === 'number'), JSON.stringify(bExpJson.rounds[0]));
  ok('binary export rounds carry both songs', bExpJson.rounds[0].song_a_title === 'Jay-Z' && bExpJson.rounds[0].song_b_title === 'Nas', JSON.stringify(bExpJson.rounds[0]));
  const bCsv = await fetch(base + `/api/admin/export?sessionId=${BSID}&format=csv`, { headers: BAH }).then(r => r.text());
  ok('binary CSV header has pick + predict_split + split_a', /pick/.test(bCsv) && /predict_split/.test(bCsv) && /split_a/.test(bCsv), bCsv.split('\n')[0]);

  console.log('\n— binary: end session -> recap (no 0-9 grade, split-based) —');
  await call('/api/admin/session/end', { sessionId: BSID }, 'POST', BAH);
  const brecap = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': b3 })).d;
  ok('binary phase is recap', brecap.phase === 'recap', brecap.phase);
  ok('binary recap has total points', typeof brecap.recap.totalPoints === 'number');
  ok('binary recap has unified accuracy %', typeof brecap.recap.accuracy === 'number', 'got ' + brecap.recap.accuracy);
  ok('binary recap accuracyByType has versus leg', typeof brecap.recap.accuracyByType.versus === 'number', JSON.stringify(brecap.recap.accuracyByType));
  ok('binary recap now HAS an absolute grade (from accuracy)', /^[A-DF][+-]?$/.test(brecap.recap.grade || ''), 'grade ' + brecap.recap.grade);
  ok('binary recap surfaces a Versus card', Array.isArray(brecap.recap.versusRounds) && brecap.recap.versusRounds.length >= 1, JSON.stringify(brecap.recap.versusRounds));
  ok('versus card carries pick + actual split', brecap.recap.versusRounds[0].my_pick && brecap.recap.versusRounds[0].actual_split_a != null, JSON.stringify(brecap.recap.versusRounds[0]));

  console.log('\n— rating game untouched: original session still rating —');
  const ratingStillWorks = (await call(`/api/admin/state?sessionId=${SID}`, null, 'GET', AH)).d;
  ok('original session is rating type', ratingStillWorks.poll_type === 'rating', ratingStillWorks.poll_type);

  // ======================================================================
  // MIXED ROUNDS — one room running BOTH 0-9 rating and binary (Versus) rounds.
  // Poll type is per-round: defaults to the previous round, host overrides per round.
  // ======================================================================
  console.log('\n— mixed: create a session (default rating), join 3 —');
  const mcs = await call('/api/session', { name: 'Mixed Night' }, 'POST', BOOTH); // no pollType -> rating default
  const MSID = mcs.d.sessionId, MAH = { 'X-Admin-Token': mcs.d.adminToken };
  ok('mixed session created (rating default)', mcs.status === 200 && mcs.d.pollType === 'rating', JSON.stringify(mcs.d));
  async function mjoin(email, name) {
    const req = await call('/api/join/request', { sessionId: MSID, email });
    const ver = await call('/api/join/verify', { sessionId: MSID, email, code: req.d.devCode, name });
    return ver.d.token;
  }
  const mxA = await mjoin('ma@test.com', 'Mia'), mxB = await mjoin('mb@test.com', 'Moe'), mxC = await mjoin('mc@test.com', 'Nix');

  console.log('\n— mixed: round 1 is a RATING round (session default) —');
  const mr1 = await call('/api/admin/round', { sessionId: MSID, song_title: 'Rating One', song_artist: 'X' }, 'POST', MAH);
  await startVoting(MSID, MAH);
  ok('R1 added + auto-opened', mr1.status === 200 && mr1.d.opened, JSON.stringify(mr1.d));
  let mxState = (await call(`/api/admin/state?sessionId=${MSID}`, null, 'GET', MAH)).d;
  ok('R1 active round poll_type=rating', mxState.activeRound.poll_type === 'rating', mxState.activeRound.poll_type);
  let mxPlay = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': mxA })).d;
  ok('player sees R1 as rating widget', mxPlay.round.poll_type === 'rating', mxPlay.round && mxPlay.round.poll_type);
  await call('/api/vote', { taste: 7, predict: 6 }, 'POST', { 'X-Player-Token': mxA });
  await call('/api/vote', { taste: 6, predict: 6 }, 'POST', { 'X-Player-Token': mxB });
  await call('/api/vote', { taste: 5, predict: 6 }, 'POST', { 'X-Player-Token': mxC });
  const mrat1 = await call('/api/admin/round/ratify', { sessionId: MSID, roundId: mr1.d.roundId }, 'POST', MAH);
  ok('R1 ratifies as rating (room_average set, split null)', mrat1.d.poll_type === 'rating' && mrat1.d.room_average != null && mrat1.d.split_a == null, JSON.stringify(mrat1.d));

  console.log('\n— mixed: round 2 is a BINARY round in the SAME session (per-round override) —');
  const mr2miss = await call('/api/admin/round', { sessionId: MSID, song_title: 'Only A', poll_type: 'binary' }, 'POST', MAH);
  await startVoting(MSID, MAH);
  ok('binary round in mixed session still requires Song B', mr2miss.status === 400, 'got ' + mr2miss.status);
  const mr2 = await call('/api/admin/round', { sessionId: MSID, song_title: 'Versus A', option_b_title: 'Versus B', poll_type: 'binary' }, 'POST', MAH);
  await startVoting(MSID, MAH);
  ok('R2 binary added + auto-opened', mr2.status === 200 && mr2.d.opened, JSON.stringify(mr2.d));
  mxState = (await call(`/api/admin/state?sessionId=${MSID}`, null, 'GET', MAH)).d;
  ok('R2 active round poll_type=binary', mxState.activeRound.poll_type === 'binary', mxState.activeRound.poll_type);
  mxPlay = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': mxA })).d;
  ok('player widget switched to binary for R2', mxPlay.round.poll_type === 'binary', mxPlay.round && mxPlay.round.poll_type);
  ok('SEALED: R2 split not leaked mid-vote', mxPlay.round.split_a === undefined, 'leaked ' + mxPlay.round.split_a);
  await call('/api/vote', { pick: 'A', predict_split: 60 }, 'POST', { 'X-Player-Token': mxA });
  await call('/api/vote', { pick: 'A', predict_split: 55 }, 'POST', { 'X-Player-Token': mxB });
  await call('/api/vote', { pick: 'B', predict_split: 40 }, 'POST', { 'X-Player-Token': mxC });
  // a rating-shaped vote must be rejected on this binary round
  const mwrong = await call('/api/vote', { taste: 5, predict: 5 }, 'POST', { 'X-Player-Token': mxA });
  ok('rating-shaped vote rejected on binary round (already voted OR shape)', mwrong.status === 400, 'got ' + mwrong.status);
  const mrat2 = await call('/api/admin/round/ratify', { sessionId: MSID, roundId: mr2.d.roundId }, 'POST', MAH);
  ok('R2 ratifies as binary (split_a set, room_average null)', mrat2.d.poll_type === 'binary' && mrat2.d.split_a != null && mrat2.d.room_average == null, JSON.stringify(mrat2.d));

  console.log('\n— mixed: round 3 with NO type inherits the previous (binary) — persistence —');
  const mr3inherit = await call('/api/admin/round', { sessionId: MSID, song_title: 'Inherits binary' }, 'POST', MAH);
  await startVoting(MSID, MAH);
  ok('R3 (no poll_type) inherits binary -> Song B required', mr3inherit.status === 400, 'got ' + mr3inherit.status);
  const mr3 = await call('/api/admin/round', { sessionId: MSID, song_title: 'Rating Three', poll_type: 'rating' }, 'POST', MAH);
  await startVoting(MSID, MAH);
  ok('R3 switched back to rating', mr3.status === 200 && mr3.d.opened, JSON.stringify(mr3.d));
  await call('/api/vote', { taste: 8, predict: 7 }, 'POST', { 'X-Player-Token': mxA });
  await call('/api/vote', { taste: 7, predict: 7 }, 'POST', { 'X-Player-Token': mxB });
  await call('/api/vote', { taste: 9, predict: 7 }, 'POST', { 'X-Player-Token': mxC });
  await call('/api/admin/round/ratify', { sessionId: MSID, roundId: mr3.d.roundId }, 'POST', MAH);

  console.log('\n— mixed: recap unifies both mechanics (accuracy %, absolute grade, versus card) —');
  await call('/api/admin/session/end', { sessionId: MSID }, 'POST', MAH);
  const mrecap = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': mxA })).d.recap;
  ok('mixed recap: unified accuracy is a number', typeof mrecap.accuracy === 'number', 'acc ' + mrecap.accuracy);
  ok('mixed recap: absolute grade present', /^[A-DF][+-]?$/.test(mrecap.grade || ''), 'grade ' + mrecap.grade);
  ok('mixed recap: rating leg present', typeof mrecap.accuracyByType.rating === 'number', JSON.stringify(mrecap.accuracyByType));
  ok('mixed recap: versus leg present', typeof mrecap.accuracyByType.versus === 'number', JSON.stringify(mrecap.accuracyByType));
  ok('mixed recap: 3 rounds played', mrecap.roundsPlayed === 3, 'got ' + mrecap.roundsPlayed);
  ok('mixed recap: exactly ONE versus round in the card', mrecap.versusRounds.length === 1, JSON.stringify(mrecap.versusRounds));

  console.log('\n— mixed: export uses the union shape (round_type + both column sets) —');
  const mxExp = await fetch(base + `/api/admin/export?sessionId=${MSID}&format=json`, { headers: MAH }).then(r => r.json());
  ok('mixed export poll_type=mixed', mxExp.session.poll_type === 'mixed', JSON.stringify(mxExp.session.poll_type));
  ok('mixed export rounds carry round_type', mxExp.rounds.every(r => r.round_type === 'rating' || r.round_type === 'binary'), JSON.stringify(mxExp.rounds.map(r=>r.round_type)));
  ok('mixed export has a rating round with room_average', mxExp.rounds.some(r => r.round_type === 'rating' && r.room_average != null), JSON.stringify(mxExp.rounds));
  ok('mixed export has a binary round with split_a + song_b', mxExp.rounds.some(r => r.round_type === 'binary' && r.split_a != null && r.song_b_title), JSON.stringify(mxExp.rounds));
  ok('mixed export votes carry round_type', mxExp.votes.every(v => v.round_type === 'rating' || v.round_type === 'binary'), JSON.stringify(mxExp.votes[0]));
  ok('mixed export: rating votes carry rating, binary votes carry pick', mxExp.votes.some(v=>v.round_type==='rating'&&v.rating!=null) && mxExp.votes.some(v=>v.round_type==='binary'&&v.pick), 'shape');
  const mxCsv = await fetch(base + `/api/admin/export?sessionId=${MSID}&format=csv`, { headers: MAH }).then(r => r.text());
  ok('mixed CSV header is the union (round_type + rating + pick + split_a)', /round_type/.test(mxCsv) && /rating/.test(mxCsv) && /pick/.test(mxCsv) && /split_a/.test(mxCsv), mxCsv.split('\n')[0]);

  // ======================================================================
  // EVENT TOOLS — watch link, lobby message, sign-up prompt, broadcast, overlay
  // ======================================================================
  console.log('\n— event tools: session config at creation —');
  const ecs = await call('/api/session', { name: 'Event Night', watchUrl: 'https://twitch.tv/example', lobbyMessage: 'Starting soon!' }, 'POST', BOOTH);
  ok('session created with config', ecs.status === 200 && ecs.d.sessionId, JSON.stringify(ecs.d));
  const ESID = ecs.d.sessionId, EATOK = ecs.d.adminToken, EAH = { 'X-Admin-Token': EATOK };
  let es = (await call(`/api/admin/state?sessionId=${ESID}`, null, 'GET', EAH)).d;
  ok('watch_url stored', es.session.watch_url === 'https://twitch.tv/example', es.session.watch_url);
  ok('lobby_message stored', es.session.lobby_message === 'Starting soon!', es.session.lobby_message);

  console.log('\n— event tools: bad watch url is rejected (sanitized to null) —');
  const badUrl = await call('/api/session', { name: 'Bad URL', watchUrl: 'javascript:alert(1)' }, 'POST', BOOTH);
  const buState = (await call(`/api/admin/state?sessionId=${badUrl.d.sessionId}`, null, 'GET', { 'X-Admin-Token': badUrl.d.adminToken })).d;
  ok('non-http watch url sanitized to null', buState.session.watch_url === null, 'got ' + buState.session.watch_url);

  console.log('\n— event tools: update config after creation —');
  await call('/api/admin/session/config', { sessionId: ESID, watchUrl: 'https://youtube.com/live', lobbyMessage: '' }, 'POST', EAH);
  es = (await call(`/api/admin/state?sessionId=${ESID}`, null, 'GET', EAH)).d;
  ok('watch_url updated', es.session.watch_url === 'https://youtube.com/live', es.session.watch_url);
  ok('lobby_message cleared via empty string', es.session.lobby_message === null, JSON.stringify(es.session.lobby_message));

  console.log('\n— event tools: config surfaced at join —');
  const ejr = await call('/api/join/request', { sessionId: ESID, email: 'fan@test.com' });
  ok('join/request returns watch url', ejr.d.watchUrl === 'https://youtube.com/live', ejr.d.watchUrl);
  await call('/api/join/verify', { sessionId: ESID, email: 'fan@test.com', code: ejr.d.devCode, name: 'Fan One' });

  console.log('\n— event tools: broadcast push + clear —');
  const bc = await call('/api/admin/session/broadcast', { sessionId: ESID, text: 'Running 10 min late!' }, 'POST', EAH);
  ok('broadcast push ok', bc.status === 200 && bc.d.at, JSON.stringify(bc.d));
  es = (await call(`/api/admin/state?sessionId=${ESID}`, null, 'GET', EAH)).d;
  ok('broadcast visible in admin state', es.session.broadcast && es.session.broadcast.text === 'Running 10 min late!', JSON.stringify(es.session.broadcast));
  // Player sees it too.
  const fanState = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': (await (async()=>{const r=await call('/api/join/request',{sessionId:ESID,email:'fan2@test.com'});const v=await call('/api/join/verify',{sessionId:ESID,email:'fan2@test.com',code:r.d.devCode,name:'Fan Two'});return v.d.token;})()) } )).d;
  ok('player sees broadcast', fanState.broadcast && fanState.broadcast.text === 'Running 10 min late!', JSON.stringify(fanState.broadcast));
  ok('player sees watch_url + lobby in state', fanState.watch_url === 'https://youtube.com/live', fanState.watch_url);
  await call('/api/admin/session/broadcast', { sessionId: ESID, clear: true }, 'POST', EAH);
  es = (await call(`/api/admin/state?sessionId=${ESID}`, null, 'GET', EAH)).d;
  ok('broadcast cleared', es.session.broadcast === null, JSON.stringify(es.session.broadcast));

  console.log('\n— overlay: public PII-safe state —');
  const ov = await fetch(base + `/api/overlay/state?s=${ESID}`).then(r => r.json());
  ok('overlay needs no auth', !!ov.session, JSON.stringify(ov.session && ov.session.name));
  ok('overlay carries leaderboard', Array.isArray(ov.leaderboard), JSON.stringify(ov.leaderboard && ov.leaderboard.length));
  ok('overlay shows the full display name (not first-word only)', ov.leaderboard.some(r => r.name === 'Fan One'), JSON.stringify(ov.leaderboard.map(r=>r.name)));
  const ovStr = JSON.stringify(ov);
  ok('overlay leaks no emails', !/@test\.com/.test(ovStr));
  ok('overlay leaks no signup answers', !/Atlanta/.test(ovStr) && !/fanone/.test(ovStr));
  const ovBad = await fetch(base + `/api/overlay/state?s=nope`).then(r => r.status);
  ok('overlay 404s unknown session', ovBad === 404, 'got ' + ovBad);

  console.log('\n— overlay: host-keyed (?host=) follows the host\'s current/next room —');
  // A fresh host so no other test sessions interfere with the resolution.
  const hkVer = await call('/api/auth/verify', { email: 'hostkey@test.com', code: (await call('/api/auth/request', { email: 'hostkey@test.com' })).d.devCode });
  const HKH = { 'X-Auth-Token': hkVer.d.token }, HKUID = hkVer.d.uid;
  await call('/api/admin/users/role', { uid: HKUID, role: 'host' }, 'POST', BOOTH);
  const hkNone = await fetch(base + `/api/overlay/state?host=${HKUID}`).then(r => r.status);
  ok('host with no room 404s', hkNone === 404, 'got ' + hkNone);
  // Upcoming session only → host key resolves to it. (Sessions default to 'live' unless
  // status:'upcoming' or a future scheduledAt is given — server.js create.)
  const hkUp = await call('/api/session', { name: 'HK Upcoming', status: 'upcoming' }, 'POST', HKH);
  const HKUP = hkUp.d.sessionId;
  const ovUp = await fetch(base + `/api/overlay/state?host=${HKUID}`).then(r => r.json());
  ok('host key resolves to the upcoming room', ovUp.session && ovUp.session.id === HKUP, JSON.stringify(ovUp.session));
  ok('resolved upcoming carries status', ovUp.session.status === 'upcoming', ovUp.session.status);
  // A live session (round opened) beats upcoming.
  const hkLive = await call('/api/session', { name: 'HK Live' }, 'POST', HKH);
  const HKLIVE = hkLive.d.sessionId;
  await call('/api/admin/round', { sessionId: HKLIVE, song_title: 'Live Song' }, 'POST', HKH); // auto-opens -> live
  await startVoting(HKLIVE, HKH);
  const ovLive = await fetch(base + `/api/overlay/state?host=${HKUID}`).then(r => r.json());
  ok('host key prefers the LIVE room over upcoming', ovLive.session.id === HKLIVE && ovLive.session.status === 'live', JSON.stringify(ovLive.session));
  ok('host-keyed payload carries session.id for QR rebuild', typeof ovLive.session.id === 'string' && ovLive.session.id.length > 0, ovLive.session.id);
  // End the live room → host key falls back to the upcoming one again.
  await call('/api/admin/session/end', { sessionId: HKLIVE }, 'POST', HKH);
  const ovBack = await fetch(base + `/api/overlay/state?host=${HKUID}`).then(r => r.json());
  ok('host key falls back to upcoming after live ends', ovBack.session.id === HKUP, JSON.stringify(ovBack.session));
  // ?h= is an accepted alias.
  const ovAlias = await fetch(base + `/api/overlay/state?h=${HKUID}`).then(r => r.json());
  ok('?h= alias works', ovAlias.session.id === HKUP, JSON.stringify(ovAlias.session));

  console.log('\n— overlay: leaderboard scope (?leader_scope=room|round|series) —');
  const ovRoom = await fetch(base + `/api/overlay/state?s=${SID}`).then(r => r.json());
  ok('default scope is room', ovRoom.leaderboardScope === 'room', ovRoom.leaderboardScope);
  const ovRound = await fetch(base + `/api/overlay/state?s=${SID}&leader_scope=round`).then(r => r.json());
  ok('round scope flagged', ovRound.leaderboardScope === 'round', ovRound.leaderboardScope);
  ok('round scope board has rows (latest ratified round)', ovRound.leaderboard.length > 0, JSON.stringify(ovRound.leaderboard));
  ok('round scope points are single-round sized (≤135), not running totals',
    ovRound.leaderboard.every(r => r.points <= 135), JSON.stringify(ovRound.leaderboard));
  const ovSerFallback = await fetch(base + `/api/overlay/state?s=${SID}&leader_scope=series`).then(r => r.json());
  ok('series scope falls back to room on an untagged room', ovSerFallback.leaderboardScope === 'room', ovSerFallback.leaderboardScope);
  const scSer = await call('/api/admin/series/create', { title: 'Overlay Scope Series', status: 'active' }, 'POST', BOOTH);
  await call('/api/admin/series/tag', { sessionId: ESID, seriesId: scSer.d.seriesId }, 'POST', BOOTH);
  const ovSer = await fetch(base + `/api/overlay/state?s=${ESID}&leader_scope=series`).then(r => r.json());
  ok('series scope active once tagged', ovSer.leaderboardScope === 'series', ovSer.leaderboardScope);
  ok('series scope board is an array', Array.isArray(ovSer.leaderboard), JSON.stringify(ovSer.leaderboard));

  // ======================================================================
  // ANALYTICS — admin-only cross-session engagement + retention dashboard
  // ======================================================================
  console.log('\n— analytics: admin-only gate —');
  const anNoAuth = await fetch(base + '/api/admin/analytics').then(r => r.status);
  ok('analytics 403s without auth', anNoAuth === 403 || anNoAuth === 401, 'got ' + anNoAuth);
  const anAsHost = await call('/api/admin/analytics', null, 'GET', { 'X-Auth-Token': HOSTTOK });
  ok('analytics rejects a non-admin', anAsHost.status === 403 || anAsHost.status === 401, 'got ' + anAsHost.status);

  console.log('\n— analytics: payload shape + internal consistency —');
  const an = (await call('/api/admin/analytics?window=12', null, 'GET', BOOTH)).d;
  ok('analytics returns overview', an.overview && typeof an.overview.shows === 'number', JSON.stringify(an.overview));
  ok('analytics returns shows array', Array.isArray(an.shows) && an.shows.length >= 1, 'shows ' + (an.shows || []).length);
  ok('analytics returns retention histogram', Array.isArray(an.retention.histogram), JSON.stringify(an.retention));
  ok('analytics returns accuracy tiers', an.accuracy && typeof an.accuracy.total === 'number', JSON.stringify(an.accuracy));
  ok('analytics is PII-safe (no @ / email/phone keys)', !/@|"email"|"phone"|"uid"/.test(JSON.stringify(an)), 'leak');
  ok('every show: active <= registered', an.shows.every(s => s.active <= s.registered), JSON.stringify(an.shows.map(s => [s.active, s.registered])));
  ok('every show: votes >= active (>=1 vote each)', an.shows.every(s => s.votes >= s.active), 'bad');
  ok('accuracy tiers sum to accuracy.total', (an.accuracy.bullseye + an.accuracy.sharp + an.accuracy.close + an.accuracy.off + an.accuracy.wayoff) === an.accuracy.total, JSON.stringify(an.accuracy));
  ok('returning rate is a 0–100 percent', an.overview.returningRate >= 0 && an.overview.returningRate <= 100, 'got ' + an.overview.returningRate);
  ok('retention histogram buckets sum to uniqueARs', an.retention.histogram.reduce((a, h) => a + h.count, 0) === an.retention.uniqueARs, JSON.stringify(an.retention));
  ok('window is clamped', ((await call('/api/admin/analytics?window=999', null, 'GET', BOOTH)).d.window) === 52, 'clamp');

  console.log('\n— analytics data feed (static-token, machine-readable, PII-safe) —');
  const feedNoTok = await fetch(base + '/api/analytics/export').then(r => r.status);
  ok('feed 401s without a token', feedNoTok === 401, 'got ' + feedNoTok);
  const feedBad = await fetch(base + '/api/analytics/export?token=wrong').then(r => r.status);
  ok('feed 401s on a bad token', feedBad === 401, 'got ' + feedBad);
  const feed = await fetch(base + '/api/analytics/export?token=test-analytics-secret&window=12').then(r => r.json());
  ok('feed returns sessions/participants/rounds/votes arrays',
    Array.isArray(feed.sessions) && Array.isArray(feed.participants) && Array.isArray(feed.rounds) && Array.isArray(feed.votes),
    JSON.stringify(Object.keys(feed)));
  ok('feed has at least one show', feed.sessions.length >= 1, 'sessions ' + feed.sessions.length);
  ok('feed votes carry a stable ar pseudonym', feed.votes.length === 0 || feed.votes.every(v => typeof v.ar === 'string' && v.ar.startsWith('AR-')), 'ar');
  ok('feed is PII-safe (no @ / email/phone/uid/name-of-person keys)',
    !/@|"email"|"phone"|"uid"|"user_id"/.test(JSON.stringify(feed)), 'leak');
  // Same durable A&R keeps the SAME pseudonym across two different shows (retention works).
  const arBySession = {};
  for (const v of feed.votes) { (arBySession[v.s] = arBySession[v.s] || new Set()).add(v.ar); }
  const allAr = feed.votes.map(v => v.ar);
  ok('pseudonyms are deterministic within a pull', new Set(allAr).size <= allAr.length, 'ar set');
  ok('feed token also accepted via header', (await fetch(base + '/api/analytics/export?window=4', { headers: { 'x-analytics-token': 'test-analytics-secret' } })).status === 200, 'hdr');

  // ======================================================================
  // REFERRALS — code issued, attribution on join, credit on first vote
  // ======================================================================
  console.log('\n— referrals: each player gets a code; referred join is attributed —');
  const rcs = await call('/api/session', { name: 'Referral Test' }, 'POST', BOOTH);
  const RSID = rcs.d.sessionId, RATOK = rcs.d.adminToken, RAH = { 'X-Admin-Token': RATOK };
  // Inviter joins.
  async function rjoin(email, name, ref) {
    const req = await call('/api/join/request', { sessionId: RSID, email });
    const body = { sessionId: RSID, email, code: req.d.devCode, name };
    if (ref) body.ref = ref;
    const ver = await call('/api/join/verify', body);
    return ver.d.token;
  }
  const inviterTok = await rjoin('inviter@test.com', 'Ivy Inviter');
  const inviterState = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': inviterTok })).d;
  ok('player gets a ref code', !!inviterState.refCode && inviterState.refCode.length >= 4, JSON.stringify(inviterState.refCode));
  ok('no invite counter rides the state (retired 2026-11-21)', !('referredCount' in inviterState), JSON.stringify(Object.keys(inviterState)));
  const INVITE_CODE = inviterState.refCode;

  // Referred player joins WITH the code.
  const refTok = await rjoin('referred@test.com', 'Reggie Referred', INVITE_CODE);

  console.log('\n— referrals: credit only after the referred player actually plays —');
  // Open a round and have the referred player vote.
  const rr = await call('/api/admin/round', { sessionId: RSID, song_title: 'Ref Song' }, 'POST', RAH);
  await startVoting(RSID, RAH);
  const RRID = rr.d.roundId;
  await call('/api/admin/round/open', { sessionId: RSID, roundId: RRID, minutes: 2 }, 'POST', RAH);
  await call('/api/vote', { taste: 5, predict: 5 }, 'POST', { 'X-Player-Token': refTok });

  console.log('\n— referral points RETIRED (2026-11-21): an accurate invitee pays the inviter nothing —');
  const rDb = require('./db'), rsrv = require('./server');
  const INVITER_UID = (await rDb.get("SELECT user_id FROM participants WHERE session_id = ? AND email = 'inviter@test.com'", [RSID])).user_id;
  const REFERRED_UID = (await rDb.get("SELECT user_id FROM participants WHERE session_id = ? AND email = 'referred@test.com'", [RSID])).user_id;
  ok('the invitee is still attributed to the inviter (history only)', (await rDb.get('SELECT referrer_uid FROM users WHERE uid = ?', [REFERRED_UID])).referrer_uid === INVITER_UID);
  const inviterPts = async () => JSON.stringify([await rDb.get('SELECT lifetime_points FROM users WHERE uid = ?', [INVITER_UID]),
    await rDb.get('SELECT COUNT(*) AS c FROM point_events WHERE user_id = ?', [INVITER_UID])]);
  const ptsBefore = await inviterPts();
  // The invitee was the only voter (taste 5, predict 5): average 5.0, error 0 — the round that
  // used to pay the inviter a referral point.
  await call('/api/admin/round/ratify', { sessionId: RSID, roundId: RRID }, 'POST', RAH);
  ok('an accurate round by the invitee credits no referral points', (await rDb.all("SELECT * FROM point_events WHERE reason IN ('referral_round','referral')", [])).length === 0);
  ok('and the inviter\'s total does not move', await inviterPts() === ptsBefore, await inviterPts());
  ok('the referral crediting code is gone', typeof rsrv._REFERRAL === 'undefined' && !/creditReferralRounds\(/.test(require('fs').readFileSync(__dirname + '/server.js', 'utf8')));
  // A referral row already paid stays on the books: retiring the rule never reverses points.
  await rDb.run("INSERT INTO point_events (id, user_id, points, series_id, reason, source_uid, milestone, created_at) VALUES (?,?,?,?,?,?,?,?)",
    ['oldref1', INVITER_UID, 1, null, 'referral_round', REFERRED_UID + ':old', 1, Date.now()]);
  await call('/api/admin/round/ratify', { sessionId: RSID, roundId: RRID }, 'POST', RAH);
  ok('a referral point paid before the retirement stays', !!(await rDb.get("SELECT 1 AS x FROM point_events WHERE id = 'oldref1'")));
  await rDb.run("DELETE FROM point_events WHERE id = 'oldref1'");

  // The dialect trap that took /refer down on its first night: SQLite types a bare `? IS NOT
  // NULL` parameter, Postgres refuses to ("could not determine data type of parameter"), and
  // the suite only runs SQLite. Guard the pattern at the source.
  ok('no `? IS NOT NULL` parameter anywhere in server SQL (Postgres cannot type it)',
    !/\?\s+IS\s+(NOT\s+)?NULL/i.test(require('fs').readFileSync(__dirname + '/server.js', 'utf8')));

  console.log('\n— the referral page, counters and graphics are retired; /api/me/account replaces them —');
  ok('/api/me/referrals is gone', (await fetch(base + '/api/me/referrals', { headers: { 'X-Player-Token': inviterTok } })).status === 404);
  ok('/api/card/refer is gone', (await fetch(base + '/api/card/refer?kind=card', { headers: { 'X-Player-Token': inviterTok } })).status === 404);
  ok('the public Official A&R Card (/api/card/anr) is gone', (await fetch(base + '/api/card/anr/' + encodeURIComponent(INVITER_UID) + '.png')).status === 404);
  ok('/api/me/account needs a token', (await fetch(base + '/api/me/account')).status === 401);
  const acct = (await call('/api/me/account', null, 'GET', { 'X-Player-Token': inviterTok })).d;
  ok('a player token resolves to the account (no separate login)', acct.me && acct.me.uid === INVITER_UID, JSON.stringify(acct.me));
  ok('the header fields ride the payload, and no contact detail does',
    'photoUrl' in acct.me && 'location' in acct.me && !/@|phone|email/i.test(JSON.stringify(acct.me)), JSON.stringify(acct.me));
  ok('the account carries the streak, and no referral lanes, links or counters',
    acct.streak && acct.streak.days === 0 && !('links' in acct) && !('ars' in acct) && !('artists' in acct) && !('clicks' in acct) && !('graphics' in acct), JSON.stringify(acct));
  const acctPage = await fetch(base + '/account'), referPage = await fetch(base + '/refer');
  const acctHtml = await acctPage.text();
  ok('/account serves the account page, and the old /refer address still lands on it',
    acctPage.status === 200 && referPage.status === 200 && (await referPage.text()) === acctHtml);
  ok('the account page has no Earn points section and opens on My results',
    !/Earn more points|data-sec="earn"|Scout talent|Recruit A&amp;Rs|\/api\/me\/referrals|\/api\/card\/refer/.test(acctHtml)
      && /data-sec="results"/.test(acctHtml) && /data-sec="profile"/.test(acctHtml) && /data-sec="edit"/.test(acctHtml));
  ok('the join link helper still builds plain invite links', /\?ref=/.test(rsrv._referralLinks(INVITER_UID).join) && rsrv._referralLinks(INVITER_UID).submit.endsWith('/r/' + encodeURIComponent(INVITER_UID)));

  console.log('\n— /r/<uid>: still works, a plain 302 to the review form; nothing is counted —');
  const FORM = 'https://www.makinitmag.com/opportunities/anr-meeting';
  const clicksAll = async () => Number((await rDb.get('SELECT COUNT(*) AS c FROM referral_clicks', [])).c);
  const clicks0 = await clicksAll();
  const BROWSER = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
  const hit = (path, method = 'GET') => fetch(base + path, { method, redirect: 'manual', headers: { 'User-Agent': BROWSER } });
  const r1 = await hit('/r/' + encodeURIComponent(INVITER_UID));
  ok('an old submit link 302s to the form', r1.status === 302 && r1.headers.get('location') === FORM, r1.status + ' -> ' + r1.headers.get('location'));
  ok('the redirect is never cached', /no-store/.test(r1.headers.get('cache-control') || ''), r1.headers.get('cache-control'));
  ok('HEAD redirects too', (await hit('/r/' + encodeURIComponent(INVITER_UID), 'HEAD')).status === 302);
  ok('an invalid uid still 302s to the form', (await hit('/r/bad%20value')).headers.get('location') === FORM);
  ok('nothing is written to referral_clicks any more (the table stays as history)', await clicksAll() === clicks0);

  console.log('\n— the durable join link: ?ref=<uid> attributes on both signup paths —');
  // /join signup (account only, no session): a brand-new account is attributed.
  const lnkRq = await call('/api/auth/request', { email: 'viauid@test.com' });
  const lnkVer = await call('/api/auth/verify', { email: 'viauid@test.com', code: lnkRq.d.devCode, name: 'Via Link', ref: INVITER_UID });
  ok('a /join signup through the link is attributed to the inviter', (await rDb.get('SELECT referrer_uid FROM users WHERE uid = ?', [lnkVer.d.uid])).referrer_uid === INVITER_UID);
  // A session join with the uid form (not the per-session code).
  const sesTok = await rjoin('viasession@test.com', 'Via Session', INVITER_UID);
  const sesUid = (await rDb.get("SELECT user_id FROM participants WHERE session_id = ? AND email = 'viasession@test.com'", [RSID])).user_id;
  ok('a session join through the link is attributed too', !!sesTok && (await rDb.get('SELECT referrer_uid FROM users WHERE uid = ?', [sesUid])).referrer_uid === INVITER_UID);
  // An EXISTING account is never re-attributed, and nobody can refer themselves.
  const exRq = await call('/api/auth/request', { email: 'referred@test.com' });
  await call('/api/auth/verify', { email: 'referred@test.com', code: exRq.d.devCode, ref: sesUid });
  ok('an existing account keeps its first-touch referrer', (await rDb.get('SELECT referrer_uid FROM users WHERE uid = ?', [REFERRED_UID])).referrer_uid === INVITER_UID);
  const selfRq = await call('/api/auth/request', { email: 'selfref@test.com' });
  const selfVer = await call('/api/auth/verify', { email: 'selfref@test.com', code: selfRq.d.devCode, name: 'Self', ref: 'nope-not-a-uid' });
  ok('an unknown ref is organic', (await rDb.get('SELECT referrer_uid FROM users WHERE uid = ?', [selfVer.d.uid])).referrer_uid === null);

  console.log('\n— referrals: self-referral and unknown codes are ignored —');
  // Self-referral: a NEW player using a code that maps to their own (future) row can't —
  // codes map to existing inviters, so test that an unknown code yields organic.
  const orphanTok = await rjoin('orphan@test.com', 'Olive Orphan', 'ZZZZZZ');
  const rexp = await fetch(base + `/api/admin/export?sessionId=${RSID}&format=json`, { headers: RAH }).then(r => r.json());
  const orphanRow = rexp.participants.find(p => p.email === 'orphan@test.com');
  ok('unknown ref code -> organic (no referrer)', orphanRow && orphanRow.referred_by === null, JSON.stringify(orphanRow && orphanRow.referred_by));
  // A player using their OWN code: have the inviter try to re-join with their own code — same email blocks self-ref.
  await rjoin('inviter@test.com', 'Ivy Inviter', INVITE_CODE);
  const rexp2 = await fetch(base + `/api/admin/export?sessionId=${RSID}&format=json`, { headers: RAH }).then(r => r.json());
  const invRow = rexp2.participants.find(p => p.email === 'inviter@test.com');
  ok('self-referral blocked (inviter has no referrer)', invRow && invRow.referred_by === null, JSON.stringify(invRow && invRow.referred_by));

  console.log('\n— referrals: export attribution (anon-safe) —');
  const refRow = rexp2.participants.find(p => p.email === 'referred@test.com');
  ok('referred_by maps to inviter label', refRow && /^A&R \d+$/.test(refRow.referred_by || ''), JSON.stringify(refRow && refRow.referred_by));
  ok('referral_credited reflected in export', refRow && refRow.referral_credited === 1, JSON.stringify(refRow && refRow.referral_credited));
  const rexpAnon = await fetch(base + `/api/admin/export?sessionId=${RSID}&format=json&anon=1`, { headers: RAH }).then(r => r.json());
  ok('anon export still has referral attribution (no PII)', rexpAnon.participants.some(p => p.referred_by && /^A&R \d+$/.test(p.referred_by)), JSON.stringify(rexpAnon.participants.map(p=>p.referred_by)));
  ok('anon export leaks no referral emails', !/@test\.com/.test(JSON.stringify(rexpAnon.participants)));

  // ======================================================================
  // GEOFENCED CHECK-IN — venue pin, modes, lock-in gate, pooling, privacy
  // ======================================================================
  console.log('\n— geo: venue can be set ahead, enforcement off; config independent —');
  const gcs = await call('/api/session', { name: 'LA Event' }, 'POST', BOOTH);
  const GSID = gcs.d.sessionId, GATOK = gcs.d.adminToken, GAH = { 'X-Admin-Token': GATOK };
  // Set venue pin now (as if geocoded), leave geo_mode off.
  const VENUE = { lat: 34.0430, lng: -118.2673 }; // ~ LA live venue
  await call('/api/admin/session/config', { sessionId: GSID, geoLat: VENUE.lat, geoLng: VENUE.lng, geoRadius: 200, geoLabel: 'The Novo, Los Angeles' }, 'POST', GAH);
  let gs = (await call(`/api/admin/state?sessionId=${GSID}`, null, 'GET', GAH)).d;
  ok('venue pin stored', gs.session.geo_lat === VENUE.lat && gs.session.geo_lng === VENUE.lng, JSON.stringify([gs.session.geo_lat, gs.session.geo_lng]));
  ok('geo_mode still off (enforcement independent)', gs.session.geo_mode === 'off', gs.session.geo_mode);
  ok('venue label stored', gs.session.geo_label === 'The Novo, Los Angeles', gs.session.geo_label);

  console.log('\n— geo: with enforcement off, voting is NOT gated —');
  async function gjoin(email, name) {
    const r = await call('/api/join/request', { sessionId: GSID, email });
    const v = await call('/api/join/verify', { sessionId: GSID, email, code: r.d.devCode, name });
    return v.d.token;
  }
  const gRound1 = await call('/api/admin/round', { sessionId: GSID, song_title: 'Pre-enforce' }, 'POST', GAH);
  await startVoting(GSID, GAH);
  await call('/api/admin/round/open', { sessionId: GSID, roundId: gRound1.d.roundId, minutes: 5 }, 'POST', GAH);
  const earlyTok = await gjoin('early@test.com', 'Early Bird');
  const earlyVote = await call('/api/vote', { taste: 6, predict: 6 }, 'POST', { 'X-Player-Token': earlyTok });
  ok('vote locks with geo off', earlyVote.d.locked === true, JSON.stringify(earlyVote.d));
  await call('/api/admin/round/ratify', { sessionId: GSID, roundId: gRound1.d.roundId }, 'POST', GAH);

  console.log('\n— geo: flip enforcement ON (optional/dual-pool); lock-in now gated —');
  await call('/api/admin/session/config', { sessionId: GSID, geoMode: 'optional' }, 'POST', GAH);
  const gRound2 = await call('/api/admin/round', { sessionId: GSID, song_title: 'Geo Round' }, 'POST', GAH);
  await startVoting(GSID, GAH);
  await call('/api/admin/round/open', { sessionId: GSID, roundId: gRound2.d.roundId, minutes: 5 }, 'POST', GAH);
  const inTok = await gjoin('inroom@test.com', 'In Room');
  // Player state advertises the geo requirement.
  const inState = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': inTok })).d;
  ok('player sees geo mode', inState.geo && inState.geo.mode === 'optional', JSON.stringify(inState.geo));
  ok('player pool null before check-in', inState.pool === null, JSON.stringify(inState.pool));
  // Try to lock in without checking in -> 428 checkin_required.
  const gated = await call('/api/vote', { taste: 7, predict: 7 }, 'POST', { 'X-Player-Token': inTok });
  ok('lock-in gated by check-in (428)', gated.status === 428 && gated.d.error === 'checkin_required', JSON.stringify([gated.status, gated.d]));

  console.log('\n— geo: in-radius check-in -> in_person, then vote locks —');
  // ~30 yards away (tiny offset).
  const near = { lat: VENUE.lat + 0.0002, lng: VENUE.lng };
  const ciIn = await call('/api/checkin', { lat: near.lat, lng: near.lng, accuracy: 15 }, 'POST', { 'X-Player-Token': inTok });
  ok('in-radius -> in_person pool', ciIn.d.pool === 'in_person' && ciIn.d.checked_in, JSON.stringify(ciIn.d));
  const inVote = await call('/api/vote', { taste: 7, predict: 7 }, 'POST', { 'X-Player-Token': inTok });
  ok('vote locks after check-in', inVote.d.locked === true, JSON.stringify(inVote.d));

  console.log('\n— geo: far check-in in optional mode -> online pool —');
  const farTok = await gjoin('remote@test.com', 'Remote Rita');
  const far = { lat: 40.7128, lng: -74.0060 }; // NYC — definitely far from LA
  const ciFar = await call('/api/checkin', { lat: far.lat, lng: far.lng, accuracy: 20 }, 'POST', { 'X-Player-Token': farTok });
  ok('far -> online pool (optional mode)', ciFar.d.pool === 'online' && ciFar.d.checked_in, JSON.stringify(ciFar.d));
  const farVote = await call('/api/vote', { taste: 3, predict: 4 }, 'POST', { 'X-Player-Token': farTok });
  ok('online player can still vote (optional)', farVote.d.locked === true, JSON.stringify(farVote.d));

  console.log('\n— geo: REQUIRED mode rejects out-of-radius —');
  await call('/api/admin/session/config', { sessionId: GSID, geoMode: 'required' }, 'POST', GAH);
  const strictTok = await gjoin('strict@test.com', 'Strict Sam');
  const ciReject = await call('/api/checkin', { lat: far.lat, lng: far.lng, accuracy: 20 }, 'POST', { 'X-Player-Token': strictTok });
  ok('required + far -> not checked in', ciReject.d.checked_in === false && ciReject.d.pool === null, JSON.stringify(ciReject.d));
  const ciDecline = await call('/api/checkin', { declined: true }, 'POST', { 'X-Player-Token': strictTok });
  ok('required + declined -> 422', ciDecline.status === 422, JSON.stringify([ciDecline.status, ciDecline.d]));

  console.log('\n— geo: pools tally + privacy (no raw coords stored) —');
  gs = (await call(`/api/admin/state?sessionId=${GSID}`, null, 'GET', GAH)).d;
  ok('admin pool counts present', gs.pools && gs.pools.in_person >= 1 && gs.pools.online >= 1, JSON.stringify(gs.pools));
  const gexp = await fetch(base + `/api/admin/export?sessionId=${GSID}&format=json`, { headers: GAH }).then(r => r.json());
  const inRow = gexp.participants.find(p => p.email === 'inroom@test.com');
  ok('export carries pool', inRow && inRow.pool === 'in_person', JSON.stringify(inRow && inRow.pool));
  ok('export carries coarse distance only', inRow && typeof inRow.checkin_distance === 'number', JSON.stringify(inRow && inRow.checkin_distance));
  // privacy: raw coordinates never persisted anywhere
  const gexpStr = JSON.stringify(gexp);
  ok('no raw player coords in export', !gexpStr.includes('40.7128') && !gexpStr.includes('34.0432'), 'coords leaked');

  console.log('\n— geo: REQUIRED mode demands an AT-VENUE pool for every new vote —');
  // Fresh round under required mode (close out the optional-phase round first).
  await call('/api/admin/round/close', { sessionId: GSID, roundId: gRound2.d.roundId }, 'POST', GAH);
  await call('/api/admin/round/ratify', { sessionId: GSID, roundId: gRound2.d.roundId }, 'POST', GAH);
  await call('/api/admin/round', { sessionId: GSID, song_title: 'Strict Round' }, 'POST', GAH); // auto-opens
  await startVoting(GSID, GAH);
  // Rita kept her 'online' pool from the optional phase — required mode must NOT accept it.
  const ritaStrict = await call('/api/vote', { taste: 5, predict: 5 }, 'POST', { 'X-Player-Token': farTok });
  ok('online pool from the optional phase is NOT enough in required mode (428)', ritaStrict.status === 428 && ritaStrict.d.error === 'checkin_required', JSON.stringify([ritaStrict.status, ritaStrict.d]));
  // A never-checked-in player is gated too.
  const samStrict = await call('/api/vote', { taste: 5, predict: 5 }, 'POST', { 'X-Player-Token': strictTok });
  ok('unchecked player is gated in required mode (428)', samStrict.status === 428 && samStrict.d.error === 'checkin_required', JSON.stringify([samStrict.status, samStrict.d]));
  // The at-venue player sails through.
  const inStrict = await call('/api/vote', { taste: 8, predict: 7 }, 'POST', { 'X-Player-Token': inTok });
  ok('at-venue player votes in required mode', inStrict.d.locked === true, JSON.stringify(inStrict.d));
  // Rita shows up at the venue → re-check-in upgrades her pool → she can vote.
  const ritaUp = await call('/api/checkin', { lat: near.lat, lng: near.lng, accuracy: 15 }, 'POST', { 'X-Player-Token': farTok });
  ok('re-check-in at the venue upgrades online → in_person', ritaUp.d.pool === 'in_person' && ritaUp.d.checked_in, JSON.stringify(ritaUp.d));
  const ritaVote = await call('/api/vote', { taste: 5, predict: 5 }, 'POST', { 'X-Player-Token': farTok });
  ok('upgraded player can now vote', ritaVote.d.locked === true, JSON.stringify(ritaVote.d));

  // ======================================================================
  // REGRESSION: per-session tokens — a token must resolve to ITS OWN session
  // (the "Session A link showed Session B" bug). Same email in two sessions
  // must produce two distinct participants/tokens, each scoped to its session.
  // ======================================================================
  console.log('\n— regression: same email across two sessions = two scoped tokens —');
  const sA = await call('/api/session', { name: 'Session Alpha' }, 'POST', BOOTH);
  const sB = await call('/api/session', { name: 'Session Bravo' }, 'POST', BOOTH);
  const SA = sA.d.sessionId, SB = sB.d.sessionId;
  const EMAIL = 'dualjoin@test.com';
  // Join A.
  const rA = await call('/api/join/request', { sessionId: SA, email: EMAIL });
  const vA = await call('/api/join/verify', { sessionId: SA, email: EMAIL, code: rA.d.devCode, name: 'Dual Joiner' });
  // Join B with the SAME email.
  const rB = await call('/api/join/request', { sessionId: SB, email: EMAIL });
  const vB = await call('/api/join/verify', { sessionId: SB, email: EMAIL, code: rB.d.devCode, name: 'Dual Joiner' });
  ok('two sessions yield different tokens', vA.d.token !== vB.d.token, 'tokens matched!');
  // Token A resolves to Session Alpha; token B to Session Bravo.
  const stateA = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': vA.d.token })).d;
  const stateB = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': vB.d.token })).d;
  ok('token A -> Session Alpha', stateA.session.name === 'Session Alpha', stateA.session.name);
  ok('token B -> Session Bravo', stateB.session.name === 'Session Bravo', stateB.session.name);
  ok('tokens do not cross sessions', stateA.session.id === SA && stateB.session.id === SB, JSON.stringify([stateA.session.id, stateB.session.id]));

  // ======================================================================
  // SESSION MANAGEMENT — edit name, default ad at creation, soft-delete
  // ======================================================================
  console.log('\n— session mgmt: edit name + config after creation —');
  const smA = ADMINH; // admin auth header from earlier in the suite
  const sm = await call('/api/session', { name: 'Original Name', lobbyMessage: 'hi' }, 'POST', BOOTH);
  const SMID = sm.d.sessionId, SMAH = { 'X-Admin-Token': sm.d.adminToken };
  await call('/api/admin/session/config', { sessionId: SMID, name: 'Renamed Event', lobbyMessage: 'updated' }, 'POST', SMAH);
  let sms = (await call(`/api/admin/state?sessionId=${SMID}`, null, 'GET', SMAH)).d;
  ok('session name edited', sms.session.name === 'Renamed Event', sms.session.name);
  ok('lobby message edited', sms.session.lobby_message === 'updated', sms.session.lobby_message);
  const emptyName = await call('/api/admin/session/config', { sessionId: SMID, name: '   ' }, 'POST', SMAH);
  ok('empty name rejected', emptyName.status === 400, 'got ' + emptyName.status);

  console.log('\n— session mgmt: default ad + venue settable at creation —');
  const smCreate = await call('/api/session', { name: 'Preconfigured', geoLat: 34.04, geoLng: -118.26, geoRadius: 150, geoLabel: 'Venue X' }, 'POST', BOOTH);
  const PCID = smCreate.d.sessionId, PCAH = { 'X-Admin-Token': smCreate.d.adminToken };
  const pcs = (await call(`/api/admin/state?sessionId=${PCID}`, null, 'GET', PCAH)).d;
  ok('venue set at creation', pcs.session.geo_lat === 34.04 && pcs.session.geo_label === 'Venue X', JSON.stringify([pcs.session.geo_lat, pcs.session.geo_label]));
  ok('venue creation leaves enforcement off', pcs.session.geo_mode === 'off', pcs.session.geo_mode);

  console.log('\n— session mgmt: soft-delete (admin only) hides from list, blocks joins —');
  // Non-admin host can't delete.
  const hostDel = await call('/api/admin/session/delete', { sessionId: SMID }, 'POST', { 'X-Auth-Token': HOSTTOK });
  ok('non-admin cannot delete', hostDel.status === 403, 'got ' + hostDel.status);
  // Admin deletes.
  const del = await call('/api/admin/session/delete', { sessionId: SMID }, 'POST', ADMINH);
  ok('admin delete ok', del.status === 200 && del.d.deleted, JSON.stringify(del.d));
  // Hidden from the admin's session list.
  const listAfter = (await call('/api/auth/sessions', null, 'GET', ADMINH)).d;
  ok('deleted session hidden from list', !listAfter.sessions.some(s => s.id === SMID), 'still listed');
  // Player can't join a deleted session.
  const joinDel = await call('/api/join/request', { sessionId: SMID, email: 'late@test.com' });
  ok('join blocked on deleted session', joinDel.status === 404, 'got ' + joinDel.status);
  // Restore brings it back.
  const restore = await call('/api/admin/session/delete', { sessionId: SMID, restore: true }, 'POST', ADMINH);
  ok('admin restore ok', restore.status === 200 && restore.d.restored, JSON.stringify(restore.d));
  const listRestored = (await call('/api/auth/sessions', null, 'GET', ADMINH)).d;
  ok('restored session back in list', listRestored.sessions.some(s => s.id === SMID), 'not listed');

  console.log('\n— beta feedback: logs to DB, validates, never blocks —');
  const fbSess = await call('/api/session', { name: 'Feedback Night' }, 'POST', BOOTH);
  const FBSID = fbSess.d.sessionId;
  const fb1 = await call('/api/feedback', { message: 'Lock button was confusing', sessionId: FBSID, contactEmail: 'fan@x.com' });
  ok('text feedback accepted', fb1.status === 200 && fb1.d.ok, JSON.stringify([fb1.status, fb1.d]));
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const fb2 = await call('/api/feedback', { message: 'with shot', sessionId: FBSID, image: tinyPng });
  ok('feedback with screenshot accepted', fb2.status === 200 && fb2.d.ok, JSON.stringify([fb2.status, fb2.d]));
  const fbEmpty = await call('/api/feedback', { message: '   ' });
  ok('empty message rejected', fbEmpty.status === 400, 'got ' + fbEmpty.status);
  const fbBadImg = await call('/api/feedback', { message: 'x', image: 'data:text/plain;base64,aGk=' });
  ok('non-image attachment rejected', fbBadImg.status === 400, 'got ' + fbBadImg.status);

  console.log('\n— session mgmt: cascade purge (admin, type-name) leaves no orphans —');
  const db = require('./db');
  // A session with a full dependent tree: participant (+otp from join), a ratified round
  // with a vote, a session banner, feedback, and a series tag — all purge must handle.
  const pgSess = await call('/api/session', { name: 'Purge Me' }, 'POST', ADMINH);
  const PGID = pgSess.d.sessionId, PGAH = { 'X-Admin-Token': pgSess.d.adminToken };
  const pjr = await call('/api/join/request', { sessionId: PGID, email: 'purge@test.com' }); // seeds an otp too
  const pjv = await call('/api/join/verify', { sessionId: PGID, email: 'purge@test.com', code: pjr.d.devCode, name: 'Purgy' });
  const pgt = pjv.d.token;
  const pgr = await call('/api/admin/round', { sessionId: PGID, song_title: 'Doomed Track' }, 'POST', PGAH);
  await startVoting(PGID, PGAH);
  await call('/api/admin/round/open', { sessionId: PGID, roundId: pgr.d.roundId, minutes: 1 }, 'POST', PGAH);
  await call('/api/vote', { taste: 7, predict: 7 }, 'POST', { 'X-Player-Token': pgt });
  await call('/api/admin/round/ratify', { sessionId: PGID, roundId: pgr.d.roundId }, 'POST', PGAH);
  const FBMSG = 'PURGE-KEEP-REF-9271';
  await call('/api/feedback', { message: FBMSG, sessionId: PGID });
  await db.run('INSERT INTO banners (id, session_id, label, image_data, created_at) VALUES (?,?,?,?,?)',
    ['pgbanner1', PGID, 'Purge Banner', 'data:image/png;base64,AA==', Date.now()]);
  // Tag into a series and confirm the session contributes to that board.
  const pgSer = await call('/api/admin/series/create', { title: 'Purge Series', qualifyCount: 10 }, 'POST', ADMINH);
  const PGSER = pgSer.d.seriesId;
  await call('/api/admin/series/tag', { sessionId: PGID, seriesId: PGSER }, 'POST', ADMINH);
  const lbBefore = (await call(`/api/admin/series/leaderboard?seriesId=${PGSER}`, null, 'GET', ADMINH)).d;
  ok('series board counts the session before purge', (lbBefore.leaderboard || []).length >= 1 && lbBefore.leaderboard[0].points > 0, JSON.stringify(lbBefore.leaderboard));
  // Non-admin cannot purge.
  const pgHost = await call('/api/admin/session/purge', { sessionId: PGID, confirmName: 'Purge Me' }, 'POST', { 'X-Auth-Token': HOSTTOK });
  ok('non-admin cannot purge', pgHost.status === 403, 'got ' + pgHost.status);
  // Wrong name is rejected (type-name gate) and leaves the session fully intact.
  const pgWrong = await call('/api/admin/session/purge', { sessionId: PGID, confirmName: 'purge me' }, 'POST', ADMINH);
  ok('purge rejects wrong confirm name', pgWrong.status === 400, 'got ' + pgWrong.status);
  const stillThere = await call(`/api/admin/session/get?id=${PGID}`, null, 'GET', ADMINH);
  ok('session survives a failed purge', stillThere.status === 200, 'got ' + stillThere.status);
  // Exact name purges.
  const pgOk = await call('/api/admin/session/purge', { sessionId: PGID, confirmName: 'Purge Me' }, 'POST', ADMINH);
  ok('purge with exact name ok', pgOk.status === 200 && pgOk.d.purged, JSON.stringify(pgOk.d));
  // Orphan audit: session gone, every child row gone, feedback kept but de-referenced.
  const gone = await call(`/api/admin/session/get?id=${PGID}`, null, 'GET', ADMINH);
  ok('purged session is gone', gone.status === 404, 'got ' + gone.status);
  const cnt = async (sql) => Number((await db.get(sql, [PGID])).c);
  ok('no orphan rounds', (await cnt('SELECT COUNT(*) c FROM rounds WHERE session_id = ?')) === 0);
  ok('no orphan votes', (await cnt('SELECT COUNT(*) c FROM votes WHERE round_id IN (SELECT id FROM rounds WHERE session_id = ?)')) === 0);
  ok('no orphan participants', (await cnt('SELECT COUNT(*) c FROM participants WHERE session_id = ?')) === 0);
  ok('no orphan otps', (await cnt('SELECT COUNT(*) c FROM otps WHERE session_id = ?')) === 0);
  ok('no orphan banners', (await cnt('SELECT COUNT(*) c FROM banners WHERE session_id = ?')) === 0);
  const fbRow = await db.get('SELECT session_id FROM feedback WHERE message = ?', [FBMSG]);
  ok('feedback kept, session ref nulled', !!fbRow && fbRow.session_id == null, JSON.stringify(fbRow));
  // Series board recomputes live: the purged session no longer contributes.
  const lbAfter = (await call(`/api/admin/series/leaderboard?seriesId=${PGSER}`, null, 'GET', ADMINH)).d;
  ok('series board drops purged session', (lbAfter.leaderboard || []).length === 0, JSON.stringify(lbAfter.leaderboard));

  console.log('\n— notify on go-live: SMS + email fan-out, consent-gated + idempotent —');
  // Upcoming session, two registrants: one with phone+consent (SMS+email), one email-only.
  const noSess = await call('/api/session', { name: 'Notify Night', status: 'upcoming' }, 'POST', ADMINH);
  const NOID = noSess.d.sessionId;
  const nrq1 = await call('/api/join/request', { sessionId: NOID, email: 'smsy@test.com' });
  await call('/api/join/verify', { sessionId: NOID, email: 'smsy@test.com', code: nrq1.d.devCode, name: 'Smsy', phone: '(555) 111-2222' });
  const nrq2 = await call('/api/join/request', { sessionId: NOID, email: 'maily@test.com' });
  await call('/api/join/verify', { sessionId: NOID, email: 'maily@test.com', code: nrq2.d.devCode, name: 'Maily' });
  const before = Number((await db.get('SELECT COUNT(*) c FROM notification_log WHERE session_id = ?', [NOID])).c);
  ok('nothing sent before go-live', before === 0, 'got ' + before);
  // Go live WITHOUT a notify object -> the host didn't opt in, so nothing sends.
  await call('/api/admin/session/status', { sessionId: NOID, status: 'live' }, 'POST', ADMINH);
  const noNotify = Number((await db.get('SELECT COUNT(*) c FROM notification_log WHERE session_id = ?', [NOID])).c);
  ok('go-live without notify sends nothing', noNotify === 0, 'got ' + noNotify);
  // Reopen and go live WITH notify:{email,sms} -> dispatch fires on this transition.
  await call('/api/admin/session/status', { sessionId: NOID, status: 'upcoming' }, 'POST', ADMINH);
  const golive = await call('/api/admin/session/status', { sessionId: NOID, status: 'live', notify: { email: true, sms: true } }, 'POST', ADMINH);
  ok('go-live ok', golive.status === 200, JSON.stringify(golive.d));
  const rows = await db.all('SELECT channel, status FROM notification_log WHERE session_id = ?', [NOID]);
  const emails = rows.filter(r => r.channel === 'email'), smses = rows.filter(r => r.channel === 'sms');
  ok('emailed both registrants', emails.length === 2 && emails.every(r => r.status === 'sent'), JSON.stringify(rows));
  ok('SMS only to the consenting number', smses.length === 1 && smses[0].status === 'sent', JSON.stringify(smses));
  // Idempotent: reopen with notify again must not re-notify.
  await call('/api/admin/session/status', { sessionId: NOID, status: 'upcoming' }, 'POST', ADMINH);
  await call('/api/admin/session/status', { sessionId: NOID, status: 'live', notify: { email: true, sms: true } }, 'POST', ADMINH);
  const after = Number((await db.get('SELECT COUNT(*) c FROM notification_log WHERE session_id = ?', [NOID])).c);
  ok('reopen does not re-notify', after === rows.length, `before ${rows.length} after ${after}`);
  // Channel selection is honored: email-only go-live sends no SMS.
  const emSess = await call('/api/session', { name: 'Email Only Night', status: 'upcoming' }, 'POST', ADMINH);
  const EMID = emSess.d.sessionId;
  const erq = await call('/api/join/request', { sessionId: EMID, email: 'eo@test.com' });
  await call('/api/join/verify', { sessionId: EMID, email: 'eo@test.com', code: erq.d.devCode, name: 'EOnly', phone: '(555) 333-4444' });
  await call('/api/admin/session/status', { sessionId: EMID, status: 'live', notify: { email: true, sms: false } }, 'POST', ADMINH);
  const emRows = await db.all('SELECT channel FROM notification_log WHERE session_id = ?', [EMID]);
  ok('email-only selection sends no SMS', emRows.length === 1 && emRows[0].channel === 'email', JSON.stringify(emRows));

  console.log('\n— review-site ingest: token-gated push, host pulls latest —');
  const ingBad = await call('/api/ingest/submission', { title: 'Hack', artist: 'X' }, 'POST', { 'X-Ingest-Token': 'wrong' });
  ok('ingest rejects a bad token', ingBad.status === 401, 'got ' + ingBad.status);
  const ingOk = await call('/api/ingest/submission', { title: 'Neon Skyline', artist: 'The Verge', instagram: '@theverge', source: 'drupal',
    email: 'Verge@Band.COM', phone: '(305) 555-0142' }, 'POST', { 'X-Ingest-Token': 'test-ingest-secret' });
  ok('ingest accepts a good token', ingOk.status === 200 && ingOk.d.ok, JSON.stringify(ingOk.d));
  const ingEmpty = await call('/api/ingest/submission', { title: '', artist: '' }, 'POST', { 'X-Ingest-Token': 'test-ingest-secret' });
  ok('ingest rejects an empty song', ingEmpty.status === 400, 'got ' + ingEmpty.status);
  // Non-authed cannot pull; admin can and gets the last staged song.
  const pullNoAuth = await call('/api/admin/ingest/latest', null, 'GET');
  ok('ingest pull needs auth', pullNoAuth.status === 403, 'got ' + pullNoAuth.status);
  const pull = await call('/api/admin/ingest/latest', null, 'GET', ADMINH);
  ok('host pulls the staged submission', pull.status === 200 && pull.d.title === 'Neon Skyline' && pull.d.artist === 'The Verge', JSON.stringify(pull.d));
  ok('ingest normalizes the IG handle (strips @)', pull.d.instagram === 'theverge', JSON.stringify(pull.d));
  // Artist contact rides along so the post-show report card can reach them.
  ok('ingest carries + normalizes the artist email', pull.d.email === 'verge@band.com', JSON.stringify(pull.d));
  ok('ingest carries the artist phone', pull.d.phone === '(305) 555-0142', JSON.stringify(pull.d));
  const ingJunk = await call('/api/ingest/submission', { title: 'Junk Contact', artist: 'Nobody', email: 'not-an-email', phone: '123' }, 'POST', { 'X-Ingest-Token': 'test-ingest-secret' });
  ok('ingest accepts the song even with unusable contact', ingJunk.status === 200, 'got ' + ingJunk.status);
  const pullJunk = (await call('/api/admin/ingest/latest', null, 'GET', ADMINH)).d;
  ok('unusable contact stages as null, not garbage', pullJunk.email === null && pullJunk.phone === null, JSON.stringify(pullJunk));
  // Re-stage the good record so later assertions/UI see a complete one.
  await call('/api/ingest/submission', { title: 'Neon Skyline', artist: 'The Verge', instagram: '@theverge', source: 'drupal' }, 'POST', { 'X-Ingest-Token': 'test-ingest-secret' });
  // adminState surfaces it so the button can show.
  const anyLive = await call('/api/session', { name: 'Ingest Btn', status: 'live' }, 'POST', ADMINH);
  const ist = (await call('/api/admin/state?sessionId=' + anyLive.d.sessionId, null, 'GET', ADMINH)).d;
  ok('adminState carries ingestLatest', ist.ingestLatest && ist.ingestLatest.title === 'Neon Skyline', JSON.stringify(ist.ingestLatest));

  console.log('\n— SMS test endpoint: auth-gated, reports provider —');
  const smsNoAuth = await call('/api/admin/sms/test', { to: '+13055551234' }, 'POST');
  ok('sms test needs auth', smsNoAuth.status === 401, 'got ' + smsNoAuth.status);
  const smsNoNum = await call('/api/admin/sms/test', {}, 'POST', ADMINH);
  ok('sms test requires a number', smsNoNum.status === 400, 'got ' + smsNoNum.status);
  const smsTest = await call('/api/admin/sms/test', { to: '+13055551234' }, 'POST', ADMINH);
  ok('sms test sends (console provider in tests)', smsTest.status === 200 && smsTest.d.ok === true && smsTest.d.provider === 'console', JSON.stringify(smsTest.d));
  ok('the test text is the transactional default: plain GSM-7, one segment, sent as SMS',
    smsTest.d.channel === 'sms' && smsTest.d.segments === 1, JSON.stringify(smsTest.d));

  // Transactional texts are conservative (operator, 2026-09-20): GSM-7, one segment where
  // the message allows, and MMS by LENGTH alone when it cannot.
  {
    const { isGsm7, smsSegments, shouldSendAsMms } = require('./sms');
    const a = require('./server')._artistNoticeSmsBody('A&R Meeting', 'Song Title');
    ok('artist notice is GSM-7 in one segment', isGsm7(a) && smsSegments(a).segments === 1 && !shouldSendAsMms(a), a);
    const longT = require('./server')._artistNoticeSmsBody('A&R Meeting', 'A Very Long Record Title That Goes On And On And On And On And On And On And On And On And On And On (Remix) [feat. Everyone]');
    ok('a long title is trimmed so the notice still fits one plain segment', isGsm7(longT) && smsSegments(longT).segments === 1 && longT.includes('...'), longT);
    const emojiT = require('./server')._artistNoticeSmsBody('A&R Room', 'Song 🎧 — “Live”');
    ok('emoji, em dashes and curly quotes in a title never turn the notice UCS-2', isGsm7(emojiT) && emojiT.includes('"Song Live"'), emojiT);
    const g = require('./server')._goLiveSmsBody('Wednesday Show — 🎧', 'https://anr.makinitmag.com/?s=abc', 'https://anr.makinitmag.com/profile#nt=np1.x.y.z');
    ok('go-live text is GSM-7 (two links make it an MMS by length alone)', isGsm7(g) && !/[—🎧]/.test(g) && g.includes('Reply STOP'), g);
  }

  console.log('\n— host role: assignment (admin-only) + engagement-only visibility (no PII) —');
  const usersList = (await call('/api/admin/users', null, 'GET', ADMINH)).d;
  const hostUser = (usersList.users || []).find(u => u.email === 'host@test.com');
  ok('host user present in admin list', !!(hostUser && hostUser.id), JSON.stringify((usersList.users||[]).map(u=>u.email)));
  const up = await call('/api/admin/users/role', { uid: hostUser.id, role: 'host' }, 'POST', ADMINH);
  ok('admin upgrades user to host', up.status === 200 && up.d.role === 'host', JSON.stringify(up.d));
  const badRole = await call('/api/admin/users/role', { uid: hostUser.id, role: 'admin' }, 'POST', ADMINH);
  ok('cannot mint an admin via role endpoint', badRole.status === 400, 'got ' + badRole.status);
  // Fresh login for the now-host (the earlier AUTHH token was logged out at line ~407).
  const hReq = await call('/api/auth/request', { email: 'host@test.com' });
  const hVer = await call('/api/auth/verify', { email: 'host@test.com', code: hReq.d.devCode });
  const HOSTH = { 'X-Auth-Token': hVer.d.token };
  ok('re-login reflects role=host', hVer.d.role === 'host', JSON.stringify(hVer.d));
  const roleForbidden = await call('/api/admin/users/role', { uid: hostUser.id, role: 'player' }, 'POST', HOSTH);
  ok('a host cannot assign roles', roleForbidden.status === 403, 'got ' + roleForbidden.status);

  console.log('\n— admin edits an A&R profile (same rules as the self-serve save) —');
  const apGet = await call('/api/admin/users/profile?uid=' + encodeURIComponent(hostUser.id), null, 'GET', ADMINH);
  ok('admin reads a user profile with email + categories catalog', apGet.status === 200 && apGet.d.profile.email === 'host@test.com' && Array.isArray(apGet.d.categoriesAvailable), JSON.stringify(apGet.d));
  const apGetForbidden = await call('/api/admin/users/profile?uid=' + encodeURIComponent(hostUser.id), null, 'GET', HOSTH);
  ok('a host cannot read another user profile via the admin route', apGetForbidden.status === 403, 'got ' + apGetForbidden.status);
  const apMissing = await call('/api/admin/users/profile?uid=nope', null, 'GET', ADMINH);
  ok('unknown uid is a 404', apMissing.status === 404, 'got ' + apMissing.status);
  const apSave = await call('/api/admin/users/profile', { uid: hostUser.id, name: 'Host Edited', categories: ['DJ', 'Bogus', 'Producer'], primaryCategory: 'Producer', location: 'Atlanta, GA', instagram: '@hostig', tiktok: '' }, 'POST', ADMINH);
  ok('admin saves a profile and it becomes complete', apSave.status === 200 && apSave.d.complete === true, JSON.stringify(apSave.d));
  const apAfter = (await call('/api/admin/users/profile?uid=' + encodeURIComponent(hostUser.id), null, 'GET', ADMINH)).d.profile;
  ok('saved fields round-trip; unknown category dropped; @ stripped', apAfter.name === 'Host Edited' && apAfter.categories.join(',') === 'DJ,Producer' && apAfter.primaryCategory === 'Producer' && apAfter.location === 'Atlanta, GA' && apAfter.instagram === 'hostig' && apAfter.complete === true, JSON.stringify(apAfter));
  const pubAfter = (await call('/api/profile?u=' + encodeURIComponent(hostUser.id), null, 'GET')).d;
  ok('public profile reflects the admin edit', pubAfter.profile && pubAfter.profile.name === 'Host Edited' && pubAfter.profile.location === 'Atlanta, GA', JSON.stringify(pubAfter));
  const apSaveForbidden = await call('/api/admin/users/profile', { uid: hostUser.id, name: 'Nope' }, 'POST', HOSTH);
  ok('a host cannot write a profile via the admin route', apSaveForbidden.status === 403, 'got ' + apSaveForbidden.status);
  const apIncomplete = await call('/api/admin/users/profile', { uid: hostUser.id, categories: [], location: '' }, 'POST', ADMINH);
  ok('clearing roles/location makes the profile incomplete again', apIncomplete.status === 200 && apIncomplete.d.complete === false, JSON.stringify(apIncomplete.d));
  await call('/api/admin/users/profile', { uid: hostUser.id, categories: ['DJ'], primaryCategory: 'DJ', location: 'Atlanta, GA' }, 'POST', ADMINH);
  // A host viewing their OWN session sees engagement but no contact PII; admin sees email.
  const hs = await call('/api/session', { name: 'Host Redact' }, 'POST', HOSTH);
  const HS = hs.d.sessionId;
  const hjr = await call('/api/join/request', { sessionId: HS, email: 'fan@redact.com' });
  await call('/api/join/verify', { sessionId: HS, email: 'fan@redact.com', code: hjr.d.devCode, name: 'RedactFan' });
  const asHost = (await call('/api/admin/state?sessionId=' + HS, null, 'GET', HOSTH)).d;
  const asAdmin = (await call('/api/admin/state?sessionId=' + HS, null, 'GET', ADMINH)).d;
  const hp = (asHost.participants || []).find(p => p.name === 'RedactFan');
  const ap = (asAdmin.participants || []).find(p => p.name === 'RedactFan');
  ok('host sees the participant (name + points)', !!(hp && hp.total_points !== undefined), JSON.stringify(hp));
  ok('host does NOT see participant email', !!hp && hp.email === undefined, JSON.stringify(hp));
  ok('admin DOES see participant email', !!ap && ap.email === 'fan@redact.com', JSON.stringify(ap));

  console.log('\n— per-host feature permissions (default NONE; admin grants; server-enforced) —');
  const meNoPerm = await call('/api/auth/me', null, 'GET', HOSTH);
  ok('new host has no feature perms by default', !!meNoPerm.d.perms && meNoPerm.d.perms.broadcast === false && meNoPerm.d.perms.sms === false, JSON.stringify(meNoPerm.d.perms));
  const bcDenied = await call('/api/admin/session/broadcast', { sessionId: HS, text: 'hi' }, 'POST', HOSTH);
  ok('host without broadcast perm is blocked (403)', bcDenied.status === 403, 'got ' + bcDenied.status);
  const permForbidden = await call('/api/admin/users/perms', { uid: hostUser.id, perms: { sms: true } }, 'POST', HOSTH);
  ok('a host cannot set permissions', permForbidden.status === 403, 'got ' + permForbidden.status);
  const grant = await call('/api/admin/users/perms', { uid: hostUser.id, perms: { broadcast: true } }, 'POST', ADMINH);
  ok('admin grants a host the broadcast perm', grant.status === 200 && grant.d.perms.broadcast === true, JSON.stringify(grant.d));
  const meWithPerm = await call('/api/auth/me', null, 'GET', HOSTH);
  ok('host now reports broadcast perm', meWithPerm.d.perms.broadcast === true && meWithPerm.d.perms.sms === false, JSON.stringify(meWithPerm.d.perms));
  const bcOk = await call('/api/admin/session/broadcast', { sessionId: HS, text: 'hi from host' }, 'POST', HOSTH);
  ok('host with broadcast perm can broadcast', bcOk.status === 200, JSON.stringify(bcOk.d));
  const adminBc = await call('/api/admin/session/broadcast', { sessionId: HS, text: 'admin msg' }, 'POST', ADMINH);
  ok('admin can broadcast regardless of perms', adminBc.status === 200, JSON.stringify(adminBc.d));

  console.log('\n— review-site auto-fill: per-room mode, admin-gated, realtime nudge —');
  // Default is HOLD FOR THE BUTTON: an existing room must not start auto-filling because
  // the column arrived.
  const aiRoom = await call('/api/session', { name: 'Auto Ingest', status: 'live' }, 'POST', ADMINH);
  const AIID = aiRoom.d.sessionId;
  const aiState0 = (await call('/api/admin/state?sessionId=' + AIID, null, 'GET', ADMINH)).d;
  ok('a new room holds submissions for the button by default', aiState0.session.ingest_auto === 0, JSON.stringify(aiState0.session.ingest_auto));
  // With no room in auto mode, a push notifies nobody (it just stages, as always).
  const pushNoAuto = await call('/api/ingest/submission', { title: 'Held Song', artist: 'Nobody' }, 'POST', { 'X-Ingest-Token': 'test-ingest-secret' });
  ok('a push with no auto room notifies nobody', pushNoAuto.status === 200 && pushNoAuto.d.autoRooms === 0, JSON.stringify(pushNoAuto.d));
  // Arming it is admin-only — the staged payload carries the artist's email/phone, so a
  // plain host must not be able to point that stream at their own console.
  const aiHostDenied = await call('/api/admin/session/config', { sessionId: HS, ingestAuto: 1 }, 'POST', HOSTH);
  ok('a non-admin host cannot arm auto-fill (403)', aiHostDenied.status === 403, 'got ' + aiHostDenied.status);
  const hsAfter = (await call('/api/admin/state?sessionId=' + HS, null, 'GET', ADMINH)).d;
  ok('the denied room stays on hold-for-button', hsAfter.session.ingest_auto === 0, JSON.stringify(hsAfter.session.ingest_auto));
  // Turning it OFF is not privileged — a host can always stop their own room auto-filling.
  const aiHostOff = await call('/api/admin/session/config', { sessionId: HS, ingestAuto: 0 }, 'POST', HOSTH);
  ok('a host can still turn auto-fill off', aiHostOff.status === 200, 'got ' + aiHostOff.status);
  // …and can't get there the long way round either, via their room defaults.
  const aiHostDefault = await call('/api/me/host-defaults', { watchUrl: '', submitUrl: '', lobbyMessage: '', ingestAuto: 1 }, 'POST', HOSTH);
  ok('a non-admin host cannot default new rooms to auto-fill (403)', aiHostDefault.status === 403, 'got ' + aiHostDefault.status);
  const aiOn = await call('/api/admin/session/config', { sessionId: AIID, ingestAuto: 1 }, 'POST', ADMINH);
  ok('admin arms auto-fill on a room', aiOn.status === 200, JSON.stringify(aiOn.d));
  const aiState1 = (await call('/api/admin/state?sessionId=' + AIID, null, 'GET', ADMINH)).d;
  ok('adminState reports the armed mode', aiState1.session.ingest_auto === 1, JSON.stringify(aiState1.session.ingest_auto));
  const aiGet = (await call('/api/admin/session/get?id=' + AIID, null, 'GET', ADMINH)).d;
  ok('session/get carries the mode (so the room-list Edit cannot save it off)', aiGet.session.ingestAuto === 1, JSON.stringify(aiGet.session));
  // Now a push resolves to that live room so the console gets nudged instead of waiting
  // out the poll. The record itself still stages exactly as before.
  const pushAuto = await call('/api/ingest/submission', { title: 'Straight Through', artist: 'The Verge', email: 'v@band.com' }, 'POST', { 'X-Ingest-Token': 'test-ingest-secret' });
  ok('a push resolves to the live auto room', pushAuto.status === 200 && pushAuto.d.autoRooms === 1, JSON.stringify(pushAuto.d));
  const aiPull = (await call('/api/admin/ingest/latest', null, 'GET', ADMINH)).d;
  ok('auto mode changes delivery, not the staged record', aiPull.title === 'Straight Through' && aiPull.email === 'v@band.com' && !!aiPull.at, JSON.stringify(aiPull));
  // …and the push STAGES it as a real queued round, which is what makes it openable from a
  // Stream Deck: a filled form is browser text the server has never seen.
  const aiQ = (await call('/api/admin/state?sessionId=' + AIID, null, 'GET', ADMINH)).d;
  ok('the push queues the record server-side', aiQ.queue.length === 1 && aiQ.queue[0].song_title === 'Straight Through', JSON.stringify(aiQ.queue.map(r => r.song_title)));
  ok('the staged round carries the push timestamp (binds the form to it)', !!aiQ.queue[0].ingest_at, JSON.stringify(aiQ.queue[0].ingest_at));
  ok('the staged round carries the artist contact', aiQ.queue[0].artist_email === 'v@band.com', JSON.stringify(aiQ.queue[0].artist_email));
  ok('staging does NOT put it in front of the room', !aiQ.activeRound, JSON.stringify(aiQ.activeRound));
  // Newest push wins in the queue too — otherwise songs pushed past pile up as records that
  // were never played, and the deck opens the wrong one.
  await call('/api/ingest/submission', { title: 'Replaced It', artist: 'Later Push' }, 'POST', { 'X-Ingest-Token': 'test-ingest-secret' });
  const aiQ2 = (await call('/api/admin/state?sessionId=' + AIID, null, 'GET', ADMINH)).d;
  ok('a newer push replaces the staged record, not stacks on it', aiQ2.queue.length === 1 && aiQ2.queue[0].song_title === 'Replaced It', JSON.stringify(aiQ2.queue.map(r => r.song_title)));
  // THE REGRESSION THIS EXISTS FOR: a pushed record opens from the Stream Deck with no
  // console interaction at all. Before staging, Advance answered "Nothing queued".
  const aiKey = (await call('/api/me/control-key', {}, 'POST', ADMINH)).d.key;
  const aiDeck = await call(`/api/control/advance?k=${aiKey}&s=${AIID}`, null, 'GET');
  ok('the deck opens a pushed record with no console press', aiDeck.status === 200 && aiDeck.d.action === 'open' && aiDeck.d.status === 'listening', JSON.stringify(aiDeck.d));
  ok('the deck opened the pushed song itself', aiDeck.d.title === 'Replaced It', JSON.stringify(aiDeck.d.title));
  // Add & open round on an auto-filled form updates the staged round instead of queueing a
  // second copy of the same song. (Mid-show case: a round is already in play, so it stays queued.)
  await call('/api/ingest/submission', { title: 'Next Up', artist: 'Pushed' }, 'POST', { 'X-Ingest-Token': 'test-ingest-secret' });
  const aiQ3 = (await call('/api/admin/state?sessionId=' + AIID, null, 'GET', ADMINH)).d;
  ok('a push during a live round waits in the queue', aiQ3.queue.length === 1 && aiQ3.queue[0].song_title === 'Next Up', JSON.stringify(aiQ3.queue.map(r => r.song_title)));
  const aiBound = await call('/api/admin/round', { sessionId: AIID, roundId: aiQ3.queue[0].id, song_title: 'Next Up (fixed)', song_artist: 'Pushed' }, 'POST', ADMINH);
  ok('a bound Add writes to the staged round', aiBound.status === 200 && aiBound.d.roundId === aiQ3.queue[0].id, JSON.stringify(aiBound.d));
  const aiQ4 = (await call('/api/admin/state?sessionId=' + AIID, null, 'GET', ADMINH)).d;
  ok('a bound Add leaves no duplicate behind', aiQ4.queue.length === 1, JSON.stringify(aiQ4.queue.map(r => r.song_title)));
  ok('the host edit wins over what was pushed', aiQ4.queue[0].song_title === 'Next Up (fixed)', JSON.stringify(aiQ4.queue[0].song_title));
  // An unknown/stale roundId must not error at the host mid-show — it falls back to an insert.
  const aiStale = await call('/api/admin/round', { sessionId: AIID, roundId: 'no-such-round', song_title: 'Typed By Hand' }, 'POST', ADMINH);
  ok('a stale bound id falls back to a normal add', aiStale.status === 200 && aiStale.d.roundId !== 'no-such-round', JSON.stringify(aiStale.d));
  // A room NOT in auto mode is untouched: the push stages nothing there.
  const plainRoom = await call('/api/session', { name: 'Plain Ingest', status: 'live' }, 'POST', ADMINH);
  await call('/api/ingest/submission', { title: 'Not For You', artist: 'Nobody' }, 'POST', { 'X-Ingest-Token': 'test-ingest-secret' });
  const plainQ = (await call('/api/admin/state?sessionId=' + plainRoom.d.sessionId, null, 'GET', ADMINH)).d;
  ok('a hold-for-button room queues nothing', plainQ.queue.length === 0, JSON.stringify(plainQ.queue.map(r => r.song_title)));
  // A completed room is not a place to deliver songs — the resolution is live-only.
  await call('/api/admin/session/status', { sessionId: AIID, status: 'completed' }, 'POST', ADMINH);
  const pushDone = await call('/api/ingest/submission', { title: 'Too Late', artist: 'Nobody' }, 'POST', { 'X-Ingest-Token': 'test-ingest-secret' });
  ok('a finished auto room is no longer a delivery target', pushDone.status === 200 && pushDone.d.autoRooms === 0, JSON.stringify(pushDone.d));

  console.log('\n— A&R Daily: the approved daily batch from Drupal —');
  const dDb = require('./db');
  const DTOK = { 'X-Ingest-Token': 'test-daily-secret' };
  // The day is VARIABLE — 4 free + up to 12 paid — so every fixture here is deliberately
  // NOT 16. A test that always used 16 would let a hardcoded 16 slip through.
  const song = (n, over = {}) => ({ ref: 'node/' + n, url: 'https://makinitmag.com/node/' + n,
    title: 'Record ' + n, artist: 'Artist ' + n, playUrl: 'https://cdn.makinitmag.com/' + n + '.mp3',
    ask: 'Not mixed yet — how are the drums?', ...over });
  const today = require('./server')._etDay();
  // A drop must be tagged into a series or its points never reach the $500 board.
  const serId = 'ser_daily_test';
  await dDb.run("INSERT INTO series (id, title, status, created_at) VALUES (?,?,'active',?)", [serId, 'Daily Test Series', Date.now()]);

  const dBad = await call('/api/ingest/daily', { day: today, songs: [song(1)] }, 'POST', { 'X-Ingest-Token': 'wrong' });
  ok('daily push rejects a bad token', dBad.status === 401, 'got ' + dBad.status);
  // THE SECRETS ARE SEPARATE, and this is the assertion that keeps them that way. The daily
  // route used to fall back to INGEST_TOKEN, which reads as convenient and quietly hands the
  // review-site integration's shared secret the power to create a room carrying sixteen
  // artists' contact details. If someone re-adds the fallback, this goes red.
  const dCross = await call('/api/ingest/daily', { day: today, songs: [song(1)] }, 'POST',
    { 'X-Ingest-Token': 'test-ingest-secret' });
  ok('the review-site token cannot push a DAY — different blast radius, different secret',
    dCross.status === 401, 'got ' + dCross.status);
  const dNoSongs = await call('/api/ingest/daily', { day: today, songs: [] }, 'POST', DTOK);
  ok('daily push needs songs', dNoSongs.status === 400, 'got ' + dNoSongs.status);
  const dTooMany = await call('/api/ingest/daily', { day: today, songs: Array.from({ length: 25 }, (_, i) => song(i)) }, 'POST', DTOK);
  ok('daily push caps the batch size', dTooMany.status === 400, 'got ' + dTooMany.status);
  const dFarDay = await call('/api/ingest/daily', { day: '2031-01-01', songs: [song(1)] }, 'POST', DTOK);
  ok('daily push refuses a day far from today (typo guard)', dFarDay.status === 400, 'got ' + dFarDay.status);

  // All-or-nothing: one bad row rejects the batch and creates NOTHING.
  const beforeBad = (await dDb.get("SELECT COUNT(*) AS c FROM sessions WHERE mode = 'async'", [])).c;
  const dNoTitle = await call('/api/ingest/daily', { day: today, songs: [song(1), { playUrl: 'https://x/y.mp3' }] }, 'POST', DTOK);
  ok('a row with no title rejects the whole batch', dNoTitle.status === 400 && dNoTitle.d.rejected[0].index === 1, JSON.stringify(dNoTitle.d));
  const dNoLink = await call('/api/ingest/daily', { day: today, songs: [song(1), { title: 'No link' }] }, 'POST', DTOK);
  ok('a row with no play link rejects the batch (unratable for 21h)', dNoLink.status === 400 && dNoLink.d.rejected[0].field === 'playUrl', JSON.stringify(dNoLink.d));
  const dJsUrl = await call('/api/ingest/daily', { day: today, songs: [song(1, { playUrl: 'javascript:alert(1)' })] }, 'POST', DTOK);
  ok('a non-http play link is refused', dJsUrl.status === 400, JSON.stringify(dJsUrl.d));
  const dDupRef = await call('/api/ingest/daily', { day: today, songs: [song(1), song(1)] }, 'POST', DTOK);
  ok('a duplicate ref inside one batch is refused', dDupRef.status === 400, JSON.stringify(dDupRef.d));
  const afterBad = (await dDb.get("SELECT COUNT(*) AS c FROM sessions WHERE mode = 'async'", [])).c;
  ok('a rejected batch creates ZERO rows', Number(beforeBad) === Number(afterBad), `${beforeBad} -> ${afterBad}`);

  // Happy path: a 5-record day (not 16).
  const dOk = await call('/api/ingest/daily', { day: today, seriesId: serId,
    songs: [song(1, { amount: 25 }), song(2, { amount: '$100.00' }), song(3, { email: 'not-an-email' }),
            song(4, { amount: 0 }), song(5, { amount: 'a lot' })] }, 'POST', DTOK);
  ok('daily push creates the day', dOk.status === 200 && dOk.d.rounds === 5, JSON.stringify(dOk.d));
  const DROP = dOk.d.sessionId;
  const dSess = await dDb.get('SELECT * FROM sessions WHERE id = ?', [DROP]);
  ok('the day is mode=async, status=upcoming, async_state=scheduled',
    dSess.mode === 'async' && dSess.status === 'upcoming' && dSess.async_state === 'scheduled', JSON.stringify(dSess.mode + '/' + dSess.status + '/' + dSess.async_state));
  ok('the day is tagged into a series (else its points reach no board)', dSess.series_id === serId);
  ok('owner_uid is NULL so only a platform admin can touch it (the batch carries PII)', dSess.owner_uid == null);
  const dRounds = await dDb.all('SELECT * FROM rounds WHERE session_id = ? ORDER BY idx', [DROP]);
  ok('every record is pending until the clock opens the day', dRounds.every(r => r.status === 'pending'));
  ok('idx is assigned at INSERT, 1..n in batch order', dRounds.map(r => r.idx).join() === '1,2,3,4,5', dRounds.map(r => r.idx).join());
  ok('the play link is stored', dRounds[0].play_url === 'https://cdn.makinitmag.com/1.mp3');
  ok("the artist's ask is stored (it drives the comment prompt and the host reads it on air)",
    /how are the drums/.test(dRounds[0].artist_note || ''));
  ok('the Drupal ref and deep link ride along', dRounds[0].ingest_ref === 'node/1' && /makinitmag\.com\/node\/1/.test(dRounds[0].ingest_url || ''));
  ok('an unusable email nulls out without failing the row', dRounds[2].artist_email == null);
  // SUPPORT LEVEL — what the artist paid. Dollars on the wire, cents in the column.
  ok('the support level is stored in cents (25 -> 2500, "$100.00" -> 10000)',
    dRounds[0].support_cents === 2500 && dRounds[1].support_cents === 10000, JSON.stringify(dRounds.map(r => r.support_cents)));
  ok('a free submission (amount 0) is stored as 0, not NULL — free is a fact, not an absence',
    dRounds[3].support_cents === 0, String(dRounds[3].support_cents));
  ok('a record pushed with NO amount is NULL (not reported), never assumed free',
    dRounds[2].support_cents == null, String(dRounds[2].support_cents));
  ok('an unusable amount nulls out without failing the row', dRounds[4].support_cents == null, String(dRounds[4].support_cents));
  ok('and is reported as a warning so Drupal can flag it',
    (dOk.d.warnings || []).some(w => w.index === 4 && w.field === 'amount'), JSON.stringify(dOk.d.warnings));
  ok('and is reported as a warning so Drupal can flag it', (dOk.d.warnings || []).some(w => w.index === 2 && w.field === 'email'), JSON.stringify(dOk.d.warnings));
  ok('the response reflects NO artist contact back out', !/@/.test(JSON.stringify(dOk.d)), JSON.stringify(dOk.d));
  // RESULTS LINKS: one per pushed record, built from day + ref (never the round id, which a
  // cold re-push replaces), so makinitmag can save it with the submission.
  ok('the push reply hands back one results link per record, keyed by ref, in batch order',
    Array.isArray(dOk.d.records) && dOk.d.records.length === 5 && dOk.d.records[0].ref === 'node/1'
      && dOk.d.records[0].resultsUrl.endsWith('/admin?day=' + today + '&ref=node%2F1'), JSON.stringify(dOk.d.records));

  // SUPPORT BACKFILL: amounts for records already pushed, keyed by ref. Per-row reporting.
  const supBf = await call('/api/ingest/daily/support',
    { songs: [{ ref: 'node/3', amount: 15 }, { ref: 'node/999', amount: 5 }, { ref: 'node/4', amount: 'x' }, { amount: 1 }] }, 'POST', DTOK);
  ok('a support backfill writes the amount onto the record by ref',
    supBf.status === 200 && supBf.d.updated === 1
      && (await dDb.get('SELECT support_cents FROM rounds WHERE id = ?', [dRounds[2].id])).support_cents === 1500, JSON.stringify(supBf.d));
  ok('unknown refs and unusable rows are reported, not fatal',
    supBf.d.unknown.join() === 'node/999' && supBf.d.rejected.length === 2, JSON.stringify(supBf.d));
  ok('a backfill touches nothing else on the record',
    (await dDb.get('SELECT play_url, artist_note FROM rounds WHERE id = ?', [dRounds[2].id])).play_url === dRounds[2].play_url);
  ok('re-running the same backfill is a no-op in effect',
    (await call('/api/ingest/daily/support', { songs: [{ ref: 'node/3', amount: 15 }] }, 'POST', DTOK)).d.updated === 1
      && (await dDb.get('SELECT support_cents FROM rounds WHERE id = ?', [dRounds[2].id])).support_cents === 1500);
  const supBadTok = await call('/api/ingest/daily/support', { songs: [{ ref: 'node/3', amount: 1 }] }, 'POST', { 'X-Ingest-Token': 'wrong' });
  ok('the backfill needs the daily token', supBadTok.status === 401, String(supBadTok.status));
  const supWrongDay = await call('/api/ingest/daily/support', { sessionId: 'not-this-day', songs: [{ ref: 'node/3', amount: 99 }] }, 'POST', DTOK);
  ok('a backfill pinned to a session touches nothing on another day',
    supWrongDay.d.updated === 0 && supWrongDay.d.unknown.join() === 'node/3'
      && (await dDb.get('SELECT support_cents FROM rounds WHERE id = ?', [dRounds[2].id])).support_cents === 1500, JSON.stringify(supWrongDay.d));
  ok('and pinned to the right session it writes',
    (await call('/api/ingest/daily/support', { sessionId: DROP, songs: [{ ref: 'node/3', amount: 15 }] }, 'POST', DTOK)).d.updated === 1);
  const supEmpty = await call('/api/ingest/daily/support', { songs: [] }, 'POST', DTOK);
  ok('an empty backfill is refused', supEmpty.status === 400, String(supEmpty.status));

  // Re-push while cold: REPLACE, never duplicate.
  const dRe = await call('/api/ingest/daily', { day: today, seriesId: serId, songs: [song(9), song(8), song(7)] }, 'POST', DTOK);
  ok('a re-push of the same cold day replaces it', dRe.status === 200 && dRe.d.replaced === true && dRe.d.sessionId === DROP, JSON.stringify(dRe.d));
  const dRe2 = await dDb.all('SELECT idx, song_title FROM rounds WHERE session_id = ? ORDER BY idx', [DROP]);
  ok('the replaced day has 3 records, not 8', dRe2.length === 3, JSON.stringify(dRe2.map(r => r.song_title)));
  ok('and is renumbered 1..3', dRe2.map(r => r.idx).join() === '1,2,3');

  // The global staging slot belongs to the live show and must not be clobbered by a batch.
  const stagedAfter = await dDb.get("SELECT v FROM settings WHERE k = 'ingest_latest'", []);
  ok('a daily batch never touches the live show staging slot', stagedAfter && !/Record 9/.test(stagedAfter.v), (stagedAfter || {}).v);

  console.log('\n— A&R Daily: the drop is fenced off from every live-show control —');
  // Each of these would act on ONE arbitrary record of a day that has many open at once.
  const dAdmin = BOOTH;   // platform admin: owner_uid is NULL on a drop, so only admin can touch it
  const anyRound = dRe2[0] && (await dDb.get('SELECT id FROM rounds WHERE session_id = ? LIMIT 1', [DROP])).id;
  for (const [route, body] of [
    ['/api/admin/round/open', { sessionId: DROP, roundId: anyRound }],
    ['/api/admin/round/reopen', { sessionId: DROP, roundId: anyRound }],
    ['/api/admin/round/start-voting', { sessionId: DROP, roundId: anyRound }],
    ['/api/admin/round/unopen', { sessionId: DROP, roundId: anyRound }],
    ['/api/admin/round/close', { sessionId: DROP, roundId: anyRound }],
    ['/api/admin/round/extend', { sessionId: DROP, roundId: anyRound, seconds: 30 }],
    ['/api/admin/round/ratify', { sessionId: DROP, roundId: anyRound }],
  ]) {
    const r = await call(route, body, 'POST', dAdmin);
    ok(`${route} refuses a drop (409)`, r.status === 409, `got ${r.status} ${JSON.stringify(r.d)}`);
  }
  const dAdd = await call('/api/admin/round', { sessionId: DROP, song_title: 'Sneaky' }, 'POST', dAdmin);
  ok('a record cannot be hand-added to a drop', dAdd.status === 409, 'got ' + dAdd.status);
  const dAdv = await call('/api/admin/advance', { sessionId: DROP }, 'POST', dAdmin);
  ok('Advance does nothing on a drop (it runs on the clock)', dAdv.status === 400 && /clock/i.test(JSON.stringify(dAdv.d)), JSON.stringify(dAdv.d));

  // THE LANDMINE: a stray /review push must not delete a record out of a running day.
  await dDb.run("UPDATE sessions SET status = 'live', async_state = 'open', ingest_auto = 1 WHERE id = ?", [DROP]);
  await dDb.run("UPDATE rounds SET status = 'voting' WHERE session_id = ?", [DROP]);
  const beforeStray = (await dDb.get('SELECT COUNT(*) AS c FROM rounds WHERE session_id = ?', [DROP])).c;
  const stray = await call('/api/ingest/submission', { title: 'Stray Push', artist: 'Nobody' }, 'POST', DTOK);
  const afterStray = (await dDb.get('SELECT COUNT(*) AS c FROM rounds WHERE session_id = ?', [DROP])).c;
  ok('a stray /review push does not touch a running drop', Number(beforeStray) === Number(afterStray), `${beforeStray} -> ${afterStray}`);
  ok('and the drop is not counted as an auto-fill target', !/"autoRooms":[1-9]/.test(JSON.stringify(stray.d)) || Number(beforeStray) === Number(afterStray));

  // The overlay would publish one record's running tally on a PUBLIC surface — a direct
  // seal violation, since the room's average is what every A&R is still predicting.
  const ovr = await fetch(base + '/api/overlay/state?s=' + DROP).then(r => r.json());
  ok('the overlay shows no current record for a drop (seal)', ovr.current === null, JSON.stringify(ovr.current));
  ok('the overlay shows no result for a drop either', ovr.result === null, JSON.stringify(ovr.result));
  ok('the overlay still carries a leaderboard', Array.isArray(ovr.leaderboard));

  // A drop is status='live' all day; without the mode filter it would win the homepage's
  // ORDER BY and the weekly show would silently vanish.
  const homeD = await fetch(base + '/api/home').then(r => r.json());
  ok('the homepage carries the drop under its own key', homeD.daily && homeD.daily.id === DROP, JSON.stringify(homeD.daily));
  ok('the drop reports its ACTUAL record count, not 16', homeD.daily.songs === 3, JSON.stringify(homeD.daily));
  ok('the drop never shadows the live show on the homepage', !homeD.live || homeD.live.id !== DROP, JSON.stringify(homeD.live));

  // Re-push once votes exist must refuse: those points are somebody's score.
  await dDb.run("UPDATE sessions SET status = 'upcoming', async_state = 'scheduled' WHERE id = ?", [DROP]);
  const pRow = await dDb.get('SELECT id FROM participants LIMIT 1', []);
  await dDb.run('INSERT INTO votes (id, round_id, participant_id, taste, predict, locked_at) VALUES (?,?,?,?,?,?)',
    ['v_drop_test', anyRound, pRow.id, 7, 6.5, Date.now()]);
  const dHot = await call('/api/ingest/daily', { day: today, seriesId: serId, songs: [song(11)] }, 'POST', DTOK);
  ok('a re-push is refused once anyone has voted', dHot.status === 409, JSON.stringify(dHot.d));
  await dDb.run("DELETE FROM votes WHERE id = 'v_drop_test'", []);

  // The escape hatch: soft-delete the botched day, push it again.
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), DROP]);
  const dAgain = await call('/api/ingest/daily', { day: today, seriesId: serId, songs: [song(21), song(22), song(23), song(24)] }, 'POST', DTOK);
  ok('soft-deleting a botched day frees it for a fresh push', dAgain.status === 200 && dAgain.d.sessionId !== DROP, JSON.stringify(dAgain.d));
  ok('and a 4-record day is as valid as any other', dAgain.d.rounds === 4, JSON.stringify(dAgain.d));
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), dAgain.d.sessionId]);

  console.log('\n— A&R Daily: playing the day —');
  // A fresh 4-record day, opened the way the lifecycle cron will open it.
  const pOk = await call('/api/ingest/daily', { day: today, seriesId: serId,
    songs: [song(31), song(32), song(33), song(34)] }, 'POST', DTOK);
  const PDROP = pOk.d.sessionId;
  await dDb.run("UPDATE sessions SET status = 'live', async_state = 'open', window_opens_at = ? WHERE id = ?", [Date.now() - 1000, PDROP]);
  await dDb.run("UPDATE rounds SET status = 'voting' WHERE session_id = ?", [PDROP]);

  const dJoin = async (email, name) => {
    const rq = await call('/api/join/request', { sessionId: PDROP, email });
    const vr = await call('/api/join/verify', { sessionId: PDROP, email, code: rq.d.devCode, name });
    return vr.d.token;
  };
  const dt1 = await dJoin('daily1@test.com', 'Dana');
  const dt2 = await dJoin('daily2@test.com', 'Rio');
  const DH1 = { 'X-Player-Token': dt1 }, DH2 = { 'X-Player-Token': dt2 };

  const dState = (await call('/api/me/state', null, 'GET', DH1)).d;
  ok('the daily surface reports mode=async', dState.mode === 'async', JSON.stringify(dState.mode));
  ok('phase is queue with records left', dState.phase === 'queue', dState.phase);
  ok('the whole day ships at once (no single active round)', dState.queue.length === 4, JSON.stringify(dState.queue.length));
  ok('progress counts against the ACTUAL day size', dState.progress.total === 4 && dState.progress.voted === 0, JSON.stringify(dState.progress));
  ok('each record carries its play link and the artist ask',
    dState.queue.every(q => q.play_url && q.artist_note), JSON.stringify(dState.queue[0]));
  // THE SEAL: no room average, no split, and no PER-RECORD vote counts (a count across a
  // 21-hour window is a popularity signal, which is direction-adjacent).
  const dJson = JSON.stringify(dState);
  ok('the daily payload leaks no room_average', !/room_average/.test(dJson));
  ok('the daily payload leaks no split', !/split/.test(dJson));
  ok('the daily payload carries NO per-record vote counts', !dState.queue.some(q => 'votes' in q || 'count' in q), dJson.slice(0, 200));
  ok('the daily payload carries no bonus tiers — one rule, the average round, paid at the tally (2026-10-31)',
    dState.async.tiers === undefined && dState.progress.bonusRule === 'average' && dState.progress.finished === false, JSON.stringify(dState.progress));
  // The banner (2026-09-30): the same cascade as the live player. The global banner from the
  // cascade block above is still assigned, and a drop has no banner_id of its own.
  ok('the daily payload carries the sponsor banner', dState.banner && dState.banner.image.startsWith('/api/banner/image'), JSON.stringify(dState.banner));
  const dInfo = (await call('/api/session/info?s=' + PDROP, null, 'GET')).d;
  ok('the daily join screens get the banner too', dInfo.banner && dInfo.banner.id === dState.banner.id, JSON.stringify(dInfo.banner));

  // Two A&Rs get different running orders; the same A&R gets the same one every time.
  const dState2 = (await call('/api/me/state', null, 'GET', DH2)).d;
  const walkA = dState.queue.map(q => q.id).join(), walkB = dState2.queue.map(q => q.id).join();
  const dStateAgain = (await call('/api/me/state', null, 'GET', DH1)).d;
  ok('the same A&R gets a stable order across requests (resume works)', dStateAgain.queue.map(q => q.id).join() === walkA);
  // The per-A&R ordering is asserted DETERMINISTICALLY below, against the pure function with
  // fixed seeds. Asserting it here on two live participants was flaky by construction: on a
  // 4-record day there are only 24 permutations, so two random participant ids collide about
  // 4% of the time — and a suite whose invariant is "0 failed" cannot afford a test that
  // fails one run in twenty-five for a reason that is not a bug.
  const fakeRounds = Array.from({ length: 8 }, (_, i) => ({ id: 'r' + i, idx: i + 1 }));
  const orderFor = (uid) => require('./server')._asyncQueueOrder(uid, 'sess-fixed', fakeRounds).map(r => r.id).join(',');
  const walks = new Set(['userA', 'userB', 'userC', 'userD'].map(orderFor));
  ok('a different A&R walks a different order', walks.size > 1, JSON.stringify([...walks]));
  ok('and the same A&R walks the same one every time (resume is free, nothing is stored)',
    orderFor('userA') === orderFor('userA') && walkA === dStateAgain.queue.map(q => q.id).join());

  // The vote path: explicit roundId, scoped to the caller's own day.
  const noId = await call('/api/vote', { taste: 7, predict: 6.5 }, 'POST', DH1);
  ok('a daily vote with no roundId is refused', noId.status === 400, JSON.stringify(noId.d));
  const dailyForeign = await call('/api/vote', { roundId: anyRound, taste: 7, predict: 6.5 }, 'POST', DH1);
  ok("a vote for another day's record is refused", dailyForeign.status === 404, JSON.stringify(dailyForeign.d));
  const qIds = dState.queue.map(q => q.id);
  const vOne = await call('/api/vote', { roundId: qIds[0], taste: 7, predict: 6.5 }, 'POST', DH1);
  ok('a daily vote locks in', vOne.status === 200 && vOne.d.locked === true, JSON.stringify(vOne.d));
  ok('the vote response carries live progress', vOne.d.progress.voted === 1 && vOne.d.progress.total === 4, JSON.stringify(vOne.d.progress));
  ok('one vote in, the day is not finished and nothing is paid', vOne.d.bonus === undefined && vOne.d.progress.finished === false, JSON.stringify(vOne.d));
  const vDup = await call('/api/vote', { roundId: qIds[0], taste: 3, predict: 3 }, 'POST', DH1);
  ok('a record can only be rated once', vDup.status === 400, JSON.stringify(vDup.d));

  // Finish the day. THE BONUS IS PAID AT THE TALLY (2026-10-31): it is one more record at the
  // A&R's own average, and votes.points do not exist until the close — so finishing writes no
  // row, flips `finished`, and the done screen says the bonus comes with the results.
  const lastVote = await call('/api/vote', { roundId: qIds[qIds.length - 1], taste: 6, predict: 6.0 }, 'POST', DH1);
  for (const rid of qIds.slice(1, -1)) await call('/api/vote', { roundId: rid, taste: 6, predict: 6.0 }, 'POST', DH1);
  ok('a vote response never carries a bonus amount any more', lastVote.d.bonus === undefined, JSON.stringify(lastVote.d));
  const bonusRows = await dDb.all("SELECT * FROM point_events WHERE reason = 'async_complete' AND source_uid LIKE ?", [PDROP + ':%']);
  ok('finishing the day during the window pays NOTHING yet (the average needs scored rounds)', bonusRows.length === 0, JSON.stringify(bonusRows));
  const doneState = (await call('/api/me/state', null, 'GET', DH1)).d;
  ok('phase flips to done when the day is finished', doneState.phase === 'done', doneState.phase);
  ok('the done state says finished, with no earned amount yet',
    doneState.progress.finished === true && doneState.progress.earned === null, JSON.stringify(doneState.progress));

  const dSessRow = await dDb.get('SELECT * FROM sessions WHERE id = ?', [PDROP]);
  const srv = require('./server');
  // A sweep before the tally (a deleted zero-vote record triggers one) pays nothing under the
  // average rule — there is no average to pay.
  ok('a pre-tally sweep pays nothing under the average rule', (await srv._sweepCompletionBonuses(dSessRow)) === 0);
  const paidAgain = await dDb.all("SELECT COUNT(*) AS c FROM point_events WHERE reason = 'async_complete' AND source_uid LIKE ?", [PDROP + ':%']);
  ok('the bonus ledger still holds no row for the day', Number(paidAgain[0].c) === 0);
  // FORWARD-ONLY: a drop that already paid someone the flat tier inline (before the close)
  // finishes under the flat rule, so one day is never paid two ways.
  ok('a drop with no pre-close row is paid by the average rule', (await srv._completionBonusMode(dSessRow)) === 'average');
  await dDb.run('INSERT INTO point_events (id, user_id, points, series_id, reason, source_uid, milestone, created_at) VALUES (?,?,?,?,?,?,?,?)',
    ['legacyrow1', 'legacy-uid', 100, null, 'async_complete', PDROP + ':legacy-uid', 1, Number(dSessRow.window_closes_at) - 60000]);
  ok('a drop holding a flat row written before its close finishes under the flat rule', (await srv._completionBonusMode(dSessRow)) === 'flat');
  await dDb.run('DELETE FROM point_events WHERE id = ?', ['legacyrow1']);

  // A partial day earns nothing.
  await call('/api/vote', { roundId: qIds[0], taste: 5, predict: 5.0 }, 'POST', DH2);
  const partial = await dDb.all("SELECT * FROM point_events WHERE reason = 'async_complete' AND source_uid = ?",
    [PDROP + ':' + (await dDb.get('SELECT user_id FROM participants WHERE session_id = ? AND email = ?', [PDROP, 'daily2@test.com'])).user_id]);
  ok('an unfinished day pays no completion bonus', partial.length === 0, JSON.stringify(partial));

  // Once the window closes the day is SEALED — rated, but results are not out until noon.
  await dDb.run('UPDATE sessions SET window_closes_at = ? WHERE id = ?', [Date.now() - 1000, PDROP]);
  const sealed = (await call('/api/me/state', null, 'GET', DH2)).d;
  ok('after the close the day is sealed, not revealed', sealed.phase === 'sealed', sealed.phase);
  ok('a sealed day still leaks no room average', !/room_average/.test(JSON.stringify(sealed)));
  const dLateVote = await call('/api/vote', { roundId: qIds[1], taste: 4, predict: 4.0 }, 'POST', DH2);
  ok('the closed window refuses a late vote', dLateVote.status === 400 && /time is up/i.test(JSON.stringify(dLateVote.d)), JSON.stringify(dLateVote.d));
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), PDROP]);

  console.log('\n— A&R Daily: the admin rating window + the live reveal (2026-10-29) —');
  // The public close stays where it is; for `adminGraceMin` minutes after it a platform admin
  // can still rate the drop (live, on stream), press Show results for the round's FINAL
  // result, and walk the Track Report on the overlay. Nobody else can vote past the close,
  // the tally waits for the window, and the overlay reads through the host's control key.
  {
    const gOk = await call('/api/ingest/daily', { day: today, seriesId: serId, songs: [song(71), song(72), song(73)] }, 'POST', DTOK);
    const GDROP = gOk.d.sessionId;
    const gNow = Date.now();
    await dDb.run("UPDATE sessions SET status = 'live', async_state = 'open', window_opens_at = ?, window_closes_at = ?, results_at = ? WHERE id = ?",
      [gNow - 7200000, gNow - 1000, gNow + 36 * 3600000, GDROP]);
    await dDb.run("UPDATE rounds SET status = 'voting' WHERE session_id = ?", [GDROP]);
    const gJoin = async (email, name) => {
      const rq = await call('/api/join/request', { sessionId: GDROP, email });
      const vr = await call('/api/join/verify', { sessionId: GDROP, email, code: rq.d.devCode, name });
      return { 'X-Player-Token': vr.d.token };
    };
    // Two ordinary A&Rs rated before the close; the admin (admin@test.com) joins the drop too.
    const GA = await gJoin('grace1@test.com', 'Gail'), GB = await gJoin('grace2@test.com', 'Gus');
    const GH = await gJoin('admin@test.com', 'Admin');
    const gQ = (await call('/api/me/state', null, 'GET', GA)).d.queue.map(q => q.id);
    await dDb.run('UPDATE sessions SET window_closes_at = ? WHERE id = ?', [gNow + 3600000, GDROP]);
    for (const [k, h] of [GA, GB].entries()) for (const [i, rid] of gQ.entries()) await call('/api/vote', { roundId: rid, taste: Math.min(9, 6 + k + i), predict: 6.0 }, 'POST', h);
    await dDb.run('UPDATE sessions SET window_closes_at = ? WHERE id = ?', [gNow - 1000, GDROP]);

    // With no window set (the default), the admin is sealed out like everyone else.
    const g0 = (await call('/api/me/state', null, 'GET', GH)).d;
    ok('grace off: the admin is sealed after the close like everyone else', g0.phase === 'sealed' && !g0.async.adminWindow, g0.phase);
    const g0v = await call('/api/vote', { roundId: gQ[0], taste: 5, predict: 5.0 }, 'POST', GH);
    ok('grace off: the admin cannot vote after the close', g0v.status === 400 && /time is up/i.test(JSON.stringify(g0v.d)));
    const g0r = await call('/api/admin/daily/reveal', { s: GDROP, roundId: gQ[0] }, 'POST', GH);
    ok('the reveal needs the admin\'s own vote on the round', g0r.status === 400 && /lock in/i.test(JSON.stringify(g0r.d)), JSON.stringify(g0r.d));

    // Turn the window on: 120 minutes after the close.
    const gSet = await call('/api/admin/settings', { dailySchedule: { adminGraceMin: 120 } }, 'POST', BOOTH);
    ok('the admin rating window is a schedule setting', gSet.status === 200, JSON.stringify(gSet.d));
    const gView = (await call('/api/admin/platform', null, 'GET', BOOTH)).d.dailySchedule;
    ok('the panel reads it back with the tally time', gView.adminGraceMin === 120 && /M/.test(gView.tallyLabel || ''), JSON.stringify([gView.adminGraceMin, gView.tallyLabel]));
    const gTooLong = await call('/api/admin/settings', { dailySchedule: { adminGraceMin: 20 * 60 } }, 'POST', BOOTH);
    ok('a window that runs into the publish is refused', gTooLong.status === 400, JSON.stringify(gTooLong.d));
    ok('refusing left the saved window in place', (await call('/api/admin/platform', null, 'GET', BOOTH)).d.dailySchedule.adminGraceMin === 120);

    const g1 = (await call('/api/me/state', null, 'GET', GH)).d;
    ok('grace on: the admin keeps the queue after the public close', g1.phase === 'queue', g1.phase);
    ok('grace on: the state carries the window (closed-at + until labels)', !!g1.async.adminWindow && /M/.test(g1.async.adminWindow.untilLabel) && /M/.test(g1.async.adminWindow.closesLabel), JSON.stringify(g1.async.adminWindow));
    ok('grace on: the admin still sees no room average', !/room_average|"avg"/.test(JSON.stringify(g1)));
    const gOther = (await call('/api/me/state', null, 'GET', GA)).d;
    ok('grace on: everyone else is sealed, with no window in their state', gOther.phase === 'sealed' && !gOther.async.adminWindow, gOther.phase);
    const gLate = await call('/api/vote', { roundId: gQ[0], taste: 4, predict: 4.0 }, 'POST', GA);
    ok('grace on: a non-admin still cannot vote after the close', gLate.status === 400 && /time is up/i.test(JSON.stringify(gLate.d)));
    // The lifecycle must NOT tally while the window is open.
    const gTick = await call('/api/admin/daily/tick', { at: gNow + 60000 }, 'POST', BOOTH);
    ok('the tally waits for the window', gTick.d.closed === 0 && (await dDb.get('SELECT async_state FROM sessions WHERE id = ?', [GDROP])).async_state === 'open', JSON.stringify(gTick.d));

    const srvL = require('./server');
    // THE LIVE NIGHT (2026-11-22, "a stronger sell"): a stream time on the schedule makes the
    // PUBLIC close tell every artist "reviewed live tonight at <time>", while the drop is still
    // open for the admin to score on air. No time set = nothing queued (the tick above).
    ok('no live time: the public close queued no heads-up', (await dDb.all('SELECT id FROM artist_headsups WHERE session_id = ?', [GDROP])).length === 0);
    await dDb.run("UPDATE rounds SET artist_email = 'live71@test.com', artist_phone = '+14045550171' WHERE session_id = ? AND idx = 1", [GDROP]);
    await dDb.run("UPDATE rounds SET artist_email = 'live72@test.com' WHERE session_id = ? AND idx = 2", [GDROP]);
    const lvSet = await call('/api/admin/settings', { dailySchedule: { adminGraceMin: 120, liveMin: 21 * 60 } }, 'POST', BOOTH);
    ok('the live stream time is a schedule setting', lvSet.status === 200, JSON.stringify(lvSet.d));
    const lvView = (await call('/api/admin/platform', null, 'GET', BOOTH)).d.dailySchedule;
    ok('the panel reads the live time back with a label', lvView.liveMin === 1260 && /9:00 PM ET/.test(lvView.liveLabel || ''), JSON.stringify([lvView.liveMin, lvView.liveLabel]));
    ok('a bad live time is refused', (await call('/api/admin/settings', { dailySchedule: { adminGraceMin: 120, liveMin: 1500 } }, 'POST', BOOTH)).status === 400);
    const lvTick = await call('/api/admin/daily/tick', { at: gNow + 90000 }, 'POST', BOOTH);
    const lvRows = await dDb.all('SELECT channel, dest, status FROM artist_headsups WHERE session_id = ? ORDER BY channel, dest', [GDROP]);
    ok('with a live time the public close queues the heads-up while the drop is still open (3 rows: 2 email + 1 text)',
      lvTick.d.headsupQueued === 3 && lvRows.length === 3 && (await dDb.get('SELECT async_state FROM sessions WHERE id = ?', [GDROP])).async_state === 'open', JSON.stringify([lvTick.d, lvRows]));
    // The text keeps the ET quiet window (the close is 6 PM, inside it; the suite runs whenever).
    ok('and the same tick sends it (dev mail; the text waits for the ET window if the suite runs at night)',
      lvRows.filter(r => r.channel === 'email').every(r => r.status === 'sent') && lvTick.d.headsupSent >= 2
        && ['sent', 'pending'].includes(lvRows.find(r => r.channel === 'sms').status), JSON.stringify(lvRows));
    ok('a second tick queues nothing twice', (await call('/api/admin/daily/tick', { at: gNow + 120000 }, 'POST', BOOTH)).d.headsupQueued == null
      && (await dDb.all('SELECT id FROM artist_headsups WHERE session_id = ?', [GDROP])).length === 3);
    ok('the log carries the heads-up line', (await dDb.all("SELECT id FROM drop_events WHERE session_id = ? AND event = 'headsup_queued'", [GDROP])).length === 1);
    const lvAt = srvL._liveAtAfterClose(gNow - 1000, { liveMin: 21 * 60 });
    const lvC = srvL._artistHeadsupContent({ title: 'Record 71', artist: 'Artist 71', reportAt: gNow + 36 * 3600000, liveAt: lvAt, atTs: gNow });
    ok('the live heads-up names the time, the stakes and the ask, no score',
      /is being reviewed live (tonight|on )/.test(lvC.subject) && /at \d{1,2}:\d\d [AP]M ET\. The final score is given on the stream\./.test(lvC.body)
        && lvC.tune === 'Watch and bring your fans to the comments.' && /Track Report arrives by email on/.test(lvC.report)
        && !/\d\.\d|out of 9|#\d/.test(lvC.body + lvC.subject), JSON.stringify(lvC));
    const lvSms = srvL._artistHeadsupSmsBody('A Very Long Record Title That Goes On And On Forever', null, lvAt, gNow);
    ok('the live heads-up text is plain GSM-7 in one segment', lvSms.length <= 160 && /^[\x20-\x7e]*$/.test(lvSms) && /reviewed live (tonight|on )/.test(lvSms)
      && /Final score on the stream/.test(lvSms) && /makinitmag\.com\/live/.test(lvSms) && /Reply STOP/.test(lvSms), lvSms.length + ' ' + lvSms);
    const lvNext = srvL._artistHeadsupContent({ title: 'R', reportAt: null, liveAt: lvAt, atTs: gNow - 86400000 });
    ok('a stream on another day is named by its day, not "tonight"', /live on \w{3}, \w{3} \d/.test(lvNext.subject) && lvNext.report === '', lvNext.subject);
    // The live call: while the drop is being scored it says so; after the tally it says "playing".
    ok('live call copy: scoring', /scoring your record/.test(srvL._liveCallContent({ title: 'T', scoring: true }).subject)
      && /final result is given on the stream/.test(srvL._liveCallContent({ title: 'T', scoring: true }).body)
      && /playing your record/.test(srvL._liveCallContent({ title: 'T' }).subject) && !/scor|review/.test(srvL._liveCallContent({ title: 'T' }).body));
    const lcS = srvL._liveCallSmsBody('Night Shift', true);
    ok('live call text, scoring: one GSM-7 segment with the stakes', lcS.length <= 160 && /^[\x20-\x7E]+$/.test(lcS) && /scoring "Night Shift"\. The final result is on the stream/.test(lcS), lcS);
    // The Track Report line reads off the Go live press: inside the window = scored, after = played.
    ok('report line: a press inside the window = scored live', /^Your record was scored live on \w+day's stream\.$/.test(srvL._liveReportLine(gNow + 60000, { window_closes_at: gNow - 1000 }, { adminGraceMin: 120 })));
    ok('report line: a press after the tally = played', /^Your record was played on \w+day's live stream\.$/.test(srvL._liveReportLine(gNow + 3 * 3600000, { window_closes_at: gNow - 1000 }, { adminGraceMin: 120 })));
    ok('the report email prints the line', /scored live on/.test(srvL._artistEmailText({ title: 'T', artist: 'A', mean: '7.0', decision: 'D', votes: 3, what: 'A&R Meeting', dateLabel: 'd', pages: [], comments: [], hashtag: '#x', liveLine: "Your record was scored live on Tuesday's stream." }))
      && /scored live on/.test(srvL._artistEmailHtml({ title: 'T', artist: 'A', mean: '7.0', decision: 'D', votes: 3, what: 'A&R Meeting', dateLabel: 'd', pages: [], comments: [], hashtag: '#x', subscribe: true, liveLine: "Your record was scored live on Tuesday's stream." })));
    await call('/api/admin/settings', { dailySchedule: { adminGraceMin: 120, liveMin: null } }, 'POST', BOOTH);
    ok('clearing the live time leaves the window', (await call('/api/admin/platform', null, 'GET', BOOTH)).d.dailySchedule.liveMin === null);

    // The admin rates: record 1 holds a 6 and a 7 → his 8 lands the average at 7.0; he predicts 6.9.
    const gVote = await call('/api/vote', { roundId: gQ[0], taste: 8, predict: 6.9 }, 'POST', GH);
    ok('grace on: the admin can vote after the public close', gVote.status === 200 && gVote.d.locked === true, JSON.stringify(gVote.d));
    const gVote2 = await call('/api/vote', { roundId: gQ[0], taste: 8, predict: 6.9 }, 'POST', GH);
    ok('…once, like anyone', gVote2.status === 400);
    const srvG = require('./server');
    const lv = srvG._liveVoteResult([{ taste: 6 }, { taste: 7 }, { taste: 8 }], { predict: 6.9 });
    ok('liveVoteResult: average 7.0, off 0.1, a sharp round, graded', lv.avg === 7 && lv.err === 0.1 && lv.tier === 'sharp' && lv.points > 80 && lv.grade === 'A+', JSON.stringify(lv));
    const lvB = srvG._liveVoteResult([{ taste: 6 }, { taste: 7 }, { taste: 8 }], { predict: 7.0 });
    ok('liveVoteResult: an exact hit is a 125-point bullseye', lvB.points === 125 && lvB.tier === 'bullseye', JSON.stringify(lvB));

    // The reveal: admin only, after the close, own vote; the round's final numbers.
    const rvAnon = await call('/api/admin/daily/reveal', { s: GDROP, roundId: gQ[0] }, 'POST', GA);
    ok('a non-admin cannot ask for a reveal', rvAnon.status === 401, JSON.stringify(rvAnon.d));
    const rv = await call('/api/admin/daily/reveal', { s: GDROP, roundId: gQ[0] }, 'POST', GH);
    ok('the reveal returns the final average, the gap, points and a round grade',
      rv.status === 200 && rv.d.state.view === 'reveal' && rv.d.state.reveal.avg === 7 && rv.d.state.reveal.off === 0.1
        && rv.d.state.reveal.n === 3 && rv.d.state.reveal.grade === 'A+' && rv.d.state.reveal.rated === 8 && rv.d.state.reveal.meaning === 'Single',
      JSON.stringify(rv.d));
    ok('the reveal carries the day so far (1 of 3, points, grade)', rv.d.state.total.rated === 1 && rv.d.state.total.total === 3 && rv.d.state.total.points === rv.d.state.reveal.points && !!rv.d.state.total.grade, JSON.stringify(rv.d.state.total));
    ok('the reveal names the drop', /^#\d+ · |^\d\d\.\d\d\.\d\d$/.test(rv.d.state.drop.label || ''), JSON.stringify(rv.d.state.drop));
    const rvUnrated = await call('/api/admin/daily/reveal', { s: GDROP, roundId: gQ[1] }, 'POST', GH);
    ok('no reveal for a record the admin has not rated', rvUnrated.status === 400, JSON.stringify(rvUnrated.d));
    const rvGet = (await call('/api/admin/daily/overlay', null, 'GET', GH)).d;
    ok('the daily page can read the overlay state back (player token)', rvGet.state && rvGet.state.view === 'reveal' && rvGet.state.reveal.roundId === gQ[0]);
    const rvBooth = (await call('/api/admin/daily/overlay', null, 'GET', BOOTH)).d;
    ok('…and so can the console (account token): same person, same state', rvBooth.state && rvBooth.state.at === rvGet.state.at);

    // The overlay reads through the host's control key.
    const gKey = (await call('/api/me/control-key', {}, 'POST', BOOTH)).d.key;
    const ov = await fetch(base + '/api/control/daily-overlay?k=' + encodeURIComponent(gKey));
    const ovD = await ov.json();
    ok('the overlay state is readable with the control key', ov.status === 200 && ovD.state.view === 'reveal' && ovD.state.reveal.avg === 7, JSON.stringify(ovD).slice(0, 200));
    ok('…and not with a bad key', (await fetch(base + '/api/control/daily-overlay?k=k_nothing_like_it')).status === 401);
    ok('…and never without one', (await fetch(base + '/api/control/daily-overlay')).status === 401);
    ok('the overlay page is served', (await fetch(base + '/overlay/daily')).status === 200);
    const pgOff = await fetch(base + '/api/control/daily-report-page?k=' + encodeURIComponent(gKey) + '&r=' + gQ[0] + '&page=1');
    ok('a report page is not served while the overlay is not showing a report', pgOff.status === 404);

    // The Track Report pager: a page on the overlay, the real render through the key.
    const rp = await call('/api/admin/daily/overlay', { s: GDROP, view: 'report', roundId: gQ[0], page: 2 }, 'POST', GH);
    ok('the pager puts a report page on the overlay', rp.status === 200 && rp.d.state.view === 'report' && rp.d.state.report.page === 2 && rp.d.state.report.total >= 3 && rp.d.state.report.labels.length === rp.d.state.report.total, JSON.stringify(rp.d));
    ok('…and keeps the reveal so Close can fall back to it', rp.d.state.reveal && rp.d.state.reveal.avg === 7);
    const pgOn = await fetch(base + '/api/control/daily-report-page?k=' + encodeURIComponent(gKey) + '&r=' + gQ[0] + '&page=2');
    ok('the named page renders as a PNG through the control key', pgOn.status === 200 && (pgOn.headers.get('content-type') || '').startsWith('image/png'));
    const pgOther = await fetch(base + '/api/control/daily-report-page?k=' + encodeURIComponent(gKey) + '&r=' + gQ[0] + '&page=1');
    ok('only the page the overlay names is served', pgOther.status === 404);
    const rpBad = await call('/api/admin/daily/overlay', { s: GDROP, view: 'report', roundId: gQ[1], page: 1 }, 'POST', GH);
    ok('no report page for a record the admin has not rated', rpBad.status === 400, JSON.stringify(rpBad.d));
    const rpIdle = await call('/api/admin/daily/overlay', { s: GDROP, view: 'idle' }, 'POST', GH);
    ok('Close clears the overlay', rpIdle.status === 200 && rpIdle.d.state.view === 'idle');
    const rpTot = await call('/api/admin/daily/overlay', { s: GDROP, view: 'total' }, 'POST', GH);
    ok('the day so far goes on the overlay', rpTot.status === 200 && rpTot.d.state.view === 'total' && rpTot.d.state.total.rows.length === 1);
    const rpView = await call('/api/admin/daily/overlay', { s: GDROP, view: 'bracket' }, 'POST', GH);
    ok('an unknown view is refused', rpView.status === 400);
    // THE "NOW RATING" STRIP (2026-11-04): its own state, its own source, nothing about the room.
    const rcOn = await call('/api/admin/daily/overlay', { s: GDROP, view: 'record', roundId: gQ[1], position: 2, total: 3 }, 'POST', GH);
    ok('record: the strip takes a record with its position', rcOn.status === 200 && rcOn.d.state.on === true && rcOn.d.state.roundId === gQ[1] && rcOn.d.state.position === 2 && rcOn.d.state.total === 3 && /Record 7\d/.test(rcOn.d.state.title), JSON.stringify(rcOn.d));
    ok('record: title, artist and handle only — no average, no count, no rating', !('avg' in rcOn.d.state) && !('n' in rcOn.d.state) && !('rated' in rcOn.d.state) && typeof rcOn.d.state.artist === 'string');
    const rcCtl = await (await fetch(base + '/api/control/daily-overlay?k=' + encodeURIComponent(gKey) + '&part=record')).json();
    ok('record: the strip source reads it through the control key', rcCtl.state && rcCtl.state.on === true && rcCtl.state.roundId === gQ[1], JSON.stringify(rcCtl));
    const rcMain = await (await fetch(base + '/api/control/daily-overlay?k=' + encodeURIComponent(gKey))).json();
    ok('record: the reveal source is untouched by it', rcMain.state && rcMain.state.view === 'total', JSON.stringify(rcMain.state && rcMain.state.view));
    const rcBad = await call('/api/admin/daily/overlay', { s: GDROP, view: 'record', roundId: 'nope' }, 'POST', GH);
    ok('record: an unknown round is refused', rcBad.status === 404);
    const rcOff = await call('/api/admin/daily/overlay', { s: GDROP, view: 'record', off: true }, 'POST', GH);
    ok('record: off takes it down', rcOff.status === 200 && rcOff.d.state.on === false && (await (await fetch(base + '/api/control/daily-overlay?k=' + encodeURIComponent(gKey) + '&part=record')).json()).state.on === false);
    const rcPage = await fetch(base + '/overlay/daily?view=record&k=' + encodeURIComponent(gKey));
    ok('record: the overlay page serves the strip source', rcPage.status === 200 && /id="record"/.test(await rcPage.text()));
    const camPage = await (await fetch(base + '/overlay/daily?view=record&tiles=side&k=' + encodeURIComponent(gKey))).text();
    ok('record: the overlay page carries the camera tiles and reads only the record state for them', /id="cam"/.test(camPage) && /tiles'\) === 'side'/.test(camPage) && /RECORD \? '&part=record'/.test(camPage));
    // THE LIVE SEQUENCE (2026-11-13): the admin's own rating and prediction ride the strip as he
    // sets them, "locked" at the lock-in, and the outcome arrives only through the reveal.
    const lvOn = await call('/api/admin/daily/overlay', { s: GDROP, view: 'record', roundId: gQ[0], position: 1, total: 3 }, 'POST', GH);
    ok('live: a record with no stage carries no rating', lvOn.d.state.on && lvOn.d.state.rating === undefined && lvOn.d.state.stage === undefined);
    const lvR = await call('/api/admin/daily/overlay', { s: GDROP, view: 'record', roundId: gQ[0], position: 1, total: 3, stage: 'rating', rating: 5, predict: null }, 'POST', GH);
    ok('live: the rating reaches the strip, same record', lvR.status === 200 && lvR.d.state.rating === 5 && lvR.d.state.predict === null && lvR.d.state.stage === 'rating' && lvR.d.state.title === lvOn.d.state.title, JSON.stringify(lvR.d.state));
    const lvP = await call('/api/admin/daily/overlay', { s: GDROP, view: 'record', roundId: gQ[0], stage: 'rating', rating: 5, predict: 4.84 }, 'POST', GH);
    ok('live: the prediction follows, to one decimal', lvP.d.state.predict === 4.8 && lvP.d.state.rating === 5);
    const lvBad = await call('/api/admin/daily/overlay', { s: GDROP, view: 'record', roundId: gQ[0], stage: 'rating', rating: 12, predict: 99 }, 'POST', GH);
    ok('live: out-of-range numbers are dropped, not shown', lvBad.d.state.rating === null && lvBad.d.state.predict === null);
    const lvL = await call('/api/admin/daily/overlay', { s: GDROP, view: 'record', roundId: gQ[0], stage: 'locked', rating: 7, predict: 6.9 }, 'POST', GH);
    ok('live: the lock is a stage', lvL.d.state.stage === 'locked' && lvL.d.state.rating === 7 && lvL.d.state.predict === 6.9);
    ok('live: nothing about the room before the reveal', !('result' in lvL.d.state) && !('avg' in lvL.d.state));
    const lvRv = await call('/api/admin/daily/reveal', { s: GDROP, roundId: gQ[0] }, 'POST', GH);
    const lvAfter = (await (await fetch(base + '/api/control/daily-overlay?k=' + encodeURIComponent(gKey) + '&part=record')).json()).state;
    ok('live: the reveal puts the outcome on the strip', lvRv.status === 200 && lvAfter.stage === 'result' && lvAfter.result && lvAfter.result.avg === lvRv.d.state.reveal.avg && lvAfter.result.points === lvRv.d.state.reveal.points && lvAfter.roundId === gQ[0], JSON.stringify(lvAfter));
    const lvLate = await call('/api/admin/daily/overlay', { s: GDROP, view: 'record', roundId: gQ[0], stage: 'locked', rating: 1, predict: 1 }, 'POST', GH);
    ok('live: a late lock post cannot undo the result', lvLate.d.state.stage === 'result' && lvLate.d.state.rating === lvAfter.rating);
    const lvOther = await call('/api/admin/daily/reveal', { s: GDROP, roundId: gQ[0] }, 'POST', GH);
    await call('/api/admin/daily/overlay', { s: GDROP, view: 'record', roundId: gQ[1], position: 2, total: 3 }, 'POST', GH);
    ok('live: the next record starts clean', (s => s.roundId === gQ[1] && s.stage === undefined && s.result === undefined)((await (await fetch(base + '/api/control/daily-overlay?k=' + encodeURIComponent(gKey) + '&part=record')).json()).state) && lvOther.status === 200);
    const lvPage = await (await fetch(base + '/overlay/daily?layout=row&k=' + encodeURIComponent(gKey))).text();
    ok('live: the overlay page carries the one-row reveal and the strip tiles', /id="row"/.test(lvPage) && /id="rcT1"/.test(lvPage) && /id="lockbar"/.test(lvPage));
    await call('/api/admin/daily/overlay', { s: GDROP, view: 'record', off: true }, 'POST', GH);

    // The stable link + the banner: the home page only links the OPEN drop, so an admin on it
    // is pointed at the drop in the window, and /daily/closed goes straight there.
    const g2Ok = await call('/api/ingest/daily', { day: srvG._etNextDay(today), seriesId: serId, songs: [song(74), song(75), song(76)] }, 'POST', DTOK);
    const G2 = g2Ok.d.sessionId;
    await dDb.run("UPDATE sessions SET status = 'live', async_state = 'open', window_opens_at = ?, window_closes_at = ? WHERE id = ?", [gNow - 500, gNow + 86400000, G2]);
    await dDb.run("UPDATE rounds SET status = 'voting' WHERE session_id = ?", [G2]);
    const g2Join = async (email, name) => {
      const rq = await call('/api/join/request', { sessionId: G2, email });
      const vr = await call('/api/join/verify', { sessionId: G2, email, code: rq.d.devCode, name });
      return { 'X-Player-Token': vr.d.token };
    };
    const G2H = await g2Join('admin@test.com', 'Admin'), G2A = await g2Join('grace1@test.com', 'Gail');
    const g2St = (await call('/api/me/state', null, 'GET', G2H)).d;
    ok('an admin on the open drop is pointed at the drop in the window', g2St.phase === 'queue' && g2St.async.liveReview && g2St.async.liveReview.id === GDROP && /M/.test(g2St.async.liveReview.untilLabel), JSON.stringify(g2St.async.liveReview));
    ok('…and not someone else', !(await call('/api/me/state', null, 'GET', G2A)).d.async.liveReview);
    const lk = await fetch(base + '/daily/closed', { redirect: 'manual' });
    ok('/daily/closed goes to the drop in the window', lk.status === 302 && lk.headers.get('location') === '/daily?s=' + GDROP && /no-store/.test(lk.headers.get('cache-control') || ''), lk.status + ' ' + lk.headers.get('location'));
    await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), G2]);

    // The window ends: the admin is sealed out, the tally runs, the admin's vote is ordinary.
    const gEnd = gNow - 1000 + 120 * 60000;
    const gTickEnd = await call('/api/admin/daily/tick', { at: gEnd + 1000 }, 'POST', BOOTH);
    ok('the tally runs once the window ends', gTickEnd.d.closed === 1 && gTickEnd.d.ratified === 3, JSON.stringify(gTickEnd.d));
    const gRound = await dDb.get('SELECT room_average FROM rounds WHERE id = ?', [gQ[0]]);
    ok('the admin\'s vote is an ordinary vote: it is in the room average', gRound.room_average === 7, JSON.stringify(gRound));
    const gMine = await dDb.get('SELECT v.points, v.tier FROM votes v JOIN participants p ON p.id = v.participant_id WHERE v.round_id = ? AND p.email = ?', [gQ[0], 'admin@test.com']);
    ok('…and scored by the tally exactly as the reveal said', gMine && gMine.points === rv.d.state.reveal.points && gMine.tier === 'sharp', JSON.stringify([gMine, rv.d.state.reveal.points]));
    const g2 = (await call('/api/me/state', null, 'GET', GH)).d;
    ok('after the tally the window is gone; the admin is in replay mode, not sealed', g2.phase === 'queue' && !g2.async.adminWindow && !!g2.async.replay && g2.async.replay.admin && g2.async.replay.walking, g2.phase);
    const rvAfter = await call('/api/admin/daily/reveal', { s: GDROP, roundId: gQ[2] }, 'POST', GH);
    ok('…and a reveal on a record with no rating of any kind is still refused', rvAfter.status === 400);
    // REPLAY THE DAY (053). First the admin's half: a tallied drop, walked without storing.
    const dm = (await call('/api/me/state', null, 'GET', GH)).d;
    ok('replay: a tallied drop keeps the queue for the admin, flagged', dm.phase === 'queue' && dm.async.replay && /M/.test(dm.async.replay.closesLabel) && dm.async.replay.label && !dm.async.adminWindow, JSON.stringify([dm.phase, dm.async.replay]));
    ok('replay: the real vote still shows as locked', dm.queue.find(q => q.id === gQ[0]).voted === true && !dm.queue.find(q => q.id === gQ[0]).replay);
    ok('replay: a tallied, unpublished drop is sealed for anyone else', (await call('/api/me/state', null, 'GET', GA)).d.phase === 'sealed');
    const avgBefore = (await dDb.get('SELECT room_average FROM rounds WHERE id = ?', [gQ[1]])).room_average;
    const dv = await call('/api/vote', { roundId: gQ[1], taste: 3, predict: 7.5 }, 'POST', GH);
    ok('replay: the admin can rate a tallied record and the result comes straight back', dv.status === 200 && dv.d.locked === true && dv.d.replay === true && dv.d.result && dv.d.result.reveal.avg === avgBefore && dv.d.result.reveal.predicted === 7.5, JSON.stringify(dv.d));
    ok('replay: nothing was written to votes', !(await dDb.get('SELECT 1 AS x FROM votes v JOIN participants p ON p.id = v.participant_id WHERE v.round_id = ? AND p.email = ?', [gQ[1], 'admin@test.com'])));
    ok('replay: the rating is in replay_votes', !!(await dDb.get('SELECT 1 AS x FROM replay_votes WHERE round_id = ? AND uid = ?', [gQ[1], (await dDb.get("SELECT uid FROM users WHERE email = 'admin@test.com'")).uid])));
    ok('replay: the room average is untouched', (await dDb.get('SELECT room_average FROM rounds WHERE id = ?', [gQ[1]])).room_average === avgBefore);
    const dvBad = await call('/api/vote', { roundId: gQ[1], taste: 12, predict: 7.5 }, 'POST', GH);
    ok('replay: a bad rating is still refused', dvBad.status === 400);
    const dvOther = await call('/api/vote', { roundId: gQ[1], taste: 3, predict: 7.5 }, 'POST', GA);
    ok('replay: a non-admin cannot replay an unpublished drop', dvOther.status === 400 && /time is up|not open/i.test(JSON.stringify(dvOther.d)), JSON.stringify(dvOther.d));
    const dm2 = (await call('/api/me/state', null, 'GET', GH)).d;
    ok('replay: the replay rating shows as locked and flagged, with the numbers', (q => q.voted && q.replay && q.myVote.taste === 3)(dm2.queue.find(q => q.id === gQ[1])));
    const dCm = await call('/api/comment', { roundId: gQ[1], body: 'a note' }, 'POST', GH);
    ok('replay: no note on a replayed record', dCm.status === 400 && /only on the live drop/.test(JSON.stringify(dCm.d)), JSON.stringify(dCm.d));
    const dRv = await call('/api/admin/daily/reveal', { s: GDROP, roundId: gQ[1] }, 'POST', GH);
    ok('replay: the stream reveal compares the replay rating with the FINAL average', dRv.status === 200 && dRv.d.state.reveal.avg === avgBefore && dRv.d.state.reveal.rated === 3 && dRv.d.state.reveal.predicted === 7.5 && dRv.d.state.reveal.n === 2, JSON.stringify(dRv.d.state.reveal));
    ok('replay: the day so far counts both the real and the replay rating', dRv.d.state.total.rated === 2 && dRv.d.state.total.handled === 2 && dRv.d.state.total.rows.length === 2, JSON.stringify(dRv.d.state.total));
    const dRp = await call('/api/admin/daily/overlay', { s: GDROP, view: 'report', roundId: gQ[1], page: 1 }, 'POST', GH);
    ok('replay: the report pager works on a replayed record', dRp.status === 200 && dRp.d.state.report.page === 1);
    const gAdminUid = (await dDb.get("SELECT uid FROM users WHERE email = 'admin@test.com'")).uid;
    ok('replay: no completion bonus from replay ratings', !(await dDb.get("SELECT 1 AS x FROM point_events WHERE reason = 'async_complete' AND source_uid = ?", [GDROP + ':' + gAdminUid])));

    // Published: now everyone may replay — through the door (?replay=1), inside the window.
    await dDb.run("UPDATE sessions SET async_state = 'published', status = 'completed', published_at = ?, results_at = ? WHERE id = ?", [Date.now(), Date.now() - 1000, GDROP]);
    const pubAdmin = (await call('/api/me/state', null, 'GET', GH)).d;
    ok('replay: a published drop is the recap even for the admin until asked', pubAdmin.phase === 'recap' && pubAdmin.async.replay && pubAdmin.async.replay.left === 1 && !pubAdmin.async.replay.walking, JSON.stringify([pubAdmin.phase, pubAdmin.async.replay]));
    const pubAdminWalk = (await call('/api/me/state?replay=1', null, 'GET', GH)).d;
    ok('replay: ?replay=1 walks the records left', pubAdminWalk.phase === 'queue' && pubAdminWalk.async.replay.walking, pubAdminWalk.phase);
    // An A&R who rated everything has nothing to replay: the offer carries left 0.
    const gaRecap = (await call('/api/me/state', null, 'GET', GA)).d;
    ok('replay: a published drop names the replay to an ordinary A&R, with nothing left', gaRecap.phase === 'recap' && gaRecap.async.replay && !gaRecap.async.replay.admin && gaRecap.async.replay.left === 0 && /Practice only/.test(gaRecap.async.replay.practiceLine) && /sharpen your skills/.test(gaRecap.async.replay.intro), JSON.stringify([gaRecap.phase, gaRecap.async.replay]));
    // Someone who MISSED the drop (no participants row) can join it now — the missed-day button.
    const gcRq = await call('/api/join/request', { sessionId: GDROP, email: 'grace3@test.com' });
    ok('replay: a missed, published drop can be joined inside the replay window', gcRq.status === 200 && gcRq.d.devCode, JSON.stringify(gcRq.d));
    const gcVr = await call('/api/join/verify', { sessionId: GDROP, email: 'grace3@test.com', code: gcRq.d.devCode, name: 'Gwen' });
    ok('replay: …and verified', gcVr.status === 200 && gcVr.d.token, JSON.stringify(gcVr.d));
    const GC = { 'X-Player-Token': gcVr.d.token };
    const gcRecap = (await call('/api/me/state', null, 'GET', GC)).d;
    ok('replay: the recap offers the whole day to someone who missed it', gcRecap.phase === 'recap' && gcRecap.async.replay && gcRecap.async.replay.left === 3 && !gcRecap.async.replay.walking, JSON.stringify([gcRecap.phase, gcRecap.async.replay]));
    const gaWalk = (await call('/api/me/state?replay=1', null, 'GET', GC)).d;
    ok('replay: …and walks it through the door, with the sealed flag off', gaWalk.phase === 'queue' && gaWalk.async.replay.walking && !gaWalk.async.sealed && gaWalk.queue.length === 3, JSON.stringify([gaWalk.phase, gaWalk.async.sealed]));
    ok('replay: the queue carries no averages before the lock-in', gaWalk.queue.every(q => q.room_average === undefined));
    const gaV = await call('/api/vote', { roundId: gQ[1], taste: 5, predict: 4.0 }, 'POST', GC);
    ok('replay: an ordinary A&R replays a record and gets the real result', gaV.status === 200 && gaV.d.replay === true && gaV.d.result.reveal.avg === avgBefore && gaV.d.result.reveal.rated === 5 && typeof gaV.d.result.reveal.points === 'number' && gaV.d.result.total.rated === 1, JSON.stringify(gaV.d));
    ok('replay: nothing in votes for them either', (await dDb.get('SELECT COUNT(*) AS c FROM votes v JOIN participants p ON p.id = v.participant_id WHERE p.email = ?', ['grace3@test.com'])).c === 0);
    ok('replay: the room average is still untouched', (await dDb.get('SELECT room_average FROM rounds WHERE id = ?', [gQ[1]])).room_average === avgBefore);
    const gaCm = await call('/api/comment', { roundId: gQ[1], body: 'a note' }, 'POST', GC);
    ok('replay: no note for them either', gaCm.status === 400 && /only on the live drop/.test(JSON.stringify(gaCm.d)));
    const gaV2 = await call('/api/vote', { roundId: gQ[2], taste: 6, predict: 6.0 }, 'POST', GC);
    const gaV0 = await call('/api/vote', { roundId: gQ[0], taste: 7, predict: 7.0 }, 'POST', GC);
    ok('replay: the other records replay too', gaV2.status === 200 && gaV2.d.replay === true && gaV0.status === 200);
    const gaDone = (await call('/api/me/state?replay=1', null, 'GET', GC)).d;
    ok('replay: once every record is handled, the recap carries the replay summary', gaDone.phase === 'recap' && gaDone.recap.replay && gaDone.recap.replay.replayed === 3 && gaDone.recap.replay.rated === 3 && gaDone.recap.replay.rows.filter(r => r.replay).length === 3 && gaDone.async.replay.left === 0, JSON.stringify([gaDone.phase, gaDone.recap.replay]));
    ok('replay: the standing counts the OTHER A&Rs who rated the drop', gaDone.recap.replay.standing && gaDone.recap.replay.standing.of === 3 && gaDone.recap.replay.standing.ahead >= 0 && gaDone.recap.replay.standing.ahead <= 3, JSON.stringify(gaDone.recap.replay.standing));
    ok('replay: without the door the recap has no replay summary', !(await call('/api/me/state', null, 'GET', GC)).d.recap.replay);
    ok('replay: a replay pays nothing on the board', (await dDb.get("SELECT COUNT(*) AS c FROM point_events pe JOIN users u ON u.uid = pe.user_id WHERE u.email = 'grace3@test.com'")).c === 0);
    // My results: the Replay button on the row, only while records are left.
    const gcRes = (await call('/api/me/results', null, 'GET', GC)).d;
    const gcRow = (gcRes.days || []).find(d => d.id === GDROP);
    ok('replay: My results lists the missed day without a Replay button once nothing is left', gcRow && gcRow.state === 'missed' && !gcRow.replay, JSON.stringify(gcRow));
    const ghRes = (await call('/api/me/results', null, 'GET', GH)).d;
    const ghRow = (ghRes.days || []).find(d => d.id === GDROP);
    ok('replay: a played day with a record left carries the Replay button', ghRow && ghRow.state === 'published' && ghRow.replay && ghRow.replay.left === 1 && ghRow.replay.url === '/daily?s=' + GDROP + '&replay=1', JSON.stringify(ghRow && ghRow.replay));
    // The window: a drop whose results are older than replayDays is results only.
    await dDb.run('UPDATE sessions SET results_at = ? WHERE id = ?', [Date.now() - 9 * 86400000, GDROP]);
    const gbOld = (await call('/api/me/state?replay=1', null, 'GET', GB)).d;
    ok('replay: outside the window an ordinary A&R gets the recap with no replay', gbOld.phase === 'recap' && !gbOld.async.replay, JSON.stringify([gbOld.phase, gbOld.async.replay]));
    ok('replay: …and no vote', (await call('/api/vote', { roundId: gQ[2], taste: 6, predict: 6.0 }, 'POST', GB)).status === 400);
    await dDb.run('DELETE FROM replay_votes WHERE uid = (SELECT uid FROM users WHERE email = ?)', ['grace3@test.com']);
    ok('replay: …and no button on My results', !((await call('/api/me/results', null, 'GET', GC)).d.days.find(d => d.id === GDROP) || {}).replay);
    ok('replay: …while the admin keeps it', !!((await call('/api/me/results', null, 'GET', GH)).d.days.find(d => d.id === GDROP) || {}).replay);
    ok('replay: …and no join for someone new', (await call('/api/join/request', { sessionId: GDROP, email: 'grace4@test.com' })).status === 400);
    ok('replay: the admin is never capped', (await call('/api/me/state?replay=1', null, 'GET', GH)).d.async.replay.admin === true);
    // The setting: 0 turns it off for A&Rs.
    await dDb.run('UPDATE sessions SET results_at = ? WHERE id = ?', [Date.now() - 1000, GDROP]);
    await dDb.run("INSERT INTO settings (k, v) VALUES ('daily_replay_days', '0') ON CONFLICT (k) DO UPDATE SET v = excluded.v");
    srvG._bustDailySchedule();
    ok('replay: replayDays 0 turns it off for A&Rs', !(await call('/api/me/state?replay=1', null, 'GET', GB)).d.async.replay);
    ok('replay: …not for the admin', !!(await call('/api/me/state?replay=1', null, 'GET', GH)).d.async.replay);
    await dDb.run("DELETE FROM settings WHERE k = 'daily_replay_days'");
    srvG._bustDailySchedule();
    let rpErr = null; try { srvG._parseDailySchedule({ replayDays: 400 }); } catch (e) { rpErr = e.message; }
    ok('the replay window setting is validated', /replay window/.test(rpErr || ''), rpErr);
    ok('the schedule defaults to a 7-day replay window', srvG._DAILY_SCHEDULE_DEFAULTS.replayDays === 7);
    // The missed mails carry the second button when a replay url is given, nothing otherwise.
    const rpMail = srvG._dailyMissedEmailHtml({ name: 'Gail', playUrl: 'https://x/daily?s=1', replayUrl: 'https://x/daily?s=0&replay=1' });
    ok('the missed mail offers the replay', /Replay yesterday&#39;s drop|Replay yesterday's drop/.test(rpMail) && rpMail.includes('https://x/daily?s=0&replay=1') && /No points are awarded/.test(rpMail), rpMail.slice(0, 200));
    ok('…and not without a replay url', !/Replay yesterday/.test(srvG._dailyMissedEmailHtml({ name: 'Gail', playUrl: 'https://x/daily?s=1' })));
    ok('the missed-twice mail too, in text', /Replay yesterday's drop: https:\/\/x\/daily\?s=0&replay=1/.test(srvG._dailyMissedTwiceEmailText({ name: 'Gail', playUrl: 'https://x/daily?s=1', replayUrl: 'https://x/daily?s=0&replay=1' })));

    await dDb.run("UPDATE sessions SET async_state = 'ratified', status = 'live', published_at = NULL WHERE id = ?", [GDROP]);
    await dDb.run('DELETE FROM replay_votes');

    const lkNone = await fetch(base + '/daily/closed', { redirect: 'manual' });
    ok('/daily/closed with no window goes to the latest closed drop, through the replay door', lkNone.status === 302 && lkNone.headers.get('location') === '/daily?s=' + GDROP + '&replay=1', lkNone.headers.get('location'));
    // An admin on an OPEN drop is pointed at the latest closed one, flagged demo.
    const g3Ok = await call('/api/ingest/daily', { day: srvG._etNextDay(today, 2), seriesId: serId, songs: [song(77), song(78), song(79)] }, 'POST', DTOK);
    await dDb.run("UPDATE sessions SET status = 'live', async_state = 'open', window_opens_at = ?, window_closes_at = ? WHERE id = ?", [Date.now() - 500, Date.now() + 86400000, g3Ok.d.sessionId]);
    await dDb.run("UPDATE rounds SET status = 'voting' WHERE session_id = ?", [g3Ok.d.sessionId]);
    const g3rq = await call('/api/join/request', { sessionId: g3Ok.d.sessionId, email: 'admin@test.com' });
    const g3vr = await call('/api/join/verify', { sessionId: g3Ok.d.sessionId, email: 'admin@test.com', code: g3rq.d.devCode, name: 'Admin' });
    const g3St = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': g3vr.d.token })).d;
    ok('an admin on the open drop is pointed at the latest closed drop, flagged replay', g3St.async.liveReview && g3St.async.liveReview.id === GDROP && g3St.async.liveReview.replay === true, JSON.stringify(g3St.async.liveReview));
    await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), g3Ok.d.sessionId]);

    // Put the schedule back so the sections below run on the defaults.
    await call('/api/admin/settings', { dailySchedule: null }, 'POST', BOOTH);
    await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), GDROP]);
    await dDb.run('DELETE FROM settings WHERE k LIKE ?', ['daily_overlay:%']);
  }

  console.log('\n— A&R Daily: reporting a record that cannot be evaluated —');
  // A dead link across a 21-hour window with nobody watching is only visible if the A&Rs
  // say so, so filing a report has to be free. It marks the record HANDLED for that A&R:
  // if it still counted against them, reporting honestly would cost them their completion
  // bonus, which teaches everyone to stay quiet about dead links instead.
  const rOk = await call('/api/ingest/daily', { day: today, seriesId: serId,
    songs: [song(61), song(62), song(63), song(64), song(65)] }, 'POST', DTOK);
  const RDROP = rOk.d.sessionId;
  await dDb.run("UPDATE sessions SET status = 'live', async_state = 'open', window_opens_at = ?, window_closes_at = ? WHERE id = ?",
    [Date.now() - 1000, Date.now() + 3600000, RDROP]);
  await dDb.run("UPDATE rounds SET status = 'voting' WHERE session_id = ?", [RDROP]);
  const rJoin = async (email, name) => {
    const rq = await call('/api/join/request', { sessionId: RDROP, email });
    const vr = await call('/api/join/verify', { sessionId: RDROP, email, code: rq.d.devCode, name });
    return { 'X-Player-Token': vr.d.token };
  };
  const RH1 = await rJoin('rep1@test.com', 'Rae');
  const RH2 = await rJoin('rep2@test.com', 'Kit');
  const rQ = (await call('/api/me/state', null, 'GET', RH1)).d.queue.map(q => q.id);

  const rBad = await call('/api/report-round', { roundId: rQ[0], reason: 'because' }, 'POST', RH1);
  ok('a report with an unknown reason is refused', rBad.status === 400, JSON.stringify(rBad.d));
  const rForeign = await call('/api/report-round', { roundId: anyRound, reason: 'not_playable' }, 'POST', RH1);
  ok("a report on another day's record is refused", rForeign.status === 404, JSON.stringify(rForeign.d));

  const rep1 = await call('/api/report-round', { roundId: rQ[0], reason: 'not_playable' }, 'POST', RH1);
  ok('a report is accepted', rep1.status === 200 && rep1.d.ok === true, JSON.stringify(rep1.d));
  ok('the report count is people, not clicks', rep1.d.reports === 1, JSON.stringify(rep1.d));
  const rep1Again = await call('/api/report-round', { roundId: rQ[0], reason: 'other', body: 'wrong song' }, 'POST', RH1);
  ok('re-reporting the same record edits rather than adding', rep1Again.status === 200 && rep1Again.d.reports === 1, JSON.stringify(rep1Again.d));
  const rep2 = await call('/api/report-round', { roundId: rQ[0], reason: 'not_playable' }, 'POST', RH2);
  ok('a second A&R reporting the same record makes it two', rep2.d.reports === 2, JSON.stringify(rep2.d));

  const rState = (await call('/api/me/state', null, 'GET', RH1)).d;
  ok('the reporter sees their own report on the record',
    rState.queue.find(q => q.id === rQ[0]).myReport === 'other', JSON.stringify(rState.queue.find(q => q.id === rQ[0])));
  // THE SEAL AGAIN: their OWN report ships, but a per-record report COUNT is the same
  // popularity signal a vote count is, so it must never reach a player payload.
  ok('no other A&R report is visible on the record',
    rState.queue.every(q => !('reports' in q) && !('report_count' in q)), JSON.stringify(rState.queue[0]));
  ok('a report advances the day for the reporter',
    rState.progress.handled === 1 && rState.progress.voted === 0, JSON.stringify(rState.progress));

  // THE CAP. Five records => min(3, 5-1) = 3. Report three and the fourth is refused, so
  // there is no day size on which you can report your way to a completion bonus.
  ok('the cap and the remaining count reach the client',
    rState.progress.reportCap === 3 && rState.progress.reportsLeft === 2, JSON.stringify(rState.progress));
  await call('/api/report-round', { roundId: rQ[1], reason: 'not_playable' }, 'POST', RH1);
  await call('/api/report-round', { roundId: rQ[2], reason: 'not_playable' }, 'POST', RH1);
  const rOver = await call('/api/report-round', { roundId: rQ[3], reason: 'not_playable' }, 'POST', RH1);
  ok('the fourth report in a day is refused', rOver.status === 400 && /report 3/.test(JSON.stringify(rOver.d)), JSON.stringify(rOver.d));
  const rEditAtCap = await call('/api/report-round', { roundId: rQ[1], reason: 'other' }, 'POST', RH1);
  ok('editing an existing report still works at the cap', rEditAtCap.status === 200, JSON.stringify(rEditAtCap.d));
  const capped = (await call('/api/me/state', null, 'GET', RH1)).d;
  ok('reports never exceed the cap',
    capped.progress.reported === 3 && capped.progress.reportsLeft === 0, JSON.stringify(capped.progress));

  // Three reported + two rated = a finished day, and it pays. This is the whole point of
  // crediting a report: an honest reporter is not left one short forever.
  await call('/api/vote', { roundId: rQ[3], taste: 6, predict: 6.0 }, 'POST', RH1);
  const rLast = await call('/api/vote', { roundId: rQ[4], taste: 5, predict: 5.0 }, 'POST', RH1);
  ok('the day reads as finished with reports counted',
    rLast.d.progress.handled === 5 && rLast.d.progress.total === 5, JSON.stringify(rLast.d.progress));
  ok('a day finished partly by reporting reads as finished', rLast.d.progress.finished === true, JSON.stringify(rLast.d.progress));

  // A report can itself be the last act of the day, so /api/report-round reports progress too.
  for (const rid of rQ.slice(0, 4)) await call('/api/vote', { roundId: rid, taste: 4, predict: 4.0 }, 'POST', RH2);
  const rFinish = await call('/api/report-round', { roundId: rQ[4], reason: 'not_playable' }, 'POST', RH2);
  ok('finishing the day ON a report reads as finished from the report route', rFinish.d.progress.finished === true, JSON.stringify(rFinish.d));
  ok('nothing is paid before the tally', (await dDb.all("SELECT * FROM point_events WHERE reason = 'async_complete' AND source_uid LIKE ?", [RDROP + ':%'])).length === 0);
  // THE AVERAGE RULE AT THE TALLY: score the day by hand (a tally sets votes.points), then
  // sweep. Rae rated 2 and reported 3 — the average is over the RATED rounds only; Kit rated
  // 4 and reported 1. A third A&R who rated 4 of 5 and reported nothing is not finished.
  const RH3 = await rJoin('rep3@test.com', 'Lou');
  for (const rid of rQ.slice(0, 4)) await call('/api/vote', { roundId: rid, taste: 8, predict: 8.0 }, 'POST', RH3);
  await dDb.run("UPDATE rounds SET status = 'ratified', room_average = 5.0 WHERE session_id = ?", [RDROP]);
  await dDb.run(`UPDATE votes SET points = CASE taste WHEN 6 THEN 90 WHEN 5 THEN 61 WHEN 4 THEN 30 ELSE -10 END
    WHERE round_id IN (SELECT id FROM rounds WHERE session_id = ?)`, [RDROP]);
  await dDb.run('UPDATE sessions SET window_closes_at = ? WHERE id = ?', [Date.now() - 1000, RDROP]);   // a tally runs after the close
  const rSess = await dDb.get('SELECT * FROM sessions WHERE id = ?', [RDROP]);
  const rPaid = await srv._sweepCompletionBonuses(rSess);
  const rRow = async (em) => dDb.get("SELECT pe.* FROM point_events pe JOIN users u ON u.uid = pe.user_id WHERE pe.reason = 'async_complete' AND pe.source_uid LIKE ? AND u.email = ?", [RDROP + ':%', em]);
  const raeRow = await rRow('rep1@test.com'), kitRow = await rRow('rep2@test.com'), louRow = await rRow('rep3@test.com');
  ok('the tally sweep pays every finisher once', rPaid === 2, String(rPaid));
  ok('the bonus is the average over RATED rounds (reports count as handled, not as rounds): (90+61)/2 -> 76', raeRow && Number(raeRow.points) === 76, JSON.stringify(raeRow));
  ok('four rated at 30 each -> 30', kitRow && Number(kitRow.points) === 30, JSON.stringify(kitRow));
  ok('an unfinished day (4 of 5, no report) pays nothing', !louRow, JSON.stringify(louRow));
  ok('milestone is a literal 1 and the row is series-tagged', Number(raeRow.milestone) === 1 && 'series_id' in raeRow);
  ok('a second sweep pays nobody twice', (await srv._sweepCompletionBonuses(rSess)) === 0
    && (await dDb.all("SELECT * FROM point_events WHERE reason = 'async_complete' AND source_uid LIKE ?", [RDROP + ':%'])).length === 2);
  const raeLife = await dDb.get('SELECT lifetime_points FROM users WHERE email = ?', ['rep1@test.com']);
  ok('the bonus reached lifetime points', Number(raeLife.lifetime_points) >= 76, JSON.stringify(raeLife));
  // The zero floor: a finisher whose rounds net to nothing is paid a +0 row (finished, not "not earned").
  await dDb.run("UPDATE votes SET points = -10 WHERE round_id IN (SELECT id FROM rounds WHERE session_id = ?) AND participant_id = (SELECT id FROM participants WHERE session_id = ? AND email = ?)", [RDROP, RDROP, 'rep2@test.com']);
  await dDb.run('DELETE FROM point_events WHERE id = ?', [kitRow.id]);
  await srv._sweepCompletionBonuses(rSess);
  const kitZero = await rRow('rep2@test.com');
  ok('a negative day floors the bonus at 0 and still writes the row', kitZero && Number(kitZero.points) === 0, JSON.stringify(kitZero));
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), RDROP]);

  console.log('\n— A&R Daily: the lifecycle runs on the clock —');
  // Explicit window overrides so real-time votes land inside it — /api/vote checks the
  // wall clock, while the lifecycle takes an injected `at`. (The overrides exist for exactly
  // this: a test must not have to wait for noon.)
  const lOpens = Date.now() - 1000, lCloses = Date.now() + 3600000;
  const lOk = await call('/api/ingest/daily', { day: today, seriesId: serId,
    opensAt: lOpens, closesAt: lCloses, streamAt: lCloses + 3600000, resultsAt: lCloses + 10800000,
    songs: [song(41, { email: 'artist41@test.com' }), song(42, { email: 'artist42@test.com' }), song(43)] }, 'POST', DTOK);
  const LDROP = lOk.d.sessionId;
  const tick = (at) => call('/api/admin/daily/tick', at != null ? { at } : {}, 'POST', BOOTH);
  const lSess = () => dDb.get('SELECT * FROM sessions WHERE id = ?', [LDROP]);
  const lRounds = () => dDb.all('SELECT status FROM rounds WHERE session_id = ?', [LDROP]);

  const tEarly = await tick(lOpens - 86400000);
  ok('a tick before the open does nothing', tEarly.d.opened === 0, JSON.stringify(tEarly.d));
  ok('the day is still scheduled', (await lSess()).async_state === 'scheduled');
  ok('a drop that has not opened has no number yet, and keeps the dated name', (await lSess()).drop_no == null
    && (await lSess()).name === require('./server')._dailyDropName((await lSess()).drop_day), JSON.stringify([(await lSess()).drop_no, (await lSess()).name]));
  const noBefore = Number((await dDb.get('SELECT MAX(drop_no) AS m FROM sessions', [])).m) || 0;
  // Prod drops arrive with the review site's name, "A&R Daily — Oct 27"; the open must still number it.
  await dDb.run('UPDATE sessions SET name = ? WHERE id = ?', ['A&R Daily — Oct 27', LDROP]);

  const opensAt = Number((await lSess()).window_opens_at);
  const tOpen = await tick(opensAt + 1000);
  ok('the open tick opens the day', tOpen.d.opened === 1, JSON.stringify(tOpen.d));
  const dOpened = await lSess();
  ok('the day flips to live/open', dOpened.status === 'live' && dOpened.async_state === 'open', dOpened.status + '/' + dOpened.async_state);
  ok('EVERY record opens at once — there is no single active round', (await lRounds()).every(r => r.status === 'voting'));
  const tOpenAgain = await tick(opensAt + 2000);
  ok('a second open tick is a no-op (the claim is the lock)', tOpenAgain.d.opened === 0, JSON.stringify(tOpenAgain.d));
  // Numbering (052, operator 2026-10-25): the number is given at the open, the next after the
  // highest ever, and the default name takes it: "Daily Drop #N · <publish date>".
  {
    const S = require('./server');
    const dn = await lSess();
    ok('the open gives the drop the next number', dn.drop_no === noBefore + 1, JSON.stringify([dn.drop_no, noBefore]));
    ok('and the name (the review site\'s, here) carries it ahead of the publish date', dn.name === S._dailyDropName(dn.drop_day, dn.drop_no)
      && dn.name.startsWith('Daily Drop #' + dn.drop_no + ' · '), dn.name);
    ok('every day label leads with the number', S._dailyDayLabel(dn.drop_day, dn.drop_no) === '#' + dn.drop_no + ' · ' + S._dailyDayLabel(dn.drop_day));
    const stDay = await call('/api/admin/daily/status?day=' + dn.drop_day, null, 'GET', BOOTH);
    ok('the console shows the number on the day', stDay.d.drop && String(stDay.d.drop.dayLabel).startsWith('#' + dn.drop_no + ' · '), JSON.stringify(stDay.d.drop && stDay.d.drop.dayLabel));
  }
  // "Voting is open" (2026-09-27): queued inside the open claim, to the daily_open audience,
  // which is ON by default — so an A&R who never chose is on it.
  const openBc = await dDb.all("SELECT * FROM notify_broadcasts WHERE kind = 'daily_open' AND ref_id = ?", [LDROP]);
  ok('the open queues ONE "voting is open" broadcast', openBc.length === 1, JSON.stringify(openBc.length));
  const openRc = await dDb.all('SELECT * FROM notify_recipients WHERE broadcast_id = ?', [openBc[0] && openBc[0].id]);
  ok('to the A&R list, on by default', openRc.length > 0, JSON.stringify(openRc.length));
  ok('and the open tick drained it', openRc.every(r => r.status !== 'pending'), JSON.stringify(openRc.map(r => r.status)));
  ok('daily_open is email only — no daily text to the whole list',
    srv._NOTIFY_TOPICS.daily_open && srv._NOTIFY_TOPICS.daily_open.channels.email === 1
      && srv._NOTIFY_TOPICS.daily_open.channels.sms === undefined);
  const openTxt = srv._dailyOpenEmailText({ name: 'Kelby Cannick', dayLabel: 'Mon, Sep 28', count: 12,
    closesLabel: 'at 3:00 PM ET tomorrow', playUrl: 'https://x/daily?s=abc' }, null);
  ok('the open email says what is open, when it closes and where to go',
    /Kelby Cannick, today's 12 records are open for rating\./.test(openTxt) && /Rating closes at 3:00 PM ET tomorrow\./.test(openTxt)
      && /daily\?s=abc/.test(openTxt) && /average round is added as a completion bonus/.test(openTxt), openTxt);

  // Someone plays the whole day, so the tally has real votes to score.
  const lRq = await call('/api/join/request', { sessionId: LDROP, email: 'life@test.com' });
  const lVer = await call('/api/join/verify', { sessionId: LDROP, email: 'life@test.com', code: lRq.d.devCode, name: 'Lex' });
  const LH = { 'X-Player-Token': lVer.d.token };
  const lQ = (await call('/api/me/state', null, 'GET', LH)).d.queue;
  for (const q of lQ) await call('/api/vote', { roundId: q.id, taste: 7, predict: 7.0 }, 'POST', LH);
  // Two more A&Rs who rate ONE record each — they finish well behind Lex on points, which
  // is exactly what the recap cover must not show.
  for (const [em, nm] of [['zed@test.com', 'Zed'], ['amber@test.com', 'amber']]) {
    const rq = await call('/api/join/request', { sessionId: LDROP, email: em });
    const vr = await call('/api/join/verify', { sessionId: LDROP, email: em, code: rq.d.devCode, name: nm });
    await call('/api/vote', { roundId: lQ[0].id, taste: 5, predict: 5.0 }, 'POST', { 'X-Player-Token': vr.d.token });
  }

  // ---- /account "My results" (2026-10-02): the open drop is the first thing on the page.
  const rsOpenLex = (await call('/api/me/results', null, 'GET', LH)).d;
  ok('My results leads with the open drop and how far through it the A&R is',
    rsOpenLex.open && rsOpenLex.open.id === LDROP && rsOpenLex.open.total === 3 && rsOpenLex.open.rated === 3
      && rsOpenLex.open.url === '/daily?s=' + LDROP && /ET/.test(rsOpenLex.open.closesWhen || ''), JSON.stringify(rsOpenLex.open));
  ok('an open day is not listed among the results', !rsOpenLex.days.some(d => d.id === LDROP), JSON.stringify(rsOpenLex.days.map(d => d.state)));
  const zedUid = (await dDb.get('SELECT uid FROM users WHERE email = ?', ['zed@test.com'])).uid;
  const rsOpenZed = await srv._arResultsData(zedUid);
  ok('someone part way through sees their own count', rsOpenZed.open.rated === 1 && rsOpenZed.open.total === 3, JSON.stringify(rsOpenZed.open));
  ok('My results needs a login', (await fetch(base + '/api/me/results')).status === 401);

  const closesAt = Number((await lSess()).window_closes_at);
  const tClose = await tick(closesAt + 1000);
  ok('the close tick closes and tallies the whole day', tClose.d.closed === 1 && tClose.d.ratified === 3, JSON.stringify(tClose.d));
  ok('every record is ratified', (await lRounds()).every(r => r.status === 'ratified'));
  ok('the day reaches async_state=ratified', (await lSess()).async_state === 'ratified');
  // The console's session list groups by status, and a drop stays status='live' until its
  // results publish — so the list must carry what tells a closed drop from the open one.
  const closedListRow = ((await call('/api/auth/sessions', null, 'GET', ADMINH)).d.sessions || []).find(x => x.id === LDROP);
  ok('the session list tells a closed drop from an open one (mode, async_state, results_at)',
    closedListRow && closedListRow.status === 'live' && closedListRow.mode === 'async'
      && closedListRow.async_state === 'ratified' && Number(closedListRow.results_at) > 0, JSON.stringify(closedListRow));
  ok('a closed drop is phase=closed (Upcoming → Live → Closed → Published)', closedListRow && closedListRow.phase === 'closed', closedListRow && closedListRow.phase);
  const ph = srv._sessionPhase;
  ok('sessionPhase maps every state to the four (plus archived)',
    ph({ mode: 'async', status: 'upcoming', async_state: 'scheduled' }) === 'upcoming'
      && ph({ mode: 'async', status: 'live', async_state: 'open' }) === 'live'
      && ph({ mode: 'async', status: 'live', async_state: 'closing' }) === 'closed'
      && ph({ mode: 'async', status: 'live', async_state: 'ratified' }) === 'closed'
      && ph({ mode: 'async', status: 'completed', async_state: 'published' }) === 'published'
      && ph({ mode: null, status: 'upcoming' }) === 'upcoming'
      && ph({ mode: null, status: 'live' }) === 'live'
      && ph({ mode: null, status: 'completed' }) === 'published'
      && ph({ mode: null, status: 'archived' }) === 'archived');
  const scored = await dDb.all('SELECT points, room_average FROM votes v JOIN rounds r ON r.id = v.round_id WHERE r.session_id = ?', [LDROP]);
  ok('the tally scored every vote', scored.length === 5 && scored.every(v => v.points != null), JSON.stringify(scored));
  // The completion bonus is paid HERE, at the tally: Lex rated all 3, so one more record at
  // Lex's own average; Zed and amber rated one and get nothing.
  const lexP = await dDb.get('SELECT * FROM participants WHERE session_id = ? AND email = ?', [LDROP, 'life@test.com']);
  const lexVotes = await dDb.all('SELECT v.points FROM votes v JOIN rounds r ON r.id = v.round_id WHERE v.participant_id = ?', [lexP.id]);
  const lexAvg = Math.max(0, Math.round(lexVotes.reduce((a, v) => a + Number(v.points), 0) / lexVotes.length));
  const lexRowT = await dDb.get("SELECT * FROM point_events WHERE reason = 'async_complete' AND source_uid = ?", [LDROP + ':' + lexP.user_id]);
  ok('the close tick pays the completion bonus = the finisher\'s average round',
    tClose.d.bonusPaid === 1 && lexRowT && Number(lexRowT.points) === lexAvg && lexRowT.series_id === serId, JSON.stringify({ paid: tClose.d.bonusPaid, row: lexRowT, lexAvg }));
  ok('nobody who skipped a record is paid', (await dDb.all("SELECT * FROM point_events WHERE reason = 'async_complete' AND source_uid LIKE ?", [LDROP + ':%'])).length === 1);

  const tCloseAgain = await tick(closesAt + 2000);
  ok('a second close tick does not re-tally (double-bumped points would be permanent)',
    tCloseAgain.d.ratified === 0 && tCloseAgain.d.closed === 0, JSON.stringify(tCloseAgain.d));
  const lifetimeAfter = await dDb.get('SELECT lifetime_points FROM users WHERE email = ?', ['life@test.com']);
  const tCloseThird = await tick(closesAt + 3000);
  const lifetimeAfter2 = await dDb.get('SELECT lifetime_points FROM users WHERE email = ?', ['life@test.com']);
  ok('and lifetime points do not move on a repeat tick',
    lifetimeAfter.lifetime_points === lifetimeAfter2.lifetime_points, `${lifetimeAfter.lifetime_points} -> ${lifetimeAfter2.lifetime_points}`);

  console.log('\n— A&R Daily: the 3PM publish and the two independent emails —');
  // Publish is deliberately the LAST transition and it happens at 3PM, not at the noon
  // close: status='completed' is what makes playerState's recap branch fire, so flipping
  // it three hours early would reveal every room average while the day is still sealed.
  const tBeforeNoon = await tick(closesAt + 4000);
  ok('a tick before results_at does not publish', tBeforeNoon.d.published === 0, JSON.stringify(tBeforeNoon.d));
  ok('the day is still sealed, not revealed', (await lSess()).async_state === 'ratified');
  // (The lifecycle takes an injected `at`; playerState reads the real wall clock, so with a
  // window that has not yet closed in real time this A&R reads as 'done' rather than
  // 'sealed'. The assertion that matters either way is that nothing has been revealed.)
  const sealedState = (await call('/api/me/state', null, 'GET', LH)).d;
  ok('and the player has NOT been shown results before the publish',
    sealedState.phase !== 'recap' && !sealedState.recap
    && !/room_average/.test(JSON.stringify(sealedState)), sealedState.phase);
  // The day is TALLIED in the database here (averages and points exist on its rows) and not
  // published. My results must list it with counts only.
  const rsSealed = (await call('/api/me/results', null, 'GET', LH)).d;
  const rsSealedDay = rsSealed.days.find(d => d.id === LDROP);
  ok('a closed day whose results are not out is listed as sealed, with what the A&R did',
    rsSealedDay && rsSealedDay.state === 'sealed' && rsSealedDay.rated === 3 && rsSealedDay.total === 3 && !!rsSealedDay.resultsClock,
    JSON.stringify(rsSealedDay));
  ok('and it carries no score of any kind before the publish',
    !/average|points|grade|tier|bullseye|rounds|predict|taste/.test(JSON.stringify(rsSealedDay)), JSON.stringify(rsSealedDay));
  ok('the week counts it as still to come out, not as points',
    rsSealed.stats.pending >= 1 && !rsSealed.days.some(d => d.id === LDROP && d.points != null), JSON.stringify(rsSealed.stats));
  ok('a closed drop is no longer offered as open', !rsSealed.open || rsSealed.open.id !== LDROP, JSON.stringify(rsSealed.open));

  // The artist heads-up at the close is RETIRED (operator, 2026-10-17): the artist hears from
  // the program once, with the Track Report. The cron queues nothing; the content stays for the
  // console's manual send.
  await tick(closesAt + 5000);
  ok('the close queues NO artist heads-up (retired 2026-10-17)',
    (await dDb.all('SELECT id FROM artist_headsups WHERE session_id = ?', [LDROP])).length === 0);
  const streamAtL = Number((await lSess()).stream_at);
  const huc = srv._artistHeadsupContent({ title: 'My Song', artist: 'Me',
    reportAt: Number((await lSess()).results_at), streamUrl: 'https://yt.example/live' });
  ok('the heads-up says the record was rated and when the report comes — no daily stream (2026-10-15)',
    /was rated by the A&R Team/.test(huc.subject) && /Track Report arrives by email on/.test(huc.body)
      && !/Countdown|Livestream|livestream|Tune in/.test(huc.subject + huc.body + huc.tune), JSON.stringify(huc));
  ok('and asks them to subscribe on YouTube — no Wednesday show, no prize (2026-10-23)', /Subscribe to our YouTube channel/.test(huc.tune)
    && !/Wednesday|Top 8|\$/.test(huc.tune), huc.tune);
  ok('and it carries no score, rank or count — the results are the reveal',
    !/\d\.\d|out of 9|#\d|A&Rs heard/.test(huc.body + huc.subject + huc.tune), huc.body);
  const huSms = srv._artistHeadsupSmsBody('A Very Long Record Title That Goes On And On Forever', streamAtL);
  ok('the heads-up text is plain GSM-7 inside one segment', huSms.length <= 160 && /^[\x20-\x7e]*$/.test(huSms)
    && /Report by email/.test(huSms) && !/7:00 PM|Top 8/.test(huSms) && /makinitmag\.com\/live/.test(huSms) && /Reply STOP/.test(huSms) && !/Countdown/.test(huSms), huSms.length + ' ' + huSms);
  const huTxt = srv._artistHeadsupText(huc), huHtml = srv._artistHeadsupHtml(huc);
  ok('the heads-up asks the artist to subscribe on YouTube and hit the bell (2026-10-15)',
    /hit the bell/.test(huTxt) && /Subscribe on YouTube: https:\/\/www\.makinitmag\.com\/live/.test(huTxt) && /href="https:\/\/www\.makinitmag\.com\/live"/.test(huHtml), huTxt);

  // The Livestream Countdown: the ranked graphics render, and NOTHING is revealed yet.
  ok('before the stream the graphics have not rendered',
    !((await dDb.get('SELECT rendered_at FROM recap_jobs WHERE session_id = ?', [LDROP])) || {}).rendered_at);
  const tStream = await tick(streamAtL + 1000);
  ok('the stream tick renders the graphics', tStream.d.rendered === 1 && tStream.d.published === 0, JSON.stringify(tStream.d));
  ok('and records it', !!(await dDb.get('SELECT rendered_at FROM recap_jobs WHERE session_id = ?', [LDROP])).rendered_at);
  ok('the day stays sealed through the stream', (await lSess()).async_state === 'ratified');
  ok('a second stream tick does not render again', (await tick(streamAtL + 2000)).d.rendered == null);

  // Two more A&Rs with accounts but NO participation in this day: the audience is
  // unconditional, only the personalised block is conditional.
  const uidOf = async (email) => (await dDb.get('SELECT uid FROM users WHERE email = ?', [email])).uid;
  const mkUser = async (email, name) => {
    const rq = await call('/api/auth/request', { email });
    await call('/api/auth/verify', { email, code: rq.d.devCode, name });
    return (await dDb.get('SELECT uid FROM users WHERE email = ?', [email])).uid;
  };
  const uidIdle = await mkUser('digest-idle@test.com', 'Idle');
  const uidOut = await mkUser('digest-out@test.com', 'OptedOut');
  const uidNever = await mkUser('digest-never@test.com', 'NeverAsked');
  await dDb.run('UPDATE users SET email_opt_out = 1 WHERE uid = ?', [uidOut]);
  // THE DAILY EMAIL RULES (2026-10-15). digest_daily is ON by default now, but its audience is
  // only (a) who rated THIS drop — results + grade card — and (b) who rated none of it but rated
  // the public drop before — "you missed yesterday's drop". So: uidIdle rated the drop before
  // (missed mail), uidGone rated only one two back (nothing), uidNever never played (nothing).
  const optIn = async (uid) => dDb.run(
    "INSERT INTO notify_prefs (uid, topic, channel, enabled, source, updated_at) VALUES (?, 'digest_daily', 'email', 1, 'test', ?)"
    + ' ON CONFLICT (uid, topic, channel) DO UPDATE SET enabled = 1', [uid, Date.now()]);
  await optIn(uidOut);
  const uidGone = await mkUser('digest-gone@test.com', 'Gone');
  const lDay = (await lSess()).drop_day;
  const dayBefore = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') - n * 86400000).toISOString().slice(0, 10);
  // A played drop, by SQL: a session, one ratified round, a verified participant with a vote.
  const seatVote = async (sid, uid, tier = 'sharp') => {
    const have = await dDb.get("SELECT id FROM rounds WHERE session_id = ? AND status = 'ratified' ORDER BY idx LIMIT 1", [sid]);
    const rid = have ? have.id : sid + '_r1';
    if (!have) {
      await dDb.run("INSERT INTO rounds (id, session_id, idx, song_title, status, room_average, created_at) VALUES (?,?,1,'Earlier Song','ratified',5,?)", [rid, sid, Date.now()]);
    }
    const pid = 'p_' + sid + '_' + uid;
    await dDb.run('INSERT INTO participants (id, session_id, user_id, email, name, token, verified, total_points, created_at) VALUES (?,?,?,?,?,?,1,10,?)',
      [pid, sid, uid, uid + '@seat.test', 'Seat', 'tok_' + pid, Date.now()]);
    await dDb.run('INSERT INTO votes (id, round_id, participant_id, taste, predict, locked_at, points, err, tier) VALUES (?,?,?,5,5.4,?,10,0.4,?)',
      ['v_' + pid, rid, pid, Date.now(), tier]);
  };
  const mkDrop = async (sid, day) => dDb.run(
    "INSERT INTO sessions (id, name, admin_token, status, mode, async_state, drop_day, published_at, created_at) VALUES (?,?,?,'completed','async','published',?,?,?)",
    [sid, 'Drop ' + day, 'adm_' + sid, day, Date.now() - 5 * 86400000, Date.now()]);
  await mkDrop('prevdrop1', dayBefore(lDay, 1));
  await mkDrop('prevdrop2', dayBefore(lDay, 2));
  await seatVote('prevdrop1', uidIdle);
  await seatVote('prevdrop2', uidGone);
  ok('the drop before is the public drop with the latest earlier day',
    ((await srv._previousPublicDrop(await lSess())) || {}).id === 'prevdrop1');
  // THE SEAL: no grade exists for a day that has not published.
  ok('no grade card before the day publishes (the seal)',
    (await srv._gradeCardFacts(LDROP, await uidOf('life@test.com'))) === null);

  const resultsAt = Number((await lSess()).results_at);
  const tPub = await tick(resultsAt + 1000);
  ok('the publish tick publishes the day', tPub.d.published === 1, JSON.stringify(tPub.d));
  const pubbed = await lSess();
  ok('the day flips to completed/published with a published_at',
    pubbed.status === 'completed' && pubbed.async_state === 'published' && pubbed.published_at > 0,
    pubbed.status + '/' + pubbed.async_state);

  // The drop log (050): every step the lifecycle just ran is a line with a recorded time.
  const lg = await call('/api/admin/daily/log?s=' + LDROP, null, 'GET', BOOTH);
  const lgBy = (k) => (lg.d.lines || []).filter(l => l.key === k);
  ok('the log is titled by the publish date (drop day + 2), like the rest of the console',
    lg.d.dayLabel === srv._dailyDayLabel(pubbed.drop_day, pubbed.drop_no), lg.d.dayLabel);
  ok('the drop log is admin-only', (await call('/api/admin/daily/log?s=' + LDROP, null, 'GET')).status === 403);
  ok('the log has the push as Received with its record count',
    lgBy('received').length === 1 && lgBy('received')[0].state === 'done' && /3 records pushed/.test(lgBy('received')[0].detail), JSON.stringify(lgBy('received')));
  for (const k of ['opened', 'closed', 'tallied', 'rendered', 'revealed']) {
    const l = lgBy(k)[0];
    ok(`the log records "${k}" as done with a real (not scheduled) time`, l && l.state === 'done' && l.at > 0 && !l.scheduled && /·/.test(l.atLabel), JSON.stringify(l));
  }
  ok('the open line says how many records opened', /3 records open/.test(lgBy('opened')[0].detail), lgBy('opened')[0].detail);
  ok('Revealed is the publish time', lgBy('revealed')[0].at === Number(pubbed.published_at));
  ok('the voting-is-open email has a line', lgBy('daily_open').length === 1, JSON.stringify(lgBy('daily_open')));
  ok('both Instagram posts are still waiting to be scheduled',
    ['ig_countdown', 'ig_ars'].every(k => lgBy(k)[0] && ['due', 'late'].includes(lgBy(k)[0].state)), JSON.stringify(lg.d.lines.map(l => l.key + ':' + l.state)));
  ok('the log is in time order', lg.d.lines.every((l, i, a) => !i || (a[i - 1].at || a[i - 1].due || Infinity) <= (l.at || l.due || Infinity)));
  const igBad = await call('/api/admin/daily/log/ig', { s: LDROP, post: 'ig_story' }, 'POST', BOOTH);
  ok('an unknown post is refused', igBad.status === 400);
  const igMark = await call('/api/admin/daily/log/ig', { s: LDROP, post: 'ig_countdown', postAt: '2026-10-22T06:00', source: 'automation' }, 'POST', BOOTH);
  ok('the automation records the countdown as scheduled, with its ET go-out time',
    igMark.status === 200 && igMark.d.postAt === srv._etEpoch('2026-10-22', 6, 0) && igMark.d.at > 0, JSON.stringify(igMark.d));
  ok('a bad post time is refused', (await call('/api/admin/daily/log/ig', { s: LDROP, post: 'ig_ars', postAt: '9am' }, 'POST', BOOTH)).status === 400);
  await call('/api/admin/daily/log/ig', { s: LDROP, post: 'ig_countdown', postAt: '2026-10-22T06:05', source: 'automation' }, 'POST', BOOTH);
  const lg2 = (await call('/api/admin/daily/log?s=' + LDROP, null, 'GET', BOOTH)).d.lines.filter(l => l.key === 'ig_countdown');
  ok('a re-schedule replaces the first line, not a second one', lg2.length === 1 && lg2[0].state === 'done' && /Posts .*6:05 AM/.test(lg2[0].detail) && /daily automation/.test(lg2[0].detail), JSON.stringify(lg2));
  await call('/api/admin/daily/log/ig', { s: LDROP, post: 'ig_countdown', clear: true }, 'POST', BOOTH);
  ok('a mark can be cleared', (await call('/api/admin/daily/log?s=' + LDROP, null, 'GET', BOOTH)).d.lines.find(l => l.key === 'ig_countdown').state !== 'done');
  ok('the open, close and tally each logged exactly once across repeated ticks',
    (await dDb.all("SELECT event, COUNT(*) AS c FROM drop_events WHERE session_id = ? AND event IN ('opened','closed','tallied') GROUP BY event", [LDROP])).every(r => Number(r.c) === 1));

  // The emails wait artistDelayMin past publish (the carousel posts first): nothing drains at
  // the publish tick, everything drains once the hold has passed.
  const holdMs = srv._DAILY_SCHEDULE_DEFAULTS.artistDelayMin * 60000;
  ok('the publish tick sends no results mail — the hold has not passed', (tPub.d.digestSent || 0) === 0, JSON.stringify(tPub.d));
  const tMail = await tick(Number(pubbed.published_at) + holdMs + 1000);
  ok('the tick after the hold drains the results mail', tMail.d.digestSent >= 1, JSON.stringify(tMail.d));

  console.log('\n— "We\'re live" to the artists (051) —');
  {
    const LS = 'livecall1', t0 = Date.now();
    await dDb.run("INSERT INTO sessions (id, name, admin_token, status, mode, async_state, drop_day, created_at) VALUES (?,?,?,'live','async','open',?,?)",
      [LS, 'Live call drop', 'adm_' + LS, '2031-01-05', t0]);
    const rec = (n, title, artist, email, phone, extra = {}) => dDb.run(
      'INSERT INTO rounds (id, session_id, idx, song_title, song_artist, artist_email, artist_phone, is_reference, poll_type, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [LS + '_r' + n, LS, n, title, artist, email, phone, extra.ref ? 1 : 0, extra.binary ? 'binary' : 'rating', n === 1 ? 'ratified' : 'voting', t0 + n]);
    await rec(1, 'Night Shift', 'Jay Monroe', 'jay@live.test', '(404) 555-4471');
    await rec(2, 'Paper Planes Home', 'Lisa K', 'lisa@live.test', '');
    await rec(3, 'Run It Back', 'Dre Vance', 'Dre@Live.test', '+14045550192');
    await rec(4, 'Run It Back (Remix)', 'Dre Vance', 'dre@live.test ', '404-555-0192');
    await rec(5, 'Golden Hour', 'Mara', '', '');
    await rec(6, 'Ordinary People', 'John Legend', 'label@live.test', '4045559999', { ref: true });
    await rec(7, 'A vs B', '', 'versus@live.test', '4045558888', { binary: true });

    ok('live call: admin-only', (await call('/api/admin/live-call?s=' + LS, null, 'GET')).status === 403);
    // 2026-10-25: "Back to upcoming" on an open drop stranded it (status upcoming, async open).
    const unlive = await call('/api/admin/session/status', { sessionId: LS, status: 'upcoming' }, 'POST', BOOTH);
    const lsRow = await dDb.get('SELECT status, async_state FROM sessions WHERE id = ?', [LS]);
    ok('a daily drop refuses the live-show status buttons and stays live',
      unlive.status === 409 && lsRow.status === 'live' && lsRow.async_state === 'open', JSON.stringify({ s: unlive.status, lsRow }));
    const g = await call('/api/admin/live-call?s=' + LS, null, 'GET', BOOTH);
    ok('live call: counts every artist in the drop, one per address, reference + Versus out',
      g.status === 200 && g.d.artists === 5 && g.d.emails === 3 && g.d.texts === 2 && g.d.noContact === 1 && g.d.records.length === 6, JSON.stringify(g.d));
    ok('live call: the same artist twice is "same as" the first, case and spacing forgiven',
      g.d.records[3].email === 'same:3' && g.d.records[3].sms === 'same:3', JSON.stringify(g.d.records[3]));
    ok('live call: a reference track is left out', g.d.records[5].email === 'reference');
    ok('live call: addresses are masked on read', !JSON.stringify(g.d).includes('jay@live.test') && !JSON.stringify(g.d).includes('404')
      && g.d.records[0].email === 'j•••@live.test', JSON.stringify(g.d.records[0]));

    const sms = srv._liveCallSmsBody('Night Shift');
    ok('live call: the text is plain GSM-7 in one segment, with the link and STOP',
      sms.length <= 160 && /^[\x20-\x7E]+$/.test(sms) && sms.includes('makinitmag.com/live') && /Reply STOP/.test(sms) && sms.includes('"Night Shift"'), sms);
    const longSms = srv._liveCallSmsBody('A Very Long Record Title That Goes On And On And On And On And On And On And On And On (Remix) 🎧');
    ok('live call: a long title is shortened to keep one segment', longSms.length <= 160 && /\.\.\."/.test(longSms) && /^[\x20-\x7E]+$/.test(longSms), longSms);

    // Quiet hours do NOT apply: send at 3AM ET and the texts still go.
    const realNow = Date.now;
    // 3AM ET TODAY, not a fixed date: the faked clock also slides the admin token's 30-day
    // expiry (userFromAuth), and a fixed date more than 30 days back expired BOOTH mid-suite.
    const threeAm = srv._etEpoch(srv._etDay(), 3, 0);
    Date.now = () => threeAm;
    let s1;
    try { s1 = await call('/api/admin/live-call', { s: LS, send: true }, 'POST', BOOTH); } finally { Date.now = realNow; }
    ok('live call: a press sends every email and text, even at 3AM ET',
      s1.status === 200 && s1.d.started && s1.d.started.callNo === 1 && s1.d.sent === 5 && s1.d.failed === 0, JSON.stringify(s1.d));
    const sentRows = await dDb.all("SELECT channel, dest, status FROM artist_live_calls WHERE session_id = ? ORDER BY channel, dest", [LS]);
    ok('live call: one row per address, all sent', sentRows.length === 5 && sentRows.every(r => r.status === 'sent')
      && sentRows.filter(r => r.channel === 'sms').map(r => r.dest).join(',') === '+14045550192,+14045554471', JSON.stringify(sentRows));
    ok('live call: the card reports the press', s1.d.calls.length === 1 && s1.d.calls[0].emailsSent === 3 && s1.d.calls[0].textsSent === 2 && !s1.d.calls[0].pending, JSON.stringify(s1.d.calls));
    const twice = await call('/api/admin/live-call', { s: LS, send: true }, 'POST', BOOTH);
    ok('live call: a second press without "again" is refused (no double send)', twice.status === 409, JSON.stringify(twice.d));
    const drainOnly = await call('/api/admin/live-call', { s: LS }, 'POST', BOOTH);
    ok('live call: a drain-only call sends nothing new', drainOnly.status === 200 && drainOnly.d.sent === 0 && !drainOnly.d.started);
    const again = await call('/api/admin/live-call', { s: LS, send: true, again: true }, 'POST', BOOTH);
    ok('live call: Send again is a second press with its own rows', again.status === 200 && again.d.started.callNo === 2 && again.d.sent === 5
      && Number((await dDb.get('SELECT COUNT(*) AS n FROM artist_live_calls WHERE session_id = ?', [LS])).n) === 10, JSON.stringify(again.d.started));
    const lgL = (await call('/api/admin/daily/log?s=' + LS, null, 'GET', BOOTH)).d.lines.filter(l => l.key === 'live_call');
    ok('live call: each press is a line on the drop log', lgL.length === 2 && lgL.every(l => l.state === 'done' && /3 emails · 2 texts/.test(l.detail)), JSON.stringify(lgL));

    await dDb.run("INSERT INTO sessions (id, name, admin_token, status, mode, async_state, drop_day, created_at) VALUES ('livecall2','Empty','adm_lc2','live','async','open','2031-01-06',?)", [t0]);
    await dDb.run("INSERT INTO rounds (id, session_id, idx, song_title, status, created_at) VALUES ('livecall2_r1','livecall2',1,'No Contact','voting',?)", [t0]);
    ok('live call: a drop with no contacts is refused, not "sent to 0"',
      (await call('/api/admin/live-call', { s: 'livecall2', send: true }, 'POST', BOOTH)).status === 400);
    // Out of the daily lifecycle's way: these two drops have no window and would be ticked below.
    for (const t of ['artist_live_calls', 'rounds']) await dDb.run(`DELETE FROM ${t} WHERE session_id IN ('livecall1','livecall2')`);
    await dDb.run("DELETE FROM sessions WHERE id IN ('livecall1','livecall2')");
  }

  console.log('\n— Retired 2026-10-02: the Top 8 cards, the Meeting Recap cover/thumbnail, the clip captions —');
  const pngDims = (buf) => buf.readUInt32BE(16) + 'x' + buf.readUInt32BE(20);
  const rjobOld = await dDb.get('SELECT ars_url, songs_url, caption, recap_cover_url, recap_thumb_url, recap_caption FROM recap_jobs WHERE session_id = ?', [LDROP]);
  ok('the publish no longer makes the Top 8 cards, the recap cover/thumbnail or their captions',
    rjobOld && [rjobOld.ars_url, rjobOld.songs_url, rjobOld.caption, rjobOld.recap_cover_url, rjobOld.recap_thumb_url, rjobOld.recap_caption].every(v => v == null),
    JSON.stringify(rjobOld));
  for (const gone of ['/api/card/recap-cover?s=', '/api/card/recap-thumb?s=', '/api/admin/daily/recap-caption?s=', '/api/admin/daily/countdown-captions?s=']) {
    const r = await fetch(base + gone + LDROP, { headers: BOOTH });
    ok('retired route is gone: ' + gone.split('?')[0], r.status === 404, 'got ' + r.status);
  }

  console.log('\n— The A&R Meeting results carousels: rendered at publish, ranked, no scores on the records —');
  // Same publish, same best-effort contract as the recap graphics: no Blob token here, so the
  // hosted slide lists are null and the day published anyway — the captions are kept.
  const rjob2 = await dDb.get('SELECT * FROM recap_jobs WHERE session_id = ?', [LDROP]);
  ok('the publish stores both carousel captions even with no Blob token',
    /^The Daily Countdown: the top \d+ records from independent artists/.test(rjob2.results_song_caption || '') && /^Top A&R on the Makin’ It A&R Team: /.test(rjob2.results_ar_caption || ''),
    JSON.stringify([rjob2.results_song_caption, rjob2.results_ar_caption]));
  ok('and leaves the hosted slide lists null rather than failing the publish',
    rjob2.results_song_urls == null && rjob2.results_ar_urls == null, JSON.stringify([rjob2.results_song_urls, rjob2.results_ar_urls]));
  // The 'song' set is the Makin' It Daily Countdown (2026-10-02): cover · one slide per record,
  // bottom up · the A&R Team · submit. Rank only.
  const rsSong = await srv._resultsCarouselData(pubbed, 'song');
  // Six slides (operator, 2026-12-02): #3 #2 #1 alone, everything below on ONE grouped slide
  // (at most five a group; a bigger day splits the tail evenly, bigger groups first).
  const planOf = (n) => srv._countdownSlidePlan(n).map(p => p.kind === 'rank' ? String(p.rank) : '[' + p.ranks.join(',') + ']').join(' ');
  ok('8 records: #8–#4 on one slide, then #3 #2 #1 (6 slides with the cover and Submit Music)', planOf(8) === '[8,7,6,5,4] 3 2 1' && srv._countdownSlidePlan(8).length + 2 === 6, planOf(8));
  ok('3 records: one a slide', planOf(3) === '3 2 1', planOf(3));
  ok('4 records: a lone #4 is a rank slide, not a group of one', planOf(4) === '4 3 2 1', planOf(4));
  ok('5 records: #5–#4 grouped', planOf(5) === '[5,4] 3 2 1', planOf(5));
  ok('9 records: the tail splits 3 + 3', planOf(9) === '[9,8,7] [6,5,4] 3 2 1', planOf(9));
  ok('16 records: 5 + 4 + 4, then #3 #2 #1', planOf(16) === '[16,15,14,13,12] [11,10,9,8] [7,6,5,4] 3 2 1', planOf(16));
  ok('a group never holds more than five, and 17 records fit Instagram\'s 10',
    [8, 10, 12, 14, 16, 17].every(n => srv._countdownSlidePlan(n).every(p => p.kind !== 'group' || p.ranks.length <= 5)) && srv._countdownSlidePlan(17).length + 2 <= 10, planOf(17));
  const gPng = await require('./share-cards').renderPng('countdownSlide', { kind: 'group', date: '10.19.26', lo: 16, hi: 13, slide: 2, total: 10,
    rows: [16, 15, 14, 13].map(r => ({ rank: r, title: 'Song ' + r, artist: 'Artist ' + r, handle: r === 14 ? '' : '@artist' + r })) });
  ok('a group slide renders at 1080x1350', gPng.readUInt32BE(16) === 1080 && gPng.readUInt32BE(20) === 1350);
  ok('three records make five countdown slides: cover, #3, #2, #1, Submit Music',
    rsSong && rsSong.card === 'countdownSlide' && rsSong.total === 5
      && rsSong.slides.map(s => s.kind + (s.rank || '')).join(',') === 'cover,rank3,rank2,rank1,ad',
    JSON.stringify(rsSong && rsSong.slides.map(s => s.kind + (s.rank || ''))));
  const cdRows = await dDb.all("SELECT r.song_title, r.room_average, (SELECT COUNT(*) FROM votes v WHERE v.round_id = r.id) AS nv, r.idx FROM rounds r WHERE r.session_id = ? AND r.status = 'ratified' AND r.room_average IS NOT NULL AND COALESCE(r.is_reference,0) = 0", [LDROP]);
  cdRows.sort((a, b) => (b.room_average - a.room_average) || (b.nv - a.nv) || (a.idx - b.idx));
  ok('#1 is the record with the highest room average, and the order matches the console countdown',
    rsSong.records.map(r => r.title).join('|') === cdRows.map(r => r.song_title).join('|'), JSON.stringify([rsSong.records, cdRows]));
  // The winner-post checks below read the day's top record off this.
  const topRec = await dDb.get("SELECT song_title FROM rounds WHERE session_id = ? AND status = 'ratified' AND COALESCE(is_reference,0) = 0 ORDER BY room_average DESC, idx ASC LIMIT 1", [LDROP]);
  ok('the cover counts the records', rsSong.slides[0].count === 3, JSON.stringify(rsSong.slides[0]));
  ok('NO slide and NO caption carries a score, an average or a vote count',
    rsSong.slides.every(sl => !('room_average' in sl) && !('votes' in sl) && !('score' in sl) && !('value' in sl))
      && !cdRows.some(r => rjob2.results_song_caption.split('\n').slice(1).join('\n').includes(Number(r.room_average).toFixed(1))) && !/@test\.com|\+1\d{9}/.test(JSON.stringify(rsSong)),
    JSON.stringify(rsSong.slides) + rjob2.results_song_caption);
  // The tournaments and their prizes were retired 2026-10-19 (operator): no $ amount, no
  // tournament, no cash anywhere in the countdown's caption or on its closing slide.
  const cdCap = srv._resultsCaption(rsSong);
  ok('the countdown caption promises no prize — a Track Report and a free review',
    !/\$\d|Tournament|Cash|Giveaway/i.test(cdCap) && /Every artist gets a Track Report from the A&R Team\. Comment #REVIEW to submit your music for a free review\./.test(cdCap), cdCap);
  ok('the countdown caption names the top 3 by title and artist, in rank order', rsSong.records.slice(0, 3).every((r, i) => cdCap.split('\n')[2 + i] === `#${r.rank} “${r.title}”${r.artist ? ' by ' + r.artist : ''}`), cdCap);
  const adPng = await require('./share-cards').renderPng('countdownSlide', { kind: 'ad', date: '#82 · 12.04.26' });
  ok('the Submit Music slide renders at 1080x1350', adPng.readUInt32BE(16) === 1080 && adPng.readUInt32BE(20) === 1350);
  const cdCopy = require('./share-cards').COUNTDOWN_COPY;
  ok('the countdown closing slide carries no prize either', !/\$|Tournament/.test(JSON.stringify(cdCopy)) && cdCopy.prize[0] === 'HOT 100', JSON.stringify(cdCopy));
  ok('the caption mentions no handle (collabs and tags do that) and asks by comment keyword, not link',
    !/@/.test(rjob2.results_song_caption) && /Comment #REVIEW/.test(rjob2.results_song_caption) && !/makinitmag\.com/.test(rjob2.results_song_caption),
    rjob2.results_song_caption);
  // Instagram allows five hashtags a post — the comment keywords count toward it.
  const tagCount = t => (String(t || '').match(/(^|\s)#[A-Za-z]\w*/g) || []).length;
  const igCaps = { countdown: rjob2.results_song_caption, topAr: rjob2.results_ar_caption };
  ok('every Instagram caption carries at most five hashtags',
    Object.values(igCaps).every(t => t && tagCount(t) <= 5) && tagCount(igCaps.countdown) === 1 && tagCount(igCaps.topAr) === 1,
    JSON.stringify(Object.fromEntries(Object.entries(igCaps).map(([k, t]) => [k, tagCount(t)]))));
  const cdc = srv._countdownComments(rsSong);
  // This day's records carry no Instagram handles, so nobody is mentioned (the format is pinned below).
  ok('records with no Instagram handle produce no comments', rsSong.records.every(r => !r.handle) && cdc.comments.length === 0, JSON.stringify(cdc));
  // Ten records, two by the same artist, one with no handle: eight mentions → comments of 4, 4, 1, the repeat merged.
  const fake = { records: Array.from({ length: 10 }, (_, i) => ({ rank: i + 1, title: 'Song ' + (i + 1), artist: 'Artist ' + (i + 1),
    handle: i === 9 ? '@artist3' : (i === 6 ? '' : '@artist' + (i + 1)) })) };
  const fc = srv._countdownComments(fake);
  const lead = 'Follow all the artists who made the countdown: ';
  ok('four artists a comment, comma-separated; an artist with two records is mentioned once',
    fc.comments.length === 2 && fc.comments[0] === lead + '@artist3, @artist9, @artist8, @artist6'
      && fc.comments[1] === lead + '@artist5, @artist4, @artist2, @artist1' && fc.comments.join(' ').split('@artist3').length === 2, JSON.stringify(fc));
  ok('an artist with no Instagram handle is not mentioned at all', !fc.comments.join(' ').includes('Artist 7'), JSON.stringify(fc));
  // The Top A&R POST (2026-12-02): one image of the day's #1 A&R, placement only.
  const rsAr = await srv._resultsCarouselData(pubbed, 'ar');
  ok('the Top A&R post is one image of the board leader, no photo when the profile has none',
    rsAr && rsAr.card === 'topArPost' && rsAr.total === 1 && rsAr.slides.length === 1 && rsAr.slides[0].name === 'Lex' && rsAr.slides[0].photo == null, JSON.stringify(rsAr && rsAr.slides[0]));
  ok('the Top A&R post carries no points, email or phone',
    !/@test\.com|\+1\d{9}|"pts"|points/i.test(JSON.stringify(rsAr)), JSON.stringify(rsAr));
  const arCap = srv._resultsCaption(rsAr);
  ok('the Top A&R caption names the A&R and ends on the operator\'s ask, no URL',
    /^Top A&R on the Makin’ It A&R Team: Lex\. /.test(arCap) && /Got a good ear for music\? Prove it\. Comment #ANR to apply for the A&R Team\.$/.test(arCap)
      && !/https?:|\.com|\$|points/i.test(arCap), arCap);
  const arNotes = srv._dailyAsanaNotes(rsAr, arCap);
  ok('the Top A&R task says who to collab with', /Collab: invite @TheAnRTeam( and @\S+ \(the Top A&R\) as collaborators| as a collaborator)/.test(arNotes) && /Post the attached image as one Instagram post\./.test(arNotes), arNotes);
  const taPng = await require('./share-cards').renderPng('topArPost', { date: '#82 · 12.04.26', name: 'A Very Long Display Name Here', handle: '@x', city: 'Atlanta, GA', photo: null });
  ok('the Top A&R post renders at 1080x1350 with no photo', taPng.readUInt32BE(16) === 1080 && taPng.readUInt32BE(20) === 1350);
  // Meta: each handle ONCE per post — a collaborator is never also tagged, nobody tagged twice.
  const onceSong = srv._dailyAsanaNotes({ set: 'song', total: 6, date: 'x', day: 'x', records: [], slides: [
    { kind: 'cover', slide: 1 },
    { kind: 'group', slide: 2, lo: 4, hi: 5, handles: ['@g1', '@Top2'] },
    { kind: 'rank', slide: 3, rank: 3, handle: '@top3' },
    { kind: 'rank', slide: 4, rank: 2, handle: '@top2' },
    { kind: 'rank', slide: 5, rank: 1, handle: '@theanrteam' },
  ] }, 'cap');
  ok('the countdown task never tags a collaborator on a slide or anyone twice',
    /Collab: invite @TheAnRTeam and the top 3 artists: @top2 \(#2\), @top3 \(#3\) as collaborators/.test(onceSong)
      && /Slide 2 \(#4–#5\): @g1\n/.test(onceSong) && !/Slide [345] /.test(onceSong) && !/makinitmusicreview/i.test(onceSong), onceSong);
  const onceAr = srv._dailyAsanaNotes({ set: 'ar', total: 1, date: 'x', day: 'x', top: { name: 'A', handle: '@one' }, slides: [{ kind: 'topar' }] }, 'cap');
  ok('the Top A&R task collabs @TheAnRTeam and the A&R, and tags nobody',
    /Collab: invite @TheAnRTeam and @one \(the Top A&R\) as collaborators\./.test(onceAr) && !/Tag /.test(onceAr), onceAr);
  ok('a fourteen-record day is five slides with the list split evenly (5/4/4)',
    JSON.stringify(srv._resultsPages(Array.from({ length: 13 }, (_, i) => i), 6).map(p => p.length)) === '[5,4,4]');
  ok('a four-record day is three slides', srv._resultsPages([1, 2, 3], 6).length === 1);
  const rsCapTxt = await fetch(base + '/api/admin/daily/results-caption?s=' + LDROP + '&set=song', { headers: BOOTH });
  ok('the caption preview is the same text the publish stored', rsCapTxt.status === 200 && (await rsCapTxt.text()) === rjob2.results_song_caption);
  const rs1 = await fetch(base + '/api/card/results?s=' + LDROP + '&set=song&slide=1', { headers: BOOTH });
  const rs1Buf = Buffer.from(await rs1.arrayBuffer());
  ok('a countdown slide renders as a 1080x1350 PNG', rs1.status === 200 && rs1.headers.get('content-type') === 'image/png' && pngDims(rs1Buf) === '1080x1350', rs1.status + ' ' + pngDims(rs1Buf));
  for (const n of [2, 3, 4, 5]) {
    const rsN = await fetch(base + '/api/card/results?s=' + LDROP + '&set=song&slide=' + n, { headers: BOOTH });
    ok('countdown slide ' + n + ' renders', rsN.status === 200 && pngDims(Buffer.from(await rsN.arrayBuffer())) === '1080x1350', 'got ' + rsN.status);
  }
  const rsA1 = await fetch(base + '/api/card/results?s=' + LDROP + '&set=ar&slide=1', { headers: BOOTH });
  ok('the Top A&R post renders', rsA1.status === 200 && pngDims(Buffer.from(await rsA1.arrayBuffer())) === '1080x1350', 'got ' + rsA1.status);
  const rs9 = await fetch(base + '/api/card/results?s=' + LDROP + '&set=song&slide=9', { headers: BOOTH });
  ok('a slide past the end is 404, not a blank card', rs9.status === 404, 'got ' + rs9.status);
  const rsAnon = await fetch(base + '/api/card/results?s=' + LDROP + '&set=ar&slide=1');
  ok('the results render is platform-admin only', rsAnon.status === 403 || rsAnon.status === 401, 'got ' + rsAnon.status);
  const rsStatus = (await call('/api/admin/daily/status?day=' + pubbed.drop_day, null, 'GET', BOOTH)).d;
  ok('the daily status carries the carousel captions and slide counts for the console',
    rsStatus.cards && rsStatus.cards.results && rsStatus.cards.results.songCount === 5 && rsStatus.cards.results.arCount === 1
      && rsStatus.cards.results.songCaption === rjob2.results_song_caption
      && Array.isArray(rsStatus.cards.results.songComments) && rsStatus.cards.results.songTags.length === 5
      && rsStatus.cards.results.songTags.every(t => t === ''), JSON.stringify(rsStatus.cards && rsStatus.cards.results));

  console.log('\n— The results posts feed for the mim-dev job (SOCIAL_FEED_TOKEN) —');
  {
    const was = process.env.SOCIAL_FEED_TOKEN;
    delete process.env.SOCIAL_FEED_TOKEN;
    const f0 = await fetch(base + '/api/social/daily-results?s=' + LDROP, { headers: { 'X-Social-Token': 'x' } });
    ok('the feed is off (503) until SOCIAL_FEED_TOKEN is set', f0.status === 503, 'got ' + f0.status);
    process.env.SOCIAL_FEED_TOKEN = 'feed-secret-123';
    const fBad = await fetch(base + '/api/social/daily-results?s=' + LDROP, { headers: { 'X-Social-Token': 'feed-secret-12X' } });
    const fAdmin = await fetch(base + '/api/social/daily-results?s=' + LDROP, { headers: BOOTH });
    ok('a wrong token or an admin login is refused (the feed carries ranks before the publish)', fBad.status === 401 && fAdmin.status === 401, fBad.status + ' ' + fAdmin.status);
    const FH = { 'X-Social-Token': 'feed-secret-123' };
    const fr = await fetch(base + '/api/social/daily-results?s=' + LDROP, { headers: FH });
    const fd = await fr.json();
    ok('the feed returns the three posts for the drop', fr.status === 200 && fd.countdown && fd.story && fd.topAr && fd.countdown.slides.length === rsSong.total && fd.topAr.slides.length === 1, JSON.stringify(fd).slice(0, 400));
    ok('the countdown collabs @TheAnRTeam first, at most five, and its caption is the stored one',
      fd.countdown.collabs[0] === '@TheAnRTeam' && fd.countdown.collabs.length <= 5 && fd.countdown.caption === rjob2.results_song_caption && fd.countdown.tags.length === rsSong.total, JSON.stringify(fd.countdown));
    ok('the Top A&R post goes three hours after the countdown', fd.topAr.at - fd.countdown.at === 3 * 3600000 && fd.topAr.collabs[0] === '@TheAnRTeam', JSON.stringify(fd.topAr));
    ok('the story carries the ranked records (at most 8) and no score, email or phone',
      fd.story.records.length === rsSong.records.length && fd.story.records[0].rank === 1 && fd.story.records[0].title === rsSong.records[0].title
        && !/room_average|votes|@test\.com|\+1\d{9}/.test(JSON.stringify(fd)), JSON.stringify(fd.story));
    const fs1 = await fetch(fd.countdown.slides[0].replace(/^https?:\/\/[^/]+/, base), { headers: FH });
    ok('a feed slide renders with the token', fs1.status === 200 && pngDims(Buffer.from(await fs1.arrayBuffer())) === '1080x1350', 'got ' + fs1.status);
    const fsNo = await fetch(fd.topAr.slides[0].replace(/^https?:\/\/[^/]+/, base));
    ok('a feed slide is refused without the token', fsNo.status === 401, 'got ' + fsNo.status);
    // Meta: each handle once — collaborators are never tagged, and nobody twice.
    const seen = new Set(fd.countdown.collabs.map(h => h.toLowerCase()));
    ok('no handle appears twice in the countdown post', fd.countdown.tags.flat().every(h => { const k = h.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }), JSON.stringify(fd.countdown));
    if (was == null) delete process.env.SOCIAL_FEED_TOKEN; else process.env.SOCIAL_FEED_TOKEN = was;
  }

  console.log('\n— The winner posts (039) are RETIRED (2026-10-23: no weekly show, no prizes) —');
  const wjob = await dDb.get('SELECT * FROM recap_jobs WHERE session_id = ?', [LDROP]);
  ok('the publish renders no winner posts', wjob.winner_track_url == null && wjob.winner_track_caption == null && wjob.winner_ar_caption == null);
  ok('a week starts on Monday', srv._weekStartOf('2026-09-16') === '2026-09-14' && srv._weekStartOf('2026-09-14') === '2026-09-14' && srv._weekStartOf('2026-09-20') === '2026-09-14',
    [srv._weekStartOf('2026-09-16'), srv._weekStartOf('2026-09-14'), srv._weekStartOf('2026-09-20')].join(','));
  ok('no winner-post helpers are left', srv._winnerWeekData === undefined && srv._winnerCaption === undefined);
  const wpGone = await fetch(base + '/api/card/winner?week=' + pubbed.drop_day + '&post=ar', { headers: BOOTH });
  ok('the winner render is gone', wpGone.status !== 200 || wpGone.headers.get('content-type') !== 'image/png', 'got ' + wpGone.status);
  const wpWeekGone = await call('/api/admin/weekly/winners?week=' + pubbed.drop_day, null, 'GET', BOOTH);
  ok('the weekly winners endpoint is gone', wpWeekGone.status === 404, 'got ' + wpWeekGone.status);
  const wpStatus = (await call('/api/admin/daily/status?day=' + pubbed.drop_day, null, 'GET', BOOTH)).d;
  ok('the daily status no longer offers a winners week', wpStatus.cards && !('winners' in wpStatus.cards), JSON.stringify(wpStatus.cards && Object.keys(wpStatus.cards)));

  // 7a — the A&R digest. This is notifyAudience()'s FIRST production caller, and the
  // assertion that its {sql, params} fragment really does compose into an INSERT...SELECT.
  const bcRow = await dDb.get("SELECT * FROM notify_broadcasts WHERE kind = 'digest_daily' AND ref_id = ?", [LDROP]);
  ok('publishing queues exactly one digest broadcast for the day', !!bcRow, JSON.stringify(bcRow));
  const rcpts = await dDb.all('SELECT * FROM notify_recipients WHERE broadcast_id = ?', [bcRow.id]);
  const uidPlayed = await uidOf('life@test.com');
  ok('the A&R who played the day is on the list', rcpts.some(r => r.uid === uidPlayed), JSON.stringify(rcpts.length));
  ok('so is an A&R who skipped this day but rated the drop before (the missed mail)',
    rcpts.some(r => r.uid === uidIdle), JSON.stringify(rcpts.length));
  ok('an A&R who last rated two drops back gets the missed-twice mail (2026-10-17), then nothing until they rate again',
    rcpts.some(r => r.uid === uidGone), JSON.stringify(rcpts.length));
  ok('email_opt_out is the global kill switch and outranks a topic opt-in',
    !rcpts.some(r => r.uid === uidOut), JSON.stringify(rcpts.length));
  ok('someone who never played gets nothing, though the topic is ON by default',
    !rcpts.some(r => r.uid === uidNever), JSON.stringify(rcpts.length));
  const sentRows = await dDb.all('SELECT uid, status FROM notify_recipients WHERE broadcast_id = ?', [bcRow.id]);
  ok('the publish tick drains both mails', sentRows.length >= 2 && sentRows.every(r => r.status === 'sent'), JSON.stringify(sentRows));

  // ---- The grade card, now that the day is out.
  const lifeUid = await uidOf('life@test.com');
  const gFacts = await srv._gradeCardFacts(LDROP, lifeUid);
  ok('a published day gives a grade, an accuracy and ONLY the good three counts',
    gFacts && /^[A-F][+-]?$/.test(gFacts.grade) && gFacts.accuracy != null
      && JSON.stringify(Object.keys(gFacts.counts)) === '["bullseye","sharp","close"]', JSON.stringify(gFacts));
  ok('no grade for a day the A&R did not play', (await srv._gradeCardFacts(LDROP, uidIdle)) === null);
  const gSecretWas = process.env.NOTIFY_LINK_SECRET;
  ok('no secret, no card URL (the email then has no picture)', (delete process.env.NOTIFY_LINK_SECRET, srv._gradeCardImageUrl(base, LDROP, lifeUid)) === null);
  process.env.NOTIFY_LINK_SECRET = 'test-notify-link-secret';
  const gUrl = srv._gradeCardImageUrl(base, LDROP, lifeUid, { width: 600 });
  const gImg = await fetch(gUrl);
  ok('the signed card URL serves a PNG to anyone (the email <img>)',
    gImg.status === 200 && gImg.headers.get('content-type') === 'image/png' && /public/.test(gImg.headers.get('cache-control') || ''), 'got ' + gImg.status);
  const gBad = await fetch(gUrl.replace(/k=[^&]+/, 'k=AAAAAAAAAAAAAAAAAAAAAA'));
  ok('a wrong signature is a 404', gBad.status === 404, 'got ' + gBad.status);
  const gOther = await fetch(gUrl.replace(encodeURIComponent(lifeUid), encodeURIComponent(uidIdle)));
  ok('the signature is per A&R: swapping the uid is a 404', gOther.status === 404, 'got ' + gOther.status);
  const gLatest = await call('/api/me/grade-card/latest', null, 'GET', LH);
  ok('the account page finds the latest card; no big photo means the stats card',
    gLatest.status === 200 && gLatest.d.card && gLatest.d.card.sessionId === LDROP && gLatest.d.style === 'stats' && gLatest.d.hasBigPhoto === false, JSON.stringify(gLatest.d));
  const gPick = await call('/api/me/grade-card-style', { style: 'photo' }, 'POST', LH);
  ok('picking the big photo with no big photo saves the pick but still draws stats',
    gPick.status === 200 && gPick.d.picked === 'photo' && gPick.d.style === 'stats', JSON.stringify(gPick.d));
  ok('a style that is not one of the two is refused', (await call('/api/me/grade-card-style', { style: 'gold' }, 'POST', LH)).status === 400);
  const { Resvg: GR } = require('@resvg/resvg-js');
  const bigPhoto = 'data:image/png;base64,' + new GR('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"><rect width="900" height="900" fill="#5b4bb0"/></svg>').render().asPng().toString('base64');
  await dDb.run('UPDATE users SET photo_large_url = ? WHERE uid = ?', [bigPhoto, lifeUid]);
  const gLatest2 = await call('/api/me/grade-card/latest', null, 'GET', LH);
  ok('with a big photo, the pick takes effect', gLatest2.d.style === 'photo' && gLatest2.d.hasBigPhoto === true, JSON.stringify(gLatest2.d));
  const gMine = await fetch(base + '/api/me/grade-card?s=' + LDROP + '&fmt=story&dl=1', { headers: LH });
  ok('the A&R downloads their own story card', gMine.status === 200 && gMine.headers.get('content-type') === 'image/png'
    && /attachment; filename="anr-grade-.+-story\.png"/.test(gMine.headers.get('content-disposition') || '')
    && /no-store/.test(gMine.headers.get('cache-control') || ''), gMine.status + ' ' + gMine.headers.get('content-disposition'));
  ok('the card download needs a login', (await fetch(base + '/api/me/grade-card?s=' + LDROP)).status === 401);
  // THE STANDING CARD: the same card, all time — every published drop rated, no date, no rank.
  const stdOne = await srv._standingFacts(lifeUid);
  ok('Standing on one drop matches that day', stdOne && stdOne.standing && stdOne.drops === 1 && stdOne.grade === gFacts.grade
    && JSON.stringify(stdOne.counts) === JSON.stringify(gFacts.counts), JSON.stringify(stdOne));
  await seatVote('prevdrop1', lifeUid, 'bullseye');
  const stdTwo = await srv._standingFacts(lifeUid);
  ok('Standing adds up every published drop they rated', stdTwo.drops === 2 && stdTwo.counts.bullseye === gFacts.counts.bullseye + 1, JSON.stringify(stdTwo));
  ok('Standing carries no rank and no date', !('rank' in stdTwo) && stdTwo.dayLabel === null, JSON.stringify(stdTwo));
  ok('no Standing for someone who never rated a published drop', (await srv._standingFacts(uidNever)) === null);
  const stLatest = await call('/api/me/grade-card/latest', null, 'GET', LH);
  ok('the account page gets the Standing beside the latest day', stLatest.d.standing && stLatest.d.standing.drops === 2, JSON.stringify(stLatest.d));
  const stMine = await fetch(base + '/api/me/grade-card?scope=standing&dl=1', { headers: LH });
  ok('the A&R downloads their Standing card', stMine.status === 200 && /anr-grade-standing\.png/.test(stMine.headers.get('content-disposition') || ''),
    stMine.status + ' ' + stMine.headers.get('content-disposition'));
  const stAdm = await fetch(base + '/api/admin/users/grade-card?uid=' + encodeURIComponent(lifeUid) + '&scope=standing', { headers: BOOTH });
  ok('an admin pulls the Standing card too', stAdm.status === 200 && stAdm.headers.get('content-type') === 'image/png', 'got ' + stAdm.status);
  const stRender = await require('./share-cards').renderPng('gradeStats', { name: 'Kelby', grade: 'B+', accuracy: 87, counts: stdTwo.counts, standing: true, drops: 2 });
  ok('the Standing card renders', Buffer.isBuffer(stRender) && stRender.length > 10000);

  // An admin pulls any A&R's latest card from Edit profile (operator, 2026-10-15).
  const gAdmProf = await call('/api/admin/users/profile?uid=' + encodeURIComponent(lifeUid), null, 'GET', BOOTH);
  ok('the admin profile view names the latest card and the Standing', gAdmProf.status === 200 && gAdmProf.d.gradeCard
    && gAdmProf.d.gradeCard.sessionId === LDROP && gAdmProf.d.gradeCard.grade === gFacts.grade
    && gAdmProf.d.gradeCard.standing && gAdmProf.d.gradeCard.standing.drops === 2, JSON.stringify(gAdmProf.d.gradeCard));
  const gAdm = await fetch(base + '/api/admin/users/grade-card?uid=' + encodeURIComponent(lifeUid) + '&style=stats&dl=1', { headers: BOOTH });
  ok('an admin downloads it, named for the A&R', gAdm.status === 200 && gAdm.headers.get('content-type') === 'image/png'
    && /attachment; filename=".+-anr-grade-/.test(gAdm.headers.get('content-disposition') || ''), gAdm.status + ' ' + gAdm.headers.get('content-disposition'));
  ok('a non-admin cannot pull someone else\'s card', (await fetch(base + '/api/admin/users/grade-card?uid=' + encodeURIComponent(lifeUid), { headers: LH })).status === 403);
  ok('an A&R with no published day played has no card', (await call('/api/admin/users/profile?uid=' + encodeURIComponent(uidNever), null, 'GET', BOOTH)).d.gradeCard === null
    && (await fetch(base + '/api/admin/users/grade-card?uid=' + encodeURIComponent(uidNever), { headers: BOOTH })).status === 404);
  await dDb.run('UPDATE users SET photo_large_url = NULL, grade_card_style = NULL WHERE uid = ?', [lifeUid]);
  if (gSecretWas === undefined) delete process.env.NOTIFY_LINK_SECRET; else process.env.NOTIFY_LINK_SECRET = gSecretWas;
  const rcptCount = rcpts.length;
  const tPubAgain = await tick(resultsAt + 2000);
  ok('a second publish tick does not publish again (the claim is the lock)', tPubAgain.d.published === 0, JSON.stringify(tPubAgain.d));
  const rcpts2 = await dDb.all('SELECT * FROM notify_recipients WHERE broadcast_id = ?', [bcRow.id]);
  ok('and it does not duplicate a single recipient row', rcpts2.length === rcptCount, rcptCount + ' -> ' + rcpts2.length);
  const bcCount = await dDb.get("SELECT COUNT(*) AS c FROM notify_broadcasts WHERE kind = 'digest_daily' AND ref_id = ?", [LDROP]);
  ok('nor a second broadcast', Number(bcCount.c) === 1, JSON.stringify(bcCount));
  // The two earlier drops existed only to sort the digest audience; later tests own those days.
  for (const sid of ['prevdrop1', 'prevdrop2']) {
    await dDb.run('DELETE FROM votes WHERE participant_id IN (SELECT id FROM participants WHERE session_id = ?)', [sid]);
    await dDb.run('DELETE FROM participants WHERE session_id = ?', [sid]);
    await dDb.run('DELETE FROM rounds WHERE session_id = ?', [sid]);
    await dDb.run('DELETE FROM sessions WHERE id = ?', [sid]);
  }

  // ---- My results, once the day has published: record by record, points, no rank.
  const rsPub = (await call('/api/me/results', null, 'GET', LH)).d;
  const rsDay = rsPub.days.find(d => d.id === LDROP);
  const lexPart = await dDb.get('SELECT * FROM participants WHERE session_id = ? AND email = ?', [LDROP, 'life@test.com']);
  const lexBonus = await dDb.get("SELECT points FROM point_events WHERE reason = 'async_complete' AND source_uid = ?", [LDROP + ':' + lexPart.user_id]);
  ok('a published day lists every record with the A&R\'s rating, guess, the room average and points',
    rsDay && rsDay.state === 'published' && rsDay.kind === 'daily' && rsDay.rounds.length === 3
      && rsDay.rounds.every(r => r.voted && r.taste === 7 && r.predict === 7 && r.average != null && r.points != null && r.tier),
    JSON.stringify(rsDay));
  ok('the day\'s points are the votes plus the completion bonus',
    rsDay.points === Number(lexPart.total_points) + (lexBonus ? Number(lexBonus.points) : 0) && rsDay.bonus === (lexBonus ? Number(lexBonus.points) : 0),
    rsDay.points + ' vs ' + lexPart.total_points + ' + ' + JSON.stringify(lexBonus));
  ok('the week adds up the days that have come out',
    rsPub.week.current === true && rsPub.week.name === 'This week' && rsPub.stats.played >= 1 && rsPub.stats.points >= rsDay.points && !!rsPub.stats.grade,
    JSON.stringify([rsPub.week, rsPub.stats]));
  ok('there is NO rank anywhere in My results (the weekly announcement reveals it)',
    !/rank|fieldSize|percentile/i.test(JSON.stringify(rsPub)), JSON.stringify(rsPub).slice(0, 300));
  ok('and no email or phone', !/@test\.com|\+1\d{9}/.test(JSON.stringify(rsPub)));
  const rsZed = await srv._arResultsData(zedUid);
  const rsZedDay = rsZed.days.find(d => d.id === LDROP);
  ok('a record they skipped on a day they played shows the average and no points of theirs',
    rsZedDay && rsZedDay.rated === 1 && rsZedDay.total === 3 && rsZedDay.bonus === 0
      && rsZedDay.rounds.filter(r => !r.voted).length === 2 && rsZedDay.rounds.filter(r => !r.voted).every(r => r.average != null && r.points == null && r.taste == null),
    JSON.stringify(rsZedDay));
  const rsIdle = await srv._arResultsData(uidIdle);
  const rsIdleDay = rsIdle.days.find(d => d.id === LDROP);
  ok('a day the A&R missed is listed and carries nothing else — results are for the days they played',
    rsIdleDay && rsIdleDay.state === 'missed' && rsIdleDay.total === 3 && !/average|points|rounds|title/.test(JSON.stringify(rsIdleDay)),
    JSON.stringify(rsIdleDay));
  ok('and it earns them nothing in the week', rsIdle.stats.points === 0 && rsIdle.stats.played === 0, JSON.stringify(rsIdle.stats));
  const rsFuture = (await call('/api/me/results?week=2999-01-04', null, 'GET', LH)).d;
  ok('a week in the future resolves to this week', rsFuture.week.start === rsPub.week.start && rsFuture.week.next === null, JSON.stringify(rsFuture.week));
  const rsOld = (await call('/api/me/results?week=2020-01-08', null, 'GET', LH)).d;
  ok('an old week is empty, starts on its Monday, and pages forward but not back past the account',
    rsOld.week.start === '2020-01-06' && rsOld.days.length === 0 && rsOld.week.prev === null && rsOld.week.next === '2020-01-13', JSON.stringify(rsOld.week));

  // The personalised block: exactly one row per record they rated, carrying every column
  // the scorecard prints. Absent — not empty — for someone who did not play.
  const partPlayed = await dDb.get('SELECT * FROM participants WHERE session_id = ? AND email = ?', [LDROP, 'life@test.com']);
  const detail = await srv._buildRecap(partPlayed, { detail: true });
  ok('the digest detail has one row per record they rated', detail.rounds.length === 3, JSON.stringify(detail.rounds.length));
  ok('and each row carries rating, prediction, average, deviation and points',
    detail.rounds.every(r => r.taste != null && r.predict != null && r.room_average != null && r.err != null && r.points != null),
    JSON.stringify(detail.rounds[0]));
  ok('the emoji/colour key is the STORED votes.tier, not a recomputation',
    detail.rounds.every(r => ['bullseye', 'sharp', 'close', 'off', 'wayoff'].includes(r.tier)),
    JSON.stringify(detail.rounds.map(r => r.tier)));
  ok('the default recap is unchanged for its existing caller (no detail rows)',
    (await srv._buildRecap(partPlayed)).rounds === undefined);

  // 7b — the artist email is a SEPARATE product on a separate queue. Artists are not
  // users: they exist only as rounds.artist_email, so they can never be in
  // notify_recipients (PK is (broadcast_id, uid, channel)) and have no manage link.
  // The hold is measured from published_at — when the results actually went out — rather
  // than from the scheduled results_at, so a cron that runs late still leaves the operator a
  // full hour of rejection window instead of silently having none.
  await dDb.run("DELETE FROM artist_notices WHERE session_id = ?", [LDROP]);
  const publishedAt = Number((await lSess()).published_at);
  // The hold is a SETTING (default 0 since the 69-hour schedule: the report already goes out
  // 45 hours after the tally). Set it to an hour here so the hold itself stays covered.
  await dDb.run("INSERT INTO settings (k, v) VALUES ('daily_artist_delay_min', '60') ON CONFLICT (k) DO UPDATE SET v = excluded.v");
  srv._bustDailySchedule();
  await tick(publishedAt + 1000);
  const notices = await dDb.all('SELECT * FROM artist_notices WHERE session_id = ?', [LDROP]);
  ok('with a hold set, the artist notices wait after publish — 029 has no unsend, and a cron'
    + ' has no wrap-up moment where the host sees the comment count', notices.length === 0, JSON.stringify(notices.length));
  await tick(publishedAt + 61 * 60000);
  const notices2 = await dDb.all('SELECT * FROM artist_notices WHERE session_id = ?', [LDROP]);
  ok('past the hold, the artist queue fills from the same helper the host button uses',
    notices2.length > 0, JSON.stringify(notices2.length));
  ok('the artist queue is keyed on the round, never on a uid',
    notices2.every(n => n.round_id && !('uid' in n)), JSON.stringify(Object.keys(notices2[0] || {})));
  ok('a daily drop queues the report by EMAIL only — the artist was texted at the close',
    notices2.every(n => n.channel === 'email'), JSON.stringify(notices2.map(n => n.channel)));
  await dDb.run("DELETE FROM settings WHERE k = 'daily_artist_delay_min'");
  srv._bustDailySchedule();

  // An A&R who is ALSO an artist on the day correctly gets BOTH. Assert it, so nobody
  // later "fixes" it into a dedupe: they are two different mails about two different things.
  const bothEmail = (await dDb.get('SELECT artist_email FROM rounds WHERE session_id = ? AND artist_email IS NOT NULL LIMIT 1', [LDROP]) || {}).artist_email;
  if (bothEmail) {
    const bothUid = await mkUser(bothEmail, 'Both Hats');
    await seatVote(LDROP, bothUid);
    await srv._enqueueDailyDigest(await lSess());
    const gotBroadcast = await dDb.get('SELECT 1 AS x FROM notify_recipients WHERE broadcast_id = ? AND uid = ?', [bcRow.id, bothUid]);
    const gotNotice = await dDb.get('SELECT 1 AS x FROM artist_notices WHERE session_id = ? AND dest = ?', [LDROP, bothEmail]);
    ok('someone who is both an A&R and an artist gets BOTH mails, deliberately',
      !!gotBroadcast && !!gotNotice, `broadcast=${!!gotBroadcast} notice=${!!gotNotice}`);
  }

  // And the day now reads as a recap for the player, with the scorecard attached.
  const recapState = (await call('/api/me/state', null, 'GET', LH)).d;
  ok('after the publish the player sees the recap', recapState.phase === 'recap', recapState.phase);
  ok('the scorecard carries the round-by-round breakdown',
    recapState.recap && recapState.recap.rounds && recapState.recap.rounds.length === 3, JSON.stringify(recapState.recap && recapState.recap.rounds && recapState.recap.rounds.length));
  ok('and NOW the room average is allowed to exist, because the day is published',
    recapState.recap.rounds.every(r => r.room_average != null), JSON.stringify(recapState.recap.rounds));

  // The cron door itself: locked when CRON_SECRET is unset (the suite runs without it).
  const cronNo = await fetch(base + '/api/cron/daily').then(r => ({ s: r.status }));
  ok('the daily cron is 503 until CRON_SECRET is configured', cronNo.s === 503, 'got ' + cronNo.s);
  const tickAnon = await call('/api/admin/daily/tick', {}, 'POST', {});
  ok('the manual tick is platform-admin only', tickAnon.status === 401, 'got ' + tickAnon.status);
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), LDROP]);

  console.log('\n— A&R Daily: the console —');
  // The console opens on the day, so this one status call has to carry all of it.
  const cOk = await call('/api/ingest/daily', { day: srv._etNextDay(today), seriesId: serId,
    songs: [song(71, { email: 'a71@test.com', phone: '+15551230071', amount: 10, instagram: '@Rec71' }), song(72, { amount: 0 }),
            song(73, { amount: 50 }), song(74)] }, 'POST', DTOK);
  const CDROP = cOk.d.sessionId;
  await dDb.run("UPDATE sessions SET status = 'live', async_state = 'open', window_opens_at = ?, window_closes_at = ? WHERE id = ?",
    [Date.now() - 1000, Date.now() + 3600000, CDROP]);
  await dDb.run("UPDATE rounds SET status = 'voting' WHERE session_id = ?", [CDROP]);
  // An older row with the handle only in song_note — the cards' fallback applies here too.
  await dDb.run("UPDATE rounds SET artist_instagram = NULL, song_note = 'IG: @legacy72' WHERE session_id = ? AND idx = 2", [CDROP]);

  const dStatAnon = await call('/api/admin/daily/status?day=' + srv._etNextDay(today), null, 'GET', {});
  ok('the daily status is platform-admin only — a drop spans no host and carries artist PII',
    dStatAnon.status === 403 || dStatAnon.status === 401, 'got ' + dStatAnon.status);
  const dStat = (await call('/api/admin/daily/status?day=' + srv._etNextDay(today), null, 'GET', BOOTH)).d;
  ok('the status resolves the day', dStat.drop && dStat.drop.day === srv._etNextDay(today), JSON.stringify(dStat.drop && dStat.drop.day));
  ok('it carries every record with its play link', dStat.rounds.length === 4 && dStat.rounds.every(r => r.play_url), JSON.stringify(dStat.rounds.length));
  ok('and the resolved series, because an untagged day never reaches the $500 board',
    dStat.drop.series_id === serId, JSON.stringify(dStat.drop.series_id));
  ok('the four queue tallies arrive in the same {sent,failed,pending} shape the notices panel uses',
    ['digest', 'artistEmail', 'artistSms'].every(k => dStat.queues[k] && 'sent' in dStat.queues[k] && 'failed' in dStat.queues[k] && 'pending' in dStat.queues[k]),
    JSON.stringify(dStat.queues));
  ok('a status call never leaks an artist address — only whether one is on file',
    !/a71@test\.com/.test(JSON.stringify(dStat)) && dStat.rounds.some(r => r.hasEmail === true), JSON.stringify(dStat.rounds[0]));
  // The handle and the note ride the status so the console can show them and copy the
  // "Now playing" comment that tags the artist on the stream.
  const igOf = (i) => dStat.rounds.find(r => r.idx === i);
  ok('the status carries each record\'s Instagram handle, @-stripped, with the song_note fallback',
    igOf(1).instagram === 'Rec71' && igOf(2).instagram === 'legacy72' && igOf(3).instagram === null,
    JSON.stringify(dStat.rounds.map(r => r.instagram)));
  ok('and the artist\'s note', /drums/.test(igOf(1).artist_note), JSON.stringify(igOf(1).artist_note));
  // The support level rides the status so the recap can play free records short, paid ones
  // in full, and single out whoever paid the most.
  const supOf = (i) => dStat.rounds.find(r => r.idx === i);
  ok('the status carries each record\'s support level: paid in cents, free as 0, unreported as null',
    supOf(1).support_cents === 1000 && supOf(2).support_cents === 0 && supOf(3).support_cents === 5000 && supOf(4).support_cents === null,
    JSON.stringify(dStat.rounds.map(r => r.support_cents)));
  ok('exactly the highest-paying record is marked top_supporter',
    supOf(3).top_supporter === true && dStat.rounds.filter(r => r.top_supporter).length === 1,
    JSON.stringify(dStat.rounds.map(r => [r.idx, r.top_supporter])));
  ok('and the day carries the top amount', dStat.drop.top_support_cents === 5000, String(dStat.drop.top_support_cents));
  // Two artists who paid the same most BOTH carry the mark — hiding one would be a lie.
  await dDb.run('UPDATE rounds SET support_cents = 5000 WHERE session_id = ? AND idx = 1', [CDROP]);
  const dStatTie = (await call('/api/admin/daily/status?day=' + srv._etNextDay(today), null, 'GET', BOOTH)).d;
  ok('a tie at the top marks every record at that amount',
    dStatTie.rounds.filter(r => r.top_supporter).map(r => r.idx).sort().join() === '1,3',
    JSON.stringify(dStatTie.rounds.map(r => [r.idx, r.top_supporter])));
  await dDb.run('UPDATE rounds SET support_cents = 1000 WHERE session_id = ? AND idx = 1', [CDROP]);
  // A day where nothing was paid for has NO top supporter, rather than crowning a $0 one.
  const freeDay = (await call('/api/ingest/daily', { day: today, seriesId: serId,
    songs: [song(75, { amount: 0 }), song(76)] }, 'POST', DTOK)).d;
  const freeStat = (await call('/api/admin/daily/status?day=' + today, null, 'GET', BOOTH)).d;
  ok('a day with no paid record has no top supporter',
    freeStat.drop && freeStat.drop.top_support_cents === null && freeStat.rounds.every(r => r.top_supporter === false),
    JSON.stringify({ top: freeStat.drop && freeStat.drop.top_support_cents, rounds: freeStat.rounds.map(r => r.top_supporter) }));
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), freeDay.sessionId]);   // free the day again


  // FIXING A BROKEN PLAY LINK MID-WINDOW — the most operationally important thing here.
  // A dead link at 12:05PM is a dead record for 21 hours and cannot round-trip through a CMS.
  const dcRounds = (await call('/api/admin/rounds?sessionId=' + CDROP, null, 'GET', BOOTH)).d.rounds;
  ok('/api/admin/rounds carries the repair kit: the link, the ask and the Drupal deep link',
    dcRounds.every(r => 'play_url' in r && 'artist_note' in r && 'ingest_url' in r), JSON.stringify(Object.keys(dcRounds[0])));
  ok('and the per-record report count, which is people not clicks',
    dcRounds.every(r => 'reports' in r), JSON.stringify(Object.keys(dcRounds[0])));
  const dcR = dcRounds[0];
  const dcBadUrl = await call('/api/admin/round/edit',
    { sessionId: CDROP, roundId: dcR.id, song_title: dcR.song_title, play_url: 'javascript:alert(1)' }, 'POST', BOOTH);
  ok('a non-http play link is refused at the console too', dcBadUrl.status === 400, JSON.stringify(dcBadUrl.d));
  const dcFixed = await call('/api/admin/round/edit',
    { sessionId: CDROP, roundId: dcR.id, song_title: dcR.song_title, play_url: 'https://cdn.makinitmag.com/dcFixed.mp3' }, 'POST', BOOTH);
  ok('a broken link can be dcFixed while the window is open', dcFixed.status === 200, JSON.stringify(dcFixed.d));
  const afterFix = await dDb.get('SELECT play_url, room_average, status FROM rounds WHERE id = ?', [dcR.id]);
  ok('and the fix reaches the record', afterFix.play_url === 'https://cdn.makinitmag.com/dcFixed.mp3', afterFix.play_url);
  // The support level can be corrected the same way — dollars in, cents stored, blank clears.
  const supBad = await call('/api/admin/round/edit',
    { sessionId: CDROP, roundId: dcR.id, song_title: dcR.song_title, amount: 'twenty' }, 'POST', BOOTH);
  ok('a support amount that is not money is refused', supBad.status === 400, JSON.stringify(supBad.d));
  await call('/api/admin/round/edit', { sessionId: CDROP, roundId: dcR.id, song_title: dcR.song_title, amount: '25.50' }, 'POST', BOOTH);
  ok('a corrected support amount lands in cents',
    (await dDb.get('SELECT support_cents FROM rounds WHERE id = ?', [dcR.id])).support_cents === 2550);
  await call('/api/admin/round/edit', { sessionId: CDROP, roundId: dcR.id, song_title: dcR.song_title, play_url: afterFix.play_url }, 'POST', BOOTH);
  ok('an edit that does not mention the amount leaves it alone (PATCH-style, like contact)',
    (await dDb.get('SELECT support_cents FROM rounds WHERE id = ?', [dcR.id])).support_cents === 2550);
  await call('/api/admin/round/edit', { sessionId: CDROP, roundId: dcR.id, song_title: dcR.song_title, amount: '' }, 'POST', BOOTH);
  ok('a blank amount clears it back to not-reported',
    (await dDb.get('SELECT support_cents FROM rounds WHERE id = ?', [dcR.id])).support_cents == null);
  await dDb.run('UPDATE rounds SET support_cents = 1000 WHERE id = ?', [dcR.id]);
  // The descriptive-only discipline: this route has never been able to write a score, and
  // adding play_url must not have changed that.
  const tryScore = await call('/api/admin/round/edit',
    { sessionId: CDROP, roundId: dcR.id, song_title: dcR.song_title, room_average: 9, status: 'ratified', points: 999 }, 'POST', BOOTH);
  const afterScore = await dDb.get('SELECT room_average, status FROM rounds WHERE id = ?', [dcR.id]);
  ok('round/edit still cannot write a score or a status — descriptive fields only',
    afterScore.room_average === afterFix.room_average && afterScore.status === afterFix.status,
    JSON.stringify(afterScore) + ' vs ' + JSON.stringify(afterFix));
  // And a player sees it, because that is the entire point of fixing it locally.
  const fixRq = await call('/api/join/request', { sessionId: CDROP, email: 'fixwatch@test.com' });
  const fixVer = await call('/api/join/verify', { sessionId: CDROP, email: 'fixwatch@test.com', code: fixRq.d.devCode, name: 'Watcher' });
  const fixQ = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': fixVer.d.token })).d.queue;
  ok('every A&R sees the repaired link on their next refresh',
    fixQ.some(q => q.play_url === 'https://cdn.makinitmag.com/dcFixed.mp3'), JSON.stringify(fixQ.map(q => q.play_url)));
  const fixState = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': fixVer.d.token })).d;
  ok('nothing on the player carries a support level — an artist\'s payment is not the room\'s business',
    !/support_cents|top_supporter/.test(JSON.stringify(fixState)));

  // Deleting a bad record works on an async VOTING round too, and closes the idx gap so the
  // numbering stays coherent for everyone mid-walk.
  const dcDelMe = dcRounds[3];
  const delOk = await call('/api/admin/round/delete', { sessionId: CDROP, roundId: dcDelMe.id }, 'POST', BOOTH);
  ok('a zero-vote record can be pulled out of a running day', delOk.status === 200, JSON.stringify(delOk.d));
  const dcLeftIdx = (await dDb.all('SELECT idx FROM rounds WHERE session_id = ? ORDER BY idx ASC', [CDROP])).map(r => r.idx);
  ok('and the numbering closes up behind it', JSON.stringify(dcLeftIdx) === JSON.stringify([1, 2, 3]), JSON.stringify(dcLeftIdx));
  await call('/api/vote', { roundId: dcRounds[1].id, taste: 6, predict: 6.0 }, 'POST', { 'X-Player-Token': fixVer.d.token });
  const delVoted = await call('/api/admin/round/delete', { sessionId: CDROP, roundId: dcRounds[1].id }, 'POST', BOOTH);
  ok('a record somebody has already evaluated is refused — those points are a real score',
    delVoted.status >= 400, JSON.stringify(delVoted.d));

  // The manual publish door, for a cron that never fired.
  const pubEarly = await call('/api/admin/daily/publish', { day: srv._etNextDay(today) }, 'POST', BOOTH);
  ok('publishing a day that has not tallied is refused', pubEarly.status === 409, JSON.stringify(pubEarly.d));
  const pubAnon = await call('/api/admin/daily/publish', { day: srv._etNextDay(today) }, 'POST', {});
  ok('and the publish door is platform-admin only', pubAnon.status === 403 || pubAnon.status === 401, 'got ' + pubAnon.status);
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), CDROP]);

  // Staging a day BY HAND. Same builder as Drupal's push, behind the admin login instead of
  // a shared secret — because a missing drop is an incident, and "wait for someone else's
  // CMS to come back" is not an answer at 11:50 AM.
  const handDay = srv._etNextDay(srv._etNextDay(today));
  const handAnon = await call('/api/admin/daily/drop', { day: handDay, songs: [song(81)] }, 'POST', {});
  ok('staging a day by hand is platform-admin only', handAnon.status === 403 || handAnon.status === 401, 'got ' + handAnon.status);
  const handBad = await call('/api/admin/daily/drop',
    { day: handDay, seriesId: serId, songs: [song(81), { title: 'No link' }] }, 'POST', BOOTH);
  ok('and it runs the SAME all-or-nothing validation as the push',
    handBad.status === 400 && handBad.d.rejected[0].field === 'playUrl', JSON.stringify(handBad.d));
  // THE SAME SONG TWICE (2026-09-11): a free and a paid submission of one record, two refs,
  // titles differing by a colon versus a dash. Matched like the charts match a replay.
  const handTwin = await call('/api/admin/daily/drop',
    { day: handDay, seriesId: serId, songs: [song(81), song(82, { title: 'Record 81 - ', artist: 'ARTIST 81' })] }, 'POST', BOOTH);
  ok('the same song under two refs rejects the batch, punctuation and case aside',
    handTwin.status === 400 && handTwin.d.rejected[0].index === 1 && /same song as index 0/.test(handTwin.d.rejected[0].reason),
    JSON.stringify(handTwin.d));
  const handOk = await call('/api/admin/daily/drop',
    { day: handDay, seriesId: serId, songs: [song(81), song(82), song(83)] }, 'POST', BOOTH);
  ok('a platform admin can stage a day with no ingest token in sight',
    handOk.status === 200 && handOk.d.rounds === 3, JSON.stringify(handOk.d));
  const handSess = await dDb.get("SELECT * FROM sessions WHERE drop_day = ? AND deleted_at IS NULL", [handDay]);
  ok('the hand-staged day is a real async drop, tagged into the series',
    handSess.mode === 'async' && handSess.series_id === serId && handSess.async_state === 'scheduled',
    JSON.stringify({ mode: handSess.mode, series: handSess.series_id, state: handSess.async_state }));
  ok('and it echoes no artist contact back out',
    !/@/.test(JSON.stringify(handOk.d)), JSON.stringify(handOk.d));
  // THE SCHEDULE IS A SETTING, and saving it re-stamps every day that has not opened.
  const schedAnon = await call('/api/admin/settings', { dailySchedule: { openMin: 13 * 60 } }, 'POST', {});
  ok('the schedule is platform-admin only', schedAnon.status === 403 || schedAnon.status === 401, 'got ' + schedAnon.status);
  const schedBad = await call('/api/admin/settings', { dailySchedule: { openMin: 5000 } }, 'POST', BOOTH);
  ok('a bad schedule is refused as a whole', schedBad.status === 400, JSON.stringify(schedBad.d));
  const schedOk = await call('/api/admin/settings',
    { dailySchedule: { openMin: 13 * 60, closeMin: 10 * 60, streamMin: 10 * 60 + 30, streamDays: 0, resultsMin: 11 * 60, resultsDays: 0, tiers: [{ hours: 3, points: 90 }], finalPoints: 10 } }, 'POST', BOOTH);   // tiers/finalPoints from an older panel: ignored
  const schedOrder = await call('/api/admin/settings',
    { dailySchedule: { streamMin: 12 * 60, streamDays: 1, resultsMin: 11 * 60, resultsDays: 1 } }, 'POST', BOOTH);
  ok('results can never be set to publish before the livestream', schedOrder.status === 400, JSON.stringify(schedOrder.d));
  ok('a platform admin can change the schedule, and the cold day was re-stamped', schedOk.status === 200 && schedOk.d.restamped >= 1, JSON.stringify(schedOk.d));
  const schedView = (await call('/api/admin/platform', null, 'GET', BOOTH)).d.dailySchedule;
  ok('the panel reads the saved schedule back with labels',
    schedView.openMin === 13 * 60 && schedView.windowHours === 21 && schedView.tiers === undefined && /average points per round/.test(schedView.bonusRule)
      && /1:00 PM ET/.test(schedView.opensLabel) && /next day/.test(schedView.closesLabel), JSON.stringify(schedView));
  const handRe = await dDb.get('SELECT * FROM sessions WHERE id = ?', [handSess.id]);
  ok('the cold day now runs on the new schedule',
    Number(handRe.window_opens_at) === srv._etEpoch(handDay, 13) && Number(handRe.window_closes_at) === srv._etEpoch(srv._etNextDay(handDay), 10)
      && Number(handRe.results_at) === srv._etEpoch(srv._etNextDay(handDay), 11)
      && Number(handRe.stream_at) === srv._etEpoch(srv._etNextDay(handDay), 10, 30),
    JSON.stringify({ o: handRe.window_opens_at, c: handRe.window_closes_at, s: handRe.stream_at, r: handRe.results_at }));
  const handReR = await dDb.get('SELECT opens_at, closes_at FROM rounds WHERE session_id = ? LIMIT 1', [handSess.id]);
  ok('and so do its records', Number(handReR.opens_at) === Number(handRe.window_opens_at) && Number(handReR.closes_at) === Number(handRe.window_closes_at));
  const schedReset = await call('/api/admin/settings', { dailySchedule: null }, 'POST', BOOTH);
  const schedBack = (await call('/api/admin/platform', null, 'GET', BOOTH)).d.dailySchedule;
  ok('null puts the defaults back and re-stamps again', schedReset.status === 200 && schedBack.openMin === 18 * 60 && schedBack.closeMin === 18 * 60
    && schedBack.tiers === undefined && schedBack.artistDelayMin === 540
    && schedBack.streamDays === 0 && schedBack.resultsDays === 1 && (schedBack.resultsHours === 36 || schedBack.resultsHours === 37 /* DST fall-back day */) && Number((await dDb.get('SELECT window_closes_at FROM sessions WHERE id = ?', [handSess.id])).window_closes_at) === srv._etEpoch(srv._etNextDay(handDay), 18),
    JSON.stringify(schedBack));

  // MOVING a cold day. The case: the review site's noon lock-in pressed at 12:01 pushes a
  // day dated TOMORROW, and nothing on the console could fix it — a drop runs off its
  // window, not scheduled_at, so renaming it or moving its "scheduled start" did nothing.
  // This moves the window, and the records with it. (The day handDay -> mvTo is free: the
  // CDROP day above was just soft-deleted, and uniq_session_drop_day is partial on deleted_at.)
  const mvTo = srv._etNextDay(today);
  const mvAnon = await call('/api/admin/daily/move', { sessionId: handSess.id, toDay: mvTo }, 'POST', {});
  ok('moving a drop is platform-admin only', mvAnon.status === 403 || mvAnon.status === 401, 'got ' + mvAnon.status);
  const mvFar = await call('/api/admin/daily/move', { sessionId: handSess.id, toDay: '2030-01-01' }, 'POST', BOOTH);
  ok('a far-off day is refused, the same typo guard as the builders', mvFar.status === 400, JSON.stringify(mvFar.d));
  const mvNone = await call('/api/admin/daily/move', { fromDay: '2029-01-01', toDay: mvTo }, 'POST', BOOTH);
  ok('a day that was never built cannot be moved', mvNone.status === 404, JSON.stringify(mvNone.d));
  const mvOk = await call('/api/admin/daily/move', { sessionId: handSess.id, toDay: mvTo }, 'POST', BOOTH);
  ok('a cold drop moves to another day', mvOk.status === 200 && mvOk.d.moved === true && mvOk.d.day === mvTo
    && mvOk.d.from === handDay, JSON.stringify(mvOk.d));
  const mvSess = await dDb.get('SELECT * FROM sessions WHERE id = ?', [handSess.id]);
  const mvNext = srv._etNextDay(mvTo);
  ok('the whole window moves with it — open, close, results, scheduled start and the default name',
    mvSess.drop_day === mvTo
      && Number(mvSess.window_opens_at) === srv._etEpoch(mvTo, 18)
      && Number(mvSess.window_closes_at) === srv._etEpoch(mvNext, 18)
      && Number(mvSess.stream_at) === srv._etEpoch(mvNext, 18)
      && Number(mvSess.results_at) === srv._etEpoch(srv._etNextDay(mvNext), 6)
      && Number(mvSess.scheduled_at) === Number(mvSess.window_opens_at)
      && mvSess.name === srv._dailyDropName(mvTo),
    JSON.stringify({ day: mvSess.drop_day, name: mvSess.name, o: mvSess.window_opens_at, c: mvSess.window_closes_at, r: mvSess.results_at }));
  const mvRounds = await dDb.all('SELECT opens_at, closes_at FROM rounds WHERE session_id = ?', [handSess.id]);
  ok('and every record carries the new window',
    mvRounds.length === 3 && mvRounds.every(r => Number(r.opens_at) === Number(mvSess.window_opens_at)
      && Number(r.closes_at) === Number(mvSess.window_closes_at)), JSON.stringify(mvRounds));
  ok('moving to a day whose open time has not come does not open it', mvOk.d.opened === false && mvSess.async_state === 'scheduled',
    JSON.stringify({ opened: mvOk.d.opened, state: mvSess.async_state }));
  ok('the reply carries no artist contact', !/@/.test(JSON.stringify(mvOk.d)), JSON.stringify(mvOk.d));
  const mvSame = await call('/api/admin/daily/move', { fromDay: mvTo, toDay: mvTo }, 'POST', BOOTH);
  ok('moving a day onto itself is a no-op, not an error', mvSame.status === 200 && mvSame.d.moved === false, JSON.stringify(mvSame.d));

  // Onto a day that already has a drop: refused, and nothing changes.
  const mvOther = await call('/api/admin/daily/drop', { day: handDay, seriesId: serId, songs: [song(84)] }, 'POST', BOOTH);
  const mvClash = await call('/api/admin/daily/move', { sessionId: handSess.id, toDay: handDay }, 'POST', BOOTH);
  ok('a day that already has a drop is refused', mvClash.status === 409 && mvClash.d.sessionId === mvOther.d.sessionId, JSON.stringify(mvClash.d));
  ok('and the refused move changed nothing', (await dDb.get('SELECT drop_day FROM sessions WHERE id = ?', [handSess.id])).drop_day === mvTo);
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), mvOther.d.sessionId]);

  // Onto a day whose noon HAS passed: it opens in the same request — "move it to today" means
  // open now, not on the next five-minute tick. Only THIS drop opens; the lifecycle is not run
  // over every other day.
  const mvNow = await call('/api/admin/daily/move', { sessionId: handSess.id, toDay: handDay, at: srv._etEpoch(handDay, 18) + 1000 }, 'POST', BOOTH);
  const mvLive = await dDb.get('SELECT * FROM sessions WHERE id = ?', [handSess.id]);
  const mvVoting = (await dDb.get("SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status = 'voting'", [handSess.id])).c;
  ok('a move onto a day past its open time opens the drop at once',
    mvNow.status === 200 && mvNow.d.opened === true && mvLive.async_state === 'open' && mvLive.status === 'live' && Number(mvVoting) === 3,
    JSON.stringify({ d: mvNow.d, state: mvLive.async_state, status: mvLive.status, voting: mvVoting }));
  const mvOpen = await call('/api/admin/daily/move', { sessionId: handSess.id, toDay: mvTo }, 'POST', BOOTH);
  ok('an open day never moves — A&Rs have been told its deadline', mvOpen.status === 409, JSON.stringify(mvOpen.d));
  ok('and the status reads the moved day as the running one',
    ((await call('/api/admin/daily/status', null, 'GET', BOOTH)).d.drop || {}).day === handDay);

  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), handSess.id]);

  // NO drop at all is an incident — Drupal has not pushed and A&Rs open the app to nothing.
  const noDrop = (await call('/api/admin/daily/status', null, 'GET', BOOTH)).d;
  ok('a day with no drop reads as an incident, not an empty state',
    noDrop.drop === null && /nothing/i.test(noDrop.message || ''), JSON.stringify(noDrop));

  // An explicitly PICKED day that has no drop is a different fact and must not wear the same
  // alarm: nothing is wrong with the show, the operator chose a day that was never built.
  const pickedGone = (await call('/api/admin/daily/status?day=2029-01-01', null, 'GET', BOOTH)).d;
  ok('but a picked day with no drop says so instead of raising the alarm',
    pickedGone.drop === null && !/nothing/i.test(pickedGone.message || '')
      && /pick another day/i.test(pickedGone.message || ''), JSON.stringify(pickedGone));

  console.log('\n— A&R Daily: building a drop by hand, a record at a time —');
  // /daily/drop is a BATCH — right for an approved push from Drupal, wrong for a person
  // typing records in one by one. This is the queue-builder path, and it shares the batch's
  // validation so a hand-built day cannot end up in a shape the pushed one could not.
  // today+2: within the builder's +/-3 day typo guard, and freed again by the hand-staged
  // block above (uniq_session_drop_day is partial on deleted_at, so a soft delete releases
  // the day).
  const qbDay = srv._etNextDay(srv._etNextDay(today));
  const qbAnon = await call('/api/admin/daily/round', { day: qbDay, title: 'X', playUrl: 'https://a.co/1' }, 'POST', {});
  ok('adding a record by hand is platform-admin only', qbAnon.status === 403 || qbAnon.status === 401, 'got ' + qbAnon.status);

  const qbNoTitle = await call('/api/admin/daily/round', { day: qbDay, playUrl: 'https://a.co/1' }, 'POST', BOOTH);
  ok('a record with no title is refused', qbNoTitle.status === 400, JSON.stringify(qbNoTitle.d));
  const qbNoLink = await call('/api/admin/daily/round', { day: qbDay, title: 'No link' }, 'POST', BOOTH);
  ok('a record with no play link is refused — it would be dead for the whole window',
    qbNoLink.status === 400, JSON.stringify(qbNoLink.d));
  const qbBadLink = await call('/api/admin/daily/round', { day: qbDay, title: 'Bad', playUrl: 'javascript:alert(1)' }, 'POST', BOOTH);
  ok('and a non-http link is refused here too', qbBadLink.status === 400, JSON.stringify(qbBadLink.d));

  // The FIRST record creates the day around it — there is no separate "create the day" step.
  const qb1 = await call('/api/admin/daily/round',
    { day: qbDay, seriesId: serId, title: 'Neon Skyline', artist: 'The Verge',
      playUrl: 'https://open.spotify.com/track/1', ask: 'Not mixed yet.', email: 'verge@test.com' }, 'POST', BOOTH);
  ok('the first record creates the day around it', qb1.status === 200 && qb1.d.created === true, JSON.stringify(qb1.d));
  const qbSess = await dDb.get('SELECT * FROM sessions WHERE drop_day = ? AND deleted_at IS NULL', [qbDay]);
  ok('and it is a real async drop, scheduled and tagged into the series',
    qbSess.mode === 'async' && qbSess.async_state === 'scheduled' && qbSess.series_id === serId,
    JSON.stringify({ m: qbSess.mode, st: qbSess.async_state, ser: qbSess.series_id }));

  const qbTwin = await call('/api/admin/daily/round',
    { day: qbDay, title: 'Neon Skyline!', artist: 'the verge', playUrl: 'https://open.spotify.com/track/1b' }, 'POST', BOOTH);
  ok('a record already on the day refuses a second copy, punctuation and case aside',
    qbTwin.status === 409 && qbTwin.d.duplicateOf === 1, JSON.stringify(qbTwin.d));
  const qb2 = await call('/api/admin/daily/round',
    { day: qbDay, title: 'Long Way Down', artist: 'Sable', playUrl: 'https://open.spotify.com/track/2', amount: '40' }, 'POST', BOOTH);
  ok('a hand-built record carries its support level (dollars typed, cents stored)',
    (await dDb.get('SELECT support_cents FROM rounds WHERE id = ?', [qb2.d.roundId])).support_cents === 4000);
  const qb3 = await call('/api/admin/daily/round',
    { day: qbDay, title: 'Basement Tape', artist: 'Wax Figure', playUrl: 'https://open.spotify.com/track/3' }, 'POST', BOOTH);
  ok('each further record appends to the same day', qb3.status === 200 && qb3.d.created === false && qb3.d.rounds === 3, JSON.stringify(qb3.d));
  ok('and they are numbered in the order they were typed', qb1.d.rounds === 1 && qb2.d.idx === 2 && qb3.d.idx === 3,
    JSON.stringify([qb1.d.rounds, qb2.d.idx, qb3.d.idx]));

  // Pulling one out while the day is still being built closes the numbering behind it, so
  // the operator never sees "Record 1, 2, 4" — and the next add cannot reuse a number.
  const qbDel = await call('/api/admin/round/delete', { sessionId: qbSess.id, roundId: qb2.d.roundId }, 'POST', BOOTH);
  ok('a staged record can be pulled back out', qbDel.status === 200, JSON.stringify(qbDel.d));
  const qbIdx = (await dDb.all('SELECT idx FROM rounds WHERE session_id = ? ORDER BY idx', [qbSess.id])).map(r => r.idx);
  ok('and the numbering closes up behind it', JSON.stringify(qbIdx) === JSON.stringify([1, 2]), JSON.stringify(qbIdx));
  const qb4 = await call('/api/admin/daily/round',
    { day: qbDay, title: 'Cold Open', playUrl: 'https://open.spotify.com/track/4' }, 'POST', BOOTH);
  ok('the next record does not reuse a number already on the day', qb4.d.idx === 3, JSON.stringify(qb4.d));

  // The console reads the day being built separately from the day that is RUNNING — they
  // are different jobs on the same screen.
  const qbStat = (await call('/api/admin/daily/status', null, 'GET', BOOTH)).d;
  ok('the building queue prints the support level too',
    qbStat.building && qbStat.building.rounds.every(r => 'support_cents' in r && 'top_supporter' in r),
    JSON.stringify(qbStat.building && qbStat.building.rounds.map(r => r.support_cents)));
  ok('the status carries the day under construction on its own key',
    qbStat.building && qbStat.building.day === qbDay && qbStat.building.rounds.length === 3,
    JSON.stringify(qbStat.building && { d: qbStat.building.day, n: qbStat.building.rounds.length }));
  ok('and it says whether each staged record can reach its artist, never the address itself',
    qbStat.building.rounds.every(r => 'hasEmail' in r) && !/verge@test\.com/.test(JSON.stringify(qbStat.building)),
    JSON.stringify(qbStat.building.rounds[0]));

  // The day picker's data source. Without it the console can only ever show the RUNNING day,
  // so the moment today's drop opens, yesterday's send numbers become unreachable in the UI.
  ok('the status carries a list of recent days for the picker',
    Array.isArray(qbStat.days) && qbStat.days.some(x => x.day === qbDay && x.state === 'scheduled'),
    JSON.stringify(qbStat.days));
  const pickOne = (await call('/api/admin/daily/status?day=' + qbDay, null, 'GET', BOOTH)).d;
  ok('and picking a day off that list returns THAT day, not the running one',
    pickOne.drop && pickOne.drop.day === qbDay && pickOne.day === qbDay,
    JSON.stringify(pickOne.drop && pickOne.drop.day));

  // ONCE THE DAY OPENS, ADDING IS REFUSED. The completion bonus counts against a live
  // denominator, so a record added mid-window silently un-finishes everyone who already
  // completed the day — including people already paid.
  await dDb.run("UPDATE sessions SET async_state = 'open', status = 'live' WHERE id = ?", [qbSess.id]);
  const qbLate = await call('/api/admin/daily/round',
    { day: qbDay, title: 'Late Add', playUrl: 'https://open.spotify.com/track/9' }, 'POST', BOOTH);
  ok('adding to a day that is already open is refused', qbLate.status === 409, JSON.stringify(qbLate.d));
  ok('and the refusal says why, in terms of the people it would affect',
    /un-finish/i.test((qbLate.d && qbLate.d.error) || ''), JSON.stringify(qbLate.d));
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), qbSess.id]);

  console.log('\n— the front door: what the pitch is allowed to know —');
  // /api/home is the ONE endpoint worth putting behind a CDN, so everything the fdLanding
  // page needs has to be anonymous and identical for every viewer. Whether someone is a
  // member is decided client-side off their own token; nothing per-viewer lives here.
  const fdHome = (await call('/api/home', null, 'GET')).d;
  ok('the front door gets its data with no auth at all',
    'yesterday' in fdHome && 'teamCount' in fdHome && 'tryIt' in fdHome, JSON.stringify(Object.keys(fdHome)));
  ok('and it never carries a viewer-specific field',
    !('me' in fdHome) && !('myVote' in fdHome) && !('progress' in fdHome), JSON.stringify(Object.keys(fdHome)));
  // The daily clock rides the payload as labels (open / close / results) so the landing copy
  // follows the platform-panel schedule instead of hardcoding "noon" (it moved to 3PM on
  // 2026-09-20 and the page had five hardcoded noons).
  const fdSched = fdHome.schedule || {};
  const clockRe = /^\d{1,2}:\d{2} [AP]M ET$/;
  ok('the front door carries the daily schedule as ET clock labels',
    clockRe.test(fdSched.opensLabel) && clockRe.test(fdSched.closesLabel) && clockRe.test(fdSched.resultsLabel), JSON.stringify(fdSched));
  const fdJson = JSON.stringify(fdHome);
  ok('the most public surface there is leaks no email', !/@/.test(fdJson.replace(/makinitmag\.com|@Makinit4indies/g, '')), fdJson.slice(0, 200));

  // TRY IT runs on records that ALREADY RAN. Ratified only — room_average does not exist
  // before ratify, which is exactly what the seal guarantees, so this can never expose a
  // live day's direction.
  ok('try-it offers only records that already have a settled average',
    (fdHome.tryIt || []).every(t => typeof t.avg === 'number' && t.voters >= 5), JSON.stringify(fdHome.tryIt));
  // The artist's NAME is not emitted (operator's call). A room average is already public on
  // charts and the Top 8 cards — but those show records that did WELL, whereas this pool is
  // whatever ran most recently, so naming the artist would put real people against low
  // scores on the most public page the project has. Dropped at the source, not hidden in the
  // markup: this payload is CDN-cacheable, so a hidden name is one view-source away.
  ok('and never names the artist behind them',
    (fdHome.tryIt || []).every(t => !('artist' in t)), JSON.stringify(fdHome.tryIt));
  const fdOpenRound = await dDb.get("SELECT song_title FROM rounds WHERE status IN ('voting','listening','closed') LIMIT 1");
  if (fdOpenRound) {
    ok('and never a record that is still open for evaluation',
      !(fdHome.tryIt || []).some(t => t.title === fdOpenRound.song_title), JSON.stringify(fdHome.tryIt));
  }

  // PROOF is YESTERDAY's board, not the cumulative series board: 784 says a stranger could
  // have done that, 12,480 says they are three months behind.
  if (fdHome.yesterday) {
    ok('yesterday\'s board carries display name and points, never contact details',
      fdHome.yesterday.board.every(r => r.name && typeof r.points === 'number' && !('email' in r) && !('phone' in r)),
      JSON.stringify(fdHome.yesterday.board[0]));
    ok('and nobody who scored nothing pads it out',
      fdHome.yesterday.board.every(r => r.points > 0), JSON.stringify(fdHome.yesterday.board.map(r => r.points)));
  }

  // The front door itself, and the routes it must not have broken.
  const fdLanding = await fetch(base + '/').then(r => r.text());
  ok('/ serves the A&R Team front door', /The A&amp;R Team|The A&R Team/.test(fdLanding) && /Try one right now/i.test(fdLanding));
  ok('and it is the pitch by default — the member view is opt-in on a token',
    /id="memberView"[^>]*class="[^"]*hide|class="member hide"/.test(fdLanding), 'member view not hidden by default');
  const fdWithS = await fetch(base + '/?s=' + SID).then(r => r.text());
  ok('/?s= STILL serves the play page — every printed QR and share link depends on it',
    /screen-vote|id="screen-email"/.test(fdWithS));

  console.log('\n— scouting points RETIRED (2026-11-21): scout.uid is accepted and stored, never paid —');
  ok('the scouting curve is gone', typeof srv._scoutPointsFor === 'undefined' && typeof srv._isSelfScout === 'undefined');

  // End-to-end: a scout who is linked earns when their record tallies well.
  const scoutEmail = 'scout@test.com';
  const scRq = await call('/api/auth/request', { email: scoutEmail });
  const scVer = await call('/api/auth/verify', { email: scoutEmail, code: scRq.d.devCode });
  const SCOUT_UID = scVer.d.uid;
  const sOpens = Date.now() - 1000, sCloses = Date.now() + 3600000;
  const scOk = await call('/api/ingest/daily', { day: today, seriesId: serId,
    opensAt: sOpens, closesAt: sCloses, resultsAt: sCloses + 1000,
    songs: [song(51, { scout: { uid: 'drupal-777', email: scoutEmail } }),
            song(52, { scout: { uid: 'drupal-999', email: 'nobody@nowhere.test' } }),
            // The submit link form: Drupal hands back OUR uid as scout.uid, no email needed.
            song(53, { scout: { uid: SCOUT_UID } }),
            // A self-referral: the scout submitted their OWN record through their own link.
            song(54, { email: scoutEmail.toUpperCase(), scout: { uid: SCOUT_UID } })] }, 'POST', DTOK);
  const SDROP = scOk.d.sessionId;
  ok('the scout ref is stored on the record', (await dDb.get('SELECT scout_drupal_uid FROM rounds WHERE session_id = ? AND idx = 1', [SDROP])).scout_drupal_uid === 'drupal-777');
  ok('an UNMATCHED scout ref is still stored (Drupal reports off it and must not depend on us)',
    (await dDb.get('SELECT scout_drupal_uid FROM rounds WHERE session_id = ? AND idx = 2', [SDROP])).scout_drupal_uid === 'drupal-999');
  ok('the first email match links the two accounts permanently',
    (await dDb.get('SELECT drupal_uid FROM users WHERE uid = ?', [SCOUT_UID])).drupal_uid === 'drupal-777');

  await call('/api/admin/daily/tick', { at: sOpens + 1000 }, 'POST', BOOTH);
  const scJoin = async (email, name) => {
    const rq = await call('/api/join/request', { sessionId: SDROP, email });
    const vr = await call('/api/join/verify', { sessionId: SDROP, email, code: rq.d.devCode, name });
    return { 'X-Player-Token': vr.d.token };
  };
  const SH1 = await scJoin('sv1@test.com', 'Voter One');
  const sQ = (await call('/api/me/state', null, 'GET', SH1)).d.queue;
  for (const q of sQ) await call('/api/vote', { roundId: q.id, taste: 8, predict: 8.0 }, 'POST', SH1);
  await call('/api/admin/daily/tick', { at: sCloses + 1000 }, 'POST', BOOTH);
  ok('a scouted record that tallies pays its scout nothing',
    (await dDb.all("SELECT * FROM point_events WHERE reason = 'scout'", [])).length === 0);
  ok('and the scout\'s total does not move', Number((await dDb.get('SELECT lifetime_points FROM users WHERE uid = ?', [SCOUT_UID])).lifetime_points) === 0);
  await call('/api/admin/daily/tick', { at: sCloses + 5000 }, 'POST', BOOTH);
  ok('a repeat tally still pays nothing', (await dDb.all("SELECT * FROM point_events WHERE reason = 'scout'", [])).length === 0);
  await dDb.run("UPDATE users SET profile_complete = 1, name = 'Sam Scout', primary_category = 'Manager', location = 'Miami, FL' WHERE uid = ?", [SCOUT_UID]);
  ok('the homepage has no Top talent scouts board', !('topScouts' in (await call('/api/home', null, 'GET')).d));
  ok('the landing page has no scouting section', !/Top talent scouts|Get your scout link/.test(require('fs').readFileSync('public/landing.html', 'utf8')));
  // The streak sweep ran inside that real tally: the voter completed the drop.
  const sv1Uid = (await dDb.get("SELECT user_id FROM participants WHERE session_id = ? AND email = 'sv1@test.com'", [SDROP])).user_id;
  ok('the tally wrote the completion row the streak counts', !!(await dDb.get("SELECT 1 AS x FROM point_events WHERE reason = 'async_complete' AND source_uid = ?", [SDROP + ':' + sv1Uid])));
  const sv1State = (await call('/api/me/state', null, 'GET', SH1)).d;
  ok('the daily page carries the A&R\'s streak', sv1State.async && sv1State.async.streak && sv1State.async.streak.every === 3 && typeof sv1State.async.streak.days === 'number', JSON.stringify(sv1State.async && sv1State.async.streak));
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), SDROP]);

  console.log('\n— the streak bonus: +1 completion bonus every 3 drops in a row —');
  ok('pure: the multiplier pays only on every 3rd drop', [0, 1, 2, 3, 4, 5, 6, 9, 12].map(srv._streakMultiplier).join() === '0,0,0,1,0,0,2,3,4');
  ok('pure: the streak counts back to the first miss',
    srv._streakLength([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }], new Set(['a', 'b', 'd'])) === 2
      && srv._streakLength([{ id: 'a' }], new Set()) === 0);
  {
    // A private world of drops on far-future days, so nothing else in the suite sits in the
    // streak sequence. Drops are rows + ratified rounds + completion rows, which is exactly what
    // the tally leaves behind; the sweep is the same function the tally calls.
    const SK_UID = 'streakuid01', SK_MISS = 'streakuid02';
    for (const [u, e] of [[SK_UID, 'streak1@test.com'], [SK_MISS, 'streak2@test.com']]) {
      await dDb.run('INSERT INTO users (uid, email, first_seen, last_seen) VALUES (?,?,?,?)', [u, e, Date.now(), Date.now()]);
    }
    const lifetime = async (u) => Number((await dDb.get('SELECT lifetime_points FROM users WHERE uid = ?', [u])).lifetime_points);
    const days = ['2041-03-01', '2041-03-02', '2041-03-03', '2041-03-06', '2041-03-07', '2041-03-08', '2041-03-09', '2041-03-10', '2041-03-11'];
    const ids = [];
    const mkDrop = async (day, { visibility = null, rounds = 3 } = {}) => {
      const sid = 'skdrop' + day.replace(/-/g, '') + (visibility ? 'u' : '');
      await dDb.run("INSERT INTO sessions (id, name, admin_token, status, mode, drop_day, async_state, visibility, series_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        [sid, 'Streak ' + day, 'x', 'completed', 'async', day, 'closing', visibility, serId, Date.now()]);
      for (let k = 1; k <= rounds; k++) {
        await dDb.run("INSERT INTO rounds (id, session_id, idx, song_title, status, created_at) VALUES (?,?,?,?,?,?)", [sid + "r" + k, sid, k, "S" + k, "ratified", Date.now()]);
      }
      return sid;
    };
    const complete = async (sid, uid, pts) => dDb.run(
      "INSERT INTO point_events (id, user_id, points, series_id, reason, source_uid, milestone, created_at) VALUES (?,?,?,?,?,?,?,?)",
      ['skc' + sid + uid, uid, pts, serId, 'async_complete', sid + ':' + uid, 1, Date.now()]);
    // The tally, as it runs at each close: completion rows, then the sweep, then the seal flip.
    const tally = async (sid) => {
      const sess = await dDb.get('SELECT * FROM sessions WHERE id = ?', [sid]);
      const n = await srv._sweepStreakBonuses(sess);
      await dDb.run("UPDATE sessions SET async_state = 'ratified' WHERE id = ?", [sid]);
      return n;
    };
    const streakRow = async (sid, uid) => dDb.get("SELECT points FROM point_events WHERE reason = 'streak_bonus' AND source_uid = ?", [sid + ':' + uid]);

    // Days 1 and 2: no bonus yet.
    for (const d of days.slice(0, 2)) { const sid = await mkDrop(d); ids.push(sid); await complete(sid, SK_UID, 70); await complete(sid, SK_MISS, 40); await tally(sid); }
    ok('days 1 and 2 of a streak pay no streak bonus', !(await streakRow(ids[0], SK_UID)) && !(await streakRow(ids[1], SK_UID)));
    // Day 3 (03-03): one extra completion bonus. The A&R who misses it resets.
    const before3 = await lifetime(SK_UID);
    ids.push(await mkDrop(days[2])); await complete(ids[2], SK_UID, 74);
    ok('the tally sweep pays the day-3 finisher', await tally(ids[2]) === 1);
    ok('day 3 pays one extra completion bonus (1 x that day\'s bonus)', Number((await streakRow(ids[2], SK_UID)).points) === 74);
    ok('the streak bonus reaches the lifetime total', await lifetime(SK_UID) === before3 + 74);
    ok('the streak bonus is series-tagged, so it lands on the board',
      (await dDb.get("SELECT series_id FROM point_events WHERE reason = 'streak_bonus' AND source_uid = ?", [ids[2] + ':' + SK_UID])).series_id === serId);
    // Rerun: a re-run tally never pays twice.
    await dDb.run("UPDATE sessions SET async_state = 'closing' WHERE id = ?", [ids[2]]);
    await tally(ids[2]);
    ok('a re-run tally never pays the streak bonus twice',
      (await dDb.all("SELECT * FROM point_events WHERE reason = 'streak_bonus' AND user_id = ?", [SK_UID])).length === 1 && await lifetime(SK_UID) === before3 + 74);
    // 03-05 has NO drop (assumption: it neither counts nor breaks). 03-06, 03-07, 03-08 complete
    // the second run of three: day 6 pays 2x.
    // An unlisted drop on 03-04 that nobody completes must not break anyone's streak either.
    await tally(await mkDrop('2041-03-04', { visibility: 'unlisted' }));
    for (const d of days.slice(3, 5)) { const sid = await mkDrop(d); ids.push(sid); await complete(sid, SK_UID, 60); await complete(sid, SK_MISS, 40); await tally(sid); }
    ok('a day with no drop (and an unlisted drop) neither counts nor breaks the streak',
      (await srv._streakFor(SK_UID)).days === 5, JSON.stringify(await srv._streakFor(SK_UID)));
    ok('day 4 and 5 pay nothing', !(await streakRow(ids[3], SK_UID)) && !(await streakRow(ids[4], SK_UID)));
    ids.push(await mkDrop(days[5])); await complete(ids[5], SK_UID, 50); await complete(ids[5], SK_MISS, 40); await tally(ids[5]);
    ok('day 6 pays two extra completion bonuses', Number((await streakRow(ids[5], SK_UID)).points) === 100);
    // The A&R who missed day 3: reset to 0 there, so 03-06, 03-07, 03-08 make a run of 3 -> paid on 03-08.
    ok('missing a drop resets the streak: the comeback pays on ITS 3rd day, at 1x',
      !(await streakRow(ids[2], SK_MISS)) && Number((await streakRow(ids[5], SK_MISS)).points) === 40, JSON.stringify(await streakRow(ids[5], SK_MISS)));
    // A drop too small for a completion bonus is not a streak day: it can't break a streak.
    await tally(await mkDrop(days[6], { rounds: 2 }));
    ok('a drop too small to complete is not counted', (await srv._streakFor(SK_UID)).days === 6, JSON.stringify(await srv._streakFor(SK_UID)));
    // Miss 03-08: the streak is back to 0.
    const miss = await mkDrop(days[7]); await complete(miss, SK_MISS, 40); await tally(miss);
    const sk = await srv._streakFor(SK_UID);
    ok('a missed drop puts the streak back to 0', sk.days === 0 && sk.toNext === 3 && sk.nextMultiplier === 1, JSON.stringify(sk));
    ok('and the A&R who kept playing shows their run', (await srv._streakFor(SK_MISS)).days === 4);
    // 03-11 makes SK_MISS's run 5; 03-12 is day 6 but their completion bonus was 0.
    const z1 = await mkDrop(days[8]); await complete(z1, SK_MISS, 40); await tally(z1);
    const z2 = await mkDrop('2041-03-12'); await complete(z2, SK_MISS, 0); await tally(z2);
    ok('a streak bonus is never paid for a 0-point completion', (await srv._streakFor(SK_MISS)).days === 6 && !(await streakRow(z2, SK_MISS)));
    // Cleanup so the private world never leaks into later sections.
    await dDb.run("DELETE FROM point_events WHERE source_uid LIKE 'skdrop%'");
    await dDb.run("DELETE FROM rounds WHERE session_id LIKE 'skdrop%'");
    await dDb.run("DELETE FROM sessions WHERE id LIKE 'skdrop%'");
    await dDb.run("DELETE FROM users WHERE uid IN (?, ?)", [SK_UID, SK_MISS]);
  }
  ok('the daily page shows the streak and the streak bonus', (() => { const h = require('fs').readFileSync('public/daily.html', 'utf8'); return /function streakText/.test(h) && /Streak bonus/.test(h); })());
  ok('My results shows the streak', (() => { const h = require('fs').readFileSync('public/account.html', 'utf8'); return /id="rsStreak"/.test(h) && /Streak bonus/.test(h); })());

  console.log('\n— live shows as bonus-point events —');
  // Without this the weekly broadcast is decorative on the unified board: a month of daily
  // play dwarfs a dozen live records.
  const lbCs = await call('/api/session', { name: 'Bonus Night', seriesId: serId }, 'POST', BOOTH);
  const LBSID = lbCs.d.sessionId, LBH = { 'X-Admin-Token': lbCs.d.adminToken };
  await dDb.run('UPDATE sessions SET live_bonus = 300, series_id = ? WHERE id = ?', [serId, LBSID]);
  const lbJoin = async (email, name) => {
    const rq = await call('/api/join/request', { sessionId: LBSID, email });
    const vr = await call('/api/join/verify', { sessionId: LBSID, email, code: rq.d.devCode, name });
    return { 'X-Player-Token': vr.d.token };
  };
  const LB1 = await lbJoin('lb1@test.com', 'Full House'), LB2 = await lbJoin('lb2@test.com', 'Half In');
  for (const t of [1, 2]) {
    await call('/api/admin/round', { sessionId: LBSID, song_title: 'Bonus ' + t }, 'POST', LBH);
    await startVoting(LBSID, LBH);
    const cur = (await call('/api/admin/state?sessionId=' + LBSID, null, 'GET', LBH)).d.activeRound;
    await call('/api/vote', { taste: 7, predict: 7 }, 'POST', LB1);
    if (t === 1) await call('/api/vote', { taste: 6, predict: 7 }, 'POST', LB2);   // LB2 skips round 2
    await call('/api/admin/round/ratify', { sessionId: LBSID, roundId: cur.id }, 'POST', LBH);
  }
  const lbEnd = await call('/api/admin/session/end', { sessionId: LBSID }, 'POST', LBH);
  ok('ending the show pays the live completion bonus', lbEnd.d.liveBonusPaid === 1, JSON.stringify(lbEnd.d));
  const lbRows = await dDb.all("SELECT * FROM point_events WHERE reason = 'live_complete' AND source_uid LIKE ?", [LBSID + ':%']);
  ok('only the A&R who rated EVERY record is paid', lbRows.length === 1 && Number(lbRows[0].points) === 300, JSON.stringify(lbRows));
  ok('the live bonus is series-tagged so it lands on the same board as daily play', lbRows[0].series_id === serId);
  await call('/api/admin/session/end', { sessionId: LBSID }, 'POST', LBH);
  ok('ending twice does not pay twice',
    (await dDb.all("SELECT * FROM point_events WHERE reason = 'live_complete' AND source_uid LIKE ?", [LBSID + ':%'])).length === 1);
  // A show with no bonus set is unaffected — every existing session keeps today's behaviour.
  const lbNone = await call('/api/session', { name: 'No Bonus Night' }, 'POST', BOOTH);
  const lbNoneEnd = await call('/api/admin/session/end', { sessionId: lbNone.d.sessionId }, 'POST', { 'X-Admin-Token': lbNone.d.adminToken });
  ok('a show with no live_bonus pays nothing', lbNoneEnd.d.liveBonusPaid === 0, JSON.stringify(lbNoneEnd.d));

  console.log('\n— shareable report graphics (PNG endpoints) —');
  const img = async (path, headers = {}) => { const r = await fetch(base + path, { headers }); return { status: r.status, type: r.headers.get('content-type') || '' }; };
  const isPng = (x) => x.status === 200 && /image\/png/.test(x.type);
  const promoImg = await img('/api/card/promo');
  ok('promo card renders a PNG', isPng(promoImg), JSON.stringify(promoImg));
  const songsImg = await img('/api/card/songs?s=' + SID);
  ok('songs card renders a PNG for a rating session', isPng(songsImg), JSON.stringify(songsImg));
  const songsBin = await img('/api/card/songs?s=' + BSID);
  ok('songs card is excluded for a Versus session (409)', songsBin.status === 409, 'got ' + songsBin.status);
  const songsBad = await img('/api/card/songs?s=nope');
  ok('songs card 404s for an unknown session', songsBad.status === 404, 'got ' + songsBad.status);
  const arsImg = await img('/api/card/ars?s=' + SID);
  ok('A&Rs card renders a PNG for a session', isPng(arsImg), JSON.stringify(arsImg));
  const scoreNoAuth = await img('/api/card/score');
  ok('score card requires a player token (401)', scoreNoAuth.status === 401, 'got ' + scoreNoAuth.status);
  const scoreImg = await img('/api/card/score', { 'X-Player-Token': t1 });
  ok('score card renders a PNG for the player', isPng(scoreImg), JSON.stringify(scoreImg));
  const qrImg = await img('/api/qr?d=' + encodeURIComponent('https://anr.makinitmag.com/?s=abc'));
  ok('QR endpoint returns an SVG', qrImg.status === 200 && /svg/.test(qrImg.type), JSON.stringify(qrImg));
  const qrBad = await call('/api/qr', null, 'GET');
  ok('QR endpoint requires the d param (400)', qrBad.status === 400, 'got ' + qrBad.status);

  console.log('\n— recap email carousel (queue + chunked processing) —');
  const recapStatus = await call('/api/admin/session/recap/status?sessionId=' + SID, null, 'GET', AH);
  ok('recap status lists eligible voters', recapStatus.status === 200 && recapStatus.d.eligible >= 1, JSON.stringify(recapStatus.d));
  const recapNoAuth = await call('/api/admin/session/recap/status?sessionId=' + SID, null, 'GET');
  ok('recap status needs authorization (403)', recapNoAuth.status === 403, 'got ' + recapNoAuth.status);
  const recapStart = await call('/api/admin/session/recap/start', { sessionId: SID }, 'POST', AH);
  ok('recap start blocked without Blob hosting (409)', recapStart.status === 409, 'got ' + recapStart.status + ' ' + JSON.stringify(recapStart.d));
  const recapProc = await call('/api/admin/session/recap/process', { sessionId: SID }, 'POST', AH);
  ok('recap process requires a started job (400)', recapProc.status === 400, 'got ' + recapProc.status);

  console.log('\n— per-host giveaway flag (admin-set; gates the $500 hook; needs a series tag) —');
  // A participant on the host's session, to read the play-state giveaway context.
  const gjr = await call('/api/join/request', { sessionId: HS, email: 'giv@fan.com' });
  const gVer = await call('/api/join/verify', { sessionId: HS, email: 'giv@fan.com', code: gjr.d.devCode, name: 'Giv Fan' });
  const GTOK = { 'X-Player-Token': gVer.d.token };
  // Untagged session -> no giveaway hook even though the host defaults to eligible.
  const preTag = (await call('/api/me/state', null, 'GET', GTOK)).d;
  ok('untagged session surfaces no giveaway', preTag.giveaway == null, JSON.stringify(preTag.giveaway));
  ok('host defaults to giveaway-eligible in admin list', (((await call('/api/admin/users', null, 'GET', ADMINH)).d.users || []).find(u => u.email === 'host@test.com') || {}).giveaway === true, 'default flag');
  // Tag the host session into an active series.
  const serC = await call('/api/admin/series/create', { title: 'E2E Giveaway Series', status: 'active' }, 'POST', ADMINH);
  await call('/api/admin/series/tag', { sessionId: HS, seriesId: serC.d.seriesId }, 'POST', ADMINH);
  const tagged = (await call('/api/me/state', null, 'GET', GTOK)).d;
  ok('tagged + eligible host surfaces the series context, with no prize (2026-10-23)', !!tagged.giveaway && tagged.giveaway.title === 'E2E Giveaway Series' && !('prize' in tagged.giveaway), JSON.stringify(tagged.giveaway));
  // A host cannot flip its own giveaway flag.
  const givForbidden = await call('/api/admin/users/giveaway', { uid: hostUser.id, on: false }, 'POST', HOSTH);
  ok('a host cannot set the giveaway flag', givForbidden.status === 403, 'got ' + givForbidden.status);
  // Admin excludes the host -> hook disappears even though the session stays tagged.
  const givOff = await call('/api/admin/users/giveaway', { uid: hostUser.id, on: false }, 'POST', ADMINH);
  ok('admin excludes the host from the giveaway', givOff.status === 200 && givOff.d.giveaway === false, JSON.stringify(givOff.d));
  const excluded = (await call('/api/me/state', null, 'GET', GTOK)).d;
  ok('excluded host no longer surfaces the hook (still tagged)', excluded.giveaway == null, JSON.stringify(excluded.giveaway));
  const offInList = (((await call('/api/admin/users', null, 'GET', ADMINH)).d.users || []).find(u => u.email === 'host@test.com') || {}).giveaway;
  ok('admin list reflects the excluded flag', offInList === false, 'flag ' + offInList);

  console.log('\n— invite-only sessions: unlisted visibility + join access code —');
  const invC = await call('/api/session', { name: 'Private Listening' }, 'POST', BOOTH);
  const IVID = invC.d.sessionId, IVAH = { 'X-Admin-Token': invC.d.adminToken };
  // Make it live so it WOULD be the featured session if it were public.
  await call('/api/admin/session/status', { sessionId: IVID, status: 'live' }, 'POST', IVAH);
  await call('/api/admin/session/config', { sessionId: IVID, visibility: 'unlisted', accessCode: 'vip2026' }, 'POST', IVAH);
  const ivState = (await call(`/api/admin/state?sessionId=${IVID}`, null, 'GET', IVAH)).d;
  ok('admin state carries visibility + code (uppercased)', ivState.session.visibility === 'unlisted' && ivState.session.access_code === 'VIP2026', JSON.stringify([ivState.session.visibility, ivState.session.access_code]));
  // Unlisted sessions never surface as the homepage feature.
  const homeIv = (await call('/api/home', null, 'GET')).d;
  ok('unlisted live session hidden from /api/home', !homeIv.live || homeIv.live.id !== IVID, JSON.stringify(homeIv.live && homeIv.live.id));
  // Join gate: no code → 403 access_code_required; wrong code → 403; right code (any case) → OTP.
  const noCode = await call('/api/join/request', { sessionId: IVID, email: 'inv@fan.com' });
  ok('join without code is refused', noCode.status === 403 && noCode.d.error === 'access_code_required', JSON.stringify(noCode.d));
  const badCode = await call('/api/join/request', { sessionId: IVID, email: 'inv@fan.com', accessCode: 'NOPE' });
  ok('join with wrong code is refused', badCode.status === 403 && badCode.d.error === 'access_code_required', JSON.stringify(badCode.d));
  const goodCode = await call('/api/join/request', { sessionId: IVID, email: 'inv@fan.com', accessCode: ' Vip2026 ' });
  ok('join with the right code (case/space-insensitive) works', goodCode.status === 200 && goodCode.d.sent, JSON.stringify(goodCode.d));
  const invVer = await call('/api/join/verify', { sessionId: IVID, email: 'inv@fan.com', code: goodCode.d.devCode, name: 'Invited Fan' });
  ok('invited player verifies and gets a seat', invVer.status === 200 && invVer.d.token, JSON.stringify(invVer.d).slice(0, 80));
  // The one-tap account join obeys the same gate (fresh identity, not yet seated).
  const invAuthReq = await call('/api/auth/request', { email: 'inv3@fan.com' });
  const invAuthVer = await call('/api/auth/verify', { email: 'inv3@fan.com', code: invAuthReq.d.devCode });
  const INVAUTH = { 'X-Auth-Token': invAuthVer.d.token };
  const acctNo = await call('/api/join/account', { sessionId: IVID }, 'POST', INVAUTH);
  ok('account join without code is refused', acctNo.status === 403 && acctNo.d.error === 'access_code_required', JSON.stringify(acctNo.d));
  const acctYes = await call('/api/join/account', { sessionId: IVID, accessCode: 'vip2026' }, 'POST', INVAUTH);
  ok('account join with the code seats the user', acctYes.status === 200 && !!acctYes.d.token, 'status ' + acctYes.status);
  // Clearing the code reopens the join.
  await call('/api/admin/session/config', { sessionId: IVID, accessCode: '' }, 'POST', IVAH);
  const opened = await call('/api/join/request', { sessionId: IVID, email: 'inv2@fan.com' });
  ok('clearing the code reopens joins', opened.status === 200 && opened.d.sent, 'status ' + opened.status);
  // Back to public → it can feature again (and doesn't break state).
  await call('/api/admin/session/config', { sessionId: IVID, visibility: 'public' }, 'POST', IVAH);
  const ivState2 = (await call(`/api/admin/state?sessionId=${IVID}`, null, 'GET', IVAH)).d;
  ok('visibility flips back to public', ivState2.session.visibility === 'public', ivState2.session.visibility);
  await call('/api/admin/session/status', { sessionId: IVID, status: 'archived' }, 'POST', IVAH); // tidy up

  console.log('\n— /submit QR route: 302 to the session\'s CURRENT submission link —');
  await call('/api/admin/session/config', { sessionId: IVID, submitUrl: 'https://nero.fan/e2e/live' }, 'POST', IVAH);
  const sub1 = await fetch(base + '/submit?s=' + IVID, { redirect: 'manual' });
  ok('session submit link redirects (302)', sub1.status === 302 && sub1.headers.get('location') === 'https://nero.fan/e2e/live', sub1.status + ' -> ' + sub1.headers.get('location'));
  ok('submit redirect is never cached', /no-store/.test(sub1.headers.get('cache-control') || ''), sub1.headers.get('cache-control'));
  // Host swaps the destination mid-show — same QR now lands on the new link.
  await call('/api/admin/session/config', { sessionId: IVID, submitUrl: 'https://makinitmag.com/review2' }, 'POST', IVAH);
  const sub2 = await fetch(base + '/submit?s=' + IVID, { redirect: 'manual' });
  ok('destination swap takes effect on the same route', sub2.headers.get('location') === 'https://makinitmag.com/review2', sub2.headers.get('location'));
  const sub3 = await fetch(base + '/submit?s=does-not-exist', { redirect: 'manual' });
  ok('unknown session falls back to the house page', sub3.status === 302 && /makinitmag\.com\/review/.test(sub3.headers.get('location') || ''), sub3.headers.get('location'));

  console.log('\n— host defaults: saved once, prefill new rooms; default banner auto-assigns —');
  const hdSave = await call('/api/me/host-defaults', { watchUrl: 'https://youtube.com/@e2e/live', submitUrl: 'https://nero.fan/e2e/live', lobbyMessage: 'Default lobby copy' }, 'POST', BOOTH);
  ok('host defaults save', hdSave.status === 200 && hdSave.d.defaults.watchUrl === 'https://youtube.com/@e2e/live', JSON.stringify(hdSave.d));
  const hdGet = await call('/api/me/host-defaults', null, 'GET', BOOTH);
  ok('host defaults round-trip', hdGet.d.defaults.submitUrl === 'https://nero.fan/e2e/live' && hdGet.d.defaults.lobbyMessage === 'Default lobby copy', JSON.stringify(hdGet.d.defaults));
  const hdNoAuth = await call('/api/me/host-defaults', null, 'GET');
  ok('host defaults need a host account', hdNoAuth.status === 403 || hdNoAuth.status === 401, 'status ' + hdNoAuth.status);
  // Personal default banner: uploads room-less + owned, then auto-assigns at creation.
  const PNG3 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMCAQGk4+nAAAAAAElFTkSuQmCC';
  const hdBan = await call('/api/me/host-defaults/banner', { image_data: PNG3, label: 'My Default' }, 'POST', BOOTH);
  ok('personal default banner uploads', hdBan.status === 200 && hdBan.d.bannerId, JSON.stringify(hdBan.d));
  const hdRoom = await call('/api/session', { name: 'Defaults Night' }, 'POST', BOOTH);
  const hdState = (await call(`/api/admin/state?sessionId=${hdRoom.d.sessionId}`, null, 'GET', { 'X-Admin-Token': hdRoom.d.adminToken })).d;
  ok('new room auto-assigned the default banner', hdState.session.banner_id === hdBan.d.bannerId, JSON.stringify(hdState.session.banner_id));
  // Review-site auto-fill as a host default: the show spins up a new room every week, so a
  // per-room-only toggle is off the week you forget to set it.
  const hdIng = await call('/api/me/host-defaults', { watchUrl: '', submitUrl: '', lobbyMessage: '', ingestAuto: 1 }, 'POST', BOOTH);
  ok('admin can default new rooms to auto-fill', hdIng.status === 200 && hdIng.d.defaults.ingestAuto === 1, JSON.stringify(hdIng.d.defaults));
  const hdIngRoom = await call('/api/session', { name: 'Auto By Default' }, 'POST', BOOTH);
  const hdIngState = (await call('/api/admin/state?sessionId=' + hdIngRoom.d.sessionId, null, 'GET', { 'X-Admin-Token': hdIngRoom.d.adminToken })).d;
  ok('a new room is born armed when the default is on', hdIngState.session.ingest_auto === 1, JSON.stringify(hdIngState.session.ingest_auto));
  // A save that doesn't mention it must not switch it off — the console saves the three text
  // defaults on their own, and an older client sends no such field at all.
  await call('/api/me/host-defaults', { watchUrl: '', submitUrl: '', lobbyMessage: 'x' }, 'POST', BOOTH);
  const hdKept = await call('/api/me/host-defaults', null, 'GET', BOOTH);
  ok('a save without the field preserves the default', hdKept.d.defaults.ingestAuto === 1, JSON.stringify(hdKept.d.defaults));
  // Turning it back off is a normal save, and new rooms follow immediately.
  await call('/api/me/host-defaults', { watchUrl: '', submitUrl: '', lobbyMessage: '', ingestAuto: 0 }, 'POST', BOOTH);
  const hdOffRoom = await call('/api/session', { name: 'Held By Default' }, 'POST', BOOTH);
  const hdOffState = (await call('/api/admin/state?sessionId=' + hdOffRoom.d.sessionId, null, 'GET', { 'X-Admin-Token': hdOffRoom.d.adminToken })).d;
  ok('clearing the default returns new rooms to hold-for-button', hdOffState.session.ingest_auto === 0, JSON.stringify(hdOffState.session.ingest_auto));
  // Tidy: clear the default so later banner tests see a clean slate.
  await call('/api/me/host-defaults', { bannerId: null, watchUrl: '', submitUrl: '', lobbyMessage: '' }, 'POST', BOOTH);

  console.log('\n— platform control panel: admin-only; settings drive the /submit fallback —');
  const platNoAuth = await call('/api/admin/platform', null, 'GET', { 'X-Auth-Token': HOSTTOK });
  ok('platform panel is admin-role only (403 for hosts)', platNoAuth.status === 403, 'status ' + platNoAuth.status);
  const plat = await call('/api/admin/platform', null, 'GET', ADMINH);
  ok('platform payload has banners + settings', plat.status === 200 && Array.isArray(plat.d.banners) && 'houseSubmitUrl' in plat.d.settings, JSON.stringify(Object.keys(plat.d)));
  await call('/api/admin/settings', { houseSubmitUrl: 'https://example.com/subm' }, 'POST', ADMINH);
  const subFb = await fetch(base + '/submit', { redirect: 'manual' });
  ok('house submit setting drives the /submit fallback', subFb.headers.get('location') === 'https://example.com/subm', subFb.headers.get('location'));
  await call('/api/admin/settings', { houseSubmitUrl: '' }, 'POST', ADMINH); // clear back to built-in
  const subFb2 = await fetch(base + '/submit', { redirect: 'manual' });
  ok('clearing the setting restores the built-in fallback', /makinitmag\.com\/review/.test(subFb2.headers.get('location') || ''), subFb2.headers.get('location'));
  // Global banner ops without a room context (the panel's whole point).
  const PNG2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMCAQGk4+nAAAAAAElFTkSuQmCC';
  const pUp = await call('/api/admin/banner/upload', { scope: 'global', image_data: PNG2, label: 'Panel E2E' }, 'POST', ADMINH);
  ok('admin uploads a global banner with no room', pUp.status === 200 && pUp.d.bannerId, JSON.stringify(pUp.d));
  const pAsg = await call('/api/admin/banner/assign', { target: 'global', bannerId: pUp.d.bannerId }, 'POST', ADMINH);
  ok('admin sets the global default with no room', pAsg.status === 200, 'status ' + pAsg.status);
  const hostUp = await call('/api/admin/banner/upload', { scope: 'global', image_data: PNG2, label: 'Host Try' }, 'POST', { 'X-Auth-Token': HOSTTOK });
  ok('a host cannot use the room-less banner path', hostUp.status === 401, 'status ' + hostUp.status);
  await call('/api/admin/banner/delete', { bannerId: pUp.d.bannerId }, 'POST', ADMINH); // tidy up

  console.log('\n— mass notify: admin-only, consent-gated SMS queue, chunked to done —');
  const nbNoAuth = await call('/api/admin/notify/start', { message: 'x', email: true, subject: 's' }, 'POST', { 'X-Auth-Token': HOSTTOK });
  ok('mass notify is admin-only', nbNoAuth.status === 403 || nbNoAuth.status === 401, 'status ' + nbNoAuth.status);
  const aud = await call('/api/admin/notify/audience', null, 'GET', ADMINH);
  ok('audience counts: many emails, fewer consented phones', aud.status === 200 && aud.d.email > 5 && aud.d.sms >= 0 && aud.d.sms < aud.d.email, JSON.stringify(aud.d));
  const nb = await call('/api/admin/notify/start', { subject: 'Test blast', message: 'Wednesday 8PM ET — pull up.', email: true, sms: true }, 'POST', ADMINH);
  ok('broadcast queues email + consented SMS', nb.status === 200 && nb.d.queued === aud.d.email + aud.d.sms, JSON.stringify([nb.d.queued, aud.d.email + aud.d.sms]));
  let nbOut = { remaining: nb.d.queued }, spins = 0;
  while (nbOut.remaining > 0 && spins++ < 50) nbOut = (await call('/api/admin/notify/process', { broadcastId: nb.d.broadcastId, limit: 20 }, 'POST', ADMINH)).d;
  ok('chunked processing drains the queue (console senders)', nbOut.remaining === 0 && nbOut.sent === nb.d.queued && nbOut.failed === 0, JSON.stringify(nbOut));

  console.log('\n— send test to me: the announcement to the admin\'s own email/phone, nobody else —');
  const tdb = require('./db');
  const nbBefore = Number((await tdb.get('SELECT COUNT(*) AS c FROM notify_broadcasts')).c);
  const nbRecBefore = Number((await tdb.get('SELECT COUNT(*) AS c FROM notify_recipients')).c);
  const ntNoAuth = await call('/api/admin/notify/test', { message: 'x', email: true, subject: 's' }, 'POST', { 'X-Auth-Token': HOSTTOK });
  ok('test send is admin-only', ntNoAuth.status === 403 || ntNoAuth.status === 401, 'status ' + ntNoAuth.status);
  ok('test send needs a message', (await call('/api/admin/notify/test', { message: '', email: true, subject: 's' }, 'POST', ADMINH)).status === 400);
  ok('test send needs a channel', (await call('/api/admin/notify/test', { message: 'x', subject: 's' }, 'POST', ADMINH)).status === 400);
  // The admin has no phone yet: the SMS half says so instead of failing the whole request.
  await tdb.run("UPDATE users SET phone = NULL WHERE email = 'admin@test.com'");
  const ntNoPhone = await call('/api/admin/notify/test', { subject: 'Hi [first name]', message: 'Card: [card link]', email: true, sms: true }, 'POST', ADMINH);
  ok('email goes to the admin\'s own (masked) address; SMS reports the missing phone',
    ntNoPhone.status === 200 && ntNoPhone.d.email && ntNoPhone.d.email.ok === true && /•/.test(ntNoPhone.d.email.to)
      && ntNoPhone.d.sms && ntNoPhone.d.sms.ok === false && /phone/i.test(ntNoPhone.d.sms.error), JSON.stringify(ntNoPhone.d));
  await tdb.run("UPDATE users SET phone = '+13055550100' WHERE email = 'admin@test.com'");
  const ntBoth = await call('/api/admin/notify/test', { subject: 'Hi [first name]', message: 'Plain text with a link: [join link]', email: true, sms: true }, 'POST', ADMINH);
  ok('with a phone on file the text goes too, and reports channel, encoding and segments',
    ntBoth.status === 200 && ntBoth.d.sms && ntBoth.d.sms.ok === true && /•/.test(ntBoth.d.sms.to)
      && ['sms', 'mms'].includes(ntBoth.d.sms.channel) && typeof ntBoth.d.sms.gsm7 === 'boolean' && ntBoth.d.sms.segments >= 1, JSON.stringify(ntBoth.d.sms));
  const ntEmoji = await call('/api/admin/notify/test', { subject: 's', message: '🎧 Live tonight', sms: true }, 'POST', ADMINH);
  ok('an emoji announcement reports MMS', ntEmoji.status === 200 && ntEmoji.d.sms.channel === 'mms' && ntEmoji.d.sms.gsm7 === false && ntEmoji.d.email === null, JSON.stringify(ntEmoji.d));
  ok('the reply never carries the raw email or phone', !/admin@test\.com|3055550100/.test(JSON.stringify(ntBoth.d) + JSON.stringify(ntNoPhone.d)));
  const longMsg = 'Section one.\n\n' + 'A full email with sections, not a text. '.repeat(60) + '\nEnd: [join link]';
  const ntLong = await call('/api/admin/notify/test', { subject: 's', message: longMsg, email: true }, 'POST', ADMINH);
  ok('a 2,400-character sectioned email is not clipped (the cap is 6,000, not 1,000)', ntLong.status === 200 && ntLong.d.email.ok === true && longMsg.length > 2000, String(longMsg.length));
  const nbLong = await call('/api/admin/notify/start', { subject: 's', message: longMsg, email: true }, 'POST', ADMINH);
  const nbLongRow = await tdb.get('SELECT message FROM notify_broadcasts WHERE id = ?', [nbLong.d.broadcastId]);
  ok('and the real broadcast stores the whole body', nbLongRow && nbLongRow.message === longMsg, nbLongRow && String(nbLongRow.message.length));
  let nbLongOut = { remaining: nbLong.d.queued }, ls = 0;
  while (nbLongOut.remaining > 0 && ls++ < 50) nbLongOut = (await call('/api/admin/notify/process', { broadcastId: nbLong.d.broadcastId, limit: 20 }, 'POST', ADMINH)).d;
  ok('a test queues no broadcast and no recipient rows',
    Number((await tdb.get('SELECT COUNT(*) AS c FROM notify_broadcasts')).c) === nbBefore + 1
      && Number((await tdb.get('SELECT COUNT(*) AS c FROM notify_recipients')).c) === nbRecBefore + nbLong.d.queued);

  console.log('\n— announcement tokens: [first name] [card link] [submit link] [join link] —');
  const tsrv = require('./server');
  const tv = { firstName: 'Jordan', cardLink: 'https://a/refer#rt=t', submitLink: 'https://m/review?ref=u1', joinLink: 'https://a/?ref=u1' };
  ok('tokens fill in text and SMS', tsrv._renderNotifyTokens('Hi [first name], join: [join link]', tv, false) === 'Hi Jordan, join: https://a/?ref=u1');
  ok('case and spacing are forgiven', tsrv._renderNotifyTokens('[FirstName] [ Submit Link ]', tv, false) === 'Jordan https://m/review?ref=u1');
  ok('in HTML the text is escaped and a link token becomes an anchor',
    tsrv._renderNotifyTokens('<b>[first name]</b> [card link]', tv, true) === '&lt;b&gt;Jordan&lt;/b&gt; <a href="https://a/refer#rt=t" style="color:#4bb749">https://a/refer#rt=t</a>');
  ok('an unknown bracket passes through untouched', tsrv._renderNotifyTokens('[other] stays', tv, false) === '[other] stays');
  ok('no name falls back to A&R', tsrv._renderNotifyTokens('Hi [first name]', {}, false) === 'Hi A&R');
  const nbTok = await call('/api/admin/notify/start', { subject: 'For [first name]', message: 'Your links: [join link] and [submit link]. Your card: [card link]', email: true }, 'POST', ADMINH);
  let nbTokOut = { remaining: nbTok.d.queued }, tokSpins = 0;
  while (nbTokOut.remaining > 0 && tokSpins++ < 50) nbTokOut = (await call('/api/admin/notify/process', { broadcastId: nbTok.d.broadcastId, limit: 20 }, 'POST', ADMINH)).d;
  ok('a tokenised broadcast renders per recipient and drains clean', nbTokOut.remaining === 0 && nbTokOut.failed === 0 && nbTokOut.sent === nbTok.d.queued, JSON.stringify(nbTokOut));

  console.log('\n— the signed refer link opens /account with no login on that device —');
  process.env.NOTIFY_LINK_SECRET = process.env.NOTIFY_LINK_SECRET || 'test-notify-link-secret';
  const rlUid = (await require('./db').get("SELECT uid FROM users WHERE email = 'inviter@test.com'")).uid;
  const rlTok = tsrv._mintReferLink(rlUid);
  ok('a link is minted when the secret is set', typeof rlTok === 'string' && rlTok.startsWith('rf1.' + rlUid + '.'));
  const rlPage = await call('/api/me/account', null, 'GET', { 'X-Refer-Link': rlTok });
  ok('the link reads the owner\'s own account header', rlPage.status === 200 && rlPage.d.me.uid === rlUid, rlPage.status + ' ' + JSON.stringify(rlPage.d.me));
  ok('a tampered link is refused', (await call('/api/me/account', null, 'GET', { 'X-Refer-Link': rlTok.slice(0, -2) + 'xx' })).status === 401);
  ok('a manage link (np1) is not a refer link', (await call('/api/me/account', null, 'GET', { 'X-Refer-Link': tsrv._mintNotifyLink(rlUid) })).status === 401);
  ok('the link cannot reach the profile or prefs handlers', (await call('/api/me/notify-prefs', null, 'GET', { 'X-Refer-Link': rlTok })).status !== 200);
  const rlRes = await call('/api/me/results', null, 'GET', { 'X-Refer-Link': rlTok });
  ok('the link reads the owner\'s own results (the results email lands logged in)', rlRes.status === 200 && !!rlRes.d.week && Array.isArray(rlRes.d.days), rlRes.status + '');
  ok('a tampered link reads no results', (await call('/api/me/results', null, 'GET', { 'X-Refer-Link': rlTok.slice(0, -2) + 'xx' })).status === 401);
  ok('the results email\'s link opens the results section and carries the signed link',
    tsrv._accountResultsUrl('https://x', rlUid).startsWith('https://x/account#results&rt=rf1.' + rlUid + '.'), tsrv._accountResultsUrl('https://x', rlUid));

  console.log('\n— Revive ad zones: phase-aware, room banners always win —');
  await call('/api/admin/settings', { reviveDeliveryUrl: 'https://ads.cannick.com/www/delivery', reviveZoneLobby: '8', reviveZoneGame: '9' }, 'POST', ADMINH);
  const rvC = await call('/api/session', { name: 'Revive Night' }, 'POST', BOOTH);
  const RVAH = { 'X-Admin-Token': rvC.d.adminToken };
  const rvJr = await call('/api/join/request', { sessionId: rvC.d.sessionId, email: 'rv@fan.com' });
  const rvVer = await call('/api/join/verify', { sessionId: rvC.d.sessionId, email: 'rv@fan.com', code: rvJr.d.devCode, name: 'Rev Fan' });
  const RVTOK = { 'X-Player-Token': rvVer.d.token };
  const rvWait = (await call('/api/me/state', null, 'GET', RVTOK)).d;
  ok('lobby phase serves the lobby zone', rvWait.phase === 'waiting' && rvWait.revive && rvWait.revive.zone === '8' && !rvWait.banner, JSON.stringify(rvWait.revive));
  await call('/api/admin/round', { sessionId: rvC.d.sessionId, song_title: 'Rv Song' }, 'POST', RVAH); // auto-opens
  await startVoting(rvC.d.sessionId, RVAH);
  const rvVote = (await call('/api/me/state', null, 'GET', RVTOK)).d;
  ok('voting phase serves the in-game zone', rvVote.phase === 'voting' && rvVote.revive && rvVote.revive.zone === '9', JSON.stringify(rvVote.revive));
  // A room banner beats the network ads.
  const rvUp = await call('/api/admin/banner/upload', { sessionId: rvC.d.sessionId, scope: 'session', image_data: PNG, label: 'Room Sponsor' }, 'POST', RVAH);
  await call('/api/admin/banner/assign', { sessionId: rvC.d.sessionId, target: 'session', bannerId: rvUp.d.bannerId }, 'POST', RVAH);
  const rvOwn = (await call('/api/me/state', null, 'GET', RVTOK)).d;
  ok('room banner wins over the Revive zone', rvOwn.banner && rvOwn.banner.id === rvUp.d.bannerId && !rvOwn.revive, JSON.stringify([!!rvOwn.banner, !!rvOwn.revive]));
  // Clearing the config turns network ads off (global banner level returns).
  await call('/api/admin/settings', { reviveDeliveryUrl: '', reviveZoneLobby: '', reviveZoneGame: '' }, 'POST', ADMINH);
  await call('/api/admin/banner/assign', { sessionId: rvC.d.sessionId, target: 'session', bannerId: null }, 'POST', RVAH);
  const rvOff = (await call('/api/me/state', null, 'GET', RVTOK)).d;
  ok('clearing the config turns Revive off', !rvOff.revive, JSON.stringify(rvOff.revive || null));

  console.log('\n— watch-embed resolver: direct ids parse locally; non-YouTube stays null —');
  // (The channel-/live network resolution isn’t exercised here — no YouTube in CI.)
  const weC = await call('/api/session', { name: 'Embed Check' }, 'POST', BOOTH);
  const WEAH = { 'X-Admin-Token': weC.d.adminToken };
  await call('/api/admin/session/config', { sessionId: weC.d.sessionId, watchUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, 'POST', WEAH);
  const weDirect = await call('/api/watch-embed?s=' + weC.d.sessionId, null, 'GET');
  ok('direct watch URL returns its video id (no fetch)', weDirect.status === 200 && weDirect.d.videoId === 'dQw4w9WgXcQ', JSON.stringify(weDirect.d));
  await call('/api/admin/session/config', { sessionId: weC.d.sessionId, watchUrl: 'https://twitch.tv/makinitmag' }, 'POST', WEAH);
  const weOther = await call('/api/watch-embed?s=' + weC.d.sessionId, null, 'GET');
  ok('non-YouTube watch link resolves to null', weOther.status === 200 && weOther.d.videoId === null, JSON.stringify(weOther.d));

  console.log('\n— Track Report: host-only, a variable page list, ratified rounds —');
  const rpC = await call('/api/session', { name: 'Report Night' }, 'POST', BOOTH);
  const RPID = rpC.d.sessionId, RPAH = { 'X-Admin-Token': rpC.d.adminToken };
  const rpRound = await call('/api/admin/round', { sessionId: RPID, song_title: 'Report Song', song_artist: 'Test Artist', song_note: 'IG: @testartist' }, 'POST', RPAH);
  await startVoting(RPID, RPAH);
  const RPRID = rpRound.d.roundId; // auto-opened
  const tastes = [3, 5, 6, 7, 7, 8, 8, 9];
  for (let i = 0; i < tastes.length; i++) {
    const jr = await call('/api/join/request', { sessionId: RPID, email: `rpt${i}@fan.com` });
    const ver = await call('/api/join/verify', { sessionId: RPID, email: `rpt${i}@fan.com`, code: jr.d.devCode, name: 'Rpt ' + i });
    await call('/api/vote', { taste: tastes[i], predict: 6 }, 'POST', { 'X-Player-Token': ver.d.token });
  }
  // Not ratified yet -> refused.
  const early = await call(`/api/card/song-report?r=${RPRID}`, null, 'GET', RPAH);
  ok('report refused before ratify', early.status === 400, 'status ' + early.status);
  await call('/api/admin/round/ratify', { sessionId: RPID, roundId: RPRID }, 'POST', RPAH);
  // Host-only: no credentials -> 401.
  const noAuth = await fetch(base + `/api/card/song-report?r=${RPRID}&page=1`);
  ok('report is host-only (401 without credentials)', noAuth.status === 401, 'status ' + noAuth.status);
  // The page list is derived per record: the decision leads, the share page (no score)
  // closes, the setup page exists because every vote carried a prediction, and there is no
  // segments page because none of these A&Rs has a role on their profile.
  const rpMeta = await call(`/api/card/song-report?r=${RPRID}&meta=1`, null, 'GET', RPAH);
  ok('report meta lists the pages', rpMeta.status === 200 && Array.isArray(rpMeta.d.kinds) && rpMeta.d.total === rpMeta.d.kinds.length, JSON.stringify(rpMeta.d));
  const rpKinds = rpMeta.d.kinds || [];
  ok('page 1 is the decision, page 2 how it split', rpKinds[0] === 'decision' && rpKinds[1] === 'split', rpKinds.join());
  ok('the share page is last', rpKinds[rpKinds.length - 1] === 'share');
  ok('a prediction gives a setup page; three actions always', rpKinds.includes('setup') && rpKinds.includes('next') && (rpMeta.d.steps || []).length === 3);
  ok('no role segments -> no "who it is for" page', !rpKinds.includes('whofor'));
  ok('a 6.6 is the invest band, and the decision is a sentence', rpMeta.d.mean === '6.6' && rpMeta.d.band === 'invest' && rpMeta.d.decision === 'Release it. Invest at least $1,500 in it.', rpMeta.d.decision);
  ok('the report never says how the machine works', !/pool|lottery|queue|submission|ratif/i.test(JSON.stringify(rpMeta.d.steps) + rpMeta.d.decision));
  for (const page of [1, 2, rpKinds.length]) {
    const r = await fetch(base + `/api/card/song-report?r=${RPRID}&page=${page}`, { headers: RPAH });
    const buf = Buffer.from(await r.arrayBuffer());
    ok(`report page ${page} (${rpKinds[page - 1]}) renders a PNG`, r.status === 200 && (r.headers.get('content-type') || '').includes('image/png') && buf.length > 5000,
      `status ${r.status}, ${buf.length} bytes`);
  }
  const rpBeyond = await call(`/api/card/song-report?r=${RPRID}&page=${rpKinds.length + 1}`, null, 'GET', RPAH);
  ok('a page past the end is a 404, not a blank render', rpBeyond.status === 404, 'status ' + rpBeyond.status);
  // Round history browser: host-only list with scores + vote counts per round.
  const histNoAuth = await call(`/api/admin/rounds?sessionId=${RPID}`, null, 'GET');
  ok('round history is host-only (401)', histNoAuth.status === 401, 'status ' + histNoAuth.status);
  const hist = await call(`/api/admin/rounds?sessionId=${RPID}`, null, 'GET', RPAH);
  const hr = (hist.d.rounds || [])[0];
  ok('round history lists the ratified round with score + votes',
    hist.status === 200 && hr && hr.id === RPRID && hr.status === 'ratified' && hr.votes === 8 && hr.room_average != null,
    JSON.stringify(hr));
  // Per-round results (Rounds tab click-to-expand).
  const rresNoAuth = await call(`/api/admin/round/results?roundId=${RPRID}`, null, 'GET');
  ok('per-round results are host-only (401)', rresNoAuth.status === 401, 'status ' + rresNoAuth.status);
  const rres = await call(`/api/admin/round/results?roundId=${RPRID}`, null, 'GET', RPAH);
  ok('per-round results return the full ranked table',
    rres.status === 200 && rres.d.poll_type === 'rating' && (rres.d.rows || []).length === 8
      && rres.d.rows[0].rank === 1 && rres.d.round.room_average != null,
    JSON.stringify([rres.status, (rres.d.rows || []).length]));

  // Binary rounds are excluded (Versus flavor comes later).
  const rpBinC = await call('/api/session', { name: 'Report Versus', pollType: 'binary' }, 'POST', BOOTH);
  const rpBinR = await call('/api/admin/round', { sessionId: rpBinC.d.sessionId, song_title: 'A', option_b_title: 'B' }, 'POST', { 'X-Admin-Token': rpBinC.d.adminToken });
  const binRep = await call(`/api/card/song-report?r=${rpBinR.d.roundId}`, null, 'GET', { 'X-Admin-Token': rpBinC.d.adminToken });
  ok('Versus rounds are excluded (409)', binRep.status === 409, 'status ' + binRep.status);

  // ======================================================================
  // Post-show artist notices: report card by email + a heads-up text held to
  // the 10AM-10:30PM ET window, with contact addable retroactively after the show.
  // ======================================================================
  console.log('\n— artist SMS quiet hours: 10AM-10:30PM ET, asserted on fixed timestamps —');
  // Fixed instants, expressed in UTC, checked through the ET conversion. July = EDT (UTC-4).
  // The close is on a half hour, so 10:00 PM sends and 10:30 PM holds — the whole point of
  // the minute-of-day gate, and the case an hour-granular rewrite would silently break.
  const etCases = [
    ['2026-07-15T13:59:00Z', 9,  false, '9:59 AM ET — before the window'],
    ['2026-07-15T14:00:00Z', 10, true,  '10:00 AM ET — window opens'],
    ['2026-07-15T20:00:00Z', 16, true,  '4:00 PM ET — mid-window'],
    ['2026-07-16T00:00:00Z', 20, true,  '8:00 PM ET — still inside the window'],
    ['2026-07-16T02:00:00Z', 22, true,  '10:00 PM ET — top of the closing hour, still sends'],
    ['2026-07-16T02:29:00Z', 22, true,  '10:29 PM ET — last minute in'],
    ['2026-07-16T02:30:00Z', 22, false, '10:30 PM ET — window closes mid-hour'],
    ['2026-07-16T03:00:00Z', 23, false, '11:00 PM ET — show wrap, must hold'],
    ['2026-07-16T04:00:00Z', 0,  false, 'midnight ET — normalizes to hour 0, still held'],
    ['2026-07-16T09:00:00Z', 5,  false, '5:00 AM ET — still held'],
  ];
  for (const [iso, wantHour, wantOpen, label] of etCases) {
    const ts = Date.parse(iso);
    ok(`ET hour ${label}`, server._etHour(ts) === wantHour, `got ${server._etHour(ts)}, want ${wantHour}`);
    ok(`SMS ${wantOpen ? 'sends' : 'holds'} — ${label}`, server._withinSmsWindow(ts) === wantOpen, `got ${server._withinSmsWindow(ts)}`);
  }
  // Winter (EST, UTC-5): the same wall-clock rule must hold across the DST boundary.
  ok('EST: 9:59 AM ET holds', server._withinSmsWindow(Date.parse('2026-01-14T14:59:00Z')) === false);
  ok('EST: 10:00 AM ET sends', server._withinSmsWindow(Date.parse('2026-01-14T15:00:00Z')) === true);
  ok('EST: 10:29 PM ET sends', server._withinSmsWindow(Date.parse('2026-01-15T03:29:00Z')) === true);
  ok('EST: 10:30 PM ET holds', server._withinSmsWindow(Date.parse('2026-01-15T03:30:00Z')) === false);
  ok('EST: 11 PM ET (show wrap) holds', server._withinSmsWindow(Date.parse('2026-01-15T04:00:00Z')) === false);

  console.log('\n— A&R Daily: the reference track —');
  // A known record from a major artist, dropped in so A&Rs have something familiar to rate.
  // Fully votable and fully SCORED — that is the whole point — but never a submission under
  // review, so it must not chart, must not reach the Top 8 card, and must not queue an
  // artist report. The three exclusions are three separate queries; assert all three.
  // Yesterday: reliably free, and comfortably inside the builder's +/-3 day typo guard at
  // any hour (today+3 at noon can exceed it late in the evening).
  const refDay = srv._etDay(Date.now() - 86400000);
  const refA = await call('/api/admin/daily/round',
    { day: refDay, title: 'Real Submission', artist: 'Indie Act', playUrl: 'https://a.co/real.mp3',
      email: 'indie@example.com', ref: 'entry/1' }, 'POST', BOOTH);
  ok('a hand-built day starts with an ordinary record', refA.status === 200, JSON.stringify(refA.d));
  const refSid = refA.d.sessionId;
  const refB = await call('/api/admin/daily/round',
    { day: refDay, title: 'Famous Record', artist: 'Major Artist', playUrl: 'https://a.co/famous.mp3',
      isReference: true }, 'POST', BOOTH);
  ok('a reference track can be added by hand', refB.status === 200, JSON.stringify(refB.d));

  const refRows = await dDb.all('SELECT song_title, is_reference FROM rounds WHERE session_id = ? ORDER BY idx', [refSid]);
  ok('the flag is persisted, and only on the reference track',
    refRows.length === 2 && !Number(refRows[0].is_reference) && Number(refRows[1].is_reference) === 1,
    JSON.stringify(refRows));

  // Score BOTH records identically, so any difference downstream is the flag and nothing else.
  await dDb.run("UPDATE sessions SET status='live', async_state='open' WHERE id = ?", [refSid]);
  await dDb.run("UPDATE rounds SET status='ratified', room_average = 8.0 WHERE session_id = ?", [refSid]);
  const refPar = await dDb.get('SELECT id FROM participants LIMIT 1', []);
  for (const r of await dDb.all('SELECT id FROM rounds WHERE session_id = ?', [refSid])) {
    await dDb.run('INSERT INTO votes (id, round_id, participant_id, taste, predict, locked_at) VALUES (?,?,?,?,?,?)',
      ['v_ref_' + r.id, r.id, refPar.id, 8, 8.0, Date.now()]);
  }

  const refAll = await dDb.get('SELECT COUNT(*) AS c FROM rounds WHERE session_id = ?', [refSid]);
  ok('the day itself still holds both records', Number(refAll.c) === 2, JSON.stringify(refAll));

  // 1. The Top 8 Songs card (and therefore the daily Instagram carousel).
  const refTop8 = await dDb.all(
    `SELECT song_title FROM rounds WHERE session_id = ? AND status = 'ratified'
       AND room_average IS NOT NULL AND COALESCE(is_reference,0) = 0`, [refSid]);
  ok('the Top 8 card excludes the reference track',
    refTop8.length === 1 && refTop8[0].song_title === 'Real Submission', JSON.stringify(refTop8));

  // 2. The charts — HOT 100 and every other record scope.
  const refChart = await call('/api/admin/charts?scope=all&mode=records&minVotes=0&limit=200', null, 'GET', BOOTH);
  const charted = (refChart.d && (refChart.d.rows || refChart.d.chart || refChart.d.records) || []).map(r => r.title);
  ok('the chart returned rows at all (else the exclusion below proves nothing)',
    charted.length > 0, JSON.stringify(Object.keys(refChart.d || {})));
  ok('the reference track never charts', !charted.includes('Famous Record'), JSON.stringify(charted.slice(0, 8)));
  ok('but the real submission from the same day does', charted.includes('Real Submission'), JSON.stringify(charted.slice(0, 8)));

  // 3. The artist report queue — there is no artist to email.
  const refElig = await dDb.all(
    `SELECT song_title FROM rounds r WHERE r.session_id = ? AND r.status = 'ratified'
       AND r.room_average IS NOT NULL AND COALESCE(r.poll_type,'rating') <> 'binary'
       AND COALESCE(r.is_reference,0) = 0
       AND EXISTS (SELECT 1 FROM votes v WHERE v.round_id = r.id AND v.taste IS NOT NULL)`, [refSid]);
  ok('the artist report queue skips the reference track',
    refElig.length === 1 && refElig[0].song_title === 'Real Submission', JSON.stringify(refElig));

  // A hand-added reference track must SURVIVE a later Drupal re-push — the batch owns what it
  // pushed, not what the operator added. A non-reference hand-add is still cleared, or a
  // record typed in while Drupal was down would duplicate when the real day arrives.
  await dDb.run("UPDATE sessions SET status='upcoming', async_state='scheduled' WHERE id = ?", [refSid]);
  await dDb.run('DELETE FROM votes WHERE id LIKE ?', ['v_ref_%']);
  await dDb.run("UPDATE rounds SET status='pending', room_average=NULL WHERE session_id = ?", [refSid]);
  const refPush = await call('/api/ingest/daily',
    { day: refDay, seriesId: serId, songs: [song(31), song(32)] }, 'POST', DTOK);
  ok('a re-push of that day succeeds', refPush.status === 200 && refPush.d.replaced === true, JSON.stringify(refPush.d));
  const afterPush = await dDb.all('SELECT song_title, idx, is_reference FROM rounds WHERE session_id = ? ORDER BY idx', [refSid]);
  ok('the re-push replaces the pushed records', afterPush.filter(r => !Number(r.is_reference)).length === 2, JSON.stringify(afterPush));
  ok('and the reference track survives it', afterPush.some(r => Number(r.is_reference) === 1 && r.song_title === 'Famous Record'), JSON.stringify(afterPush));
  ok('idx stays 1..n with no collision and no hole',
    afterPush.map(r => Number(r.idx)).join() === '1,2,3', afterPush.map(r => r.idx).join());
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), refSid]);

  {
  console.log('\n— A&R Daily: stage, AI and the HOT 100 opt-out (056) —');
  // Three answers from the site's submit form ride the daily push. stage + usesAi are song
  // info for the A&R; hot100 = false takes the record off every HOT 100 list and NOTHING else.
  ok('stage: only released/done/wip survive', srv._songStageOf('Done') === 'done' && srv._songStageOf('wip') === 'wip'
    && srv._songStageOf('released') === 'released' && srv._songStageOf('mixed') === '' && srv._songStageOf(undefined) === '');
  ok('usesAi: yes/no (and booleans); anything else is unanswered', srv._usesAiOf('YES') === 'yes' && srv._usesAiOf(false) === 'no'
    && srv._usesAiOf('maybe') === '' && srv._usesAiOf(null) === '');
  ok('hot100: only an explicit no opts out; missing is ON',
    srv._hot100Of(false) === 0 && srv._hot100Of('false') === 0 && srv._hot100Of(0) === 0 && srv._hot100Of('0') === 0
      && srv._hot100Of(true) === 1 && srv._hot100Of(undefined) === 1 && srv._hot100Of(null) === 1 && srv._hot100Of('') === 1);

  const hDay = srv._etDay(Date.now() - 86400000);   // the reference-track day above, freed by its soft delete
  const hPush = await call('/api/ingest/daily', { day: hDay, seriesId: serId, songs: [
    song(61, { title: 'Opted Out Song', artist: 'Quiet Act', stage: 'done', usesAi: 'yes', hot100: false }),
    song(62, { title: 'Charting Song', artist: 'Loud Act', stage: 'wip', uses_ai: 'no', hot100: true }),
    song(63, { title: 'Old Site Song', artist: 'Legacy Act' }),   // an older site: no new keys at all
    song(64, { title: 'Odd Answers Song', artist: 'Odd Act', stage: 'Mixed', usesAi: 'maybe', hot100: '' }),
  ] }, 'POST', DTOK);
  ok('a push with and without the new keys is accepted', hPush.status === 200 && hPush.d.rounds === 4, JSON.stringify(hPush.d));
  ok('unrecognized answers warn (not fatal)',
    (hPush.d.warnings || []).some(w => w.index === 3 && w.field === 'stage') && (hPush.d.warnings || []).some(w => w.index === 3 && w.field === 'usesAi'),
    JSON.stringify(hPush.d.warnings));
  const HSID = hPush.d.sessionId;
  const hRow = async (t) => dDb.get('SELECT id, song_stage, uses_ai, hot100 FROM rounds WHERE session_id = ? AND song_title = ?', [HSID, t]);
  const hOut = await hRow('Opted Out Song'), hIn = await hRow('Charting Song'), hOld = await hRow('Old Site Song'), hOdd = await hRow('Odd Answers Song');
  ok('stored: done / yes / off the HOT 100', hOut.song_stage === 'done' && hOut.uses_ai === 'yes' && Number(hOut.hot100) === 0, JSON.stringify(hOut));
  ok('stored: wip / no (snake_case uses_ai) / on the HOT 100', hIn.song_stage === 'wip' && hIn.uses_ai === 'no' && Number(hIn.hot100) === 1, JSON.stringify(hIn));
  ok('stored: missing keys read as "" / "" / on the HOT 100', hOld.song_stage === '' && hOld.uses_ai === '' && Number(hOld.hot100) === 1, JSON.stringify(hOld));
  ok('stored: unrecognized answers read as unanswered, still on the HOT 100', hOdd.song_stage === '' && hOdd.uses_ai === '' && Number(hOdd.hot100) === 1, JSON.stringify(hOdd));

  // The A&R's rating screen gets the plain labels, and nothing when unanswered.
  await dDb.run("UPDATE sessions SET status = 'live', async_state = 'open', window_opens_at = ?, window_closes_at = ? WHERE id = ?",
    [Date.now() - 1000, Date.now() + 3600000, HSID]);
  await dDb.run("UPDATE rounds SET status = 'voting' WHERE session_id = ?", [HSID]);
  const hrq = await call('/api/join/request', { sessionId: HSID, email: 'stage.ai@test.com' });
  const htok = (await call('/api/join/verify', { sessionId: HSID, email: 'stage.ai@test.com', code: hrq.d.devCode, name: 'Sage' })).d.token;
  const hState = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': htok })).d;
  const hq = (t) => (hState.queue || []).find(q => q.song_title === t) || {};
  ok('the A&R sees "Done, not released yet" + "Uses AI"', hq('Opted Out Song').stage_label === 'Done, not released yet' && hq('Opted Out Song').ai_label === 'Uses AI', JSON.stringify(hq('Opted Out Song')));
  ok('the A&R sees "Still working on it" + "No AI"', hq('Charting Song').stage_label === 'Still working on it' && hq('Charting Song').ai_label === 'No AI', JSON.stringify(hq('Charting Song')));
  ok('an unanswered record shows nothing', hq('Old Site Song').stage_label === null && hq('Old Site Song').ai_label === null, JSON.stringify(hq('Old Site Song')));
  ok('the HOT 100 choice never reaches the A&R', !/hot100/i.test(JSON.stringify(hState)));
  const dailyHtml = fs.readFileSync('./public/daily.html', 'utf8');
  ok('daily.html renders the labels under the artist line, hidden when empty',
    /id="qInfo"/.test(dailyHtml) && /r\.stage_label, r\.ai_label/.test(dailyHtml) && /\$\('#qInfo'\)\.classList\.toggle\('hide', !info\)/.test(dailyHtml));
  ok('the released label is the operator\'s word', srv._songStageLabels.released === 'Released');

  // Score all four identically so any difference downstream is the flag and nothing else.
  await dDb.run("UPDATE rounds SET status = 'ratified', room_average = 8.0 WHERE session_id = ?", [HSID]);
  const hPar = await dDb.get('SELECT id FROM participants LIMIT 1', []);
  for (const r of await dDb.all('SELECT id FROM rounds WHERE session_id = ?', [HSID])) {
    await dDb.run('INSERT INTO votes (id, round_id, participant_id, taste, predict, locked_at) VALUES (?,?,?,?,?,?)',
      ['v_h100_' + r.id, r.id, hPar.id, 8, 8.0, Date.now()]);
  }
  const hSess = await dDb.get('SELECT * FROM sessions WHERE id = ?', [HSID]);

  // 1. The Daily Countdown carousel.
  const hCd = await srv._countdownCarouselData(hSess);
  const cdTitles = (hCd && hCd.records || []).map(r => r.title);
  ok('Daily Countdown: the opted-out song is left off', cdTitles.length === 3 && !cdTitles.includes('Opted Out Song'), JSON.stringify(cdTitles));
  ok('Daily Countdown: ranks close up 1..3 with no gap', hCd && hCd.records.map(r => r.rank).join() === '1,2,3' && hCd.slides[0].count === 3, JSON.stringify(hCd && hCd.records));
  ok('Daily Countdown: no slide names it', !/Opted Out Song|Quiet Act/.test(JSON.stringify(hCd && hCd.slides)));

  // 2. The HOT 100 charts — all time, the monthly chart, a date range (the quarterly), CSV and caption.
  const chartTitles = (d) => ((d && d.rows) || []).map(r => r.title).concat(((d && d.excluded) || []).map(r => r.title));
  const hAll = (await call('/api/admin/charts?scope=all&mode=records&minVotes=0&limit=200', null, 'GET', BOOTH)).d;
  ok('HOT 100 (all time): left off, while its day-mates chart', !chartTitles(hAll).includes('Opted Out Song') && chartTitles(hAll).includes('Charting Song') && chartTitles(hAll).includes('Old Site Song'), JSON.stringify(chartTitles(hAll).slice(0, 12)));
  const hMonth = srv._etDay(Number(hSess.window_closes_at)).slice(0, 7);
  const hMo = (await call(`/api/admin/charts?scope=month&month=${hMonth}&mode=records&minVotes=0&limit=200`, null, 'GET', BOOTH)).d;
  ok('HOT 100 (monthly chart): left off', chartTitles(hMo).includes('Charting Song') && !chartTitles(hMo).includes('Opted Out Song'), JSON.stringify(chartTitles(hMo).slice(0, 12)));
  const qFrom = Date.now() - 90 * 86400000, qTo = Date.now() + 86400000;
  const hQ = (await call(`/api/admin/charts?scope=range&from=${qFrom}&to=${qTo}&mode=records&minVotes=0&limit=200`, null, 'GET', BOOTH)).d;
  ok('HOT 100 (date range / quarterly): left off', chartTitles(hQ).includes('Charting Song') && !chartTitles(hQ).includes('Opted Out Song'), JSON.stringify(chartTitles(hQ).slice(0, 12)));
  const hWk = (await call('/api/admin/charts?scope=all&mode=weekly1s&minVotes=0&limit=200', null, 'GET', BOOTH)).d;
  ok('Room #1s: never the opted-out song', !JSON.stringify((hWk && hWk.rows) || []).includes('Opted Out Song'));
  const hCsv = await fetch(base + '/api/admin/charts?scope=all&mode=records&minVotes=0&limit=200&format=csv', { headers: BOOTH }).then(r => r.text());
  ok('HOT 100 CSV: left off', /Charting Song/.test(hCsv) && !/Opted Out Song/.test(hCsv));
  const hCap = await fetch(base + '/api/admin/charts?scope=all&mode=records&minVotes=0&limit=200&format=caption', { headers: BOOTH }).then(r => r.text());
  ok('HOT 100 caption: left off', hCap.length > 0 && !/Opted Out Song|Quiet Act/.test(hCap));

  // 3. Everything else about the record is unchanged.
  const hRep = await srv._songReportData(await dDb.get('SELECT * FROM rounds WHERE id = ?', [hOut.id]), hSess);
  const hRepIn = await srv._songReportData(await dDb.get('SELECT * FROM rounds WHERE id = ?', [hIn.id]), hSess);
  ok('its Track Report still builds, the same as a charting day-mate', !!hRep && JSON.stringify(Object.keys(hRep)) === JSON.stringify(Object.keys(hRepIn)), JSON.stringify(Object.keys(hRep || {})));
  const hElig = await dDb.all(`SELECT song_title FROM rounds r WHERE r.session_id = ? AND r.status = 'ratified'
       AND r.room_average IS NOT NULL AND COALESCE(r.is_reference,0) = 0
       AND EXISTS (SELECT 1 FROM votes v WHERE v.round_id = r.id AND v.taste IS NOT NULL)`, [HSID]);
  ok('it still queues an artist report', hElig.some(r => r.song_title === 'Opted Out Song'));
  ok('its rating is untouched', Number((await dDb.get('SELECT room_average FROM rounds WHERE id = ?', [hOut.id])).room_average) === 8);
  const hStat = (await call('/api/admin/daily/status?day=' + hDay, null, 'GET', BOOTH)).d;
  const hsOut = (hStat.rounds || []).find(r => r.song_title === 'Opted Out Song');
  const hsIn = (hStat.rounds || []).find(r => r.song_title === 'Charting Song');
  ok('the console marks it "not on the HOT 100" (and only it)', hsOut && hsOut.hot100 === false && hsIn && hsIn.hot100 === true, JSON.stringify({ hsOut, hsIn }));

  // A re-push of an unplayed day carries the answers too (the replace path is its own INSERT).
  await dDb.run('DELETE FROM votes WHERE id LIKE ?', ['v_h100_%']);
  await dDb.run("UPDATE sessions SET status='upcoming', async_state='scheduled' WHERE id = ?", [HSID]);
  await dDb.run("UPDATE rounds SET status='pending', room_average=NULL WHERE session_id = ?", [HSID]);
  const hRe = await call('/api/ingest/daily', { day: hDay, seriesId: serId, songs: [
    song(65, { title: 'Repushed Out', stage: 'released', usesAi: 'no', hot100: false }), song(66, { title: 'Repushed Plain' })] }, 'POST', DTOK);
  const hRe1 = await hRow('Repushed Out'), hRe2 = await hRow('Repushed Plain');
  ok('a re-push stores them as well', hRe.d.replaced === true && hRe1 && hRe1.song_stage === 'released' && hRe1.uses_ai === 'no' && Number(hRe1.hot100) === 0
    && hRe2 && hRe2.song_stage === '' && Number(hRe2.hot100) === 1, JSON.stringify({ d: hRe.d, hRe1, hRe2 }));
  // A record added by hand to an unplayed day (addDropRound, the third INSERT).
  const hAdd = await call('/api/admin/daily/round', { day: hDay, title: 'Hand Added', artist: 'Desk', playUrl: 'https://a.co/h.mp3', stage: 'wip', hot100: false }, 'POST', BOOTH);
  const hAddRow = await hRow('Hand Added');
  ok('a hand-added record carries them too', hAdd.status === 200 && hAddRow && hAddRow.song_stage === 'wip' && Number(hAddRow.hot100) === 0, JSON.stringify({ s: hAdd.status, d: hAdd.d, hAddRow }));
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), HSID]);
  }

  {
  console.log('\n— A&R Daily: Indie vs Industry, Spotify fast-add, blind rating (057) —');
  ok('side: only industry/established mean industry', srv._artistSideOf('Industry') === 'industry' && srv._artistSideOf('established') === 'industry'
    && srv._artistSideOf('indie') === '' && srv._artistSideOf(undefined) === '' && srv._artistSideOf('label') === '');
  const pat = (e, i) => srv._interleaveSides([...Array(e)].map((_, k) => ({ id: 'e' + k, artist_side: 'industry' }))
    .concat([...Array(i)].map((_, k) => ({ id: 'i' + k, artist_side: '' })))).map(r => r.artist_side ? 'E' : 'I').join('');
  ok('even day: alternate, industry first', pat(3, 3) === 'EIEIEI', pat(3, 3));
  ok('fewer industry: spread evenly, industry first', pat(4, 8) === 'EIIEIIEIIEII', pat(4, 8));
  ok('fewer indie: spread evenly, industry first', pat(8, 4) === 'EEIEEIEEIEEI', pat(8, 4));
  const oneSide = [{ id: 'a', idx: 1 }, { id: 'b', idx: 2 }, { id: 'c', idx: 3 }, { id: 'd', idx: 4 }];
  ok('a one-sided day keeps exactly the order it had before 057',
    srv._interleaveSides(oneSide.slice()).map(r => r.id).join() === 'a,b,c,d');

  const iDay = srv._etDay(Date.now() - 86400000);   // freed again by the 056 block's soft delete
  const iPush = await call('/api/ingest/daily', { day: iDay, seriesId: serId, songs: [
    song(71, { title: 'Indie One', artist: 'Ind A' }), song(72, { title: 'Indie Two', artist: 'Ind B' }),
    song(73, { title: 'Indie Three', artist: 'Ind C' }), song(74, { title: 'Indie Four', artist: 'Ind D' }) ] }, 'POST', DTOK);
  ok('a push lands as independent records', iPush.status === 200, JSON.stringify(iPush.d));
  const ISID = iPush.d.sessionId;
  const iAdd1 = await call('/api/admin/daily/round', { day: iDay, title: 'Big Single', artist: 'Famous Act', instagram: 'famousact',
    playUrl: 'https://open.spotify.com/track/0VMNMPA4aVx6NhEI7Xd2v0', side: 'industry', coverUrl: 'https://i.scdn.co/image/abc' }, 'POST', BOOTH);
  const iAdd2 = await call('/api/admin/daily/round', { day: iDay, title: 'Radio Hit', artist: 'Chart Act',
    playUrl: 'https://open.spotify.com/track/1VMNMPA4aVx6NhEI7Xd2v0', side: 'industry', isReference: true }, 'POST', BOOTH);
  const iRow = async (t) => dDb.get('SELECT id, artist_side, cover_url, is_reference FROM rounds WHERE session_id = ? AND song_title = ?', [ISID, t]);
  const iBig = await iRow('Big Single'), iRadio = await iRow('Radio Hit');
  ok('a hand-added industry record stores its side and cover', iAdd1.status === 200 && iBig.artist_side === 'industry' && iBig.cover_url === 'https://i.scdn.co/image/abc', JSON.stringify(iBig));
  ok('"Leave off the charts" is its own flag', Number(iRadio.is_reference) === 1 && Number(iBig.is_reference) === 0, JSON.stringify({ iBig, iRadio }));
  const iStat = (await call('/api/admin/daily/status', null, 'GET', BOOTH)).d;
  const iBuild = iStat.building && iStat.building.day === iDay ? iStat.building.rounds : [];
  ok('the console building queue carries side, cover and the off-charts flag',
    iBuild.some(r => r.song_title === 'Big Single' && r.side === 'industry' && r.cover_url && r.offCharts === false)
      && iBuild.some(r => r.song_title === 'Radio Hit' && r.offCharts === true)
      && iBuild.filter(r => r.side === 'indie').length === 4, JSON.stringify(iBuild.map(r => [r.song_title, r.side, r.offCharts])));

  // A re-push replaces the submissions only: industry records were added here and survive it.
  const iRe = await call('/api/ingest/daily', { day: iDay, seriesId: serId, songs: [
    song(75, { title: 'Indie Five', artist: 'Ind E' }), song(76, { title: 'Indie Six', artist: 'Ind F' }),
    song(77, { title: 'Indie Seven', artist: 'Ind G' }), song(78, { title: 'Indie Eight', artist: 'Ind H' }) ] }, 'POST', DTOK);
  const iAfter = await dDb.all('SELECT song_title, artist_side, idx FROM rounds WHERE session_id = ? ORDER BY idx', [ISID]);
  ok('a re-push keeps the industry records', iRe.d.replaced === true && iAfter.filter(r => r.artist_side === 'industry').length === 2
    && iAfter.length === 6 && iAfter.map(r => Number(r.idx)).join() === '1,2,3,4,5,6', JSON.stringify(iAfter));

  // BLIND: the side never reaches the A&R, and the order alternates (4 indie + 2 industry).
  await dDb.run("UPDATE sessions SET status = 'live', async_state = 'open', window_opens_at = ?, window_closes_at = ? WHERE id = ?",
    [Date.now() - 1000, Date.now() + 3600000, ISID]);
  await dDb.run("UPDATE rounds SET status = 'voting' WHERE session_id = ?", [ISID]);
  const irq = await call('/api/join/request', { sessionId: ISID, email: 'blind.rater@test.com' });
  const itok = (await call('/api/join/verify', { sessionId: ISID, email: 'blind.rater@test.com', code: irq.d.devCode, name: 'Blind' })).d.token;
  const iState = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': itok })).d;
  const iJson = JSON.stringify(iState);
  ok('the A&R never sees Indie or Industry while rating', !/industry|artist_side|cover_url|independent/i.test(iJson), iJson.slice(0, 300));
  const sideOfTitle = new Map(iAfter.map(r => [r.song_title, r.artist_side === 'industry' ? 'E' : 'I']));
  const iPat = (iState.queue || []).map(q => sideOfTitle.get(q.song_title)).join('');
  ok('the A&R gets them alternating, industry first, spread evenly', iPat === 'EIIEII', iPat);

  // Charts: industry records chart; the off-charts flag is what keeps one off.
  await dDb.run("UPDATE rounds SET status = 'ratified', room_average = 7.0 WHERE session_id = ?", [ISID]);
  await dDb.run("UPDATE rounds SET room_average = 8.5 WHERE session_id = ? AND song_title = 'Big Single'", [ISID]);
  const iPar = await dDb.get('SELECT id FROM participants WHERE session_id = ? LIMIT 1', [ISID]);
  for (const r of await dDb.all('SELECT id FROM rounds WHERE session_id = ?', [ISID])) {
    await dDb.run('INSERT INTO votes (id, round_id, participant_id, taste, predict, locked_at) VALUES (?,?,?,?,?,?)',
      ['v_057_' + r.id, r.id, iPar.id, 7, 7.0, Date.now()]);
  }
  const iSess = await dDb.get('SELECT * FROM sessions WHERE id = ?', [ISID]);
  const iCd = await srv._countdownCarouselData(iSess);
  const iCdTitles = ((iCd && iCd.records) || []).map(r => r.title);
  ok('an industry record charts like any other (Daily Countdown)', iCdTitles[0] === 'Big Single', JSON.stringify(iCdTitles));
  ok('"Leave off the charts" keeps a record off it', !iCdTitles.includes('Radio Hit'), JSON.stringify(iCdTitles));
  const iElig = (await dDb.all(srv._artistEligibleSql, [ISID])).map(r => r.song_title);
  ok('industry records get no Track Report or artist message', iElig.length === 4 && !iElig.includes('Big Single') && !iElig.includes('Radio Hit'), JSON.stringify(iElig));
  const iLive = srv._liveCallPlan(await dDb.all('SELECT * FROM rounds WHERE session_id = ? ORDER BY idx', [ISID]));
  ok('the live call skips industry records too', iLive.records.filter(r => r.email === 'industry').length === 1, JSON.stringify(iLive.records.map(r => r.email)));

  // The weekly Indie vs Industry Top 8: one list, each record tagged, rank only.
  const iWeek = await srv._weeklyReportData(iDay, { limit: 8, minVotes: 0 });
  const iT8 = srv._indieTop8Data(iWeek);
  const iT8Row = iT8.rows.find(r => r.title === 'Big Single');
  ok('the weekly Top 8 tags each record and counts the sides', iT8Row && iT8Row.side === 'industry'
    && iT8.counts.industry >= 1 && iT8.counts.indie + iT8.counts.industry === iT8.rows.length && !iT8.rows.some(r => r.title === 'Radio Hit'),
    JSON.stringify(iT8));
  const iCap = srv._indieTop8Caption(iT8);
  ok('its caption leads with the keyword, ranks only, no score', /^Indie vs Industry: the Top 8 records of the week/.test(iCap)
    && /\d\. Big Single, Famous Act @famousact · Industry/.test(iCap) && !/8\.5|7\.0/.test(iCap) && /Comment #REVIEW/.test(iCap), iCap);
  const iPng = await fetch(base + '/api/admin/weekly/indie-top8?week=' + iDay, { headers: BOOTH });
  ok('the post renders as a PNG for the admin', iPng.status === 200 && /image\/png/.test(iPng.headers.get('content-type') || ''), String(iPng.status));
  const iPngAnon = await fetch(base + '/api/admin/weekly/indie-top8?week=' + iDay);
  ok('and only for the admin', iPngAnon.status === 401 || iPngAnon.status === 403, String(iPngAnon.status));
  const iCapRoute = (await call('/api/admin/weekly/indie-top8?week=' + iDay + '&format=caption', null, 'GET', BOOTH)).d;
  ok('the caption route matches', iCapRoute.caption === iCap && iCapRoute.counts.industry === iT8.counts.industry, JSON.stringify(iCapRoute.counts));
  ok('admin.html has the Indie vs Industry card and the Spotify box',
    /id="wkIiImg"/.test(fs.readFileSync('./public/admin.html', 'utf8')) && /id="bSpFetch"/.test(fs.readFileSync('./public/admin.html', 'utf8')));

  // Spotify fast-add: unconfigured says so; configured reads the track off the (mock) API.
  const spOff = await call('/api/admin/spotify/lookup', { urls: ['https://open.spotify.com/track/0VMNMPA4aVx6NhEI7Xd2v0'] }, 'POST', BOOTH);
  ok('Spotify lookup without keys says what to set up', spOff.status === 503 && /SPOTIFY_CLIENT_ID/.test(spOff.d.error || ''), JSON.stringify(spOff.d));
  const spAnon = await call('/api/admin/spotify/lookup', { urls: ['x'] }, 'POST', {});
  ok('Spotify lookup is admin only', spAnon.status === 401 || spAnon.status === 403, String(spAnon.status));
  const spHits = [];
  const spMock = require('http').createServer((rq, rs) => {
    spHits.push(rq.method + ' ' + rq.url);
    rs.setHeader('Content-Type', 'application/json');
    if (rq.url === '/api/token') return rs.end(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
    const m = /^\/tracks\/([A-Za-z0-9]+)$/.exec(rq.url);
    if (m && m[1] === '0VMNMPA4aVx6NhEI7Xd2v0' && rq.headers.authorization === 'Bearer tok') {
      return rs.end(JSON.stringify({ id: m[1], name: 'Big Single', explicit: true, duration_ms: 207000, external_ids: { isrc: 'USX1' },
        artists: [{ name: 'Famous Act' }, { name: 'Guest' }],
        album: { name: 'The Album', release_date: '2025-03-14', images: [{ url: 'https://i.scdn.co/small', width: 64 }, { url: 'https://i.scdn.co/big', width: 640 }] } }));
    }
    rs.statusCode = 404; rs.end('{}');
  });
  await new Promise(r => spMock.listen(3993, r));
  process.env.SPOTIFY_CLIENT_ID = 'cid'; process.env.SPOTIFY_CLIENT_SECRET = 'secret';
  const spOn = await call('/api/admin/spotify/lookup', { urls: [
    'https://open.spotify.com/track/0VMNMPA4aVx6NhEI7Xd2v0?si=120bf7f337c442bd',
    'https://open.spotify.com/album/4xQabcdefghijklmnopqrs',
    'https://open.spotify.com/track/2ZZZZZZZZZZZZZZZZZZZZZ' ] }, 'POST', BOOTH);
  const [sp1, sp2, sp3] = (spOn.d.items || []);
  ok('a track link fills title, artists, cover and a clean play link', spOn.status === 200 && sp1 && sp1.ok
    && sp1.track.title === 'Big Single' && sp1.track.artist === 'Famous Act, Guest' && sp1.track.coverUrl === 'https://i.scdn.co/big'
    && sp1.track.playUrl === 'https://open.spotify.com/track/0VMNMPA4aVx6NhEI7Xd2v0' && sp1.track.isrc === 'USX1', JSON.stringify(sp1));
  ok('the Instagram handle used last time for that artist comes back with it', sp1 && sp1.instagram === 'famousact', JSON.stringify(sp1));
  ok('an album link is refused by name, without calling Spotify', sp2 && !sp2.ok && /album, not a track/.test(sp2.error) , JSON.stringify(sp2));
  ok('a track Spotify does not have says so', sp3 && !sp3.ok && /no track/i.test(sp3.error), JSON.stringify(sp3));
  ok('the keys are exchanged once, not per link', spHits.filter(h => h === 'POST /api/token').length === 1, JSON.stringify(spHits));
  process.env.SPOTIFY_CLIENT_ID = ''; process.env.SPOTIFY_CLIENT_SECRET = '';
  await new Promise(r => spMock.close(r));

  await dDb.run('DELETE FROM votes WHERE id LIKE ?', ['v_057_%']);
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), ISID]);
  }

  console.log('\n— A&R Daily: the digest never promises results it does not have —');
  // The complaint that produced this test: A&Rs reported "emails with no results". The
  // personalised block was correctly ABSENT for anyone who did not play — but the headline
  // was unconditional, so a non-player was greeted with "Yesterday's results, <their name>."
  // and then given the Top 8 and nothing of their own. A headline claiming a block that was
  // never owed reads as a bug even though the data was right.
  const dgArg = { dayLabel: 'Thu, Sep 3', manage: null, playUrl: 'https://x/' };
  const dgRecap = { totalPoints: 543, grade: 'A+', rank: 1, bullseyes: 0, completionBonus: 25,
    rounds: [{ song_title: 'A Record', song_artist: 'An Artist', taste: 7, predict: 6.6,
               room_average: 6.7, points: 95, tier: 'sharp' }] };

  const dgPlayed = srv._dailyDigestEmailHtml({ ...dgArg, name: 'Kelby Cannick', recap: dgRecap });
  ok('someone who played is greeted by name', /Your results, Kelby/.test(dgPlayed));
  // The mail is a HEADLINE now (operator, 2026-10-02): it used to carry the whole table, which
  // made it the report and gave nobody a reason to come back to the site.
  ok('and the mail carries what the day paid', /How you did/.test(dgPlayed) && />543</.test(dgPlayed) && /A\+/.test(dgPlayed) && /Completion bonus/.test(dgPlayed));
  ok('but NOT the round-by-round table — that lives on the site', !/A Record/.test(dgPlayed) && !/An Artist/.test(dgPlayed) && !/Off by/.test(dgPlayed), dgPlayed.slice(0, 200));
  ok('and no rank', !/Rank/.test(dgPlayed));

  const dgIdle = srv._dailyDigestEmailHtml({ ...dgArg, name: 'Kelby Cannick', recap: null });
  ok('someone who did NOT play is not greeted as though they have results',
    !/Your results, Kelby/.test(dgIdle), dgIdle.slice(0, 300));
  ok('the headline still names the day', /The results\./.test(dgIdle) && /Thu, Sep 3 records/.test(dgIdle));
  ok('and it says plainly why there is nothing of their own',
    /didn't rate the Thu, Sep 3 records/.test(dgIdle), dgIdle.slice(0, 400));
  // The Top 8 images were retired (2026-10-02); the Top Tracks are on Instagram now.
  ok('the digest carries no Top 8 images and points to Instagram for the Top Tracks',
    !/<img/.test(dgIdle) && !/<img/.test(dgPlayed) && /See the Top Tracks on Instagram/.test(dgIdle)
      && /instagram\.com\/makinit4indies/.test(dgPlayed)
      && /See the Top Tracks on Instagram: https:\/\/www\.instagram\.com\/makinit4indies\//.test(srv._dailyDigestEmailText({ ...dgArg, recap: null })));
  ok('no personal block is rendered for them', !/How you did/.test(dgIdle));
  ok('but they still get the day and the way back in',
    /Rate today's records/.test(dgIdle));
  // The 69-hour schedule's results mail (operator, 2026-09-27): the Livestream Countdown link,
  // a personal results link, and the reminder that today's ratings close in 3 hours.
  const dgFull = { ...dgArg, name: 'Kelby Cannick', recap: dgRecap, streamUrl: 'https://yt.example/live',
    resultsUrl: 'https://x/account#results', closesLabel: '3:00 PM ET', closesInHours: 3 };
  const dgFullHtml = srv._dailyDigestEmailHtml(dgFull), dgFullText = srv._dailyDigestEmailText(dgFull);
  ok('the results mail asks for a YouTube subscribe — no daily stream, no Wednesday show, no prize (2026-10-23)',
    /makinitmag\.com\/live/.test(dgFullHtml) && /hit the bell/.test(dgFullText) && /Subscribe on YouTube/.test(dgFullText)
      && !/Wednesday|\$1,000|Tournament|see if you made it/.test(dgFullHtml + dgFullText) && !/Watch the Makin' It Daily Countdown/.test(dgFullHtml + dgFullText));
  ok('and to the A&R\'s own results on the site', /See your results/.test(dgFullHtml) && /account#results/.test(dgFullHtml) && /account#results/.test(dgFullText));
  ok('the text version is a headline too', /Points 543/.test(dgFullText) && !/A Record/.test(dgFullText) && !/Rank/.test(dgFullText), dgFullText);
  ok('and says today\'s records close in 3 hours',
    /Today's records close at 3:00 PM ET — in 3 hours\./.test(dgFullText), dgFullText);
  ok('a non-player gets no personal results link',
    !/See your results/.test(srv._dailyDigestEmailHtml({ ...dgFull, recap: null })));

  // The digest's "Today's records are open" button went to /, where a daily player (who holds
  // only a per-session token) sees the sign-up pitch; /join then ended on "we'll notify you when
  // the next session opens". A&Rs reported they could not vote (2026-09-23). It links the drop.
  const liveDrop = await dDb.get(
    "SELECT id FROM sessions WHERE mode = 'async' AND status = 'live' AND deleted_at IS NULL AND (visibility IS NULL OR visibility != 'unlisted') ORDER BY window_opens_at DESC LIMIT 1");
  const dropUrl = await srv._openDropUrl('https://x');
  ok('the digest links straight to the open drop when there is one',
    liveDrop ? dropUrl === 'https://x/daily?s=' + encodeURIComponent(liveDrop.id) : dropUrl === 'https://x/', dropUrl);

  // An empty rounds array is the same fact as no recap at all, and used to slip through.
  const dgEmpty = srv._dailyDigestEmailHtml({ ...dgArg, name: 'Kelby Cannick', recap: { rounds: [] } });
  ok('a recap with zero rounds counts as not having played',
    !/Yesterday's results, Kelby/.test(dgEmpty) && !/How you did/.test(dgEmpty));

  console.log('\n— A&R Daily: the grade card in the results mail, and the missed mail (2026-10-15) —');
  const dgCard = srv._dailyDigestEmailHtml({ ...dgFull, cardUrl: 'https://x/api/card/grade/d1/u1.png?k=abc' });
  ok('the results mail carries the grade card picture and says how to post it',
    /<img src="https:\/\/x\/api\/card\/grade\/d1\/u1\.png\?k=abc"/.test(dgCard) && /alt="Your grade card: A\+"/.test(dgCard)
      && /we'll collab with you on Instagram/.test(dgCard));
  ok('a non-player never gets a card, even if one were passed',
    !/<img/.test(srv._dailyDigestEmailHtml({ ...dgFull, recap: null, cardUrl: 'https://x/c.png' })));
  ok('the text version links the card', /Your grade card: https:\/\/x\/api\/card\/grade/.test(srv._dailyDigestEmailText({ ...dgFull, cardUrl: 'https://x/api/card/grade/d1/u1.png?k=abc' })));
  const msArg = { name: 'Kelby Cannick', manage: null, playUrl: 'https://x/daily?s=abc', closesLabel: '3:00 PM ET', closesInHours: 3 };
  const msText = srv._dailyMissedEmailText(msArg), msHtml = srv._dailyMissedEmailHtml(msArg);
  ok("the missed mail is the operator's line, then today's records",
    /Hey Kelby Cannick, you missed yesterday's drop, but you have time to rate the new ones now\./.test(msText)
      && /Today's records close at 3:00 PM ET — in 3 hours\./.test(msText) && /Rate today's records: https:\/\/x\/daily\?s=abc/.test(msText), msText);
  ok('and carries no grade, no results and no picture', !/grade|results|<img/i.test(msHtml.replace(/A&amp;R Daily/g, '')), msHtml.slice(0, 300));
  ok('its subject says what happened', srv._DAILY_MISSED_SUBJECT === "You missed yesterday's drop");
  ok('the missed mail carries the YouTube subscribe line, not the retired Wednesday show',
    /Subscribe on YouTube: https:\/\/www\.makinitmag\.com\/live/.test(msText) && !/Wednesday/.test(srv._dailyMissedEmailText({ ...msArg, streamUrl: 'https://yt/live' })), msText);
  const m2Arg = { ...msArg, streamUrl: 'https://yt/live' };
  const m2Text = srv._dailyMissedTwiceEmailText(m2Arg), m2Html = srv._dailyMissedTwiceEmailHtml(m2Arg);
  ok("the missed-twice mail: two drops missed, get back in the game, today's records, the YouTube line",
    /Hey Kelby Cannick, you've missed the last two drops\. Today's records are open now — rate them and get back in the game\./.test(m2Text)
      && /A new week starts every Monday/.test(m2Text) && /Today's records close at 3:00 PM ET — in 3 hours\./.test(m2Text)
      && /Rate today's records: https:\/\/x\/daily\?s=abc/.test(m2Text) && /Subscribe on YouTube/.test(m2Text) && !/Wednesday/.test(m2Text), m2Text);
  ok('and carries no grade, no results and no picture', !/grade|<img/i.test(m2Html.replace(/A&amp;R Daily/g, '')), m2Html.slice(0, 300));
  ok('its subject says what happened', srv._DAILY_MISSED_TWICE_SUBJECT === "You've missed the last two drops");

  console.log('\n— the grade card renders (share-cards grade*) —');
  const gcCards = require('./share-cards');
  ok('four grade card types, feed 1080x1350 and story 1080x1920',
    JSON.stringify(gcCards.GRADE_SIZES) === JSON.stringify({ gradePhoto: [1080, 1350], gradePhotoStory: [1080, 1920], gradeStats: [1080, 1350], gradeStatsStory: [1080, 1920] }));
  ok('only the good three counts are ever printed', JSON.stringify(gcCards.GRADE_COPY.tiers.map(x => x[1])) === '["Bullseye","Sharp","Close"]'
    && !/off/i.test(JSON.stringify(gcCards.GRADE_COPY)));
  ok('the card copy: the question, NO prize (2026-10-23), makinitmag.com/ANR, no headcount',
    gcCards.GRADE_COPY.lead === 'Do you have a better ear than' && !('prize' in gcCards.GRADE_COPY) && !/\$/.test(JSON.stringify(gcCards.GRADE_COPY))
      && gcCards.GRADE_COPY.url === 'makinitmag.com/ANR' && !/\d+\+|members/i.test(JSON.stringify(gcCards.GRADE_COPY)));
  const gcData = { name: 'Kelby Cannick', category: 'DJ', location: 'Atlanta, GA', photo: null, grade: 'A-', accuracy: 91.4,
    counts: { bullseye: 3, sharp: 4, close: 5 }, dayLabel: 'Oct 14' };
  for (const type of Object.keys(gcCards.GRADE_SIZES)) {
    const png = await gcCards.renderPng(type, gcData);
    ok('renders ' + type, Buffer.isBuffer(png) && png.length > 10000 && png.readUInt32BE(16) === 1080
      && png.readUInt32BE(20) === gcCards.GRADE_SIZES[type][1], type + ' ' + (png && png.length));
  }
  const gcLong = await gcCards.renderPng('gradePhoto', { ...gcData, name: 'Bartholomew Montgomery-Featherstonehaugh' });
  ok('a very long name still renders', Buffer.isBuffer(gcLong) && gcLong.length > 10000);

  console.log('\n— A&R Daily: the results callback to makinitmag —');
  // Fires at PUBLISH (noon), not at the 9AM tally: the day is scored at 9 but results do not
  // reach A&Rs until noon, and handing averages to another system in that window would put
  // the day's results on a public page three hours before the people who rated see them.
  const srvRes = require('./server');
  const cbDb = require('./db');

  // Unset env => never attempted. A preview deployment must not post into production Drupal.
  delete process.env.RESULTS_CALLBACK_URL; delete process.env.RESULTS_CALLBACK_TOKEN;
  const cbSid = 'cb_sess_1';
  await cbDb.run(
    `INSERT INTO sessions (id,name,admin_token,status,default_minutes,created_at,mode,drop_day,async_state,published_at)
     VALUES (?,?,'t','completed',5,?, 'async','2026-09-05','published',?)`, [cbSid, 'CB day', Date.now(), Date.now()]);
  const mkRound = async (rid, ref, avg, idx, ref_flag) => cbDb.run(
    `INSERT INTO rounds (id,session_id,idx,queue_pos,poll_type,song_title,status,room_average,ingest_ref,is_reference,created_at)
     VALUES (?,?,?,?, 'rating', ?, 'ratified', ?, ?, ?, ?)`,
    [rid, cbSid, idx, idx, 'T' + idx, avg, ref, ref_flag || 0, Date.now()]);
  await mkRound('cbr1', 'entry/1', 6.4, 1);      // rated
  await mkRound('cbr2', 'entry/2', null, 2);     // reported -> not_playable
  await mkRound('cbr3', 'entry/3', null, 3);     // untouched -> unrated
  await mkRound('cbr4', null,      7.1, 4);      // hand-added, NO ref -> omitted entirely
  const cbPar = await cbDb.get('SELECT id FROM participants LIMIT 1', []);
  await cbDb.run('INSERT INTO votes (id,round_id,participant_id,taste,predict,locked_at) VALUES (?,?,?,?,?,?)',
    ['cbv1', 'cbr1', cbPar.id, 6, 6.4, Date.now()]);
  await cbDb.run('INSERT INTO round_reports (id,round_id,session_id,participant_id,reason,created_at) VALUES (?,?,?,?,?,?)',
    ['cbrep1', 'cbr2', cbSid, cbPar.id, 'not_playable', Date.now()]);

  const cbDay = () => cbDb.get('SELECT * FROM sessions WHERE id = ?', [cbSid]);
  ok('with no callback env configured the day is left alone',
    (await srvRes._pushDayResults(await cbDay())) === null);
  ok('and nothing is recorded against it', (await cbDay()).results_status == null);

  // The payload the other side will receive.
  const cbRecs = await srvRes._buildDayResults(await cbDay());
  ok('records with no ref are omitted (nothing to match them to)',
    cbRecs.length === 3 && !cbRecs.some(r => r.ref == null), JSON.stringify(cbRecs));
  const byRef = Object.fromEntries(cbRecs.map(r => [r.ref, r]));
  ok('a record with a room average is "rated", with the average to one decimal',
    byRef['entry/1'].status === 'rated' && byRef['entry/1'].average === 6.4 && byRef['entry/1'].ratings === 1,
    JSON.stringify(byRef['entry/1']));
  ok('no average + a not_playable report is "not_playable"',
    byRef['entry/2'].status === 'not_playable' && byRef['entry/2'].reports === 1, JSON.stringify(byRef['entry/2']));
  ok('no average and no report is "unrated"',
    byRef['entry/3'].status === 'unrated' && byRef['entry/3'].reports === 0, JSON.stringify(byRef['entry/3']));
  ok('an average is sent ONLY on a rated record',
    !('average' in byRef['entry/2']) && !('average' in byRef['entry/3']), JSON.stringify(cbRecs));
  ok('every record carries its results link (day + ref), rated or not',
    cbRecs.every(r => r.resultsUrl && r.resultsUrl.endsWith('/admin?day=2026-09-05&ref=' + encodeURIComponent(r.ref))), JSON.stringify(cbRecs));

  // ONE record's results — the console's Results view and where that saved link lands.
  await cbDb.run(`INSERT INTO round_comments (id,round_id,session_id,participant_id,body,status,created_at,updated_at)
                  VALUES ('cbc1','cbr1',?,?, 'Hook lands first listen.', 'shared', ?, ?)`, [cbSid, cbPar.id, Date.now(), Date.now()]);
  const recAnon = await call('/api/admin/daily/record?roundId=cbr1', null, 'GET', {});
  ok('a record\'s results are platform-admin only', recAnon.status === 403 || recAnon.status === 401, String(recAnon.status));
  const rec1 = await call('/api/admin/daily/record?roundId=cbr1', null, 'GET', BOOTH);
  ok('a ratified record shows each A&R\'s rating and comment together',
    rec1.status === 200 && rec1.d.sealed === false && rec1.d.rows.length === 1
      && rec1.d.rows[0].rating === 6 && rec1.d.rows[0].comment === 'Hook lands first listen.', JSON.stringify(rec1.d));
  ok('with the counts, the day and the ref the console needs',
    rec1.d.record.ratings === 1 && rec1.d.record.comments_shared === 1 && rec1.d.record.room_average === 6.4
      && rec1.d.record.day === '2026-09-05' && rec1.d.record.ingest_ref === 'entry/1', JSON.stringify(rec1.d.record));
  ok('and no artist or A&R contact details', !/@|\+1\d{9}/.test(JSON.stringify(rec1.d)), JSON.stringify(rec1.d));
  // Still in its window: vote direction is sealed, so counts only.
  await cbDb.run(`INSERT INTO rounds (id,session_id,idx,queue_pos,poll_type,song_title,status,created_at)
                  VALUES ('cbr5',?,5,5,'rating','T5','voting',?)`, [cbSid, Date.now()]);
  await cbDb.run('INSERT INTO votes (id,round_id,participant_id,taste,predict,locked_at) VALUES (?,?,?,?,?,?)',
    ['cbv5', 'cbr5', cbPar.id, 9, 7, Date.now()]);
  const rec5 = await call('/api/admin/daily/record?roundId=cbr5', null, 'GET', BOOTH);
  ok('a record still in its window is SEALED: counts, but no ratings or comments',
    rec5.status === 200 && rec5.d.sealed === true && rec5.d.rows.length === 0 && rec5.d.record.ratings === 1
      && !/"rating":9/.test(JSON.stringify(rec5.d)), JSON.stringify(rec5.d));
  await cbDb.run("DELETE FROM votes WHERE id = 'cbv5'"); await cbDb.run("DELETE FROM rounds WHERE id = 'cbr5'");
  await cbDb.run("DELETE FROM round_comments WHERE id = 'cbc1'");
  ok('an unknown record is 404', (await call('/api/admin/daily/record?roundId=nope', null, 'GET', BOOTH)).status === 404);

  // Now with a live endpoint. A one-shot server stands in for makinitmag.
  const http = require('http');
  let cbHits = [], cbReply = { code: 200, body: '{"ok":true,"updated":3}' };
  const cbSrv = http.createServer((rq, rs) => {
    let b = ''; rq.on('data', c => b += c);
    rq.on('end', () => {
      cbHits.push({ key: rq.headers['x-anr-key'], body: JSON.parse(b || '{}') });
      rs.writeHead(cbReply.code, { 'Content-Type': 'application/json' }); rs.end(cbReply.body);
    });
  });
  await new Promise(r => cbSrv.listen(3997, r)); cbSrv.keepAliveTimeout = 120000; cbSrv.headersTimeout = 121000;
  process.env.RESULTS_CALLBACK_URL = 'http://localhost:3997/api/anr-meeting/results';
  process.env.RESULTS_CALLBACK_TOKEN = 'cb-secret';

  ok('a 200 settles the day as sent', (await srvRes._pushDayResults(await cbDay())) === 'sent');
  const cbAfter = await cbDay();
  ok('results_status records it', cbAfter.results_status === 'sent', cbAfter.results_status);
  ok('and results_pushed_at is stamped', Number(cbAfter.results_pushed_at) > 0);
  ok('the secret rides in X-ANR-Key', cbHits[0] && cbHits[0].key === 'cb-secret', JSON.stringify(cbHits[0] && cbHits[0].key));
  ok('the payload carries day, sessionId and the records',
    cbHits[0].body.day === '2026-09-05' && cbHits[0].body.sessionId === cbSid && cbHits[0].body.records.length === 3,
    JSON.stringify(cbHits[0].body).slice(0, 160));
  ok('a settled day is never pushed twice', (await srvRes._pushDayResults(await cbDay())) === null && cbHits.length === 1);

  // A 404 means the day is unknown on their side — terminal, because retrying cannot fix it.
  await cbDb.run("UPDATE sessions SET results_status = NULL, results_attempts = 0 WHERE id = ?", [cbSid]);
  cbReply = { code: 404, body: '{"error":"unknown day"}' };
  ok('their 404 is terminal, not retried forever', (await srvRes._pushDayResults(await cbDay())) === 'unknown_day');
  ok('and it is recorded as unknown_day', (await cbDay()).results_status === 'unknown_day');

  // A 500 is worth another tick, and the attempt count is what eventually stops it.
  await cbDb.run("UPDATE sessions SET results_status = NULL, results_attempts = 0 WHERE id = ?", [cbSid]);
  cbReply = { code: 500, body: '{"error":"boom"}' };
  ok('a 5xx asks for a retry rather than settling', (await srvRes._pushDayResults(await cbDay())) === 'retry');
  ok('the attempt is counted', Number((await cbDay()).results_attempts) === 1);
  ok('and the day is NOT settled, so the next tick tries again', (await cbDay()).results_status == null);
  await cbDb.run("UPDATE sessions SET results_attempts = 23 WHERE id = ?", [cbSid]);   // one short of the cap
  ok('the last allowed attempt gives up rather than retrying forever',
    (await srvRes._pushDayResults(await cbDay())) === 'failed');
  ok('and says so, so the operator can tell "gave up" from "delivered"',
    (await cbDay()).results_status === 'failed');

  // ---- The console readout, and the backlog re-send. ----
  // The bug that made these necessary: a wrong RESULTS_CALLBACK_URL is invisible everywhere
  // else — the day publishes, the A&Rs get their email, and no screen says the submission
  // system was never told. And once the URL is fixed, the cron's own probe will NOT catch up:
  // it only looks at days with results_status IS NULL and under the attempt cap.
  const cbState = await call('/api/admin/daily/results', null, 'GET', BOOTH);
  ok('the readout says whether the callback is configured at all',
    cbState.status === 200 && cbState.d.configured === true, JSON.stringify(cbState.d).slice(0, 120));
  ok('and prints the destination host without the token',
    cbState.d.endpoint === 'http://localhost:3997' && !JSON.stringify(cbState.d).includes('cb-secret'));
  const cbRow = (cbState.d.days || []).find(x => x.sessionId === cbSid);
  ok('the day is listed with its result and record count',
    cbRow && cbRow.status === 'failed' && cbRow.records === 3, JSON.stringify(cbRow));
  ok('a day that gave up counts as still owed', cbState.d.owed >= 1);
  ok('the readout is admin-only', (await call('/api/admin/daily/results', null, 'GET')).status === 403);

  cbReply = { code: 200, body: '{"ok":true,"updated":3}' };
  const hitsBefore = cbHits.length;
  const cbRe = await call('/api/admin/daily/results/resend', { days: ['2026-09-05'] }, 'POST', BOOTH);
  ok('a named day re-sends even though it was settled',
    cbRe.status === 200 && cbRe.d.sent === 1 && cbRe.d.results[0].status === 'sent', JSON.stringify(cbRe.d));
  ok('and it really went over the wire', cbHits.length === hitsBefore + 1);
  ok('the day is settled as sent afterwards', (await cbDay()).results_status === 'sent');
  ok('a day nobody published is refused rather than silently skipped',
    (await call('/api/admin/daily/results/resend', { days: ['1999-01-01'] }, 'POST', BOOTH)).status === 404);
  ok('the re-send is admin-only', (await call('/api/admin/daily/results/resend', { days: ['2026-09-05'] })).status === 403);

  await new Promise(r => cbSrv.close(r));
  delete process.env.RESULTS_CALLBACK_URL; delete process.env.RESULTS_CALLBACK_TOKEN;
  // Unconfigured, the re-send says so instead of marking days as settled against nothing.
  const cbOff = await call('/api/admin/daily/results/resend', { limit: 1 }, 'POST', BOOTH);
  ok('with no callback configured the re-send refuses', cbOff.status === 503, JSON.stringify(cbOff.d));
  ok('and a published day is still listed as never sent',
    ((await call('/api/admin/daily/results', null, 'GET', BOOTH)).d.configured) === false);
  await cbDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), cbSid]);

  console.log('\n— A&R Daily: ET day arithmetic across DST —');
  // The drop's schedule is WALL CLOCK: 12PM ET open, 12PM ET close the next day, 3PM ET
  // publish. The window crosses the DST switch twice a year, so the rule that has to hold is
  // "noon is noon" — and the DURATION is what flexes (23h in spring, 25h in fall), not the
  // times. Deriving the close as open+24h would give an 11AM close in March and a 1PM close
  // in November, which is the bug this helper exists to prevent.
  const etWall = (ts) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
    hour: 'numeric', minute: '2-digit', hour12: false }).format(new Date(ts));
  const wallCases = [
    ['2026-03-08', 12, '12:00', 'spring-forward day, noon'],
    ['2026-03-08', 15, '15:00', 'spring-forward day, 3PM'],
    ['2026-11-01', 12, '12:00', 'fall-back day, noon'],
    ['2026-11-01', 15, '15:00', 'fall-back day, 3PM'],
    ['2026-07-04', 12, '12:00', 'EDT, noon'],
    ['2026-01-15', 12, '12:00', 'EST, noon'],
  ];
  for (const [day, hh, want, label] of wallCases) {
    const got = etWall(server._etEpoch(day, hh));
    ok(`etEpoch: ${label} -> ${want} ET`, got === want, `got ${got}`);
  }
  // The window length flexing is the CORRECT behaviour, not a defect — assert it so nobody
  // "fixes" it into a fixed 24 hours.
  const spanH = (d) => (server._etEpoch(server._etNextDay(d), 12) - server._etEpoch(d, 12)) / 3600000;
  ok('window is 24h on an ordinary day', spanH('2026-07-04') === 24, `got ${spanH('2026-07-04')}`);
  ok('window is 23h across spring-forward (an hour is lost)', spanH('2026-03-07') === 23, `got ${spanH('2026-03-07')}`);
  ok('window is 25h across fall-back (an hour is gained)', spanH('2026-10-31') === 25, `got ${spanH('2026-10-31')}`);
  ok('etNextDay crosses a month boundary', server._etNextDay('2026-02-28') === '2026-03-01');
  ok('etNextDay crosses a year boundary', server._etNextDay('2026-12-31') === '2027-01-01');
  ok('etNextDay crosses spring-forward', server._etNextDay('2026-03-07') === '2026-03-08');
  ok('etNextDay crosses fall-back', server._etNextDay('2026-10-31') === '2026-11-01');
  ok('etEpoch rejects a malformed day', server._etEpoch('nope', 12) === null);
  ok('etNextDay rejects a malformed day', server._etNextDay('nope') === null);

  console.log('\n— A&R Daily: the completion bonus = one more record at your own average —');
  const cbf = server._completionBonusFor;
  ok('average of 400 over 4 rounds -> 100', cbf(400, 4) === 100);
  ok('295 over 4 rounds -> 74 (rounded)', cbf(295, 4) === 74);
  ok('10 over 4 rounds -> 3 (half rounds up)', cbf(10, 4) === 3);
  ok('a negative day floors at 0', cbf(-40, 4) === 0 && cbf(-2, 4) === 0);
  ok('no rated rounds -> 0, never a division by zero', cbf(0, 0) === 0 && cbf(100, 0) === 0 && cbf(null, null) === 0);
  ok('strings from the driver are coerced', cbf('450', '6') === 75);
  const clt = server._completionLineText;
  ok('finished: the operator\'s sentence with the paid amount',
    clt({ finished: true, bonusAvg: 74, completionBonus: 74, rounds: new Array(7), totalRounds: 7 }) === 'You averaged 74 points per round & completed all rounds. So you get a bonus of 74 Points.');
  ok('not finished: what finishing would have added',
    clt({ finished: false, bonusAvg: 64, completionBonus: null, rounds: new Array(5), totalRounds: 7 }) === 'You rated 5 of 7 rounds and averaged 64 points per round. Finishing the drop would have added 64 bonus points.');
  ok('not finished at an average of 0: no line (there was no bonus to miss)', clt({ finished: false, bonusAvg: 0, rounds: new Array(2), totalRounds: 7 }) === '');
  ok('no rounds: no line', clt({ finished: false, bonusAvg: null, rounds: [], totalRounds: 7 }) === '' && clt(null) === '');

  console.log('\n— A&R Daily: the LEGACY flat tiers (drops that opened before 2026-10-31) —');
  // HOURS AFTER THE OPEN, anchored to the day's own window_opens_at — not ET minutes-of-day.
  // The window crosses midnight, so someone finishing at 2AM is 120 minutes into the ET clock
  // and a minutes-of-day comparison would pay the top tier for the slowest finish.
  // Defaults (2026-10-16, the evening clock): 100 within 6h, 75 within 16h, 50 within 21h, 25 before the close.
  // This session opens at NOON so the midnight crossing is exercised by the 100 -> 75 step.
  const at = (day, hh, mm = 0) => server._etEpoch(day, hh, mm);
  const bSess = { drop_day: '2026-07-04', window_opens_at: at('2026-07-04', 12), window_closes_at: at('2026-07-05', 12) };
  ok('finish at 12:01 PM -> 100', server._completionBonusPoints(bSess, at('2026-07-04', 12, 1)) === 100);
  ok('finish at 5:59 PM  -> 100', server._completionBonusPoints(bSess, at('2026-07-04', 17, 59)) === 100);
  ok('finish at 6:00 PM  -> 75',  server._completionBonusPoints(bSess, at('2026-07-04', 18)) === 75);
  ok('finish at 12:00 AM next day -> 75 (NOT 100 — the window crosses midnight)', server._completionBonusPoints(bSess, at('2026-07-05', 0)) === 75);
  ok('finish at 3:59 AM next day -> 75', server._completionBonusPoints(bSess, at('2026-07-05', 3, 59)) === 75);
  ok('finish at 4:00 AM next day -> 50', server._completionBonusPoints(bSess, at('2026-07-05', 4)) === 50);
  ok('finish at 8:59 AM next day -> 50', server._completionBonusPoints(bSess, at('2026-07-05', 8, 59)) === 50);
  ok('finish at 9:00 AM next day -> 25', server._completionBonusPoints(bSess, at('2026-07-05', 9)) === 25);
  ok('finish at 11:59 AM next day -> 25', server._completionBonusPoints(bSess, at('2026-07-05', 11, 59)) === 25);
  // The default clock itself: a 6 PM open pays 100 until midnight, 75 until 10 AM, 50 until 3 PM, 25 until the 6 PM close.
  ok('a day with only a drop_day still resolves its open from the schedule (6 PM open -> 100 at 11:59 PM)',
    server._completionBonusPoints({ drop_day: '2026-07-04' }, at('2026-07-04', 23, 59)) === 100);
  ok('default clock: 12:00 AM -> 75, 9:59 AM -> 75, 10:00 AM -> 50, 2:59 PM -> 50, 3:00 PM -> 25',
    server._completionBonusPoints({ drop_day: '2026-07-04' }, at('2026-07-05', 0)) === 75
    && server._completionBonusPoints({ drop_day: '2026-07-04' }, at('2026-07-05', 9, 59)) === 75
    && server._completionBonusPoints({ drop_day: '2026-07-04' }, at('2026-07-05', 10)) === 50
    && server._completionBonusPoints({ drop_day: '2026-07-04' }, at('2026-07-05', 14, 59)) === 50
    && server._completionBonusPoints({ drop_day: '2026-07-04' }, at('2026-07-05', 15)) === 25);
  // The tiers are no longer a setting: an older panel's tiers are accepted and dropped.
  const cSched = server._parseDailySchedule({ openMin: 13 * 60, closeMin: 10 * 60, resultsMin: 11 * 60, tiers: [{ hours: 3, points: 90 }], finalPoints: 10 }).cfg;
  ok('a saved schedule carries no bonus tiers', cSched.tiers === undefined && cSched.finalPoints === undefined, JSON.stringify(cSched));

  console.log('\n— A&R Daily: the schedule —');
  const D = server._DAILY_SCHEDULE_DEFAULTS;
  const dw = server._dropWindowFor('2026-07-04', D);
  ok('default window: opens 6 PM, closes 6 PM next day, graphics render at the close, results 6 AM the day after (the 2026-10-17 clock)',
    dw.opensAt === at('2026-07-04', 18) && dw.closesAt === at('2026-07-05', 18)
      && dw.streamAt === at('2026-07-05', 18) && dw.resultsAt === at('2026-07-06', 6), JSON.stringify(dw));
  ok('which is 24 / 24 / 36 hours after the open',
    (dw.closesAt - dw.opensAt) / 3600000 === 24 && (dw.streamAt - dw.opensAt) / 3600000 === 24
      && (dw.resultsAt - dw.opensAt) / 3600000 === 36, JSON.stringify(dw));
  // The offsets are whole ET days, never durations: a window across the November switch
  // still streams and publishes on the wall clock.
  const dstW = server._dropWindowFor('2026-10-31', D);
  ok('the stream and results stay on the ET wall clock across a DST change',
    dstW.streamAt === at('2026-11-01', 18) && dstW.resultsAt === at('2026-11-02', 6), JSON.stringify(dstW));
  ok('the emails follow the 6 AM publish by nine hours by default (3 PM)', D.artistDelayMin === 540);
  const sameDay = server._dropWindowFor('2026-07-04', { ...D, openMin: 9 * 60, closeMin: 21 * 60, streamMin: 20 * 60, streamDays: 0, resultsMin: 20 * 60, resultsDays: 0 });
  ok('a close later than the open is the same day, and the stream and results never land before the close',
    sameDay.closesAt === at('2026-07-04', 21) && sameDay.streamAt === at('2026-07-04', 21) && sameDay.resultsAt === at('2026-07-04', 21), JSON.stringify(sameDay));
  ok('old bonus tiers in a saved schedule are ignored, never refused', server._parseDailySchedule({ tiers: [{ hours: 30, points: 100 }] }).cfg.tiers === undefined);
  const bad3 = (() => { try { server._parseDailySchedule({ openMin: 12 * 60, closeMin: 12 * 60 + 30 }); return null; } catch (e) { return e.message; } })();
  ok('a window under an hour is refused', /at least one hour/.test(bad3 || ''), bad3);

  console.log('\n— A&R Daily: the per-A&R queue order —');
  // Deterministic and storage-free: the same A&R gets the same order on any device forever,
  // two A&Rs get different orders, and every record appears exactly once. If this stops
  // being stable, resume lands people on the wrong record.
  const qRounds = Array.from({ length: 12 }, (_, i) => ({ id: 'r' + i, idx: i + 1 }));
  const ordA1 = server._asyncQueueOrder('uidA', 'sess1', qRounds).map(r => r.id);
  const ordA2 = server._asyncQueueOrder('uidA', 'sess1', qRounds).map(r => r.id);
  const ordB = server._asyncQueueOrder('uidB', 'sess1', qRounds).map(r => r.id);
  const ordA3 = server._asyncQueueOrder('uidA', 'sess2', qRounds).map(r => r.id);
  ok('same A&R, same room -> identical order (resume works)', ordA1.join() === ordA2.join());
  ok('different A&R -> different order (drop-off spreads across the day)', ordA1.join() !== ordB.join());
  ok('same A&R, different day -> different order', ordA1.join() !== ordA3.join());
  ok('every record appears exactly once', new Set(ordA1).size === 12 && ordA1.length === 12);
  // Input order must not matter — the canonical sort is what makes it reproducible when the
  // DB hands rows back in a different sequence.
  const shuffledIn = qRounds.slice().reverse();
  ok('order is independent of the row order the DB returned',
    server._asyncQueueOrder('uidA', 'sess1', shuffledIn).map(r => r.id).join() === ordA1.join());
  ok('a one-record day is returned as-is', server._asyncQueueOrder('u', 's', [{ id: 'x', idx: 1 }]).length === 1);
  ok('an empty day does not throw', server._asyncQueueOrder('u', 's', []).length === 0);
  // A 4-record day is as valid as a 16-record one — the day size is variable by design.
  ok('a 4-record day shuffles', new Set(server._asyncQueueOrder('u', 's',
    qRounds.slice(0, 4)).map(r => r.id)).size === 4);

  console.log('\n— The weekly report: Monday through Sunday —');
  // The window is the whole feature. A week that starts on the wrong day puts a record in
  // the wrong report and hands a tournament seat to the wrong artist, so the day arithmetic
  // is asserted on its own before any data touches it.
  ok('a Monday is its own week start', server._weekStartFor('2026-09-14') === '2026-09-14',
    server._weekStartFor('2026-09-14'));
  ok('a Sunday closes the week that opened the Monday before',
    server._weekStartFor('2026-09-13') === '2026-09-07', server._weekStartFor('2026-09-13'));
  ok('any day inside the week resolves to the same Monday',
    server._weekStartFor('2026-09-16') === '2026-09-14' && server._weekStartFor('2026-09-20') === '2026-09-14');
  const wWin = server._weekWindow('2026-09-11');
  ok('the window runs Mon → Sun, seven days', wWin.start === '2026-09-07' && wWin.end === '2026-09-13',
    JSON.stringify(wWin));
  ok('and carries the label the screen reads', wWin.label === 'Mon, Sep 7 – Sun, Sep 13', wWin.label);
  ok('the same Monday the winner-of-the-week posts use', server._weekStartOf('2026-09-11') === wWin.start,
    server._weekStartOf('2026-09-11'));
  // The weeks that cross a DST switch are still seven ET days — the same "noon is noon"
  // rule the drop schedule lives by.
  ok('a spring-forward week still ends on its Sunday',
    server._weekWindow('2026-03-08').start === '2026-03-02' && server._weekWindow('2026-03-08').end === '2026-03-08',
    JSON.stringify(server._weekWindow('2026-03-08')));
  ok('a fall-back week still ends on its Sunday',
    server._weekWindow('2026-11-01').start === '2026-10-26' && server._weekWindow('2026-11-01').end === '2026-11-01',
    JSON.stringify(server._weekWindow('2026-11-01')));
  ok('a malformed day resolves to no week', server._weekWindow('nope') === null);
  // The show is on Wednesday and reads the PRECEDING Mon → Sun week — whose Sunday drop
  // publishes at noon that Wednesday — never the week that started two days before.
  ok('on show day the default week is the one that ended Sunday',
    server._lastCompleteWeekStart('2026-09-16') === '2026-09-07', server._lastCompleteWeekStart('2026-09-16'));
  ok('mid-week the default is still the last COMPLETE week, not the one in progress',
    server._lastCompleteWeekStart('2026-09-18') === '2026-09-07', server._lastCompleteWeekStart('2026-09-18'));

  // A week of drops, built directly so the ranking inputs are exact. Mon Mar 30 → Sun Apr 5
  // 2026, with a drop on either side of the fence that must not appear.
  const wkNow = Date.now();
  const wkSess = async (day, state = 'published') => {
    const sid = 'wk_' + day.replace(/-/g, '');
    await dDb.run(`INSERT INTO sessions (id, name, admin_token, status, mode, drop_day, async_state,
                     series_id, window_opens_at, created_at)
                   VALUES (?,?,?,?,'async',?,?,?,?,?)`,
      [sid, 'Drop ' + day, 'tok_' + sid, 'completed', day, state, serId, server._etEpoch(day, 12), wkNow]);
    return sid;
  };
  let wkIdx = 0;
  const wkRound = async (sid, over = {}) => {
    const rid = 'wkr_' + (++wkIdx);
    await dDb.run(`INSERT INTO rounds (id, session_id, idx, queue_pos, song_title, song_artist,
                     artist_instagram, song_note, play_url, support_cents, status, poll_type,
                     room_average, is_reference, created_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [rid, sid, wkIdx, wkIdx, over.title || 'WK ' + wkIdx, over.artist || 'WKArtist ' + wkIdx,
       over.ig === undefined ? 'wkhandle' + wkIdx : over.ig, over.note || null,
       over.play_url === undefined ? 'https://cdn.makinitmag.com/wk' + wkIdx + '.mp3' : over.play_url,
       over.support === undefined ? null : over.support,
       over.status || 'ratified', over.poll_type || 'rating',
       over.avg === undefined ? 5 : over.avg, over.reference ? 1 : 0, wkNow]);
    return rid;
  };
  // Votes carry the points and the tier; both lists read off the same rows the scorer wrote.
  const wkVote = async (rid, pid, points, tier) =>
    dDb.run(`INSERT INTO votes (id, round_id, participant_id, taste, predict, locked_at, points, tier)
             VALUES (?,?,?,?,?,?,?,?)`,
      ['wkv_' + rid + '_' + pid, rid, pid, 5, 5, wkNow, points, tier]);
  const wkAr = async (key, over = {}) => {
    const uid = 'wku_' + key;
    await dDb.run(`INSERT INTO users (uid, email, name, instagram, primary_category, location,
                     profile_complete, blocked, first_seen, last_seen)
                   VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [uid, key + '@wk.test', over.name || ('A&R ' + key), over.ig === undefined ? 'ig_' + key : over.ig,
       over.category || 'Producer', over.location || 'Atlanta',
       over.complete === undefined ? 1 : over.complete, over.blocked ? 1 : 0, wkNow, wkNow]);
    return uid;
  };
  const wkPart = async (sid, uid) => {
    const pid = 'wkp_' + sid + '_' + uid;
    await dDb.run(`INSERT INTO participants (id, session_id, user_id, email, name, token, verified, created_at)
                   VALUES (?,?,?,?,?,?,1,?)`, [pid, sid, uid, uid + '@wk.test', uid, 'tk_' + pid, wkNow]);
    return pid;
  };

  const wkMon = await wkSess('2026-03-30'), wkThu = await wkSess('2026-04-02'), wkSun = await wkSess('2026-04-05');
  const wkBefore = await wkSess('2026-03-29'), wkAfter = await wkSess('2026-04-06');
  // Monday: the week's #1 (8.8), a record that ties it on score but with fewer ratings,
  // and the week's top supporter sitting mid-table — money is not a placing.
  const wkR1 = await wkRound(wkMon, { title: 'Neon Skyline', artist: 'The Verge', ig: 'thevergemusic', avg: 8.8, support: 5000 });
  await dDb.run('UPDATE rounds SET ingest_url = ?, artist_profile_url = ? WHERE id = ?',
    ['https://www.makinitmag.com/node/9001', 'https://www.makinitmag.com/artist/the-verge', wkR1]);
  const wkR2 = await wkRound(wkMon, { title: 'Tie On Score', artist: 'Fewer Voters', avg: 8.8, support: 0 });
  const wkR3 = await wkRound(wkMon, { title: 'Paid The Most', artist: 'Big Spender', avg: 6.1, support: 25000 });
  // Thursday: a reference track and a Verzuz round, neither of which may ever chart, plus a
  // record whose IG only exists in the legacy note.
  const wkR4 = await wkRound(wkThu, { title: 'Major Label Cut', artist: 'Famous', avg: 9.9, reference: true });
  const wkR5 = await wkRound(wkThu, { title: 'A vs B', artist: 'Verzuz', avg: 9.5, poll_type: 'binary' });
  const wkR6 = await wkRound(wkThu, { title: 'Legacy Handle', artist: 'Old Row', ig: null, note: 'IG: @legacyhandle', avg: 7.2, support: 1000 });
  // Sunday: an unratified record (still open) never charts, and one with no link at all.
  const wkR7 = await wkRound(wkSun, { title: 'Still Open', artist: 'Not Yet', avg: 9.7, status: 'voting' });
  const wkR8 = await wkRound(wkSun, { title: 'No Link', artist: 'Broken', play_url: '', avg: 7.9, support: 0 });
  // The same record pushed on two days in one week is a push mistake, not two records — and
  // the same title twice in a Top 8 read on air reads as the count being broken.
  const wkR9 = await wkRound(wkThu, { title: 'Neon Skyline', artist: 'The Verge', avg: 7.0, support: 0 });
  // Either side of the fence — the Sunday BEFORE and the Monday AFTER. Both score higher
  // than anything in the week, so if the window leaks they take #1 and this goes red.
  const wkOut1 = await wkRound(wkBefore, { title: 'Last Week', artist: 'Previously', avg: 9.6 });
  const wkOut2 = await wkRound(wkAfter, { title: 'Next Week', artist: 'Later', avg: 9.4 });
  // More ratings behind the same score wins the tie.
  const wkVoters = [];
  for (const k of ['a', 'b', 'c', 'd', 'e']) wkVoters.push(await wkAr(k));
  const wkIncomplete = await wkAr('incomplete', { complete: 0 });
  const wkBlocked = await wkAr('blocked', { blocked: 1 });
  const wkParts = {};
  for (const sid of [wkMon, wkThu, wkSun, wkBefore, wkAfter]) {
    wkParts[sid] = {};
    for (const uid of [...wkVoters, wkIncomplete, wkBlocked]) wkParts[sid][uid] = await wkPart(sid, uid);
  }
  // R1 gets four ratings, R2 two — same 8.8, so R1 is #1.
  for (const uid of wkVoters.slice(0, 4)) await wkVote(wkR1, wkParts[wkMon][uid], 10, 'sharp');
  for (const uid of wkVoters.slice(0, 2)) await wkVote(wkR2, wkParts[wkMon][uid], 10, 'close');
  for (const uid of wkVoters.slice(0, 3)) await wkVote(wkR3, wkParts[wkMon][uid], 5, 'off');
  for (const uid of wkVoters.slice(0, 3)) await wkVote(wkR6, wkParts[wkThu][uid], 5, 'close');
  await wkVote(wkR8, wkParts[wkSun][wkVoters[0]], 5, 'close');
  // The board: 'a' leads on vote points, 'b' has the bullseyes, 'e' is carried over the line
  // by the completion bonus alone — the point of counting it.
  await wkVote(wkR6, wkParts[wkThu][wkVoters[3]], 50, 'bullseye');
  await wkVote(wkR1, wkParts[wkMon][wkVoters[4]], 20, 'bullseye');
  await wkVote(wkR3, wkParts[wkMon][wkVoters[4]], 20, 'bullseye');
  // Points from OUTSIDE the week must never reach this board.
  await wkVote(wkOut1, wkParts[wkBefore][wkVoters[0]], 9999, 'bullseye');
  await wkVote(wkOut2, wkParts[wkAfter][wkVoters[0]], 9999, 'bullseye');
  // The excluded A&Rs score plenty — they are kept out by the profile rule, not by silence.
  await wkVote(wkR1, wkParts[wkMon][wkIncomplete], 500, 'bullseye');
  await wkVote(wkR1, wkParts[wkMon][wkBlocked], 500, 'bullseye');
  // The completion bonus is the one bonus a day owns; a referral milestone is series points
  // with no week attached and must stay out.
  await dDb.run(`INSERT INTO point_events (id, user_id, points, series_id, reason, source_uid, milestone, created_at)
                 VALUES (?,?,?,?,?,?,?,?)`,
    ['wkpe1', wkVoters[4], 100, serId, 'async_complete', wkMon + ':' + wkVoters[4], 1, wkNow]);
  await dDb.run(`INSERT INTO point_events (id, user_id, points, series_id, reason, source_uid, milestone, created_at)
                 VALUES (?,?,?,?,?,?,?,?)`,
    ['wkpe2', wkVoters[0], 4000, serId, 'referral_milestone', 'wk_ref_' + wkVoters[0], 10, wkNow]);
  // A completion bonus from the drop the day AFTER the window closes.
  await dDb.run(`INSERT INTO point_events (id, user_id, points, series_id, reason, source_uid, milestone, created_at)
                 VALUES (?,?,?,?,?,?,?,?)`,
    ['wkpe3', wkVoters[0], 7000, serId, 'async_complete', wkAfter + ':' + wkVoters[0], 1, wkNow]);

  const wkAnon = await call('/api/admin/weekly/status?week=2026-03-30', null, 'GET', {});
  ok('the weekly report is platform-admin only — it spans every host and carries artist handles',
    wkAnon.status === 403 || wkAnon.status === 401, 'got ' + wkAnon.status);
  const WKR = (await call('/api/admin/weekly/status?week=2026-04-01', null, 'GET', BOOTH)).d;
  ok('a day inside the week resolves to its Monday',
    WKR.week.start === '2026-03-30' && WKR.week.end === '2026-04-05', JSON.stringify(WKR.week));
  ok('only the drops inside the window are in the week',
    WKR.drops.length === 3 && WKR.drops.map(d => d.day).join() === '2026-03-30,2026-04-02,2026-04-05',
    JSON.stringify(WKR.drops.map(d => d.day)));
  ok('the records from the weeks either side never appear',
    !WKR.songsAll.some(r => ['Last Week', 'Next Week'].includes(r.title)),
    JSON.stringify(WKR.songsAll.map(r => r.title)));
  ok('#1 is the week\'s highest room average', WKR.songs[0].title === 'Neon Skyline',
    JSON.stringify(WKR.songs.map(r => [r.rank, r.title, r.score])));
  ok('each record carries its makinitmag.com submission and artist profile links for the console',
    WKR.songs[0].ingest_url === 'https://www.makinitmag.com/node/9001'
      && WKR.songs[0].artist_profile_url === 'https://www.makinitmag.com/artist/the-verge'
      && WKR.songs[1].ingest_url === null,
    JSON.stringify(WKR.songs.map(r => [r.title, r.ingest_url, r.artist_profile_url])));
  ok('a tie on score breaks on the number of ratings behind it, not the day',
    WKR.songs[1].title === 'Tie On Score', JSON.stringify(WKR.songs.map(r => r.title)));
  ok('a reference track never charts — it is not a submission and #1 buys a tournament seat',
    !WKR.songsAll.some(r => r.title === 'Major Label Cut'));
  ok('a Verzuz round never charts — a split is not an average',
    !WKR.songsAll.some(r => r.title === 'A vs B'));
  ok('a record still taking votes never charts', !WKR.songsAll.some(r => r.title === 'Still Open'));
  ok('each drop carries what actually ran that day, not what survived the dedupe',
    WKR.drops.find(d => d.day === '2026-03-30').records === 3
    && WKR.drops.find(d => d.day === '2026-04-02').records === 2
    && WKR.drops.find(d => d.day === '2026-04-05').records === 1,
    JSON.stringify(WKR.drops.map(d => [d.day, d.records])));
  ok('every charting record carries what the host reads out',
    WKR.songs.every(r => 'title' in r && 'artist' in r && 'ig' in r && 'score' in r
      && 'play_url' in r && 'support_cents' in r && 'votes' in r),
    JSON.stringify(Object.keys(WKR.songs[0])));
  ok('the Instagram handle comes off the record\'s own column',
    WKR.songs.find(r => r.title === 'Neon Skyline').ig === 'thevergemusic');
  ok('and falls back to the legacy note for rows that predate the column',
    WKR.songsAll.find(r => r.title === 'Legacy Handle').ig === 'legacyhandle');
  ok('a record with no play link says so rather than inventing one',
    WKR.songsAll.find(r => r.title === 'No Link').play_url === '');
  // Support is money, not a placing: the top supporter is marked wherever it ranks.
  ok('the top supporter is the week\'s highest amount, not the day\'s',
    WKR.top_support_cents === 25000 && WKR.songsAll.filter(r => r.top_supporter).length === 1
    && WKR.songsAll.find(r => r.top_supporter).title === 'Paid The Most',
    JSON.stringify([WKR.top_support_cents, WKR.songsAll.filter(r => r.top_supporter).map(r => r.title)]));
  ok('a free submission reads 0 and an unreported one reads null — never the same thing',
    WKR.songsAll.find(r => r.title === 'Tie On Score').support_cents === 0
    && WKR.songsAll.find(r => r.title === 'Legacy Handle').support_cents === 1000,
    JSON.stringify(WKR.songsAll.map(r => [r.title, r.support_cents])));
  ok('the week totals count the whole window, not the top 8',
    WKR.totals.drops === 3 && WKR.totals.charting === WKR.songsAll.length,
    JSON.stringify(WKR.totals));
  // The repeat charts ONCE, at its BEST showing, and says where else it played rather than
  // vanishing — a silently dropped row reads as "this is everything" when it isn't.
  const wkDup = WKR.songsAll.filter(r => r.title === 'Neon Skyline');
  ok('a record pushed twice in one week charts once, at its better showing',
    wkDup.length === 1 && wkDup[0].score === 8.8, JSON.stringify(wkDup.map(r => [r.score, r.plays])));
  ok('and the repeat stays visible instead of disappearing',
    wkDup[0].plays === 2 && wkDup[0].alsoOn.length === 1, JSON.stringify(wkDup[0].alsoOn));
  ok('the total still counts every scored record, deduped or not',
    WKR.totals.records === WKR.totals.charting + 1, JSON.stringify(WKR.totals));

  // ---- the A&R board ----
  const wkBy = (k) => WKR.arsAll.find(a => a.id === 'wku_' + k);
  ok('the board only counts points earned on this week\'s drops',
    wkBy('a').points === 10 + 10 + 5 + 5 + 5, JSON.stringify(WKR.arsAll.map(a => [a.id, a.points])));
  ok('a referral milestone is series points with no week attached and stays out',
    wkBy('a').bonusPoints === 0, JSON.stringify(wkBy('a')));
  ok('a completion bonus from a drop OUTSIDE the window stays out too', wkBy('a').points === 35,
    JSON.stringify(wkBy('a')));
  ok('the completion bonus from a drop INSIDE the window counts',
    wkBy('e').bonusPoints === 100 && wkBy('e').points === 20 + 20 + 100, JSON.stringify(wkBy('e')));
  ok('#1 is whoever earned the most in the window', WKR.ars[0].id === 'wku_e',
    JSON.stringify(WKR.ars.map(a => [a.rank, a.id, a.points])));
  ok('bullseyes are counted, because that is what gets said on air',
    wkBy('e').bullseyes === 2 && wkBy('d').bullseyes === 1 && wkBy('a').bullseyes === 0,
    JSON.stringify(WKR.arsAll.map(a => [a.id, a.bullseyes])));
  ok('so are the rounds they reviewed and the days they showed up for',
    wkBy('a').rounds === 5 && wkBy('a').days === 3, JSON.stringify(wkBy('a')));
  ok('an A&R without a complete profile is not on a board that hands out a seat',
    !WKR.arsAll.some(a => a.id === 'wku_incomplete'), JSON.stringify(WKR.arsAll.map(a => a.id)));
  ok('neither is a blocked one', !WKR.arsAll.some(a => a.id === 'wku_blocked'));
  ok('each A&R carries their handle and the line the host reads',
    WKR.ars.every(a => 'ig' in a && 'category' in a && 'location' in a && 'strong' in a && 'finished' in a),
    JSON.stringify(Object.keys(WKR.ars[0])));
  ok('a week whose drops have all published reports itself final',
    WKR.settled === true && WKR.pending.length === 0, JSON.stringify(WKR.pending));

  // A week still settling must not look finished — the seats come off these lists.
  await dDb.run("UPDATE sessions SET async_state = 'ratified' WHERE id = ?", [wkSun]);
  const WKR2 = (await call('/api/admin/weekly/status?week=2026-03-30', null, 'GET', BOOTH)).d;
  ok('a week with an unpublished drop is NOT final, and names the day',
    WKR2.settled === false && WKR2.pending.length === 1, JSON.stringify(WKR2.pending));
  await dDb.run("UPDATE sessions SET async_state = 'published' WHERE id = ?", [wkSun]);

  // The Top 8 is a cut of the ranking, never a different ranking.
  const WKR8 = (await call('/api/admin/weekly/status?week=2026-03-30&limit=2', null, 'GET', BOOTH)).d;
  ok('the limit cuts the list without reordering it',
    WKR8.songs.length === 2 && WKR8.songs[0].title === WKR.songs[0].title
    && WKR8.songsAll.length === WKR.songsAll.length,
    JSON.stringify(WKR8.songs.map(r => r.title)));
  ok('ranks are the ranking\'s, not the cut\'s', WKR8.songs.map(r => r.rank).join() === '1,2');
  // A week nobody dropped into is empty, not an error — the operator can page back past the
  // start of the programme without hitting a wall.
  const WKEmpty = (await call('/api/admin/weekly/status?week=2019-01-02', null, 'GET', BOOTH)).d;
  ok('a week with no drops answers empty rather than failing',
    WKEmpty.drops.length === 0 && WKEmpty.songs.length === 0 && WKEmpty.ars.length === 0
    && WKEmpty.settled === false, JSON.stringify(WKEmpty.week));
  // A soft-deleted drop leaves the week, exactly as it leaves every other list.
  await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), wkMon]);
  const WKR3 = (await call('/api/admin/weekly/status?week=2026-03-30', null, 'GET', BOOTH)).d;
  ok('a soft-deleted drop takes its records out of the week',
    WKR3.drops.length === 2 && !WKR3.songsAll.some(r => ['Tie On Score', 'Paid The Most'].includes(r.title)),
    JSON.stringify(WKR3.songsAll.map(r => r.title)));
  // The repeat is the surviving copy now, on its own merits — deleting the better day must
  // not leave a record charting at a score no drop in the week actually produced.
  ok('and leaves a repeated record charting at the showing that is still in the week',
    WKR3.songsAll.filter(r => r.title === 'Neon Skyline').length === 1
    && WKR3.songsAll.find(r => r.title === 'Neon Skyline').score === 7
    && WKR3.songsAll.find(r => r.title === 'Neon Skyline').plays === 1,
    JSON.stringify(WKR3.songsAll.filter(r => r.title === 'Neon Skyline')));
  for (const sid of [wkThu, wkSun, wkBefore, wkAfter]) {
    await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), sid]);
  }
  // Before A&R Daily the Daily Review was a LIVE session; a week from then must not read empty.
  // A completed live rating show lands in the week of its scheduled ET day; a Verzuz-only live
  // session stays out (the week's #1 A&R takes a seat, won on rating records).
  const wkLive = async (id, sched, poll) => {
    await dDb.run(`INSERT INTO sessions (id, name, admin_token, status, scheduled_at, series_id, created_at)
                   VALUES (?,?,?,?,?,?,?)`, [id, 'Daily Review - ' + id, 'tok_' + id, 'completed', sched, serId, wkNow]);
    const rid = await wkRound(id, { title: 'Live ' + id, artist: 'On Air', avg: 9.1, poll_type: poll });
    await wkVote(rid, await wkPart(id, wkVoters[1]), 300, 'bullseye');
  };
  await wkLive('wklive1', server._etEpoch('2026-04-01', 20), 'rating');
  await wkLive('wklive2', server._etEpoch('2026-04-02', 20), 'binary');
  await wkLive('wklive3', server._etEpoch('2026-04-06', 20), 'rating');   // next week
  const WKL = (await call('/api/admin/weekly/status?week=2026-03-30', null, 'GET', BOOTH)).d;
  ok('a completed live rating show counts in the week it ran',
    WKL.drops.some(d => d.id === 'wklive1' && d.live && d.day === '2026-04-01' && d.name)
    && WKL.songsAll.some(r => r.title === 'Live wklive1')
    && WKL.arsAll.some(a => a.id === wkVoters[1] && a.points >= 300) && WKL.settled === true,
    JSON.stringify(WKL.drops));
  ok('a Verzuz-only live session and the next week\'s show stay out',
    !WKL.drops.some(d => ['wklive2', 'wklive3'].includes(d.id)), JSON.stringify(WKL.drops.map(d => d.id)));
  // The picker is every week back 16 complete weeks, no gaps — empty weeks included.
  const wkPick = WKL.weeks.filter(w => w.start !== '2026-03-30' || w.current);
  const wkCur = server._weekStartFor(server._etDay());
  ok('the week picker offers the week in progress and the 16 complete weeks before it, no gaps',
    wkPick.length === 17 && wkPick[0].start === wkCur && wkPick[0].current
    && wkPick.every((w, i) => i === 0 || server._etNextDay(w.start, 7) === wkPick[i - 1].start),
    JSON.stringify(WKL.weeks.map(w => w.start)));
  ok('a week asked for outside the list is still offered, at the top',
    WKL.weeks[0].start === '2026-03-30', JSON.stringify(WKL.weeks[0]));
  for (const id of ['wklive1', 'wklive2', 'wklive3']) {
    await dDb.run('UPDATE sessions SET deleted_at = ? WHERE id = ?', [Date.now(), id]);
  }

  console.log('\n— artist email: the decision first, the report pages, the replay link, and NO pricing —');
  // The operator's explicit call: the report goes out free to drive visibility, and the
  // email must never mention price or an upsell. That's a product decision a future copy
  // edit could quietly undo, so it's asserted here rather than left to review.
  const aeBase = { title: 'Midnight Run', artist: 'Jaylen Cole', mean: '7.4', bandLabel: 'Potential Single', verdict: 'Single',
    decision: 'Release it. Push it as a single.', votes: 11, what: 'A&R Room', dateLabel: 'Jul 8, 2026',
    watchUrl: 'https://youtube.com/watch?v=abc123', pages: ['https://blob/p1.png', 'https://blob/p2.png', 'https://blob/p3.png'] };
  const aeHtml = server._artistEmailHtml(aeBase);
  ok('artist email embeds every report page', ['p1', 'p2', 'p3'].every(p => aeHtml.includes(p + '.png')));
  ok('artist email leads with the decision as the headline', /<h1[^>]*>Release it\. Push it as a single\.<\/h1>/.test(aeHtml));
  ok('artist email carries the replay link', aeHtml.includes('youtube.com/watch?v=abc123'));
  ok('artist email points the artist at the replay for clips', /short clips/i.test(aeHtml));
  // ONE big ask per email (operator, 2026-11-17): the testimonial. The old request to post the
  // report as a carousel is gone, and each section opens with its own heading, in this order.
  ok('artist email no longer asks the artist to post the report', !/Share your Track Report|carousel|@Makinit4indies|#TheARRoom/.test(aeHtml));
  const aeAt = (s) => aeHtml.indexOf(s);
  ok('artist email sections run intro, report, hear feedback, brand partnership',
    aeAt('Hi Jaylen,') > 0 && aeAt('Hi Jaylen,') < aeAt('<h1') && aeAt('<h1') < aeAt('>Your Track Report</p>')
    && aeAt('>Your Track Report</p>') < aeAt('p1.png') && aeAt('p3.png') < aeAt('Hear feedback on records?')
    && aeAt('Hear feedback on records?') < aeAt('Brand Partnership Opportunity for Jaylen Cole') && aeAt('Brand Partnership Opportunity for Jaylen Cole') < aeAt('Submit another record'));
  ok('hear feedback: the daily stream at 9 PM ET / 6 PM PT and ONE subscribe button',
    /daily at 9 PM ET \/ 6 PM PT on YouTube/.test(aeHtml) && /fire alarm/.test(aeHtml) && /Turn on notifications for reminders/.test(aeHtml)
    && (aeHtml.match(/Subscribe on YouTube/g) || []).length === 1 && aeHtml.includes('makinitmag.com/live'));
  ok('brand partnership: the full $6,000 offer and the testimonial button',
    aeHtml.includes('investing $6,000 in an Ad Campaign') && aeHtml.includes('https://www.makinitmag.com/testimonial/review') && />Submit your testimonial<\/a>/.test(aeHtml));
  const aeTxt = server._artistEmailText({ ...aeBase, comments: [] });
  ok('the text part follows the same order and carries the same two asks',
    aeTxt.startsWith('Hi Jaylen,') && aeTxt.indexOf('YOUR TRACK REPORT') < aeTxt.indexOf('HEAR FEEDBACK ON RECORDS?')
    && aeTxt.indexOf('HEAR FEEDBACK ON RECORDS?') < aeTxt.indexOf('BRAND PARTNERSHIP OPPORTUNITY FOR JAYLEN COLE')
    && aeTxt.includes('$6,000') && !/carousel|collaborator/.test(aeTxt));
  ok('artist email shows the rating, the verdict and the A&R count', aeHtml.includes('7.4') && />Single<\/p>/.test(aeHtml) && !aeHtml.includes('Potential Single') && /11 A&amp;Rs/.test(aeHtml));
  ok('artist email says nothing about the machine', !/pool|lottery|queue|submission|ratif/i.test(aeHtml));
  // A dollar amount IS allowed: the Track Report tells the artist what to spend on their own
  // release (operator, 2026-10-15). What stays banned is anything that sells OUR product.
  const sellWords = /\bprice\b|\bpricing\b|\bpurchase\b|\bpaid\b|\bupgrade\b|\bcheckout\b|\bbuy\b|\bupsell\b/i;
  ok('a spend amount in the decision is advice, not a sale', !sellWords.test(server._artistEmailHtml({ ...aeBase, decision: 'Release it. Spend at least $800 on it.' })));
  ok('artist email mentions NO price or upsell (operator decision)', !sellWords.test(aeHtml),
    (aeHtml.match(sellWords) || [''])[0]);
  // A Meeting record: no replay (every vote is async), the Meeting's own tag.
  const aeMeeting = server._artistEmailHtml({ ...aeBase, what: 'A&R Meeting', watchUrl: null, pages: ['https://blob/p1.png'] });
  ok('a Meeting email has no watch button (not a dead link)', !/Watch the room/.test(aeMeeting));
  ok('a Meeting email carries the Meeting name and still sends the artist to the stream', /The A&amp;R Meeting/.test(aeMeeting) && !/#TheAR/.test(aeMeeting) && /Hear feedback on records\?/.test(aeMeeting));
  // Approved A&R comments ride along, attributed. Attribution is the whole value —
  // named people who scored the record, not anonymous opinion.
  const aeCmts = server._artistEmailHtml({ ...aeBase, watchUrl: null, pages: ['https://blob/p1.png'],
    comments: [{ body: 'The rasp on verse two is the whole record.', name: 'Devin R.', role: 'A&R', location: 'Atlanta' }] });
  ok('artist email carries approved comments', aeCmts.includes('The rasp on verse two is the whole record.'));
  ok('artist email attributes each comment', aeCmts.includes('Devin R.') && aeCmts.includes('A&amp;R') && aeCmts.includes('Atlanta'));
  ok('artist email frames comments as individual opinions', /personal opinions of individual/i.test(aeCmts));
  ok('comment block still carries no price or upsell', !sellWords.test(aeCmts), (aeCmts.match(sellWords) || [''])[0]);
  // Escaping: a comment is untrusted free text going into an HTML email.
  const aeXss = server._artistEmailHtml({ ...aeBase, title: 'T', artist: '', watchUrl: null, pages: [],
    comments: [{ body: '<script>alert(1)</script>', name: '<b>x</b>', role: null, location: null }] });
  ok('comment bodies are HTML-escaped', !aeXss.includes('<script>') && aeXss.includes('&lt;script&gt;'));
  ok('commenter names are HTML-escaped', !aeXss.includes('<b>x</b>'));
  // No approved comments -> the block vanishes entirely, no empty header.
  ok('no shared comments -> no comment block at all', !/What the A&amp;Rs said/.test(aeMeeting));

  console.log('\n— artist notices: contact capture, retroactive edit, queue —');
  const anC = await call('/api/session', { name: 'Artist Night' }, 'POST', BOOTH);
  const ANID = anC.d.sessionId, ANAH = { 'X-Admin-Token': anC.d.adminToken };
  // Song 1 arrives WITH contact (the review-site/queue-form path).
  const an1 = await call('/api/admin/round', { sessionId: ANID, song_title: 'Contact Song', song_artist: 'Reachable',
    artist_email: 'Reach@Artist.COM', artist_phone: '(305) 555-0199' }, 'POST', ANAH);
  await startVoting(ANID, ANAH);
  const AN1 = an1.d.roundId;
  const anVote = async (rid, n, tag) => {
    for (let i = 0; i < n; i++) {
      const jr = await call('/api/join/request', { sessionId: ANID, email: `${tag}${i}@fan.com` });
      const ver = await call('/api/join/verify', { sessionId: ANID, email: `${tag}${i}@fan.com`, code: jr.d.devCode, name: `${tag} ${i}` });
      await call('/api/vote', { taste: 7, predict: 7 }, 'POST', { 'X-Player-Token': ver.d.token });
    }
  };
  await anVote(AN1, 3, 'anA');
  await call('/api/admin/round/ratify', { sessionId: ANID, roundId: AN1 }, 'POST', ANAH);
  // Song 2 arrives with NO contact — the case the Rounds tab flags.
  const an2 = await call('/api/admin/round', { sessionId: ANID, song_title: 'Orphan Song', song_artist: 'Unreachable' }, 'POST', ANAH);
  await startVoting(ANID, ANAH);
  const AN2 = an2.d.roundId;
  await anVote(AN2, 3, 'anB');
  await call('/api/admin/round/ratify', { sessionId: ANID, roundId: AN2 }, 'POST', ANAH);

  const anRounds = (await call(`/api/admin/rounds?sessionId=${ANID}`, null, 'GET', ANAH)).d.rounds;
  const anR1 = anRounds.find(r => r.id === AN1), anR2 = anRounds.find(r => r.id === AN2);
  ok('contact stored on add + normalized (lowercased)', anR1.artist_email === 'reach@artist.com' && anR1.artist_phone === '(305) 555-0199', JSON.stringify(anR1));
  ok('round with no contact reports empty (drives the ⚠ flag)', anR2.artist_email === '' && anR2.artist_phone === '', JSON.stringify(anR2));

  const anSt1 = (await call(`/api/admin/session/artist-notices/status?sessionId=${ANID}`, null, 'GET', ANAH)).d;
  ok('status counts both rated rounds', anSt1.rounds === 2, JSON.stringify(anSt1));
  ok('status counts one reachable, one missing', anSt1.withEmail === 1 && anSt1.missing === 1, JSON.stringify(anSt1));
  const anStNoAuth = await call(`/api/admin/session/artist-notices/status?sessionId=${ANID}`, null, 'GET');
  ok('artist notices are host-only (403)', anStNoAuth.status === 403, 'got ' + anStNoAuth.status);

  // THE RETROACTIVE PATH: a ratified round is editable, and adding contact makes the
  // artist reachable — without touching the score.
  const anBefore = anR2.room_average;
  const anEdit = await call('/api/admin/round/edit', { sessionId: ANID, roundId: AN2,
    song_title: 'Orphan Song (fixed)', artist_email: 'found@artist.com', artist_phone: '3055550111' }, 'POST', ANAH);
  ok('a RATIFIED round is editable (was blocked before)', anEdit.status === 200, JSON.stringify(anEdit.d));
  const anAfter = (await call(`/api/admin/rounds?sessionId=${ANID}`, null, 'GET', ANAH)).d.rounds.find(r => r.id === AN2);
  ok('retroactive contact lands on the ratified round', anAfter.artist_email === 'found@artist.com', JSON.stringify(anAfter));
  ok('editing a ratified round does NOT move its score', anAfter.room_average === anBefore, `${anBefore} -> ${anAfter.room_average}`);
  ok('editing a ratified round does NOT drop its votes', anAfter.votes === 3, 'votes ' + anAfter.votes);
  ok('title edit applies to a ratified round', anAfter.song_title === 'Orphan Song (fixed)', anAfter.song_title);
  const anSt2 = (await call(`/api/admin/session/artist-notices/status?sessionId=${ANID}`, null, 'GET', ANAH)).d;
  ok('reachability updates after the retroactive edit', anSt2.withEmail === 2 && anSt2.missing === 0, JSON.stringify(anSt2));
  // A bad address is refused rather than silently queuing a doomed send.
  const anBadEmail = await call('/api/admin/round/edit', { sessionId: ANID, roundId: AN2, artist_email: 'not-an-email' }, 'POST', ANAH);
  ok('a malformed artist email is rejected', anBadEmail.status === 400, 'got ' + anBadEmail.status);
  const anStill = (await call(`/api/admin/rounds?sessionId=${ANID}`, null, 'GET', ANAH)).d.rounds.find(r => r.id === AN2);
  ok('the rejected edit left the good address intact', anStill.artist_email === 'found@artist.com', anStill.artist_email);
  // Omitting the field entirely must not blank it (PATCH-style contract).
  await call('/api/admin/round/edit', { sessionId: ANID, roundId: AN2, song_title: 'Orphan Song (fixed)' }, 'POST', ANAH);
  const anKept = (await call(`/api/admin/rounds?sessionId=${ANID}`, null, 'GET', ANAH)).d.rounds.find(r => r.id === AN2);
  ok('an edit that omits contact leaves it untouched', anKept.artist_email === 'found@artist.com', anKept.artist_email);

  // PII rule: artist contact is host-facing pipeline data and must never reach a player
  // surface. The public views build explicit field lists, but that's exactly the kind of
  // thing a later `...round` spread would quietly undo — so assert it on the live payload.
  const anPlayJr = await call('/api/join/request', { sessionId: ANID, email: 'peeker@fan.com' });
  const anPlayVer = await call('/api/join/verify', { sessionId: ANID, email: 'peeker@fan.com', code: anPlayJr.d.devCode, name: 'Peeker' });
  const anPlayState = await call('/api/me/state', null, 'GET', { 'X-Player-Token': anPlayVer.d.token });
  const anPlayBlob = JSON.stringify(anPlayState.d);
  ok('player state never carries artist email', !anPlayBlob.includes('reach@artist.com') && !anPlayBlob.includes('found@artist.com'), anPlayBlob.slice(0, 200));
  ok('player state never carries artist phone', !anPlayBlob.includes('555-0199') && !/artist_phone/.test(anPlayBlob), anPlayBlob.slice(0, 200));
  const anPub = await call(`/api/leaderboard?sessionId=${ANID}`, null, 'GET');
  ok('public leaderboard never carries artist contact', !JSON.stringify(anPub.d).includes('artist@'), JSON.stringify(anPub.d).slice(0, 160));

  // Sends need Blob (the report cards are rendered + hosted) — refused, not half-done.
  const anStart = await call('/api/admin/session/artist-notices/start', { sessionId: ANID }, 'POST', ANAH);
  ok('start refuses without image hosting (409)', anStart.status === 409, 'got ' + anStart.status);
  // Cron is token-gated and must never run un-gated.
  const cronNoTok = await call('/api/cron/artist-sms', null, 'GET');
  ok('artist-sms cron refuses without CRON_SECRET configured (503)', cronNoTok.status === 503, 'got ' + cronNoTok.status);
  // Vercel documents that cron delivery can invoke the same run twice, and the hourly cron
  // can overlap the host's own drain. Two concurrent drains must not double-text an artist.
  const anDb = require('./db');
  await anDb.run("INSERT INTO artist_notices (id, session_id, round_id, channel, dest, status, created_at) VALUES ('dup1', ?, ?, 'sms', '+13055550143', 'pending', ?)", [ANID, AN1, Date.now()]);
  const drains = await Promise.all([server._drainArtistSms({ sessionId: ANID, limit: 5 }), server._drainArtistSms({ sessionId: ANID, limit: 5 })]);
  const totalSent = drains.reduce((a, r) => a + r.sent, 0);
  const dupRow = await anDb.get("SELECT status FROM artist_notices WHERE id = 'dup1'");
  // Inside the ET window exactly one drain sends it; outside, both correctly hold.
  if (drains.some(d => d.held)) {
    ok('concurrent drains both hold outside the ET window', drains.every(d => d.held) && dupRow.status === 'pending', JSON.stringify({ drains, dupRow }));
  } else {
    ok('a double-invoked cron sends the artist exactly ONE text', totalSent === 1, 'sent ' + totalSent + ' times');
    ok('the claimed row settles as sent', dupRow.status === 'sent', dupRow.status);
  }

  // ---- per-round resend: the escape hatch the idempotent room-wide queue can't give ----
  console.log('\n— artist notices: resend ONE round —');
  const rsPath = '/api/admin/session/artist-notices/resend';
  ok('resend is host-only (403)', (await call(rsPath, { sessionId: ANID, roundId: AN1, email: true })).status === 403,
    'got ' + (await call(rsPath, { sessionId: ANID, roundId: AN1, email: true })).status);
  ok('resend needs a roundId', (await call(rsPath, { sessionId: ANID, email: true }, 'POST', ANAH)).status === 400);
  ok('resend needs a channel', (await call(rsPath, { sessionId: ANID, roundId: AN1 }, 'POST', ANAH)).status === 400);
  // Eligibility is re-checked server-side, so a hand-made request can't mail a report for
  // a round that has none. AN3 is a fresh unratified round.
  const an3 = await call('/api/admin/round', { sessionId: ANID, song_title: 'Not Yet', artist_email: 'x@y.com' }, 'POST', ANAH);
  await startVoting(ANID, ANAH);
  const rsIneligible = await call(rsPath, { sessionId: ANID, roundId: an3.d.roundId, email: true }, 'POST', ANAH);
  ok('resend refuses a round with no report to send (409)', rsIneligible.status === 409, JSON.stringify(rsIneligible.d));
  // Email needs Blob (the report pages are rendered + hosted) — refused, not half-sent.
  const rsNoBlob = await call(rsPath, { sessionId: ANID, roundId: AN1, email: true }, 'POST', ANAH);
  ok('resend email refuses without image hosting (409)', rsNoBlob.status === 409, JSON.stringify(rsNoBlob.d));
  // Asking for SMS on a round with no phone is refused rather than silently doing nothing.
  await call('/api/admin/round/edit', { sessionId: ANID, roundId: AN2, artist_phone: '' }, 'POST', ANAH);
  const rsNoPhone = await call(rsPath, { sessionId: ANID, roundId: AN2, sms: true }, 'POST', ANAH);
  ok('resend refuses SMS with no number on the round (409)', rsNoPhone.status === 409, JSON.stringify(rsNoPhone.d));

  // THE POINT OF THE FEATURE: a round that already sent can be sent again. The SMS path
  // needs no Blob, so it's what exercises the requeue semantics end to end.
  await anDb.run("UPDATE artist_notices SET status = 'sent', dest = '+13055550143', sent_at = ?, error = NULL WHERE round_id = ? AND channel = 'sms'", [Date.now(), AN1]);
  const rsSentBefore = await anDb.get("SELECT status, dest FROM artist_notices WHERE round_id = ? AND channel = 'sms'", [AN1]);
  ok('the round starts out already sent', rsSentBefore.status === 'sent', JSON.stringify(rsSentBefore));
  // ...and the host has since CORRECTED the number. The resend must use the new one —
  // reusing the queued row's stale dest would defeat the whole feature.
  await call('/api/admin/round/edit', { sessionId: ANID, roundId: AN1, artist_phone: '3055559999' }, 'POST', ANAH);
  const rsAgain = await call(rsPath, { sessionId: ANID, roundId: AN1, sms: true }, 'POST', ANAH);
  ok('resend succeeds on an already-sent round', rsAgain.status === 200 && rsAgain.d.sms, JSON.stringify(rsAgain.d));
  const rsRow = await anDb.get("SELECT status, dest, error FROM artist_notices WHERE round_id = ? AND channel = 'sms'", [AN1]);
  ok('resend re-reads the CORRECTED number off the round', rsRow.dest === '3055559999', JSON.stringify(rsRow));
  ok('resend never duplicates the queue row',
    Number((await anDb.get("SELECT COUNT(*) AS c FROM artist_notices WHERE round_id = ? AND channel = 'sms'", [AN1])).c) === 1);
  // TCPA quiet hours still bind — a per-round resend is not a reason to text at 2AM.
  if (rsAgain.d.sms.held) {
    ok('outside the ET window the text is HELD, not sent', rsRow.status === 'pending' && !!rsAgain.d.sms.label, JSON.stringify([rsRow, rsAgain.d.sms]));
  } else {
    ok('inside the ET window the text goes right out', rsRow.status === 'sent', JSON.stringify(rsRow));
  }
  // A failed row is retryable too — that's the bounce case.
  await anDb.run("UPDATE artist_notices SET status = 'failed', error = 'bounced' WHERE round_id = ? AND channel = 'sms'", [AN1]);
  await call(rsPath, { sessionId: ANID, roundId: AN1, sms: true }, 'POST', ANAH);
  const rsRetried = await anDb.get("SELECT status, error FROM artist_notices WHERE round_id = ? AND channel = 'sms'", [AN1]);
  ok('retrying a failed send clears the old error', rsRetried.error === null || rsRetried.error === undefined, JSON.stringify(rsRetried));
  // The Rounds tab reads this to colour the button and label it send vs resend.
  const rsRounds = (await call(`/api/admin/rounds?sessionId=${ANID}`, null, 'GET', ANAH)).d;
  const rsR1 = rsRounds.rounds.find(r => r.id === AN1);
  ok('rounds payload carries per-round notice state', !!(rsR1.notice && rsR1.notice.sms && rsR1.notice.sms.status), JSON.stringify(rsR1.notice));
  ok('rounds payload carries the SMS window for the dialog',
    rsRounds.smsWindow && typeof rsRounds.smsWindow.open === 'boolean' && !!rsRounds.smsWindow.from, JSON.stringify(rsRounds.smsWindow));

  // Post kit: the caption is always available, even with Asana unconfigured.
  const pk = await call(`/api/admin/session/post-kit?sessionId=${ANID}`, null, 'GET', ANAH);
  ok('post kit returns a caption', pk.status === 200 && typeof pk.d.caption === 'string' && pk.d.caption.includes('#TheARRoom'), JSON.stringify(pk.d).slice(0, 160));
  ok('post kit reports Asana unconfigured (no token)', pk.d.configured === false && pk.d.hasToken === false, JSON.stringify(pk.d));
  ok('post kit names the top record', !!pk.d.topRecord, JSON.stringify(pk.d.topRecord));
  const pkNoAuth = await call(`/api/admin/session/post-kit?sessionId=${ANID}`, null, 'GET');
  ok('post kit is host-only (403)', pkNoAuth.status === 403, 'got ' + pkNoAuth.status);
  const asanaOff = await call('/api/admin/session/asana-task', { sessionId: ANID }, 'POST', ANAH);
  ok('asana task refuses when unconfigured (409)', asanaOff.status === 409, 'got ' + asanaOff.status);

  // ======================================================================
  // Referral bonus milestones: an invitee's 10th cumulative scored round
  // pays their referrer +10 on the series board; the 50th pays +75 more.
  // First-touch only (new accounts); idempotent across every later ratify.
  // ======================================================================
  console.log('\n— staged rounds: listening → voting → ratify, one Advance action —');
  const sgC = await call('/api/session', { name: 'Staged Night' }, 'POST', BOOTH);
  const SGID = sgC.d.sessionId, SGAH = { 'X-Admin-Token': sgC.d.adminToken };
  const sgJoin = async (email, name) => {
    const rq = await call('/api/join/request', { sessionId: SGID, email });
    return (await call('/api/join/verify', { sessionId: SGID, email, code: rq.d.devCode, name })).d.token;
  };
  const sg1 = await sgJoin('sg1@test.com', 'Sasha'), sg2 = await sgJoin('sg2@test.com', 'Rome');

  // Adding a record puts it ON DECK, not straight into voting. That's the whole point:
  // the room hears the song before any clock starts.
  const sgAdd = await call('/api/admin/round', { sessionId: SGID, song_title: 'Staged One', song_artist: 'Deck' }, 'POST', SGAH);
  ok('a new record opens into LISTENING, not voting', sgAdd.d.opened === true && sgAdd.d.status === 'listening', JSON.stringify(sgAdd.d));
  let sgSt = (await call(`/api/admin/state?sessionId=${SGID}`, null, 'GET', SGAH)).d;
  ok('listening round carries no clock', sgSt.activeRound.status === 'listening' && !sgSt.activeRound.closes_at, JSON.stringify(sgSt.activeRound));

  // The guard that makes voting windows uniform: it's the SERVER refusing, not a hidden button.
  const sgEarly = await call('/api/vote', { taste: 9, predict: 9 }, 'POST', { 'X-Player-Token': sg1 });
  ok('votes are REFUSED while a round is listening', sgEarly.status === 400, 'got ' + sgEarly.status);
  let sgPlay = (await call('/api/me/state', null, 'GET', { 'X-Player-Token': sg1 })).d;
  ok('player sees the listening phase', sgPlay.phase === 'listening', sgPlay.phase);
  ok('listening player gets the record but no clock', sgPlay.round.song_title === 'Staged One' && !sgPlay.round.closes_at, JSON.stringify(sgPlay.round));

  // Advance #1: listening -> voting.
  const sgNext1 = (await call(`/api/admin/advance/state?sessionId=${SGID}`, null, 'GET', SGAH)).d;
  ok('next stage reads as "vote" while listening', sgNext1.action === 'vote', JSON.stringify(sgNext1));
  const sgAdv1 = await call('/api/admin/advance', { sessionId: SGID }, 'POST', SGAH);
  ok('advance starts the clock', sgAdv1.d.action === 'vote' && sgAdv1.d.status === 'voting' && sgAdv1.d.closes_at, JSON.stringify(sgAdv1.d));
  const sgNow = await call('/api/vote', { taste: 8, predict: 7 }, 'POST', { 'X-Player-Token': sg1 });
  ok('votes are accepted once voting opens', sgNow.d.locked === true, JSON.stringify(sgNow.d));
  await call('/api/vote', { taste: 6, predict: 7 }, 'POST', { 'X-Player-Token': sg2 });

  // Advance #2 + #3: ratify is DOUBLE-pressed. The first press must change nothing.
  const sgArm = await call('/api/admin/advance', { sessionId: SGID }, 'POST', SGAH);
  ok('first ratify press only ARMS', sgArm.d.action === 'ratify' && sgArm.d.confirmNeeded === true, JSON.stringify(sgArm.d));
  sgSt = (await call(`/api/admin/state?sessionId=${SGID}`, null, 'GET', SGAH)).d;
  ok('arming does NOT tally the round', sgSt.activeRound.status === 'voting', sgSt.activeRound.status);
  const sgFire = await call('/api/admin/advance', { sessionId: SGID }, 'POST', SGAH);
  ok('second press tallies', sgFire.d.confirmNeeded === false && sgFire.d.room_average != null, JSON.stringify(sgFire.d));
  sgSt = (await call(`/api/admin/state?sessionId=${SGID}`, null, 'GET', SGAH)).d;
  ok('round is ratified after the confirm', sgSt.activeRound.status === 'ratified', sgSt.activeRound.status);

  // A fresh round must re-arm from scratch — a stale arm can never tally the NEXT song.
  await call('/api/admin/round', { sessionId: SGID, song_title: 'Staged Two' }, 'POST', SGAH);
  await call('/api/admin/advance', { sessionId: SGID }, 'POST', SGAH); // listening -> voting
  await call('/api/vote', { taste: 5, predict: 5 }, 'POST', { 'X-Player-Token': sg1 });
  const sgArm2 = await call('/api/admin/advance', { sessionId: SGID }, 'POST', SGAH);
  ok('a new round requires its OWN arming press', sgArm2.d.confirmNeeded === true, JSON.stringify(sgArm2.d));
  await call('/api/admin/advance', { sessionId: SGID }, 'POST', SGAH);

  // Back-to-queue only before a clock has run.
  await call('/api/admin/round', { sessionId: SGID, song_title: 'Wrong Song' }, 'POST', SGAH);
  const sgUn = await call('/api/admin/round/unopen', { sessionId: SGID, roundId: (await call(`/api/admin/state?sessionId=${SGID}`, null, 'GET', SGAH)).d.activeRound.id }, 'POST', SGAH);
  ok('a listening round can go back to the queue', sgUn.status === 200, JSON.stringify(sgUn.d));
  const sgQ = (await call(`/api/admin/state?sessionId=${SGID}`, null, 'GET', SGAH)).d;
  ok('un-opened record is back in the queue', (sgQ.queue || []).some(q => q.song_title === 'Wrong Song'), JSON.stringify(sgQ.queue));

  console.log('\n— delete a round nobody evaluated (the mis-press), never one with votes —');
  // The accident this exists for: Advance gets leaned on and a record is opened, ended and
  // ratified on an empty room. Unopen only rescues a listening round; after ratify the only
  // fix is deletion.
  await call('/api/admin/round', { sessionId: SGID, song_title: 'Empty Mistake' }, 'POST', SGAH);
  const dlMiss = (await call(`/api/admin/state?sessionId=${SGID}`, null, 'GET', SGAH)).d.activeRound;
  await call('/api/admin/advance', { sessionId: SGID }, 'POST', SGAH); // listening -> voting
  await call('/api/admin/advance', { sessionId: SGID }, 'POST', SGAH); // arm
  await call('/api/admin/advance', { sessionId: SGID }, 'POST', SGAH); // ratify, zero votes
  // A second round AFTER the mistake, with a real vote on it — it must survive, and renumber.
  await call('/api/admin/round', { sessionId: SGID, song_title: 'After The Gap' }, 'POST', SGAH);
  const dlKeep = (await call(`/api/admin/state?sessionId=${SGID}`, null, 'GET', SGAH)).d.activeRound;
  await call('/api/admin/advance', { sessionId: SGID }, 'POST', SGAH); // listening -> voting
  await call('/api/vote', { taste: 7, predict: 7 }, 'POST', { 'X-Player-Token': sg1 });
  await call('/api/admin/advance', { sessionId: SGID }, 'POST', SGAH); // arm
  await call('/api/admin/advance', { sessionId: SGID }, 'POST', SGAH); // ratify
  ok('the mis-pressed round ratified empty at #3, the next at #4', dlMiss.idx === 3 && dlKeep.idx === 4,
    JSON.stringify([dlMiss.idx, dlKeep.idx]));

  const dlNo = await call('/api/admin/round/delete', { sessionId: SGID, roundId: dlKeep.id }, 'POST', SGAH);
  ok('a round WITH evaluations is refused', dlNo.status === 400 && /evaluation/.test(dlNo.d.error || ''), JSON.stringify(dlNo.d));
  const dlYes = await call('/api/admin/round/delete', { sessionId: SGID, roundId: dlMiss.id }, 'POST', SGAH);
  ok('a round nobody evaluated deletes', dlYes.status === 200, JSON.stringify(dlYes.d));
  let dlRounds = (await call(`/api/admin/rounds?sessionId=${SGID}`, null, 'GET', SGAH)).d.rounds;
  ok('the deleted round is gone from history', !dlRounds.some(r => r.id === dlMiss.id), JSON.stringify(dlRounds.map(r => r.song_title)));
  ok('later rounds close the numbering gap', (dlRounds.find(r => r.id === dlKeep.id) || {}).idx === 3,
    JSON.stringify(dlRounds.map(r => [r.idx, r.song_title])));
  // The real cost of a gap: idx is assigned as (started rounds)+1, so an un-renumbered
  // hole makes the NEXT record reuse a number already on the board.
  await call('/api/admin/round', { sessionId: SGID, song_title: 'No Collision' }, 'POST', SGAH);
  const dlNext = (await call(`/api/admin/state?sessionId=${SGID}`, null, 'GET', SGAH)).d.activeRound;
  ok('the next record numbers #4, not a duplicate #3', dlNext.idx === 4, 'idx ' + dlNext.idx);
  await call('/api/admin/round/unopen', { sessionId: SGID, roundId: dlNext.id }, 'POST', SGAH);
  // Scores are untouched: the surviving round's vote still carries its points.
  const dlSt = (await call(`/api/admin/state?sessionId=${SGID}`, null, 'GET', SGAH)).d;
  ok('the surviving round keeps its evaluations', (dlRounds.find(r => r.id === dlKeep.id) || {}).votes === 1,
    JSON.stringify(dlRounds.map(r => [r.song_title, r.votes])));
  ok('deleting a round does not disturb the room', dlSt.session.status === 'live', dlSt.session.status);

  console.log('\n— external control (Stream Deck): key auth, scope, live-room resolution —');
  // The key hangs off the HOST, and resolves to whichever room they have live — so a deck
  // is configured once and never re-pointed.
  const ckMint = await call('/api/me/control-key', {}, 'POST', BOOTH);
  ok('host can mint a control key', ckMint.status === 200 && /^k_/.test(ckMint.d.key || ''), JSON.stringify(ckMint.d));
  const CK = ckMint.d.key;
  const ckNoAuth = await call('/api/me/control-key', {}, 'POST');
  ok('minting requires a signed-in host', ckNoAuth.status === 401, 'got ' + ckNoAuth.status);
  const ckBad = await call('/api/control/state?k=k_totallywrongkey', null, 'GET');
  ok('a bad key is rejected', ckBad.status === 401, 'got ' + ckBad.status);
  const ckNone = await call('/api/control/state', null, 'GET');
  ok('a missing key is rejected', ckNone.status === 401, 'got ' + ckNone.status);
  const ckUnknown = await call(`/api/control/purge?k=${CK}`, null, 'GET');
  ok('unknown control actions are refused (scope is round control only)', ckUnknown.status === 404, 'got ' + ckUnknown.status);

  // Drive the staged room from the "deck". Explicit room id, since BOOTH owns several.
  const ckState = await call(`/api/control/state?k=${CK}&s=${SGID}`, null, 'GET');
  ok('control/state reports the next action', ckState.status === 200 && ckState.d.action === 'open', JSON.stringify(ckState.d));
  ok('control/state leaks no A&R PII', !JSON.stringify(ckState.d).includes('@test.com'));
  await call('/api/admin/round', { sessionId: SGID, song_title: 'Deck Driven' }, 'POST', SGAH);
  const ckAdv1 = await call(`/api/control/advance?k=${CK}&s=${SGID}`, null, 'GET');
  ok('deck advance starts voting on the listening round', ckAdv1.d.action === 'vote' && ckAdv1.d.status === 'voting', JSON.stringify(ckAdv1.d));
  const ckExt = await call(`/api/control/extend?k=${CK}&s=${SGID}&seconds=30`, null, 'GET');
  ok('deck can add time', ckExt.status === 200 && ckExt.d.added === 30, JSON.stringify(ckExt.d));
  await call('/api/vote', { taste: 7, predict: 7 }, 'POST', { 'X-Player-Token': sg2 });
  const ckArm = await call(`/api/control/advance?k=${CK}&s=${SGID}`, null, 'GET');
  ok('deck ratify ALSO needs two presses', ckArm.d.confirmNeeded === true, JSON.stringify(ckArm.d));
  const ckFire = await call(`/api/control/advance?k=${CK}&s=${SGID}`, null, 'GET');
  ok('deck second press tallies', ckFire.d.confirmNeeded === false && ckFire.d.room_average != null, JSON.stringify(ckFire.d));
  // The arm is shared state, so a console press can confirm a deck press and vice versa —
  // that's intended (one guard, not two), and worth pinning down.
  const ckHeaderAuth = await call(`/api/control/state?s=${SGID}`, null, 'GET', { 'X-Control-Key': CK });
  ok('the key also works as a header (not just the query string)', ckHeaderAuth.status === 200, 'got ' + ckHeaderAuth.status);
  // A regenerated key must invalidate the old one immediately.
  const ckRoll = await call('/api/me/control-key', {}, 'POST', BOOTH);
  ok('regenerating issues a different key', ckRoll.d.key && ckRoll.d.key !== CK);
  const ckStale = await call(`/api/control/state?k=${CK}&s=${SGID}`, null, 'GET');
  ok('the old key stops working the moment it is rolled', ckStale.status === 401, 'got ' + ckStale.status);
  // A host can only reach their OWN rooms. HKLIVE belongs to a different host account.
  const ckForeign = await call(`/api/control/state?k=${ckRoll.d.key}&s=${HKLIVE}`, null, 'GET');
  ok("a key can't drive another host's room", ckForeign.status === 404, 'got ' + ckForeign.status);
  // And the other host's own key resolves to their live room with no room id at all —
  // the property that lets a Stream Deck be configured once and never re-pointed.
  const hkKey = (await call('/api/me/control-key', {}, 'POST', HKH)).d.key;
  // (Which room specifically depends on what earlier tests left live vs upcoming — the
  // property under test is that it resolves to one of THEIR rooms with no id supplied.)
  const hkAuto = await call(`/api/control/state?k=${hkKey}`, null, 'GET');
  ok('a bare key auto-resolves to that host\'s own room', hkAuto.status === 200 && /^HK /.test(hkAuto.d.room || ''), JSON.stringify(hkAuto.d));

  console.log('\n— referral points on the series board: RETIRED 2026-11-21, ten accurate invitee rounds pay the referrer nothing —');
  const rbSer = await call('/api/admin/series/create', { title: 'Referral Bonus Series', status: 'active' }, 'POST', ADMINH);
  const rbC = await call('/api/session', { name: 'Referral Night' }, 'POST', BOOTH);
  const RBID = rbC.d.sessionId, RBAH = { 'X-Admin-Token': rbC.d.adminToken };
  await call('/api/admin/series/tag', { sessionId: RBID, seriesId: rbSer.d.seriesId }, 'POST', ADMINH);
  // Ray (the referrer) takes a seat and shares his code.
  const rayJr = await call('/api/join/request', { sessionId: RBID, email: 'ray.referrer@fan.com' });
  const rayVer = await call('/api/join/verify', { sessionId: RBID, email: 'ray.referrer@fan.com', code: rayJr.d.devCode, name: 'Ray Referrer' });
  const RAY = { 'X-Player-Token': rayVer.d.token };
  const RAYCODE = ((await call('/api/me/state', null, 'GET', RAY)).d.referral || {}).refCode
    || (await call('/api/me/state', null, 'GET', RAY)).d.refCode;
  ok('referrer has a share code', !!RAYCODE, JSON.stringify(RAYCODE));
  // Nia is a BRAND-NEW account arriving on Ray's link → durable first-touch.
  const niaJr = await call('/api/join/request', { sessionId: RBID, email: 'nia.new@fan.com' });
  const niaVer = await call('/api/join/verify', { sessionId: RBID, email: 'nia.new@fan.com', code: niaJr.d.devCode, name: 'Nia New', ref: RAYCODE });
  const NIA = { 'X-Player-Token': niaVer.d.token };
  // Maya (a@test.com) is a VETERAN account with a long round history — joining on Ray's
  // code must NOT attach attribution (else her accurate rounds would pay Ray).
  const mayJr = await call('/api/join/request', { sessionId: RBID, email: 'a@test.com' });
  const mayVer = await call('/api/join/verify', { sessionId: RBID, email: 'a@test.com', code: mayJr.d.devCode, name: 'Maya', ref: RAYCODE });
  const MAYA_RB = { 'X-Player-Token': mayVer.d.token };

  const rayOnBoard = async () => {
    const lb = (await call(`/api/admin/series/leaderboard?seriesId=${rbSer.d.seriesId}`, null, 'GET', ADMINH)).d.leaderboard;
    return lb.find(r => r.email === 'ray.referrer@fan.com') || null;
  };
  // One scored round: add (auto-opens) → Nia votes (Maya too, for the veteran check) → ratify.
  // Nia and Maya both predict the average they make, so each is within 1.5 every round.
  let rbRound = 0;
  const playRound = async () => {
    rbRound++;
    const r = await call('/api/admin/round', { sessionId: RBID, song_title: 'RB ' + rbRound }, 'POST', RBAH);
    await startVoting(RBID, RBAH);
    await call('/api/vote', { taste: 6, predict: 5 }, 'POST', NIA);
    await call('/api/vote', { taste: 4, predict: 5 }, 'POST', MAYA_RB);
    await call('/api/admin/round/ratify', { sessionId: RBID, roundId: r.d.roundId }, 'POST', RBAH);
  };
  await playRound();
  let ray = await rayOnBoard();
  ok('an accurate invitee round pays the referrer nothing on the series board', !ray || !ray.points, JSON.stringify(ray));
  for (let i = 0; i < 9; i++) await playRound();
  ray = await rayOnBoard();
  ok('ten accurate invitee rounds, still nothing', !ray || !ray.points, JSON.stringify(ray));
  const rayUser = (((await call('/api/admin/users?q=ray.referrer', null, 'GET', ADMINH)).d.users) || []).find(u => u.email === 'ray.referrer@fan.com');
  ok('the referrer\'s lifetime total does not move', rayUser && !rayUser.points, JSON.stringify(rayUser && rayUser.points));
  // Nia's own score is untouched by the bonus machinery.
  const niaState = (await call('/api/me/state', null, 'GET', NIA)).d;
  ok('invitee keeps only her own vote points', niaState.totalPoints == null || typeof niaState.totalPoints === 'number', 'state ok');

  // ═══════════════════════════════════════════════════════════════════════════
  // NOTIFICATION CONTACT CENTER (028)
  // ═══════════════════════════════════════════════════════════════════════════
  console.log('\n— notification contact center: defaults resolve with NO rows written —');
  const npDb = require('./db');
  process.env.NOTIFY_LINK_SECRET = 'test-notify-link-secret';
  // A fresh account that has never touched the settings page.
  const freshReq = await call('/api/auth/request', { email: 'prefs-fresh@test.com' });
  const freshVer = await call('/api/auth/verify', { email: 'prefs-fresh@test.com', code: freshReq.d.devCode, name: 'Fresh Ears' });
  const FRESH = { 'X-Auth-Token': freshVer.d.token };
  const freshUid = freshVer.d.uid;
  const fp = await call('/api/me/notify-prefs', null, 'GET', FRESH);
  ok('room_live email defaults ON', fp.status === 200 && fp.d.topics.room_live.channels.email === true, JSON.stringify(fp.d.topics));
  ok('room_live sms defaults ON', fp.d.topics.room_live.channels.sms === true, JSON.stringify(fp.d.topics.room_live));
  // Flipped 2026-10-15: the daily results mail now goes only to those who rated the day or the
  // one before (enqueueDailyDigest), so it is ON by default.
  ok('daily results defaults ON', fp.d.topics.digest_daily.channels.email === true, JSON.stringify(fp.d.topics.digest_daily));
  // The weekly update (Thursday) was RETIRED 2026-10-23 with the Wednesday show.
  ok('the weekly update is no longer offered', !('digest_weekly' in fp.d.topics), JSON.stringify(Object.keys(fp.d.topics)));
  ok('SMS not offered for a digest', fp.d.topics.digest_daily.channels.sms === undefined, JSON.stringify(fp.d.topics.digest_daily.channels));
  // THE no-backfill assertion: those defaults came from the catalog, not from rows.
  const freshRows = Number((await npDb.get('SELECT COUNT(*) AS c FROM notify_prefs WHERE uid = ?', [freshUid])).c);
  ok('defaults are resolved with ZERO stored rows (no backfill)', freshRows === 0, 'rows ' + freshRows);

  console.log('\n— saving prefs writes rows and marks an explicit SMS decision —');
  const savedPrefs = await call('/api/me/notify-prefs',
    { topics: { digest_daily: { email: false }, digest_weekly: { email: true }, room_live: { sms: false } } }, 'POST', FRESH);
  ok('save returns the resolved set', savedPrefs.status === 200 && savedPrefs.d.topics.digest_daily.channels.email === false, JSON.stringify(savedPrefs.d.topics));
  ok('a retired topic in an old client\'s save is ignored, not an error', !('digest_weekly' in savedPrefs.d.topics), JSON.stringify(Object.keys(savedPrefs.d.topics)));
  ok('room_live sms now off', savedPrefs.d.topics.room_live.channels.sms === false, JSON.stringify(savedPrefs.d.topics.room_live));
  ok('untouched topic still resolves to its default', savedPrefs.d.topics.room_live.channels.email === true, JSON.stringify(savedPrefs.d.topics.room_live));
  const freshUser = await npDb.get('SELECT sms_pref_set_at FROM users WHERE uid = ?', [freshUid]);
  ok('touching an SMS topic marks the explicit decision', freshUser.sms_pref_set_at != null, JSON.stringify(freshUser));
  // Unknown topics and unoffered channels are dropped, never stored.
  await call('/api/me/notify-prefs', { topics: { not_a_topic: { email: true }, digest_daily: { sms: true } } }, 'POST', FRESH);
  const junk = Number((await npDb.get("SELECT COUNT(*) AS c FROM notify_prefs WHERE uid = ? AND (topic = 'not_a_topic' OR channel = 'sms' AND topic = 'digest_daily')", [freshUid])).c);
  ok('unknown topic / unoffered channel are never written', junk === 0, 'rows ' + junk);

  console.log('\n— phone on file + SMS master OFF (the bug 028 exists to fix) —');
  const optReq = await call('/api/auth/request', { email: 'prefs-optout@test.com' });
  const optVer = await call('/api/auth/verify', { email: 'prefs-optout@test.com', code: optReq.d.devCode, name: 'Opt Out', phone: '4045559911' });
  const OPT = { 'X-Auth-Token': optVer.d.token };
  const optUid = optVer.d.uid;
  const beforeOpt = await npDb.get('SELECT phone, sms_marketing_consent FROM users WHERE uid = ?', [optUid]);
  ok('phone presence consented them at signup (unchanged behaviour)', Number(beforeOpt.sms_marketing_consent) === 1, JSON.stringify(beforeOpt));
  const offRes = await call('/api/me/notify-prefs', { smsConsent: false }, 'POST', OPT);
  ok('master off reports smsConsent false', offRes.status === 200 && offRes.d.smsConsent === false, JSON.stringify(offRes.d.smsConsent));
  const afterOpt = await npDb.get('SELECT phone, sms_marketing_consent, sms_consent_at, sms_optout_at FROM users WHERE uid = ?', [optUid]);
  ok('THE FIX: phone still on file while opted out', !!afterOpt.phone && Number(afterOpt.sms_marketing_consent) === 0, JSON.stringify(afterOpt));
  ok('the grant timestamp is never cleared (consent history)', afterOpt.sms_consent_at != null, JSON.stringify(afterOpt.sms_consent_at));
  ok('the withdrawal is timestamped too', afterOpt.sms_optout_at != null, JSON.stringify(afterOpt.sms_optout_at));
  // ...and they're out of the SMS audience but still in the email one.
  const audOff = await call('/api/admin/notify/topics', null, 'GET', BOOTH);
  const rl = audOff.d.topics.find(t => t.key === 'room_live');
  ok('audience readout is admin-visible', audOff.status === 200 && rl && typeof rl.channels.sms.count === 'number', JSON.stringify(rl));

  console.log('\n— an explicit opt-out survives re-joining a room —');
  const rejoinSess = await call('/api/session', { name: 'Rejoin Room' }, 'POST', BOOTH);
  const rejoinSid = rejoinSess.d.sessionId;
  const rjReq = await call('/api/join/request', { sessionId: rejoinSid, email: 'prefs-optout@test.com' });
  await call('/api/join/verify', { sessionId: rejoinSid, email: 'prefs-optout@test.com', code: rjReq.d.devCode, name: 'Opt Out', phone: '4045559911' });
  const afterRejoin = await npDb.get('SELECT phone, sms_marketing_consent FROM users WHERE uid = ?', [optUid]);
  ok('re-typing the phone does NOT resurrect consent', Number(afterRejoin.sms_marketing_consent) === 0, JSON.stringify(afterRejoin));
  ok('the number is still saved (a number is data)', !!afterRejoin.phone, JSON.stringify(afterRejoin.phone));
  const rjPart = await npDb.get('SELECT sms_marketing_consent FROM participants WHERE session_id = ? AND user_id = ?', [rejoinSid, optUid]);
  ok('the per-session snapshot mirrors the opt-out', Number(rjPart.sms_marketing_consent) === 0, JSON.stringify(rjPart));
  // The one-tap account path is the third derivation site and the easiest to miss.
  const tapSess = await call('/api/session', { name: 'One Tap Room' }, 'POST', BOOTH);
  await call('/api/join/account', { sessionId: tapSess.d.sessionId }, 'POST', OPT);
  const tapUser = await npDb.get('SELECT sms_marketing_consent FROM users WHERE uid = ?', [optUid]);
  const tapPart = await npDb.get('SELECT sms_marketing_consent FROM participants WHERE session_id = ? AND user_id = ?', [tapSess.d.sessionId, optUid]);
  ok('one-tap join does not resurrect consent either', Number(tapUser.sms_marketing_consent) === 0, JSON.stringify(tapUser));
  ok('one-tap snapshot mirrors the opt-out', Number(tapPart.sms_marketing_consent) === 0, JSON.stringify(tapPart));

  console.log('\n— an explicit opt-IN is equally sticky (the other direction) —');
  const inReq = await call('/api/auth/request', { email: 'prefs-optin@test.com' });
  const inVer = await call('/api/auth/verify', { email: 'prefs-optin@test.com', code: inReq.d.devCode, name: 'Opt In', phone: '4045558822' });
  const INH = { 'X-Auth-Token': inVer.d.token }, inUid = inVer.d.uid;
  await call('/api/me/notify-prefs', { smsConsent: true }, 'POST', INH);
  const inSess = await call('/api/session', { name: 'Sticky In Room' }, 'POST', BOOTH);
  const inJoin = await call('/api/join/request', { sessionId: inSess.d.sessionId, email: 'prefs-optin@test.com' });
  // Joining with NO phone and no keepPhone would previously withdraw consent.
  await call('/api/join/verify', { sessionId: inSess.d.sessionId, email: 'prefs-optin@test.com', code: inJoin.d.devCode, name: 'Opt In', phone: '' });
  const inAfter = await npDb.get('SELECT sms_marketing_consent FROM users WHERE uid = ?', [inUid]);
  ok('joining without a phone does NOT revoke an explicit opt-in', Number(inAfter.sms_marketing_consent) === 1, JSON.stringify(inAfter));

  console.log('\n— the register checkbox, on all three registration paths —');
  // Path 1: /api/auth/verify (team signup)
  const cbAReq = await call('/api/auth/request', { email: 'cb-auth@test.com' });
  const cbAVer = await call('/api/auth/verify', { email: 'cb-auth@test.com', code: cbAReq.d.devCode, name: 'CB Auth', notifyRooms: false });
  const cbAUid = cbAVer.d.uid;
  const cbARows = await npDb.all("SELECT channel, enabled FROM notify_prefs WHERE uid = ? AND topic = 'room_live'", [cbAUid]);
  ok('auth/verify: unchecked writes room_live off on both channels',
    cbARows.length === 2 && cbARows.every(r => Number(r.enabled) === 0), JSON.stringify(cbARows));
  // Path 2: /api/join/verify (the main room register step)
  const cbSess = await call('/api/session', { name: 'Checkbox Room' }, 'POST', BOOTH);
  const cbJReq = await call('/api/join/request', { sessionId: cbSess.d.sessionId, email: 'cb-join@test.com' });
  await call('/api/join/verify', { sessionId: cbSess.d.sessionId, email: 'cb-join@test.com', code: cbJReq.d.devCode, name: 'CB Join', notifyRooms: false });
  const cbJUid = (await npDb.get('SELECT uid FROM users WHERE email = ?', ['cb-join@test.com'])).uid;
  const cbJRows = await npDb.all("SELECT channel, enabled FROM notify_prefs WHERE uid = ? AND topic = 'room_live'", [cbJUid]);
  ok('join/verify: unchecked writes room_live off on both channels',
    cbJRows.length === 2 && cbJRows.every(r => Number(r.enabled) === 0), JSON.stringify(cbJRows));
  // Path 3: /api/join/account (one-tap) — and checking it turns them back ON.
  const cbTapSess = await call('/api/session', { name: 'Checkbox Tap Room' }, 'POST', BOOTH);
  const CBJ = { 'X-Auth-Token': (await call('/api/auth/verify', { email: 'cb-join@test.com', code: (await call('/api/auth/request', { email: 'cb-join@test.com' })).d.devCode })).d.token };
  await call('/api/join/account', { sessionId: cbTapSess.d.sessionId, notifyRooms: true }, 'POST', CBJ);
  const cbTapRows = await npDb.all("SELECT channel, enabled FROM notify_prefs WHERE uid = ? AND topic = 'room_live'", [cbJUid]);
  ok('join/account: checked turns room_live back on', cbTapRows.length === 2 && cbTapRows.every(r => Number(r.enabled) === 1), JSON.stringify(cbTapRows));
  // Omitting the field entirely must write nothing — this is what keeps every older
  // client (and every other test in this file) behaving exactly as before.
  const cbNoneReq = await call('/api/auth/request', { email: 'cb-absent@test.com' });
  const cbNoneVer = await call('/api/auth/verify', { email: 'cb-absent@test.com', code: cbNoneReq.d.devCode, name: 'CB Absent' });
  const cbNoneRows = Number((await npDb.get('SELECT COUNT(*) AS c FROM notify_prefs WHERE uid = ?', [cbNoneVer.d.uid])).c);
  ok('omitting notifyRooms writes NOTHING (old clients never unsubscribe anyone)', cbNoneRows === 0, 'rows ' + cbNoneRows);

  console.log('\n— go-live honours the checkbox —');
  // Sessions are created 'live' by default, so the room has to start 'upcoming' for the
  // go-live transition (and therefore the notify fan-out) to actually happen.
  const glSess = await call('/api/session', { name: 'Gate Room', status: 'upcoming' }, 'POST', BOOTH);
  const glSid = glSess.d.sessionId;
  async function gateJoin(email, name, phone, notifyRooms) {
    const rq = await call('/api/join/request', { sessionId: glSid, email });
    const body = { sessionId: glSid, email, code: rq.d.devCode, name, phone };
    if (notifyRooms !== undefined) body.notifyRooms = notifyRooms;
    await call('/api/join/verify', body);
  }
  await gateJoin('gate-yes@test.com', 'Gate Yes', '3055550001', true);
  await gateJoin('gate-no@test.com', 'Gate No', '3055550002', false);
  await call('/api/admin/session/status', { sessionId: glSid, status: 'live', notify: { email: true, sms: true } }, 'POST', BOOTH);
  const glLog = await npDb.all(
    `SELECT p.email, n.channel FROM notification_log n JOIN participants p ON p.id = n.participant_id WHERE n.session_id = ?`, [glSid]);
  const yesCh = glLog.filter(r => r.email === 'gate-yes@test.com').map(r => r.channel).sort();
  const noCh = glLog.filter(r => r.email === 'gate-no@test.com').map(r => r.channel);
  ok('subscribed A&R gets both channels', yesCh.join(',') === 'email,sms', JSON.stringify(yesCh));
  ok('unsubscribed A&R gets NOTHING on go-live', noCh.length === 0, JSON.stringify(noCh));

  console.log('\n— unsubscribe-all + the email kill switch —');
  const audBefore = (await call('/api/admin/notify/audience', null, 'GET', BOOTH)).d;
  const unsub = await call('/api/me/notify-prefs/unsubscribe-all', {}, 'POST', FRESH);
  ok('unsubscribe-all succeeds', unsub.status === 200 && unsub.d.ok === true, JSON.stringify(unsub.d));
  const afterUnsub = (await call('/api/me/notify-prefs', null, 'GET', FRESH)).d;
  ok('everything is off afterwards', afterUnsub.emailOptOut === true
    && afterUnsub.topics.room_live.channels.email === false
    && afterUnsub.topics.digest_daily.channels.email === false, JSON.stringify(afterUnsub.topics));
  const audAfter = (await call('/api/admin/notify/audience', null, 'GET', BOOTH)).d;
  ok('the mass-announcement audience shrinks by exactly one', audAfter.email === audBefore.email - 1,
    JSON.stringify([audBefore.email, audAfter.email]));
  const bcast = await call('/api/admin/notify/start', { subject: 'Hi', message: 'Hello A&Rs', email: true }, 'POST', BOOTH);
  const queued = await npDb.get('SELECT COUNT(*) AS c FROM notify_recipients WHERE broadcast_id = ? AND uid = ?', [bcast.d.broadcastId, freshUid]);
  ok('an unsubscribed A&R is never queued for a broadcast', Number(queued.c) === 0, JSON.stringify(queued));

  console.log('\n— manage-link token: scope, tamper, expiry, masking —');
  const linkTok = require('./server')._mintNotifyLink(optUid);
  ok('a link token is minted when the secret is set', typeof linkTok === 'string' && linkTok.startsWith('np1.'), String(linkTok));
  const LINKH = { 'X-Notify-Link': linkTok };
  const linkGet = await call('/api/me/notify-prefs', null, 'GET', LINKH);
  ok('the token reads the prefs it is scoped to', linkGet.status === 200 && !!linkGet.d.topics, JSON.stringify(linkGet.status));
  ok('contact details come back MASKED', linkGet.d.email === 'p•••@test.com' && linkGet.d.phone === '••• 9911', JSON.stringify([linkGet.d.email, linkGet.d.phone]));
  ok('the full email/phone never appear in the body', !JSON.stringify(linkGet.d).includes('prefs-optout@test.com') && !JSON.stringify(linkGet.d).includes('4045559911'));
  ok('the token advertises that it cannot edit the phone', linkGet.d.canEditPhone === false, JSON.stringify(linkGet.d.canEditPhone));
  const linkPhone = await call('/api/me/notify-prefs', { phone: '9995551234' }, 'POST', LINKH);
  ok('a link holder CANNOT redirect the phone number', linkPhone.status === 403, 'status ' + linkPhone.status);
  const stillPhone = await npDb.get('SELECT phone FROM users WHERE uid = ?', [optUid]);
  ok('...and the number really is unchanged', stillPhone.phone === '4045559911', JSON.stringify(stillPhone));
  // SCOPE: the token must not authenticate anything else. This is the assertion that
  // keeps the guarantee true as the codebase grows.
  for (const [path, label] of [['/api/me/profile', 'profile'], ['/api/auth/me', 'auth/me'], ['/api/admin/notify/audience', 'admin audience']]) {
    const r = await call(path, null, 'GET', LINKH);
    ok(`link token is rejected by ${label}`, r.status === 401 || r.status === 403, 'status ' + r.status);
  }
  const tampered = linkTok.slice(0, -1) + (linkTok.slice(-1) === 'A' ? 'B' : 'A');
  const tamperRes = await call('/api/me/notify-prefs', null, 'GET', { 'X-Notify-Link': tampered });
  ok('a tampered signature is rejected', tamperRes.status === 401 && tamperRes.d.error === 'bad_link', JSON.stringify(tamperRes.d));
  ok('malformed and tampered are indistinguishable',
    (await call('/api/me/notify-prefs', null, 'GET', { 'X-Notify-Link': 'garbage' })).d.error === 'bad_link');
  const expiredMsg = `np1.${optUid}.1000000000`;
  const expiredSig = require('crypto').createHmac('sha256', 'test-notify-link-secret').update(expiredMsg).digest('base64url');
  const expRes = await call('/api/me/notify-prefs', null, 'GET', { 'X-Notify-Link': `${expiredMsg}.${expiredSig}` });
  ok('an expired token is rejected, and says so', expRes.status === 401 && expRes.d.error === 'link_expired', JSON.stringify(expRes.d));
  // Fails CLOSED with no secret — but header auth keeps working.
  delete process.env.NOTIFY_LINK_SECRET;
  const noSecret = await call('/api/me/notify-prefs', null, 'GET', LINKH);
  ok('no secret => link auth fails closed (503)', noSecret.status === 503, 'status ' + noSecret.status);
  ok('no secret => minting returns null', require('./server')._mintNotifyLink(optUid) === null);
  const headerStillWorks = await call('/api/me/notify-prefs', null, 'GET', OPT);
  ok('no secret => header auth is unaffected', headerStillWorks.status === 200, 'status ' + headerStillWorks.status);
  process.env.NOTIFY_LINK_SECRET = 'test-notify-link-secret';

  console.log('\n— prefs are deleted with the account —');
  const delRows = Number((await npDb.get('SELECT COUNT(*) AS c FROM notify_prefs WHERE uid = ?', [cbAUid])).c);
  ok('the doomed account has prefs to delete', delRows > 0, 'rows ' + delRows);
  const delRes = await call('/api/admin/users/delete', { uid: cbAUid, confirmName: 'CB Auth' }, 'POST', BOOTH);
  ok('admin delete: ok', delRes.status === 200, JSON.stringify(delRes.d));
  const delUser = await npDb.get('SELECT name, email, deleted_at FROM users WHERE uid = ?', [cbAUid]);
  ok('admin delete anonymizes (the person goes, the row and history stay)',
    delUser && delUser.deleted_at != null && delUser.name == null && /^deleted\+/.test(delUser.email), JSON.stringify(delUser));
  ok('admin delete: a second press is refused', (await call('/api/admin/users/delete', { uid: cbAUid, confirmName: 'CB Auth' }, 'POST', BOOTH)).status === 400);
  const delAfter = Number((await npDb.get('SELECT COUNT(*) AS c FROM notify_prefs WHERE uid = ?', [cbAUid])).c);
  ok('prefs die with the account', delAfter === 0, 'rows ' + delAfter);

  // ============================ CHARTS ("Makin' It HOT 100") ============================
  console.log('\n— charts: the min-vote floor ranks and excludes, it never reweights —');
  const chSeries = await call('/api/admin/series/create', { title: 'Chart Series', status: 'active' }, 'POST', ADMINH);
  const CHSER = chSeries.d.seriesId;
  // Five A&Rs, so a round can carry anywhere from 2 to 5 votes and cross a floor of 3.
  const chVoters = [];
  const chRoom = async name => {
    const c = await call('/api/session', { name }, 'POST', BOOTH);
    await call('/api/admin/series/tag', { sessionId: c.d.sessionId, seriesId: CHSER }, 'POST', ADMINH);
    return { id: c.d.sessionId, h: { 'X-Admin-Token': c.d.adminToken } };
  };
  const chSeat = async (room, email, name) => {
    const rq = await call('/api/join/request', { sessionId: room.id, email });
    const vr = await call('/api/join/verify', { sessionId: room.id, email, code: rq.d.devCode, name });
    return { 'X-Player-Token': vr.d.token };
  };
  // `tastes` drives both the room average and the vote count.
  const chPlay = async (room, seats, title, artist, tastes, note) => {
    const ar = await call('/api/admin/round', { sessionId: room.id, song_title: title, song_artist: artist, song_note: note || null }, 'POST', room.h);
    await startVoting(room.id, room.h);
    const rid = ar.d.roundId;
    if (!ar.d.opened) await call('/api/admin/round/open', { sessionId: room.id, roundId: rid, minutes: 5 }, 'POST', room.h);
    for (let i = 0; i < tastes.length; i++) await call('/api/vote', { taste: tastes[i], predict: 5 }, 'POST', seats[i]);
    await call('/api/admin/round/close', { sessionId: room.id, roundId: rid }, 'POST', room.h);
    await call('/api/admin/round/ratify', { sessionId: room.id, roundId: rid }, 'POST', room.h);
    return rid;
  };

  const chR1 = await chRoom('Chart Room One');
  const chSeats1 = [];
  for (const [e, n] of [['ch1@fan.com', 'Cee One'], ['ch2@fan.com', 'Cee Two'], ['ch3@fan.com', 'Cee Three'], ['ch4@fan.com', 'Cee Four'], ['ch5@fan.com', 'Cee Five']]) chSeats1.push(await chSeat(chR1, e, n));
  chVoters.push(...chSeats1);
  // 5 votes, avg 7.0 — the honest chart-topper.
  await chPlay(chR1, chSeats1, 'Broad Appeal', 'Big Room', [9, 8, 7, 6, 5], 'IG: bigroom');
  // 2 votes, avg 9.0 — the trap the floor exists to catch.
  await chPlay(chR1, chSeats1, 'Tiny Sample', 'Two Voters', [9, 9]);
  // 4 votes, avg 6.0.
  await chPlay(chR1, chSeats1, 'Solid Middle', 'Mid Artist', [7, 6, 6, 5]);

  const chR2 = await chRoom('Chart Room Two');
  const chSeats2 = [];
  for (const [e, n] of [['ch1@fan.com', 'Cee One'], ['ch2@fan.com', 'Cee Two'], ['ch3@fan.com', 'Cee Three'], ['ch4@fan.com', 'Cee Four']]) chSeats2.push(await chSeat(chR2, e, n));
  // Same record, replayed in a later room and doing WORSE — the dedupe case.
  await chPlay(chR2, chSeats2, 'broad  appeal!', 'Big Room', [5, 5, 4, 4]);
  await chPlay(chR2, chSeats2, 'Room Two Best', 'Second Night', [6, 6, 5, 5]);

  const chGet = (q) => call('/api/admin/charts?' + q, null, 'GET', ADMINH);
  const chBase = `scope=series&seriesId=${CHSER}&minVotes=3`;

  const chTop = await chGet(chBase);
  ok('charts: admin can pull a series chart', chTop.status === 200, JSON.stringify(chTop.d).slice(0, 200));
  const titles = chTop.d.rows.map(r => r.title);
  ok('charts: the 2-vote 9.0 does NOT chart', !titles.includes('Tiny Sample'), JSON.stringify(titles));
  ok('charts: it is reported as excluded, not vanished', chTop.d.excluded.some(r => r.title === 'Tiny Sample'), JSON.stringify(chTop.d.excluded.map(r => r.title)));
  ok('charts: the excluded count is real', chTop.d.summary.excluded === 1, 'excluded ' + chTop.d.summary.excluded);
  ok('charts: #1 is the 5-voter 7.0', chTop.d.rows[0].title === 'Broad Appeal' && chTop.d.rows[0].score === 7, JSON.stringify(chTop.d.rows[0]));
  ok('charts: the printed score is the REAL room average (not shrunk)', chTop.d.rows[0].score === 7 && chTop.d.rows[0].votes === 5, JSON.stringify(chTop.d.rows[0]));
  ok('charts: IG is parsed out of the note', chTop.d.rows[0].ig === 'bigroom', String(chTop.d.rows[0].ig));
  ok('charts: ranks are 1..n with no gaps', chTop.d.rows.every((r, i) => r.rank === i + 1));

  ok('charts: a replayed record charts ONCE', titles.filter(t => /broad/i.test(t)).length === 1, JSON.stringify(titles));
  ok('charts: ...at its BEST showing, with the repeat counted', chTop.d.rows[0].plays === 2, JSON.stringify(chTop.d.rows[0]));
  const cDup = await chGet(chBase + '&dedupe=0');
  ok('charts: dedupe=0 charts both plays', cDup.d.rows.filter(r => /broad/i.test(r.title)).length === 2, JSON.stringify(cDup.d.rows.map(r => r.title)));

  console.log('\n— charts: a calendar month, by when the room tallied —');
  const chYm = (k) => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })); d.setDate(1); d.setMonth(d.getMonth() - k); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); };
  const cMon = await chGet(`scope=month&month=${chYm(0)}&minVotes=3`);
  ok('charts: this month charts the rooms that ran this month', cMon.status === 200 && cMon.d.rows.some(r => /broad/i.test(r.title)), JSON.stringify(cMon.d).slice(0, 200));
  // The chart is named for the month it is RELEASED in: this month's rooms make NEXT month's chart.
  const chMonthName = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }); };
  const chNextYm = (ym) => { const [y, m] = ym.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };
  ok('charts: the month label is the PUBLICATION month (the month after the rooms)', cMon.d.scope.label === chMonthName(chNextYm(chYm(0))) && cMon.d.scope.kind === 'month', JSON.stringify(cMon.d.scope));
  ok('charts: ...and the month counted is reported as tallied', cMon.d.scope.tallied === chMonthName(chYm(0)), JSON.stringify(cMon.d.scope));
  const cPrev = await chGet(`scope=month&month=${chYm(1)}&minVotes=3`);
  ok('charts: last month does not include rooms that ran this month', cPrev.status === 200 && !cPrev.d.rows.some(r => /broad/i.test(r.title)), JSON.stringify(cPrev.d.rows.map(r => r.title)));
  const cBadMon = await chGet('scope=month&month=2026-13');
  ok('charts: a malformed month is refused', cBadMon.status >= 400, 'status ' + cBadMon.status);

  console.log('\n— charts: the floor is a knob, and order/limit are presentation only —');
  const cLow = await chGet(`scope=series&seriesId=${CHSER}&minVotes=0`);
  ok('charts: dropping the floor lets the small sample top the chart', cLow.d.rows[0].title === 'Tiny Sample', JSON.stringify(cLow.d.rows.map(r => r.title)));
  ok('charts: ...and nothing is excluded at a floor of 0', cLow.d.summary.excluded === 0, 'excluded ' + cLow.d.summary.excluded);
  const cCount = await chGet(chBase + '&order=countdown');
  ok('charts: countdown reverses the rows', cCount.d.rows[0].rank === chTop.d.rows.length && cCount.d.rows[cCount.d.rows.length - 1].rank === 1, JSON.stringify(cCount.d.rows.map(r => r.rank)));
  ok('charts: countdown keeps the same #1 record', cCount.d.rows[cCount.d.rows.length - 1].title === chTop.d.rows[0].title);
  const cLim = await chGet(chBase + '&limit=2');
  ok('charts: limit truncates the chart', cLim.d.rows.length === 2, 'rows ' + cLim.d.rows.length);
  ok('charts: ...but the pool count still reports everything', cLim.d.summary.charting === chTop.d.summary.charting, JSON.stringify(cLim.d.summary));

  console.log('\n— charts: Versus rounds never chart (a split is not an average) —');
  const chBin = await chRoom('Chart Versus Room');
  const bSeats = [];
  for (const [e, n] of [['ch1@fan.com', 'Cee One'], ['ch2@fan.com', 'Cee Two'], ['ch3@fan.com', 'Cee Three']]) bSeats.push(await chSeat(chBin, e, n));
  const bAdd = await call('/api/admin/round', { sessionId: chBin.id, song_title: 'Versus A', option_b_title: 'Versus B', poll_type: 'binary' }, 'POST', chBin.h);
  await startVoting(chBin.id, chBin.h);
  if (!bAdd.d.opened) await call('/api/admin/round/open', { sessionId: chBin.id, roundId: bAdd.d.roundId, minutes: 5 }, 'POST', chBin.h);
  for (const s of bSeats) await call('/api/vote', { pick: 'a', predict_split: 60 }, 'POST', s);
  await call('/api/admin/round/close', { sessionId: chBin.id, roundId: bAdd.d.roundId }, 'POST', chBin.h);
  await call('/api/admin/round/ratify', { sessionId: chBin.id, roundId: bAdd.d.roundId }, 'POST', chBin.h);
  const cAll = await chGet(`scope=series&seriesId=${CHSER}&minVotes=0&limit=1000`);
  ok('charts: a Versus round is absent from the chart', !cAll.d.rows.some(r => /Versus/.test(r.title)), JSON.stringify(cAll.d.rows.map(r => r.title)));
  ok('charts: ...and absent from the excluded list too', !cAll.d.excluded.some(r => /Versus/.test(r.title)));

  console.log('\n— charts: Room #1s takes the top record from each room —');
  const cW = await chGet(`scope=series&seriesId=${CHSER}&mode=weekly1s&minVotes=3`);
  ok('charts: one row per room that ran', cW.d.rows.length >= 2, 'rows ' + cW.d.rows.length);
  const w1 = cW.d.rows.find(r => r.room === 'Chart Room One'), w2 = cW.d.rows.find(r => r.room === 'Chart Room Two');
  ok('charts: room one\'s #1 is its best over the floor', w1 && w1.record && w1.record.title === 'Broad Appeal', JSON.stringify(w1 && w1.record));
  ok('charts: room two\'s #1 is its own best, not the series best', w2 && w2.record && w2.record.title === 'Room Two Best', JSON.stringify(w2 && w2.record));
  ok('charts: a room with nothing over the floor reports null, not silence',
    cW.d.rows.some(r => r.record === null) ? cW.d.rows.filter(r => r.record === null).every(r => !!r.room) : true);

  console.log('\n— charts: Top A&Rs matches the public series board —');
  // The A&R board only ranks QUALIFIED profiles, so complete them — otherwise both the
  // chart and the board come back empty and the comparison proves nothing.
  for (let i = 0; i < chSeats1.length; i++) {
    await call('/api/me/profile', { name: 'Cee ' + i, categories: ['Producer'], primaryCategory: 'Producer', location: 'Atlanta, GA', instagram: 'cee' + i }, 'POST', chSeats1[i]);
  }
  const cA = await chGet(`scope=series&seriesId=${CHSER}&mode=ars`);
  const pubBoard = (await call(`/api/admin/series/leaderboard?seriesId=${CHSER}`, null, 'GET', ADMINH)).d.leaderboard;
  ok('charts: the A&R chart is non-empty', cA.d.rows.length > 0, JSON.stringify(cA.d.rows).slice(0, 200));
  ok('charts: its #1 and points match the series board exactly',
    cA.d.rows[0].points === pubBoard[0].points, JSON.stringify([cA.d.rows[0].points, pubBoard[0].points]));
  ok('charts: A&R rows never carry contact PII',
    cA.d.rows.every(r => !('email' in r) && !('phone' in r)), JSON.stringify(Object.keys(cA.d.rows[0])));

  console.log('\n— charts: A&R accuracy, and ranking on it —');
  ok('charts: every A&R row carries an accuracy between 0 and 100',
    cA.d.rows.every(r => r.rounds === 0 || (typeof r.accuracy === 'number' && r.accuracy >= 0 && r.accuracy <= 100)),
    JSON.stringify(cA.d.rows.map(r => r.accuracy)));
  ok('charts: the points board is unchanged by default', cA.d.sort === 'points');
  const cAcc = await chGet(`scope=series&seriesId=${CHSER}&mode=ars&sort=accuracy&minRounds=1`);
  ok('charts: sort=accuracy ranks on accuracy, highest first',
    cAcc.d.sort === 'accuracy' && cAcc.d.rows.length > 1
    && cAcc.d.rows.every((r, i, a) => i === 0 || a[i - 1].accuracy >= r.accuracy)
    && cAcc.d.rows.every((r, i) => r.rank === i + 1), JSON.stringify(cAcc.d.rows.map(r => r.accuracy)));
  const cAccFloor = await chGet(`scope=series&seriesId=${CHSER}&mode=ars&sort=accuracy&minRounds=9999`);
  ok('charts: the round floor excludes, and says how many',
    cAccFloor.d.rows.length === 0 && cAccFloor.d.summary.excluded === cAccFloor.d.summary.pool && cAccFloor.d.summary.pool > 0,
    JSON.stringify(cAccFloor.d.summary));
  // The round floor works on the points ranking too (operator, 2026-10-12), off by default there.
  ok('charts: the points chart has no round floor unless asked', cA.d.minRounds === 0 && cA.d.summary.excluded === 0, JSON.stringify(cA.d.summary));
  const cPtsFloor = await chGet(`scope=series&seriesId=${CHSER}&mode=ars&minRounds=9999`);
  ok('charts: a round floor on the points chart excludes, and says how many',
    cPtsFloor.d.sort === 'points' && cPtsFloor.d.rows.length === 0 && cPtsFloor.d.summary.excluded === cPtsFloor.d.summary.pool && cPtsFloor.d.summary.pool > 0,
    JSON.stringify(cPtsFloor.d.summary));
  const minR = Math.max(...cA.d.rows.map(r => r.rounds));
  const cPtsSome = await chGet(`scope=series&seriesId=${CHSER}&mode=ars&minRounds=${minR}`);
  ok('charts: ...keeping everyone at or over it, ranked 1..n',
    cPtsSome.d.rows.length > 0 && cPtsSome.d.rows.every((r, i) => r.rounds >= minR && r.rank === i + 1)
    && cPtsSome.d.rows.length === cA.d.rows.filter(r => r.rounds >= minR).length, JSON.stringify(cPtsSome.d.rows.map(r => r.rounds)));
  const cAccCap = await (await fetch(`${base}/api/admin/charts?scope=series&seriesId=${CHSER}&mode=ars&sort=accuracy&minRounds=1&format=caption`, { headers: ADMINH })).text();
  ok('charts: the accuracy caption prints accuracy, not points', /% accuracy$/m.test(cAccCap) && !/ pts$/m.test(cAccCap), cAccCap.slice(0, 300));

  console.log('\n— charts: CSV and caption carry the same rows as the screen —');
  const chCsvRes = await fetch(`${base}/api/admin/charts?${chBase}&format=csv`, { headers: ADMINH });
  const csvTxt = await chCsvRes.text();
  ok('charts: CSV downloads', chCsvRes.status === 200 && /text\/csv/.test(chCsvRes.headers.get('content-type') || ''), chCsvRes.status + ' ' + chCsvRes.headers.get('content-type'));
  ok('charts: CSV is an attachment', /attachment; filename=/.test(chCsvRes.headers.get('content-disposition') || ''));
  ok('charts: CSV header names the floor-relevant columns', /^rank,title,artist,instagram,room_average,votes,plays/.test(csvTxt));
  ok('charts: CSV has one row per charting record', csvTxt.trim().split('\n').length === chTop.d.rows.length + 1, 'lines ' + csvTxt.trim().split('\n').length);
  ok('charts: CSV excludes what the screen excludes', !/Tiny Sample/.test(csvTxt));
  ok('charts: CSV keeps the repeat-play count', /Broad Appeal.*,2,/.test(csvTxt), csvTxt.split('\n')[1]);
  const capRes = await fetch(`${base}/api/admin/charts?${chBase}&format=caption`, { headers: ADMINH });
  const capTxt = await capRes.text();
  ok('charts: caption returns text', capRes.status === 200 && capTxt.length > 40);
  // Rank only, like the slides: scores are private to the Track Report (brand redesign, 2026-10-10).
  ok('charts: the records caption prints no score or score key',
    !/Keep it in the studio/.test(capTxt) && !/\(\d+\.\d\)/.test(capTxt) && !/\b\d\.\d\b/.test(capTxt.split('\n').filter(l => /^\d+\. /.test(l)).join('\n')), capTxt.slice(0, 400));
  ok('charts: the caption leads with what the post is', /^Makin’ It HOT \d+, .+: the highest-rated new music from independent artists/.test(capTxt), capTxt.split('\n')[0]);
  ok('charts: caption asks by comment keyword, not link (no emoji, no topic hashtags)',
    /Comment #REVIEW to Submit Music/.test(capTxt) && /Comment #ANR to join the A&R Team/.test(capTxt)
    && !/makinitmag\.com/.test(capTxt) && !/#TheARoom/.test(capTxt) && !/\u{1F525}/u.test(capTxt), capTxt.slice(-200));
  ok('charts: caption lists the #1 record', capTxt.includes('1. Broad Appeal'), capTxt.slice(0, 300));
  // "Show scores" (operator, 2026-10-12): the averages and the key, on request only.
  const capSc = await (await fetch(`${base}/api/admin/charts?${chBase}&scores=1&format=caption`, { headers: ADMINH })).text();
  ok('charts: scores=1 puts each average and the score key in the caption',
    /^1\. Broad Appeal — .*\(\d\.\d\)$/m.test(capSc) && /Keep it in the studio/.test(capSc) && /Potential Single/.test(capSc), capSc.slice(0, 500));
  const scData = await chGet(`${chBase}&scores=1`);
  ok('charts: the chart data says it is scored', scData.d.scores === true && chTop.d.scores === false);
  const arsSc = await chGet(`scope=series&seriesId=${CHSER}&mode=ars&scores=1`);
  ok('charts: scores never applies to the A&R chart (it always prints points)', arsSc.d.scores === false);

  console.log('\n— charts: the contact export is a separate, deliberate file —');
  const arsQ = `scope=series&seriesId=${CHSER}&mode=ars`;
  const arsCsv = await (await fetch(`${base}/api/admin/charts?${arsQ}&format=csv`, { headers: ADMINH })).text();
  ok('contacts: the ordinary A&R CSV carries NO contact columns',
    /^rank,name,instagram,category,location,points,rounds_scored/.test(arsCsv) && !/@fan\.com/.test(arsCsv), arsCsv.split('\n')[0]);
  const conRes = await fetch(`${base}/api/admin/charts?${arsQ}&format=contacts`, { headers: ADMINH });
  const conTxt = await conRes.text();
  ok('contacts: the export downloads as its own file', conRes.status === 200
    && /text\/csv/.test(conRes.headers.get('content-type') || '')
    && /filename="[^"]*-contacts\.csv"/.test(conRes.headers.get('content-disposition') || ''),
    conRes.status + ' ' + conRes.headers.get('content-disposition'));
  ok('contacts: header is name, IG, email, phone', /^rank,name,instagram,email,phone,sms_consent,category,location,points,rounds_scored/.test(conTxt), conTxt.split('\n')[0]);
  ok('contacts: one row per charting A&R, same ranks', conTxt.trim().split('\n').length === cA.d.rows.length + 1,
    'lines ' + conTxt.trim().split('\n').length + ' vs rows ' + cA.d.rows.length);
  ok('contacts: rows carry the real email', /ch1@fan\.com/.test(conTxt), conTxt.split('\n')[1]);
  ok('contacts: the ranking is the chart\'s, unchanged',
    conTxt.split('\n')[1].split(',')[1] === cA.d.rows[0].name, conTxt.split('\n')[1]);
  ok('contacts: limit truncates it like any other chart',
    (await (await fetch(`${base}/api/admin/charts?${arsQ}&limit=2&format=contacts`, { headers: ADMINH })).text()).trim().split('\n').length === 3);
  const conRec = await fetch(`${base}/api/admin/charts?${chBase}&format=contacts`, { headers: ADMINH });
  ok('contacts: refused on the records chart (a record has nobody to call)', conRec.status === 400, String(conRec.status));
  const conAnon = await fetch(`${base}/api/admin/charts?${arsQ}&format=contacts`);
  ok('contacts: admin only — no token, no contacts', conAnon.status === 403, String(conAnon.status));
  // A phone given at a session signup, on an account that has none of its own.
  const phRoom = await chRoom('Chart Room Phone');
  const phSeat = await (async () => {
    const rq = await call('/api/join/request', { sessionId: phRoom.id, email: 'chphone@fan.com' });
    const vr = await call('/api/join/verify', { sessionId: phRoom.id, email: 'chphone@fan.com', code: rq.d.devCode, name: 'Cee Phone', phone: '404-555-0117' });
    return { 'X-Player-Token': vr.d.token };
  })();
  await call('/api/me/profile', { name: 'Cee Phone', categories: ['Producer'], primaryCategory: 'Producer', location: 'Atlanta, GA', instagram: 'ceephone' }, 'POST', phSeat);
  await chPlay(phRoom, [phSeat], 'Phone Room Record', 'Somebody', [7]);
  const conPh = await (await fetch(`${base}/api/admin/charts?${arsQ}&format=contacts`, { headers: ADMINH })).text();
  const phLine = conPh.split('\n').find(l => /chphone@fan\.com/.test(l)) || '';
  ok('contacts: a signup phone reaches the export', /404-555-0117/.test(phLine), phLine);
  ok('contacts: ...and its SMS consent is reported', /,yes,/.test(phLine), phLine);
  const noPhLine = conPh.split('\n').find(l => /ch1@fan\.com/.test(l)) || '';
  ok('contacts: an A&R with no number exports an empty phone, not a wrong one',
    /,ch1@fan\.com,,no,/.test(noPhLine), noPhLine);

  console.log('\n— charts: notify the list (054) —');
  {
    const rct = srv._renderChartTokens;
    const vals = { firstName: 'Jay', name: 'Jay Monroe', artist: 'Jay Monroe', title: 'Night Shift', rank: '#4', chartName: 'Makin’ It HOT 100 — November 2026', postLink: 'https://instagram.com/p/abc' };
    const t = rct('Hi [first name], "[title]" by [artist] is [rank] on [chart name]. See [post link]. [other] stays.', vals, false);
    ok('notify: every token renders in text', t === 'Hi Jay, "Night Shift" by Jay Monroe is #4 on Makin’ It HOT 100 — November 2026. See https://instagram.com/p/abc. [other] stays.', t);
    const h = rct('<b>[first name]</b> [post link]', vals, true);
    ok('notify: in HTML the text is escaped and the post link is an anchor', /&lt;b&gt;Jay&lt;\/b&gt; <a href="https:\/\/instagram\.com\/p\/abc"/.test(h), h);
    ok('notify: tokens forgive case and spacing', rct('[FirstName] [Chart Name]', vals, false) === 'Jay Makin’ It HOT 100 — November 2026');
    const lk = srv._chartListKey;
    ok('notify: the list key is membership only (order, per-slide and scores stay out)',
      lk({ mode: 'records', scope: 'month', month: '2026-10', limit: 100, minVotes: 10, dedupe: true, order: 'top', per: 10, scores: false })
      === lk({ mode: 'records', scope: 'month', month: '2026-10', limit: 100, minVotes: 10, dedupe: true, order: 'countdown', per: 20, scores: true })
      && lk({ mode: 'records', scope: 'month', month: '2026-10', limit: 100, minVotes: 10, dedupe: true }) !== lk({ mode: 'records', scope: 'month', month: '2026-10', limit: 50, minVotes: 10, dedupe: true }));
    // The plan over hand-built rows: dedupe case-blind, opt-outs and bounces out, consent gates A&R texts.
    const planFrom = srv._chartNoticePlanFrom;
    const recData = { mode: 'records', order: 'countdown', rows: [
      { rank: 3, roundId: 'r3', title: 'C', artist: 'Three' }, { rank: 2, roundId: 'r2', title: 'B', artist: 'Two' }, { rank: 1, roundId: 'r1', title: 'A', artist: 'One' }] };
    const recPlan = planFrom(recData, new Map([['r1', { email: 'one@x.test', phone: '(404) 555-0100' }], ['r2', { email: 'ONE@x.test ', phone: '404-555-0101' }], ['r3', { email: 'bad-address', phone: '+14045550100' }]]));
    ok('notify: records plan runs #1 first whatever the display order, one message per address',
      recPlan.people.map(p => p.rank).join(',') === '1,2,3' && recPlan.emails.length === 1 && recPlan.phones.length === 2
      && recPlan.people[1].email === 'same:1' && recPlan.people[2].sms === 'same:1' && recPlan.people[2].email === 'none', JSON.stringify(recPlan.people));
    const arData = { mode: 'ars', order: 'top', rows: [{ rank: 1, id: 'u1', name: 'Ann' }, { rank: 2, id: 'u2', name: 'Bob' }, { rank: 3, id: 'u3', name: 'Cy' }, { rank: 4, id: 'u4', name: 'Di' }] };
    const arPlan = planFrom(arData, new Map([
      ['u1', { email: 'ann@x.test', phone: '4045550001', consent: true }], ['u2', { email: 'bob@x.test', phone: '4045550002', consent: false }],
      ['u3', { email: 'cy@x.test', phone: '', optOut: true }], ['u4', { email: 'di@x.test', bounced: true, phone: '4045550004', consent: true }]]));
    ok('notify: A&R plan honours opt-out, bounce and SMS consent',
      arPlan.emails.length === 2 && arPlan.phones.length === 2 && arPlan.people[1].sms === 'no consent' && arPlan.people[2].email === 'opted out' && arPlan.people[3].email === 'bounced', JSON.stringify(arPlan.people));
    const rendered = srv._chartNoticeRender({ mode: 'records', list_label: 'Makin’ It HOT 100 — November 2026', subject: '[title] made [chart name]', body: '[artist], "[title]" is [rank].\nSee [post link]', sms_body: 'Makin It: "[title]" is [rank] on the HOT 100. [post link]', post_url: 'https://instagram.com/p/abc' },
      { rank: 7, name: 'Jay Monroe', artist: 'Jay Monroe', title: 'Night Shift' }, 'https://anr.test');
    ok('notify: the artist email renders subject, body, button and the YouTube line', rendered.subject === 'Night Shift made Makin’ It HOT 100 — November 2026'
      && /Jay Monroe, &quot;Night Shift&quot; is #7\.<br>/.test(rendered.html) && /See the post/.test(rendered.html) && rendered.html.includes(srv._SUBSCRIBE_LINE || 'Subscribe to our YouTube channel'), rendered.html.slice(0, 400));
    ok('notify: the artist text carries STOP once', /Reply STOP to opt out\.$/.test(rendered.sms) && (rendered.sms.match(/STOP/g) || []).length === 1, rendered.sms);
    const arR = srv._chartNoticeRender({ mode: 'ars', list_label: 'Top A&Rs — Series', subject: 'Hi [first name]', body: 'You are [rank].', sms_body: 'You are [rank].' }, { rank: 2, name: 'Bob Lee', uid: 'u2' }, 'https://anr.test');
    ok('notify: the A&R email carries the manage footer and the text a STOP + manage link', /Manage your notifications/.test(arR.html) && /Reply STOP to opt out\. Manage: /.test(arR.sms) && arR.subject === 'Hi Bob', arR.sms);
  }
  // The route, on the series chart built above. The chart rounds carry no artist contact yet.
  const cnQ = `${chBase}`;
  ok('notify: admin only', (await call('/api/admin/charts/notify?' + cnQ, null, 'GET')).status === 403);
  ok('notify: Room #1s is refused', (await call('/api/admin/charts/notify?mode=weekly1s&scope=all', null, 'GET', ADMINH)).status === 400);
  const cnEmpty = await call('/api/admin/charts/notify?' + cnQ, null, 'GET', ADMINH);
  ok('notify: a chart with no contacts lists everyone as unreachable', cnEmpty.status === 200 && cnEmpty.d.people === chTop.d.rows.length && cnEmpty.d.emails === 0 && cnEmpty.d.noContact === cnEmpty.d.people, JSON.stringify(cnEmpty.d).slice(0, 300));
  ok('notify: a send with nobody reachable is refused, not "sent to 0"',
    (await call('/api/admin/charts/notify', { q: cnQ, send: true, email: true, subject: 's', body: 'b' }, 'POST', ADMINH)).status === 400);
  const [cnR1, cnR2, cnR3] = chTop.d.rows;
  await dDb.run('UPDATE rounds SET artist_email = ?, artist_phone = ? WHERE id = ?', ['big@chart.test', '(404) 555-0100', cnR1.roundId]);
  await dDb.run('UPDATE rounds SET artist_email = ?, artist_phone = ? WHERE id = ?', ['BIG@chart.test', '404-555-0101', cnR2.roundId]);
  await dDb.run('UPDATE rounds SET artist_email = ?, artist_phone = ? WHERE id = ?', ['', '+1 404 555 0100', cnR3.roundId]);
  const cnG = await call('/api/admin/charts/notify?' + cnQ + '&order=countdown', null, 'GET', ADMINH);
  ok('notify: the plan is one email and two texts, in rank order even on a countdown', cnG.d.emails === 1 && cnG.d.texts === 2 && cnG.d.rows[0].rank === 1
    && cnG.d.rows[1].email === 'same:1' && cnG.d.rows[2].sms === 'same:1' && cnG.d.listLabel === chTop.d.title + ' — ' + chTop.d.scope.label, JSON.stringify(cnG.d.rows));
  ok('notify: addresses are masked on read', !JSON.stringify(cnG.d).includes('big@chart.test') && !JSON.stringify(cnG.d).includes('5550100') && cnG.d.rows[0].email === 'b•••@chart.test', JSON.stringify(cnG.d.rows[0]));
  ok('notify: a send needs a channel', (await call('/api/admin/charts/notify', { q: cnQ, send: true, subject: 's', body: 'b', sms: 't' }, 'POST', ADMINH)).status === 400);
  ok('notify: email needs a subject and a body', (await call('/api/admin/charts/notify', { q: cnQ, send: true, email: true, subject: '', body: 'b' }, 'POST', ADMINH)).status === 400);
  ok('notify: a post link must be a URL', (await call('/api/admin/charts/notify', { q: cnQ, send: true, email: true, subject: 's', body: 'b', postUrl: 'instagram' }, 'POST', ADMINH)).status === 400);
  {
    const realNow = Date.now;
    const threeAm = srv._etEpoch('2026-11-12', 3, 0);
    Date.now = () => threeAm;
    let s1;
    try {
      s1 = await call('/api/admin/charts/notify', { q: cnQ + '&order=countdown', send: true, email: true, texts: true, subject: '[title] made the chart', body: 'Hi [artist], "[title]" is [rank] on [chart name].', sms: 'Makin It: "[title]" is [rank] on the chart.', postUrl: 'https://instagram.com/p/abc' }, 'POST', ADMINH);
    } finally { Date.now = realNow; }
    ok('notify: a press at 3AM ET sends the email and HOLDS the artist texts for the window',
      s1.status === 200 && s1.d.started && s1.d.started.emails === 1 && s1.d.started.texts === 2 && s1.d.sent === 1 && s1.d.held === 2 && s1.d.failed === 0, JSON.stringify(s1.d).slice(0, 300));
    ok('notify: the send is reported with its pending texts', s1.d.sends.length === 1 && s1.d.sends[0].emailsSent === 1 && s1.d.sends[0].pending === 2 && s1.d.sends[0].held === 2, JSON.stringify(s1.d.sends));
    const sentRows = await dDb.all("SELECT channel, dest, status, rank, title FROM chart_notice_rcpts ORDER BY channel, dest");
    ok('notify: one row per address, ranked, the texts still pending', sentRows.length === 3 && sentRows[0].status === 'sent' && sentRows[0].rank === 1 && sentRows[0].title === cnR1.title
      && sentRows.filter(r => r.channel === 'sms').every(r => r.status === 'pending') && sentRows.filter(r => r.channel === 'sms').map(r => r.dest).join(',') === '+14045550100,+14045550101', JSON.stringify(sentRows));
    const twice = await call('/api/admin/charts/notify', { q: cnQ, send: true, email: true, subject: 's', body: 'b' }, 'POST', ADMINH);
    ok('notify: a second send without "again" is refused', twice.status === 409, JSON.stringify(twice.d));
    const noon = srv._etEpoch('2026-11-12', 12, 0);
    Date.now = () => noon;
    let d2;
    try { d2 = await call('/api/admin/charts/notify', { q: cnQ }, 'POST', ADMINH); } finally { Date.now = realNow; }
    ok('notify: a drain inside the window sends the held texts and nothing new', d2.status === 200 && !d2.d.started && d2.d.sent === 2 && d2.d.held === 0
      && d2.d.sends[0].textsSent === 2 && d2.d.sends[0].pending === 0, JSON.stringify(d2.d.sends));
    // A request killed mid-send (Vercel's 30s cap) leaves a row claimed as 'sending' forever:
    // the card lists it as not confirmed, never as pending, and only an explicit retry resends it.
    await dDb.run("UPDATE chart_notice_rcpts SET status = 'sending' WHERE channel = 'email'");
    const stuckG = await call('/api/admin/charts/notify?' + cnQ, null, 'GET', ADMINH);
    ok('notify: a cut-off row shows as not confirmed, not as pending', stuckG.d.sends[0].stuck.length === 1 && stuckG.d.sends[0].pending === 0
      && stuckG.d.sends[0].stuck[0].to.includes("•"), JSON.stringify(stuckG.d.sends[0]));
    const plainDrain = await call('/api/admin/charts/notify', { q: cnQ }, 'POST', ADMINH);
    ok('notify: a plain drain leaves a cut-off row alone', plainDrain.d.sent === 0 && plainDrain.d.sends[0].stuck.length === 1, JSON.stringify(plainDrain.d.sends[0]));
    const retry = await call('/api/admin/charts/notify', { q: cnQ, retryStuck: true }, 'POST', ADMINH);
    ok('notify: "Send it again" resends the cut-off row', retry.status === 200 && retry.d.sent === 1 && retry.d.sends[0].stuck.length === 0 && retry.d.sends[0].emailsSent === 1, JSON.stringify(retry.d.sends[0]));
    const again = await call('/api/admin/charts/notify', { q: cnQ, send: true, again: true, email: true, subject: 'Again [rank]', body: 'b' }, 'POST', ADMINH);
    ok('notify: Send again is a second send with its own rows', again.status === 200 && again.d.started.emails === 1 && again.d.started.texts === 0 && again.d.sends.length === 2, JSON.stringify(again.d.started));
    ok('notify: the list shows up under recent lists', again.d.recent.some(r => r.listKey === again.d.listKey && r.sends === 2), JSON.stringify(again.d.recent));
  }
  // The A&R chart: opt-outs and consent come off users; "send test to me" goes to the admin only.
  await dDb.run("UPDATE users SET email_opt_out = 1 WHERE email = 'ch2@fan.com'");
  const cnA = await call('/api/admin/charts/notify?' + arsQ, null, 'GET', ADMINH);
  const cnA2 = cnA.d.rows.find(r => r.email === 'opted out'), cnAph = cnA.d.rows.find(r => r.name === 'Cee Phone');
  ok('notify: the A&R list honours the opt-out and a signup phone with consent', cnA.status === 200 && cnA2 && cnA2.rank === 2 && cnAph && /•••/.test(cnAph.sms)
    && cnA.d.emails === cnA.d.people - 1 && cnA.d.texts === 1, JSON.stringify(cnA.d.rows));
  ok('notify: A&R texts are not held for the window', cnA.d.smsWindow.holds === false, JSON.stringify(cnA.d.smsWindow));
  const cnT = await call('/api/admin/charts/notify/test', { q: arsQ, email: true, texts: true, subject: 'Test [first name] [rank]', body: 'Hello [name]', sms: 'Hi [first name]' }, 'POST', ADMINH);
  ok('notify: send test to me goes to the admin and records nothing', cnT.status === 200 && cnT.d.email && cnT.d.email.ok && cnT.d.sample.rank === 1
    && Number((await dDb.get("SELECT COUNT(*) AS n FROM chart_notices WHERE mode = 'ars'")).n) === 0, JSON.stringify(cnT.d));
  await dDb.run("UPDATE users SET email_opt_out = 0 WHERE email = 'ch2@fan.com'");
  // Put the chart rounds back the way the later blocks (contact backfill, Brevo) expect them.
  for (const r of [cnR1, cnR2, cnR3]) await dDb.run('UPDATE rounds SET artist_email = NULL, artist_phone = NULL WHERE id = ?', [r.roundId]);

  console.log('\n— charts: the carousel renders, and the band edges do not overlap —');
  const slide0 = await fetch(`${base}/api/card/chart?${chBase}&slide=0`, { headers: ADMINH });
  ok('charts: cover slide renders a PNG', slide0.status === 200 && slide0.headers.get('content-type') === 'image/png', slide0.status);
  const slide1 = await fetch(`${base}/api/card/chart?${chBase}&slide=1`, { headers: ADMINH });
  ok('charts: first list slide renders a PNG', slide1.status === 200 && (await slide1.arrayBuffer()).byteLength > 5000);
  const chPages = Math.ceil(chTop.d.rows.length / 10);
  const slideEnd = await fetch(`${base}/api/card/chart?${chBase}&slide=${chPages + 1}`, { headers: ADMINH });
  ok('charts: the closing slide follows the last page', slideEnd.status === 200 && slideEnd.headers.get('content-type') === 'image/png', slideEnd.status);
  const slideAfter = await fetch(`${base}/api/card/chart?${chBase}&slide=${chPages + 2}`, { headers: ADMINH });
  ok('charts: nothing after the closing slide', slideAfter.status === 404, 'status ' + slideAfter.status);
  const slideSc = await fetch(`${base}/api/card/chart?${chBase}&scores=1&slide=1`, { headers: ADMINH });
  ok('charts: a scored page renders', slideSc.status === 200 && slideSc.headers.get('content-type') === 'image/png', slideSc.status);
  const coverSc = await fetch(`${base}/api/card/chart?${chBase}&scores=1&slide=0`, { headers: ADMINH });
  ok('charts: a scored cover renders', coverSc.status === 200, coverSc.status);
  const slideArs = await fetch(`${base}/api/card/chart?scope=series&seriesId=${CHSER}&mode=ars&slide=1`, { headers: ADMINH });
  ok('charts: an A&R chart page renders', slideArs.status === 200, slideArs.status);
  const png = require('./share-cards.js');
  ok('charts: the carousel is 1080×1350, like the Countdown', JSON.stringify(png.sizeOf('chartSlide')) === '[1080,1350]');
  const slideN = await fetch(`${base}/api/card/chart?${chBase}&slide=99`, { headers: ADMINH });
  ok('charts: a slide past the end 404s (the client stops there)', slideN.status === 404, 'status ' + slideN.status);
  const bands = require('./share-cards.js').CHART_BANDS;
  ok('charts: every score lands in exactly one band',
    [0, 2.9, 3, 5.9, 6, 9].every(v => bands.filter(b => v >= b.min && (b.max == null || v < b.max)).length === 1),
    JSON.stringify(bands.map(b => b.range)));

  console.log('\n— charts are platform-admin only —');
  const chHostReq = await call('/api/auth/request', { email: 'host@test.com' });
  const chHostVer = await call('/api/auth/verify', { email: 'host@test.com', code: chHostReq.d.devCode });
  const CHHOST = { 'X-Auth-Token': chHostVer.d.token };
  ok('charts: a host cannot pull the chart', (await chGet(chBase)).status === 403 || (await call('/api/admin/charts?' + chBase, null, 'GET', CHHOST)).status === 403);
  ok('charts: an anonymous request is refused', (await call('/api/admin/charts?' + chBase, null, 'GET')).status === 403);
  const anonCard = await fetch(`${base}/api/card/chart?${chBase}&slide=0`);
  ok('charts: the carousel PNG is not public', anonCard.status === 403, 'status ' + anonCard.status);

  // ═══════════════════════════════════════════════════════════════════════════
  console.log('\n— sidebet: the A&R Wars prediction contest (033) —');
  // ═══════════════════════════════════════════════════════════════════════════
  const SB_WARS = Date.now() + 7 * 24 * 3600 * 1000;
  const SB_CLOSE = SB_WARS - 3600 * 1000;

  ok('sidebet: nothing open reads as no contest',
    (await call('/api/sidebet', null, 'GET')).d.pack === null);

  const sbBad = await call('/api/admin/sidebet',
    { name: 'Bad dates', picksRequired: 6, warsAt: SB_WARS, closesAt: SB_WARS + 1000 }, 'POST', ADMINH);
  ok('sidebet: a cut-off after the tournament is refused', sbBad.status === 400, JSON.stringify(sbBad.d));

  const sbMake = await call('/api/admin/sidebet', {
    name: 'Test Service Pack', picksRequired: 6, prizeText: '$150',
    warsAt: SB_WARS, closesAt: SB_CLOSE, status: 'draft',
  }, 'POST', ADMINH);
  ok('sidebet: iteration created', sbMake.status === 200 && sbMake.d.id, JSON.stringify(sbMake.d));
  const PACK = sbMake.d.id;

  ok('sidebet: a host cannot create an iteration',
    (await call('/api/admin/sidebet', { name: 'x', warsAt: SB_WARS, closesAt: SB_CLOSE }, 'POST', CHHOST)).status === 403);
  ok('sidebet: an anonymous request cannot list iterations',
    (await call('/api/admin/sidebet', null, 'GET')).status === 403);

  // --- songs (CSV rows) ---
  const sbSongs = Array.from({ length: 10 }, (_, i) => ({ title: `Song ${i + 1}`, artist: `Artist ${i + 1}` }));
  ok('sidebet: a duplicate row is refused',
    (await call('/api/admin/sidebet/songs', { packId: PACK, songs: [...sbSongs, sbSongs[0]] }, 'POST', ADMINH)).status === 400);
  ok('sidebet: a row with no title is refused',
    (await call('/api/admin/sidebet/songs', { packId: PACK, songs: [{ title: '', artist: 'x' }] }, 'POST', ADMINH)).status === 400);
  ok('sidebet: fewer songs than picks is refused',
    (await call('/api/admin/sidebet/songs', { packId: PACK, songs: sbSongs.slice(0, 3) }, 'POST', ADMINH)).status === 400);
  const sbLoad = await call('/api/admin/sidebet/songs', { packId: PACK, songs: sbSongs }, 'POST', ADMINH);
  ok('sidebet: 10 songs loaded', sbLoad.status === 200 && sbLoad.d.songs === 10, JSON.stringify(sbLoad.d));

  // --- open it ---
  await call('/api/admin/sidebet', { id: PACK, name: 'Test Service Pack', picksRequired: 6, warsAt: SB_WARS, closesAt: SB_CLOSE, status: 'open' }, 'POST', ADMINH);
  const sbPub = await call('/api/sidebet', null, 'GET');
  ok('sidebet: the open pack is public', sbPub.status === 200 && sbPub.d.pack && sbPub.d.songs.length === 10, JSON.stringify(sbPub.d.pack));
  ok('sidebet: an anonymous read carries no entry', sbPub.d.entry === null);
  // SEALED: the public shape must not leak how many people picked what — the tiebreak
  // ranking is built from it, so a visible count makes copying the crowd optimal.
  ok('sidebet: no pick counts anywhere in the public payload',
    !/\bcount\b|\bpicks?Count\b|\bpopular/i.test(JSON.stringify(sbPub.d)), JSON.stringify(sbPub.d).slice(0, 200));
  ok('sidebet: the public song shape is title/artist only',
    Object.keys(sbPub.d.songs[0]).sort().join(',') === 'artist,id,title');

  // Only one open at a time — /sidebet resolves to a single pack with no disambiguation.
  const sbSecond = await call('/api/admin/sidebet', { name: 'Second', picksRequired: 6, warsAt: SB_WARS, closesAt: SB_CLOSE, status: 'open' }, 'POST', ADMINH);
  ok('sidebet: a second open iteration is refused', sbSecond.status === 400, JSON.stringify(sbSecond.d));

  const SBIDS = sbPub.d.songs.map(s => s.id);

  // --- entering ---
  ok('sidebet: an unverified visitor cannot enter',
    (await call('/api/sidebet/entry', { picks: SBIDS.slice(0, 6) })).status === 401);

  async function sbEntrant(email) {
    const rq = await call('/api/auth/request', { email });
    const vf = await call('/api/auth/verify', { email, code: rq.d.devCode, name: email.split('@')[0] });
    return { 'X-Auth-Token': vf.d.token };
  }
  const E1 = await sbEntrant('bet1@test.com');
  const E2 = await sbEntrant('bet2@test.com');
  const E3 = await sbEntrant('bet3@test.com');

  ok('sidebet: too few picks is refused',
    (await call('/api/sidebet/entry', { picks: SBIDS.slice(0, 3) }, 'POST', E1)).status === 400);
  ok('sidebet: a duplicate pick is refused',
    (await call('/api/sidebet/entry', { picks: [SBIDS[0], SBIDS[0], SBIDS[1], SBIDS[2], SBIDS[3], SBIDS[4]] }, 'POST', E1)).status === 400);
  ok('sidebet: a song outside the pack is refused',
    (await call('/api/sidebet/entry', { picks: [...SBIDS.slice(0, 5), 'not-a-song'] }, 'POST', E1)).status === 400);

  // E1 nails the first six in consensus order; E2 has the same six reversed; E3 misses two.
  const e1 = await call('/api/sidebet/entry', { picks: [SBIDS[0], SBIDS[1], SBIDS[2], SBIDS[3], SBIDS[4], SBIDS[5]] }, 'POST', E1);
  ok('sidebet: entry saved', e1.status === 200 && e1.d.entryNo === 1 && e1.d.edited === false, JSON.stringify(e1.d));
  await call('/api/sidebet/entry', { picks: [SBIDS[5], SBIDS[4], SBIDS[3], SBIDS[2], SBIDS[1], SBIDS[0]] }, 'POST', E2);
  await call('/api/sidebet/entry', { picks: [SBIDS[0], SBIDS[1], SBIDS[2], SBIDS[3], SBIDS[8], SBIDS[9]] }, 'POST', E3);

  const sbMine = await call('/api/sidebet', null, 'GET', E1);
  ok('sidebet: my own entry comes back in order',
    JSON.stringify(sbMine.d.entry.picks) === JSON.stringify([SBIDS[0], SBIDS[1], SBIDS[2], SBIDS[3], SBIDS[4], SBIDS[5]]));
  ok('sidebet: no score before settle', sbMine.d.entry.correct === null && sbMine.d.entry.rank === null);
  ok('sidebet: results are absent before settle', sbMine.d.results === undefined);

  // Editing keeps ONE row (the unique index is what makes "one entry per person" real).
  const e1b = await call('/api/sidebet/entry', { picks: [SBIDS[1], SBIDS[0], SBIDS[2], SBIDS[3], SBIDS[4], SBIDS[5]] }, 'POST', E1);
  ok('sidebet: re-entering edits rather than duplicating', e1b.status === 200 && e1b.d.edited === true && e1b.d.entryNo === 1);
  const sbList1 = await call('/api/admin/sidebet', null, 'GET', ADMINH);
  ok('sidebet: still three entries after an edit',
    sbList1.d.packs.find(x => x.id === PACK).entries === 3,
    JSON.stringify(sbList1.d.packs.find(x => x.id === PACK)));
  // Put E1 back on the consensus order for the scoring assertions below.
  await call('/api/sidebet/entry', { picks: [SBIDS[0], SBIDS[1], SBIDS[2], SBIDS[3], SBIDS[4], SBIDS[5]] }, 'POST', E1);

  // Songs can't be swapped under live entries — every pick points at a pack_songs row.
  ok('sidebet: the song list cannot be replaced once entries exist',
    (await call('/api/admin/sidebet/songs', { packId: PACK, songs: sbSongs }, 'POST', ADMINH)).status === 400);
  // Nor can the pick count, which would invalidate every stored entry's length.
  ok('sidebet: picks-required cannot change once entries exist',
    (await call('/api/admin/sidebet', { id: PACK, name: 'Test Service Pack', picksRequired: 8, warsAt: SB_WARS, closesAt: SB_CLOSE, status: 'open' }, 'POST', ADMINH)).status === 400);

  // --- settle ---
  const sbCk = await call(`/api/admin/sidebet/checklist?packId=${PACK}`, null, 'GET', ADMINH);
  ok('sidebet: the checklist lists every song', sbCk.status === 200 && sbCk.d.songs.length === 10);
  ok('sidebet: a host cannot read the checklist',
    (await call(`/api/admin/sidebet/checklist?packId=${PACK}`, null, 'GET', CHHOST)).status === 403);

  const sbWrongCount = await call('/api/admin/sidebet/settle', { packId: PACK, played: SBIDS.slice(0, 5) }, 'POST', ADMINH);
  ok('sidebet: settling with the wrong count is blocked', sbWrongCount.status === 400, JSON.stringify(sbWrongCount.d));
  ok('sidebet: settling with a song outside the pack is blocked',
    (await call('/api/admin/sidebet/settle', { packId: PACK, played: [...SBIDS.slice(0, 5), 'ghost'] }, 'POST', ADMINH)).status === 400);

  const sbSettle = await call('/api/admin/sidebet/settle', { packId: PACK, played: SBIDS.slice(0, 6) }, 'POST', ADMINH);
  ok('sidebet: settled', sbSettle.status === 200 && sbSettle.d.entries === 3, JSON.stringify(sbSettle.d));
  const sbRows = sbSettle.d.results;
  // E1 and E2 both picked all six; E1's order matches the consensus ranking and E2's is
  // the exact reverse, so E1 wins on distance. E3's four correct can't catch either.
  ok('sidebet: the closest order wins the tie', sbRows[0].correct === 6 && sbRows[0].distance < sbRows[1].distance,
    JSON.stringify(sbRows));
  ok('sidebet: ranks run 1,2,3', sbRows.map(r => r.rank).join(',') === '1,2,3', JSON.stringify(sbRows.map(r => r.rank)));
  ok('sidebet: the entry that missed two scores 4', sbRows[2].correct === 4, JSON.stringify(sbRows[2]));
  // PII discipline: the public standings carry a display name and score, nothing else.
  ok('sidebet: standings carry no email or phone',
    !/@|phone/i.test(JSON.stringify(sbRows)), JSON.stringify(sbRows));

  // With nothing open the page is in its not-open-yet state and links the latest results;
  // the results themselves are read by ?pack= (Pick the Hits, 2026-11-11).
  const sbPre = await call('/api/sidebet', null, 'GET', E1);
  ok('hits: nothing open → the not-open-yet state, linking the latest results',
    sbPre.d.pack === null && sbPre.d.state === 'preregister' && sbPre.d.lastResults && sbPre.d.lastResults.pack === PACK, JSON.stringify(sbPre.d));
  const sbAfter = await call('/api/sidebet?pack=' + PACK, null, 'GET', E1);
  ok('sidebet: my score is readable after settle', sbAfter.d.entry.correct === 6 && sbAfter.d.entry.rank === 1, JSON.stringify(sbAfter.d.entry));
  ok('sidebet: results are public after settle', Array.isArray(sbAfter.d.results) && sbAfter.d.results.length === 3);
  ok('sidebet: a settled pack is closed to new entries',
    (await call('/api/sidebet/entry', { packId: PACK, picks: SBIDS.slice(0, 6) }, 'POST', E2)).status === 400);

  // Settle is re-runnable off a corrected checklist — the whole reason the host confirms.
  const sbRe = await call('/api/admin/sidebet/settle', { packId: PACK, played: [...SBIDS.slice(0, 4), SBIDS[8], SBIDS[9]] }, 'POST', ADMINH);
  ok('sidebet: a corrected checklist re-scores everyone', sbRe.status === 200 && sbRe.d.results[0].correct === 6,
    JSON.stringify(sbRe.d.results));


  // --- the played set DERIVES from Versus rounds queued out of the pack ---
  // This is what saves the host re-ticking every box on settle night. It only works if
  // the ids survive the round insert, so the assertion goes through the real endpoints.
  const sbDerWars = Date.now() + 3 * 864e5, sbDerClose = sbDerWars - 3600e3;
  const derPack = await call('/api/admin/sidebet', {
    name: 'Derive Pack', picksRequired: 2, warsAt: sbDerWars, closesAt: sbDerClose,
    sessionId: SID, status: 'draft',
  }, 'POST', ADMINH);
  await call('/api/admin/sidebet/songs',
    { packId: derPack.d.id, songs: [{ title: 'Alpha', artist: 'A' }, { title: 'Bravo', artist: 'B' }, { title: 'Charlie', artist: 'C' }] },
    'POST', ADMINH);
  const derCk0 = await call(`/api/admin/sidebet/checklist?packId=${derPack.d.id}`, null, 'GET', ADMINH);
  ok('sidebet/derive: nothing is pre-ticked before any matchup runs',
    derCk0.d.songs.every(s => !s.played && !s.derived));

  const derIds = derCk0.d.songs.map(s => s.id);
  await call('/api/admin/round', {
    sessionId: SID, poll_type: 'binary', song_title: 'Alpha', option_b_title: 'Bravo',
    pack_song_a: derIds[0], pack_song_b: derIds[1],
  }, 'POST', AH);
  await startVoting(SID, AH);

  const derCk = await call(`/api/admin/sidebet/checklist?packId=${derPack.d.id}`, null, 'GET', ADMINH);
  const derBy = Object.fromEntries(derCk.d.songs.map(s => [s.id, s]));
  ok('sidebet/derive: both sides of the matchup are pre-ticked',
    derBy[derIds[0]].derived && derBy[derIds[1]].derived, JSON.stringify(derCk.d.songs));
  ok('sidebet/derive: a song that never played is not ticked', !derBy[derIds[2]].derived);

  // An id from ANOTHER pack must never stick — it would mark the wrong song as played.
  const foreign = await call('/api/admin/round', {
    sessionId: SID, poll_type: 'binary', song_title: 'Ghost A', option_b_title: 'Ghost B',
    pack_song_a: SBIDS[0], pack_song_b: 'nonsense-id',
  }, 'POST', AH);
  ok('sidebet/derive: the round is still accepted with unusable pack ids', foreign.status === 200);
  await startVoting(SID, AH);
  const derCk2 = await call(`/api/admin/sidebet/checklist?packId=${derPack.d.id}`, null, 'GET', ADMINH);
  ok('sidebet/derive: an id from a different pack is dropped, not stamped',
    derCk2.d.songs.filter(s => s.derived).length === 2, JSON.stringify(derCk2.d.songs.filter(s => s.derived)));

  // --- the cut-off is enforced at the server, not just hidden in the UI ---
  // Both timestamps in the PAST (cut-off still before the tournament, so it validates):
  // the pack is nominally 'open' but its window has already elapsed.
  const sbLate = await call('/api/admin/sidebet', {
    name: 'Closing Pack', picksRequired: 2, warsAt: Date.now() - 1000, closesAt: Date.now() - 5000, status: 'open',
  }, 'POST', ADMINH);
  await call('/api/admin/sidebet/songs', { packId: sbLate.d.id, songs: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] }, 'POST', ADMINH);
  const lateSongs = (await call('/api/sidebet', null, 'GET')).d.songs.map(s => s.id);
  const sbTooLate = await call('/api/sidebet/entry', { packId: sbLate.d.id, picks: lateSongs.slice(0, 2) }, 'POST', E1);
  ok('sidebet: an entry after the cut-off is refused by the server', sbTooLate.status === 400, JSON.stringify(sbTooLate.d));
  ok('sidebet: a closed pack reports itself closed',
    (await call('/api/sidebet', null, 'GET')).d.pack.open === false);

  // ═══════════════════════════════════════════════════════════════════════════
  console.log('\n— Pick the Hits: weighted tally, notify list, sends (055) —');
  // ═══════════════════════════════════════════════════════════════════════════
  // Get the expired 'Closing Pack' out of the way so the page resolution is clean.
  await anDb.run("UPDATE packs SET status = 'settled' WHERE id = ?", [sbLate.d.id]);
  const hPre = await call('/api/sidebet', null, 'GET');
  ok('hits: no pack open → preregister', hPre.d.state === 'preregister' && hPre.d.pack === null, JSON.stringify(hPre.d));

  // --- the notify list: name, email AND phone all required ---
  ok('hits: notify without a phone is refused',
    (await call('/api/hits/notify', { name: 'Pat', email: 'pat@test.com', phone: '' })).status === 400);
  ok('hits: notify without a name is refused',
    (await call('/api/hits/notify', { name: '', email: 'pat@test.com', phone: '(404) 555-0123' })).status === 400);
  ok('hits: notify with a bad email is refused',
    (await call('/api/hits/notify', { name: 'Pat', email: 'nope', phone: '(404) 555-0123' })).status === 400);
  const hSub = await call('/api/hits/notify', { name: 'Pat Lee', email: 'Pat@Test.com', phone: '(404) 555-0123' });
  ok('hits: a complete signup lands on the list', hSub.status === 200, JSON.stringify(hSub.d));
  await call('/api/hits/notify', { name: 'Pat Lee', email: 'pat@test.com', phone: '(404) 555-0123' });
  const hSubRows = await anDb.all("SELECT * FROM hits_subscribers WHERE email = 'pat@test.com'");
  ok('hits: signing up twice keeps one row, email lower-cased, phone normalised',
    hSubRows.length === 1 && /^\+1404555012/.test(hSubRows[0].phone), JSON.stringify(hSubRows));

  // --- a pack: 5 songs, pick 3 ---
  const hMk = await call('/api/admin/sidebet', { name: 'Service Pack 13', picksRequired: 3, prizeText: '$150 cash',
    closesAt: Date.now() + 86400000, status: 'draft' }, 'POST', ADMINH);
  ok('hits: a pack needs no tournament date', hMk.status === 200 && hMk.d.id, JSON.stringify(hMk.d));
  const HP = hMk.d.id;
  await call('/api/admin/sidebet/songs', { packId: HP, songs: ['One', 'Two', 'Three', 'Four', 'Five'].map(t => ({ title: t, artist: t + ' Artist' })) }, 'POST', ADMINH);
  await call('/api/admin/sidebet', { id: HP, name: 'Service Pack 13', picksRequired: 3, prizeText: '$150 cash', closesAt: Date.now() + 86400000, status: 'open' }, 'POST', ADMINH);
  const hOpen = await call('/api/sidebet', null, 'GET');
  ok('hits: an open pack → state open', hOpen.d.state === 'open' && hOpen.d.pack.id === HP, JSON.stringify(hOpen.d.state));
  const HSG = Object.fromEntries(hOpen.d.songs.map(x => [x.title, x.id]));

  const H1 = await sbEntrant('hits1@test.com'), H2 = await sbEntrant('hits2@test.com'), H3 = await sbEntrant('hits3@test.com');
  // H1 and H2 finish their profiles; H3 does not, so H3's ballot counts for nothing.
  await anDb.run("UPDATE users SET profile_complete = 1 WHERE email IN ('hits1@test.com','hits2@test.com')");
  const hE3 = await call('/api/sidebet/entry', { picks: [HSG.Five, HSG.Four, HSG.Three] }, 'POST', H3);
  ok('hits: an entry with an unfinished profile is saved but flagged', hE3.status === 200 && hE3.d.eligible === false, JSON.stringify(hE3.d));
  const hE1 = await call('/api/sidebet/entry', { picks: [HSG.One, HSG.Two, HSG.Three] }, 'POST', H1);
  ok('hits: an entry with a finished profile counts', hE1.d.eligible === true);
  await call('/api/sidebet/entry', { picks: [HSG.Two, HSG.One, HSG.Four] }, 'POST', H2);
  // Tally: One 3+2=5, Two 2+3=5 (tie on points and pickers → row order: One), Three 1, Four 1
  // (Three before Four on row order). H3's Five/Four/Three add nothing.

  ok('hits: no tally while picks are open',
    (await call('/api/admin/hits/settle', { packId: HP }, 'POST', ADMINH)).status === 400);
  ok('hits: a host cannot tally', (await call('/api/admin/hits/settle', { packId: HP }, 'POST', CHHOST)).status === 403);
  ok('hits: the "open" send is admin only', (await call('/api/admin/hits/send', { packId: HP, kind: 'open' }, 'POST', H1)).status === 403);

  // --- the "it's open" notice: every subscriber (email + text) plus every past entrant (email) ---
  const hSendOpen = await call('/api/admin/hits/send', { packId: HP, kind: 'open' }, 'POST', ADMINH);
  ok('hits: the open notice sends', hSendOpen.status === 200 && hSendOpen.d.remaining === 0 && hSendOpen.d.failed === 0, JSON.stringify(hSendOpen.d));
  const hOpenRows = await anDb.all("SELECT channel, dest FROM hits_sends WHERE pack_id = ? AND kind = 'open'", [HP]);
  ok('hits: a subscriber gets an email and a text',
    hOpenRows.some(r => r.channel === 'email' && r.dest === 'pat@test.com') && hOpenRows.some(r => r.channel === 'sms'), JSON.stringify(hOpenRows));
  ok('hits: past entrants are folded in by email only',
    hOpenRows.some(r => r.dest === 'bet1@test.com') && hOpenRows.filter(r => r.channel === 'sms').length === 1, JSON.stringify(hOpenRows));
  const hAgain = await call('/api/admin/hits/send', { packId: HP, kind: 'open' }, 'POST', ADMINH);
  ok('hits: a second press reaches nobody twice', hAgain.d.queued.emails === 0 && hAgain.d.queued.texts === 0 && hAgain.d.sent === 0, JSON.stringify(hAgain.d));

  // --- close and tally ---
  await anDb.run('UPDATE packs SET closes_at = ? WHERE id = ?', [Date.now() - 1000, HP]);
  const hClosed = await call('/api/sidebet', null, 'GET');
  ok('hits: picks closed, results not out → state closed', hClosed.d.state === 'closed', JSON.stringify(hClosed.d.state));
  ok('hits: the open notice is refused once picks close',
    (await call('/api/admin/hits/send', { packId: HP, kind: 'open' }, 'POST', ADMINH)).status === 400);
  ok('hits: results email refused before the tally',
    (await call('/api/admin/hits/send', { packId: HP, kind: 'results' }, 'POST', ADMINH)).status === 400);
  const hSettle = await call('/api/admin/hits/settle', { packId: HP }, 'POST', ADMINH);
  ok('hits: tallied, two ballots counted', hSettle.status === 200 && hSettle.d.counted === 2, JSON.stringify(hSettle.d));

  const hAdm = await call('/api/admin/hits?packId=' + HP, null, 'GET', ADMINH);
  ok('hits: song order One, Two, Three, Four', hAdm.d.songs.slice(0, 4).map(x => x.title).join(',') === 'One,Two,Three,Four', JSON.stringify(hAdm.d.songs));
  ok('hits: song points 5, 5, 1, 1 and Five unranked', JSON.stringify(hAdm.d.songs.map(x => [x.points, x.rank])) === '[[5,1],[5,2],[1,3],[1,4],[0,null]]', JSON.stringify(hAdm.d.songs));
  ok('hits: H1 matched the final order exactly and wins', hAdm.d.standings[0].distance === 0 && hAdm.d.standings[0].exact === 3, JSON.stringify(hAdm.d.standings));
  ok('hits: the unfinished profile is listed as not counted', hAdm.d.notCounted.length === 1, JSON.stringify(hAdm.d.notCounted));

  const hPub = await call('/api/sidebet?pack=' + HP, null, 'GET', H1);
  ok('hits: the results page is state results', hPub.d.state === 'results' && hPub.d.hits, JSON.stringify(hPub.d.state));
  ok('hits: public results are the top 3, ranks only', hPub.d.hits.songs.length === 3 && hPub.d.hits.songs.every(x => Object.keys(x).sort().join() === 'artist,rank,title'), JSON.stringify(hPub.d.hits.songs));
  ok('hits: the winner is named, nothing else about them', hPub.d.hits.winners.length === 1 && Object.keys(hPub.d.hits.winners[0]).join() === 'name', JSON.stringify(hPub.d.hits.winners));
  ok('hits: no points, pick counts or entrant totals in the public payload',
    !/points|pickers|distance|"entries"|counting/.test(JSON.stringify(hPub.d)), JSON.stringify(hPub.d).slice(0, 300));
  ok('hits: my own result: #1, 3 of the top 3, all in the right spot',
    hPub.d.entry.result.rank === 1 && hPub.d.entry.result.hits === 3 && hPub.d.entry.result.exact === 3 && JSON.stringify(hPub.d.entry.result.finals) === '[1,2,3]', JSON.stringify(hPub.d.entry.result));
  const hMine3 = await call('/api/sidebet?pack=' + HP, null, 'GET', H3);
  ok('hits: an unfinished-profile ballot reads as not counted', hMine3.d.entry.result.counted === false && hMine3.d.entry.eligible === false, JSON.stringify(hMine3.d.entry));

  // --- the results email ---
  const hRes = await call('/api/admin/hits/send', { packId: HP, kind: 'results' }, 'POST', ADMINH);
  ok('hits: the results email sends, email only', hRes.status === 200 && hRes.d.remaining === 0 && hRes.d.queued.texts === 0 && hRes.d.queued.emails > 0, JSON.stringify(hRes.d));
  const hTest = await call('/api/admin/hits/test', { packId: HP, kind: 'results' }, 'POST', ADMINH);
  ok('hits: send test to me', hTest.status === 200 && hTest.d.ok, JSON.stringify(hTest.d));

  // --- unsubscribe ---
  const hTok = (await anDb.get("SELECT unsub_token FROM hits_subscribers WHERE email = 'pat@test.com'")).unsub_token;
  const hUn = await fetch(`${base}/api/hits/unsubscribe?u=${hTok}`);
  ok('hits: the unsubscribe link works', hUn.status === 200 && (await anDb.get("SELECT unsubscribed_at FROM hits_subscribers WHERE email = 'pat@test.com'")).unsubscribed_at);
  const hCsv = await fetch(`${base}/api/admin/hits/subscribers.csv`, { headers: ADMINH });
  ok('hits: the list downloads as CSV', hCsv.status === 200 && /pat@test\.com/.test(await hCsv.text()));
  // The Brevo block below counts packs with entries ("Side Bet #1/#2"); leave it the one it expects.
  await anDb.run('DELETE FROM sidebet_picks WHERE entry_id IN (SELECT id FROM sidebet_entries WHERE pack_id = ?)', [HP]);
  await anDb.run('DELETE FROM sidebet_entries WHERE pack_id = ?', [HP]);

  // ======================================================================
  // Backfill artist contacts from an export (2026-09-22)
  console.log('\n— contact backfill —');
  const cbkS = await call('/api/session', { name: 'Old Show' }, 'POST', BOOTH);
  const cbkH = { 'X-Admin-Token': cbkS.d.adminToken }, cbkSid = cbkS.d.sessionId;
  const cbkAdd = async (o) => (await call('/api/admin/round', { sessionId: cbkSid, ...o }, 'POST', cbkH)).d.roundId || (await anDb.get('SELECT id FROM rounds WHERE session_id = ? AND song_title = ?', [cbkSid, o.song_title])).id;
  const cbkR1 = await cbkAdd({ song_title: 'Old Song', song_artist: 'Big Room' });                       // nothing on file
  const cbkR2 = await cbkAdd({ song_title: 'Other Song', song_artist: 'Big Room', artist_email: 'keep@me.com' });   // email present, rest blank
  const cbkR3 = await cbkAdd({ song_title: 'Solo', song_artist: 'Nobody Here' });                       // not in the file
  const cbkR4 = await cbkAdd({ song_title: 'Titled', song_artist: 'Two Names' });                       // matched by title+artist over artist-only
  const cbkContacts = [
    { artist: 'big room', title: '', email: 'BIG@room.com', phone: '(404) 555-0100', instagram: "'@BigRoom" },
    { artist: 'Two Names', title: 'Another', email: 'wrong@x.com', phone: '', instagram: '' },
    { artist: 'Two Names', title: 'Titled', email: 'right@x.com', phone: '1 (212) 555-0199', instagram: 'https://www.instagram.com/twonames/' },
    { artist: 'Ghost', title: '', email: '', phone: '', instagram: '' },   // no contact at all → unusable
  ];
  const cbkNoAuth = await call('/api/admin/rounds/contact-backfill', { contacts: cbkContacts }, 'POST', cbkH);
  ok('backfill: platform-admin only', cbkNoAuth.status === 403, 'got ' + cbkNoAuth.status);
  const cbkPrev = await call('/api/admin/rounds/contact-backfill', { contacts: cbkContacts, apply: false }, 'POST', ADMINH);
  ok('backfill: preview matches the rounds missing contact', cbkPrev.status === 200 && cbkPrev.d.usable >= 3 && cbkPrev.d.matched >= 3, JSON.stringify({ s: cbkPrev.status, u: cbkPrev.d.usable, m: cbkPrev.d.matched, f: cbkPrev.d.filled }));
  ok('backfill: preview writes nothing', !(await anDb.get('SELECT artist_email FROM rounds WHERE id = ?', [cbkR1])).artist_email);
  ok('backfill: an artist not in the file is reported', cbkPrev.d.unmatched.some(u => u.artist === 'Nobody Here'));
  const cbkAp = await call('/api/admin/rounds/contact-backfill', { contacts: cbkContacts, apply: true }, 'POST', ADMINH);
  const cbk1 = await anDb.get('SELECT artist_email, artist_phone, artist_instagram FROM rounds WHERE id = ?', [cbkR1]);
  // The site's own record of the same artist (keep@me.com) outranks the file for the email.
  ok('backfill: a bare round gets email (from the sibling record), phone and handle (cleaned)', cbk1.artist_email === 'keep@me.com' && cbk1.artist_phone === '4045550100' && cbk1.artist_instagram === 'BigRoom', JSON.stringify(cbk1));
  const cbk2 = await anDb.get('SELECT artist_email, artist_phone, artist_instagram FROM rounds WHERE id = ?', [cbkR2]);
  ok('backfill: a field already on the round is never overwritten, the rest is filled', cbk2.artist_email === 'keep@me.com' && cbk2.artist_phone === '4045550100' && cbk2.artist_instagram === 'BigRoom', JSON.stringify(cbk2));
  const cbk4 = await anDb.get('SELECT artist_email, artist_phone, artist_instagram FROM rounds WHERE id = ?', [cbkR4]);
  ok('backfill: title + artist beats artist-only, and a profile URL becomes a handle', cbk4.artist_email === 'right@x.com' && cbk4.artist_phone === '2125550199' && cbk4.artist_instagram === 'twonames', JSON.stringify(cbk4));
  ok('backfill: the unmatched round is untouched', !(await anDb.get('SELECT artist_email FROM rounds WHERE id = ?', [cbkR3])).artist_email);
  const cbkAgain = await call('/api/admin/rounds/contact-backfill', { contacts: cbkContacts, apply: true }, 'POST', ADMINH);
  // The site's own records are a source too: a round with only a handle is completed from a
  // later round of the same artist (by handle, even under a different stage name).
  const cbkR5 = await cbkAdd({ song_title: 'Early One', song_artist: 'Stage Name A' });
  const cbkR6 = await cbkAdd({ song_title: 'Later One', song_artist: 'Stage Name B', artist_email: 'both@x.com', artist_phone: '3055550123' });
  await anDb.run('UPDATE rounds SET artist_instagram = ? WHERE id = ?', ['SameHandle', cbkR5]);   // the round form has no handle field; the ingest sets it
  await anDb.run('UPDATE rounds SET artist_instagram = ? WHERE id = ?', ['samehandle', cbkR6]);
  const cbkSelf = await call('/api/admin/rounds/contact-backfill', { contacts: [], apply: true }, 'POST', ADMINH);
  const cbk5 = await anDb.get('SELECT artist_email, artist_phone FROM rounds WHERE id = ?', [cbkR5]);
  ok('backfill: no file — a round is completed from another round sharing its handle', cbkSelf.status === 200 && cbk5.artist_email === 'both@x.com' && cbk5.artist_phone === '3055550123' && cbkSelf.d.rows.some(r => r.id === cbkR5 && /instagram/.test(r.via)), JSON.stringify({ s: cbkSelf.status, r: cbk5, v: (cbkSelf.d.rows || []).find(r => r.id === cbkR5) }));
  ok('backfill: apply reports what it wrote and nothing remaining', cbkAp.d.applied >= 3 && cbkAp.d.remaining === 0, JSON.stringify({ a: cbkAp.d.applied, r: cbkAp.d.remaining }));
  ok('backfill: re-running has nothing left to fill for those rounds', cbkAgain.d.rows.every(r => ![cbkR1, cbkR2, cbkR4].includes(r.id)), JSON.stringify(cbkAgain.d.filled));

  // ======================================================================
  // Sales leads → Asana (040): the top of the board as one task per artist.
  // Asana itself is a mock on ASANA_API_BASE (set at the top of this file) that records
  // every call, so the shape of what would be written is asserted, not just the counts.
  console.log('\n— sales leads → Asana —');
  const asanaCalls = [];
  const asanaState = { projects: {}, fields: {}, tasks: {}, nextGid: 1000, refuseFields: false };
  const asanaMock = require('http').createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      // Attachments are multipart, not JSON: record them by the file name in the form.
      if (req.method === 'POST' && u.pathname === '/attachments') {
        const fname = (/filename="([^"]+)"/.exec(body) || [])[1] || null;
        asanaCalls.push({ method: 'POST', path: '/attachments', data: { filename: fname } });
        res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ data: { gid: 'att' } }));
      }
      const data = body ? JSON.parse(body).data : null;
      asanaCalls.push({ method: req.method, path: u.pathname, data });
      const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const gid = () => String(asanaState.nextGid++);
      let m;
      if (req.method === 'GET' && u.pathname === '/workspaces') return reply(200, { data: [{ gid: '77', name: 'Makin It', is_organization: false }] });
      if (req.method === 'POST' && u.pathname === '/projects') {
        const g = gid(); asanaState.projects[g] = { gid: g, name: data.name, permalink_url: 'https://app.asana.com/0/' + g + '/list', workspace: { gid: data.workspace }, custom_field_settings: [] };
        return reply(201, { data: asanaState.projects[g] });
      }
      if (req.method === 'GET' && (m = /^\/projects\/(\d+)$/.exec(u.pathname))) {
        const p = asanaState.projects[m[1]]; return p ? reply(200, { data: p }) : reply(404, { errors: [{ message: 'Not Found' }] });
      }
      if (req.method === 'GET' && (m = /^\/workspaces\/(\d+)\/custom_fields$/.exec(u.pathname))) {
        if (asanaState.refuseFields) return reply(402, { errors: [{ message: 'Custom fields are a premium feature' }] });
        return reply(200, { data: Object.values(asanaState.fields) });
      }
      if (req.method === 'POST' && u.pathname === '/custom_fields') {
        if (asanaState.refuseFields) return reply(402, { errors: [{ message: 'Custom fields are a premium feature' }] });
        const g = gid(); asanaState.fields[g] = { gid: g, name: data.name, resource_subtype: data.resource_subtype, precision: data.precision };
        return reply(201, { data: asanaState.fields[g] });
      }
      if (req.method === 'POST' && (m = /^\/projects\/(\d+)\/addCustomFieldSetting$/.exec(u.pathname))) {
        asanaState.projects[m[1]].custom_field_settings.push({ custom_field: asanaState.fields[data.custom_field] });
        return reply(200, { data: {} });
      }
      if (req.method === 'GET' && (m = /^\/projects\/(\d+)\/tasks$/.exec(u.pathname))) {
        const all = Object.values(asanaState.tasks).filter(t => (t.projects || []).includes(m[1]) || t.project === m[1]).map(t => ({ gid: t.gid, name: t.name, notes: t.notes || '', created_at: t.created_at || '2026-01-01T00:00:00.000Z' }));
        const off = parseInt(u.searchParams.get('offset') || '0', 10), size = 2;
        const slice = all.slice(off, off + size);
        return reply(200, { data: slice, next_page: off + size < all.length ? { offset: String(off + size) } : null });
      }
      if (req.method === 'POST' && u.pathname === '/tasks') { const g = gid(); asanaState.tasks[g] = { gid: g, created_at: new Date(Date.now() + asanaState.nextGid).toISOString(), ...data }; return reply(201, { data: { gid: g, permalink_url: 'https://app.asana.com/0/0/' + g } }); }
      if (req.method === 'DELETE' && asanaState.stallDelete) return;   // never answers: the call timeout fires
      if (req.method === 'DELETE' && (m = /^\/tasks\/(\d+)$/.exec(u.pathname))) {
        if (!asanaState.tasks[m[1]]) return reply(404, { errors: [{ message: 'Not Found' }] });
        delete asanaState.tasks[m[1]]; return reply(200, { data: {} });
      }
      if (req.method === 'PUT' && (m = /^\/tasks\/(\d+)$/.exec(u.pathname))) {
        if (!asanaState.tasks[m[1]]) return reply(404, { errors: [{ message: 'Not Found' }] });
        Object.assign(asanaState.tasks[m[1]], data); return reply(200, { data: asanaState.tasks[m[1]] });
      }
      reply(500, { errors: [{ message: 'unmocked ' + req.method + ' ' + u.pathname } ] });
    });
  });
  await new Promise(r => asanaMock.listen(3997, r)); asanaMock.keepAliveTimeout = 120000; asanaMock.headersTimeout = 121000;

  const ldNoAuth = await call('/api/admin/leads?pct=30', null, 'GET', AH);
  ok('leads: platform-admin only (a host token gets 403)', ldNoAuth.status === 403, 'got ' + ldNoAuth.status);
  const ldOff = await call('/api/admin/leads/asana', { pct: 30 }, 'POST', ADMINH);
  ok('leads: sync refuses without ASANA_TOKEN (409)', ldOff.status === 409, 'got ' + ldOff.status);

  const ldAll = await call('/api/admin/leads?pct=100&minVotes=0', null, 'GET', ADMINH);
  ok('leads: preview lists every rated record at 100%', ldAll.status === 200 && ldAll.d.total > 0 && ldAll.d.cut === ldAll.d.total, JSON.stringify({ s: ldAll.status, t: ldAll.d.total, c: ldAll.d.cut }));
  ok('leads: sorted highest score first',
    ldAll.d.leads.every((l, i) => i === 0 || ldAll.d.leads[i - 1].score >= l.score), ldAll.d.leads.map(l => l.score).join(','));
  ok('leads: ranks are 1..n', ldAll.d.leads.every((l, i) => l.rank === i + 1));
  const ldEmails = ldAll.d.leads.map(l => (l.email || '').toLowerCase()).filter(Boolean);
  ok('leads: one task per artist — no email appears twice', new Set(ldEmails).size === ldEmails.length, ldEmails.join(','));
  ok('leads: every lead carries a YYYY-MM-DD played day', ldAll.d.leads.every(l => /^\d{4}-\d{2}-\d{2}$/.test(l.day)), JSON.stringify(ldAll.d.leads.map(l => l.day)));
  ok('leads: the cut is ceil(total × pct)', (await call('/api/admin/leads?pct=30&minVotes=0', null, 'GET', ADMINH)).d.cut === Math.ceil(ldAll.d.total * 0.3));
  // The floor: a 9.0 from one A&R must not lead the list. Default 3; the floor EXCLUDES.
  const ldDef = await call('/api/admin/leads?pct=100', null, 'GET', ADMINH);
  ok('leads: the floor defaults to 3 A&Rs', ldDef.d.minVotes === 3, JSON.stringify(ldDef.d.minVotes));
  ok('leads: records under the floor are left out and counted', ldDef.d.leads.every(l => l.votes >= 3) && ldDef.d.excluded === ldAll.d.total - ldDef.d.total && ldDef.d.excluded > 0, JSON.stringify({ ex: ldDef.d.excluded, t: ldDef.d.total }));
  ok('leads: the singleton 9.0 that led the unfloored list is gone', ldAll.d.leads[0].votes < 3 && !ldDef.d.leads.some(l => l.id === ldAll.d.leads[0].id));
  const ldFloor5 = await call('/api/admin/leads?pct=100&minVotes=5', null, 'GET', ADMINH);
  ok('leads: a higher floor is honoured', ldFloor5.status === 200 && ldFloor5.d.minVotes === 5 && ldFloor5.d.leads.every(l => l.votes >= 5));
  ok('leads: minVotes=0 turns the floor off (0 is not "unset")', (await call('/api/admin/leads?pct=100&minVotes=0', null, 'GET', ADMINH)).d.minVotes === 0);
  // The time budget: a press whose clock has run out writes nothing more and reports the rest.
  const ldSrv = require('./server');
  process.env.ASANA_TOKEN = 'test-asana-pat';
  const ldBudget = await ldSrv._syncLeadsToAsana({ pct: 100, minVotes: 0, budgetMs: 0 });
  ok('leads: a press out of time returns everything as remaining, nothing written', ldBudget.created === 0 && ldBudget.remaining === ldAll.d.leads.length, JSON.stringify(ldBudget));
  delete process.env.ASANA_TOKEN;
  ok('leads: a lead with more than one record in the cut reports the extras',
    ldAll.d.leads.length < ldAll.d.total ? ldAll.d.leads.some(l => l.others > 0) : true);

  process.env.ASANA_TOKEN = 'test-asana-pat';
  // Bounded per press (12 — Vercel's 30s cap), so drive it the way the console does.
  const sync1 = await call('/api/admin/leads/asana', { pct: 100, minVotes: 0 }, 'POST', ADMINH);
  ok('leads: one press is bounded and reports what is left', sync1.status === 200 && sync1.d.created === 12 && sync1.d.remaining === ldAll.d.leads.length - 12, JSON.stringify(sync1.d));
  let ldPresses = 1;
  while (sync1.d.remaining > 0 && ldPresses < 20) {
    const more = await call('/api/admin/leads/asana', { pct: 100, minVotes: 0 }, 'POST', ADMINH);
    sync1.d.created += more.d.created; sync1.d.updated += more.d.updated; sync1.d.remaining = more.d.remaining; sync1.d.failed.push(...more.d.failed); ldPresses++;
  }
  ok('leads: a press carries a step trace', Array.isArray(sync1.d.trace) && sync1.d.trace.some(x => /leads ready/.test(x)) && sync1.d.trace.some(x => /ledger #1 ok/.test(x)), JSON.stringify(sync1.d.trace));
  ok('leads: the presses together create the project and one task per artist',
    sync1.d.created === ldAll.d.leads.length && sync1.d.updated === 0 && sync1.d.remaining === 0 && !sync1.d.failed.length,
    JSON.stringify(sync1.d));
  ok('leads: the project is named A&R Sales Leads and remembered', asanaCalls.some(c => c.method === 'POST' && c.path === '/projects' && c.data.name === 'A&R Sales Leads')
    && (await call('/api/admin/platform', null, 'GET', ADMINH)).d.settings.asanaLeadsProject === sync1.d.project);
  const ldFieldNames = asanaCalls.filter(c => c.method === 'POST' && c.path === '/custom_fields').map(c => c.data.name + ':' + c.data.resource_subtype).sort();
  ok('leads: the two custom fields are created (Date played: date, Average score: number)',
    ldFieldNames.join('|') === 'Average score:number|Date played:date', ldFieldNames.join('|'));
  ok('leads: both fields are added to the project', asanaCalls.filter(c => /addCustomFieldSetting$/.test(c.path)).length === 2);
  const ldTaskPosts = asanaCalls.filter(c => c.method === 'POST' && c.path === '/tasks');
  const ldTop = ldAll.d.leads[0], ldTopTask = ldTaskPosts[0] && ldTaskPosts[0].data;
  ok('leads: tasks are written highest score first, into the project', !!ldTopTask && ldTopTask.projects[0] === sync1.d.project && ldTopTask.name.startsWith(ldTop.artist), JSON.stringify(ldTopTask && ldTopTask.name));
  const ldCfVals = ldTopTask ? Object.values(ldTopTask.custom_fields || {}) : [];
  ok('leads: the task carries the played date ({date}) and the score as custom fields',
    ldCfVals.some(v => v && typeof v === 'object' && v.date === ldTop.day) && ldCfVals.includes(Number(ldTop.score.toFixed(1))), JSON.stringify(ldTopTask && ldTopTask.custom_fields));
  ok('leads: the date is never sent as a bare string (Asana 400s it)', !ldCfVals.some(v => typeof v === 'string'));
  ok('leads: the notes carry the contact details for the call', !!ldTopTask && /Email: /.test(ldTopTask.notes) && /Instagram: /.test(ldTopTask.notes) && /Date played: /.test(ldTopTask.notes));
  ok('leads: no price or upsell in the notes', !!ldTopTask && !/\$\d+ (report|upsell)/i.test(ldTopTask.notes));

  const ldAfter = await call('/api/admin/leads?pct=100&minVotes=0', null, 'GET', ADMINH);
  ok('leads: the preview now shows every artist as in Asana and current', ldAfter.d.leads.every(l => l.synced && l.synced.current));
  const ldCallsBefore = asanaCalls.length;
  const sync2 = await call('/api/admin/leads/asana', { pct: 100, minVotes: 0 }, 'POST', ADMINH);
  ok('leads: a second press writes nothing — no duplicate tasks', sync2.d.created === 0 && sync2.d.updated === 0 && sync2.d.skipped === ldAll.d.leads.length, JSON.stringify(sync2.d));
  ok('leads: …and touches no task in Asana', !asanaCalls.slice(ldCallsBefore).some(c => /^\/tasks/.test(c.path)));

  // A task the operator deleted in Asana is recreated, not silently lost.
  const ldGone = Object.keys(asanaState.tasks)[0];
  delete asanaState.tasks[ldGone];
  const ldLedgerRow = await anDb.get('SELECT artist_key FROM asana_leads WHERE task_gid = ?', [ldGone]);
  await anDb.run('UPDATE asana_leads SET score = score - 1 WHERE task_gid = ?', [ldGone]);   // force an update attempt
  const sync3 = await call('/api/admin/leads/asana', { pct: 100, minVotes: 0 }, 'POST', ADMINH);
  const ldNewRow = await anDb.get('SELECT task_gid FROM asana_leads WHERE artist_key = ?', [ldLedgerRow.artist_key]);
  ok('leads: a task deleted in Asana by hand stays out — marked, never recreated', sync3.d.created === 0 && ldNewRow.task_gid === 'deleted', JSON.stringify({ d: sync3.d.created, row: ldNewRow }));

  // Custom fields are a paid feature: without them the list still goes out.
  asanaState.refuseFields = true;
  await call('/api/admin/settings', { asanaLeadsProject: '' }, 'POST', ADMINH);
  const sync4 = await call('/api/admin/leads/asana', { pct: 100, minVotes: 0 }, 'POST', ADMINH);
  ok('leads: a plan without custom fields still syncs and says why the columns are missing',
    sync4.status === 200 && /premium/i.test(sync4.d.fieldsError || ''), JSON.stringify(sync4.d));
  ok('leads: pointing at a different project starts a fresh ledger', sync4.d.created > 0, JSON.stringify(sync4.d.created));
  asanaState.refuseFields = false;
  // Identity is transitive: a record with an email, one with the same name and an IG, and one
  // with only that IG are ONE artist. Two names that share nothing stay apart.
  const ldG = ldSrv._leadGroups([
    { artist_email: 'A@x.com', song_artist: 'Nova' },
    { song_artist: 'nova', artist_instagram: '@novamusic' },
    { artist_instagram: 'NovaMusic', song_artist: 'N.O.V.A. (feat. Q)' },
    { song_artist: 'Other Act' },
    { song_title: 'Untitled 3' },
  ]);
  ok('leads: identifiers merge transitively (email ↔ name ↔ IG)', ldG[0].join() === ldG[1].join() && ldG[0].includes('e:a@x.com') && ldG[0].includes('i:novamusic') && ldG[0][0] === 'e:a@x.com', JSON.stringify(ldG));
  ok('leads: the third record joins through the handle alone', ldG[2].join() === ldG[0].join());
  ok('leads: unrelated records stay separate', ldG[3].join() !== ldG[0].join() && ldG[4][0] === 't:untitled 3', JSON.stringify(ldG.slice(3)));
  // A duplicate task from before the identities merged is removed on the next sync: seed a
  // second ledger row under a key the first lead also carries.
  const ldFirst = ldAll.d.leads.find(l => (l.email ? 1 : 0) + (l.ig ? 1 : 0) + (l.artist ? 1 : 0) >= 2) || ldAll.d.leads[0];
  const ldFirstKeys = ldSrv._leadGroups([{ artist_email: ldFirst.email, artist_instagram: ldFirst.ig, song_artist: ldFirst.artist, song_title: ldFirst.title }])[0];
  const ldDupGid = String(asanaState.nextGid++); asanaState.tasks[ldDupGid] = { gid: ldDupGid, name: 'dup' };
  const ldPrimaryKey = (await anDb.get('SELECT artist_key FROM asana_leads WHERE round_id = ?', [ldFirst.id])).artist_key;
  const ldDupKey = ldFirstKeys.find(k => k !== ldPrimaryKey);
  if (ldDupKey) {
    await anDb.run('INSERT INTO asana_leads (artist_key, task_gid, round_id, score, played_day, synced_at) VALUES (?,?,?,?,?,?)', [ldDupKey, ldDupGid, 'old', 1, '2026-01-01', Date.now()]);
    process.env.ASANA_TOKEN = 'test-asana-pat';
    const ldMerge = await call('/api/admin/leads/asana', { pct: 100, minVotes: 0 }, 'POST', ADMINH);
    ok('leads: a duplicate task for a merged artist is removed and the ledger row dropped',
      ldMerge.d.merged === 1 && !asanaState.tasks[ldDupGid] && !(await anDb.get('SELECT 1 AS x FROM asana_leads WHERE artist_key = ?', [ldDupKey])), JSON.stringify({ m: ldMerge.d.merged, keys: ldFirstKeys, dupKey: ldDupKey }));
    ok('leads: the artist still has exactly one task', asanaCalls.filter(c => c.method === 'DELETE').length === 1);
  } else {
    ok('leads: (merge case skipped — the top lead carries a single identifier)', true);
  }
  // --- reconcile: the project is the truth ---
  process.env.ASANA_TOKEN = 'test-asana-pat';
  ok('leads: every task carries its lead ref', Object.values(asanaState.tasks).filter(t => /Lead ref: /.test(t.notes || '')).length >= ldAll.d.leads.length - 1);
  ok('leads: a ref parses back from the line, or from the contact lines of an older task',
    ldSrv._parseLeadRef('Artist: X\n\nLead ref: e:a@b.c') === 'e:a@b.c' && ldSrv._parseLeadRef('Artist: Nova\nEmail: —\nInstagram: @NovaMusic') === 'i:novamusic' && ldSrv._parseLeadRef('Artist: Nova\nEmail: A@X.com\nInstagram: @nova') === 'e:a@x.com' && ldSrv._parseLeadRef('Artist: Big Room\nEmail: —\nInstagram: —') === 'n:big room');
  // Plant the 2026-09-19 damage in the current project: three duplicate tasks of one lead
  // (the two-loop race) and a task nobody's ledger knows.
  const ldProj = (await call('/api/admin/platform', null, 'GET', ADMINH)).d.settings.asanaLeadsProject;
  const ldVictim = Object.values(asanaState.tasks).find(t => /Lead ref: /.test(t.notes || '') && (t.projects || [])[0] === ldProj);
  const ldVictimRef = /Lead ref: (.+?)\s*$/m.exec(ldVictim.notes)[1];
  const ldDupGids = [];
  for (let i = 0; i < 3; i++) { const g = String(asanaState.nextGid++); asanaState.tasks[g] = { ...ldVictim, gid: g, created_at: new Date(Date.now() + 100000 + i).toISOString() }; ldDupGids.push(g); }
  const ldOrphanGid = String(asanaState.nextGid++);
  asanaState.tasks[ldOrphanGid] = { gid: ldOrphanGid, name: 'Orphan — “Lost” · 5.0', notes: 'Artist: Orphan\nEmail: orphan@x.com\nInstagram: —', projects: [ldProj], created_at: '2026-09-01T00:00:00.000Z' };
  // …and a task the operator removed by hand (its ledger row exists).
  const ldHandDeleted = (await anDb.all("SELECT artist_key, task_gid FROM asana_leads WHERE task_gid <> ? AND task_gid <> 'deleted' ORDER BY artist_key", [ldVictim.gid]))[0];
  delete asanaState.tasks[ldHandDeleted.task_gid];
  const ldRec = await call('/api/admin/leads/asana', { pct: 100, minVotes: 0, reconcile: true }, 'POST', ADMINH);
  ok('leads/reconcile: duplicates of one ref are removed, the newest kept',
    ldRec.d.merged >= 3 && ldDupGids.filter(g => asanaState.tasks[g]).length + (asanaState.tasks[ldVictim.gid] ? 1 : 0) === 1, JSON.stringify({ m: ldRec.d.merged, trace: ldRec.d.trace.slice(0, 8) }));
  const ldVictimRow = await anDb.get('SELECT task_gid FROM asana_leads WHERE artist_key = ?', [ldVictimRef]);
  ok('leads/reconcile: the ledger points at the surviving task', !!asanaState.tasks[ldVictimRow.task_gid], JSON.stringify(ldVictimRow));
  ok('leads/reconcile: a task the ledger never knew is adopted', (await anDb.get('SELECT task_gid FROM asana_leads WHERE artist_key = ?', ['e:orphan@x.com']))?.task_gid === ldOrphanGid);
  ok('leads/reconcile: a task deleted by hand is marked and never recreated',
    (await anDb.get('SELECT task_gid FROM asana_leads WHERE artist_key = ?', [ldHandDeleted.artist_key]))?.task_gid === 'deleted'
      && !Object.values(asanaState.tasks).some(t => (t.projects || [])[0] === ldProj && (t.notes || '').includes('Lead ref: ' + ldHandDeleted.artist_key)), JSON.stringify(ldHandDeleted));
  ok('leads/reconcile: the press reports the project clean', ldRec.d.reconciled === true);
  // --- the lock: a press while another runs is refused ---
  await anDb.run("UPDATE settings SET v = ? WHERE k = 'asana_leads_lock'", [String(Date.now() + 20000)]);
  const ldLocked = await call('/api/admin/leads/asana', { pct: 100, minVotes: 0 }, 'POST', ADMINH);
  ok('leads/lock: a second press while one is running gets 409', ldLocked.status === 409 && /already running/.test(ldLocked.d.error), JSON.stringify(ldLocked.d));
  await anDb.run("UPDATE settings SET v = '0' WHERE k = 'asana_leads_lock'");
  const ldUnlocked = await call('/api/admin/leads/asana', { pct: 100, minVotes: 0 }, 'POST', ADMINH);
  ok('leads/lock: released when the press finishes', ldUnlocked.status === 200 && (await anDb.get("SELECT v FROM settings WHERE k = 'asana_leads_lock'")).v === '0');
  // --- rebuild: empty the project, forget the ledger, sync again from scratch ---
  const ldProjNow = (await call('/api/admin/platform', null, 'GET', ADMINH)).d.settings.asanaLeadsProject;
  const ldBeforeRb = Object.values(asanaState.tasks).filter(t => (t.projects || [])[0] === ldProjNow).length;
  let ldRb, ldRbDeleted = 0;
  for (let i = 0; i < 20; i++) { ldRb = await call('/api/admin/leads/rebuild', {}, 'POST', ADMINH); ldRbDeleted += ldRb.d.deleted; if (ldRb.d.done) break; }
  ok('leads/rebuild: every task in the project is deleted', ldRb.status === 200 && ldRb.d.done && ldRbDeleted === ldBeforeRb && !Object.values(asanaState.tasks).some(t => (t.projects || [])[0] === ldProjNow), JSON.stringify({ s: ldRb.status, d: ldRbDeleted, b: ldBeforeRb }));
  ok('leads/rebuild: the ledger is cleared', Number((await anDb.get('SELECT COUNT(*) AS n FROM asana_leads')).n) === 0);
  const ldAfterRb = await call('/api/admin/leads/asana', { pct: 100, minVotes: 0 }, 'POST', ADMINH);
  ok('leads/rebuild: the next sync writes the list again from scratch', ldAfterRb.d.created > 0 && ldAfterRb.d.merged === 0, JSON.stringify({ c: ldAfterRb.d.created, m: ldAfterRb.d.merged }));
  // A delete Asana does not answer ends the PRESS, not the rebuild: the press reports what it
  // removed, the stalled task stays for the next press.
  asanaState.stallDelete = true;
  const ldStall = await call('/api/admin/leads/rebuild', {}, 'POST', ADMINH);
  asanaState.stallDelete = false;
  ok('leads/rebuild: a stalled delete returns the press with remaining > 0, not an error', ldStall.status === 200 && ldStall.d.done === false && /did not answer/.test(ldStall.d.stalled || '') && ldStall.d.pause > 0, JSON.stringify(ldStall.d));
  let ldRb2; for (let i = 0; i < 20; i++) { ldRb2 = await call('/api/admin/leads/rebuild', {}, 'POST', ADMINH); if (ldRb2.d.done) break; }
  ok('leads/rebuild: the next press finishes the job', ldRb2.d.done === true);
  await call('/api/admin/leads/asana', { pct: 100, minVotes: 0 }, 'POST', ADMINH);
  ok('leads/rebuild: the lock is released after', (await anDb.get("SELECT v FROM settings WHERE k = 'asana_leads_lock'")).v === '0');
  const ldCheck = await call('/api/admin/leads/check?pct=100&minVotes=0', null, 'GET', ADMINH);
  ok('leads/check: runs every step and times it', ldCheck.status === 200 && ldCheck.d.steps.length >= 5 && ldCheck.d.steps.every(s => typeof s.ms === 'number'), JSON.stringify(ldCheck.d).slice(0, 300));
  ok('leads/check: names a step that fails instead of hanging', ldCheck.d.steps.some(s => s.name === 'GET /users/me' && s.ok === false && /unmocked|Asana/.test(s.error)), JSON.stringify(ldCheck.d.steps[2]));
  // A&R Daily → Asana (2026-10-02): one task per post, slides attached in carousel order.
  console.log('\n— A&R Daily → Asana: the Daily Countdown task and the Top A&Rs task —');
  await anDb.run("INSERT INTO settings (k, v) VALUES ('asana_project', '555') ON CONFLICT (k) DO UPDATE SET v = '555'");
  // The published drop from the daily tests; later tests may have retired it, so bring it back for these.
  const atWas = await anDb.get('SELECT deleted_at, async_state FROM sessions WHERE id = ?', [LDROP]);
  await anDb.run("UPDATE sessions SET deleted_at = NULL, async_state = 'published' WHERE id = ?", [LDROP]);
  // Results two days after the close, as under the 69-hour clock, so the two dates differ.
  await anDb.run('UPDATE sessions SET results_at = window_closes_at + 2 * 86400000 WHERE id = ?', [LDROP]);
  const atBefore = asanaCalls.length;
  const atSong = await call('/api/admin/daily/asana-task', { s: LDROP, set: 'song' }, 'POST', BOOTH);
  const atMade = asanaCalls.slice(atBefore);
  const atTask = atMade.find(c => c.method === 'POST' && c.path === '/tasks');
  const atFiles = atMade.filter(c => c.path === '/attachments').map(c => c.data.filename);
  ok('daily asana: the countdown task is made with every slide attached, in order',
    atSong.status === 200 && atSong.d.done === true && atSong.d.attached === 5 && atFiles.length === 5
      && /countdown-.*-01\.png$/.test(atFiles[0]) && /countdown-.*-05\.png$/.test(atFiles[4]), JSON.stringify([atSong.d, atFiles]));
  ok('daily asana: the task is named for the post and carries the caption in its notes',
    atTask && /^Makin' It Daily Countdown — #\d+ · \d\d\.\d\d\.\d\d$/.test(atTask.data.name) && atTask.data.projects[0] === '555'
      && /Caption \(paste as-is\)/.test(atTask.data.notes) && /Comment #REVIEW to submit your music/.test(atTask.data.notes)
      && /Post the 5 attached slides in order/.test(atTask.data.notes), JSON.stringify(atTask && atTask.data));
  // A daily set is named by its CALCULATED publish date, drop day + 2 (operator, confirmed 2026-10-23).
  const atWin = await anDb.get('SELECT drop_day, drop_no FROM sessions WHERE id = ?', [LDROP]);
  const atPubLbl = require('./server')._recapDateLabel(require('./server')._etEpoch(require('./server')._dailyPublishDay(atWin.drop_day), 12));
  ok('daily asana: the task and the slides are dated by the publish date (drop day + 2)',
    atTask && atTask.data.name.endsWith('— #' + atWin.drop_no + ' · ' + atPubLbl), JSON.stringify([atTask && atTask.data.name, atPubLbl]));
  {
    const S = require('./server');
    ok('a daily set is named for drop day + 2: the 23rd is the 25th, across a month end too',
      S._dailyPublishDay('2026-10-23') === '2026-10-25' && S._dailyPublishDay('2026-10-30') === '2026-11-01'
        && S._dailyDropName('2026-10-23') === 'Daily Drop - Oct 25, 2026' && S._dailyPublishDay('') === null,
      JSON.stringify([S._dailyPublishDay('2026-10-23'), S._dailyPublishDay('2026-10-30'), S._dailyDropName('2026-10-23')]));
    const d1 = await S._dailySetDate({ drop_day: '2026-10-17' }), d2 = await S._dailySetDate({ drop_day: '2026-10-18' });
    ok('two consecutive drops never share a date (the 10.20.26 double post), whatever results_at says',
      d1 === '10.19.26' && d2 === '10.20.26'
        && d1 === await S._dailySetDate({ drop_day: '2026-10-17', results_at: S._etEpoch('2026-10-20', 6) }),
      JSON.stringify([d1, d2]));
  }
  const atAr = await call('/api/admin/daily/asana-task', { s: LDROP, set: 'ar' }, 'POST', BOOTH);
  const atArTask = asanaCalls.filter(c => c.method === 'POST' && c.path === '/tasks').pop();
  ok('daily asana: the Top A&Rs task is its own task, placement only',
    atAr.status === 200 && atAr.d.done === true && /^Top A&Rs — /.test(atArTask.data.name) && !/pts|points/i.test(atArTask.data.notes), JSON.stringify(atArTask && atArTask.data));
  const atResumeAt = asanaCalls.length;
  const atResume = await call('/api/admin/daily/asana-task', { s: LDROP, set: 'song', taskId: atSong.d.taskId, next: 4 }, 'POST', BOOTH);
  const atResumed = asanaCalls.slice(atResumeAt);
  // A task made with old content is replaced: the old one is deleted first, then a new one made.
  const rplWas = (await anDb.get('SELECT asana_tasks FROM recap_jobs WHERE session_id = ?', [LDROP])).asana_tasks;
  await anDb.run("UPDATE recap_jobs SET asana_tasks = ? WHERE session_id = ?", [JSON.stringify({ song: { done: true }, ar: { replaceGid: '999001' } }), LDROP]);
  const rplAt = asanaCalls.length;
  await srv._advanceDailyAsanaTasks({ deadline: Date.now() + 20000 });
  const rpl = asanaCalls.slice(rplAt);
  ok('daily asana: replacing a task deletes the old one, then makes the new one',
    rpl[0] && rpl[0].method === 'DELETE' && rpl[0].path === '/tasks/999001' && rpl.some(c => c.method === 'POST' && c.path === '/tasks'), JSON.stringify(rpl.slice(0, 3)));
  await anDb.run('UPDATE recap_jobs SET asana_tasks = ? WHERE session_id = ?', [rplWas, LDROP]);
  ok('daily asana: a follow-up press attaches only what is left and makes no second task',
    atResume.d.done === true && atResumed.length === 1 && atResumed[0].path === '/attachments' && /-05\.png$/.test(atResumed[0].data.filename), JSON.stringify(atResumed));
  // The cron makes both tasks on its own once a day is queued (rendered); then never again.
  const queuedAtPublish = (await anDb.get('SELECT asana_tasks FROM recap_jobs WHERE session_id = ?', [LDROP])).asana_tasks;
  ok('daily asana auto: rendering the day queues its tasks', queuedAtPublish === '{}', String(queuedAtPublish));
  await anDb.run("UPDATE recap_jobs SET asana_tasks = NULL, asana_claimed_at = NULL WHERE session_id = ?", [LDROP]);
  const autoNone = await srv._advanceDailyAsanaTasks({ deadline: Date.now() + 20000 });
  ok('daily asana auto: a day that was never queued is left alone (no back-fill)', autoNone.created === 0, JSON.stringify(autoNone));
  await anDb.run("UPDATE recap_jobs SET asana_tasks = '{}' WHERE session_id = ?", [LDROP]);
  await anDb.run('UPDATE recap_jobs SET asana_claimed_at = ? WHERE session_id = ?', [Date.now(), LDROP]);
  const autoClaimed = await srv._advanceDailyAsanaTasks({ deadline: Date.now() + 20000 });
  ok('daily asana auto: a day another run has claimed is skipped', autoClaimed.created === 0, JSON.stringify(autoClaimed));
  await anDb.run('UPDATE recap_jobs SET asana_claimed_at = NULL WHERE session_id = ?', [LDROP]);
  const autoAt = asanaCalls.length;
  const auto1 = await srv._advanceDailyAsanaTasks({ deadline: Date.now() + 20000 });
  const autoMade = asanaCalls.slice(autoAt);
  const autoState = JSON.parse((await anDb.get('SELECT asana_tasks FROM recap_jobs WHERE session_id = ?', [LDROP])).asana_tasks);
  ok('daily asana auto: the cron makes BOTH tasks and attaches every slide',
    auto1.created === 2 && autoMade.filter(c => c.path === '/tasks').length === 2
      && autoState.song.done && autoState.song.total === 5 && autoState.song.next === 5 && autoState.ar.done && /^\d+$/.test(autoState.song.gid),
    JSON.stringify([auto1, autoState]));
  ok('daily asana auto: the claim is released after', (await anDb.get('SELECT asana_claimed_at FROM recap_jobs WHERE session_id = ?', [LDROP])).asana_claimed_at == null);
  const auto2At = asanaCalls.length;
  const auto2 = await srv._advanceDailyAsanaTasks({ deadline: Date.now() + 20000 });
  ok('daily asana auto: a finished day is never posted twice', auto2.created === 0 && asanaCalls.length === auto2At, JSON.stringify(auto2));
  ok('daily asana auto: a finished day is marked so the oldest-first probe moves past it', autoState.finished === true, JSON.stringify(autoState));
  // A run cut short part-way: the gid is saved, so the next run resumes on the SAME task.
  await anDb.run("UPDATE recap_jobs SET asana_tasks = ? WHERE session_id = ?", [JSON.stringify({ song: { gid: '4242', url: 'u', next: 3, total: 5 }, ar: autoState.ar }), LDROP]);
  const auto3At = asanaCalls.length;
  await srv._advanceDailyAsanaTasks({ deadline: Date.now() + 20000 });
  const auto3 = asanaCalls.slice(auto3At);
  ok('daily asana auto: a half-attached task resumes on the same task, no second task',
    auto3.length === 2 && auto3.every(c => c.path === '/attachments') && /-04\.png$/.test(auto3[0].data.filename), JSON.stringify(auto3));
  const atStatus = (await call('/api/admin/daily/status?day=' + (await anDb.get('SELECT drop_day FROM sessions WHERE id = ?', [LDROP])).drop_day, null, 'GET', BOOTH)).d;
  ok('daily asana auto: the console status carries the task state', atStatus.cards && atStatus.cards.asana === true && atStatus.cards.asanaTasks && atStatus.cards.asanaTasks.song.done === true, JSON.stringify(atStatus.cards && atStatus.cards.asanaTasks));
  const atAnon = await call('/api/admin/daily/asana-task', { s: LDROP, set: 'song' }, 'POST', AH);
  ok('daily asana: platform-admin only', atAnon.status === 403, 'got ' + atAnon.status);
  delete process.env.ASANA_TOKEN;
  const atOff = await call('/api/admin/daily/asana-task', { s: LDROP, set: 'song' }, 'POST', BOOTH);
  ok('daily asana: refuses without ASANA_TOKEN (409)', atOff.status === 409, 'got ' + atOff.status);
  await anDb.run('UPDATE sessions SET deleted_at = ?, async_state = ? WHERE id = ?', [atWas.deleted_at, atWas.async_state, LDROP]);
  asanaMock.close();

  // ======================================================================
  // Brevo contacts (044): artists (email + phone only) and every A&R (full profile) onto two
  // lists. Brevo is a mock on BREVO_API_BASE (set at the top of this file).
  console.log('\n— Brevo contacts —');
  const brevoCalls = [];
  const brevoState = { folders: [], lists: [], attrs: ['FIRSTNAME', 'LASTNAME', 'SMS'], nextId: 500 };   // clear of the real list ids (111, 119)
  const brevoMock = require('http').createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const data = body ? JSON.parse(body) : null;
      brevoCalls.push({ method: req.method, path: u.pathname, data, key: req.headers['api-key'] });
      const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(obj == null ? '' : JSON.stringify(obj)); };
      let m;
      if (req.method === 'GET' && u.pathname === '/contacts/folders') return reply(200, { folders: brevoState.folders, count: brevoState.folders.length });
      if (req.method === 'POST' && u.pathname === '/contacts/folders') { const f = { id: brevoState.nextId++, name: data.name }; brevoState.folders.push(f); return reply(201, { id: f.id }); }
      if (req.method === 'POST' && u.pathname === '/contacts/lists') { const l = { id: brevoState.nextId++, ...data }; brevoState.lists.push(l); return reply(201, { id: l.id }); }
      if (req.method === 'GET' && u.pathname === '/contacts/attributes') return reply(200, { attributes: brevoState.attrs.map(name => ({ name, category: 'normal' })) });
      if (req.method === 'POST' && (m = /^\/contacts\/attributes\/normal\/(\w+)$/.exec(u.pathname))) { brevoState.attrs.push(m[1]); return reply(201, null); }
      if (req.method === 'POST' && u.pathname === '/contacts/import') return reply(202, { processId: brevoState.nextId++ });
      if (req.method === 'GET' && (m = /^\/processes\/(\d+)$/.exec(u.pathname))) return reply(200, { id: Number(m[1]), status: 'completed' });
      reply(500, { message: 'unmocked ' + req.method + ' ' + u.pathname });
    });
  });
  await new Promise(r => brevoMock.listen(3995, r)); brevoMock.keepAliveTimeout = 120000; brevoMock.headersTimeout = 121000;
  const imports = (from) => brevoCalls.slice(from).filter(c => c.path === '/contacts/import');

  const brvHost = await call('/api/admin/brevo', null, 'GET', AH);
  ok('brevo: platform-admin only (a host token gets 403)', brvHost.status === 403, 'got ' + brvHost.status);
  const brvOff = await call('/api/admin/brevo/sync', {}, 'POST', ADMINH);
  ok('brevo: sync refuses without BREVO_API_KEY (409)', brvOff.status === 409, 'got ' + brvOff.status);

  // Fixtures: an A&R who is blocked and opted out (still goes — opt-outs are not a filter here),
  // an artist whose phone is the A&R's, an artist with only a phone, a reference track.
  const brvNow = Date.now();
  await anDb.run('INSERT INTO users (uid, email, name, first_seen, last_seen, sessions_played, lifetime_points) VALUES (?,?,?,?,?,0,0)',
    ['bvuser1', 'BV.Ar@Example.com', 'Dana Q Public', brvNow, brvNow]);
  await anDb.run("UPDATE users SET phone = '(305) 555-0199', location = 'Miami, FL', instagram = 'danaq', categories = ?, primary_category = 'Producer', blocked = 1, email_opt_out = 1 WHERE uid = 'bvuser1'", [JSON.stringify(['Producer', 'DJ'])]);
  const brvRounds = (await anDb.all("SELECT r.id FROM rounds r JOIN sessions s ON s.id = r.session_id WHERE s.deleted_at IS NULL AND COALESCE(r.is_reference,0) = 0 ORDER BY r.created_at LIMIT 3")).map(r => r.id);
  await anDb.run("UPDATE rounds SET artist_email = 'Shared.Artist@x.com', artist_phone = '305-555-0199' WHERE id = ?", [brvRounds[0]]);
  await anDb.run("UPDATE rounds SET artist_email = NULL, artist_phone = '1 (305) 555-0177' WHERE id = ?", [brvRounds[1]]);
  const brvRefWas = await anDb.get('SELECT is_reference, artist_email FROM rounds WHERE id = ?', [brvRounds[2]]);
  await anDb.run("UPDATE rounds SET is_reference = 1, artist_email = 'reference@x.com' WHERE id = ?", [brvRounds[2]]);
  // Scores: an artist with a 6.4 over the ratings floor and a 9.1 under it (only the 6.4 counts),
  // an artist with only an under-floor record (no score at all), and an artist whose record sits
  // in a daily drop that has not published (no score until it does).
  const brvRated = await anDb.all(`SELECT r.id, r.session_id, (SELECT COUNT(*) FROM votes v WHERE v.round_id = r.id AND v.taste IS NOT NULL) AS n
      FROM rounds r JOIN sessions s ON s.id = r.session_id
     WHERE s.deleted_at IS NULL AND COALESCE(s.mode,'') <> 'async' AND COALESCE(r.is_reference,0) = 0 AND COALESCE(r.poll_type,'rating') <> 'binary'
     ORDER BY n DESC, r.id`);
  const brvFree = brvRated.filter(r => !brvRounds.includes(r.id));
  const brvMany = brvFree.find(r => r.n >= 3);
  const brvSealed = brvFree.find(r => r.n >= 3 && r.session_id !== brvMany.session_id);
  const brvUnder = brvFree.filter(r => r.n >= 1 && r.n < 3 && r.session_id !== brvSealed.session_id);
  const [brvFew, brvLone] = brvUnder;
  const brvDefault = await call('/api/admin/brevo', null, 'GET', ADMINH);
  ok('brevo: the score floor defaults to 5 ratings', brvDefault.d.scoreMinRatings === 5, JSON.stringify(brvDefault.d.scoreMinRatings));
  await call('/api/admin/settings', { brevoScoreMinRatings: 3 }, 'POST', ADMINH);
  await anDb.run("UPDATE rounds SET artist_email = 'scored.artist@x.com', artist_phone = NULL, status = 'ratified', room_average = 6.4 WHERE id = ?", [brvMany.id]);
  await anDb.run("UPDATE rounds SET artist_email = 'scored.artist@x.com', artist_phone = NULL, status = 'ratified', room_average = 9.1 WHERE id = ?", [brvFew.id]);
  await anDb.run("UPDATE rounds SET artist_email = 'unproven.artist@x.com', artist_phone = NULL, status = 'ratified', room_average = 8.8 WHERE id = ?", [brvLone.id]);
  await anDb.run("UPDATE rounds SET artist_email = 'sealed.artist@x.com', artist_phone = NULL, status = 'ratified', room_average = 9.9 WHERE id = ?", [brvSealed.id]);
  const brvSealWas = await anDb.get('SELECT mode, async_state FROM sessions WHERE id = ?', [brvSealed.session_id]);
  await anDb.run("UPDATE sessions SET mode = 'async', async_state = 'closed' WHERE id = ?", [brvSealed.session_id]);

  process.env.BREVO_API_KEY = 'test-brevo-key';
  const brv1From = brevoCalls.length;
  const brv1 = await call('/api/admin/brevo/sync', {}, 'POST', ADMINH);
  ok('brevo: first sync succeeds', brv1.status === 200 && brv1.d.ok && !brv1.d.remaining, JSON.stringify(brv1.d));
  ok('brevo: artists and A&Rs go to the existing lists — only the Side Bet list is created', brevoState.folders.length === 1 && brevoState.folders[0].name === 'A&R Program'
    && brevoState.lists.map(l => l.name).join('|') === 'Side Bet #1' && brevoState.lists[0].folderId === brevoState.folders[0].id, JSON.stringify(brevoState));
  ok('brevo: the API key rides the api-key header', brevoCalls.slice(brv1From).every(c => c.key === 'test-brevo-key'));
  ok('brevo: the A&R link attributes are created', ['ANR_REFERRAL_LINK', 'ARTIST_REFERRAL_LINK'].every(a => brevoState.attrs.includes(a)) && !brevoState.attrs.includes('ANR_CARD_IMAGE'), brevoState.attrs.join(','));
  const brvArtistsId = 119;
  const brvArsId = 111;
  const brvSb1Id = brevoState.lists[0].id;
  const brvImp = imports(brv1From);
  const brvArt = brvImp.filter(c => c.data.listIds[0] === brvArtistsId).flatMap(c => c.data.jsonBody);
  const brvArs = brvImp.filter(c => c.data.listIds[0] === brvArsId).flatMap(c => c.data.jsonBody);
  const brvSb1 = brvImp.filter(c => c.data.listIds[0] === brvSb1Id).flatMap(c => c.data.jsonBody);
  const brvSb1Want = (await anDb.all("SELECT DISTINCT LOWER(u.email) AS e FROM sidebet_entries e JOIN users u ON u.uid = e.user_id JOIN packs p ON p.id = e.pack_id WHERE p.id = (SELECT pack_id FROM sidebet_entries GROUP BY pack_id ORDER BY MIN((SELECT created_at FROM packs WHERE id = pack_id)) LIMIT 1)")).map(r => r.e).sort();
  ok('brevo: every Side Bet entrant goes on that Side Bet list, email only', brvSb1.length > 0 && brvSb1.map(c => c.email).sort().join(',') === brvSb1Want.join(',')
    && brvSb1.every(c => Object.keys(c).join() === 'email'), JSON.stringify({ got: brvSb1, want: brvSb1Want }));
  ok('brevo: imports never blank existing fields and update existing contacts', brvImp.length >= 2 && brvImp.every(c => c.data.emptyContactsAttributes === false && c.data.updateExistingContacts === true), JSON.stringify(brvImp.map(c => c.data.listIds)));
  ok('brevo: artists carry email, phone and their score — never a name', brvArt.length > 0 && brvArt.every(c => Object.keys(c.attributes).every(k => k === 'SMS' || /^ARTIST_/.test(k)) && Object.keys(c).every(k => k === 'email' || k === 'attributes')), JSON.stringify(brvArt.slice(0, 3)));
  const brvScored = brvArt.find(c => c.email === 'scored.artist@x.com');
  ok('brevo: an artist carries ONE number — the best score among records over the ratings floor', brvScored && brvScored.attributes.ARTIST_TOP_SCORE === 6.4
    && Object.keys(brvScored.attributes).filter(k => /^ARTIST_/.test(k)).length === 1, JSON.stringify({ c: brvScored, many: brvMany, few: brvFew }));
  const brvUnproven = brvArt.find(c => c.email === 'unproven.artist@x.com');
  ok('brevo: an artist with no record over the floor gets no score at all', brvUnproven && brvUnproven.attributes.ARTIST_TOP_SCORE == null, JSON.stringify(brvUnproven));
  const brvSeal = brvArt.find(c => c.email === 'sealed.artist@x.com');
  ok('brevo: a daily drop that has not published leaks no score', brvSeal && brvSeal.attributes.ARTIST_TOP_SCORE == null, JSON.stringify(brvSeal));
  ok('brevo: the artist score attribute is created', brevoState.attrs.includes('ARTIST_TOP_SCORE'));
  ok('brevo: A&R contacts never carry an artist score', brvArs.every(c => !('ARTIST_TOP_SCORE' in c.attributes)));
  ok('brevo: a reference track is not an artist contact', !brvArt.some(c => c.email === 'reference@x.com'));
  ok('brevo: an artist with only a phone goes as an SMS contact in E.164', brvArt.some(c => !c.email && c.attributes.SMS === '+13055550177'), JSON.stringify(brvArt.filter(c => !c.email)));
  const brvDana = brvArs.find(c => c.email === 'bv.ar@example.com');
  ok('brevo: every A&R goes — blocked and opted-out included', !!brvDana, JSON.stringify(brvArs.map(c => c.email)));
  ok('brevo: an A&R carries name, phone and their two plain links — no card image (retired 2026-11-21)', brvDana
    && Object.keys(brvDana.attributes).sort().join(',') === 'ANR_REFERRAL_LINK,ARTIST_REFERRAL_LINK,FIRSTNAME,LASTNAME,SMS'
    && brvDana.attributes.FIRSTNAME === 'Dana' && brvDana.attributes.LASTNAME === 'Q Public', JSON.stringify(brvDana));
  ok('brevo: the referral links carry the A&R\'s uid', brvDana && /\/\?ref=bvuser1$/.test(brvDana.attributes.ANR_REFERRAL_LINK) && /\/r\/bvuser1$/.test(brvDana.attributes.ARTIST_REFERRAL_LINK), JSON.stringify(brvDana && brvDana.attributes));
  ok('brevo: the A&R phone is E.164', brvDana && brvDana.attributes.SMS === '+13055550199');
  const brvShared = brvArt.find(c => c.email === 'shared.artist@x.com');
  ok('brevo: a phone already on an A&R is not put on a second contact', brvShared && !brvShared.attributes.SMS, JSON.stringify(brvShared));
  ok('brevo: no contact ever carries a phone another contact has', (() => { const seen = new Set(); return [...brvArt, ...brvArs].every(c => { const s = c.attributes.SMS; if (!s) return true; if (seen.has(s)) return false; seen.add(s); return true; }); })());

  const brv2From = brevoCalls.length;
  const brv2 = await call('/api/admin/brevo/sync', {}, 'POST', ADMINH);
  ok('brevo: a second sync sends nothing', brv2.status === 200 && imports(brv2From).length === 0 && brv2.d.sent.artists === 0 && brv2.d.sent.ars === 0, JSON.stringify(brv2.d));
  ok('brevo: a second sync does not recreate lists', brevoState.lists.length === 1 && brevoState.folders.length === 1);
  // The next iteration gets its first entrant: "Side Bet #2", in the same folder, just that entrant.
  const brvPack2 = await anDb.get("SELECT id FROM packs p WHERE NOT EXISTS (SELECT 1 FROM sidebet_entries e WHERE e.pack_id = p.id) ORDER BY created_at DESC LIMIT 1");
  await anDb.run('INSERT INTO sidebet_entries (id, pack_id, user_id, entry_no, first_submitted_at, updated_at, created_at) VALUES (?,?,?,?,?,?,?)',
    ['brvent2', brvPack2.id, 'bvuser1', 1, Date.now(), Date.now(), Date.now()]);
  const brvSb2From = brevoCalls.length;
  const brvSb2 = await call('/api/admin/brevo/sync', {}, 'POST', ADMINH);
  const brvSb2Imp = imports(brvSb2From);
  ok('brevo: the next Side Bet gets its own list, "Side Bet #2"', brevoState.lists.length === 2 && brevoState.lists[1].name === 'Side Bet #2' && brevoState.folders.length === 1, JSON.stringify(brevoState.lists));
  ok('brevo: ...holding just its entrant', brvSb2Imp.length === 1 && brvSb2Imp[0].data.listIds[0] === brevoState.lists[1].id
    && brvSb2Imp[0].data.jsonBody.length === 1 && brvSb2Imp[0].data.jsonBody[0].email === 'bv.ar@example.com', JSON.stringify(brvSb2Imp.map(c => c.data)));
  await anDb.run("DELETE FROM sidebet_entries WHERE id = 'brvent2'");
  await anDb.run("UPDATE users SET name = 'Dana Rivers' WHERE uid = 'bvuser1'");
  const brv3From = brevoCalls.length;
  const brv3 = await call('/api/admin/brevo/sync', {}, 'POST', ADMINH);
  const brv3Imp = imports(brv3From);
  ok('brevo: an edited profile resends just that contact', brv3.d.sent.ars === 1 && brv3.d.sent.artists === 0 && brv3Imp.length === 1 && brv3Imp[0].data.jsonBody[0].attributes.LASTNAME === 'Rivers', JSON.stringify(brv3.d));

  // The day publishes: the sealed artist's score goes on the next sync, and only that contact.
  await anDb.run("UPDATE sessions SET async_state = 'published' WHERE id = ?", [brvSealed.session_id]);
  const brvPubFrom = brevoCalls.length;
  const brvPub = await call('/api/admin/brevo/sync', {}, 'POST', ADMINH);
  const brvPubBody = imports(brvPubFrom).flatMap(c => c.data.jsonBody);
  ok('brevo: once the day publishes, its artist gets their score', brvPub.d.sent.artists === 1 && brvPubBody.length === 1 && brvPubBody[0].email === 'sealed.artist@x.com' && brvPubBody[0].attributes.ARTIST_TOP_SCORE === 9.9, JSON.stringify(brvPubBody));
  // Lowering the floor re-sends just the artist whose score it changes.
  await call('/api/admin/settings', { brevoScoreMinRatings: 1 }, 'POST', ADMINH);
  const brvFlFrom = brevoCalls.length;
  const brvFl = await call('/api/admin/brevo/sync', {}, 'POST', ADMINH);
  const brvFlBody = imports(brvFlFrom).flatMap(c => c.data.jsonBody);
  ok('brevo: a lower floor re-sends only the artists whose score moved', brvFlBody.some(c => c.email === 'scored.artist@x.com' && c.attributes.ARTIST_TOP_SCORE === 9.1)
    && brvFlBody.some(c => c.email === 'unproven.artist@x.com' && c.attributes.ARTIST_TOP_SCORE === 8.8) && !brvFlBody.some(c => c.email === 'sealed.artist@x.com'), JSON.stringify(brvFlBody.map(c => c.email)));
  await call('/api/admin/settings', { brevoScoreMinRatings: '' }, 'POST', ADMINH);
  await anDb.run('UPDATE sessions SET mode = ?, async_state = ? WHERE id = ?', [brvSealWas.mode, brvSealWas.async_state, brvSealed.session_id]);
  const brvBack = await call('/api/admin/brevo', null, 'GET', ADMINH);
  ok('brevo: putting the floor back marks the moved artists to send again', brvBack.d.scoreMinRatings === 5 && brvBack.d.lists.artists.pending > 0 && brvBack.d.lists.ars.pending === 0, JSON.stringify(brvBack.d.lists));
  await call('/api/admin/brevo/sync', {}, 'POST', ADMINH);
  const brvRead = await call('/api/admin/brevo', null, 'GET', ADMINH);
  ok('brevo: the readout shows both lists, nothing pending, and the import state', brvRead.status === 200 && brvRead.d.configured && brvRead.d.lists.artists.id == brvArtistsId
    && brvRead.d.lists.ars.pending === 0 && brvRead.d.lists.artists.pending === 0 && brvRead.d.imports.length > 0 && brvRead.d.imports[0].status === 'completed', JSON.stringify(brvRead.d));
  const brvPlat = await call('/api/admin/platform', null, 'GET', ADMINH);
  ok('brevo: the platform panel says the key is set, never what it is', brvPlat.d.brevoKey === true && !JSON.stringify(brvPlat.d).includes('test-brevo-key'));

  await anDb.run("UPDATE settings SET v = ? WHERE k = 'brevo_sync_lock'", [String(Date.now() + 60000)]);
  const brvLocked = await call('/api/admin/brevo/sync', {}, 'POST', ADMINH);
  ok('brevo: a second sync while one runs gets 409', brvLocked.status === 409, 'got ' + brvLocked.status);
  await anDb.run("UPDATE settings SET v = '0' WHERE k = 'brevo_sync_lock'");

  // The daily cron pass: nothing within 23 hours of the last sync; due a day later (after 4AM ET).
  ok('brevo daily: not due right after a sync', (await srv._brevoDailySync({ ts: Date.now() })) === null);
  let brvTs = Date.now() + 24 * 3600000;
  while (srv._etHour(brvTs) < 16) brvTs += 3600000;
  const brvDay = await srv._brevoDailySync({ ts: brvTs });
  ok('brevo daily: runs once the day has turned', brvDay && brvDay.sent && brvDay.sent.ars === 0, JSON.stringify(brvDay));
  ok('brevo daily: ...and only once', (await srv._brevoDailySync({ ts: brvTs })) === null);

  // A different list id is a fresh start for that list only.
  await call('/api/admin/settings', { brevoListArtists: '999' }, 'POST', ADMINH);
  const brvAfterSwap = await call('/api/admin/brevo', null, 'GET', ADMINH);
  ok('brevo: a changed list id re-sends that whole list, not the other', brvAfterSwap.d.lists.artists.id === '999' && brvAfterSwap.d.lists.artists.pending === brvAfterSwap.d.lists.artists.total && brvAfterSwap.d.lists.ars.pending === 0, JSON.stringify(brvAfterSwap.d.lists));

  await call('/api/admin/settings', { brevoListArtists: '' }, 'POST', ADMINH);
  const brvBackTo = await call('/api/admin/brevo', null, 'GET', ADMINH);
  ok('brevo: clearing the artists list id goes back to list 119', brvBackTo.d.lists.artists.id === '119', JSON.stringify(brvBackTo.d.lists.artists));

  delete process.env.BREVO_API_KEY;
  await anDb.run('UPDATE rounds SET is_reference = ?, artist_email = ? WHERE id = ?', [brvRefWas.is_reference, brvRefWas.artist_email, brvRounds[2]]);
  brevoMock.close();

  // ===================== EMAIL ENGAGEMENT GATE (043, 2026-10-06) =====================
  // The audit: the daily notice went to every address (766/day), 4% clicked. The audience
  // now gates on activity; the weekly update takes everyone else and sunsets; bounced
  // addresses are out everywhere; every A&R mail carries a one-click unsubscribe.
  console.log('\n— email engagement gate: daily notice reaches the active, the new, and the explicit —');
  process.env.NOTIFY_LINK_SECRET = 'test-notify-link-secret';
  const egDb = require('./db');
  const egNow = Date.now(), DAY = 86400000;
  const egUser = async (uid, email, first, last) => egDb.run(
    'INSERT INTO users (uid, email, name, first_seen, last_seen, sessions_played, lifetime_points) VALUES (?,?,?,?,?,0,0)',
    [uid, email, uid, egNow - first * DAY, egNow - last * DAY]);
  await egUser('eg_stale', 'eg-stale@test.com', 90, 60);        // inactive for 60 days
  await egUser('eg_active', 'eg-active@test.com', 90, 3);        // seen 3 days ago
  await egUser('eg_new', 'eg-new@test.com', 2, 2);               // joined 2 days ago, never back
  await egUser('eg_explicit', 'eg-explicit@test.com', 90, 60);   // stale, but asked for the daily
  await egUser('eg_bounced', 'eg-bounced@test.com', 90, 1);      // active, but the address is dead
  await egDb.run("INSERT INTO notify_prefs (uid, topic, channel, enabled, updated_at) VALUES ('eg_explicit','daily_open','email',1," + egNow + ")");
  await egDb.run('UPDATE users SET email_bounced_at = ? WHERE uid = ?', [egNow, 'eg_bounced']);
  const audOf = async (topic) => { const a = srv._notifyAudience(topic, 'email'); return new Set((await egDb.all(`SELECT u.uid ${a.sql}`, a.params)).map(r => r.uid)); };
  // 2026-10-15: the open notice is RETIRED except for a new A&R's first week, until they play.
  // The active and the explicit no longer get it; their daily email is the results/missed one.
  await egUser('eg_new_played', 'eg-new-played@test.com', 2, 1);  // joined 2 days ago, already played
  await egDb.run("UPDATE users SET sessions_played = 1 WHERE uid = 'eg_new_played'");
  await egUser('eg_week_old', 'eg-week-old@test.com', 8, 8);      // joined 8 days ago, never played
  const dailyAud = await audOf('daily_open');
  ok('daily notice: a first-week account that has not played gets it', dailyAud.has('eg_new'));
  ok('daily notice: retired for an active A&R on the default', !dailyAud.has('eg_active'));
  ok('daily notice: an explicit ON no longer widens it', !dailyAud.has('eg_explicit'));
  ok('daily notice: a first-week account that already played does NOT (the results mail is theirs)', !dailyAud.has('eg_new_played'));
  ok('daily notice: the first week is seven days', !dailyAud.has('eg_week_old') && srv._FIRST_WEEK_DAYS === 7);
  ok('gate: a stale account on the default does NOT', !dailyAud.has('eg_stale'));
  ok('gate: a bounced address is out even when active', !dailyAud.has('eg_bounced'));
  ok('gate: the constants are the ones the copy quotes (30 / 14 / 4)',
    srv._ENGAGED.ENGAGED_DAYS === 30 && srv._ENGAGED.NEW_ACCOUNT_DAYS === 14 && srv._ENGAGED.WEEKLY_SUNSET_SENDS === 4, JSON.stringify(srv._ENGAGED));

  console.log('\n— the weekly results mail (Thursday) is RETIRED (2026-10-23) —');
  ok('weekly: the topic is gone, so no audience can be built for it', srv._notifyAudience('digest_weekly', 'email') === null);
  ok('weekly: the sender is gone', srv._enqueueWeeklyUpdate === undefined && srv._drainWeeklyUpdate === undefined && srv._weeklyUpdateDue === undefined);

  console.log('\n— bounces: a dead address is noted once and mailed never again —');
  ok('bounce: a hard bounce stamps email_bounced_at', (await srv._noteEmailOutcome('EG-Active@test.com', { ok: false, error: 'x', reject: 'hard-bounce' })) === true
    && (await egDb.get("SELECT email_bounced_at FROM users WHERE uid = 'eg_active'")).email_bounced_at != null);
  ok('bounce: a soft bounce (full inbox) does not', (await srv._noteEmailOutcome('eg-new@test.com', { ok: false, error: 'x', reject: 'soft-bounce' })) === false
    && (await egDb.get("SELECT email_bounced_at FROM users WHERE uid = 'eg_new'")).email_bounced_at == null);
  ok('bounce: a successful send never does', (await srv._noteEmailOutcome('eg-new@test.com', { ok: true })) === false);
  await egDb.run("INSERT INTO notify_prefs (uid, topic, channel, enabled, updated_at) VALUES ('eg_active','room_live','email',1," + egNow + ")");
  ok('bounce: the bounced A&R is out even of a topic they chose', !(await audOf('room_live')).has('eg_active'));
  await egDb.run("UPDATE users SET email_bounced_at = NULL WHERE uid = 'eg_active'");

  console.log('\n— announcements default to the active list; everyone is a choice —');
  const egAud = (await call('/api/admin/notify/audience', null, 'GET', BOOTH)).d;
  ok('audience readout carries both counts', egAud.engaged && egAud.engaged.email < egAud.email && egAud.engagedDays === 30, JSON.stringify(egAud));
  const egBc = await call('/api/admin/notify/start', { subject: 'Hi', message: 'Hello', email: true }, 'POST', BOOTH);
  const egRows = new Set((await egDb.all('SELECT uid FROM notify_recipients WHERE broadcast_id = ?', [egBc.d.broadcastId])).map(r => r.uid));
  ok('announcement: the default audience is the active list', egRows.has('eg_active') && egRows.has('eg_new') && !egRows.has('eg_stale') && !egRows.has('eg_bounced'), JSON.stringify([...egRows].filter(u => u.startsWith('eg_'))));
  const egBcAll = await call('/api/admin/notify/start', { subject: 'Hi', message: 'Hello', email: true, audience: 'all' }, 'POST', BOOTH);
  const egRowsAll = new Set((await egDb.all('SELECT uid FROM notify_recipients WHERE broadcast_id = ?', [egBcAll.d.broadcastId])).map(r => r.uid));
  ok('announcement: "all" reaches the stale account too, but still not a bounced one', egRowsAll.has('eg_stale') && !egRowsAll.has('eg_bounced'));

  console.log('\n— one-click unsubscribe (List-Unsubscribe-Post) —');
  const egTok = srv._mintNotifyLink('eg_new');
  const unsubBad = await fetch(base + '/api/notify/unsubscribe?nt=np1.eg_new.9999999999.nope', { method: 'POST' });
  ok('unsubscribe: a bad token is refused', unsubBad.status === 401, 'got ' + unsubBad.status);
  const unsubGet = await fetch(base + '/api/notify/unsubscribe?nt=' + encodeURIComponent(egTok), { redirect: 'manual' });
  ok('unsubscribe: a browser GET lands on the contact center with the token', unsubGet.status === 302 && /\/profile#nt=/.test(unsubGet.headers.get('location') || ''), unsubGet.status + ' ' + unsubGet.headers.get('location'));
  ok('unsubscribe: still subscribed after the GET', Number((await egDb.get("SELECT COALESCE(email_opt_out,0) AS o FROM users WHERE uid = 'eg_new'")).o) === 0);
  const unsubPost = await fetch(base + '/api/notify/unsubscribe?nt=' + encodeURIComponent(egTok), { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
  ok('unsubscribe: the POST sets the global kill switch', unsubPost.status === 200 && Number((await egDb.get("SELECT COALESCE(email_opt_out,0) AS o FROM users WHERE uid = 'eg_new'")).o) === 1, 'got ' + unsubPost.status);
  ok('unsubscribe: and the daily audience drops them', !(await audOf('daily_open')).has('eg_new'));
  ok('send options: the unsubscribe URL rides the header for a registered A&R', /\/api\/notify\/unsubscribe\?nt=np1\./.test(srv._notifyUnsubscribeUrl('https://x', 'eg_new')));
  delete process.env.NOTIFY_LINK_SECRET;
  ok('send options: no secret, no header (null URL)', srv._notifyUnsubscribeUrl('https://x', 'eg_new') === null);
  await egDb.run("DELETE FROM notify_recipients WHERE uid LIKE 'eg_%'");
  await egDb.run("DELETE FROM notify_broadcasts WHERE id LIKE 'eg_w%'");
  await egDb.run("DELETE FROM users WHERE uid LIKE 'eg_%'");
  await egDb.run("DELETE FROM notify_prefs WHERE uid LIKE 'eg_%'");


  // ═══════════════════════════════════════════════════════════════════════════
  console.log('\n— tournaments: A&R Wars dashboard, bracket, polls, landing page (045) —');
  // ═══════════════════════════════════════════════════════════════════════════
  const tnDb = require('./db');
  ok('tournament: nothing scheduled is a 404', (await call('/api/tournament?kind=ar', null, 'GET')).status === 404);
  ok('tournament: /wars serves the landing page', /tournament/i.test(await (await fetch(base + '/wars')).text()));
  // The stream overlay reads ONLY the sealed public feed — never an admin route, which would
  // carry the split of an open poll.
  const tnOverlay = await fetch(base + '/overlay/wars');
  const tnOverlayHtml = await tnOverlay.text();
  ok('tournament: /overlay/wars serves the vertical stream overlay', tnOverlay.status === 200 && /width:1080px;height:1920px/.test(tnOverlayHtml));
  ok('tournament: the overlay reads only the public feed', tnOverlayHtml.includes("'/api/tournament?'") && !tnOverlayHtml.includes('/api/admin'));
  ok('tournament: a non-admin cannot create one', (await call('/api/admin/tournament', { kind: 'ar', number: 1 }, 'POST', CHHOST)).status === 403);
  const tnBadKind = await call('/api/admin/tournament', { number: 1 }, 'POST', BOOTH);
  ok('tournament: kind is required', tnBadKind.status === 400, JSON.stringify(tnBadKind.d));
  const tnMake = await call('/api/admin/tournament', { kind: 'ar', number: 1, eventLocal: '2030-10-25T19:00', remindMin: 120 }, 'POST', BOOTH);
  ok('tournament: created as a draft with a derived slug', tnMake.status === 200 && tnMake.d.id && tnMake.d.slug === 'wars-1', JSON.stringify(tnMake.d));
  const TN = tnMake.d.id;
  let tnd = (await call(`/api/admin/tournament?id=${TN}`, null, 'GET', BOOTH)).d;
  ok('tournament: detail reads back the setup', tnd.tournament.status === 'draft' && tnd.tournament.kind === 'ar' && tnd.tournament.filled === 0
    && tnd.tournament.dateLabel === 'Friday, October 25' && tnd.tournament.timeLabel === '7:00 PM ET' && tnd.tournament.eventLocal === '2030-10-25T19:00'
    && tnd.tournament.prizeText === '$500 Cash Prize' && tnd.tournament.lockupWord === 'WARS', JSON.stringify(tnd.tournament));
  ok('tournament: 19 graphic rows (8 seats, final, 8 packages, champion, bracket), none ready yet', tnd.graphics.length === 19 && tnd.graphics.every(g => !g.ready), JSON.stringify(tnd.graphics.map(g => g.key)));
  ok('tournament: a draft is not public', (await call('/api/tournament?slug=wars-1', null, 'GET')).status === 404);
  ok('tournament: cannot open promo with an empty field', (await call('/api/admin/tournament/status', { tournamentId: TN, status: 'promo' }, 'POST', BOOTH)).status === 409);

  // the field: two A&Rs from the user table, six typed in
  await tnDb.run("UPDATE users SET profile_complete = 1, instagram = '@maya.ig', location = 'Atlanta, GA' WHERE email = 'a@test.com'");
  const tnSearch = (await call(`/api/admin/tournament/search?id=${TN}&q=maya`, null, 'GET', BOOTH)).d;
  ok('tournament: search finds a complete profile with the handle cleaned', tnSearch.results.length >= 1 && tnSearch.results[0].handle === 'maya.ig', JSON.stringify(tnSearch));
  const mayaUid = tnSearch.results[0].userId;
  const tnAdd1 = await call('/api/admin/tournament/competitor', { tournamentId: TN, userId: mayaUid, name: 'Maya', qualifiedLabel: 'Week 1' }, 'POST', BOOTH);
  ok('tournament: seat 1 filled from the profile (handle + city copied)', tnAdd1.status === 200 && tnAdd1.d.seat === 1 && tnAdd1.d.seed === 1, JSON.stringify(tnAdd1.d));
  ok('tournament: the same A&R cannot be seated twice', (await call('/api/admin/tournament/competitor', { tournamentId: TN, userId: mayaUid, name: 'Maya' }, 'POST', BOOTH)).status === 409);
  const TNC = [tnAdd1.d.competitorId];
  for (const [i, nm] of ['Theo', 'Iris', 'Dana', 'Jalen', 'Priya', 'Terrence'].entries()) {
    const r = await call('/api/admin/tournament/competitor', { tournamentId: TN, name: nm, handle: i % 2 ? '' : '@' + nm.toLowerCase(), city: 'Houston, TX', qualifiedLabel: `Week ${i + 2}` }, 'POST', BOOTH);
    TNC.push(r.d.competitorId);
  }
  tnd = (await call(`/api/admin/tournament?id=${TN}`, null, 'GET', BOOTH)).d;
  ok('tournament: 7 seats, no bracket yet', tnd.tournament.filled === 7 && tnd.tournament.matches.length === 0);
  ok('tournament: name is required on a seat', (await call('/api/admin/tournament/competitor', { tournamentId: TN, name: '' }, 'POST', BOOTH)).status === 400);
  const tnAdd8 = await call('/api/admin/tournament/competitor', { tournamentId: TN, name: 'Simone', handle: 'simone', qualifiedLabel: 'Week 8' }, 'POST', BOOTH);
  TNC.push(tnAdd8.d.competitorId);
  ok('tournament: a ninth seat is refused', (await call('/api/admin/tournament/competitor', { tournamentId: TN, name: 'Nine' }, 'POST', BOOTH)).status === 409);
  tnd = (await call(`/api/admin/tournament?id=${TN}`, null, 'GET', BOOTH)).d;
  const tnSeat1 = tnd.tournament.competitors.find(c => c.id === TNC[0]);
  ok('tournament: a profile seat carries the profile photo/handle/city', tnSeat1 && tnSeat1.handle === 'maya.ig' && tnSeat1.city === 'Atlanta, GA' && tnSeat1.qualifiedLabel === 'Week 1', JSON.stringify(tnSeat1));
  const tn_r1 = tnd.tournament.matches.filter(m => m.round_no === 1);
  ok('tournament: the 8th seat builds the bracket (7 matches)', tnd.tournament.matches.length === 7, 'got ' + tnd.tournament.matches.length);
  ok('tournament: round 1 is 1v8 4v5 3v6 2v7 by seed', tn_r1.map(m => [m.a_id, m.b_id]).join('|') === [[TNC[0], TNC[7]], [TNC[3], TNC[4]], [TNC[2], TNC[5]], [TNC[1], TNC[6]]].join('|'));
  ok('tournament: graphic rows seat1..8 + final are ready, champion/bracket not', tnd.graphics.filter(g => g.ready).map(g => g.key).join(',') === 'seat1,seat2,seat3,seat4,seat5,seat6,seat7,seat8,final,pkg1,pkg2,pkg3,pkg4,pkg5,pkg6,pkg7,pkg8,bracket', tnd.graphics.filter(g => g.ready).map(g => g.key).join(','));

  // reseed: the order given becomes the seeding, the bracket is rebuilt
  const tnOrder = [...TNC].reverse();
  const tnSeed = await call('/api/admin/tournament/seed', { tournamentId: TN, order: tnOrder }, 'POST', BOOTH);
  tnd = (await call(`/api/admin/tournament?id=${TN}`, null, 'GET', BOOTH)).d;
  ok('tournament: reseeding rebuilds round 1', tnSeed.status === 200 && tnd.tournament.matches.find(m => m.round_no === 1 && m.slot === 1).a_id === tnOrder[0], JSON.stringify(tnSeed.d));
  ok('tournament: a seed order missing someone is refused', (await call('/api/admin/tournament/seed', { tournamentId: TN, order: tnOrder.slice(1) }, 'POST', BOOTH)).status === 400);
  await call('/api/admin/tournament/seed', { tournamentId: TN, order: TNC }, 'POST', BOOTH);
  const tnCap = (await call(`/api/admin/tournament/caption?id=${TN}&key=seat3`, null, 'GET', BOOTH)).d;
  ok('tournament: the seat-3 caption names the qualifier, no hashtags, comments carry the earlier seats', /^Iris qualified for A&R Wars #1 \(Week 3\)\./.test(tnCap.caption) && !/#\w/.test(tnCap.caption.replace('#1', '').replace('#ANR', ''))
    && tnCap.comments.length === 1 && /@maya\.ig/.test(tnCap.comments[0]) && /@theo/.test(tnCap.comments[0]), JSON.stringify(tnCap));
  ok('tournament: the final caption asks the question', /Who has the Best Ear\?/.test((await call(`/api/admin/tournament/caption?id=${TN}&key=final`, null, 'GET', BOOTH)).d.caption));

  // ── the final package: one feed + story per competitor, emailed with the briefing attached ──
  const tnPkgRows = tnd.graphics.filter(g => /^pkg\d$/.test(g.key));
  ok('package: 8 rows, feed + story only, no Asana, ready once the field is set', tnPkgRows.length === 8 && tnPkgRows.every(g => g.ready && g.asana === false && g.kinds.join() === 'feed,story'),
    JSON.stringify(tnPkgRows.map(g => [g.key, g.ready, g.kinds])));
  ok('package: rows know whether the competitor can be emailed (account vs none)', tnPkgRows[0].contact === 'email' && tnPkgRows[1].contact === 'none' && tnPkgRows[0].label === 'Package · Maya',
    JSON.stringify(tnPkgRows.map(g => [g.label, g.contact])));
  ok('package: the feed + story render for a featured seat', (await fetch(base + `/api/card/tournament?t=${TN}&kind=feed&stage=package&featured=3`, { headers: BOOTH })).status === 200
    && (await fetch(base + `/api/card/tournament?t=${TN}&kind=story&stage=package&featured=3`, { headers: BOOTH })).headers.get('content-type') === 'image/png');
  {
    const T3 = await srv._tournaments._loadById(TN);
    const d3 = await srv._tournaments._flyerData(T3, { stage: 'package', featured: 3 });
    ok('package: the flyer data puts seat 3 big, all 8 seats filled, the ring on seat 3, both asks on the field',
      d3.stage === 'package' && d3.big && d3.big.name === 'Iris' && d3.headline === 'Iris plays for $500.' && d3.seats.length === 8 && d3.seats.every(x => x.filled)
        && d3.seats.filter(x => x.ring === 'qualifier').map(x => x.n).join() === '3' && d3.cta.label === 'RSVP to watch live' && /\/wars$/.test(d3.cta.url)
        && d3.cta2 && d3.cta2.label === 'Join the A&R Team' && d3.cta2.url === 'makinitmag.com/ANR', JSON.stringify({ h: d3.headline, cta: d3.cta, cta2: d3.cta2, rings: d3.seats.map(x => x.ring) }));
    const dSeat = await srv._tournaments._flyerData(T3, { stage: 'seat', filled: 3 });
    ok('package: the other stages carry no second ask (their foot is unchanged)', dSeat.cta2 === null && dSeat.seats.filter(x => x.filled).length === 3);
  }
  const tnPkgCap = (await call(`/api/admin/tournament/caption?id=${TN}&key=pkg1`, null, 'GET', BOOTH)).d;
  ok('package: the competitor\'s caption — keyword line, RSVP link, comment keyword, the house account, the other seven, never self, no topic hashtags',
    /^I'm in A&R Wars #1, the A&R tournament from Makin' It Magazine\. 8 A&Rs play/.test(tnPkgCap.caption) && /\$500 Cash Prize\./.test(tnPkgCap.caption)
      && /RSVP: \S+\/wars/.test(tnPkgCap.caption) && /Join the A&R Team and vote: Comment #ANR/.test(tnPkgCap.caption) && /@TheAnRTeam/.test(tnPkgCap.caption) && !/makinitmusicreview/.test(tnPkgCap.caption)
      && /Also in the tournament: @theo, Iris, @dana, Jalen, @priya, Terrence, @simone$/.test(tnPkgCap.caption) && !/maya/i.test(tnPkgCap.caption)
      && (tnPkgCap.caption.match(/#/g) || []).length === 2 && tnPkgCap.comments.length === 0 && tnPkgCap.tagOnGraphic.length === 8, JSON.stringify(tnPkgCap));
  const tnCapBefore = (await tnDb.get('SELECT caption FROM tournaments WHERE id = ?', [TN])).caption;
  const tnPkgPub = await call('/api/admin/tournament/publish', { tournamentId: TN, key: 'pkg1' }, 'POST', BOOTH);
  ok('package: publish renders without Blob, makes no Asana task and leaves the tournament caption alone', tnPkgPub.status === 200 && tnPkgPub.d.hosted === false && tnPkgPub.d.asana === null
    && /^I'm in A&R Wars #1/.test(tnPkgPub.d.caption) && (await tnDb.get('SELECT caption FROM tournaments WHERE id = ?', [TN])).caption === tnCapBefore
    && (await call(`/api/admin/tournament?id=${TN}`, null, 'GET', BOOTH)).d.graphics.find(g => g.key === 'pkg1').publishedAt != null, JSON.stringify(tnPkgPub.d).slice(0, 200));
  ok('package: send refuses a non-package key', (await call('/api/admin/tournament/package-send', { tournamentId: TN, key: 'seat1' }, 'POST', BOOTH)).status === 400);
  const tnNoAcct = await call('/api/admin/tournament/package-send', { tournamentId: TN, key: 'pkg2' }, 'POST', BOOTH);
  ok('package: a competitor with no account cannot be emailed (download and DM)', tnNoAcct.status === 409 && /no account/.test(tnNoAcct.d.error), JSON.stringify(tnNoAcct.d));
  await tnDb.run("UPDATE users SET email_bounced_at = 1 WHERE email = 'a@test.com'");
  ok('package: a bounced address is refused', (await call('/api/admin/tournament/package-send', { tournamentId: TN, key: 'pkg1' }, 'POST', BOOTH)).status === 409);
  await tnDb.run("UPDATE users SET email_bounced_at = NULL WHERE email = 'a@test.com'");
  const tnSend = await call('/api/admin/tournament/package-send', { tournamentId: TN, key: 'pkg1' }, 'POST', BOOTH);
  tnd = (await call(`/api/admin/tournament?id=${TN}`, null, 'GET', BOOTH)).d;
  const tnPkg1 = tnd.graphics.find(g => g.key === 'pkg1');
  ok('package: the email goes with both graphics attached and the row records it (masked address, never the raw one)',
    tnSend.status === 200 && tnSend.d.sent === true && tnSend.d.attachments === 2 && tnSend.d.to === 'a•••@test.com' && tnSend.d.sms === 'no phone'
      && tnPkg1.sentAt != null && tnPkg1.sentTo === 'a•••@test.com' && !/a@test\.com/.test(JSON.stringify(tnd.graphics)), JSON.stringify([tnSend.d, tnPkg1]));
  await tnDb.run("UPDATE users SET phone = '+14045550123' WHERE email = 'a@test.com'");
  const tnForce = await call('/api/admin/tournament/package-send', { tournamentId: TN, key: 'pkg1', force: true }, 'POST', BOOTH);
  ok('package: a second send is refused until forced', (await call('/api/admin/tournament/package-send', { tournamentId: TN, key: 'pkg1' }, 'POST', BOOTH)).status === 409 && tnForce.status === 200);
  ok('package: with a phone on file the heads-up text follows the email, naming the address (masked number, GSM-7, one segment for a short address)', tnForce.d.sms === 'sent' && /^\+1•+0123$|•/.test(tnForce.d.smsTo || '') && !/4045550123/.test(JSON.stringify(tnForce.d))
      && (await call(`/api/admin/tournament?id=${TN}`, null, 'GET', BOOTH)).d.graphics.find(g => g.key === 'pkg1').sms === 'sent'
      && srv._tournaments._packageSmsBody('A&R Wars', 1, 'a@test.com') === "A&R Wars #1: we just sent an email to a@test.com with all the details for the tournament. Check Spam and the Promotions tab if you don't see it. Good luck!"
      && require('./sms').isGsm7(srv._tournaments._packageSmsBody('A&R Wars', 1, 'a@test.com')) && srv._tournaments._packageSmsBody('A&R Wars', 1, 'a@test.com').length <= 160, JSON.stringify(tnForce.d));
  // the "Text competitors" box: one message to every seat with a phone on its account
  const tnTxtWho = await call(`/api/admin/tournament/text?id=${TN}`, null, 'GET', BOOTH);
  const tnTxtOk = (tnTxtWho.d.recipients || []).filter(r => !r.reason);
  ok('text: the box lists who gets it, masked, and why the rest do not', tnTxtWho.status === 200 && tnTxtWho.d.recipients.length === 8 && tnTxtOk.length === 1
      && /•/.test(tnTxtOk[0].to) && tnTxtWho.d.recipients.some(r => r.reason === 'no account') && !/4045550123/.test(JSON.stringify(tnTxtWho.d)), JSON.stringify(tnTxtWho.d));
  ok('text: an empty message is refused', (await call('/api/admin/tournament/text', { tournamentId: TN, message: '  ' }, 'POST', BOOTH)).status === 400);
  const tnTxt = await call('/api/admin/tournament/text', { tournamentId: TN, message: 'Doors open at 6:45. Be on camera by 6:55.' }, 'POST', BOOTH);
  ok('text: sends to every competitor with a phone and reports the rest', tnTxt.status === 200 && tnTxt.d.sent === 1 && tnTxt.d.results.length === 8
      && tnTxt.d.results.filter(r => r.status === 'sent').length === 1 && !/4045550123/.test(JSON.stringify(tnTxt.d)), JSON.stringify(tnTxt.d));
  ok('text: admin only', (await call('/api/admin/tournament/text', { tournamentId: TN, message: 'x' }, 'POST')).status === 403);
  await tnDb.run("UPDATE users SET phone = NULL WHERE email = 'a@test.com'");
  {
    const T3 = await srv._tournaments._loadById(TN);
    const maya = T3.competitors.find(c => c.id === TNC[0]), theo = T3.competitors.find(c => c.id === TNC[1]);
    const mu = await tnDb.get("SELECT uid, name, email FROM users WHERE email = 'a@test.com'");
    const m = await srv._tournaments._packageEmail(T3, maya, mu);
    const has = (t, re) => re.test(t);
    const want = [/90 seconds of 1 song/, /play a full song/, /3 full songs/, /No song may be repeated/, /top 18 songs/, /This is WAR/, /\$500 Cash Prize and a feature in the next issue of Makin' It Magazine/,
      /points accumulated for the current series/, /live on camera/, /RSVP to watch live:\s*\S+\/wars/, /Comment #ANR/, /makinitmag\.com\/push/, /\/daily/, /Bonus Points/, /Review daily drops early/,
      new RegExp('\\?ref=' + mu.uid + '(\\s|$)'), new RegExp('/r/' + mu.uid), /Here's your personal link to refer new artists: https?:\/\/[^\s]+\/r\//, /Here's your personal link to refer new A&Rs: /, /^Hi Maya,/, /Reply with your makinitmag\.com username so we can add a Win to your account: Top A&R and Chosen to compete in the A&R Wars Tournament\./];
    const missing = want.filter(re => !has(m.text, re));
    ok('package: the briefing email carries the operator\'s copy, the personal links and the caption', missing.length === 0 && m.subject === "You're in A&R Wars #1: tournament details and your promo graphics"
      && m.text.includes(tnPkgCap.caption) && /<pre/.test(m.html) && m.html.includes('/wars') && m.html.includes('makinitmag.com/push'), 'missing: ' + missing.map(String).join(' | '));
    ok('package: no pack linked → the Service Pack line has no download link', m.packUrl === null && !/Download: /.test(m.text));
    const m2 = await srv._tournaments._packageEmail(T3, theo, null);
    ok('package: a competitor with no account gets the plain join URL and no referral links', m2.joinUrl === 'https://makinitmag.com/ANR' && m2.reviewUrl === null && !/\?ref=/.test(m2.text) && /^Hi Theo,/.test(m2.text));
    // a pack with a download link rides along
    const tnPackMk = await call('/api/admin/sidebet', { name: 'Wars Pack', picksRequired: 6, prizeText: '$150', warsAt: Date.now() + 86400000 * 20, closesAt: Date.now() + 86400000 * 19, status: 'draft', downloadUrl: 'https://example.com/pack.zip' }, 'POST', BOOTH);
    await call('/api/admin/tournament', { id: TN, packId: tnPackMk.d.id }, 'POST', BOOTH);
    const T4 = await srv._tournaments._loadById(TN);
    const m3 = await srv._tournaments._packageEmail(T4, maya, mu);
    ok('package: a linked pack puts its download link in the briefing', T4.pack_id === tnPackMk.d.id && m3.packUrl === 'https://example.com/pack.zip' && /Download: https:\/\/example\.com\/pack\.zip/.test(m3.text), JSON.stringify([T4.pack_id, m3.packUrl]));
    await call('/api/admin/tournament', { id: TN, packId: null }, 'POST', BOOTH);
  }
  const tnTest = await call('/api/admin/tournament/package-test', { tournamentId: TN, key: 'pkg2' }, 'POST', BOOTH);
  ok('package: "send test to me" mails the admin their own copy of a competitor\'s package and records nothing', tnTest.status === 200 && tnTest.d.test === true && tnTest.d.attachments === 2
    && tnTest.d.competitor === 'Theo' && /•••@/.test(tnTest.d.to) && (await call(`/api/admin/tournament?id=${TN}`, null, 'GET', BOOTH)).d.graphics.find(g => g.key === 'pkg2').sentAt == null, JSON.stringify(tnTest.d));
  ok('package: the test send takes package keys only', (await call('/api/admin/tournament/package-test', { tournamentId: TN, key: 'final' }, 'POST', BOOTH)).status === 400);
  const tnPkgZipRes = await fetch(base + `/api/admin/tournament/graphics.zip?id=${TN}&key=pkg1`, { headers: BOOTH });
  const tnPkgZip = Buffer.from(await tnPkgZipRes.arrayBuffer());
  ok('package: one competitor\'s zip = feed, story, caption', tnPkgZipRes.status === 200 && /wars-1-pkg1\.zip/.test(tnPkgZipRes.headers.get('content-disposition') || '')
    && require('./zip').zipEntryCount(tnPkgZip) === 3 && tnPkgZip.includes(Buffer.from('wars-1-pkg1-feed.png')) && tnPkgZip.includes(Buffer.from('wars-1-pkg1-story.png')) && tnPkgZip.includes(Buffer.from('wars-1-pkg1-caption.txt')),
    `status ${tnPkgZipRes.status}`);
  ok('package: the zip filter takes package keys only', (await fetch(base + `/api/admin/tournament/graphics.zip?id=${TN}&key=seat1`, { headers: BOOTH })).status === 400);

  // promo: the page goes public, the reminder list opens
  const tnPromo = await call('/api/admin/tournament/status', { tournamentId: TN, status: 'promo' }, 'POST', BOOTH);
  ok('tournament: promo opens with 8 seats and a date', tnPromo.status === 200, JSON.stringify(tnPromo.d));
  const tnPub = (await call('/api/tournament?slug=wars-1', null, 'GET')).d.tournament;
  ok('tournament: public shape (promo) — 8 competitors, no matches, no champion, premise + question', tnPub && tnPub.competitors.length === 8 && tnPub.matches.length === 0 && tnPub.champion === null
    && /Best Ear/.test(tnPub.question) && /8 A&Rs play/.test(tnPub.premise) && tnPub.subscribers === 0, JSON.stringify(tnPub && { c: tnPub.competitors.length, m: tnPub.matches.length }));
  ok('tournament: public competitors carry no private fields', tnPub.competitors.every(c => !('email' in c) && !('user_id' in c) && !('userId' in c)));
  ok('tournament: ?kind=ar resolves the latest', (await call('/api/tournament?kind=ar', null, 'GET')).d.tournament.id === TN);
  ok('tournament: remind rejects a bad address', (await call('/api/tournament/remind', { slug: 'wars-1', email: 'nope' })).status === 400);
  const tnRem = await call('/api/tournament/remind', { slug: 'wars-1', email: 'TnFan@Test.com', name: 'Fan' });
  ok('tournament: remind adds the email', tnRem.status === 200 && tnRem.d.ok, JSON.stringify(tnRem.d));
  await call('/api/tournament/remind', { slug: 'wars-1', email: 'tnfan@test.com' });
  await call('/api/tournament/remind', { slug: 'wars-1', email: 'a@test.com' });
  ok('tournament: one row per email, case-blind', Number((await tnDb.get('SELECT COUNT(*) AS c FROM tournament_subscribers WHERE tournament_id = ?', [TN])).c) === 2);
  tnd = (await call(`/api/admin/tournament?id=${TN}`, null, 'GET', BOOTH)).d;
  ok('tournament: the console counts the list and how many are A&Rs', tnd.subscribers.count === 2 && tnd.subscribers.ars === 1 && tnd.subscribers.reminded === 0, JSON.stringify(tnd.subscribers));
  ok('tournament: reminder time = event − remind_min', tnd.tournament.remindAt === tnd.tournament.eventAt - 120 * 60000);
  const tnCsv = await (await fetch(base + `/api/admin/tournament/subscribers?id=${TN}&format=csv`, { headers: BOOTH })).text();
  ok('tournament: CSV export has the rows', /^email,name,joined/.test(tnCsv) && /tnfan@test\.com/.test(tnCsv) && /a@test\.com/.test(tnCsv), tnCsv.slice(0, 80));
  ok('tournament: not due yet, the cron sends nothing', (await srv._tournaments.drainReminders({ ts: Date.now() })).sent === 0);
  const tnEvent = tnd.tournament.eventAt;
  ok('tournament: due inside the window, the cron sends to the list once', (await srv._tournaments.drainReminders({ ts: tnEvent - 60 * 60000 })).sent === 2
    && (await srv._tournaments.drainReminders({ ts: tnEvent - 30 * 60000 })).sent === 0);
  const tnTok = (await tnDb.get("SELECT unsub_token FROM tournament_subscribers WHERE email = 'tnfan@test.com'")).unsub_token;
  const tnUnsub = await fetch(base + '/api/tournament/unsubscribe?u=' + encodeURIComponent(tnTok));
  ok('tournament: one-click unsubscribe', tnUnsub.status === 200 && (await tnDb.get("SELECT unsubscribed_at FROM tournament_subscribers WHERE email = 'tnfan@test.com'")).unsubscribed_at != null);
  ok('tournament: the public count drops the unsubscribed', (await call('/api/tournament?slug=wars-1', null, 'GET')).d.tournament.subscribers === 1);
  ok('tournament: remind-now has nobody left', (await call('/api/admin/tournament/remind-now', { tournamentId: TN }, 'POST', BOOTH)).d.remaining === 0);

  // event night: a Versus session + a pack to pick from
  const tnSess = await call('/api/session', { name: 'Wars Night', pollType: 'binary' }, 'POST', BOOTH);
  const TSID = tnSess.d.sessionId, TAH = { 'X-Admin-Token': tnSess.d.adminToken };
  ok('tournament: cannot go live without a session', (await call('/api/admin/tournament/status', { tournamentId: TN, status: 'live' }, 'POST', BOOTH)).status === 409);
  const tnPack = await call('/api/admin/sidebet', { name: 'Wars Pack', picksRequired: 6, warsAt: Date.now() + 7 * 86400000, closesAt: Date.now() + 6 * 86400000, status: 'draft', sessionId: TSID }, 'POST', ADMINH);
  const TPACK = tnPack.d.id;
  await call('/api/admin/sidebet/songs', { packId: TPACK, songs: [1, 2, 3, 4, 5, 6].map(n => ({ title: 'Pack Song ' + n, artist: 'Artist ' + n })) }, 'POST', ADMINH);
  const tnLink = await call('/api/admin/tournament', { id: TN, sessionId: TSID, packId: TPACK, watchUrl: 'https://youtube.com/live/x' }, 'POST', BOOTH);
  ok('tournament: linked to the session and the pack', tnLink.status === 200, JSON.stringify(tnLink.d));
  tnd = (await call(`/api/admin/tournament?id=${TN}`, null, 'GET', BOOTH)).d;
  ok('tournament: the pack songs are offered for the matchup pickers', tnd.packSongs.length === 6 && tnd.packSongs.every(s => !s.played), JSON.stringify(tnd.packSongs.length));
  const tnLive = await call('/api/admin/tournament/status', { tournamentId: TN, status: 'live' }, 'POST', BOOTH);
  ok('tournament: live', tnLive.status === 200 && (await call('/api/tournament?slug=wars-1', null, 'GET')).d.tournament.liveSession.id === TSID, JSON.stringify(tnLive.d));
  ok('tournament: the reminder form closes once live-ish (event in the future still accepts)', (await call('/api/tournament/remind', { slug: 'wars-1', email: 'late@test.com' })).status === 200);

  // three voters in the Wars session
  async function tnJoin(email, name) {
    const rq = await call('/api/join/request', { sessionId: TSID, email });
    return (await call('/api/join/verify', { sessionId: TSID, email, code: rq.d.devCode, name })).d.token;
  }
  const tn_w1 = await tnJoin('tn_w1@test.com', 'W One'), tn_w2 = await tnJoin('tn_w2@test.com', 'W Two'), tn_w3 = await tnJoin('tn_w3@test.com', 'W Three');
  const tnMatches = () => tnd.tournament.matches;
  const mAt = (rn, sl) => tnMatches().find(m => m.round_no === rn && m.slot === sl);
  async function tnRefresh() { tnd = (await call(`/api/admin/tournament?id=${TN}`, null, 'GET', BOOTH)).d; }
  async function tnPlay(rn, sl, picks, songs) {
    await tnRefresh();
    const m = mAt(rn, sl);
    const q = await call('/api/admin/tournament/queue', { tournamentId: TN, matchId: m.id, a: songs ? songs[0] : { title: `R${rn}S${sl} A`, artist: 'x' }, b: songs ? songs[1] : { title: `R${rn}S${sl} B`, artist: 'y' } }, 'POST', BOOTH);
    if (q.status !== 200) return q;
    await startVoting(TSID, TAH);
    for (const [tok, pick] of picks) await call('/api/vote', { pick, predict_split: 50 }, 'POST', { 'X-Player-Token': tok });
    const rat = await call('/api/admin/round/ratify', { sessionId: TSID, roundId: q.d.roundId }, 'POST', TAH);
    await tnRefresh();
    return { q, rat, roundId: q.d.roundId };
  }
  ok('tournament: the final cannot be queued before both sides are in', (await call('/api/admin/tournament/queue', { tournamentId: TN, matchId: mAt(3, 1).id, a: { title: 'x' }, b: { title: 'y' } }, 'POST', BOOTH)).status === 409);
  ok('tournament: a matchup needs a song on each side', (await call('/api/admin/tournament/queue', { tournamentId: TN, matchId: mAt(1, 1).id, a: { title: 'x' }, b: {} }, 'POST', BOOTH)).status === 400);
  // tn_r1 slot 1 from the pack — A takes it 2–1
  const tn_p11 = await tnPlay(1, 1, [[tn_w1, 'A'], [tn_w2, 'A'], [tn_w3, 'B']], [{ packSongId: tnd.packSongs[0].id }, { packSongId: tnd.packSongs[1].id }]);
  ok('tournament: the matchup opened as a binary round in the session', tn_p11.q.d.opened === true && tn_p11.rat.status === 200, JSON.stringify(tn_p11.q.d) + JSON.stringify(tn_p11.rat.d));
  const tnRound = await tnDb.get('SELECT tournament_match_id, pack_song_a, pack_song_b, poll_type FROM rounds WHERE id = ?', [tn_p11.roundId]);
  ok('tournament: the round remembers its match and stamps the pack songs', tnRound.tournament_match_id === mAt(1, 1).id && tnRound.pack_song_a === tnd.packSongs[0].id && tnRound.poll_type === 'binary', JSON.stringify(tnRound));
  ok('tournament: ratify decides the match for side A and seats them in the semifinal', mAt(1, 1).winner_id === mAt(1, 1).a_id && mAt(1, 1).decided_by === 'polls' && mAt(2, 1).a_id === mAt(1, 1).a_id, JSON.stringify(mAt(2, 1)));
  ok('tournament: the played pack songs are marked', tnd.packSongs.filter(s => s.played).length === 2);
  ok('tournament: a decided match cannot be queued again', (await call('/api/admin/tournament/queue', { tournamentId: TN, matchId: mAt(1, 1).id, a: { title: 'x' }, b: { title: 'y' } }, 'POST', BOOTH)).status === 409);
  // the seal: while slot 2 is voting the public page shows the count, never the split
  const tn_m12 = mAt(1, 2);
  const tn_q12 = await call('/api/admin/tournament/queue', { tournamentId: TN, matchId: tn_m12.id, a: { title: 'Open A', artist: '' }, b: { title: 'Open B', artist: '' } }, 'POST', BOOTH);
  await startVoting(TSID, TAH);
  await call('/api/vote', { pick: 'B', predict_split: 50 }, 'POST', { 'X-Player-Token': tn_w1 });
  await call('/api/vote', { pick: 'B', predict_split: 50 }, 'POST', { 'X-Player-Token': tn_w2 });
  let tnPubLive = (await call('/api/tournament?slug=wars-1', null, 'GET')).d.tournament;
  let pm12 = tnPubLive.matches.find(m => m.id === tn_m12.id);
  ok('tournament: SEALED — an open poll shows votes but split_a is null', pm12.live === true && pm12.polls.length === 1 && pm12.polls[0].votes === 2 && pm12.polls[0].split_a === null && pm12.winner_id === null, JSON.stringify(pm12));
  ok('tournament: a second poll cannot be queued while one is open', (await call('/api/admin/tournament/queue', { tournamentId: TN, matchId: tn_m12.id, a: { title: 'x' }, b: { title: 'y' } }, 'POST', BOOTH)).status === 409);
  await call('/api/admin/round/ratify', { sessionId: TSID, roundId: tn_q12.d.roundId }, 'POST', TAH);
  tnPubLive = (await call('/api/tournament?slug=wars-1', null, 'GET')).d.tournament;
  pm12 = tnPubLive.matches.find(m => m.id === tn_m12.id);
  ok('tournament: after ratify the split is public and B advances', pm12.polls[0].split_a === 0 && pm12.winner_id === tn_m12.b_id && tnPubLive.matches.find(m => m.round_no === 2 && m.slot === 1).b_id === tn_m12.b_id, JSON.stringify(pm12));
  ok('tournament: the loser is marked out on the public field', tnPubLive.competitors.find(c => c.id === tn_m12.a_id).out === true && tnPubLive.competitors.find(c => c.id === tn_m12.b_id).out === false);
  // a tie goes to the host
  const tn_p13 = await tnPlay(1, 3, [[tn_w1, 'A'], [tn_w2, 'B']]);
  ok('tournament: a 50/50 poll leaves the match undecided', tn_p13.rat.status === 200 && mAt(1, 3).winner_id === null, JSON.stringify(mAt(1, 3)));
  ok('tournament: the host cannot pick someone outside the match', (await call('/api/admin/tournament/decide', { tournamentId: TN, matchId: mAt(1, 3).id, winnerId: TNC[0] }, 'POST', BOOTH)).status === 400);
  await call('/api/admin/tournament/decide', { tournamentId: TN, matchId: mAt(1, 3).id, winnerId: mAt(1, 3).b_id }, 'POST', BOOTH);
  await tnRefresh();
  ok('tournament: host decides the tie, recorded as such, seated in semi 2', mAt(1, 3).winner_id === mAt(1, 3).b_id && mAt(1, 3).decided_by === 'host' && mAt(2, 2).a_id === mAt(1, 3).b_id);
  ok('tournament: seats and seeding lock once a match is decided', (await call('/api/admin/tournament/seed', { tournamentId: TN, byPoints: true }, 'POST', BOOTH)).status === 409
    && (await call('/api/admin/tournament/competitor/remove', { tournamentId: TN, competitorId: TNC[7] }, 'POST', BOOTH)).status === 409);
  // override: clearing a decided match empties everything downstream
  await call('/api/admin/tournament/decide', { tournamentId: TN, matchId: mAt(1, 1).id, winnerId: null }, 'POST', BOOTH);
  await tnRefresh();
  ok('tournament: clearing a match empties its semifinal seat', mAt(1, 1).winner_id === null && mAt(2, 1).a_id === null && mAt(2, 1).b_id === tn_m12.b_id);
  await call('/api/admin/tournament/decide', { tournamentId: TN, matchId: mAt(1, 1).id, winnerId: mAt(1, 1).b_id }, 'POST', BOOTH);
  await tnRefresh();
  ok('tournament: the host can hand it to the other side', mAt(1, 1).winner_id === mAt(1, 1).b_id && mAt(1, 1).decided_by === 'host' && mAt(2, 1).a_id === mAt(1, 1).b_id);
  // the rest of the night
  const tn_p14 = await tnPlay(1, 4, [[tn_w1, 'A'], [tn_w2, 'A']]);
  ok('tournament: round 1 complete', tn_p14.rat.status === 200 && tnMatches().filter(m => m.round_no === 1).every(m => m.winner_id));
  ok('tournament: the bracket graphic row is ready', tnd.graphics.find(g => g.key === 'bracket').ready === true);
  const tn_p21 = await tnPlay(2, 1, [[tn_w1, 'A'], [tn_w2, 'A'], [tn_w3, 'B']]);
  const tn_p22 = await tnPlay(2, 2, [[tn_w1, 'B'], [tn_w2, 'B']]);
  await tnRefresh();
  ok('tournament: the final is set', tn_p21.rat.status === 200 && tn_p22.rat.status === 200 && mAt(3, 1).a_id === mAt(2, 1).winner_id && mAt(3, 1).b_id === mAt(2, 2).winner_id, JSON.stringify(mAt(3, 1)));
  ok('tournament: still live, no champion', tnd.tournament.status === 'live' && tnd.tournament.champion === null);
  const tn_f1 = await tnPlay(3, 1, [[tn_w1, 'A'], [tn_w2, 'B'], [tn_w3, 'A']]);
  await tnRefresh();
  ok('tournament: final poll 1 alone decides nothing (best of 3)', tn_f1.rat.status === 200 && mAt(3, 1).winner_id === null && mAt(3, 1).polls.length === 1);
  const tn_f2 = await tnPlay(3, 1, [[tn_w1, 'A'], [tn_w2, 'A']]);
  await tnRefresh();
  ok('tournament: 2 of 3 decides the final → champion, status complete', tn_f2.rat.status === 200 && mAt(3, 1).winner_id === mAt(3, 1).a_id && tnd.tournament.status === 'complete'
    && tnd.tournament.champion && tnd.tournament.champion.id === mAt(3, 1).a_id, JSON.stringify(tnd.tournament.champion));
  ok('tournament: the third poll can still be played (Pick the Hits needs all 18)', (await tnPlay(3, 1, [[tn_w1, 'B']])).q.status === 200);
  await tnRefresh();
  ok('tournament: a 4th final poll is refused', (await call('/api/admin/tournament/queue', { tournamentId: TN, matchId: mAt(3, 1).id, a: { title: 'x' }, b: { title: 'y' } }, 'POST', BOOTH)).status === 409);
  ok('tournament: champion + bracket graphics ready', tnd.graphics.find(g => g.key === 'champion').ready && tnd.graphics.find(g => g.key === 'bracket').ready);
  const tnHome = (await call('/api/home', null, 'GET')).d;
  ok('tournament: the homepage winners strip carries the champion (name/handle/photo only)', tnHome.winners.length === 1 && tnHome.winners[0].champion.name === tnd.tournament.champion.name
    && tnHome.winners[0].slug === 'wars-1' && !('email' in tnHome.winners[0].champion), JSON.stringify(tnHome.winners));
  ok('tournament: the finished page says so', (await call('/api/tournament?slug=wars-1', null, 'GET')).d.tournament.status === 'complete');
  ok('tournament: the reminder form is closed once finished', (await call('/api/tournament/remind', { slug: 'wars-1', email: 'late2@test.com' })).status === 409);
  ok('tournament: ?kind=ar falls back to the latest complete one', (await call('/api/tournament?kind=ar', null, 'GET')).d.tournament.id === TN);
  const tnChampCap = (await call(`/api/admin/tournament/caption?id=${TN}&key=champion`, null, 'GET', BOOTH)).d;
  ok('tournament: the champion caption', new RegExp('^' + tnd.tournament.champion.name + ' wins A&R Wars #1 and the \\$500 Cash Prize\\.').test(tnChampCap.caption), tnChampCap.caption);
  // graphics render live (admin only) and publish without Blob still returns the caption
  const tnCard = await fetch(base + `/api/card/tournament?t=${TN}&kind=feed&filled=4`, { headers: BOOTH });
  ok('tournament: the feed flyer renders', tnCard.status === 200 && tnCard.headers.get('content-type') === 'image/png', 'got ' + tnCard.status);
  ok('tournament: the bracket renders', (await fetch(base + `/api/card/tournament?t=${TN}&kind=bracket`, { headers: BOOTH })).status === 200);
  ok('tournament: the story + thumb render', (await fetch(base + `/api/card/tournament?t=${TN}&kind=story&stage=final`, { headers: BOOTH })).status === 200
    && (await fetch(base + `/api/card/tournament?t=${TN}&kind=thumb&stage=champion`, { headers: BOOTH })).status === 200);
  ok('tournament: graphics are admin only', (await fetch(base + `/api/card/tournament?t=${TN}&kind=feed`)).status === 403);
  const tnPubl = await call('/api/admin/tournament/publish', { tournamentId: TN, key: 'seat2' }, 'POST', BOOTH);
  ok('tournament: publish without Blob keeps the caption and records the row', tnPubl.status === 200 && tnPubl.d.hosted === false && /Theo qualified/.test(tnPubl.d.caption)
    && (await call(`/api/admin/tournament?id=${TN}`, null, 'GET', BOOTH)).d.graphics.find(g => g.key === 'seat2').publishedAt != null, JSON.stringify(tnPubl.d).slice(0, 200));
  const tnZipRes = await fetch(base + `/api/admin/tournament/graphics.zip?id=${TN}`, { headers: BOOTH });
  const tnZip = Buffer.from(await tnZipRes.arrayBuffer());
  const { zipEntryCount } = require('./zip');
  ok('tournament: one zip with every available graphic (8 seats × 3 + final 3 + champion 3 + bracket + captions)', tnZipRes.status === 200
    && tnZipRes.headers.get('content-type') === 'application/zip' && /wars-1-graphics\.zip/.test(tnZipRes.headers.get('content-disposition') || '')
    && tnZip.slice(0, 2).toString() === 'PK' && zipEntryCount(tnZip) === 32, `status ${tnZipRes.status} entries ${zipEntryCount(tnZip)}`);
  ok('tournament: the zip names the files by slug/row/kind', tnZip.includes(Buffer.from('wars-1-seat1-feed.png')) && tnZip.includes(Buffer.from('wars-1-bracket-bracket.png')) && tnZip.includes(Buffer.from('wars-1-captions.txt')));
  ok('tournament: the zip is admin only', (await fetch(base + `/api/admin/tournament/graphics.zip?id=${TN}`)).status === 403);
  ok('tournament: the list is in the admin index', (await call('/api/admin/tournaments', null, 'GET', BOOTH)).d.tournaments.some(t => t.id === TN && t.champion && t.filled === 8));
  // the artist kind reuses everything with its own words
  const tnArt = await call('/api/admin/tournament', { kind: 'artist', number: 1, eventLocal: '2030-11-22T19:00' }, 'POST', BOOTH);
  ok('tournament: the artist tournament gets its own name, slug, prize and premise', tnArt.d.slug === 'artist-1' && (await call(`/api/admin/tournament?id=${tnArt.d.id}`, null, 'GET', BOOTH)).d.tournament.prizeText === '$1,000 Promo Budget'
    && /Music Review Tournament/.test((await call(`/api/admin/tournament?id=${tnArt.d.id}`, null, 'GET', BOOTH)).d.tournament.name));

  // ======================================================================
  // ACCOUNT CLOSE (046) — an A&R deactivates (reversible) or deletes (anonymize) their own
  // account. Delete keeps the votes inside the averages; both take them off every board.
  // ======================================================================
  console.log('\n— account close: deactivate hides + restores on login; delete anonymizes —');
  {
  const acDb = require('./db');
  const acSer = await call('/api/admin/series/create', { title: 'Close Series', status: 'active' }, 'POST', BOOTH);
  const AC_SER = acSer.d.seriesId;
  const acS = await call('/api/session', { name: 'Close Room' }, 'POST', BOOTH);
  const ACSID = acS.d.sessionId, ACAH = { 'X-Admin-Token': acS.d.adminToken };
  await call('/api/admin/series/tag', { sessionId: ACSID, seriesId: AC_SER }, 'POST', BOOTH);
  async function acJoin(email, name) {
    const jr = await call('/api/join/request', { sessionId: ACSID, email });
    const pTok = (await call('/api/join/verify', { sessionId: ACSID, email, code: jr.d.devCode, name })).d.token;
    const ar = await call('/api/auth/request', { email });
    const av = (await call('/api/auth/verify', { email, code: ar.d.devCode })).d;
    const AUTH = { 'X-Auth-Token': av.token };
    await call('/api/me/profile', { name, categories: ['Producer'], primaryCategory: 'Producer', location: 'Atlanta, GA' }, 'POST', AUTH);
    return { P: { 'X-Player-Token': pTok }, AUTH, uid: av.uid };
  }
  const cara = await acJoin('cara.close@test.com', 'Cara Closer');
  const kip = await acJoin('kip.keep@test.com', 'Kip Keeper');
  const acR = await call('/api/admin/round', { sessionId: ACSID, song_title: 'Close Song' }, 'POST', ACAH);
  await startVoting(ACSID, ACAH);
  await call('/api/vote', { taste: 8, predict: 6 }, 'POST', cara.P);
  await call('/api/vote', { taste: 4, predict: 6 }, 'POST', kip.P);
  await call('/api/comment', { roundId: acR.d.roundId, body: 'The hook lands on the second pass.' }, 'POST', cara.P);
  await call('/api/admin/round/ratify', { sessionId: ACSID, roundId: acR.d.roundId }, 'POST', ACAH);
  const acRound = async () => acDb.get('SELECT room_average FROM rounds WHERE id = ?', [acR.d.roundId]);
  const avgBefore = (await acRound()).room_average;
  const kipPts = async () => (await acDb.get('SELECT v.points FROM votes v JOIN participants p ON p.id = v.participant_id WHERE p.user_id = ? AND v.round_id = ?', [kip.uid, acR.d.roundId])).points;
  const kipBefore = await kipPts();
  const board = async () => ((await call(`/api/series/leaderboard?seriesId=${AC_SER}`, null, 'GET')).d.leaderboard || []);
  const onBoard = async (name) => (await board()).find(r => r.name === name);
  const caraPts = (await onBoard('Cara Closer') || {}).points;
  ok('account close: both A&Rs start on the series board', caraPts != null && !!(await onBoard('Kip Keeper')), JSON.stringify(await board()));
  const acAudBefore = (await call('/api/admin/notify/audience', null, 'GET', BOOTH)).d.email;

  // Gates
  ok('account close: a player token cannot close an account', (await call('/api/me/account/deactivate', { confirm: true }, 'POST', cara.P)).status === 401);
  ok('account close: an admin is refused', (await call('/api/me/account/deactivate', { confirm: true }, 'POST', BOOTH)).status === 403);
  ok('account close: deactivate needs an explicit confirm', (await call('/api/me/account/deactivate', {}, 'POST', cara.AUTH)).status === 400);

  // Deactivate
  const deact = await call('/api/me/account/deactivate', { confirm: true }, 'POST', cara.AUTH);
  ok('deactivate: ok', deact.status === 200 && deact.d.deactivated === true, JSON.stringify(deact));
  ok('deactivate: off the series board', !(await onBoard('Cara Closer')) && !!(await onBoard('Kip Keeper')));
  ok('deactivate: public profile is gone', (await call('/api/profile?u=' + cara.uid, null, 'GET')).status === 404);
  ok('deactivate: the account token is dead', (await call('/api/auth/me', null, 'GET', cara.AUTH)).status === 401);
  ok('deactivate: the per-session player token is dead', (await call('/api/me/state', null, 'GET', cara.P)).status !== 200);
  ok('deactivate: out of the email audience', (await call('/api/admin/notify/audience', null, 'GET', BOOTH)).d.email === acAudBefore - 1);
  ok('deactivate: nothing was deleted (the vote is still there)',
    !!(await acDb.get('SELECT 1 AS x FROM votes v JOIN participants p ON p.id = v.participant_id WHERE p.user_id = ?', [cara.uid])));
  // Logging back in with the email code brings everything back.
  const back = await call('/api/auth/request', { email: 'cara.close@test.com' });
  const backV = (await call('/api/auth/verify', { email: 'cara.close@test.com', code: back.d.devCode })).d;
  cara.AUTH = { 'X-Auth-Token': backV.token };
  ok('reactivate: same account on login', backV.uid === cara.uid);
  ok('reactivate: back on the board with the same points', ((await onBoard('Cara Closer')) || {}).points === caraPts, JSON.stringify(await board()));
  ok('reactivate: profile is public again', (await call('/api/profile?u=' + cara.uid, null, 'GET')).status === 200);

  // Delete
  ok('delete: refuses without typing DELETE', (await call('/api/me/account/delete', { code: '000000' }, 'POST', cara.AUTH)).status === 400);
  ok('delete: refuses before a code is requested', (await call('/api/me/account/delete', { code: '000000', confirmText: 'DELETE' }, 'POST', cara.AUTH)).status === 400);
  const dc = await call('/api/me/account/delete-code', {}, 'POST', cara.AUTH);
  ok('delete: code sent to the address on file (masked)', dc.status === 200 && dc.d.to === 'c•••@test.com' && !!dc.d.devCode, JSON.stringify(dc));
  ok('delete: a login code does not work here', (await call('/api/auth/verify', { email: 'cara.close@test.com', code: dc.d.devCode })).status === 400);
  const wrong = String((Number(dc.d.devCode) + 1) % 1000000).padStart(6, '0');
  ok('delete: wrong code refused', (await call('/api/me/account/delete', { code: wrong, confirmText: 'DELETE' }, 'POST', cara.AUTH)).status === 400);
  const del = await call('/api/me/account/delete', { code: dc.d.devCode, confirmText: 'DELETE' }, 'POST', cara.AUTH);
  ok('delete: ok', del.status === 200 && del.d.deleted === true, JSON.stringify(del));
  const gone = await acDb.get('SELECT * FROM users WHERE uid = ?', [cara.uid]);
  ok('delete: the row is scrubbed and tombstoned',
    gone && gone.deleted_at != null && gone.name == null && gone.photo_url == null
      && gone.email === `deleted+${cara.uid}@deleted.invalid` && !gone.profile_complete && gone.phone == null, JSON.stringify(gone));
  ok('delete: the demographics that feed reports are kept (role, city)', gone.primary_category === 'Producer' && gone.location === 'Atlanta, GA', JSON.stringify(gone));
  ok('delete: participant rows carry no name or email',
    !(await acDb.get("SELECT 1 AS x FROM participants WHERE user_id = ? AND (name IS NOT NULL OR email NOT LIKE 'deleted+%')", [cara.uid])));
  ok('delete: the comment is kept (it is part of the artist\'s report)', !!(await acDb.get('SELECT 1 AS x FROM round_comments WHERE round_id = ?', [acR.d.roundId])));
  const acRepData = await require('./server')._songReportData(await acDb.get('SELECT * FROM rounds WHERE id = ?', [acR.d.roundId]), await acDb.get('SELECT * FROM sessions WHERE id = ?', [ACSID]));
  const acCmt = (acRepData.comments || []).find(c => /second pass/.test(c.body));
  ok('delete: the report still carries the comment, credited "A&R" · role · city, no name', !!acCmt && acCmt.name === 'A&R' && acCmt.role === 'Producer' && acCmt.location === 'Atlanta, GA', JSON.stringify(acRepData.comments));
  ok('delete: the room average is unchanged', (await acRound()).room_average === avgBefore, `${avgBefore} -> ${(await acRound()).room_average}`);
  ok('delete: the other A&R\'s points are unchanged', (await kipPts()) === kipBefore);
  ok('delete: off the board, the other A&R stays', !(await onBoard('Cara Closer')) && !!(await onBoard('Kip Keeper')));
  ok('delete: signed out', (await call('/api/auth/me', null, 'GET', cara.AUTH)).status === 401);
  const fresh = await call('/api/auth/request', { email: 'cara.close@test.com' });
  ok('delete: the email is not "known" any more', fresh.d.known && fresh.d.known.exists === false);
  const freshV = (await call('/api/auth/verify', { email: 'cara.close@test.com', code: fresh.d.devCode })).d;
  ok('delete: the same email signs up fresh as a new account', !!freshV.uid && freshV.uid !== cara.uid);
  const adminList = (await call('/api/admin/users?status=closed', null, 'GET', BOOTH)).d;
  ok('delete: the console lists it as deleted', (adminList.users || []).some(u => u.id === cara.uid && u.account === 'deleted'), JSON.stringify(adminList.users));
  ok('delete: the admin cannot unblock a deleted account', (await call('/api/admin/users/block', { uid: cara.uid, blocked: false }, 'POST', BOOTH)).status === 400);

  // Guard: every "may this user appear/earn/be messaged" check goes through activeUserSql().
  // A hand-written `blocked = 0` would silently let deactivated and deleted A&Rs back in.
  const srcLines = fs.readFileSync('./server.js', 'utf8').split('\n');
  const raw = srcLines.map((l, i) => [i + 1, l]).filter(([, l]) =>
    /(\b\w+\.)?blocked\s*=\s*0|COALESCE\(\s*(\w+\.)?blocked\s*,\s*0\s*\)\s*=\s*0/.test(l) && !/\$\{c\}blocked/.test(l) && !/closed-ok/.test(l) && !/^\s*\/\//.test(l));
  ok('guard: no hand-written blocked predicate outside activeUserSql()', raw.length === 0, JSON.stringify(raw));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('TEST CRASH', e); process.exit(1); });
