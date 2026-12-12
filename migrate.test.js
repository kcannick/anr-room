'use strict';
// Migration-runner tests. Verifies the versioned migration system:
//  - a fresh DB applies all migrations and records them
//  - re-running is a clean no-op (idempotent)
//  - a DB that already has the columns (hand-applied) doesn't error
//  - the _migrations table tracks what ran
// Uses an isolated SQLite file so it never touches dev/test data.

const fs = require('node:fs');
const TESTDB = './migtest.db';
function clean() { for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(TESTDB + s); } catch {} } }

let pass = 0, fail = 0;
function ok(label, cond, extra = '') { if (cond) { pass++; console.log(`  ✓ ${label}`); } else { fail++; console.log(`  ✗ ${label} ${extra}`); } }

async function freshDb() {
  clean();
  process.env.SQLITE_PATH = TESTDB;
  delete process.env.DATABASE_URL; // force SQLite
  delete require.cache[require.resolve('./db')];
  return require('./db');
}

(async () => {
  console.log('— migration runner —');

  // 1. Fresh DB applies migration 001.
  let db = await freshDb();
  await db.init();
  let applied = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('fresh DB applies 001', applied.includes('001_identity_layer'), JSON.stringify(applied));
  const ucols = (await db.all('PRAGMA table_info(users)', [])).map(c => c.name);
  ok('users.role created', ucols.includes('role'));
  ok('users.phone created', ucols.includes('phone'));
  ok('users.sms_marketing_consent created', ucols.includes('sms_marketing_consent'));
  const scols = (await db.all('PRAGMA table_info(sessions)', [])).map(c => c.name);
  ok('sessions.owner_uid created', scols.includes('owner_uid'));
  const exists = (await db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='auth_tokens'", [])).length;
  ok('auth_tokens table created', exists === 1);

  // 2. Re-running init is a clean no-op.
  await db.init();
  const count = (await db.all('SELECT id FROM _migrations', [])).length;
  const applied2 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('re-run is idempotent (001 present, not duplicated)', applied2.filter(x => x === '001_identity_layer').length === 1, 'ids=' + JSON.stringify(applied2));

  // 3. A DB that already has the columns (simulates a hand-patched production DB)
  //    must not error, and must still record the migration.
  clean();
  const { DatabaseSync } = require('node:sqlite');
  const s = new DatabaseSync(TESTDB);
  s.exec("CREATE TABLE users (uid TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT, first_seen BIGINT, last_seen BIGINT, sessions_played INTEGER DEFAULT 0, lifetime_points INTEGER DEFAULT 0, role TEXT DEFAULT 'player', phone TEXT, sms_marketing_consent INTEGER DEFAULT 0, sms_consent_at BIGINT)");
  s.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, admin_token TEXT, status TEXT DEFAULT 'live', banner_id TEXT, default_minutes INTEGER DEFAULT 5, created_at BIGINT, owner_uid TEXT, scheduled_at BIGINT)");
  s.exec("CREATE TABLE participants (id TEXT PRIMARY KEY, session_id TEXT, user_id TEXT, email TEXT, name TEXT, token TEXT, verified INTEGER DEFAULT 0, total_points INTEGER DEFAULT 0, created_at BIGINT, phone TEXT, sms_marketing_consent INTEGER DEFAULT 0)");
  s.close();
  delete require.cache[require.resolve('./db')];
  db = require('./db');
  let errored = false;
  try { await db.init(); } catch (e) { errored = true; console.log('    error:', e.message); }
  ok('pre-existing columns do not error', !errored);
  const rec = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('migration recorded even when columns pre-existed', rec.includes('001_identity_layer'));

  // 4. The 0-9 conversion: seed a fresh DB with 1-10 votes, run init, verify the
  //    shift (-1), preserved originals, recomputed average, and rounds_voted.
  clean();
  delete require.cache[require.resolve('./db')];
  db = await freshDb();
  await db.init(); // builds schema + runs migrations (incl. seeding conversion flag)
  // Insert a user, participant, a ratified round, and two 1-10 votes, mimicking
  // pre-conversion state: set taste_legacy NULL so the converter treats them as old.
  const now = Date.now();
  await db.run("INSERT INTO users (uid,email,first_seen,last_seen) VALUES ('u1','a@b.c',?,?)", [now, now]);
  await db.run("INSERT INTO sessions (id,name,admin_token,created_at) VALUES ('s1','S','t',?)", [now]);
  await db.run("INSERT INTO participants (id,session_id,user_id,email,token,verified,created_at) VALUES ('p1','s1','u1','a@b.c','tk',1,?)", [now]);
  await db.run("INSERT INTO rounds (id,session_id,idx,song_title,status,room_average,created_at) VALUES ('r1','s1',1,'song','ratified',?,?)", [6, now]);
  // Two votes on the OLD 1-10 scale (tastes 6 and 8 -> old avg 7).
  await db.run("INSERT INTO votes (id,round_id,participant_id,taste,predict,locked_at) VALUES ('v1','r1','p1',6,7,?)", [now]);
  await db.run("INSERT INTO participants (id,session_id,user_id,email,token,verified,created_at) VALUES ('p2','s1','u1','a@b.c','tk2',1,?)", [now]);
  await db.run("INSERT INTO votes (id,round_id,participant_id,taste,predict,locked_at) VALUES ('v2','r1','p2',8,7,?)", [now]);
  // Re-arm the conversion flag (init already ran it on the empty DB) and re-run.
  await db.run("UPDATE settings SET v='pending' WHERE k='scale_conversion_0to9'");
  await db.init();
  const v1 = await db.get("SELECT * FROM votes WHERE id='v1'");
  const r1 = await db.get("SELECT room_average FROM rounds WHERE id='r1'");
  ok('0-9: taste shifted 6 -> 5', Number(v1.taste) === 5, 'taste=' + v1.taste);
  ok('0-9: original preserved (taste_legacy=6)', Number(v1.taste_legacy) === 6, 'legacy=' + v1.taste_legacy);
  ok('0-9: room average recomputed 7 -> 6', Math.abs(Number(r1.room_average) - 6) < 0.001, 'avg=' + r1.room_average);
  const flag = await db.get("SELECT v FROM settings WHERE k='scale_conversion_0to9'");
  ok('0-9: conversion marked done', flag.v === 'done', 'flag=' + flag.v);
  // Re-running must NOT shift again (idempotent — legacy already set).
  await db.init();
  const v1b = await db.get("SELECT taste FROM votes WHERE id='v1'");
  ok('0-9: re-run does not double-shift', Number(v1b.taste) === 5, 'taste=' + v1b.taste);

  // 5. Migration 003 (binary poll): fresh DB has poll_type + A/B + pick/split columns,
  //    and re-running is idempotent.
  clean();
  delete require.cache[require.resolve('./db')];
  db = await freshDb();
  await db.init();
  const applied3 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('003_binary_poll applied', applied3.includes('003_binary_poll'), JSON.stringify(applied3));
  const sescols = (await db.all('PRAGMA table_info(sessions)', [])).map(c => c.name);
  ok('sessions.poll_type created', sescols.includes('poll_type'));
  const rndcols = (await db.all('PRAGMA table_info(rounds)', [])).map(c => c.name);
  ok('rounds.option_b_title created', rndcols.includes('option_b_title'));
  ok('rounds.option_b_artist created', rndcols.includes('option_b_artist'));
  ok('rounds.split_a created', rndcols.includes('split_a'));
  const votcols = (await db.all('PRAGMA table_info(votes)', []));
  const votNames = votcols.map(c => c.name);
  ok('votes.pick created', votNames.includes('pick'));
  ok('votes.predict_split created', votNames.includes('predict_split'));
  // Binary votes leave taste/predict null, so those must be nullable.
  const tasteCol = votcols.find(c => c.name === 'taste');
  ok('votes.taste is nullable (binary votes leave it null)', tasteCol && Number(tasteCol.notnull) === 0, 'notnull=' + (tasteCol && tasteCol.notnull));
  await db.init();
  const applied3b = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('003 idempotent (not duplicated)', applied3b.filter(x => x === '003_binary_poll').length === 1, JSON.stringify(applied3b));

  // 6. Migration 004 (event tools): session config + broadcast + participant answer.
  clean();
  delete require.cache[require.resolve('./db')];
  db = await freshDb();
  await db.init();
  const applied4 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('004_event_tools applied', applied4.includes('004_event_tools'), JSON.stringify(applied4));
  const sc4 = (await db.all('PRAGMA table_info(sessions)', [])).map(c => c.name);
  ['watch_url', 'lobby_message', 'signup_prompt', 'broadcast_text', 'broadcast_at'].forEach(col => {
    ok('sessions.' + col + ' created', sc4.includes(col));
  });
  const pc4 = (await db.all('PRAGMA table_info(participants)', [])).map(c => c.name);
  ok('participants.signup_answer created', pc4.includes('signup_answer'));
  await db.init();
  const applied4b = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('004 idempotent (not duplicated)', applied4b.filter(x => x === '004_event_tools').length === 1, JSON.stringify(applied4b));

  // 7. Migration 005 (referrals): participant ref columns.
  clean();
  delete require.cache[require.resolve('./db')];
  db = await freshDb();
  await db.init();
  const applied5 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('005_referrals applied', applied5.includes('005_referrals'), JSON.stringify(applied5));
  const pc5 = (await db.all('PRAGMA table_info(participants)', [])).map(c => c.name);
  ['ref_code', 'referred_by', 'ref_credited'].forEach(col => ok('participants.' + col + ' created', pc5.includes(col)));
  await db.init();
  const applied5b = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('005 idempotent (not duplicated)', applied5b.filter(x => x === '005_referrals').length === 1, JSON.stringify(applied5b));

  // 8. Migration 006 (geo check-in): session geo cols + participant pool cols.
  clean();
  delete require.cache[require.resolve('./db')];
  db = await freshDb();
  await db.init();
  const applied6 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('006_geocheckin applied', applied6.includes('006_geocheckin'), JSON.stringify(applied6));
  const sc6 = (await db.all('PRAGMA table_info(sessions)', [])).map(c => c.name);
  ['geo_mode', 'geo_lat', 'geo_lng', 'geo_radius', 'geo_label'].forEach(col => ok('sessions.' + col + ' created', sc6.includes(col)));
  const pc6 = (await db.all('PRAGMA table_info(participants)', [])).map(c => c.name);
  ['pool', 'checkin_distance'].forEach(col => ok('participants.' + col + ' created', pc6.includes(col)));
  await db.init();
  const applied6b = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('006 idempotent (not duplicated)', applied6b.filter(x => x === '006_geocheckin').length === 1, JSON.stringify(applied6b));

  // 9. Migration 007 (soft-delete): sessions.deleted_at.
  clean();
  delete require.cache[require.resolve('./db')];
  db = await freshDb();
  await db.init();
  const applied7 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('007_session_softdelete applied', applied7.includes('007_session_softdelete'), JSON.stringify(applied7));
  const sc7 = (await db.all('PRAGMA table_info(sessions)', [])).map(c => c.name);
  ok('sessions.deleted_at created', sc7.includes('deleted_at'));
  await db.init();
  const applied7b = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('007 idempotent (not duplicated)', applied7b.filter(x => x === '007_session_softdelete').length === 1, JSON.stringify(applied7b));

  // 10. Migration 008 (feedback): feedback table.
  clean();
  delete require.cache[require.resolve('./db')];
  db = await freshDb();
  await db.init();
  const applied8 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('008_feedback applied', applied8.includes('008_feedback'), JSON.stringify(applied8));
  const fc8 = (await db.all('PRAGMA table_info(feedback)', [])).map(c => c.name);
  ['id', 'message', 'had_screenshot', 'contact_email', 'session_id', 'emailed', 'created_at'].forEach(col => ok('feedback.' + col + ' exists', fc8.includes(col)));
  await db.init();
  const applied8b = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('008 idempotent (not duplicated)', applied8b.filter(x => x === '008_feedback').length === 1, JSON.stringify(applied8b));

  // 11. Migration 024 (per-round poll type): rounds.poll_type column + set-based backfill.
  clean();
  delete require.cache[require.resolve('./db')];
  db = await freshDb();
  await db.init();
  const applied24 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('024_round_poll_type applied', applied24.includes('024_round_poll_type'), JSON.stringify(applied24));
  const rc24 = (await db.all('PRAGMA table_info(rounds)', []));
  ok('rounds.poll_type created', rc24.map(c => c.name).includes('poll_type'));
  ok('rounds.poll_type defaults to rating', (rc24.find(c => c.name === 'poll_type') || {}).dflt_value != null, 'no default');
  // Backfill correctness: a binary session's rounds flip to 'binary'; rating stays 'rating'.
  // (New rows default to 'rating' regardless of session, so we simulate legacy rows then
  //  re-run the exact backfill statement.)
  await db.run("INSERT INTO sessions (id, name, admin_token, status, poll_type, created_at) VALUES ('sB','Verzuz','t1','completed','binary',1)");
  await db.run("INSERT INTO sessions (id, name, admin_token, status, poll_type, created_at) VALUES ('sR','Standard','t2','completed','rating',1)");
  await db.run("INSERT INTO rounds (id, session_id, idx, song_title, status, created_at) VALUES ('rB','sB',1,'A','ratified',1)");
  await db.run("INSERT INTO rounds (id, session_id, idx, song_title, status, created_at) VALUES ('rR','sR',1,'S','ratified',1)");
  await db.run("UPDATE rounds SET poll_type = 'binary' WHERE session_id IN (SELECT id FROM sessions WHERE poll_type = 'binary')");
  ok('backfill: binary session round -> binary', (await db.get("SELECT poll_type FROM rounds WHERE id='rB'")).poll_type === 'binary');
  ok('backfill: rating session round stays rating', (await db.get("SELECT poll_type FROM rounds WHERE id='rR'")).poll_type === 'rating');
  await db.init();
  const applied24b = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('024 idempotent (not duplicated)', applied24b.filter(x => x === '024_round_poll_type').length === 1, JSON.stringify(applied24b));

  // 12. Migration 025 (session start backfill): started rooms with NULL scheduled_at
  // get first-round open time, else first-round creation, else session creation.
  clean();
  delete require.cache[require.resolve('./db')];
  db = await freshDb();
  await db.init();
  const applied25 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('025_backfill_session_start applied', applied25.includes('025_backfill_session_start'), JSON.stringify(applied25));
  // Simulate legacy rows (migration already ran on the empty db), then re-run the
  // exact backfill statement — same technique as the 024 test above.
  await db.run("INSERT INTO sessions (id, name, admin_token, status, created_at) VALUES ('sOpen','Played','t1','completed',100)");
  await db.run("INSERT INTO rounds (id, session_id, idx, song_title, status, opens_at, created_at) VALUES ('r1','sOpen',1,'A','ratified',500,400)");
  await db.run("INSERT INTO rounds (id, session_id, idx, song_title, status, created_at) VALUES ('r2','sOpen',2,'B','pending',450)");
  await db.run("INSERT INTO sessions (id, name, admin_token, status, created_at) VALUES ('sBare','No rounds','t2','completed',200)");
  await db.run("INSERT INTO sessions (id, name, admin_token, status, created_at) VALUES ('sUp','Not started','t3','upcoming',300)");
  await db.run("INSERT INTO sessions (id, name, admin_token, status, scheduled_at, created_at) VALUES ('sSet','Scheduled','t4','completed',9999,400)");
  await db.run(`UPDATE sessions SET scheduled_at = COALESCE(
    (SELECT MIN(COALESCE(r.opens_at, r.created_at)) FROM rounds r WHERE r.session_id = sessions.id),
    created_at)
  WHERE scheduled_at IS NULL AND status <> 'upcoming'`);
  ok('backfill: earliest round time wins (opens_at/created_at mix)', (await db.get("SELECT scheduled_at FROM sessions WHERE id='sOpen'")).scheduled_at === 450);
  ok('backfill: no rounds -> session created_at', (await db.get("SELECT scheduled_at FROM sessions WHERE id='sBare'")).scheduled_at === 200);
  ok('backfill: upcoming stays NULL', (await db.get("SELECT scheduled_at FROM sessions WHERE id='sUp'")).scheduled_at == null);
  ok('backfill: existing schedule untouched', (await db.get("SELECT scheduled_at FROM sessions WHERE id='sSet'")).scheduled_at === 9999);
  await db.init();
  const applied25b = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('025 idempotent (not duplicated)', applied25b.filter(x => x === '025_backfill_session_start').length === 1, JSON.stringify(applied25b));

  // ── 028: notification contact center ──────────────────────────────────────
  // Additive only: one table, one index, four columns on users. The point of the
  // sparse design is that it needs NO backfill, so a fresh DB must come up with the
  // table empty and every user resolving to the code-level defaults.
  clean();
  db = await freshDb();
  await db.init();
  const n28 = (await db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='notify_prefs'", [])).length;
  ok('028 creates notify_prefs', n28 === 1);
  const npCols = (await db.all('PRAGMA table_info(notify_prefs)', [])).map(c => c.name);
  ok('notify_prefs has the full shape',
    ['uid', 'topic', 'channel', 'enabled', 'source', 'updated_at'].every(c => npCols.includes(c)), JSON.stringify(npCols));
  const npIdx = (await db.all('PRAGMA index_list(notify_prefs)', [])).map(i => i.name);
  ok('028 creates the topic index', npIdx.includes('idx_notify_prefs_topic'), JSON.stringify(npIdx));
  const ucols28 = (await db.all('PRAGMA table_info(users)', [])).map(c => c.name);
  ok('users.email_opt_out created', ucols28.includes('email_opt_out'));
  ok('users.email_opt_out_at created', ucols28.includes('email_opt_out_at'));
  ok('users.sms_pref_set_at created', ucols28.includes('sms_pref_set_at'));
  ok('users.sms_optout_at created', ucols28.includes('sms_optout_at'));
  ok('028 ships NO preference rows (defaults resolve in code, not data)',
    (await db.all('SELECT uid FROM notify_prefs', [])).length === 0);
  await db.init();
  const applied28 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('028 idempotent (not duplicated)', applied28.filter(x => x === '028_notify_prefs').length === 1, JSON.stringify(applied28));

  // ── 031: per-room review-site auto-fill ───────────────────────────────────
  // One nullable column, no default and no backfill: absent = hold for the button, so
  // every existing room keeps today's behavior until someone turns it on.
  clean();
  db = await freshDb();
  await db.init();
  const scols31 = (await db.all('PRAGMA table_info(sessions)', [])).map(c => c.name);
  ok('031 creates sessions.ingest_auto', scols31.includes('ingest_auto'), JSON.stringify(scols31));
  const ia31 = (await db.all('PRAGMA table_info(sessions)', [])).find(c => c.name === 'ingest_auto');
  ok('ingest_auto defaults to NULL (= off, no backfill)', ia31 && ia31.dflt_value == null, JSON.stringify(ia31));
  await db.init();
  const applied31 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('031 idempotent (not duplicated)', applied31.filter(x => x === '031_ingest_auto').length === 1, JSON.stringify(applied31));

  // ── 032: review-site pushes staged as real queued rounds ──────────────────
  clean();
  db = await freshDb();
  await db.init();
  const rcols32 = (await db.all('PRAGMA table_info(rounds)', [])).map(c => c.name);
  ok('032 creates rounds.ingest_at', rcols32.includes('ingest_at'), JSON.stringify(rcols32));
  const ia32 = (await db.all('PRAGMA table_info(rounds)', [])).find(c => c.name === 'ingest_at');
  ok('ingest_at defaults to NULL (a hand-added round has no push behind it)', ia32 && ia32.dflt_value == null, JSON.stringify(ia32));
  await db.init();
  const applied32 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('032 idempotent (not duplicated)', applied32.filter(x => x === '032_round_ingest_stage').length === 1, JSON.stringify(applied32));

  // ── 034: A&R Daily — the async drop ───────────────────────────────────────
  // Every column is additive and nullable so a fresh DB and an upgraded one look identical
  // and no existing session changes behavior. The two assertions that actually matter are
  // at the bottom: the partial unique index has to REFUSE a second live drop for one ET day
  // while still ALLOWING a re-push after a soft delete — that is the operator's only
  // self-service way out of a botched drop.
  clean();
  db = await freshDb();
  await db.init();
  const scols33 = (await db.all('PRAGMA table_info(sessions)', [])).map(c => c.name);
  for (const c of ['mode', 'drop_day', 'window_opens_at', 'window_closes_at', 'results_at',
                   'published_at', 'async_state', 'live_bonus']) {
    ok(`034 creates sessions.${c}`, scols33.includes(c), JSON.stringify(scols33));
  }
  const rcols33 = (await db.all('PRAGMA table_info(rounds)', [])).map(c => c.name);
  for (const c of ['play_url', 'artist_note', 'ingest_ref', 'ingest_url', 'scout_drupal_uid',
                   'tally_claimed_at']) {
    ok(`034 creates rounds.${c}`, rcols33.includes(c), JSON.stringify(rcols33));
  }
  // round_reports: an A&R telling us a record cannot be evaluated. The unique index is what
  // makes the console's count PEOPLE rather than clicks, which is what makes it a usable
  // threshold for pulling a record.
  const rrcols = (await db.all('PRAGMA table_info(round_reports)', [])).map(c => c.name);
  for (const c of ['id', 'round_id', 'session_id', 'participant_id', 'reason', 'body', 'created_at']) {
    ok(`034 creates round_reports.${c}`, rrcols.includes(c), JSON.stringify(rrcols));
  }
  const ucols33 = (await db.all('PRAGMA table_info(users)', [])).map(c => c.name);
  ok('034 creates users.drupal_uid', ucols33.includes('drupal_uid'), JSON.stringify(ucols33));
  const jcols33 = (await db.all('PRAGMA table_info(recap_jobs)', [])).map(c => c.name);
  for (const c of ['stage', 'claimed_at', 'caption']) {
    ok(`034 creates recap_jobs.${c}`, jcols33.includes(c), JSON.stringify(jcols33));
  }
  const bcols33 = (await db.all('PRAGMA table_info(notify_broadcasts)', [])).map(c => c.name);
  for (const c of ['kind', 'ref_id']) {
    ok(`034 creates notify_broadcasts.${c}`, bcols33.includes(c), JSON.stringify(bcols33));
  }
  // mode NULL = a live room, unchanged. If this ever gains a default, every historical
  // session silently becomes a drop.
  const md33 = (await db.all('PRAGMA table_info(sessions)', [])).find(c => c.name === 'mode');
  ok('mode defaults to NULL (absent = the weekly show, no backfill)', md33 && md33.dflt_value == null, JSON.stringify(md33));

  const idx33 = (await db.all("SELECT name FROM sqlite_master WHERE type='index'", [])).map(r => r.name);
  for (const i of ['uniq_session_drop_day', 'idx_sessions_async_state', 'idx_rounds_ingest_ref',
                   'uniq_users_drupal_uid', 'uniq_broadcast_kind_ref',
                   'uniq_round_report', 'idx_round_report_session']) {
    ok(`034 creates ${i}`, idx33.includes(i), JSON.stringify(idx33.filter(n => !/^sqlite_/.test(n))));
  }

  const mkDrop = (id, day, del = null) => db.run(
    'INSERT INTO sessions (id,name,admin_token,status,default_minutes,created_at,mode,drop_day,deleted_at) ' +
    "VALUES (?,?,'t','upcoming',5,1,'async',?,?)", [id, id, day, del]);
  await mkDrop('d1', '2026-09-01');
  let dupBlocked = false;
  try { await mkDrop('d2', '2026-09-01'); } catch { dupBlocked = true; }
  ok('one live drop per ET day (second push for the same day is refused)', dupBlocked);
  // The escape hatch: soft-delete the botched drop, re-push the same day.
  await db.run("UPDATE sessions SET deleted_at = 1 WHERE id = 'd1'", []);
  let rePushed = false;
  try { await mkDrop('d2', '2026-09-01'); rePushed = true; } catch {}
  ok('soft-deleting a drop frees the day for a re-push', rePushed);
  // Two different days never collide, and NULL drop_day (every live room) is exempt.
  let manyLive = false;
  try {
    await mkDrop('d3', '2026-09-02');
    await db.run("INSERT INTO sessions (id,name,admin_token,status,default_minutes,created_at) VALUES ('L1','L1','t','live',5,1)", []);
    await db.run("INSERT INTO sessions (id,name,admin_token,status,default_minutes,created_at) VALUES ('L2','L2','t','live',5,1)", []);
    manyLive = true;
  } catch {}
  ok('the index exempts live rooms (many rows with NULL drop_day)', manyLive);

  await db.init();
  const applied33 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('034 idempotent (not duplicated)', applied33.filter(x => x === '034_async_drop').length === 1, JSON.stringify(applied33));

  // ── 035: reference tracks + the results callback ──────────────────────────
  // Both nullable and defaulting to "off": every existing round is an ordinary submission
  // and every existing day has never been pushed. If is_reference ever gains a default,
  // every historical record silently leaves the charts.
  const rcols35 = (await db.all('PRAGMA table_info(rounds)', [])).map(c => c.name);
  ok('035 creates rounds.is_reference', rcols35.includes('is_reference'), JSON.stringify(rcols35));
  const ir = (await db.all('PRAGMA table_info(rounds)', [])).find(c => c.name === 'is_reference');
  ok('is_reference defaults to NULL (absent = an ordinary submission)', ir && ir.dflt_value == null, JSON.stringify(ir));
  const scols35 = (await db.all('PRAGMA table_info(sessions)', [])).map(c => c.name);
  for (const c of ['results_pushed_at', 'results_attempts', 'results_status']) {
    ok(`035 creates sessions.${c}`, scols35.includes(c), JSON.stringify(scols35));
  }
  await db.init();
  const applied35 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('035 idempotent (not duplicated)',
    applied35.filter(x => x === '035_reference_track_and_results_callback').length === 1, JSON.stringify(applied35));

  // ── 036: The A&R Meeting Recap graphics on recap_jobs ─────────────────────
  // Nullable and unbackfilled: a day published before this simply has no recap graphics
  // until Publish the day is pressed again.
  const jcols36 = (await db.all('PRAGMA table_info(recap_jobs)', [])).map(c => c.name);
  for (const c of ['recap_cover_url', 'recap_thumb_url', 'recap_caption']) {
    ok(`036 creates recap_jobs.${c}`, jcols36.includes(c), JSON.stringify(jcols36));
  }
  await db.init();
  const applied36 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('036 idempotent (not duplicated)', applied36.filter(x => x === '036_recap_graphics').length === 1, JSON.stringify(applied36));

  // ── 037: the support level on rounds ──────────────────────────────────────
  // Nullable, no default: NULL means "not reported" and must stay distinct from 0 (free).
  // A default of 0 would relabel every historical record as a free submission.
  const rcols37 = (await db.all('PRAGMA table_info(rounds)', [])).map(c => c.name);
  ok('037 creates rounds.support_cents', rcols37.includes('support_cents'), JSON.stringify(rcols37));
  const sc = (await db.all('PRAGMA table_info(rounds)', [])).find(c => c.name === 'support_cents');
  ok('support_cents defaults to NULL (absent = not reported, never free)', sc && sc.dflt_value == null, JSON.stringify(sc));
  await db.init();
  const applied37 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('037 idempotent (not duplicated)', applied37.filter(x => x === '037_round_support').length === 1, JSON.stringify(applied37));

  // ── 038 / 039: the results carousels and the winner posts on recap_jobs ───────
  // Nullable hosting URLs + captions, same best-effort contract as 036: NULL when the render or
  // upload failed, the day publishes anyway.
  const rj39 = (await db.all('PRAGMA table_info(recap_jobs)', [])).map(c => c.name);
  for (const col of ['results_song_urls', 'results_ar_urls', 'results_song_caption', 'results_ar_caption']) ok('038 creates recap_jobs.' + col, rj39.includes(col), JSON.stringify(rj39));
  for (const col of ['winner_track_url', 'winner_ar_url', 'winner_track_caption', 'winner_ar_caption']) ok('039 creates recap_jobs.' + col, rj39.includes(col), JSON.stringify(rj39));
  await db.init();
  const applied39 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('038 idempotent (not duplicated)', applied39.filter(x => x === '038_results_carousels').length === 1, JSON.stringify(applied39));
  ok('039 idempotent (not duplicated)', applied39.filter(x => x === '039_winner_posts').length === 1, JSON.stringify(applied39));

  // ── 042: the daily posts go to Asana on their own ─────────────────────────────
  const rj42 = (await db.all('PRAGMA table_info(recap_jobs)', [])).map(c => c.name);
  for (const col of ['asana_tasks', 'asana_claimed_at']) ok('042 creates recap_jobs.' + col, rj42.includes(col), JSON.stringify(rj42));
  await db.init();
  const applied42 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('042 idempotent (not duplicated)', applied42.filter(x => x === '042_daily_asana_tasks').length === 1, JSON.stringify(applied42));

  // ── 056: the submit form's stage / AI / HOT 100 answers on each round ─────────
  const rc56 = await db.all('PRAGMA table_info(rounds)', []);
  const c56 = (n) => rc56.find(c => c.name === n);
  ok('056 creates rounds.song_stage, default \'\'', c56('song_stage') && /^''$/.test(String(c56('song_stage').dflt_value)), JSON.stringify(c56('song_stage')));
  ok('056 creates rounds.uses_ai, default \'\'', c56('uses_ai') && /^''$/.test(String(c56('uses_ai').dflt_value)), JSON.stringify(c56('uses_ai')));
  ok('056 creates rounds.hot100, default 1 (on the HOT 100)', c56('hot100') && String(c56('hot100').dflt_value) === '1', JSON.stringify(c56('hot100')));
  await db.run("INSERT INTO rounds (id, session_id, idx, song_title, created_at) VALUES ('r056', 's056', 1, 'Old Row', 1)", []);
  const r056 = await db.get("SELECT song_stage, uses_ai, hot100 FROM rounds WHERE id = 'r056'", []);
  ok('an old-style insert reads as unanswered and on the HOT 100', r056.song_stage === '' && r056.uses_ai === '' && Number(r056.hot100) === 1, JSON.stringify(r056));
  await db.init();
  const applied56 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('056 idempotent (not duplicated)', applied56.filter(x => x === '056_song_stage_ai_hot100').length === 1, JSON.stringify(applied56));

  // ── 057: Indie vs Industry — rounds.artist_side + cover_url ─────────────────
  const rc57 = await db.all('PRAGMA table_info(rounds)', []);
  const c57 = (n) => rc57.find(c => c.name === n);
  ok('057 creates rounds.artist_side, default \'\' (independent)', c57('artist_side') && /^''$/.test(String(c57('artist_side').dflt_value)), JSON.stringify(c57('artist_side')));
  ok('057 creates rounds.cover_url', !!c57('cover_url'), JSON.stringify(c57('cover_url')));
  const r057 = await db.get("SELECT artist_side, cover_url FROM rounds WHERE id = 'r056'", []);
  ok('an old row reads as independent with no cover', r057.artist_side === '' && r057.cover_url == null, JSON.stringify(r057));
  await db.init();
  const applied57 = (await db.all('SELECT id FROM _migrations', [])).map(r => r.id);
  ok('057 idempotent (not duplicated)', applied57.filter(x => x === '057_artist_side').length === 1, JSON.stringify(applied57));

  clean();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
