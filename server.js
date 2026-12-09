'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Local dev convenience: load a gitignored .env if present (no dependency). Vercel
// injects env vars directly, so no .env exists there — this is a no-op in prod. Never
// overrides a var already set in the real environment, so tests/CI stay authoritative.
(function loadDotEnv() {
  try {
    const p = path.join(__dirname, '.env');
    if (!fs.existsSync(p)) return;
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (!m || line.trim().startsWith('#')) continue;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  } catch { /* best-effort */ }
})();

const db = require('./db');
const { sendOtp, sendFeedback, sendEmail, isDeadAddress, escapeHtml } = require('./email');
const { sendSms, PROVIDER: SMS_PROVIDER, smsSegments, isGsm7, SMS_SINGLE_SEGMENT, normalize: smsNormalize } = require('./sms');
const realtime = require('./realtime');
const { roomAverage, rankVotes, roomSplitA, rankBinaryVotes, roundAccuracy, gradeForAccuracy, accuracyPoints, tierForError } = require('./scoring');
const shareCards = require('./share-cards');
const trackReport = require('./track-report');
const spotify = require('./spotify');
const { consensusRanking, scoreEntry, rankEntries, validatePicks } = require('./sidebet');

const PORT = process.env.PORT || 3000;
const now = () => Date.now();
const id = (n = 9) => crypto.randomBytes(n).toString('base64url');
// Display name shown publicly. The FULL chosen name — never split on spaces ("DJ Sussex"
// must stay whole, not become "DJ"; "Black Crown Records" must not become "Black"). Capped
// as a layout backstop for legacy over-long names; surfaces with ellipsis trim by width.
const MAX_NAME = 32; // hard cap applied when a name is set (registration / signup)
const dispName = (nm) => { const s = (nm || '').toString().trim(); return s ? s.slice(0, 40) : 'A&R'; };
const code6 = () => String(Math.floor(100000 + Math.random() * 900000));
// Profile categories (3.5a) — the creative/industry roles an A&R can pick. Server-side
// allowlist so the client can't inject arbitrary values; the chips render from this list.
// "Most focused on" (primary) is one of these. Broad on purpose (not music-only) — the
// visual/content people around an artist's rollout belong in the room too.
const PROFILE_CATEGORIES = ['DJ', 'Producer', 'Engineer', 'Manager', 'Event Promoter', 'Booking', 'Artist', 'Creative Director', 'Videographer', 'Photographer', 'Content Creator', 'Marketing', 'Executive', 'Media', 'Listener / Fan'];
// A profile qualifies (leaderboard/prizes/Wars + payout KYC) when it has: display name
// + at least one category + a primary + location. Socials and photo are optional.
// Validate + write the editable profile fields for one user. Shared by the self-serve
// save (/api/me/profile) and the admin edit (/api/admin/users/profile) so both apply
// exactly the same rules. Returns the recomputed completeness flag.
// Display-name edit is optional and applied only when non-empty. The durable name lives
// on users; the player's per-room participant rows sync too so boards, cards, and the
// overlay all agree. A handful of rows, user/admin-triggered.
// NOTE: the phone number is NOT writable here. It lives on /api/me/notify-prefs
// (header auth only) so exactly one code path owns the number and its TCPA consent
// side-effects — two endpoints with subtly different consent rules is a bug waiting.
async function applyProfileUpdate(userId, body) {
  let cats = Array.isArray(body.categories) ? body.categories.filter(c => PROFILE_CATEGORIES.includes(c)) : [];
  cats = [...new Set(cats)].slice(0, PROFILE_CATEGORIES.length);
  let primary = PROFILE_CATEGORIES.includes(body.primaryCategory) ? body.primaryCategory : null;
  if (primary && !cats.includes(primary)) cats.push(primary); // primary implies selected
  if (!primary && cats.length) primary = cats[0];             // default primary to first picked
  const location = (body.location || '').toString().trim().slice(0, 120) || null;
  const instagram = (body.instagram || '').toString().trim().replace(/^@+/, '').slice(0, 60) || null;
  const tiktok = (body.tiktok || '').toString().trim().replace(/^@+/, '').slice(0, 60) || null;
  const newName = ('name' in body) ? (body.name || '').toString().trim().slice(0, MAX_NAME) : '';
  if (newName) {
    await db.run('UPDATE users SET name = ? WHERE uid = ?', [newName, userId]);
    await db.run('UPDATE participants SET name = ? WHERE user_id = ?', [newName, userId]);
  }
  const u = await db.get('SELECT name FROM users WHERE uid = ?', [userId]);
  const complete = isProfileComplete({ name: u && u.name, categories: JSON.stringify(cats), primary_category: primary, location }) ? 1 : 0;
  await db.run('UPDATE users SET categories = ?, primary_category = ?, location = ?, instagram = ?, tiktok = ?, profile_complete = ? WHERE uid = ?',
    [JSON.stringify(cats), primary, location, instagram, tiktok, complete, userId]);
  return !!complete;
}

function isProfileComplete(u) {
  if (!u) return false;
  let cats = []; try { cats = JSON.parse(u.categories || '[]'); } catch {}
  return !!((u.name || '').trim() && cats.length >= 1 && (u.primary_category || '').trim() && (u.location || '').trim());
}

// US state names -> 2-letter abbreviations, for "City, ST" profile locations.
const US_STATE_ABBR = { alabama:'AL', alaska:'AK', arizona:'AZ', arkansas:'AR', california:'CA', colorado:'CO', connecticut:'CT', delaware:'DE', 'district of columbia':'DC', florida:'FL', georgia:'GA', hawaii:'HI', idaho:'ID', illinois:'IL', indiana:'IN', iowa:'IA', kansas:'KS', kentucky:'KY', louisiana:'LA', maine:'ME', maryland:'MD', massachusetts:'MA', michigan:'MI', minnesota:'MN', mississippi:'MS', missouri:'MO', montana:'MT', nebraska:'NE', nevada:'NV', 'new hampshire':'NH', 'new jersey':'NJ', 'new mexico':'NM', 'new york':'NY', 'north carolina':'NC', 'north dakota':'ND', ohio:'OH', oklahoma:'OK', oregon:'OR', pennsylvania:'PA', 'rhode island':'RI', 'south carolina':'SC', 'south dakota':'SD', tennessee:'TN', texas:'TX', utah:'UT', vermont:'VT', virginia:'VA', washington:'WA', 'west virginia':'WV', wisconsin:'WI', wyoming:'WY' };
const stateAbbr = (s) => US_STATE_ABBR[(s || '').toLowerCase()] || null;

// Voting windows are constrained to 2–60 minutes everywhere.
const MIN_MINUTES = 2, MAX_MINUTES = 60, DEFAULT_MINUTES = 5;
const clampMinutes = (m) => {
  const n = Number(m);
  if (!Number.isFinite(n)) return DEFAULT_MINUTES;
  return Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, n));
};

// Sanitize an optional user-supplied URL: must be http(s); empty/invalid -> null.
// Keeps javascript:/data: and other schemes out of links we render for players.
function cleanUrl(u) {
  const s = (u || '').toString().trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) return null;
  if (s.length > 500) return null;
  return s;
}

// Per-song artist contact (post-show report card + heads-up text). Both return null for
// anything unusable, so a blank/garbage field reads as "no contact" rather than queuing a
// send that can only fail. PRIVATE — never emitted by a public surface (PII rule).
function cleanArtistEmail(e) {
  const s = (e || '').toString().trim().toLowerCase();
  if (!s || s.length > 200) return null;
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) ? s : null;
}
function cleanArtistPhone(v) {
  const s = (v || '').toString().trim();
  if (!s) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null; // E.164 bounds; sms.js normalizes
  return s.slice(0, 40);
}

// Support level — what the artist paid to submit — as whole cents. 0 = a free submission,
// NULL = not reported (a blank field, or garbage). Accepts a number or a string like "25",
// "$25.00" or "1,000". Drupal owns pricing and selection; this is the one number that crosses
// the wire, and only so the console can show which records were paid for and which paid the
// most. Nothing scores off it and no public surface emits it.
function cleanSupportCents(v) {
  if (v == null) return null;
  const s = String(v).trim().replace(/^\$/, '').replace(/,/g, '');
  if (s === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  if (!Number.isFinite(cents) || cents < 0 || cents > 10000000) return null;   // $100,000 sanity ceiling
  return cents;
}

// The daily ingest secret, checked the same way on every route that carries it.
// DAILY_INGEST_TOKEN ONLY — deliberately NOT falling back to INGEST_TOKEN. That fallback
// read as convenient and quietly destroyed the whole reason this has its own secret:
// INGEST_TOKEN guards a push that stages ONE row a host can ignore, while this one creates
// a live room carrying up to sixteen artists' email addresses and phone numbers. Sharing the
// secret means the lower-value integration's blast radius becomes this one's.
// Unset ⇒ 503, and nothing can be pushed until it is configured. Writes the refusal itself;
// returns true only when the caller may proceed.
function dailyIngestAuth(req, res) {
  const token = process.env.DAILY_INGEST_TOKEN || '';
  if (!token) { send(res, 503, { error: 'Daily ingest not configured (set DAILY_INGEST_TOKEN)' }); return false; }
  const given = (req.headers['x-ingest-token'] || '').toString();
  // Length pre-check then constant-time compare (timingSafeEqual throws on a length
  // mismatch). A plain `given !== token` is a timing oracle.
  const okTok = given.length === token.length && given.length > 0
    && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
  if (!okTok) { send(res, 401, { error: 'Bad token' }); return false; }
  return true;
}

// Short, human-shareable referral code (no ambiguous chars). Used in ?ref= links.
function refCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I/O/0/1/L
  let s = '';
  for (let i = 0; i < 6; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}

// Great-circle distance between two lat/lng points, in YARDS.
function distanceYards(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000; // earth radius, meters
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const meters = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return meters * 1.09361; // meters -> yards
}
const DEFAULT_GEO_RADIUS = 200; // generous default (yards) — venue GPS is imprecise indoors

// Optional round comments. Raised from 280 to 500 (operator's call, 2026-09-02): A&Rs
// reported a tweet's length was too short to say what they heard AND why, which is the
// half the artist can actually use. 500 is about two more sentences — still short enough
// to stay quotable on a report page, to read a hundred of them in one artist email, and
// to keep the host's reject-by-exception scan fast. No migration: the column is TEXT.
// Shipped to the client in the player state so no surface carries a second copy.
const COMMENT_MAX = 500;

// ---------- tiny helpers ----------
function send(res, status, data, headers = {}) {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': typeof data === 'string' ? 'text/html; charset=utf-8' : 'application/json',
    ...headers,
  });
  res.end(body);
}
// CORS headers for the public ingest endpoint (the magazine's Drupal /review page posts
// cross-origin). Echoes the Origin when it's a makinitmag.com host, else the canonical one.
function ingestCors(req) {
  const o = (req.headers.origin || '').toString();
  const allow = /^https?:\/\/(www\.)?makinitmag\.com$/i.test(o) ? o : 'https://www.makinitmag.com';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Ingest-Token',
    'Vary': 'Origin',
  };
}
function readBody(req, maxBytes = 1.5 * 1024 * 1024) {
  return new Promise((resolve) => {
    let b = '';
    let bytes = 0, tooBig = false;
    req.on('data', c => {
      bytes += c.length;
      if (bytes > maxBytes) { tooBig = true; return; }
      b += c;
    });
    req.on('end', () => {
      if (tooBig) return resolve({ __tooBig: true });
      try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); }
    });
  });
}
function bad(res, msg, status = 400) { send(res, status, { error: msg }); }

// ---------- account status (013 blocked, 046 deactivated/deleted) ----------
// ONE predicate for "this user may appear / earn / be messaged". Every public surface, board,
// payout and audience filters through it — hand-writing `blocked = 0` at a new site is how a
// deactivated or deleted A&R would leak back onto a board (a test greps for that). `a` is the
// users alias ('' for an unaliased users-only query). Safe on a LEFT JOIN miss: NULLs pass.
function activeUserSql(a = 'u') {
  const c = a ? `${a}.` : '';
  return `(COALESCE(${c}blocked, 0) = 0 AND ${c}deactivated_at IS NULL AND ${c}deleted_at IS NULL)`;
}
// The same rule for participant-only queries (per-session boards read participants, not users).
function activeParticipantSql(p = 'p') {
  return `NOT EXISTS (SELECT 1 FROM users ux WHERE ux.uid = ${p}.user_id AND NOT ${activeUserSql('ux')})`;
}
// The JS twin, for a users row already in hand. Blocked is the admin's suspension; closed is
// the A&R's own choice (046). Routes that say "suspended" check blocked; everything that
// decides whether someone may earn, appear or be contacted checks userInactive.
const userClosed = u => !!(u && (u.deactivated_at != null || u.deleted_at != null));
const userInactive = u => !u || !!Number(u.blocked) || userClosed(u);

// Sign a user out EVERYWHERE: account tokens, and every per-session player token (which never
// expire and have no table of their own — rotating the column is the only way to kill them).
async function revokeUserAccess(uid, q = db) {
  await q.run('DELETE FROM auth_tokens WHERE uid = ?', [uid]);
  const parts = await q.all('SELECT id FROM participants WHERE user_id = ?', [uid]);
  for (const pt of parts) await q.run('UPDATE participants SET token = ? WHERE id = ?', [id(24), pt.id]);
}
// Deactivate (046, reversible): nothing is deleted. activeUserSql() takes them off every
// board, page and audience; logging back in with the email code (reactivateUser) undoes it.
// A closed account leaves Brevo too (the sync only ever ADDS, and filters closed accounts out
// of what it adds): the contact is deleted there and its ledger rows cleared, so a deactivated
// A&R who logs back in is simply synced again on the next run. Best-effort — Brevo being down
// must not undo or block the close itself. Silent without BREVO_API_KEY.
async function brevoForget(email) {
  const e = brevoEmail(email);
  if (!e) return;
  await db.run('DELETE FROM brevo_sync WHERE contact_key = ?', ['e:' + e]).catch(() => {});
  if (!process.env.BREVO_API_KEY) return;
  try { await brevoFetch(`/contacts/${encodeURIComponent(e)}?identifierType=email_id`, { method: 'DELETE' }); }
  catch (err) { if (!/Brevo 404/.test(err.message)) console.warn('[ACCOUNT] Brevo contact delete failed:', err.message); }
}
async function deactivateUser(uid) {
  const u = await db.get('SELECT email FROM users WHERE uid = ?', [uid]);
  await db.tx(async (tx) => {
    await tx.run('UPDATE users SET deactivated_at = ? WHERE uid = ? AND deactivated_at IS NULL', [now(), uid]);
    await tx.run("DELETE FROM notify_recipients WHERE uid = ? AND status = 'pending'", [uid]);
    await revokeUserAccess(uid, tx);
  });
  if (u) await brevoForget(u.email);
}
async function reactivateUser(user) {
  if (!user || user.deactivated_at == null || user.deleted_at != null) return false;
  await db.run('UPDATE users SET deactivated_at = NULL WHERE uid = ?', [user.uid]);
  user.deactivated_at = null;
  return true;
}
// Delete (046, permanent) = ANONYMIZE. "We delete the person, not the history" (operator,
// 2026-10-06): the row,
// votes, point_events, round_reports and comments all stay, because they are inside room
// averages artists were already sent, other A&Rs' accuracy points, and the Track Report.
// What identifies the PERSON goes (name, email, phone, photo, handles, links); the generic
// demographics that feed reports STAY (role, categories, city) — the report's "Who it's for"
// segments group raters by them, and nulling them would quietly reshape published reports.
// The email becomes a tombstone so the address can sign up fresh (starting from zero).
async function anonymizeUser(uid) {
  const u = await db.get('SELECT uid, email, photo_url, photo_large_url FROM users WHERE uid = ?', [uid]);
  if (!u) return false;
  const tomb = `deleted+${uid}@deleted.invalid`;
  await db.tx(async (tx) => {
    await tx.run(
      `UPDATE users SET email = ?, name = NULL, phone = NULL, instagram = NULL,
              tiktok = NULL, photo_url = NULL, photo_large_url = NULL,
              drupal_uid = NULL, control_key = NULL, referrer_uid = NULL, host_defaults = NULL,
              profile_complete = 0, sms_marketing_consent = 0, email_opt_out = 1,
              deactivated_at = NULL, deleted_at = ?
        WHERE uid = ?`, [tomb, now(), uid]);
    await tx.run('UPDATE participants SET email = ?, name = NULL, phone = NULL WHERE user_id = ?', [tomb, uid]);
    const pids = 'SELECT id FROM participants WHERE user_id = ?';
    // round_comments are KEPT: a comment is part of the artist's Track Report, and reports are
    // moving onto the site as live pages — deleting it would rewrite a report after the fact.
    // With the name scrubbed above, the report credits it "A&R" (trackReportData).
    await tx.run(`DELETE FROM recap_emails WHERE participant_id IN (${pids})`, [uid]);
    await tx.run(`UPDATE feedback SET contact_email = NULL WHERE participant_id IN (${pids})`, [uid]);
    await tx.run('UPDATE notification_log SET destination = NULL WHERE user_id = ?', [uid]);
    await tx.run('DELETE FROM notify_prefs WHERE uid = ?', [uid]);
    await tx.run('DELETE FROM notify_recipients WHERE uid = ?', [uid]);
    await tx.run('DELETE FROM otps WHERE email = ?', [u.email]);
    // A Sidebet entry still in play is withdrawn; a settled pack's result is history.
    const unsettled = `SELECT e.id FROM sidebet_entries e JOIN packs k ON k.id = e.pack_id
                        WHERE e.user_id = ? AND k.status <> 'settled'`;
    await tx.run(`DELETE FROM sidebet_picks WHERE entry_id IN (${unsettled})`, [uid]);
    await tx.run(`DELETE FROM sidebet_entries WHERE id IN (${unsettled})`, [uid]);
    await revokeUserAccess(uid, tx);
  });
  await brevoForget(u.email);
  // Best-effort, after commit: a Blob hiccup must not leave the PII half-scrubbed.
  for (const src of [u.photo_url, u.photo_large_url]) {
    if (!(src && /\.blob\.vercel-storage\.com\//.test(src) && process.env.BLOB_READ_WRITE_TOKEN)) continue;
    try { await require('@vercel/blob').del(src); }
    catch (e) { console.warn('[ACCOUNT] photo delete failed:', e.message); }
  }
  return true;
}

// ---------- auth resolution ----------
async function participantFromReq(req) {
  const tok = req.headers['x-player-token'];
  if (!tok) return null;
  return db.get('SELECT * FROM participants WHERE token = ?', [tok]);
}
// First-account-is-admin (3.5b): on a fresh install the first user becomes admin,
// so the operator doesn't depend on the ADMIN_EMAIL env var (kept as a fallback/override).
// No-op once any admin exists. Returns true if it promoted this user.
async function maybePromoteFirstAdmin(uid) {
  const admin = await db.get("SELECT 1 AS x FROM users WHERE role = 'admin' LIMIT 1", []);
  if (admin) return false;
  await db.run("UPDATE users SET role = 'admin' WHERE uid = ?", [uid]);
  return true;
}
// Resolve the durable user behind a request from EITHER a session player token
// (X-Player-Token → participant.user_id) OR an account token (X-Auth-Token → users.uid).
// Lets session-less "A&R Team" members edit their profile/photo just like players do.
async function resolveUserId(req) {
  const participant = await participantFromReq(req);
  if (participant && participant.user_id) return participant.user_id;
  const u = await userFromAuth(req);
  return u ? u.uid : null;
}
async function adminFromReq(req, sessionId) {
  const tok = req.headers['x-admin-token'];
  if (!tok) return null;
  const s = await db.get('SELECT * FROM sessions WHERE id = ? AND admin_token = ?', [sessionId, tok]);
  return s || null;
}

// ---- identity-based auth (Stage 2/3) ----
const AUTH_TTL = 30 * 24 * 60 * 60 * 1000; // 30 days, refreshed on use

// Resolve the logged-in user from an X-Auth-Token header (durable host/admin login).
// Refreshes last_used + sliding expiry on each successful resolve. Returns the user row or null.
async function userFromAuth(req) {
  const tok = req.headers['x-auth-token'];
  if (!tok) return null;
  const t = await db.get('SELECT * FROM auth_tokens WHERE token = ?', [tok]);
  if (!t) return null;
  if (now() > Number(t.expires_at)) {
    await db.run('DELETE FROM auth_tokens WHERE token = ?', [tok]).catch(() => {});
    return null;
  }
  await db.run('UPDATE auth_tokens SET last_used = ?, expires_at = ? WHERE token = ?',
    [now(), now() + AUTH_TTL, tok]);
  const u = await db.get('SELECT * FROM users WHERE uid = ?', [t.uid]);
  // Closing an account revokes its tokens; this is the backstop if one were ever missed.
  return userClosed(u) ? null : u;
}

// Per-host feature permissions. A host gets NONE by default; an admin grants them. Admins
// are unrestricted. The client reads these (via /api/auth/me) to show/hide tools, and every
// gated endpoint re-checks server-side so a hidden feature can't be called directly.
const HOST_PERMS = ['sms', 'ads', 'export', 'broadcast'];
function effectivePerms(user) {
  const out = {};
  const isAdmin = !!(user && user.role === 'admin');
  let granted = {};
  if (user && user.role === 'host') { try { granted = JSON.parse(user.host_perms || '{}') || {}; } catch (e) {} }
  HOST_PERMS.forEach(k => { out[k] = isAdmin ? true : !!granted[k]; });
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// NOTIFICATION CONTACT CENTER (028) — per-topic, per-channel subscriptions.
// ─────────────────────────────────────────────────────────────────────────────
// This catalog IS the schema for topics. A notify_prefs row exists only where an A&R
// made an explicit choice; everyone else resolves to the defaults below. Adding a topic
// or a channel is an edit to this object — no migration, no backfill (see 028's header).
//
// A channel key that is ABSENT means the channel is not offered for that topic:
// notifyAudience() returns null, so "no daily digest by SMS" is enforced server-side
// rather than by trusting the client not to ask for it.
//
// SMS defaults of 1 are only ever permissive UNDER users.sms_marketing_consent — an ON
// default never texts anyone who lacks master consent and a phone on file.
// NOTE on invite-only ("VIP") rooms: they are NOT a separate topic. A draft carried a
// `vip_rooms` topic, but it isn't exposed in the UI (operator's call — fewer decisions
// per A&R), and an unexposed topic that still gates sends is a trap: unchecking "a room
// goes live" would leave private-room alerts firing with no control to stop them. So
// room_live governs EVERY room, public or invite-only. The table is topic-agnostic, so
// splitting them later is one line here plus a UI row — no migration.
const NOTIFY_TOPICS = {
  room_live:     { label: 'A room goes live', channels: { email: 1, sms: 1 } },
  // THE DAILY EMAIL RULES (operator, 2026-10-15). A daily email goes only to someone with a
  // reason to get one that day:
  //   - rated the drop whose results just came out  -> their results + grade card (digest_daily)
  //   - skipped it, but rated the drop before        -> "you missed yesterday's drop" (digest_daily)
  //   - a new account that has not played yet        -> "today's records are open", first week only (daily_open)
  // Everyone else gets no daily email; the weekly update is their cadence. The October audit
  // that started this: 766 open notices a day, 4% clicked, 607 of 776 recipients had neither
  // clicked nor rated in 30 days.
  //
  // daily_open was the open notice to every active account; it is RETIRED for everyone but a
  // new A&R's first FIRST_WEEK_DAYS (`firstWeek`), and an explicit ON no longer widens it.
  daily_open:    { label: "Today's records are open (your first week)", channels: { email: 1 }, firstWeek: true },
  // digest_daily was opt-in (028) because it went to the whole list. Its audience is now only
  // the two groups above (enqueueDailyDigest narrows it), so it is ON by default; an explicit
  // OFF still wins, as does email_opt_out.
  digest_daily:  { label: 'Your daily results', channels: { email: 1 } },
  // digest_weekly (the Thursday mail) was RETIRED 2026-10-23 with the Wednesday show. Its old
  // prefs rows are ignored: a topic not listed here is never offered or sent.
};
// "Engaged" = signed in or rated within ENGAGED_DAYS (users.last_seen is stamped at both), or
// an account younger than NEW_ACCOUNT_DAYS (a new A&R gets the daily mail for two weeks to
// form the habit). WEEKLY_SUNSET_SENDS weekly mails with no activity since = stop sending;
// the preference stays for them to turn back on.
const ENGAGED_DAYS = 30;
const NEW_ACCOUNT_DAYS = 14;
const WEEKLY_SUNSET_SENDS = 4;
// A new A&R's first week: the only accounts the "records are open" email still reaches.
const FIRST_WEEK_DAYS = 7;
// Who the DAILY emails can reach on a given day: a first-week account, or someone active in the
// last DAILY_REACH_DAYS (users.last_seen is stamped at sign-in and at every rating). A drop's
// results come out 3 days after it opens, so 4 days covers "rated one of the last two drops".
// The weekly update's default goes to everyone outside this.
const DAILY_REACH_DAYS = 4;
function dailyReachSql(at = now()) {
  return { sql: '(u.first_seen >= ? OR u.last_seen >= ?)',
    params: [at - FIRST_WEEK_DAYS * 86400000, at - DAILY_REACH_DAYS * 86400000] };
}
// A FRAGMENT with its params, over users aliased `u`. Composes into audience queries by string
// append, so its '?'s bind by position in the final string (the toPg() rule).
function engagedSql(at = now()) {
  return { sql: '(u.last_seen >= ? OR u.first_seen >= ?)',
    params: [at - ENGAGED_DAYS * 86400000, at - NEW_ACCOUNT_DAYS * 86400000] };
}
const NOTIFY_CHANNELS = ['email', 'sms'];

// Is (topic, channel) a real, offered pair? Everything that writes prefs goes through this
// so a client can never invent a topic or subscribe to a channel a topic doesn't offer.
function notifyTopicOffers(topic, channel) {
  const t = NOTIFY_TOPICS[topic];
  return !!(t && t.channels[channel] !== undefined);
}
function notifyDefault(topic, channel) {
  const t = NOTIFY_TOPICS[topic];
  if (!t || t.channels[channel] === undefined) return null;
  return t.channels[channel] ? 1 : 0;
}

// Audience resolution for (topic, channel). Returns { sql, params } — a FRAGMENT, not
// rows — so senders can drop it straight into an `INSERT ... SELECT` the way
// /api/admin/notify/start already does, keeping the whole fan-out set-based (the #1 rule:
// never a per-user loop). Returns null when the channel isn't offered for the topic.
//
// "Absent row = default" happens inside the one query: the LEFT JOIN yields NULL for
// every user who never chose, and COALESCE substitutes the catalog default in place.
//
// THREE DIALECT TRAPS, all deliberate:
//  1. The default is INLINED as a literal 0/1 while `topic` stays a ? param. Postgres can
//     raise "could not determine data type of parameter" for COALESCE(int_col, $n)
//     because node-postgres sends params untyped. The literal comes from NOTIFY_TOPICS
//     via notifyDefault() and is always exactly 0 or 1, so it can't carry injection.
//  2. NOT `p.enabled = 1 OR p.enabled IS NULL` — that reads equivalent and is wrong: it
//     produces default-ON behaviour even for topics whose default is OFF.
//  3. `= 1`, not `IS TRUE` — the column is INTEGER on both engines.
//
// The channel gates are byte-identical to /api/admin/notify/start (including the
// LENGTH(phone) >= 7 quirk, which counts formatting characters) so audience counts stay
// consistent with the existing admin readout. Do not "improve" them here in isolation.
function notifyAudience(topic, channel) {
  const def = notifyDefault(topic, channel);
  if (def === null) return null;
  const join = `FROM users u
      LEFT JOIN notify_prefs p
             ON p.uid = u.uid AND p.topic = ? AND p.channel = '${channel}'`;
  if (channel === 'email') {
    const t = NOTIFY_TOPICS[topic];
    const eng = engagedSql();
    // email_bounced_at (043): the provider refused this address for good; no topic mails it.
    let sql = `${join}
     WHERE ${activeUserSql('u')}
       AND COALESCE(u.email_opt_out, 0) = 0
       AND u.email_bounced_at IS NULL
       AND u.email IS NOT NULL AND u.email != ''
       AND COALESCE(p.enabled, ${def}) = 1`;
    const params = [topic];
    // `(p.enabled = 1 OR x)`: NULL OR false is NULL, which WHERE treats as false — so a
    // default-on row is gated by x and an explicit ON row passes. Exactly the intent.
    if (t.engaged) { sql += `
       AND (p.enabled = 1 OR ${eng.sql})`; params.push(...eng.params); }
    // First week only, and only until they play (sessions_played counts the drops they joined).
    // Not widened by an explicit ON: the notice is retired for everyone else (2026-10-15).
    if (t.firstWeek) {
      sql += `
       AND u.first_seen >= ? AND COALESCE(u.sessions_played, 0) = 0`;
      params.push(now() - FIRST_WEEK_DAYS * 86400000);
    }
    if (t.nudge) {
      const reach = dailyReachSql();
      sql += `
       AND (p.enabled = 1 OR NOT ${reach.sql})`; params.push(...reach.params);
      // Sunset: sent weekly rows since the person was last seen. A row that went out BEFORE
      // their last activity does not count — they came back, the count starts over.
      sql += `
       AND (p.enabled = 1 OR (SELECT COUNT(*) FROM notify_recipients r JOIN notify_broadcasts b ON b.id = r.broadcast_id
                WHERE r.uid = u.uid AND r.channel = 'email' AND r.status = 'sent' AND b.kind = ?
                  AND COALESCE(r.sent_at, 0) > COALESCE(u.last_seen, 0)) < ${WEEKLY_SUNSET_SENDS})`;
      params.push(topic);
    }
    return { sql, params };
  }
  if (channel === 'sms') {
    return {
      sql: `${join}
     WHERE ${activeUserSql('u')}
       AND u.sms_marketing_consent = 1
       AND u.phone IS NOT NULL AND LENGTH(u.phone) >= 7
       AND COALESCE(p.enabled, ${def}) = 1`,
      params: [topic],
    };
  }
  return null;
}
// How many A&Rs would receive (topic, channel) right now. Bounded aggregate, admin-only
// callers — never on the boot or poll path.
// The mass announcement's audience, per channel, as {sql, params} fragments over `u`. The
// channel gates are the ones notifyAudience() uses (kept byte-equivalent on purpose); the
// 'engaged' flavour adds the activity gate. Bounced addresses are out of both.
function announcementAudience(which = 'engaged') {
  const eng = engagedSql();
  const gate = which === 'all' ? { sql: '', params: [] } : { sql: ` AND ${eng.sql}`, params: eng.params };
  return {
    email: { sql: `FROM users u WHERE ${activeUserSql('u')} AND COALESCE(u.email_opt_out,0) = 0 AND u.email_bounced_at IS NULL
            AND u.email IS NOT NULL AND u.email != ''${gate.sql}`, params: gate.params },
    sms: { sql: `FROM users u WHERE ${activeUserSql('u')} AND u.sms_marketing_consent = 1 AND u.phone IS NOT NULL AND LENGTH(u.phone) >= 7${gate.sql}`, params: gate.params },
  };
}

async function notifyAudienceCount(topic, channel) {
  const a = notifyAudience(topic, channel);
  if (!a) return null;
  const r = await db.get(`SELECT COUNT(*) AS c ${a.sql}`, a.params);
  return Number(r && r.c) || 0;
}

// Resolve one user's full preference set: the stored choice where they made one, the
// catalog default everywhere else. `smsEffective` lets the UI say "SMS is on but you
// haven't picked any topics" instead of silently doing nothing.
async function notifyPrefsFor(user) {
  const rows = await db.all('SELECT topic, channel, enabled FROM notify_prefs WHERE uid = ?', [user.uid]);
  const stored = new Map(rows.map(r => [`${r.topic}:${r.channel}`, Number(r.enabled) ? 1 : 0]));
  const topics = {};
  let anySms = false;
  for (const [topic, spec] of Object.entries(NOTIFY_TOPICS)) {
    const entry = { label: spec.label, channels: {} };
    for (const channel of NOTIFY_CHANNELS) {
      if (spec.channels[channel] === undefined) continue;
      const key = `${topic}:${channel}`;
      const on = stored.has(key) ? stored.get(key) : notifyDefault(topic, channel);
      entry.channels[channel] = !!on;
      if (channel === 'sms' && on) anySms = true;
    }
    topics[topic] = entry;
  }
  const smsConsent = user.sms_marketing_consent === 1 || user.sms_marketing_consent === true;
  const hasPhone = !!(user.phone && String(user.phone).replace(/\D/g, '').length >= 7);
  return {
    topics,
    emailOptOut: !!(user.email_opt_out === 1 || user.email_opt_out === true),
    smsConsent, hasPhone,
    // True only when a text could actually be delivered for at least one topic.
    smsEffective: smsConsent && hasPhone && anySms,
    smsPrefSet: user.sms_pref_set_at != null,
  };
}

// Write one preference. `source` is audit-only ('register' | 'prefs' | 'link').
async function setNotifyPref(uid, topic, channel, enabled, source) {
  if (!notifyTopicOffers(topic, channel)) return false;
  const val = enabled ? 1 : 0;
  await db.run(
    `INSERT INTO notify_prefs (uid, topic, channel, enabled, source, updated_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT (uid, topic, channel)
       DO UPDATE SET enabled = excluded.enabled, source = excluded.source, updated_at = excluded.updated_at`,
    [uid, topic, channel, val, source || null, now()]);
  return true;
}

// The registration checkbox: "Notify me when this and future rooms go live." Writes the
// room_live topic on BOTH channels (SMS stays inert without master consent + a phone).
//
// It deliberately does NOT stamp users.sms_pref_set_at. That flag means "this A&R made an
// explicit SMS MASTER decision in the contact center", and the registration flow is
// exactly where the phone-presence consent basis lives — so it must not disable itself.
// Consequence, and it's the intended one: the contact center is the durable override,
// while this checkbox is a fresh topic choice re-expressed at each registration.
//
// Callers pass the RAW body value: `undefined` means the client never sent the field, and
// we must write NOTHING (an older client must never silently unsubscribe anybody).
async function applyRegisterNotifyChoice(uid, raw) {
  if (raw === undefined || raw === null || !uid) return;
  const on = raw === true || raw === 1 || raw === '1' || raw === 'true';
  await setNotifyPref(uid, 'room_live', 'email', on, 'register');
  await setNotifyPref(uid, 'room_live', 'sms', on, 'register');
}

// ---- notification manage/unsubscribe link token ----
// A signed, URL-safe token that opens the contact center with no login, so every message
// we send can carry a working manage/unsubscribe link (CAN-SPAM, and plain decency).
//
// SCOPE IS THE WHOLE POINT: this authorizes the notify-prefs endpoints and NOTHING else.
// verifyNotifyLink() is standalone and is deliberately NOT called from resolveUserId(),
// userFromAuth(), participantFromReq(), platformAdmin() or canAdminSession() — so a
// leaked link can't reach /api/me/profile, an admin surface, or anything else BY
// CONSTRUCTION rather than by a checklist someone has to remember. It never mints an
// auth_tokens row and never sets a cookie: there is no upgrade path to a real session.
const NOTIFY_LINK_TTL = 30 * 24 * 60 * 60; // seconds; mirrors AUTH_TTL
const notifyLinkSecret = () => process.env.NOTIFY_LINK_SECRET || '';

function mintNotifyLink(uid) {
  const secret = notifyLinkSecret();
  if (!secret || !uid) return null;   // unconfigured → callers fall back to a login link
  const exp = Math.floor(now() / 1000) + NOTIFY_LINK_TTL;
  const msg = `np1.${uid}.${exp}`;
  const sig = crypto.createHmac('sha256', secret).update(msg).digest('base64url');
  return `${msg}.${sig}`;
}
// Full manage URL for a message footer, or the bare settings URL when links aren't
// configured (which still works — it just requires the normal email-code login).
function notifyManageUrl(base, uid) {
  const tok = mintNotifyLink(uid);
  return tok ? `${base}/profile#nt=${tok}` : `${base}/profile`;
}
// One-click unsubscribe target for the List-Unsubscribe header (2026-10-06): the inbox POSTs
// here with no page in between, so it must work with the token alone. Null when links are
// unconfigured — then the header is simply omitted and the footer link does the job.
function notifyUnsubscribeUrl(base, uid) {
  const tok = mintNotifyLink(uid);
  return tok ? `${base}/api/notify/unsubscribe?nt=${tok}` : null;
}
// Per-stream send options for a registered A&R's mail. `tag` names the stream to the provider.
function notifySendOpts(base, uid, tag) {
  return { tag, unsubscribe: notifyUnsubscribeUrl(base, uid) };
}
// The provider refused the ADDRESS (hard bounce, invalid, spam report, provider-side unsub):
// stamp users.email_bounced_at so every audience query skips it from now on. Best-effort and
// case-blind. Nothing clears it automatically (the email is the account's identity key and is
// not editable on the profile); the operator clears it by hand when an address is fixed.
async function noteEmailOutcome(dest, out) {
  if (!out || out.ok || !isDeadAddress(out.reject) || !dest) return false;
  try {
    const r = await db.run('UPDATE users SET email_bounced_at = ? WHERE LOWER(email) = LOWER(?) AND email_bounced_at IS NULL', [now(), String(dest)]);
    if (r.changes) console.warn(`[EMAIL] ${out.reject}: ${maskEmail(dest)} marked bounced`);
    return !!r.changes;
  } catch (e) { console.error('[EMAIL] bounce note failed:', e.message); return false; }
}

// Verify, cheapest-and-most-decisive first. Returns { uid } or { error, status }.
// Signature mismatch and malformed both return `bad_link` — never distinguish them.
async function verifyNotifyLink(req, url) {
  const secret = notifyLinkSecret();
  // Fails CLOSED: no default secret, no derivation from another secret, no permissive
  // "accept anything when unset". Header auth still works, so the contact center stays
  // fully usable by a logged-in A&R; only the no-login deep link is dark.
  if (!secret) return { error: 'notify_links_unconfigured', status: 503 };
  const raw = (req.headers['x-notify-link'] || (url && url.searchParams.get('nt')) || '').toString();
  if (!raw) return { error: 'bad_link', status: 401 };
  const parts = raw.split('.');
  if (parts.length !== 4 || parts[0] !== 'np1') return { error: 'bad_link', status: 401 };
  const [, uid, exp, sig] = parts;
  if (!/^[A-Za-z0-9_-]{6,32}$/.test(uid)) return { error: 'bad_link', status: 401 };
  if (!/^\d{1,12}$/.test(exp)) return { error: 'bad_link', status: 401 };
  if (Number(exp) * 1000 < now()) return { error: 'link_expired', status: 401 };
  const expected = crypto.createHmac('sha256', secret).update(`np1.${uid}.${exp}`).digest('base64url');
  // The length pre-check is MANDATORY — timingSafeEqual throws on unequal lengths.
  if (sig.length !== expected.length
      || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return { error: 'bad_link', status: 401 };
  }
  const u = await db.get('SELECT * FROM users WHERE uid = ?', [uid]);
  if (!u) return { error: 'bad_link', status: 401 };
  if (u.blocked === 1 || u.blocked === true) return { error: 'account_suspended', status: 403 };
  if (userClosed(u)) return { error: 'account_closed', status: 403 };
  return { uid: u.uid, user: u };
}

// A second signed link kind, `rf1`, opens the A&R's OWN /refer page from an email or text
// with no login on that device — the same shape and secret as the manage link, and the same
// discipline: prefs-scope was "read masked contact, never change the phone"; refer-scope is
// "read your own links, totals and graphics" and nothing else. Never wired into
// resolveUserId; the two endpoints that accept it check it explicitly.
function mintReferLink(uid) {
  const secret = notifyLinkSecret();
  if (!secret || !uid) return null;
  const exp = Math.floor(now() / 1000) + NOTIFY_LINK_TTL;
  const msg = `rf1.${uid}.${exp}`;
  return `${msg}.${crypto.createHmac('sha256', secret).update(msg).digest('base64url')}`;
}
function referPageUrl(base, uid) {
  const tok = mintReferLink(uid);
  return tok ? `${base}/account#rt=${tok}` : `${base}/account`;
}
async function verifyReferLink(req, url) {
  const secret = notifyLinkSecret();
  if (!secret) return { error: 'refer_links_unconfigured', status: 503 };
  const raw = (req.headers['x-refer-link'] || (url && url.searchParams.get('rt')) || '').toString();
  if (!raw) return { error: 'bad_link', status: 401 };
  const parts = raw.split('.');
  if (parts.length !== 4 || parts[0] !== 'rf1') return { error: 'bad_link', status: 401 };
  const [, uid, exp, sig] = parts;
  if (!/^[A-Za-z0-9_-]{6,32}$/.test(uid) || !/^\d{1,12}$/.test(exp)) return { error: 'bad_link', status: 401 };
  if (Number(exp) * 1000 < now()) return { error: 'link_expired', status: 401 };
  const expected = crypto.createHmac('sha256', secret).update(`rf1.${uid}.${exp}`).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return { error: 'bad_link', status: 401 };
  const u = await db.get('SELECT * FROM users WHERE uid = ?', [uid]);
  if (!u) return { error: 'bad_link', status: 401 };
  if (u.blocked === 1 || u.blocked === true) return { error: 'account_suspended', status: 403 };
  if (userClosed(u)) return { error: 'account_closed', status: 403 };
  return { uid: u.uid, user: u };
}
// Either token, or a refer link. Used ONLY by the account page's own reads — /api/me/account,
// /api/me/results and the grade card (the results email opens the results section) —
// all of them read the caller's OWN account-page data and write nothing.
async function resolveReferUid(req, url) {
  const uid = await resolveUserId(req);
  if (uid) return uid;
  const v = await verifyReferLink(req, url);
  return v.error ? null : v.uid;
}

// Merge tokens for the operator's announcements (2026-09-18): [first name], [card link],
// [submit link], [join link]. Case-insensitive, spaces optional ([firstname] works). In the
// HTML email the text around a token is escaped and a link token becomes a real anchor; in
// text and SMS the values drop in bare. Unknown [brackets] pass through untouched, so a
// message that uses brackets for its own reasons is not mangled.
const NOTIFY_TOKEN_RE = /\[\s*(first\s*name|card\s*link|submit\s*link|join\s*link)\s*\]/gi;
// The announcement body cap. 1,000 was a text-message-sized limit that silently clipped a
// sectioned email (2026-09-20); the column is TEXT, and a long body sent to SMS is one MMS.
const NOTIFY_MESSAGE_MAX = 6000;
function renderNotifyTokens(text, vals, html) {
  const key = k => k.toLowerCase().replace(/\s+/g, '');
  const out = [];
  let last = 0;
  const src = String(text == null ? '' : text);
  for (const m of src.matchAll(NOTIFY_TOKEN_RE)) {
    const before = src.slice(last, m.index);
    out.push(html ? escapeHtml(before) : before);
    const k = key(m[1]);
    const v = k === 'firstname' ? (vals.firstName || 'A&R')
      : k === 'cardlink' ? vals.cardLink : k === 'submitlink' ? vals.submitLink : vals.joinLink;
    if (html && k !== 'firstname') out.push(`<a href="${escapeHtml(v || '')}" style="color:#4bb749">${escapeHtml(v || '')}</a>`);
    else out.push(html ? escapeHtml(v || '') : (v || ''));
    last = m.index + m[0].length;
  }
  const tail = src.slice(last);
  out.push(html ? escapeHtml(tail) : tail);
  return out.join('');
}
// One announcement, rendered for ONE recipient: subject, HTML email, plain-text email and
// the SMS body. The footer is per-recipient (the manage link is signed with their uid), and
// tokens are per recipient too: their first name and the three links that carry their uid.
// The card link is a signed deep link into /account (no login on the device the email lands
// on); without NOTIFY_LINK_SECRET it degrades to the plain page, which asks for a code.
// Shared by the real send loop and the "send test to me" route so the two can never differ.
async function renderAnnouncement(bc, uid, base) {
  const manage = notifyManageUrl(base, uid);
  const usesTokens = NOTIFY_TOKEN_RE.test(bc.message + ' ' + (bc.subject || ''));
  NOTIFY_TOKEN_RE.lastIndex = 0;
  let vals = {};
  if (usesTokens) {
    const u = await db.get('SELECT name FROM users WHERE uid = ?', [uid]);
    const links = referralLinks(uid);
    vals = { firstName: firstNameOf(u && u.name), cardLink: referPageUrl(base, uid), submitLink: links.submit, joinLink: links.join };
  }
  const subject = usesTokens ? renderNotifyTokens(bc.subject || 'The A&R Room', vals, false) : (bc.subject || 'The A&R Room');
  const bodyText = usesTokens ? renderNotifyTokens(bc.message, vals, false) : bc.message;
  const bodyHtml = usesTokens ? renderNotifyTokens(bc.message, vals, true) : escapeHtml(bc.message);
  const html = `<div style="background:#0d0b16;padding:32px 20px;font-family:sans-serif">
      <div style="max-width:520px;margin:0 auto;background:#171328;border:1px solid #2e2750;border-radius:16px;padding:26px">
        <p style="font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:#4bb749;font-weight:700;margin:0 0 14px">The A&amp;R Room</p>
        <div style="font-size:15px;line-height:1.6;color:#f3f0fb">${bodyHtml.replace(/\n/g, '<br>')}</div>
        <p style="font-size:12px;color:#6f688f;margin:22px 0 0">Makin' It Magazine · The A&amp;R Room · <a href="https://anr.makinitmag.com" style="color:#6d5fe0">anr.makinitmag.com</a></p>
        ${notifyFooterHtml(manage)}
      </div></div>`;
  // The SMS branch once carried NO opt-out language, unlike the go-live and artist texts;
  // smsFooter() is what fixed that.
  return { subject, html, text: `${bodyText}\n\n${notifyFooterText(manage)}`, sms: `${bodyText}\n${smsFooter(manage)}` };
}

function firstNameOf(name) {
  return (name || '').toString().trim().split(/\s+/)[0] || '';
}

// Footers that make every message we send carry a working way out. `manage` comes from
// notifyManageUrl(), so it deep-links straight into the contact center when
// NOTIFY_LINK_SECRET is configured and degrades to a login-gated /profile when it isn't.
function notifyFooterHtml(manage) {
  return `<p style="color:#6f688f;font-size:12px;margin:22px 0 0;border-top:1px solid #2e2750;padding-top:12px">
    You're getting this as a registered A&amp;R of The A&amp;R Room.
    <a href="${manage}" style="color:#6d5fe0">Manage your notifications</a>.</p>`;
}
function notifyFooterText(manage) {
  return `Manage your notifications: ${manage}`;
}
// SMS footer. "Reply STOP" is the legally sufficient opt-out; the link is a convenience,
// and it can push a message into a second billed segment — drop it here if that ever
// matters more than the convenience.
function smsFooter(manage) {
  return `Reply STOP to opt out. Manage: ${manage}`;
}

// ---- Transactional texts are CONSERVATIVE (operator, 2026-09-20) ----
// GSM-7 only and inside one 160-character segment wherever the message allows it: say what
// has to be said, no emoji, no em dashes, no curly quotes (any of those turns the whole text
// UCS-2 and splits it at 70). A text that HAS to exceed a segment (two links, say) goes as
// MMS by sms.js's rule, and then it may use the room; it still stays GSM-7 here so the
// switch is driven by length alone and a future edit does not flip it by accident.
// Both builders are pure and unit-tested against isGsm7 / SMS_SINGLE_SEGMENT.
function fitSmsTitle(title, roomFor) {
  // Trim a long record title so the whole text stays in one segment; "..." not "…" (GSM-7).
  const t = String(title || '').replace(/[^\x00-\x7F]/g, '').replace(/\s+/g, ' ').trim() || 'your record';
  if (t.length <= roomFor) return t;
  return t.slice(0, Math.max(roomFor - 3, 1)).trimEnd() + '...';
}
function artistNoticeSmsBody(what, title) {
  const frame = `The ${what}: "" has been rated. Your Track Report is in your email. Reply STOP to opt out.`;
  return `The ${what}: "${fitSmsTitle(title, SMS_SINGLE_SEGMENT - frame.length)}" has been rated. Your Track Report is in your email. Reply STOP to opt out.`;
}
function goLiveSmsBody(name, url, manage) {
  // Two links (the room and the signed manage link) do not fit a single segment, so this
  // one is an MMS by length; it is still plain GSM-7 so nothing else decides that.
  const n = String(name || 'The A&R Room').replace(/[^\x00-\x7F]/g, '').replace(/\s+/g, ' ').trim() || 'The A&R Room';
  return `${n} is live in The A&R Room. Rate records and predict the room: ${url}\n${smsFooter(manage)}`;
}

// Mask helpers for the token-authed read: a link holder sees enough to recognise the
// account, never enough to harvest it (PII rule).
function maskEmail(e) {
  const s = String(e || '');
  const at = s.indexOf('@');
  if (at < 1) return '';
  return s[0] + '•••' + s.slice(at);
}
function maskPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  return d.length >= 4 ? '••• ' + d.slice(-4) : '';
}
// Does this user have a given feature? Admin = always; host = per-grant; anyone else = no.
function hasPerm(user, key) { return !!(user && (user.role === 'admin' || (user.role === 'host' && effectivePerms(user)[key]))); }
// Gate for session-management features: block ONLY an identity host that lacks the grant.
// Admins and legacy per-session-token callers (no identity user) pass through unchanged.
function blockedByPerm(user, key) { return !!(user && user.role === 'host' && !effectivePerms(user)[key]); }

// Whether a host is included in the giveaway program (opt-out: NULL/1 = in, 0 = out).
function hostGiveawayEligible(user) { return !!(user && user.giveaway_eligible !== 0); }
// Giveaway context for a session's play page: the series it competes in + a PII-safe top
// board, but ONLY when the session is tagged into a series AND its owner is eligible
// (admin always; host per flag; legacy admin-token sessions with no owner count as Makin'
// It's own). Returns null when the session is not in a series. No prize is attached since
// 2026-10-23 (no giveaways advertised; the play page no longer shows a hook). Points are already public
// (homepage board) — this never exposes the sealed round average/split.
async function giveawayContext(session) {
  if (!session || !session.series_id) return null;
  let ownerEligible = true; // no owner_uid = legacy admin-token session (Makin' It's own)
  if (session.owner_uid) {
    const owner = await db.get('SELECT role, giveaway_eligible FROM users WHERE uid = ?', [session.owner_uid]);
    if (!owner) ownerEligible = false;
    else if (owner.role === 'admin') ownerEligible = true;
    else if (owner.role === 'host') ownerEligible = hostGiveawayEligible(owner);
    else ownerEligible = false; // a plain player shouldn't own a session post-gate
  }
  if (!ownerEligible) return null;
  const ser = await db.get('SELECT id, title, status FROM series WHERE id = ?', [session.series_id]);
  if (!ser) return null;
  return { series_id: ser.id, title: ser.title, status: ser.status, board: await homeSeriesBoard(ser.id) };
}

// Can this request administer this session? True if:
//   - the user is logged in AND (role 'admin' OR they own the session), OR
//   - the legacy per-session admin token matches (back-compat / fallback).
// Returns the session row when allowed, else null.
async function canAdminSession(req, sessionId) {
  const session = await db.get('SELECT * FROM sessions WHERE id = ?', [sessionId]);
  if (!session) return null;
  const user = await userFromAuth(req);
  if (user && (user.role === 'admin' || session.owner_uid === user.uid)) return session;
  // legacy fallback: per-session admin token
  const tok = req.headers['x-admin-token'];
  if (tok && tok === session.admin_token) return session;
  return null;
}

// Platform admin (the role) — for platform-scope operations with no room context
// (global banners, system settings, SMS test).
async function platformAdmin(req) {
  const u = await userFromAuth(req);
  return (u && u.role === 'admin') ? u : null;
}

// ---------- state builders ----------
// Fetch a banner's public shape by id, or null. Returns the id + link; the
// image itself is served separately via /api/banner/image to keep the frequent
// player-state polls small.
async function getBanner(bannerId) {
  if (!bannerId) return null;
  const b = await db.get('SELECT id, link_url FROM banners WHERE id = ?', [bannerId]);
  return b ? { id: b.id, image: `/api/banner/image?id=${b.id}`, link: b.link_url || null } : null;
}

// Resolve which banner to show, most-specific wins:
//   session (session.banner_id) -> global default -> none.
// (A per-song level existed briefly; it was cut as over-engineering. rounds.banner_id
// stays in the schema, dormant.)
async function resolveBanner(session) {
  if (session && session.banner_id) {
    const b = await getBanner(session.banner_id);
    if (b) return b;
  }
  const globalId = (await db.get("SELECT v FROM settings WHERE k = 'global_banner_id'"))?.v;
  if (globalId) {
    const b = await getBanner(globalId);
    if (b) return b;
  }
  return null;
}

// The ad slot every player surface carries: the room's own banner -> the Revive zone (when
// configured) -> the global banner. `zone` is 'lobby' or 'game'. All public data (banner
// image URL + link, Revive zone id) — no PII.
async function adSlotFor(session, zone) {
  const own = session.banner_id ? await getBanner(session.banner_id) : null;
  if (own) return { banner: own };
  const rv = await getReviveCfg();
  if (rv) return { revive: { base: rv.base, zone: rv[zone] } };
  return { banner: await resolveBanner(session) }; // banner_id is null here -> global level
}

// The round that is actually "in play" right now: a live vote, a just-closed
// tally, or the most-recently ratified result. Pending (queued) rounds are NOT
// active — they live in the queue until the admin opens one. This is what keeps
// queuing a second song from hijacking the screen.
// 'listening' (030) is a round that's OPEN but not yet taking votes — the record is on the
// overlay and in everyone's hands while it plays, and the clock only starts when the host
// opens voting. That's what makes the voting window uniform: nobody can rate three bars in,
// and everyone gets the same countdown. It sorts ahead of everything else because a
// listening round is the one the room is currently looking at.
async function activeRound(sessionId) {
  return db.get(
    `SELECT * FROM rounds WHERE session_id = ? AND status IN ('listening','voting','closed','ratified')
     ORDER BY CASE status WHEN 'listening' THEN 0 WHEN 'voting' THEN 1 WHEN 'closed' THEN 2 ELSE 3 END,
              idx DESC LIMIT 1`,
    [sessionId]
  );
}

// The queue: songs added but not yet played, in the order they'll be opened.
async function queuedRounds(sessionId) {
  return db.all(
    `SELECT * FROM rounds WHERE session_id = ? AND status = 'pending' ORDER BY queue_pos ASC, idx ASC`,
    [sessionId]
  );
}

// ---------- the staged round machine (one button drives the show) ----------
// Open Round -> Open Voting -> Ratify -> Open Round. ONE implementation, called by both the
// console's big button and the Stream Deck's /api/control/advance, so a physical key and the
// screen can never disagree about what the next press does.
//
// Ratify is DOUBLE-PRESSED. It's the only irreversible step in the loop (it computes points
// and flips every player to results), and a Stream Deck is a physical key that gets leaned
// on mid-song. First press arms, second within the window commits.
const ADVANCE_ARM_MS = 8000;

// What the next press will do, without doing it. Powers the button's label on both surfaces
// and the /api/control/state readout.
async function nextStage(sessionId, session = null) {
  // A&R Daily runs on the clock, not on a button. Every record of the day is already open,
  // and there is no "next" to advance to — so the console's Advance button and the Stream
  // Deck both get an explicit no-op rather than opening, re-numbering or ratifying a drop
  // round out from under a live window.
  const s = session || await db.get('SELECT mode FROM sessions WHERE id = ?', [sessionId]);
  if (isAsync(s)) return { action: 'none', round: null, label: 'A&R Daily — runs on the clock' };
  const r = await activeRound(sessionId);
  if (r && r.status === 'listening') return { action: 'vote', round: r, label: 'Open Voting' };
  if (r && (r.status === 'voting' || r.status === 'closed')) return { action: 'ratify', round: r, label: 'Ratify — tally the room' };
  const q = (await queuedRounds(sessionId))[0] || null;
  if (q) return { action: 'open', round: q, label: 'Open Round' };
  return { action: 'none', round: null, label: 'Nothing queued' };
}

// Stage a review-site push as a real queued round in an auto-fill room.
//
// 031 filled the console's FORM, which the server never sees — so the Stream Deck's Advance
// had nothing to open ("Nothing queued"). Staging it here is what makes a pushed song
// openable from the deck without touching the console. It is STAGED, not opened: a pending
// round is host-only, takes no votes, and reaches the room only via an explicit Advance.
//
// Returns the round id, or null when the push isn't stageable (no title, or the room is
// running Versus rounds — a single review submission isn't an A/B matchup, so those rooms
// keep the form-fill only).
async function stageIngestRound(session, rec) {
  if (!rec || !rec.title) return null;
  // NEVER stage into a drop. This function's newest-push-wins DELETE targets pending rounds
  // by session, and the /api/ingest/submission fan-out selects every live ingest_auto room —
  // so without this guard one stray /review push could delete a record out of a running day.
  // Drop rounds also carry ingest_ref rather than ingest_at, which is the second, independent
  // half of that guard.
  if (isAsync(session)) return null;
  // Same poll-type resolution as /api/admin/round: the last round's type wins, then the
  // room default — so a room mid-Versus doesn't get a rating round injected behind it.
  const last = await db.get('SELECT poll_type FROM rounds WHERE session_id = ? ORDER BY created_at DESC LIMIT 1', [session.id]);
  const pt = (last && last.poll_type) || (session.poll_type === 'binary' ? 'binary' : 'rating');
  if (pt === 'binary') return null;
  // Newest push wins (the operator's rule for the form, applied to the queue): replace the
  // previous auto-staged record if it's still waiting, rather than stacking up songs that
  // were pushed past and never played. Only ever touches PENDING auto-staged rows — a round
  // the host already opened, or one they typed themselves, is never in scope.
  await db.run("DELETE FROM rounds WHERE session_id = ? AND status = 'pending' AND ingest_at IS NOT NULL", [session.id]);
  const maxPos = (await db.get("SELECT COALESCE(MAX(queue_pos),0) AS m FROM rounds WHERE session_id = ? AND status = 'pending'", [session.id])).m;
  const rid = id(9);
  await db.run(
    `INSERT INTO rounds (id, session_id, idx, queue_pos, poll_type, song_title, song_artist, song_note, giveaway,
       artist_email, artist_phone, artist_note, play_url, artist_instagram, artist_profile_url,
       ingest_ref, ingest_url, scout_drupal_uid, song_stage, uses_ai, hot100, status, ingest_at, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'pending', ?, ?)`,
    [rid, session.id, 0, Number(maxPos) + 1, 'rating', rec.title, rec.artist || '',
     rec.instagram ? ('IG: @' + rec.instagram) : '', '',
     cleanArtistEmail(rec.email), cleanArtistPhone(rec.phone),
     rec.note || null, cleanPlayUrl(rec.playUrl), rec.instagram || null, rec.profileUrl || null,
     rec.ref || null, cleanUrl(rec.url), rec.scoutUid || null,
     songStageOf(rec.stage), usesAiOf(rec.usesAi), hot100Of(rec.hot100),
     Number(rec.at) || now(), now()]
  );
  return rid;
}

function clearAdvanceArm(sessionId) {
  return db.run('UPDATE sessions SET advance_armed_at = NULL, advance_armed_round = NULL WHERE id = ?', [sessionId]);
}

// Ratify + every side effect that must ride with it. Extracted so the console route and the
// staged advance share one path — a second copy would drift, and the copy that forgot to
// push the board would be silently wrong.
async function ratifyAndPublish(round, session) {
  if (round.status === 'voting' || round.status === 'listening') {
    await db.run("UPDATE rounds SET status = 'closed' WHERE id = ?", [round.id]);
  }
  const out = await ratifyRound(round);
  // Referral and scouting points are RETIRED (Kelby, 2026-11-21): A&R points come only from
  // listening and rating, plus the completion, live-show and streak bonuses. Points already
  // paid for referrals and scouting stay on the board; nothing produces new ones.
  // A tournament poll: the side with more votes advances in the bracket (045).
  if (round.tournament_match_id) {
    try { await tournaments.onRoundRatified(round); }
    catch (e) { console.error('[tournament] advance failed:', e.message); }
  }
  // Compute the public series board ONCE here and push it as payload, so every connected
  // homepage applies it directly instead of each re-fetching + recomputing (O(1) at scale).
  let lbData = null;
  if (session.series_id) {
    try { lbData = { series: { id: session.series_id, leaderboard: await homeSeriesBoard(session.series_id) } }; }
    catch (e) { console.error('[realtime] series board compute failed:', e.message); }
  }
  await realtime.publish(session.id, 'leaderboard', lbData);
  return { ok: true, poll_type: out.poll_type, room_average: out.room_average ?? null,
    split_a: out.split_a ?? null, players: out.ranked.length };
}

// Drive the room forward one stage. `minutes` only applies to the vote stage.
async function advanceRoom(session, { minutes = null } = {}) {
  const sessionId = session.id;
  // One cut here covers BOTH callers — the console's big button and /api/control/advance —
  // so a Stream Deck press can never drive a drop.
  if (isAsync(session)) return { ok: false, action: 'none', error: 'A&R Daily runs on the clock — there is nothing to advance' };
  const stage = await nextStage(sessionId, session);
  if (stage.action === 'none') return { ok: false, action: 'none', error: 'Nothing queued — add a record first' };
  const round = stage.round;

  if (stage.action === 'open') {
    // The round number is assigned when it actually STARTS, not when it was queued — so a
    // reordered or deleted queue never leaves a gap in the numbering the room sees.
    const started = (await db.get(
      "SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status IN ('listening','voting','closed','ratified')",
      [sessionId])).c;
    // closes_at stays NULL: a listening round has no clock, and that's exactly the point.
    await db.run("UPDATE rounds SET status = 'listening', idx = ?, opens_at = ?, closes_at = NULL WHERE id = ?",
      [Number(started) + 1, now(), round.id]);
    if (session.status === 'upcoming') {
      await db.run("UPDATE sessions SET status = 'live', scheduled_at = COALESCE(scheduled_at, ?) WHERE id = ?", [now(), sessionId]);
    }
    await clearAdvanceArm(sessionId);
    await realtime.publish(sessionId, 'round');
    return { ok: true, action: 'open', status: 'listening', roundId: round.id,
      idx: Number(started) + 1, title: round.song_title || '', next: 'vote' };
  }

  if (stage.action === 'vote') {
    const dur = clampMinutes(minutes != null ? minutes
      : (session.default_minutes != null ? session.default_minutes : DEFAULT_MINUTES)) * 60 * 1000;
    const closes = now() + dur;
    await db.run("UPDATE rounds SET status = 'voting', closes_at = ? WHERE id = ?", [closes, round.id]);
    await clearAdvanceArm(sessionId);
    await realtime.publish(sessionId, 'round');
    return { ok: true, action: 'vote', status: 'voting', roundId: round.id,
      idx: round.idx, title: round.song_title || '', closes_at: closes, next: 'ratify' };
  }

  // ---- ratify: arm on the first press, commit on the second ----
  // Re-read the arm from the DB rather than trusting the caller's `session` row, which may
  // predate the arming press by a whole request on a different serverless instance.
  const armRow = await db.get('SELECT advance_armed_at, advance_armed_round FROM sessions WHERE id = ?', [sessionId]);
  const armed = !!armRow && armRow.advance_armed_round === round.id
    && Number(armRow.advance_armed_at || 0) > now() - ADVANCE_ARM_MS;
  if (!armed) {
    await db.run('UPDATE sessions SET advance_armed_at = ?, advance_armed_round = ? WHERE id = ?',
      [now(), round.id, sessionId]);
    return { ok: true, action: 'ratify', confirmNeeded: true, armed: true, roundId: round.id,
      idx: round.idx, title: round.song_title || '', armMs: ADVANCE_ARM_MS, next: 'ratify' };
  }
  await clearAdvanceArm(sessionId);
  const out = await ratifyAndPublish(round, session);
  return { ...out, action: 'ratify', confirmNeeded: false, roundId: round.id, idx: round.idx, next: 'open' };
}

// End-of-session recap for one player: the big shareable reveal. Computed only
// when the session has ended. Poll type is PER-ROUND now, so a recap can span both
// mechanics — everything is reported on ONE unified Accuracy % axis (+ an absolute
// grade banded off it), with the A/B rounds also broken out into a separate card.
// `detail` adds a round-by-round breakdown for the daily scorecard and the A&R digest.
// It is OFF by default so the polled live payload stays byte-identical for its only
// existing caller, and it costs no extra query — every column is already in `mine`.
async function buildRecap(participant, { detail = false } = {}) {
  const sessionId = participant.session_id;
  // Each ratified round the player voted in, WITH its poll_type + the fields the
  // Versus card needs (their pick/split + the round's actual split).
  const mine = await db.all(
    `SELECT v.points, v.err, v.rank, v.tier, v.pick, v.predict_split, v.taste, v.predict,
            r.idx, r.poll_type, r.song_title, r.song_artist, r.option_b_title, r.option_b_artist,
            r.room_average, r.split_a
       FROM votes v JOIN rounds r ON r.id = v.round_id
      WHERE v.participant_id = ? AND r.status = 'ratified' ORDER BY r.idx ASC`,
    [participant.id]
  );
  const roundsPlayed = mine.length;
  const totalRounds = (await db.get("SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status = 'ratified'", [sessionId])).c;

  // Accuracy %: each round's error becomes a distance on its OWN scale (9 rating /
  // 100 binary), so a mixed session averages cleanly onto one 0..100 axis. 2 dp.
  const scaleFor = pt => (pt === 'binary' ? 100 : 9);
  const accOf = rows => rows.length
    ? Math.round((rows.reduce((a, m) => a + roundAccuracy(m.err, scaleFor(m.poll_type)), 0) / rows.length) * 100) / 100
    : null;
  const ratingRows = mine.filter(m => m.poll_type !== 'binary');
  const binaryRows = mine.filter(m => m.poll_type === 'binary');
  const accuracy = accOf(mine);
  const grade = gradeForAccuracy(accuracy); // absolute, always present when they played

  let bullseyes = 0, best = null;
  if (roundsPlayed) {
    bullseyes = mine.filter(m => m.tier === 'bullseye').length;
    best = mine.reduce((b, m) => (b == null || m.points > b.points ? m : b), null);
  }

  // Points-based percentile / rank across the whole room (poll-type-agnostic).
  const all = await db.all('SELECT id, total_points FROM participants WHERE session_id = ? AND verified = 1', [sessionId]);
  const totals = all.map(p => p.total_points).sort((a, b) => a - b);
  const mineTotal = participant.total_points;
  let percentile = null, rank = null, fieldSize = totals.length;
  if (fieldSize > 0) {
    const below = totals.filter(t => t < mineTotal).length;
    percentile = Math.round((below / fieldSize) * 100);
    const sortedDesc = [...all].sort((a, b) => b.total_points - a.total_points);
    rank = sortedDesc.findIndex(p => p.id === participant.id) + 1;
  }

  // Separate Versus card: the player's A/B rounds (self-contained, not comparable to
  // a 0–9 score). Empty on a pure-rating night — the client hides the card then.
  const versusRounds = binaryRows.map(m => ({
    idx: m.idx, song_a: m.song_title, song_b: m.option_b_title,
    my_pick: m.pick, my_split: m.predict_split,
    actual_split_a: m.split_a != null ? Number(m.split_a) : null, err: m.err,
  }));

  const out = {
    name: participant.name,
    accuracy,                                    // unified 0..100, 2dp (null if no rounds)
    grade,                                       // absolute letter (null if no rounds)
    accuracyByType: { rating: accOf(ratingRows), versus: accOf(binaryRows) },
    totalPoints: mineTotal,
    roundsPlayed, totalRounds,
    rank, fieldSize, percentile,
    bullseyes,
    best: best ? { idx: best.idx, song_title: best.song_title, points: best.points } : null,
    versusRounds,
  };
  // The round-by-round breakdown. THE SEAL IS SATISFIED HERE and nowhere earlier: every
  // row is a RATIFIED round, so room_average already exists and is already public. Nothing
  // in this block may ever be moved to a pre-ratify code path.
  //
  // votes.tier IS the emoji/colour key — tierForError() (scoring.js) emits exactly five
  // values, so the renderer maps five names and there is no second source of truth for
  // what counts as "sharp".
  if (detail) {
    out.rounds = ratingRows.map(m => ({
      idx: m.idx, song_title: m.song_title, song_artist: m.song_artist,
      taste: m.taste, predict: m.predict == null ? null : Number(m.predict),
      room_average: m.room_average == null ? null : Number(m.room_average),
      err: m.err == null ? null : Number(m.err),
      points: Number(m.points) || 0, tier: m.tier,
    }));
  }
  return out;
}

// How far through the day this A&R is. The denominator is LIVE (whatever the day currently
// holds) rather than a stored 16 — the day is variable in size, and deleting a zero-vote
// record must shrink it rather than make completion unreachable for everyone at n-1.
//
// A REPORTED RECORD COUNTS AS HANDLED. If it stayed in the numerator's way, reporting an
// unplayable track honestly would strand the reporter one short of their bonus — which
// teaches people to say nothing about dead links, the exact opposite of why the button
// exists. The obvious abuse (report everything, collect the bonus for nothing) is closed by
// the cap in /api/report-round, not here.
//
// Two indexed COUNTs plus one NOT EXISTS, all bounded by the day's size — constant work per
// call, nothing that scales with the row count.
async function asyncHandled(participant, session) {
  const total = Number((await db.get(
    "SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status IN ('voting','closed','ratified')",
    [session.id])).c) || 0;
  const v = await db.get(
    `SELECT COUNT(*) AS c, MAX(v.locked_at) AS last FROM votes v JOIN rounds r ON r.id = v.round_id
      WHERE v.participant_id = ? AND r.session_id = ?`, [participant.id, session.id]);
  // Two different counts, deliberately.
  //   reportsTotal  — every report this A&R filed today. This is what the CAP counts, because
  //                   a report is console noise whether or not it also earned them a skip.
  //   reported      — reports on records they did NOT rate. Only these advance the day, since
  //                   the two sets can overlap (nothing stops an A&R rating a track and then
  //                   reporting that the link later went dead) and that must not double-count.
  const rp = await db.get(
    `SELECT COUNT(*) AS c, MAX(rr.created_at) AS last FROM round_reports rr
       JOIN rounds r ON r.id = rr.round_id
      WHERE rr.participant_id = ? AND r.session_id = ?
        AND r.status IN ('voting','closed','ratified')`,
    [participant.id, session.id]);
  const rpFree = await db.get(
    `SELECT COUNT(*) AS c FROM round_reports rr
       JOIN rounds r ON r.id = rr.round_id
      WHERE rr.participant_id = ? AND r.session_id = ?
        AND r.status IN ('voting','closed','ratified')
        AND NOT EXISTS (SELECT 1 FROM votes v2 WHERE v2.round_id = rr.round_id AND v2.participant_id = rr.participant_id)`,
    [participant.id, session.id]);
  const voted = Number(v.c) || 0;
  const reported = Number(rpFree.c) || 0;
  return {
    total, voted, reported, reportsTotal: Number(rp.c) || 0, handled: voted + reported,
    // The instant they actually finished the day, which is the LATER of their last rating and
    // their last report. Used for the completion tier — see maybeAwardCompletionBonus.
    last: Math.max(Number(v.last) || 0, Number(rp.last) || 0) || null,
  };
}

// The admin rating window for THIS participant on THIS drop: { until } when the public close
// has passed, the day has not been claimed for tally, the schedule allows a window, it has not
// ended, and the participant's account is a platform admin. Null for everyone and everything
// else. One rule for the vote route and the player state.
async function adminGraceFor(participant, session, ts = null) {
  if (!participant || !participant.user_id || !isAsync(session)) return null;
  const at = ts != null ? Number(ts) : now();
  const closes = Number(session.window_closes_at) || 0;
  if (!closes || at < closes) return null;
  if ((session.async_state || 'scheduled') !== 'open') return null;
  const sched = await dailySchedule();
  const until = dropGraceEndAt(session, sched);
  if (!(sched.adminGraceMin > 0) || at >= until) return null;
  const u = await db.get('SELECT role, blocked FROM users WHERE uid = ?', [participant.user_id]);
  if (!u || u.role !== 'admin' || u.blocked) return null;
  return { until, untilLabel: etClockLabel(until), closesLabel: etClockLabel(closes) };
}

// ---- the live reveal: pure computation off the votes as they stand ----
const TRACK_PAGE_LABELS = { decision: 'The decision', split: 'The split', against: 'Against the room', whofor: 'Who it is for',
  setup: 'Setup vs record', next: 'What now', comments: 'Comments', share: 'Share' };

// Resolve a platform admin from EITHER token: the account token (console) or a per-session
// player token (the daily page). The role is read off users, never trusted from the token.
async function adminFromAnyToken(req) {
  const u = await platformAdmin(req);
  if (u) return u;
  const part = await participantFromReq(req);
  if (!part || !part.user_id) return null;
  const pu = await db.get('SELECT * FROM users WHERE uid = ?', [part.user_id]);
  return pu && pu.role === 'admin' && !pu.blocked ? pu : null;
}
async function dailyOverlayState(uid) {
  const row = await db.get('SELECT v FROM settings WHERE k = ?', ['daily_overlay:' + uid]);
  if (!row || !row.v) return null;
  try { return JSON.parse(row.v); } catch { return null; }
}
async function setDailyOverlayState(uid, state) {
  await db.run('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v',
    ['daily_overlay:' + uid, JSON.stringify(state)]);
}
// THE "NOW RATING" STRIP (2026-11-04, operator: "show the current song, artist, and IG in the
// overlay instead of having the phone screen on stream"). Its own state row, separate from the
// reveal, so it can be its own OBS browser source on the face-cam scene (/overlay/daily?view=
// record) while the reveal source keeps its own state. Title, artist, handle, position — public
// promotional fields only; nothing about the room (the seal).
async function dailyRecordState(uid) {
  const row = await db.get('SELECT v FROM settings WHERE k = ?', ['daily_record:' + uid]);
  if (!row || !row.v) return null;
  try { return JSON.parse(row.v); } catch { return null; }
}
async function setDailyRecordState(uid, state) {
  await db.run('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v',
    ['daily_record:' + uid, JSON.stringify(state)]);
}
// One vote against the round's live average. The same math ratifyRound will apply at the
// tally (roomAverage + accuracyPoints), so what the overlay shows is what the board will pay.
function liveVoteResult(votes, mine) {
  const avg = roomAverage(votes);
  const err = Math.abs(Math.round(Number(mine.predict) * 10) - Math.round(avg * 10)) / 10;
  const points = accuracyPoints(Number(mine.predict), avg);
  const acc = roundAccuracy(err, 9);
  return { avg, err, points, tier: tierForError(err), acc, grade: gradeForAccuracy(acc) };
}
// `demoVotes` are REPLAY ratings (replay_votes): never in `votes`, so the average is the
// room's alone; they only count toward the walk's N of N.
async function demoHandled(participant, session, demoVotes) {
  const h = await asyncHandled(participant, session);
  const ids = Object.keys(demoVotes || {});
  if (!ids.length) return h;
  const mine = await db.all('SELECT round_id FROM votes WHERE participant_id = ?', [participant.id]);
  const have = new Set(mine.map(v => v.round_id));
  const extra = ids.filter(id => !have.has(id)).length;
  return { ...h, handled: h.handled + extra, voted: h.voted + extra };
}
async function dailyRoundReveal(session, round, participant, mine, demoVotes = {}) {
  const votes = await db.all('SELECT taste FROM votes WHERE round_id = ? AND taste IS NOT NULL', [round.id]);
  if (!votes.length) throw new Error('No evaluations on this record');
  const r = liveVoteResult(votes, mine);
  const h = await demoHandled(participant, session, demoVotes);
  return {
    roundId: round.id, idx: round.idx, title: round.song_title || 'Untitled', artist: round.song_artist || '',
    handle: igClean(round.artist_instagram) ? '@' + igClean(round.artist_instagram) : null,
    n: votes.length, avg: r.avg, meaning: trackReport.verdictFor(r.avg),
    rated: Number(mine.taste), predicted: Number(mine.predict), off: r.err,
    points: r.points, tier: r.tier, grade: r.grade,
    handled: h.handled, total: h.total,
  };
}
// The admin's day so far: every record he has rated, each against its live average.
async function dailyDaySoFar(session, participant, demoVotes = {}) {
  const rows = await db.all(
    `SELECT r.id, r.idx, r.song_title, v.taste, v.predict, v.locked_at FROM votes v JOIN rounds r ON r.id = v.round_id
      WHERE r.session_id = ? AND v.participant_id = ? AND v.taste IS NOT NULL ORDER BY v.locked_at ASC`, [session.id, participant.id]);
  const have = new Set(rows.map(r => r.id));
  for (const [rid, dv] of Object.entries(demoVotes || {})) {
    if (have.has(rid)) continue;
    const r = await db.get('SELECT id, idx, song_title FROM rounds WHERE id = ? AND session_id = ?', [rid, session.id]);
    if (r) rows.push({ ...r, taste: dv.taste, predict: dv.predict, locked_at: dv.at || 0 });
  }
  rows.sort((a, b) => Number(a.locked_at) - Number(b.locked_at));
  const out = []; let points = 0, errSum = 0, bullseyes = 0;
  for (const row of rows) {
    const votes = await db.all('SELECT taste FROM votes WHERE round_id = ? AND taste IS NOT NULL', [row.id]);
    if (!votes.length) continue;
    const r = liveVoteResult(votes, row);
    points += r.points; errSum += r.err; if (r.tier === 'bullseye') bullseyes++;
    out.push({ roundId: row.id, idx: row.idx, title: row.song_title || 'Untitled', avg: r.avg, points: r.points, grade: r.grade,
      taste: Number(row.taste), predict: Number(row.predict), tier: r.tier });
  }
  const h = await demoHandled(participant, session, demoVotes);
  const acc = out.length ? roundAccuracy(errSum / out.length, 9) : null;
  return { points, grade: gradeForAccuracy(acc), bullseyes, rated: out.length, handled: h.handled, total: h.total, rows: out,
    resultsLabel: session.results_at ? etClockLabel(Number(session.results_at)) : null };
}

// REPLAY THE DAY (053, operator 2026-10-31; grew out of the admin-only demo mode of 10-29:
// "a mode where a person can replay the day... immediate results against the actual scores
// from that day... for everyone, not just admin"). An A&R on a PUBLISHED drop walks the
// records they did not rate like a player: rate, predict, lock, and the real average comes
// straight back with what the guess would have paid. NOTHING IS STORED IN votes — the
// ratings live in `replay_votes`, which no board, tally, report, email, bonus or chart reads.
// Practice only, no points, ever. The results are public by then, so nothing is revealed early.
//
// Who may: any unblocked account on a published drop whose results came out within the last
// `replayDays` days (schedule setting, default 7; 0 turns it off for A&Rs) — the operator's cap.
// A PLATFORM ADMIN may replay any drop past its public close, tallied or still tallying (the
// stream demo of 10-29: he rates the just-closed drop on air against the final numbers).
async function replayModeFor(participant, session, ts = null) {
  if (!participant || !participant.user_id || !isAsync(session)) return null;
  const at = ts != null ? Number(ts) : now();
  const closes = Number(session.window_closes_at) || 0;
  if (!closes || at < closes) return null;
  if (!['closing', 'ratified', 'published'].includes(session.async_state || '')) return null;
  const u = await db.get('SELECT role, blocked FROM users WHERE uid = ?', [participant.user_id]);
  if (!u || u.blocked) return null;
  const admin = u.role === 'admin';
  const base = { closesLabel: etClockLabel(closes), label: dailyDayLabel(session.drop_day, dropNoOf(session)), admin };
  if (admin) return base;
  // Everyone else: published, results out, inside the window.
  const results = Number(session.results_at) || 0;
  if (session.async_state !== 'published' || !results || at < results) return null;
  const sched = await dailySchedule();
  const days = Number(sched.replayDays) || 0;
  if (!(days > 0) || results < at - days * 86400000) return null;
  return base;
}
// May someone who never joined this drop join it now, to replay it? A PUBLISHED daily drop
// inside the replay window (the My results "missed day" button and the missed mail both land
// people here who have no participants row). A join on a replayable drop makes an ordinary
// participants row with no votes; nothing counts it on a board.
async function replayJoinOpen(session) {
  if (!session || session.deleted_at || !isAsync(session) || session.async_state !== 'published') return false;
  const results = Number(session.results_at) || 0, at = now();
  if (!results || at < results) return false;
  const days = Number((await dailySchedule()).replayDays) || 0;
  return days > 0 && results >= at - days * 86400000;
}
// The A&R's replay ratings on one drop: round_id -> { taste, predict, at }.
async function replayVotesFor(uid, sessionId) {
  const rows = await db.all(
    `SELECT rv.round_id, rv.taste, rv.predict, rv.at FROM replay_votes rv JOIN rounds r ON r.id = rv.round_id
      WHERE rv.uid = ? AND r.session_id = ?`, [uid, sessionId]);
  const out = {};
  for (const r of rows) out[r.round_id] = { taste: Number(r.taste), predict: Number(r.predict), at: Number(r.at) };
  return out;
}
async function setReplayVote(uid, roundId, vote) {
  await db.run(
    `INSERT INTO replay_votes (uid, round_id, taste, predict, at) VALUES (?,?,?,?,?)
     ON CONFLICT (uid, round_id) DO UPDATE SET taste = excluded.taste, predict = excluded.predict, at = excluded.at`,
    [uid, roundId, vote.taste, vote.predict, vote.at]);
}
// The standing a replay earns, framed as what it beat (operator: "as long as it's a positive
// ranking"): the A&R's day — real points plus what the replayed records would have paid —
// against every OTHER A&R's real vote points on the drop. One GROUP BY over the day's votes,
// run only for someone who came through the replay door with replays on record.
async function replayStanding(session, participant, points) {
  const rows = await db.all(
    `SELECT p.id, COALESCE(SUM(v.points), 0) AS pts FROM participants p
       JOIN votes v ON v.participant_id = p.id JOIN rounds r ON r.id = v.round_id
      WHERE r.session_id = ? AND p.verified = 1 AND p.id <> ? AND v.taste IS NOT NULL GROUP BY p.id`,
    [session.id, participant.id]);
  const of = rows.length, ahead = rows.filter(r => Number(r.pts) < points).length;
  return { ahead, of };
}

// The drop currently inside the admin rating window, if any: closed to the public, not yet
// claimed for tally, and the window still running. Keyed on the clock, not on a user — the
// role check is the caller's. Used by /daily/closed and by the "rate it live" banner.
async function dropInAdminWindow(ts = null) {
  const at = ts != null ? Number(ts) : now();
  const sched = await dailySchedule();
  if (!(sched.adminGraceMin > 0)) return null;
  const s = await db.get(
    `SELECT * FROM sessions WHERE mode = 'async' AND deleted_at IS NULL AND async_state = 'open'
       AND window_closes_at <= ? ORDER BY window_closes_at DESC LIMIT 1`, [at]);
  if (!s || at >= dropGraceEndAt(s, sched)) return null;
  return { session: s, until: dropGraceEndAt(s, sched) };
}

// The most recently closed public drop (tallying, tallied or published): what demo mode plays
// when no drop is in an admin rating window. "Pick a session and play it against the data."
async function latestClosedDrop(ts = null) {
  const at = ts != null ? Number(ts) : now();
  return db.get(
    `SELECT * FROM sessions WHERE mode = 'async' AND deleted_at IS NULL AND COALESCE(visibility, 'public') <> 'unlisted'
       AND async_state IN ('closing', 'ratified', 'published') AND window_closes_at <= ?
     ORDER BY window_closes_at DESC LIMIT 1`, [at]);
}

async function asyncProgress(participant, session) {
  const h = await asyncHandled(participant, session);
  return { progress: { voted: h.voted, reported: h.reported, handled: h.handled, total: h.total,
    finished: h.total > 0 && h.handled >= h.total,
    eligible: h.total >= ASYNC_MIN_FOR_BONUS, reportsLeft: reportsLeftFor(h) } };
}

// Per-A&R per-day ceiling on reports (operator's call, 2026-09-02). Three is a shade under
// a fifth of a full 16-record day, and comfortably above the real dead-link rate — enough
// that an honest reporter is never punished, small enough that reporting is not a route to
// the bonus. Console surfaces per-A&R report counts so a serial reporter is visible.
//
// The floor is what actually closes the loophole on a SHORT day: min(cap, total - 1) means
// there is no day size on which you can report your way to a completion bonus without
// rating at least one record.
const DROP_REPORT_CAP = 3;
function reportCapFor(total) { return Math.min(DROP_REPORT_CAP, Math.max(0, Number(total) - 1)); }
function reportsLeftFor(h) { return Math.max(0, reportCapFor(h.total) - h.reportsTotal); }

// THE COMPLETION BONUS = ONE MORE RECORD AT YOUR OWN AVERAGE (operator, 2026-10-31).
// Finish every record in the drop before the close and the bonus is your average points per
// rated round on that drop, rounded, floored at 0. No tiers and no clock: 92% of finishers rate
// the whole drop in one sitting and nothing downstream benefits from an early finish, so paying
// for speed was paying for nothing. The rule is derived rather than chosen — "rate every record
// and we count one more at your average" — and it can never reorder two finishers (both scale
// by the same factor); it only sets the gap between finishing and skipping.
//
// PAID AT THE TALLY, not at the finish instant: votes.points on a drop do not exist until the
// close, so the average cannot be known earlier. A finisher sees "paid with your results".
//
// point_events has UNIQUE (reason, source_uid, milestone), so the session x user pair lives in
// source_uid: a bare uid would pay once EVER, a bare session id once per day across all users.
// milestone is a literal 1 — two racing inserts must collide on the index, not both pay.
function completionBonusFor(sumPoints, rated) {
  const n = Number(rated) || 0;
  if (n <= 0) return 0;
  return Math.max(0, Math.round((Number(sumPoints) || 0) / n));
}

// FORWARD-ONLY. The flat tiers (100/75/50/25 by finish time, 034–048) were paid INLINE, the
// moment an A&R finished — so a drop that was open when this shipped may already hold flat rows.
// Such a drop finishes under the flat rule, so one day is never paid two ways; a drop with no
// pre-close row is paid by the average rule. Past rows are never touched (CLAUDE.md #1 rule).
// Decided once per drop, at the tally. Once every pre-switch drop has published this branch is
// dead code and can go.
const LEGACY_FLAT_BONUS = Object.freeze({
  tiers: Object.freeze([{ hours: 6, points: 100 }, { hours: 16, points: 75 }, { hours: 21, points: 50 }]),
  finalPoints: 25,
});
async function completionBonusMode(session) {
  const closes = Number(session.window_closes_at) || 0;
  if (!closes) return 'average';
  const legacy = await db.get(
    "SELECT 1 AS x FROM point_events WHERE reason = 'async_complete' AND substr(source_uid, 1, ?) = ? AND created_at < ? LIMIT 1",
    [session.id.length + 1, session.id + ':', closes]);
  return legacy ? 'flat' : 'average';
}

async function maybeAwardCompletionBonus(participant, session, { mode = 'average', atTs = null } = {}) {
  if (!participant.user_id) return null;   // the bonus ledger is user-level
  const h = await asyncHandled(participant, session);
  if (h.total < ASYNC_MIN_FOR_BONUS) return null;
  if (h.handled < h.total) return null;
  let pts;
  if (mode === 'flat') {
    pts = completionBonusPoints(session, atTs != null ? atTs : (h.last || now()));
  } else {
    // The average rule needs every round scored. Before the tally there is nothing to average.
    const open = await db.get(
      "SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status IN ('voting','closed')", [session.id]);
    if (Number(open.c)) return null;
    const mine = await db.get(
      `SELECT COALESCE(SUM(v.points), 0) AS s, COUNT(*) AS n FROM votes v JOIN rounds r ON r.id = v.round_id
        WHERE v.participant_id = ? AND r.session_id = ? AND r.status = 'ratified'`, [participant.id, session.id]);
    pts = completionBonusFor(mine.s, mine.n);
  }
  const ins = await db.run(
    `INSERT INTO point_events (id, user_id, points, series_id, reason, source_uid, milestone, created_at)
     VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (reason, source_uid, milestone) DO NOTHING`,
    [id(9), participant.user_id, pts, session.series_id || null,
     'async_complete', `${session.id}:${participant.user_id}`, 1, now()]);
  if (ins.changes) await db.run('UPDATE users SET lifetime_points = lifetime_points + ? WHERE uid = ?', [pts, participant.user_id]);
  return ins.changes ? pts : null;
}

// ===== Scouting attribution (history only since 2026-11-21) =====
// A submission may still name the A&R whose link brought it in. Nothing is paid for it.
// The mapping below is kept so old rounds keep resolving: the push
// carries the scout's Drupal uid AND email, and the first successful email match writes
// users.drupal_uid permanently. No handshake, no connect UI — the mapping accumulates as a
// side effect of normal use, and a mismatched email simply doesn't earn until it's linked.
async function linkScout(drupalUid, email) {
  if (!drupalUid) return null;
  const known = await db.get('SELECT uid FROM users WHERE drupal_uid = ?', [drupalUid]);
  if (known) return known.uid;
  if (!email) return null;
  const byEmail = await db.get('SELECT uid, drupal_uid FROM users WHERE email = ?', [email]);
  if (!byEmail || byEmail.drupal_uid) return byEmail ? byEmail.uid : null;
  // Unique partial index guards against two accounts claiming one Makin' It identity; a race
  // just means the loser stays unlinked until next time, which is harmless.
  try { await db.run('UPDATE users SET drupal_uid = ? WHERE uid = ?', [drupalUid, byEmail.uid]); } catch {}
  return byEmail.uid;
}

// Scouting POINTS are retired (Kelby, 2026-11-21). scoutPointsFor / creditScoutPoints / the
// 5x curve are gone; `scout` rows already in point_events stay as paid history. The push may
// still carry scout.uid (the website is removing it separately): it is accepted, stored on the
// round as history, and earns nothing.

// The unified board's counterweight. A month of A&R Daily is roughly 15,000-45,000 points;
// one live show is a dozen records, so WITHOUT this the weekly broadcast is decorative on the
// leaderboard it is supposed to headline. sessions.live_bonus pays an A&R who rated EVERY
// ratified record of that show — the same unit as the daily bonus ("you showed up and played
// the whole thing"), and unfarmable: you had to be in the room, on the clock.
//
// Deliberately NOT a points multiplier on votes.points. A multiplier would rewrite the column
// every board sum, share card, Song Report, chart and recap reads (making "max 125" untrue
// everywhere), would multiply NEGATIVE rounds into a penalty rather than a bonus, and could
// not be undone without the heavy per-row migration the #1 rule exists to prevent.
async function awardLiveCompletion(session) {
  if (!session || isAsync(session)) return 0;
  const bonus = Number(session.live_bonus) || 0;
  if (bonus <= 0) return 0;
  const total = Number((await db.get(
    "SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status = 'ratified'", [session.id])).c) || 0;
  if (!total) return 0;
  const full = await db.all(
    `SELECT p.id, p.user_id, COUNT(v.id) AS c FROM participants p
       JOIN votes v ON v.participant_id = p.id
       JOIN rounds r ON r.id = v.round_id AND r.status = 'ratified'
      WHERE p.session_id = ? AND p.verified = 1 AND p.user_id IS NOT NULL
      GROUP BY p.id, p.user_id`, [session.id]);
  let paid = 0;
  for (const row of full) {
    if (Number(row.c) < total) continue;
    const ins = await db.run(
      `INSERT INTO point_events (id, user_id, points, series_id, reason, source_uid, milestone, created_at)
       VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (reason, source_uid, milestone) DO NOTHING`,
      [id(9), row.user_id, bonus, session.series_id || null,
       'live_complete', `${session.id}:${row.user_id}`, 1, now()]);
    if (ins.changes) { await db.run('UPDATE users SET lifetime_points = lifetime_points + ? WHERE uid = ?', [bonus, row.user_id]); paid++; }
  }
  return paid;
}

// Deleting a zero-vote record shrinks the day — which instantly STRANDS anyone already at
// n-1, because the award only ever runs inside /api/vote. Bounded by room size and only ever
// host- or cron-triggered, never on the boot or request path.
// Also THE award path for the average rule: the tally calls it once every round has ratified.
// Bounded by the day's participants (tens), inside the cron, never on boot or a request.
async function sweepCompletionBonuses(session, { deadline = null } = {}) {
  const mode = await completionBonusMode(session);
  const ps = await db.all('SELECT * FROM participants WHERE session_id = ? AND verified = 1', [session.id]);
  let paid = 0;
  for (const p of ps) {
    if (deadline && Date.now() > deadline) break;   // idempotent: the next tick finishes the rest
    if ((await maybeAwardCompletionBonus(p, session, { mode })) != null) paid++;
  }
  return paid;
}

// ===== THE STREAK BONUS (Kelby, 2026-11-21: "+1 bonus every 3 days") =====
// Rewards showing up day after day, which is what A&R points are for now that referral and
// scouting points are retired.
//   STREAK DAY: a drop the A&R COMPLETED, by the completion bonus's own test — an
//     'async_complete' row for <drop>:<uid> exists (written by maybeAwardCompletionBonus, even
//     at +0, so the row IS the finished flag).
//   RESET: missing a drop (not completing it) puts the streak back to 0.
//   PAYOUT, on milestone days only: day 3 of a streak pays 1 extra completion bonus, day 6
//     pays 2, day 9 pays 3, and so on — (streak / 3) x that drop's own completion bonus.
//   ASSUMPTION (not yet confirmed by Kelby): a calendar day with NO drop neither counts nor
//     breaks the streak. The streak walks DROPS in drop_day order, never calendar days, so a
//     skipped day is invisible to it. A drop too small to earn a completion bonus
//     (< ASYNC_MIN_FOR_BONUS records) is treated the same way, since nobody could complete it.
//   COUNTS HISTORY: a streak that was already running when this shipped counts from its start.
//   Only public drops count (an unlisted drop is invite-only; missing one must not break a
//     streak). Only drops that have tallied count: an open drop is not a miss yet.
//   IDEMPOTENT: point_events reason 'streak_bonus', source_uid '<drop>:<uid>', milestone 1 —
//     the completion bonus's own key shape — so a re-run tally never pays twice.
// Paid at the tally right after the completion sweep (sweepStreakBonuses). Bounded by the
// day's finishers and each one's own completion rows; inside the cron, never boot or request.
const STREAK = Object.freeze({ every: 3 });

// The streak-day sequence: public, tallied (or tallying) daily drops with enough records to
// be completable, newest first, up to and including `uptoDay`.
async function streakDrops(uptoDay, { includeId = null } = {}) {
  const rows = await db.all(
    `SELECT s.id, s.drop_day FROM sessions s
      WHERE s.mode = 'async' AND s.deleted_at IS NULL AND s.drop_day IS NOT NULL AND s.drop_day <= ?
        AND (s.visibility IS NULL OR s.visibility != 'unlisted')
        AND (s.async_state IN ('ratified','published') OR s.id = ?)
        AND (SELECT COUNT(*) FROM rounds r WHERE r.session_id = s.id AND r.status = 'ratified') >= ?
      ORDER BY s.drop_day DESC`, [uptoDay, includeId || '', ASYNC_MIN_FOR_BONUS]);
  return rows;
}
// The drops this A&R completed, as a Set of session ids.
async function completedDropIds(uid) {
  const rows = await db.all(
    "SELECT source_uid FROM point_events WHERE user_id = ? AND reason = 'async_complete'", [uid]);
  const set = new Set();
  const tail = ':' + uid;
  for (const r of rows) {
    const k = String(r.source_uid || '');
    if (k.endsWith(tail)) set.add(k.slice(0, -tail.length));
  }
  return set;
}
// Pure: how long the run is, counting back from the first drop in `dropsNewestFirst`.
function streakLength(dropsNewestFirst, done) {
  let n = 0;
  for (const d of dropsNewestFirst) { if (!done.has(d.id)) break; n++; }
  return n;
}
// Pure: what a streak of `n` pays on its last day, in completion bonuses (0 off a milestone).
function streakMultiplier(n) {
  const k = Math.floor(Number(n) || 0);
  return k > 0 && k % STREAK.every === 0 ? k / STREAK.every : 0;
}

// Pay every finisher of `session` whose streak lands on a milestone with this drop.
async function sweepStreakBonuses(session, { deadline = null } = {}) {
  _streakDropsCache = null;
  if (!session || !isAsync(session) || !session.drop_day) return 0;
  if (session.visibility === 'unlisted') return 0;
  const drops = await streakDrops(session.drop_day, { includeId: session.id });
  if (!drops.length || drops[0].id !== session.id) return 0;
  const finishers = await db.all(
    "SELECT user_id, points FROM point_events WHERE reason = 'async_complete' AND substr(source_uid, 1, ?) = ?",
    [session.id.length + 1, session.id + ':']);
  let paid = 0;
  for (const f of finishers) {
    if (deadline && Date.now() > deadline) break;   // idempotent: the next tick finishes the rest
    if (!f.user_id) continue;
    const n = streakLength(drops, await completedDropIds(f.user_id));
    const mult = streakMultiplier(n);
    const pts = mult * Math.max(0, Number(f.points) || 0);
    if (pts <= 0) continue;
    const ins = await db.run(
      `INSERT INTO point_events (id, user_id, points, series_id, reason, source_uid, milestone, created_at)
       VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (reason, source_uid, milestone) DO NOTHING`,
      [id(9), f.user_id, pts, session.series_id || null, 'streak_bonus', `${session.id}:${f.user_id}`, 1, now()]);
    if (ins.changes) { await db.run('UPDATE users SET lifetime_points = lifetime_points + ? WHERE uid = ?', [pts, f.user_id]); paid++; }
  }
  return paid;
}

// What the streak bonus paid this A&R on this drop: { points, days } or null. `days` is
// recovered from the multiple (points = days/3 x the completion bonus).
async function streakBonusPaid(sessionId, uid) {
  if (!uid) return null;
  const row = await db.get(
    "SELECT points FROM point_events WHERE reason = 'streak_bonus' AND source_uid = ?", [`${sessionId}:${uid}`]);
  if (!row) return null;
  const base = await db.get(
    "SELECT points FROM point_events WHERE reason = 'async_complete' AND source_uid = ?", [`${sessionId}:${uid}`]);
  const per = base ? Number(base.points) || 0 : 0;
  const pts = Number(row.points) || 0;
  return { points: pts, days: per > 0 ? Math.round(pts / per) * STREAK.every : null };
}

// The drop list for the DISPLAY path (streakFor runs on the daily page's state request), cached
// per instance: it only changes when a drop tallies, about once a day.
let _streakDropsCache = null;
// The A&R's current streak, for the surfaces that show points and bonuses. Counts back from
// the newest tallied public drop; the open drop never breaks it (it has not tallied). A count
// only — the streak bonus's POINTS are a multiple of the completion bonus, which is sealed
// until the day publishes, so they are shown per day on published days, never here.
async function streakFor(uid) {
  if (!_streakDropsCache || Date.now() - _streakDropsCache.at > 60000) {
    _streakDropsCache = { at: Date.now(), drops: await streakDrops('9999-12-31') };
  }
  const days = streakLength(_streakDropsCache.drops, await completedDropIds(uid));
  const toNext = STREAK.every - (days % STREAK.every);
  return { days, every: STREAK.every, nextMilestone: days + toNext, toNext,
    nextMultiplier: (days + toNext) / STREAK.every };
}

// ===== A&R DAILY — the lifecycle =====
// The day runs on the clock, not on a button (see DAILY_SCHEDULE_DEFAULTS for the times):
//   scheduled -> open        at window_opens_at; the "voting is open" email is queued
//   open -> closing          at window_closes_at; then tallies over as many ticks as it needs
//   closing -> ratified      when every record has tallied; the artist heads-up is queued
//   (ratified, graphics)     at stream_at — the ranked graphics render for the Daily Countdown
//                            carousel; the state does not change and nothing is revealed
//   ratified -> published    at results_at — the seal lifts, the emails and the callback go
// Driven by /api/cron/daily (and by an admin route, so the operator can run it by hand and so
// the suite can drive it without CRON_SECRET set).
//
// EVERY TRANSITION IS A CONDITIONAL UPDATE. Vercel documents that a scheduled run can
// occasionally be invoked more than once, and at 12:00PM two invocations would otherwise both
// open the day. The claim IS the lock — the drainArtistSms pattern, applied to a state machine
// rather than a queue row.
//
// AND IT IS DEADLINE-BUDGETED. ratifyRound() re-scores every vote in a round inside one
// transaction; at the 2,000-concurrent target a full day is tens of thousands of rows, which
// is not a 30-second job (vercel.json pins maxDuration to 30). The noon close gives a 3-hour
// runway to the 3PM publish, so the tally deliberately takes as many ticks as it needs and
// stops cleanly when the budget runs out. A plain `for (const r of rounds) await ratify(r)`
// would silently produce a half-tallied day and a published-but-wrong leaderboard.
const DROP_TICK_BUDGET_MS = 22000;   // of the 30s function ceiling

// How long after the publish the artist reports are held. 029 made comments ship by DEFAULT
// with the host rejecting the odd bad one — a model that works because a live show has a
// wrap-up moment where the send panel prints "N comments about to go out". A cron has no such
// moment, and there is no unsend. The hold was that checkpoint; under the 69-hour schedule the
// report goes out 45 hours after the tally, which is the checkpoint already, so the default is
// 0. (`artistDelayMin` in dailySchedule().)

// The drop log (050). One row for a moment nothing else records — the push, the open, the
// close, the tally, an Instagram post being scheduled. Called only from inside the claim that makes the step
// happen once, so it is a handful of rows a day. Never fatal: a log line must not undo a step.
async function logDropEvent(sessionId, event, { detail = null, url = null, by = null, at = null, targetAt = null } = {}) {
  try {
    await db.run('INSERT INTO drop_events (id, session_id, event, at, target_at, detail, url, by_uid) VALUES (?,?,?,?,?,?,?,?)',
      [id(12), sessionId, event, at != null ? Number(at) : now(), targetAt != null ? Number(targetAt) : null, detail, url, by]);
  } catch (e) { console.error('[daily] log write failed:', e.message); }
}

// The open step on its own: claim, then flip every record in one statement. Shared by the
// lifecycle tick and by /api/admin/daily/move, which opens a drop the moment it lands on a
// day whose noon has passed — without running the whole lifecycle over every other day.
// Returns false when another invocation claimed it first.
// The drop's number (052): the next after the highest ever given, inside the open's claim so a
// day is numbered once. Two days opening in the same instant would read the same MAX; the unique
// index refuses the second and it simply takes the next. A default name takes the number with it.
// Never fatal: a numbering failure must not un-open the day.
// A name nobody typed: ours ("Daily Drop - Oct 27, 2026") or the one the review site pushes
// ("A&R Daily — Oct 27", or the older "A&R Daily — 2026-10-27"). Prod drops all arrive with the
// review site's, so matching only ours left every drop's name without its number (2026-10-27).
function isDefaultDropName(name, dropDay) {
  const n = String(name || '');
  return !n || n === dailyDropName(dropDay) || /^Daily Drop - /.test(n) || /^A&R Daily — /.test(n);
}
async function assignDropNo(s) {
  if (s.visibility === 'unlisted') return null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await db.run(
        `UPDATE sessions SET drop_no = (SELECT COALESCE(MAX(drop_no), 0) + 1 FROM sessions WHERE drop_no IS NOT NULL)
          WHERE id = ? AND drop_no IS NULL`, [s.id]);
      break;
    } catch (e) {
      if (attempt === 3) { console.error('[daily] drop number failed:', e.message); return null; }
    }
  }
  const row = await db.get('SELECT drop_no, name, drop_day FROM sessions WHERE id = ?', [s.id]);
  const n = dropNoOf(row);
  if (n && isDefaultDropName(row.name, row.drop_day)) {
    await db.run('UPDATE sessions SET name = ? WHERE id = ?', [dailyDropName(row.drop_day, n), s.id]);
  }
  s.drop_no = n;
  return n;
}
async function openAsyncDrop(s) {
  const claim = await db.run(
    "UPDATE sessions SET async_state = 'open', status = 'live' WHERE id = ? AND COALESCE(async_state,'scheduled') = 'scheduled'",
    [s.id]);
  if (!claim.changes) return false;
  await assignDropNo(s);
  const opened = await db.run("UPDATE rounds SET status = 'voting' WHERE session_id = ? AND status = 'pending'", [s.id]);
  await logDropEvent(s.id, 'opened', { detail: `${opened.changes || 0} records open for voting` });
  await realtime.publish(s.id, 'round');
  // "Voting is open" — queued here, inside the claim, so it is queued exactly once and only
  // for a day that actually opened. Drained by the lifecycle's drain pass. Never fatal: a
  // failed enqueue must not un-open the day.
  try { await enqueueDailyOpen(s); } catch (e) { console.error('[daily] open notice enqueue failed:', e.message); }
  return true;
}

async function runAsyncDropLifecycle({ budgetMs = DROP_TICK_BUDGET_MS, ts = null } = {}) {
  const t0 = Date.now();
  const left = () => budgetMs - (Date.now() - t0);
  const at = ts != null ? Number(ts) : now();
  const out = { opened: 0, closed: 0, ratified: 0, sealed: 0, published: 0,
    digestSent: 0, digestFailed: 0, artistSent: 0, artistFailed: 0, artistSms: 0, budgetHit: false };

  // Up to three days are in flight at once now (one open, one waiting for its stream, one
  // waiting for its results), plus whatever has been pushed ahead. Oldest first, so a cold
  // day pushed a week early can never crowd out the one that is due to publish.
  const due = await db.all(
    `SELECT * FROM sessions
      WHERE mode = 'async' AND deleted_at IS NULL
        AND COALESCE(async_state, 'scheduled') IN ('scheduled','open','closing','ratified')
      ORDER BY window_opens_at ASC LIMIT 8`, []);
  const sched = await dailySchedule();

  for (const s of due) {
    if (left() < 2000) { out.budgetHit = true; break; }
    const state = s.async_state || 'scheduled';

    // ---- open: scheduled -> open (claim, then flip every record in one statement) ----
    if (state === 'scheduled' && at >= Number(s.window_opens_at)) {
      if (await openAsyncDrop(s)) out.opened++;            // false: another invocation won
      continue;                                            // nothing else is due for this day yet
    }

    // ---- the live-night heads-up: at the PUBLIC close, when a stream time is set ----
    // Queued here, not in the close step below, because with an admin window the state stays
    // 'open' for hours past the public close and the artists need to hear before the stream.
    // One SELECT a tick on the drop that just closed; enqueue is idempotent per (round, channel).
    if (state === 'open' && sched.liveMin != null && at >= Number(s.window_closes_at)) {
      const any = await db.get('SELECT 1 AS x FROM artist_headsups WHERE session_id = ? LIMIT 1', [s.id]);
      if (!any) {
        try {
          const q = await enqueueArtistHeadsups(s.id, { all: true });
          out.headsupQueued = (out.headsupQueued || 0) + q.queued;
          if (q.queued) await logDropEvent(s.id, 'headsup_queued', { detail: `${q.queued} live-night heads-ups queued` });
        } catch (e) { console.error('[daily] heads-up queue failed:', e.message); }
      }
    }

    // ---- close: open -> closing (stop the voting, then tally over as many ticks as needed) ----
    // The PUBLIC close is window_closes_at (the vote route refuses everyone else from then);
    // the tally waits out the admin rating window, if one is set.
    if (state === 'open' && at >= dropGraceEndAt(s, sched)) {
      const claim = await db.run(
        "UPDATE sessions SET async_state = 'closing' WHERE id = ? AND async_state = 'open'", [s.id]);
      if (!claim.changes) continue;
      await db.run("UPDATE rounds SET status = 'closed' WHERE session_id = ? AND status = 'voting'", [s.id]);
      try {
        const raters = (await db.get(
          'SELECT COUNT(DISTINCT v.participant_id) AS c FROM votes v JOIN rounds r ON r.id = v.round_id WHERE r.session_id = ?',
          [s.id])).c;
        await logDropEvent(s.id, 'closed', { detail: `${Number(raters) || 0} A&Rs rated` });
      } catch (e) { console.error('[daily] close log failed:', e.message); }
      // Anyone stranded at n-1 by a deleted record is paid here, each at their OWN last-vote
      // tier (no atTs), rather than being silently skipped because they never cast an nth vote.
      try { await sweepCompletionBonuses(s); } catch (e) { console.error('[daily] bonus sweep failed:', e.message); }
      await realtime.publish(s.id, 'round');
      out.closed++;
    }

    // ---- tally: one record at a time, budget-checked, ONE board push at the end ----
    if ((s.async_state === 'closing' || state === 'closing') || out.closed) {
      const pending = await db.all(
        "SELECT * FROM rounds WHERE session_id = ? AND status = 'closed' ORDER BY idx ASC", [s.id]);
      for (const r of pending) {
        if (left() < 6000) { out.budgetHit = true; break; }
        // Per-round claim: nothing else can distinguish a tally in flight from one abandoned
        // by a dead invocation, and re-running ratifyRound would double-bump total_points.
        const rc = await db.run(
          'UPDATE rounds SET tally_claimed_at = ? WHERE id = ? AND status = ? AND tally_claimed_at IS NULL',
          [Date.now(), r.id, 'closed']);
        if (!rc.changes) continue;
        await ratifyRound(r);                               // pure tally — no per-round board push
        out.ratified++;
      }
      const stillOpen = (await db.get(
        "SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status IN ('voting','closed')", [s.id])).c;
      if (!Number(stillOpen)) {
        // Every record is scored, so each finisher's average exists: pay the completion bonus
        // HERE, before the seal flip, so a crash or a budget break re-runs it on the next tick.
        try { out.bonusPaid = (out.bonusPaid || 0) + await sweepCompletionBonuses(s, { deadline: Date.now() + Math.max(0, left() - 3000) }); }
        catch (e) { console.error('[daily] completion bonus failed:', e.message); }
        // The streak bonus rides on the completion rows just written, so it runs after them.
        try { out.streakPaid = (out.streakPaid || 0) + await sweepStreakBonuses(s, { deadline: Date.now() + Math.max(0, left() - 2000) }); }
        catch (e) { console.error('[daily] streak bonus failed:', e.message); }
        const sealed = await db.run("UPDATE sessions SET async_state = 'ratified' WHERE id = ? AND async_state = 'closing'", [s.id]);
        if (sealed.changes) {
          const n = (await db.get("SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status = 'ratified'", [s.id])).c;
          await logDropEvent(s.id, 'tallied', { detail: `${Number(n) || 0} records scored` });
        }
        // ONE series-board recompute and ONE push for the whole day — not one per record,
        // which is exactly the cost the per-round /ratify route exists to avoid.
        let lbData = null;
        if (s.series_id) {
          try { lbData = { series: { id: s.series_id, leaderboard: await homeSeriesBoard(s.series_id) } }; }
          catch (e) { console.error('[daily] board compute failed:', e.message); }
        }
        await realtime.publish(s.id, 'leaderboard', lbData);
        out.sealed++;
      }
    }

    // ---- stream: render the ranked graphics at stream_at; publish: ratified -> published ----
    const cur = await db.get('SELECT * FROM sessions WHERE id = ?', [s.id]);
    if (cur && cur.async_state === 'ratified') {
      if (at >= Number(cur.results_at)) {
        if (left() < 8000) { out.budgetHit = true; break; }
        try {
          const done = await publishDailyDrop(cur, { deadline: t0 + budgetMs });
          if (done) out.published++;
        } catch (e) { console.error('[daily] publish failed:', e.message); }
      } else if (at >= dropStreamAt(cur, sched)) {
        const job = await db.get('SELECT rendered_at FROM recap_jobs WHERE session_id = ?', [cur.id]);
        if (!(job && job.rendered_at)) {
          if (left() < 8000) { out.budgetHit = true; break; }
          try {
            if (await renderDailyGraphics(cur, { deadline: t0 + budgetMs })) out.rendered = (out.rendered || 0) + 1;
          } catch (e) { console.error('[daily] stream graphics failed:', e.message); }
        }
      }
    }

  }

  // ---- drain: the two fan-outs, in their own pass ----
  // Deliberately OUTSIDE the state-machine loop above, because a published day has left that
  // working set for good — that is what keeps the "what is due" probe selective forever. The
  // queues outlive the transition, so they are drained by looking at the queues themselves.
  //
  // A&R digest first (~200ms a send, so 60+ per tick), then the artist reports (~3-6s each
  // because they render report PNGs, but bounded at one per record). SMS obeys its own ET
  // window and no-ops outside it. Throughput here is governed by tick COUNT, not tick length
  // — which is why the cron is */5 and not hourly.
  if (left() > 4000) {
    // "Voting is open", for the day that is open. Only while it is open: a notice that lands
    // after the close is wrong, and a stale pending row is simply left behind.
    const opens = await db.all(
      `SELECT s.id FROM sessions s JOIN notify_broadcasts b ON b.kind = 'daily_open' AND b.ref_id = s.id
        WHERE s.mode = 'async' AND s.async_state = 'open' AND s.deleted_at IS NULL AND b.status <> 'done'
          AND s.window_closes_at > ? ORDER BY s.window_opens_at DESC LIMIT 2`, [at]);
    for (const s of opens) {
      if (left() < 4000) { out.budgetHit = true; break; }
      try {
        const d = await drainDailyOpen({ sessionId: s.id, limit: 60, deadline: t0 + budgetMs });
        out.openSent = (out.openSent || 0) + d.sent;
      } catch (e) { console.error('[daily] open notice drain failed:', e.message); }
    }
    // The Thursday weekly update was RETIRED 2026-10-23 (operator): no weekly show, no prizes.
    // The artist heads-up at the close (041) was RETIRED 2026-10-17 and is BACK 2026-11-22 as
    // the live-night notice, queued above only when a stream time is set; the drain stops at
    // the stream (a heads-up after the stream has started is noise).
    const hus = await db.all("SELECT DISTINCT session_id FROM artist_headsups WHERE status = 'pending' LIMIT 3", []);
    for (const h of hus) {
      if (left() < 4000) { out.budgetHit = true; break; }
      try {
        const d = await drainArtistHeadsups({ sessionId: h.session_id, limit: 40, deadline: t0 + budgetMs });
        out.headsupSent = (out.headsupSent || 0) + (d.sent || 0);
      } catch (e) { console.error('[daily] heads-up drain failed:', e.message); }
    }
    const pubs = await db.all(
      `SELECT * FROM sessions WHERE mode = 'async' AND async_state = 'published' AND deleted_at IS NULL
        ORDER BY published_at DESC LIMIT 3`, []);
    for (const s of pubs) {
      if (left() < 4000) { out.budgetHit = true; break; }
      // Both emails wait artistDelayMin past publish (6 AM publish, 3 PM mail): the carousel
      // posts first and the mail follows (operator, 2026-10-17).
      const holdUntil = Number(s.published_at || 0) + sched.artistDelayMin * 60000;
      const bc = at >= holdUntil ? await db.get("SELECT id FROM notify_broadcasts WHERE kind = 'digest_daily' AND ref_id = ?", [s.id]) : null;
      if (bc) {
        try {
          const d = await drainDailyDigest({ sessionId: s.id, broadcastId: bc.id, limit: 60, deadline: t0 + budgetMs });
          out.digestSent += d.sent; out.digestFailed += d.failed;
        } catch (e) { console.error('[daily] digest drain failed:', e.message); }
      }
      // 029's reject-by-exception loses its human checkpoint under a cron: comments default
      // to shared, an async day has no wrap-up moment where the host sees "N comments about
      // to go out", and there is NO UNSEND. The hold past publish is the rejection window,
      // with the count visible in the console.
      if (at >= holdUntil && left() > 8000) {
        try {
          // Email only (operator, 2026-10-17): the artist hears from the program once, with
          // the report. The heads-up text at the close is retired.
          await enqueueArtistNotices(s.id, { sms: false });
          const a = await drainArtistEmail({ sessionId: s.id, limit: 4, deadline: t0 + budgetMs });
          out.artistSent += a.sent; out.artistFailed += a.failed;
          const sms = await drainArtistSms({ sessionId: s.id, limit: 6 });
          out.artistSms += sms.sent;
        } catch (e) { console.error('[daily] artist drain failed:', e.message); }
      }
    }
  }

  // ---- results callback: published days that have not settled with makinitmag yet ----
  // Its own probe for the same reason the queues have one: a published day has left the
  // state-machine working set for good. Bounded and index-light — the set is days published
  // in the last couple of hours that have not yet answered.
  if (left() > 3000 && process.env.RESULTS_CALLBACK_URL && process.env.RESULTS_CALLBACK_TOKEN) {
    try {
      const owed = await db.all(
        `SELECT * FROM sessions
          WHERE mode = 'async' AND deleted_at IS NULL AND published_at IS NOT NULL
            AND results_status IS NULL AND COALESCE(results_attempts, 0) < ?
          ORDER BY published_at DESC LIMIT 3`, [RESULTS_MAX_ATTEMPTS]);
      for (const s2 of owed) {
        if (left() < 3000) { out.budgetHit = true; break; }
        const r = await pushDayResults(s2);
        if (r === 'sent') out.resultsSent = (out.resultsSent || 0) + 1;
        else if (r) out.resultsPending = (out.resultsPending || 0) + 1;
      }
    } catch (e) { console.error('[daily] results callback pass failed:', e.message); }
  }

  // ---- Asana: the day's two Instagram-post tasks, made once its slides are rendered ----
  if (left() > 6000) {
    try {
      const a = await advanceDailyAsanaTasks({ deadline: t0 + budgetMs });
      if (a.created) out.asanaCreated = a.created;
      if (a.attached) out.asanaAttached = a.attached;
    } catch (e) { console.error('[daily] asana pass failed:', e.message); }
  }

  // ---- Tournament reminders (045): the list's one email, remind_min before the event ----
  if (left() > 3000) {
    try {
      const r = await tournaments.drainReminders({ deadline: Date.now() + Math.min(6000, left() - 1000), ts: at });
      if (r.sent) out.tournamentReminders = r.sent;
    } catch (e) { console.error('[daily] tournament reminders failed:', e.message); }
  }

  // ---- Brevo: artists + A&Rs onto their lists, once a day (044) ----
  if (left() > 9000) {
    try {
      const b = await brevoDailySync({ budgetMs: Math.min(8000, left() - 1000), ts: at });
      if (b) out.brevoSent = Object.values(b.sent).reduce((x, n) => x + n, 0);
    } catch (e) { console.error('[daily] brevo sync failed:', e.message); }
  }
  return out;
}

// ═══ RESULTS CALLBACK — app -> makinitmag.com ════════════════════════════════════════════
// At publish we tell the submission system what happened to each record, so the artist's
// status page can say "reviewed by 23 A&Rs" instead of promising a report, and so a record
// that sat behind a dead link is not counted as reviewed.
//
// FIRED AT PUBLISH (3PM), NOT AT THE NOON TALLY — the other side offered either. The day is
// scored at noon but results do not reach A&Rs until 3PM, and handing room averages to another
// system in that window would put the day's results on a public page three hours before the
// people who did the rating see them. Same seal that hides vote direction during the window.
//
// Records with no ingest_ref are omitted: they were hand-added here and there is nothing on
// the other side to match them to.
const RESULTS_MAX_ATTEMPTS = 24;          // */5 cron => roughly two hours of retrying

async function buildDayResults(session) {
  const rows = await db.all(
    `SELECT r.ingest_ref, r.room_average, r.is_reference,
            (SELECT COUNT(*) FROM votes v WHERE v.round_id = r.id AND v.taste IS NOT NULL) AS ratings,
            (SELECT COUNT(*) FROM round_reports rr WHERE rr.round_id = r.id AND rr.reason = 'not_playable') AS reports
       FROM rounds r
      WHERE r.session_id = ? AND r.ingest_ref IS NOT NULL AND r.ingest_ref <> ''
      ORDER BY r.idx ASC`, [session.id]);
  return rows.map(r => {
    const ratings = Number(r.ratings) || 0;
    const reports = Number(r.reports) || 0;
    const rated = r.room_average != null;
    // Derived, and the derivation is in the spec so neither side has to guess. A record can
    // be BOTH rated and reported (the link died partway through the day) — rated wins, and
    // the report count rides along because it is worth showing.
    const status = rated ? 'rated' : (reports > 0 ? 'not_playable' : 'unrated');
    const out = { ref: r.ingest_ref, status, ratings, reports,
      resultsUrl: recordResultsUrl(session.drop_day, r.ingest_ref) };
    if (rated) out.average = Math.round(Number(r.room_average) * 10) / 10;
    return out;
  });
}

// Returns 'sent' | 'unknown_day' | 'retry' | 'failed' | null (not configured / nothing to do).
async function pushDayResults(session) {
  const url = process.env.RESULTS_CALLBACK_URL || '';
  const token = process.env.RESULTS_CALLBACK_TOKEN || '';
  // Unset => never attempted, and the day publishes exactly as it does without this. A
  // preview deployment must not be able to post into production Drupal.
  if (!url || !token) return null;
  if (session.results_status) return null;                      // already settled either way
  const attempts = Number(session.results_attempts) || 0;
  if (attempts >= RESULTS_MAX_ATTEMPTS) return null;

  const records = await buildDayResults(session);
  const body = JSON.stringify({
    day: session.drop_day, sessionId: session.id,
    publishedAt: session.published_at == null ? null : Number(session.published_at),
    records,
  });

  const settle = async (status) => {
    await db.run('UPDATE sessions SET results_status = ?, results_pushed_at = ?, results_attempts = ? WHERE id = ?',
      [status, now(), attempts + 1, session.id]);
    return status;
  };

  try {
    // Bounded: the publish already happened, and a slow host must not eat the tick's budget.
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10000);
    let res;
    try {
      res = await fetch(url, { method: 'POST', signal: ac.signal,
        headers: { 'Content-Type': 'application/json', 'X-ANR-Key': token }, body });
    } finally { clearTimeout(timer); }

    if (res.ok) return settle('sent');
    // Their 404 means the day is unknown on their side — terminal, because retrying cannot
    // make it known. Everything else is worth another tick.
    if (res.status === 404) {
      console.error(`[results] ${session.drop_day}: day unknown to makinitmag (404)`);
      return settle('unknown_day');
    }
    throw new Error(`HTTP ${res.status}`);
  } catch (e) {
    const next = attempts + 1;
    if (next >= RESULTS_MAX_ATTEMPTS) {
      console.error(`[results] ${session.drop_day}: giving up after ${next} attempts — ${e.message}`);
      return settle('failed');
    }
    await db.run('UPDATE sessions SET results_attempts = ? WHERE id = ?', [next, session.id]);
    console.error(`[results] ${session.drop_day}: attempt ${next} failed (${e.message}); will retry`);
    return 'retry';
  }
}

// The two shows, by name (operator, 2026-09-27). ONE definition: the stream caption, the
// countdown clip captions, the artist heads-up and both results emails all read these.
// "HOT 100" belongs to the MONTHLY countdown post only (operator, 2026-10-02); the daily is the
// Makin' It Daily Countdown — the carousel (countdownCarouselData) and, while it still runs, the stream.
const DAILY_STREAM_NAME = "Makin' It Daily Countdown";
// The daily live stream was RETIRED 2026-10-15 and the Wednesday show (The A&R Room - Weekly
// Live Music Review) on 2026-10-23, with every prize (operator: no giveaways are advertised).
// Things still go live on YouTube, so every mail keeps the subscribe block below.
// Every touch point sends people to subscribe on YouTube (operator, 2026-10-15): the redirect
// lands on the channel's live page with ?sub_confirmation=1, so one link both subscribes and
// finds the stream. "Hit the bell" is the operator's wording. ONE block, used by every mail.
const LIVE_SUBSCRIBE_URL = 'https://www.makinitmag.com/live';
const LIVE_SUBSCRIBE_SHORT = 'makinitmag.com/live';
const SUBSCRIBE_LINE = "Subscribe to our YouTube channel and hit the bell so you're notified when we go live.";
const SUBSCRIBE_CTA = 'Subscribe on YouTube';
// mode: 'ar' (the dark A&R Daily mails) | 'artist' (the mim-themed artist mails)
function subscribeBlockHtml(mode = 'ar') {
  const p = mode === 'artist'
    ? 'font-size:14px;line-height:1.6;color:#B0B7C3;margin:14px 0 10px;'
    : 'font-size:14px;line-height:1.5;color:#a9a2c9;margin:14px 0 8px';
  const a = mode === 'artist'
    ? 'display:inline-block;background:#4BB749;color:#0D0E12;border-radius:24px;padding:12px 24px;font-size:13px;font-weight:bold;text-decoration:none;'
    : 'display:block;background:#4bb749;color:#0d0b16;text-decoration:none;font-weight:700;font-size:15px;padding:13px;border-radius:13px;text-align:center';
  return `<p style="${p}">${escapeHtml(SUBSCRIBE_LINE)}</p>
      <a href="${LIVE_SUBSCRIBE_URL}" style="${a}">${SUBSCRIBE_CTA}</a>`;
}
function subscribeBlockText() {
  return `${SUBSCRIBE_LINE}
${SUBSCRIBE_CTA}: ${LIVE_SUBSCRIBE_URL}`;
}

// The date on a daily graphic: MM.DD.YY in ET. Graphics are dated the day they POST
// (results_at), never drop_day (operator, 2026-09-27).
function recapDateLabel(ts) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
    month: '2-digit', day: '2-digit', year: '2-digit' }).formatToParts(new Date(Number(ts)));
  const g = (t) => (p.find(x => x.type === t) || {}).value || '';
  return `${g('month')}.${g('day')}.${g('year')}`;
}
// A daily set is dated by its RELEASE DAY = drop day + 2 (operator, 2026-10-23): the 10-17 drop
// opens 10-17, closes 10-18 and its countdown posts 10-19, so the set is "10.19". Fixed off
// drop_day rather than results_at, because an extended drop (10-17's results went 10-20) must
// not shift its name. dailyPublishDay() is the one source for every surface (see etDayLabel).
async function dailySetDate(session) {
  const day = session.drop_day || etDay(Number(session.window_opens_at) || now());
  return recapDateLabel(etEpoch(dailyPublishDay(day), 12));
}
// "Daily at 3PM" off the stream's own epoch, so the graphic and the caption follow the setting.
function recapTimeLabel(ts) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', hour12: true })
    .formatToParts(new Date(Number(ts)));
  const g = (t) => (p.find(x => x.type === t) || {}).value || '';
  return `Daily at ${g('hour')}${g('minute') === '00' ? '' : ':' + g('minute')}${g('dayPeriod').toUpperCase()}`;
}

// Instagram allows FIVE hashtags a post (operator, 2026-10-02) — every caption the app writes
// for Instagram stays at or under it. IG_TAGS is the standard five; COUNTDOWN_TAGS is three,
// because the Daily Countdown caption already spends two on its comment keywords (#REVIEW, #ANR).
const IG_TAGS = '#ARMeeting #MakinIt #ANR #NewMusic #UnsignedArtists';
const COUNTDOWN_TAGS = '#MakinIt #NewMusic #UnsignedArtists';
// The Top A&R caption spends one tag on its comment keyword (#ANR), so it carries four more.
const TOP_AR_TAGS = '#ARMeeting #MakinIt #NewMusic #UnsignedArtists';
// ===== THE A&R MEETING RESULTS CAROUSELS =====
// Two Instagram carousels, rendered with the day's graphics and hosted on the same Blob path,
// plus a caption each:
//   song  the MAKIN' IT DAILY COUNTDOWN (daily/<day>/countdown-N.png) — it replaced the Top
//         Track carousel on 2026-10-02; see countdownCarouselData below
//   ar    (daily/<day>/results-ar-N.png) the TOP 8 A&Rs, PLACEMENT ONLY (operator, 2026-10-02):
//         slide 1 the top A&R (name, city, handle, and the profile photo when there is one),
//         then #2–#8 by name and city with NO points, then "Join the A&R Team"
// The list splits evenly across as many slides as it needs. Posted after the reveal, so
// ranking is public here. Public surface: display name, city, handle. Never email, phone or points.
// Operator decisions 2026-09-13; the approved mockup is public/brand/daily/carousel.html.
const RESULTS_MAX_ARS = 8;    // the Top 8 A&Rs — the top A&R + seven more
const RESULTS_COPY = {
  ar: { label: 'Top A&R', listLabel: 'Top A&Rs',
    // No prize since 2026-10-19 (operator retired the $500). The A&R premise, near-verbatim
    // (operator, 2026-10-21): "The A&R Team powers the HOT 100 rankings and helps determine
    // artists we potentially work with."
    cta: { eyebrow: 'The A&R Team', head: ['Powers the', 'HOT 100'],
      body: 'Rate records and help determine the artists we potentially work with.', url: shareCards.JOIN_URL } },
};
// Split a list across as few pages of `per` as possible, evenly, so no page is left with one.
function parseJsonArray(v) { try { const a = JSON.parse(v || 'null'); return Array.isArray(a) ? a : null; } catch (e) { return null; } }
function resultsPages(list, per) {
  if (!list.length) return [];
  const pages = Math.ceil(list.length / per);
  const base = Math.floor(list.length / pages), extra = list.length % pages;   // 13 over 3 pages -> 5, 4, 4
  const out = [];
  for (let i = 0, at = 0; i < pages; i++) { const n = base + (i < extra ? 1 : 0); out.push(list.slice(at, at + n)); at += n; }
  return out;
}
// The 'song' set IS the Makin' It Daily Countdown since 2026-10-02 (it replaced the Top Track
// carousel); 'ar' is still the Top A&R carousel. Each set says which card type renders it.
async function resultsCarouselData(session, set, { photo = true } = {}) {
  if (set === 'song') return countdownCarouselData(session);
  if (set !== 'ar') return null;
  return topArPostData(session, { photo });
}
// The Top A&R POST (2026-12-02, operator-approved mockup public/brand/daily-results/post.html
// ?slide=topar): ONE image of the day's #1 A&R — it replaced the Top 8 A&Rs carousel. Placement
// only: name, @handle, city and the profile photo (the 1200px crop when they have one). Never
// points, grade, email or phone. Same set key ('ar') and routes as the carousel it replaced, so
// the console, the Asana task and the hosting carry on unchanged; it is simply one slide.
async function topArPostData(session, { photo = true } = {}) {
  const day = await dailySetDate(session);
  const dropNo = dropNoOf(session);
  const date = withDropNo(day, dropNo);              // "#82 · 12.04.26"
  const top = await db.get(
    `SELECT p.name AS pname, u.name AS uname, u.instagram, u.location, u.photo_url, u.photo_large_url, p.total_points AS pts
       FROM participants p LEFT JOIN users u ON p.user_id = u.uid
      WHERE p.session_id = ? AND p.verified = 1 AND ${activeUserSql('u')}
      ORDER BY pts DESC, p.created_at ASC LIMIT 1`, [session.id]);
  if (!top) return null;
  const ig = igClean(top.instagram);
  const name = top.uname || top.pname || 'A&R';
  const handle = ig ? '@' + ig : '';
  const city = (top.location || '').trim();
  const pic = photo ? (await photoDataUri(top.photo_large_url)) || (await photoDataUri(top.photo_url)) : null;
  const slides = [{ set: 'ar', slide: 1, total: 1, date, kind: 'topar', name, handle, city, photo: pic }];
  return { set: 'ar', card: 'topArPost', date, day, dropNo, total: 1, top: { name, handle, city }, slides };
}

// ===== THE MAKIN' IT DAILY COUNTDOWN — the carousel that replaced the daily stream =====
// Operator, 2026-10-02: the day's records counted down on Instagram, ONE RECORD A SLIDE, RANK
// ONLY — never a score, an average or a vote count; scores are private to the artist's Track
// Report. cover · #N … #1 · the A&R Team (thanks + Become an A&R) · artists (submit + $1,000).
// The day has 4–16 records. The post goes through Instagram's API, which caps a carousel at
// COUNTDOWN_MAX_SLIDES (10) — so when cover + one slide per record + the two closing slides
// would not fit, #3, #2 and #1 keep their own slides and the rest are GROUPED, lowest ranks
// first, as few slides as it takes (operator, 2026-10-17; at most CD_GROUP_MAX a slide, the
// designer's call). countdownSlidePlan() is that rule, pure and tested.
// A rank slide NEVER shows how many records there were — "3rd place isn't last unless we say
// only 3 were racing" — so it carries its own rank and the blocks from there to #1, nothing else.
// Order matches the console's countdown sort and the clip captions: room average, then more
// ratings, then drop order. Reference tracks and unscored records are not on it.
// Dated the day it POSTS (results_at), like every graphic the day makes.
// Public surface: song title, artist name, Instagram handle. Never email, phone or a score.
const COUNTDOWN_MAX_RECORDS = 17;
const COUNTDOWN_MAX_SLIDES = 10;
const COUNTDOWN_SOLO = 3;                       // #3, #2, #1 always stand alone
// Given n ranked records, the rank slides in posting order: [{ kind: 'rank', rank }] or
// [{ kind: 'group', ranks: [lo..hi] }] for the grouped tail.
// SINCE 2026-12-02 (operator, approved mockup public/_mock-daily-results-posts.html): #3, #2 and
// #1 always stand alone and everything below them rides ONE grouped slide (8 records → #8–#4 on
// slide 2), so a day is six slides: cover · group · #3 · #2 · #1 · Submit Music. A bigger day
// splits the tail into as few groups of at most COUNTDOWN_GROUP_MAX as it takes, the bigger
// groups first (the lowest ranks). A lone #4 is a rank slide, not a group of one.
const COUNTDOWN_GROUP_MAX = 5;
function countdownSlidePlan(n) {
  const solo = Math.min(n, COUNTDOWN_SOLO);
  const rest = n - solo;                                             // ranks n..4
  const out = [];
  let r = n;
  if (rest === 1) out.push({ kind: 'rank', rank: r-- });
  else if (rest > 1) {
    const groups = Math.ceil(rest / COUNTDOWN_GROUP_MAX);
    const base = Math.floor(rest / groups), extra = rest % groups;
    for (let g = 0; g < groups; g++) {
      const size = base + (g < extra ? 1 : 0);
      const ranks = []; for (let k = 0; k < size; k++) ranks.push(r--);
      out.push({ kind: 'group', ranks });
    }
  }
  for (; r >= 1; r--) out.push({ kind: 'rank', rank: r });
  return out;
}
async function countdownCarouselData(session) {
  const rows = await db.all(
    `SELECT r.id, r.idx, r.song_title, r.song_artist, r.song_note, r.artist_instagram, r.room_average,
            (SELECT COUNT(*) FROM votes v WHERE v.round_id = r.id) AS votes
       FROM rounds r
      WHERE r.session_id = ? AND r.status = 'ratified' AND r.room_average IS NOT NULL
        AND COALESCE(r.is_reference, 0) = 0
        AND ${HOT100_SQL('r')}`, [session.id]);
  if (!rows.length) return null;
  rows.sort((a, b) => (Number(b.room_average) - Number(a.room_average)) || (Number(b.votes) - Number(a.votes)) || (a.idx - b.idx));
  const recs = rows.slice(0, COUNTDOWN_MAX_RECORDS).map((r, i) => {
    const m = /(?:IG|instagram)[:\s]+@?([A-Za-z0-9_.]+)/i.exec(r.song_note || '');
    const ig = igClean(r.artist_instagram) || (m ? igClean(m[1]) : null);
    return { rank: i + 1, roundId: r.id, title: (r.song_title || '—').trim(), artist: (r.song_artist || '').trim(), handle: ig ? '@' + ig : '' };
  });
  const day = await dailySetDate(session);
  const date = withDropNo(day, dropNoOf(session));   // "#47 · 10.27.26" on the slides and captions
  const n = recs.length;
  const plan = countdownSlidePlan(n), total = plan.length + 2;   // cover + the plan + Submit Music
  const byRank = Object.fromEntries(recs.map(r => [r.rank, r]));
  const slides = [{ slide: 1, total, date, kind: 'cover', count: n }];
  plan.forEach((p, i) => {
    if (p.kind === 'rank') slides.push({ slide: i + 2, total, date, kind: 'rank', ...byRank[p.rank] });
    else {
      const rows = p.ranks.map(rk => byRank[rk]);
      slides.push({ slide: i + 2, total, date, kind: 'group', lo: p.ranks[0], hi: p.ranks[p.ranks.length - 1], rows,
        handles: rows.map(r => r.handle).filter(Boolean) });
    }
  });
  // The closing slide is the Submit Music ad (2026-12-02); it replaced the A&R Team and the
  // retired tournament slides. share-cards still draws 'team' and 'cta' for older days' re-renders.
  slides.push({ slide: total, total, date, kind: 'ad' });
  return { set: 'song', card: 'countdownSlide', date, day, dropNo: dropNoOf(session), total, records: recs, slides };
}
// ---- A&R Daily → Asana task content (the route is /api/admin/daily/asana-task) ----
const DAILY_ASANA_BUDGET_MS = 20000;   // inside Vercel's 30s, with room for the task create
const DAILY_ASANA_SETS = ['song', 'ar'];
const DAILY_ASANA_MAX_ATTEMPTS = 12;   // */5 cron => an hour of retrying a broken project or token
async function dailyAsanaProject() {
  if (!process.env.ASANA_TOKEN) return null;
  return (await db.get("SELECT v FROM settings WHERE k = 'asana_project'"))?.v || null;
}
// Move ONE post's task forward: create it if it has no gid yet, then attach slides from `next`
// until the deadline. `st` is { gid, url, next, total, done } and is updated in place; `save`
// is called the moment the gid exists and after every slide, so a request or a cron tick that
// dies part-way resumes where it stopped instead of making a second task.
// Slides and caption are built here every time, never the copies stored at render.
async function dailyAsanaAdvance(session, set, st, { project, deadline, save = async () => {} }) {
  const rd = await resultsCarouselData(session, set);
  if (!rd) { st.done = true; st.skipped = 'nothing to post'; await save(); return st; }
  st.total = rd.slides.length;
  if (st.replaceGid) {
    try { await asanaFetch(`/tasks/${st.replaceGid}`, { method: 'DELETE' }); }
    catch (e) { if (!/Asana 404/.test(e.message)) throw e; }
    delete st.replaceGid;
    await save();
  }
  if (!st.gid) {
    // Built live, never the caption stored at render: a day rendered before a copy change
    // would otherwise post the old wording (it did — points and a URL on the Top A&Rs task).
    const caption = resultsCaption(rd);
    const t = await asanaJson('/tasks', 'POST', { name: dailyAsanaTaskName(rd), notes: dailyAsanaNotes(rd, caption), projects: [String(project)] });
    const gid = t && t.data && t.data.gid;
    if (!gid) throw new Error('Asana did not return a task id');
    Object.assign(st, { gid: String(gid), url: (t.data && t.data.permalink_url) || `https://app.asana.com/0/${project}/${gid}`, next: 0 });
    await save();
  }
  const prefix = set === 'song' ? 'countdown' : 'top-ars';
  const day = String(rd.date).replace(/\./g, '-');
  let i = Math.max(0, Math.min(rd.slides.length, parseInt(st.next, 10) || 0));
  for (; i < rd.slides.length; i++) {
    if (Date.now() > deadline) break;
    // Rendered fresh, like the caption: the hosted copies keep whatever the slides looked like
    // when the day rendered (the 09.03–10.01 back-catalogue went out as 13 A&Rs with points).
    const buf = await shareCards.renderPng(rd.card, rd.slides[i]);
    const form = new FormData();
    form.set('parent', st.gid);
    form.set('file', new Blob([buf], { type: 'image/png' }), `${prefix}-${day}-${String(i + 1).padStart(2, '0')}.png`);
    await asanaFetch('/attachments', { method: 'POST', body: form });
    st.next = i + 1;
    await save();
  }
  st.next = i;
  st.done = i >= rd.slides.length;
  if (st.done && !st.doneAt) st.doneAt = now();     // the drop log's "Asana task made" time
  delete st.error;
  await save();
  return st;
}
// The cron step: every QUEUED day that has not finished its two tasks, OLDEST FIRST (operator,
// 2026-10-03: the back-catalogue went in oldest to newest). A day is queued by its render
// (asana_tasks = '{}'); older days only when someone queues them. When both posts are done (or
// gave up) the JSON gets "finished":true, which is what keeps this probe small for good —
// without it, finished days would sit at the head of an oldest-first LIMIT forever.
async function advanceDailyAsanaTasks({ deadline }) {
  const out = { created: 0, attached: 0 };
  const project = await dailyAsanaProject();
  if (!project) return out;
  const days = await db.all(
    `SELECT s.*, j.asana_tasks FROM sessions s JOIN recap_jobs j ON j.session_id = s.id
      WHERE s.mode = 'async' AND s.deleted_at IS NULL AND s.async_state IN ('ratified', 'published')
        AND j.asana_tasks IS NOT NULL AND j.asana_tasks NOT LIKE '%"finished":true%'
      ORDER BY s.window_opens_at ASC LIMIT 4`, []);
  for (const s of days) {
    if (Date.now() > deadline - 3000) break;
    let tasks = {};
    try { tasks = JSON.parse(s.asana_tasks || '{}') || {}; } catch (e) { tasks = {}; }
    const owed = DAILY_ASANA_SETS.filter(set => {
      const st = tasks[set];
      return !(st && st.done) && !(st && (st.attempts || 0) >= DAILY_ASANA_MAX_ATTEMPTS);
    });
    const save0 = () => db.run('UPDATE recap_jobs SET asana_tasks = ? WHERE session_id = ?', [JSON.stringify(tasks), s.id]);
    if (!owed.length) { tasks.finished = true; await save0(); continue; }
    const claim = await db.run(
      'UPDATE recap_jobs SET asana_claimed_at = ? WHERE session_id = ? AND (asana_claimed_at IS NULL OR asana_claimed_at < ?)',
      [now(), s.id, now() - 10 * 60000]);
    if (!claim.changes) continue;
    const save = () => db.run('UPDATE recap_jobs SET asana_tasks = ? WHERE session_id = ?', [JSON.stringify(tasks), s.id]);
    try {
      for (const set of owed) {
        if (Date.now() > deadline - 3000) break;
        const st = tasks[set] = tasks[set] || {};
        const hadGid = !!st.gid, before = Number(st.next) || 0;
        try {
          await dailyAsanaAdvance(s, set, st, { project, deadline: deadline - 2000, save });
          if (!hadGid && st.gid) out.created++;
          out.attached += (Number(st.next) || 0) - before;
        } catch (e) {
          st.attempts = (st.attempts || 0) + 1;
          st.error = String(e.message || e).slice(0, 200);
          await save();
          console.error(`[daily] asana ${set} task failed:`, st.error);
        }
      }
      if (DAILY_ASANA_SETS.every(set => tasks[set] && (tasks[set].done || (tasks[set].attempts || 0) >= DAILY_ASANA_MAX_ATTEMPTS))) {
        tasks.finished = true;
        await save();
      }
    } finally {
      await db.run('UPDATE recap_jobs SET asana_claimed_at = NULL WHERE session_id = ?', [s.id]);
    }
  }
  return out;
}
function dailyAsanaTaskName(rd) {
  return `${rd.set === 'song' ? DAILY_STREAM_NAME : 'Top A&Rs'} — ${rd.date}`;
}
// @makinitmusicreview no longer exists (operator, 2026-10-23: it is now @TheAnRTeam), and a dead
// handle as a collaborator makes Meta fail the whole post.
const TOP_AR_COLLAB = '@TheAnRTeam';
// The countdown posts from @makinit4indies with @TheAnRTeam and the top 3 artists invited as
// collaborators (operator, 2026-10-17; Instagram allows five). The task is made at the render
// (the close); the operator's job schedules both posts in SocialBee that evening, with their
// post times set: countdown 6:00 AM ET on the results day, Top A&Rs 9:00 AM.
const COUNTDOWN_FROM = '@makinit4indies';
const COUNTDOWN_COLLAB = '@TheAnRTeam';
const COUNTDOWN_COLLAB_TOP = 3;
const COUNTDOWN_POST_TIME = '6:00 AM ET';
const TOP_AR_POST_TIME = '9:00 AM ET';
// Meta's rules for one post (operator, 2026-10-23): at most 5 collaborators, and each handle
// appears ONCE in the whole post. A collaborator is never also tagged on a slide, and nobody is
// tagged twice, or the post goes over Meta's limit and fails. `seen` holds every handle already
// used (lower-cased); `once` returns the ones not yet used and marks them.
function handleOnce(seen) {
  return hs => hs.filter(h => {
    const k = String(h || '').toLowerCase();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
function dailyAsanaNotes(rd, caption) {
  const out = ['Caption (paste as-is):', '', caption, ''];
  if (rd.set === 'song') {
    const once = handleOnce(new Set([COUNTDOWN_COLLAB.toLowerCase()]));
    const top = [];
    for (const sl of rd.slides.filter(sl => sl.kind === 'rank' && sl.rank <= COUNTDOWN_COLLAB_TOP && sl.handle)
      .sort((a, b) => a.rank - b.rank)) if (once([sl.handle]).length) top.push(`${sl.handle} (#${sl.rank})`);
    out.push('—', `Schedule in SocialBee from ${COUNTDOWN_FROM} to post at ${COUNTDOWN_POST_TIME} on ${rd.day || rd.date}.`,
      `Collab: invite ${COUNTDOWN_COLLAB}${top.length ? ' and the top 3 artists: ' + top.join(', ') : ''} as collaborators.`, '');
    const cm = countdownComments(rd).comments;
    if (cm.length) {
      out.push('—', 'Comments: post each one under the carousel once it is up.', '');
      cm.forEach((c, i) => out.push(`${i + 1}) ${c}`, ''));
    }
    const tags = [];
    for (const sl of rd.slides) {
      if (sl.kind === 'rank' && sl.handle) {
        const h = once([sl.handle]);
        if (h.length) tags.push(`Slide ${sl.slide} (#${sl.rank}): ${h[0]}`);
      } else if (sl.kind === 'group' && sl.handles && sl.handles.length) {
        const h = once(sl.handles);
        if (h.length) tags.push(`Slide ${sl.slide} (#${sl.lo}–#${sl.hi}): ${h.join(', ')}`);
      }
    }
    if (tags.length) out.push('—', 'Tag each artist on their own slide (every artist on a grouped slide):', ...tags, '');
    out.push('Collaborators are not tagged on a slide, and no one is tagged twice: Meta counts each handle once per post.',
      'Artists with no Instagram handle on file are not tagged or mentioned.', '');
  } else {
    // One image since 2026-12-02: collab @TheAnRTeam and the #1 A&R (when they have a handle).
    const top = rd.top || {};
    const heroHandle = top.handle && top.handle.toLowerCase() !== TOP_AR_COLLAB.toLowerCase() ? top.handle : null;
    out.push('—', `Schedule in SocialBee from ${COUNTDOWN_FROM} to post at ${TOP_AR_POST_TIME} on ${rd.day || rd.date}.`);
    out.push(heroHandle ? `Collab: invite ${TOP_AR_COLLAB} and ${heroHandle} (the Top A&R) as collaborators.`
      : `Collab: invite ${TOP_AR_COLLAB} as a collaborator. The Top A&R (${top.name}) has no Instagram handle on file, so they are not a collaborator.`);
    out.push('Check the handle is public on the day; a private or missing one is left off.', '');
  }
  out.push('—', rd.total === 1 ? 'Post the attached image as one Instagram post.' : `Post the ${rd.total} attached slides in order as one Instagram carousel.`, 'Generated by The A&R Room.');
  return out.join('\n');
}

// The post caption names NOBODY (operator, 2026-10-02): Instagram stops notifying anyone once a
// caption mentions more than 10 accounts, and a day has up to 16. The artists are tagged on
// their own slides and mentioned in comments, four to a comment (countdownComments). The caption
// says what the post is and gives both asks. No scores here either.
function countdownCarouselCaption(d) {
  // Approved 2026-12-02 (public/_mock-daily-results-posts.html): keyword first line, the top 3
  // by NAME (they are the post's collaborators; the caption still mentions no handles, see above),
  // where the rest are, then the one ask. No hashtags (the global caption rules: campaign tags only).
  const recs = d.records || [];
  const n = recs.length;
  const drop = d.dropNo ? `Drop #${d.dropNo}.` : `${d.date}.`;
  const lines = [`The Daily Countdown: the top ${n} records from independent artists, ranked by the Makin’ It A&R Team. ${drop}`, ''];
  for (const r of recs.slice(0, 3)) lines.push(`#${r.rank} “${r.title}”${r.artist ? ' by ' + r.artist : ''}`);
  if (n > 3) {
    const groups = (d.slides || []).filter(sl => sl.kind === 'group' || (sl.kind === 'rank' && sl.rank > 3));
    const first = groups.length ? groups[0].slide : 2, last = groups.length ? groups[groups.length - 1].slide : 2;
    const where = first === last ? `slide ${first}` : `slides ${first}–${last}`;
    lines.push(n === 4 ? `#4 is on ${where}.` : `#4–#${n} are on ${where}.`);
  }
  lines.push('', 'Every artist gets a Track Report from the A&R Team. Comment #REVIEW to submit your music for a free review.');
  return lines.join('\n');
}
// The artist mentions, posted as comments under the carousel: FOUR artists a comment so every
// mention notifies, one line each in the operator's wording (2026-10-02) — "Follow all the
// artists who made the countdown: @a, @b, Name, @c". Names only, no ranks or song titles, in
// carousel order (bottom up). An artist with two records on the day is mentioned once. An
// artist with no Instagram handle on file is simply not mentioned (operator, 2026-10-02).
const COUNTDOWN_PER_COMMENT = 4;
const COUNTDOWN_COMMENT_LEAD = 'Follow all the artists who made the countdown:';
function countdownComments(d) {
  const people = [];
  for (const r of d.records.slice().reverse()) {
    if (!r.handle) continue;
    const key = r.handle.toLowerCase();
    if (people.some(p => p.key === key)) continue;
    people.push({ key, who: r.handle });
  }
  const comments = [];
  for (let i = 0; i < people.length; i += COUNTDOWN_PER_COMMENT)
    comments.push(`${COUNTDOWN_COMMENT_LEAD} ${people.slice(i, i + COUNTDOWN_PER_COMMENT).map(p => p.who).join(', ')}`);
  return { comments };
}
// The post caption: plain, the same names as the slides, handles where we have them.
function resultsCaption(d) {
  if (d.card === 'countdownSlide') return countdownCarouselCaption(d);
  const hero = d.slides[0].hero || {};
  const lists = d.slides.filter(s => s.kind === 'list').flatMap(s => s.rows);
  const lines = [];
  if (d.set === 'song') {
    lines.push(`Top Track · ${d.date}`, `${hero.title} by ${hero.sub}${hero.handle ? ' ' + hero.handle : ''}`.trim());
    if (lists.length) lines.push('', 'Also played:', ...lists.map(r => `${r.rank}. ${r.line1}${r.line2 ? ' by ' + r.line2 : ''}`));
    lines.push('', 'Submit your music. Free review by The A&R Team.', shareCards.SUBMIT_URL);
  } else {
    // The Top A&R post (approved 2026-12-02); the closing line is the operator's own wording.
    const t = d.top || {};
    const drop = d.dropNo ? `Drop #${d.dropNo}.` : `${d.date}.`;
    lines.push(`Top A&R on the Makin’ It A&R Team: ${t.name}. ${drop}`, '',
      'A&Rs rate new music from independent artists and predict how the team will score it. The closest ears top the day.', '',
      'Got a good ear for music? Prove it. Comment #ANR to apply for the A&R Team.');
    return lines.join('\n');
  }
  lines.push('', IG_TAGS);
  return lines.join('\n');
}

// ===== THE DAILY RESULTS POSTS FEED — what the mim-dev job schedules (2026-12-02) =====
// One drop's three Instagram posts, ready to schedule: the 6-slide countdown carousel, the 60s
// story video (built on mim-dev from story.* — public/brand/daily-results/story.html + an MP3) and
// the Top A&R post. The collaborator and tag lists are decided HERE, once, under Meta's rules
// (≤5 collaborators on slide 1, each handle once in the whole post): the countdown collabs
// @TheAnRTeam + the top 3 artists, so the top-3 slides carry no tag, and every artist from #4
// down with a handle is tagged on the grouped slide. The job still checks every handle is public
// on the day and drops the ones that are not (they go stale).
// THE SEAL: this carries ranks before the publish (the posts are scheduled the evening of the
// close for 6 AM). It is behind SOCIAL_FEED_TOKEN only, never a public or player route.
const STORY_MAX_RECORDS = 8;
const TOP_AR_DELAY_MIN = 180;          // the Top A&R post goes 3 hours after the countdown (6 → 9 AM ET)
async function dailySocialPlan(session, base) {
  const song = await countdownCarouselData(session);
  if (!song) return null;
  const ar = await topArPostData(session, { photo: false });
  const at = Number(session.results_at) || null;
  const slideUrl = (set, n) => `${base}/api/social/daily-results/slide?s=${encodeURIComponent(session.id)}&set=${set}&slide=${n}`;
  // Countdown collabs and tags
  const once = handleOnce(new Set([COUNTDOWN_COLLAB.toLowerCase()]));
  const collabs = [COUNTDOWN_COLLAB];
  for (const r of song.records.filter(r => r.rank <= COUNTDOWN_COLLAB_TOP && r.handle)) collabs.push(...once([r.handle]));
  const tags = song.slides.map(sl => {
    if (sl.kind === 'group') return once(sl.handles || []);
    if (sl.kind === 'rank' && sl.rank > COUNTDOWN_COLLAB_TOP && sl.handle) return once([sl.handle]);
    return [];
  });
  const comments = countdownComments(song).comments;
  // Story: the top 8 and every record's audio link in rank order; the job plays the first one
  // that is a real audio file (#1's, else #2's …). DSP links are passed too; the job skips them.
  const top = song.records.slice(0, STORY_MAX_RECORDS);
  const plays = song.records.length ? await db.all(
    `SELECT id, play_url FROM rounds WHERE id IN (${song.records.map(() => '?').join(',')})`, song.records.map(r => r.roundId)) : [];
  const playOf = Object.fromEntries(plays.map(r => [r.id, r.play_url || null]));
  const story = { drop: song.dropNo || null, date: song.date.replace(/^#\d+ · /, ''),
    records: top.map(r => ({ rank: r.rank, title: r.title, artist: r.artist, handle: r.handle })),
    audio: song.records.map(r => ({ rank: r.rank, url: playOf[r.roundId] || null })).filter(a => a.url) };
  const arHandle = ar && ar.top.handle && ar.top.handle.toLowerCase() !== TOP_AR_COLLAB.toLowerCase() ? ar.top.handle : null;
  return {
    session: session.id, dropNo: song.dropNo || null, day: song.day, date: song.date,
    state: session.async_state || null, publishAt: at,
    countdown: { at, caption: resultsCaption(song), firstComment: comments[0] || null, comments,
      collabs, tags, slides: song.slides.map(sl => slideUrl('song', sl.slide)) },
    story: { at, ...story },
    topAr: ar ? { at: at ? at + TOP_AR_DELAY_MIN * 60000 : null, caption: resultsCaption(ar),
      collabs: [TOP_AR_COLLAB, ...(arHandle ? [arHandle] : [])], tags: [[]], slides: [slideUrl('ar', 1)], name: ar.top.name } : null,
  };
}
function socialFeedAuth(req, res) {
  const token = process.env.SOCIAL_FEED_TOKEN || '';
  if (!token) { send(res, 503, { error: 'Social feed not configured (set SOCIAL_FEED_TOKEN)' }); return false; }
  const given = (req.headers['x-social-token'] || '').toString();
  const okTok = given.length === token.length && given.length > 0 && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
  if (!okTok) { send(res, 401, { error: 'Bad token' }); return false; }
  return true;
}

// The weekly winner posts (039) were RETIRED 2026-10-23 (operator: no weekly show, no prizes).
// weekStartOf stays as the tests' name for the weekly report's Monday.
const weekStartOf = day => weekStartFor(day);
// Publish the day: make sure the day's Instagram posts are rendered (the Daily Countdown, the
// Top A&R carousel), queue the A&R digest, and flip the session to completed/published.
//
// The status flip to 'completed' is what makes playerState's recap branch fire — which is
// why it happens at 3PM and not at the noon close. Flipping three hours early would reveal
// every room average while the results are still supposed to be sealed.
//
// THE CARDS ARE BEST-EFFORT; THE REVEAL IS NOT.
//
// The plan called for skipping the publish entirely when BLOB_READ_WRITE_TOKEN is unset, so
// a day is never marked published without the Top 8 cards that form every digest's common
// block. On reflection that trades a small harm for a much larger one: a publish that skips
// does not retry into existence — it stalls, and every A&R sits on a sealed screen with no
// results, indefinitely, because of an env var. Results are the thing they are waiting for
// and the schedule is a promise.
//
// So the reveal always happens, and the graphics are attempted per-card with a failure
// logged and the URL left null. The digest template already drops a missing card, and for
// anyone who actually played, the substance of that mail is the round-by-round table, not
// the graphics. The console's daily status surfaces the missing cards so a re-render is a
// visible piece of work rather than a silent degradation.
// The recap_jobs claim. Vercel can double-invoke a scheduled run, and two renderers or two
// publishers would both do the work (two broadcasts, two sets of uploads). claimed_at is the
// token; a claim older than 10 minutes is treated as abandoned so a crashed render cannot
// wedge the day forever.
async function claimRecapJob(sessionId) {
  const stale = now() - 10 * 60000;
  await db.run(
    'INSERT INTO recap_jobs (session_id, created_at, stage, claimed_at) VALUES (?,?,?,?) ON CONFLICT (session_id) DO NOTHING',
    [sessionId, now(), 'daily', null]);
  const claim = await db.run(
    "UPDATE recap_jobs SET claimed_at = ?, stage = 'daily' WHERE session_id = ? AND (claimed_at IS NULL OR claimed_at < ?)",
    [now(), sessionId, stale]);
  return !!claim.changes;
}

// Every graphic the day produces, rendered and hosted into recap_jobs. Runs at stream_at so
// the Livestream Countdown's clips and carousels can be posted after the stream, and again
// inside the publish if the stream step never ran (a day in flight across a deploy).
//
// THE SEAL: these are hosted before the results publish, which is fine only because the
// livestream has already revealed them — do not move this step ahead of stream_at.
async function renderDailyGraphicsInto(session, { deadline = null } = {}) {
  const sessionId = session.id;
  // Deterministic paths — uploadPng is allowOverwrite, so a re-run replaces rather than
  // accumulating a new URL every time.
  const day = session.drop_day || etDay(Number(session.window_opens_at) || now());
  // Retired 2026-10-02: the Top 8 cards + their caption, and the A&R Meeting Recap cover,
  // thumbnail and caption. Their recap_jobs columns stay (additive schema) and are no longer
  // written; old days keep whatever they had.
  // The results carousels, same contract, one set at a time so a failure in one cannot cost
  // the other. A partly-hosted set is stored as null: the console renders the whole set live
  // rather than showing three hosted slides and a hole.
  const results = { song: { urls: null, caption: null }, ar: { urls: null, caption: null } };
  for (const set of ['song', 'ar']) {
    try {
      const rd = await resultsCarouselData(session, set);
      if (!rd) continue;
      results[set].caption = resultsCaption(rd);
      const urls = [];
      for (const sl of rd.slides) {
        if (deadline && Date.now() > deadline) break;
        const file = set === 'song' ? `countdown-${sl.slide}` : `results-${set}-${sl.slide}`;
        urls.push(await uploadPng(`daily/${day}/${file}.png`, await shareCards.renderPng(rd.card, sl)));
      }
      if (urls.length === rd.slides.length) results[set].urls = JSON.stringify(urls);
    } catch (e) {
      console.error(`[daily] results carousel (${set}) failed:`, e.message);
    }
  }
  // (The daily winner posts of 039 were retired 2026-10-03 — the Daily Countdown carousel centres
  // the winner; the weekly pair renders on demand. recap_jobs.winner_* stay NULL.)
  await db.run(
    `UPDATE recap_jobs SET results_song_urls = ?, results_ar_urls = ?, results_song_caption = ?, results_ar_caption = ? WHERE session_id = ?`,
    [results.song.urls, results.ar.urls, results.song.caption, results.ar.caption, sessionId]);
  await db.run('UPDATE recap_jobs SET rendered_at = ? WHERE session_id = ?', [now(), sessionId]);
  // Queue the day's two Asana tasks (the cron makes them). COALESCE so a re-render never
  // resets a task that already exists.
  await db.run("UPDATE recap_jobs SET asana_tasks = COALESCE(asana_tasks, '{}') WHERE session_id = ?", [sessionId]);
}

// The stream-time step on its own: claim, render, release the claim (the publish claims again
// later). Returns false when another invocation owns the job.
async function renderDailyGraphics(session, { deadline = null } = {}) {
  if (!(await claimRecapJob(session.id))) return false;
  try { await renderDailyGraphicsInto(session, { deadline }); }
  finally { await db.run('UPDATE recap_jobs SET claimed_at = NULL WHERE session_id = ?', [session.id]); }
  return true;
}

async function publishDailyDrop(session, { deadline = null } = {}) {
  const sessionId = session.id;
  if (!(await claimRecapJob(sessionId))) return false;    // another invocation owns this publish

  const job = await db.get('SELECT rendered_at FROM recap_jobs WHERE session_id = ?', [sessionId]);
  if (!(job && job.rendered_at)) await renderDailyGraphicsInto(session, { deadline });
  // A day rendered before the Asana step shipped is queued here instead.
  await db.run("UPDATE recap_jobs SET asana_tasks = COALESCE(asana_tasks, '{}') WHERE session_id = ?", [sessionId]);

  try { await enqueueDailyDigest(session); }
  catch (e) { console.error('[daily] digest enqueue failed:', e.message); }

  // status='completed' is the LAST thing, so a failure above leaves the day unpublished and
  // the next tick retries rather than stranding it half-revealed.
  await db.run(
    "UPDATE sessions SET async_state = 'published', status = 'completed', published_at = ? WHERE id = ? AND async_state = 'ratified'",
    [now(), sessionId]);
  await realtime.publish(sessionId, 'round');
  return true;
}

// ===== The drop log (050) =====
// One day's timeline for the console: what happened, when, and what is still due. Read off the
// columns that already record a step (published_at, rendered_at, the notify/artist queues, the
// callback) plus drop_events for the moments nothing else records. Admin-triggered, one day at
// a time; every query is keyed on the session (CLAUDE.md #1 rule).
//
// Each line: { key, label, at, atLabel, state, detail, url, scheduled, due, dueLabel }
//   state = done | due | late | failed | unrecorded
//   scheduled = a day from before the log existed: `at` is the PLANNED time, not a recorded one.
const DROP_LOG_LATE_MS = 30 * 60000;
// The Top A&Rs post goes up three hours after the countdown (operator's chain, 2026-10-17:
// 6 AM countdown, 9 AM Top A&Rs). A post must be SCHEDULED by the time it is meant to go out,
// so that is when its line turns late.
const DROP_LOG_ARS_POST_AFTER_MIN = 180;
const DROP_LOG_IG = { ig_countdown: `IG post scheduled: ${DAILY_STREAM_NAME}`, ig_ars: 'IG post scheduled: Top A&Rs' };

function dropLogWhen(ts) {
  if (!ts) return null;
  return `${etDayLabel(etDay(Number(ts)))} · ${String(etClockLabel(ts)).replace(/ ET$/, '')}`;
}

async function dropLog(session, { ts = now() } = {}) {
  const sid = session.id;
  const state = session.async_state || 'scheduled';
  const sched = await dailySchedule();
  const evRows = await db.all('SELECT event, at, target_at, detail, url, by_uid FROM drop_events WHERE session_id = ? ORDER BY at ASC', [sid]);
  const ev = (name) => evRows.filter(e => e.event === name);
  const last = (name) => { const r = ev(name); return r.length ? r[r.length - 1] : null; };
  const lines = [];
  const add = (key, label, o = {}) => {
    const line = { key, label, at: o.at ? Number(o.at) : null, detail: o.detail || null, url: o.url || null,
      scheduled: !!o.scheduled, due: o.due ? Number(o.due) : null, state: o.state || null };
    if (!line.state) {
      if (line.at) line.state = 'done';
      else if (o.unrecorded) line.state = 'unrecorded';
      else if (line.due && ts > line.due + DROP_LOG_LATE_MS) line.state = 'late';
      else line.state = 'due';
    }
    line.atLabel = dropLogWhen(line.at);
    line.dueLabel = dropLogWhen(line.due);
    lines.push(line);
  };
  const past = (st) => ['open', 'closing', 'ratified', 'published'].indexOf(state) >= ['open', 'closing', 'ratified', 'published'].indexOf(st);

  // Received — every push is its own line; a day pushed before the log existed falls back to
  // when its records were inserted (a re-push replaced them, so that is the LAST push).
  const pushes = ev('received');
  if (pushes.length) pushes.forEach(e => add('received', 'Received', { at: e.at, detail: e.detail }));
  else {
    const r = await db.get('SELECT MIN(created_at) AS at, COUNT(*) AS n FROM rounds WHERE session_id = ? AND COALESCE(is_reference, 0) = 0', [sid]);
    if (r && r.at) add('received', 'Received', { at: r.at, detail: `${Number(r.n) || 0} records` });
  }

  // Opened
  const o = last('opened');
  if (o) add('opened', 'Opened', { at: o.at, detail: o.detail });
  else if (state !== 'scheduled') add('opened', 'Opened', { at: session.window_opens_at, scheduled: true });
  else add('opened', 'Opened', { due: session.window_opens_at });

  // A&R emails: one line per broadcast — "voting is open", then the results mail.
  const mail = async (kind, label, due) => {
    const b = await db.get('SELECT id, status, created_at FROM notify_broadcasts WHERE kind = ? AND ref_id = ?', [kind, sid]);
    if (!b) { if (due) add(kind, label, { due }); return; }
    const c = await db.get(
      `SELECT SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN status NOT IN ('sent','failed') THEN 1 ELSE 0 END) AS pending,
              MAX(sent_at) AS last
         FROM notify_recipients WHERE broadcast_id = ?`, [b.id]);
    const sent = Number(c && c.sent) || 0, failed = Number(c && c.failed) || 0, pending = Number(c && c.pending) || 0;
    if (!sent && !failed && !pending) { add(kind, label, { at: b.created_at, detail: 'No one to send to' }); return; }
    const parts = [`${sent} sent`];
    if (failed) parts.push(`${failed} failed`);
    if (pending) parts.push(`${pending} still to send`);
    parts.push(`started ${String(etClockLabel(b.created_at)).replace(/ ET$/, '')}`);
    const finished = !pending && (sent || failed);
    add(kind, label, { at: finished ? (c.last || b.created_at) : null, due: due || b.created_at, detail: parts.join(' · '),
      state: finished ? (sent ? 'done' : 'failed') : null });
  };
  if (state !== 'scheduled') await mail('daily_open', 'Email sent: voting is open', null);

  // Closed
  const cl = last('closed');
  if (cl) add('closed', 'Closed', { at: cl.at, detail: cl.detail });
  else if (past('closing')) add('closed', 'Closed', { at: session.window_closes_at, scheduled: true });
  else add('closed', 'Closed', { due: session.window_closes_at });

  // Tallied — the event, else the last record's tally claim (a real time, just never rolled up).
  const t = last('tallied');
  if (t) add('tallied', 'Tallied', { at: t.at, detail: t.detail });
  else if (past('ratified')) {
    const r = await db.get("SELECT MAX(tally_claimed_at) AS at, COUNT(*) AS n FROM rounds WHERE session_id = ? AND status = 'ratified'", [sid]);
    if (r && r.at) add('tallied', 'Tallied', { at: r.at, detail: `${Number(r.n) || 0} records scored` });
    else add('tallied', 'Tallied', { unrecorded: true });
  } else add('tallied', 'Tallied', { due: session.window_closes_at });

  // Graphics + Asana
  const job = await db.get('SELECT rendered_at, asana_tasks FROM recap_jobs WHERE session_id = ?', [sid]);
  add('rendered', 'Graphics rendered', job && job.rendered_at
    ? { at: job.rendered_at, detail: `${DAILY_STREAM_NAME} · Top A&Rs` }
    : { due: dropStreamAt(session, sched) });
  let tasks = null;
  try { tasks = job && job.asana_tasks ? JSON.parse(job.asana_tasks) : null; } catch (e) { tasks = null; }
  // No Asana project set up = no Asana lines, unless a task was made before it was taken away.
  const asanaOn = !!(await dailyAsanaProject()) || DAILY_ASANA_SETS.some(set => tasks && tasks[set] && tasks[set].gid);
  for (const set of (asanaOn ? DAILY_ASANA_SETS : [])) {
    const label = `Asana task made: ${set === 'song' ? DAILY_STREAM_NAME : 'Top A&Rs'}`;
    const st = tasks && tasks[set];
    if (!tasks) { if (job && job.rendered_at) add('asana_' + set, label, { unrecorded: true, detail: 'Not queued' }); continue; }
    if (st && st.done) add('asana_' + set, label, st.doneAt
      ? { at: st.doneAt, url: st.url, detail: st.skipped || `${st.total || 0} slides attached` }
      : { unrecorded: true, url: st.url, state: 'done', detail: st.skipped || 'Made (time not recorded)' });
    else if (st && st.error) add('asana_' + set, label, { state: 'failed', url: st.url, detail: st.error });
    else add('asana_' + set, label, { due: job.rendered_at, url: st && st.url,
      detail: st && st.gid ? `${st.next || 0} of ${st.total || '?'} slides attached` : null });
  }

  // Revealed
  add('revealed', 'Revealed', session.published_at
    ? { at: session.published_at, detail: 'Results live on /daily' }
    : { due: session.results_at });

  // Instagram — scheduled in SocialBee by the daily browser automation, which reports it here
  // (or the operator, by hand). The line's time is when it was scheduled; the detail says when
  // the post goes out.
  const igDue = { ig_countdown: Number(session.results_at), ig_ars: Number(session.results_at) + DROP_LOG_ARS_POST_AFTER_MIN * 60000 };
  for (const k of Object.keys(DROP_LOG_IG)) {
    const m = last(k);
    if (m) {
      const parts = [];
      if (m.target_at) parts.push(`Posts ${dropLogWhen(m.target_at)}`);
      if (m.detail) parts.push(m.detail);
      add(k, DROP_LOG_IG[k], { at: m.at, url: m.url, detail: parts.join(' · ') || null });
    } else add(k, DROP_LOG_IG[k], { due: igDue[k], detail: `Post due ${dropLogWhen(igDue[k])}` });
  }

  // Results email + Track Reports, artistDelayMin after the reveal.
  const mailDue = Number(session.published_at || session.results_at) + sched.artistDelayMin * 60000;
  await mail('digest_daily', 'Email sent: results', mailDue);
  const an = await db.get(
    `SELECT SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN status NOT IN ('sent','failed') THEN 1 ELSE 0 END) AS pending,
            MAX(sent_at) AS last
       FROM artist_notices WHERE session_id = ? AND channel = 'email'`, [sid]);
  const aSent = Number(an && an.sent) || 0, aFailed = Number(an && an.failed) || 0, aPending = Number(an && an.pending) || 0;
  if (aSent || aFailed || aPending) {
    const parts = [`${aSent} sent`]; if (aFailed) parts.push(`${aFailed} failed`); if (aPending) parts.push(`${aPending} still to send`);
    const finished = !aPending;
    add('track_reports', 'Track Reports sent', { at: finished ? an.last : null, due: mailDue, detail: parts.join(' · '),
      state: finished ? (aSent ? 'done' : 'failed') : null });
  } else add('track_reports', 'Track Reports sent', { due: mailDue });

  // Makinitmag results callback
  if (session.results_status || (process.env.RESULTS_CALLBACK_URL && session.published_at)) {
    const rs = session.results_status;
    add('callback', 'Makinitmag updated', rs === 'sent'
      ? { at: session.results_pushed_at, detail: 'Results sent to the submission system' }
      : rs ? { state: 'failed', at: session.results_pushed_at, detail: `Callback ${rs} after ${session.results_attempts || 0} tries` }
           : { due: session.published_at, detail: session.results_attempts ? `${session.results_attempts} tries so far` : null });
  }

  // "We're live" presses (051) — read off their own queue, one line per press.
  for (const c of (await liveCallState(session)).calls) {
    const parts = [`${c.emailsSent} emails`, `${c.textsSent} texts`];
    if (c.failed.length) parts.push(`${c.failed.length} failed`);
    if (c.pending) parts.push(`${c.pending} still to send`);
    add('live_call', 'Artists told we\'re live', { at: c.pending ? null : (c.lastAt || c.startedAt), due: c.startedAt,
      detail: parts.join(' · '), state: c.pending ? null : (c.emailsSent || c.textsSent ? 'done' : 'failed') });
  }

  // Oldest first; anything without a time sorts by when it is due, in the order added.
  const key = (l) => l.at || l.due || Infinity;
  return lines.map((l, i) => ({ l, i })).sort((a, b) => (key(a.l) - key(b.l)) || (a.i - b.i)).map(x => x.l);
}

// The A&R Team's daily surface. Returns the participant's whole queue — every record of the
// day, in THEIR deterministic order — plus where they are in it and what the day is worth.
//
// THE SEAL, and it is stricter here than on a live show. Omit keys rather than nulling them:
// `room_average: null` versus a number is itself a tell once one record tallies.
//   * no room_average, no split — ever, before the results publish
//   * no other participant's taste / predict / points / rank / tier
//   * NO PER-RECORD VOTE COUNTS. On a live show a vote count means "how many people are in
//     the room"; across a 21-hour window with every record open at once it is a POPULARITY
//     signal — "record 7 has 180 evaluations and record 12 has 40" says where the room's
//     attention went, which is the direction-adjacent inference the seal rule forbids.
//     Only the session-level participant count ships.
// myVote and myComment DO ship: they are the A&R's own answers, and showing "you gave this a
// 7" on revisit is the point of being able to navigate back.
// Replay the Day copy (operator, 2026-10-31, verbatim). Plain and direct; said everywhere.
const REPLAY_INTRO = 'Replay the Day gives you a chance to sharpen your skills by practicing on previous days\u2019 drops. Rate the songs, get instant feedback, and see how you stack up.';
const REPLAY_PRACTICE_LINE = 'Practice only. No points are awarded.';
async function asyncPlayerState(participant, session, count, opts = {}) {
  const ts = now();
  const opens = Number(session.window_opens_at) || 0;
  const closes = Number(session.window_closes_at) || 0;
  const results = Number(session.results_at) || 0;

  const rows = await db.all(
    // artist_side is read for the running order ONLY (Industry / Indie alternate). It is never
    // copied onto a queue item: industry records are rated blind (057).
    `SELECT id, idx, song_title, song_artist, artist_note, play_url, artist_instagram, artist_profile_url,
            song_stage, uses_ai, status, artist_side
       FROM rounds WHERE session_id = ? AND status IN ('voting','closed','ratified') ORDER BY idx ASC`,
    [session.id]);
  const total = rows.length;

  const mine = await db.all(
    `SELECT v.round_id, v.taste, v.predict FROM votes v JOIN rounds r ON r.id = v.round_id
      WHERE r.session_id = ? AND v.participant_id = ?`, [session.id, participant.id]);
  const byRound = new Map(mine.map(v => [v.round_id, v]));
  const comments = await db.all(
    `SELECT c.round_id, c.body FROM round_comments c JOIN rounds r ON r.id = c.round_id
      WHERE r.session_id = ? AND c.participant_id = ?`, [session.id, participant.id]);
  const cmtBy = new Map(comments.map(c => [c.round_id, c.body]));
  const reports = await db.all(
    `SELECT rr.round_id, rr.reason FROM round_reports rr JOIN rounds r ON r.id = rr.round_id
      WHERE r.session_id = ? AND rr.participant_id = ?`, [session.id, participant.id]);
  const repBy = new Map(reports.map(r => [r.round_id, r.reason]));

  // The A&R's own running order. Pure function of (uid, session) — nothing stored, so resume
  // is free and there is no cursor to go stale when a record is deleted or a second tab votes.
  const ordered = asyncQueueOrder(participant.user_id || participant.id, session.id, rows);
  const voted = mine.length;
  // A reported record is DEALT WITH for this A&R. See asyncHandled — if it stayed in the way,
  // an honest report on a dead link would cost the reporter their completion bonus.
  const handled = rows.reduce((n, r) => n + (byRound.has(r.id) || repBy.has(r.id) ? 1 : 0), 0);
  const reportsTotal = rows.reduce((n, r) => n + (repBy.has(r.id) ? 1 : 0), 0);

  let phase;
  // The admin rating window (2026-10-29): a platform admin keeps the ordinary queue past the
  // public close until the window ends. Null for everyone else, so nothing below changes.
  const adminWindow = ts >= closes ? await adminGraceFor(participant, session, ts) : null;
  // REPLAY THE DAY (053): `replay` says this A&R MAY replay the drop; `replayWalk` says the
  // page asked for it (?replay=1) — a published drop is the recap unless they chose to replay,
  // or the results email would land everyone in a walk. An admin on a drop that has not
  // published has no recap to land on, so the walk is the default there (the stream demo).
  const replay = ts >= closes && !adminWindow ? await replayModeFor(participant, session, ts) : null;
  const replayWalk = !!replay && (!!opts.replay || (replay.admin && session.async_state !== 'published'));
  const demoVotes = replay ? await replayVotesFor(participant.user_id, session.id) : {};
  // A replay rating counts as handled for the walk (and for nothing else).
  const handledDemo = replay ? rows.reduce((n, r) => n + (!byRound.has(r.id) && !repBy.has(r.id) && demoVotes[r.id] ? 1 : 0), 0) : 0;
  const replayLeft = replayWalk && total > 0 && handled + handledDemo < total;
  if ((session.status === 'completed' || (session.async_state === 'published' && ts >= results)) && !replayLeft) phase = 'recap';
  else if (ts < opens || session.async_state === 'scheduled') phase = 'waiting';
  else if (ts >= closes && !adminWindow && !replayWalk) phase = 'sealed';       // rated, tallying or tallied — results at 3PM
  else phase = handled + handledDemo >= total && total > 0 ? 'done' : 'queue';

  // Before the day opens the queue ships EMPTY — titles and pre-release links are a reveal,
  // and there is no reason for them to exist client-side three hours early.
  const open = phase === 'queue' || phase === 'done' || phase === 'sealed';
  const queue = !open ? [] : ordered.map((r, i) => {
    const v = byRound.get(r.id);
    const item = { id: r.id, position: i + 1, idx: r.idx, song_title: r.song_title,
      song_artist: r.song_artist, artist_note: r.artist_note || null, play_url: r.play_url || null,
      // Public promotional links only. ingest_url is the admin deep link to the submission
      // node and carries the submitter's contact details — it must never reach a player.
      artist_instagram: r.artist_instagram || null,
      artist_profile_url: r.artist_profile_url || null,
      // The artist's own answers about the record (056) — song info, like the note, never
      // anything about the vote. null when unanswered, and the page then shows nothing.
      stage_label: SONG_STAGE_LABELS[r.song_stage] || null,
      ai_label: USES_AI_LABELS[r.uses_ai] || null,
      voted: !!v };
    if (v) item.myVote = { taste: v.taste, predict: v.predict };
    else if (demoVotes[r.id]) { item.voted = true; item.replay = true; item.myVote = { taste: demoVotes[r.id].taste, predict: demoVotes[r.id].predict }; }
    if (cmtBy.has(r.id)) item.myComment = cmtBy.get(r.id);
    // Their own report, so a revisit shows the record as dealt with rather than unrated.
    // Note this is the CALLER's report only — a per-record report COUNT would be exactly
    // the popularity signal the seal note above rules out.
    if (repBy.has(r.id)) item.myReport = repBy.get(r.id);
    return item;   // note: no room_average, no counts, no other votes. See the seal note above.
  });

  const day = session.drop_day;
  // The completion bonus is paid at the tally (see maybeAwardCompletionBonus), so during the
  // window `earned` is null even for a finished day; `finished` is what the surface shows then.
  const earned = await db.get(
    "SELECT points FROM point_events WHERE reason = 'async_complete' AND source_uid = ?",
    [`${session.id}:${participant.user_id || ''}`]);

  const out = {
    session: { id: session.id, name: session.name, status: session.status, poll_type: 'rating', mode: 'async' },
    mode: 'async',
    // Every LABEL here is server-rendered for the same reason the tiers are: the surface
    // must never turn an epoch into ET wall-clock with the browser's own timezone.
    async: { day, opens_at: opens, closes_at: closes, results_at: results,
      // The A&R's current streak of completed drops (a count; the open drop never breaks it).
      streak: participant.user_id ? await streakFor(participant.user_id) : null,
      dayLabel: etDayLabel(day), opensLabel: etClockLabel(opens),
      closesLabel: etClockLabel(closes), resultsLabel: etClockLabel(results),
      closesWhen: etWhenLabel(closes, day), resultsWhen: etWhenLabel(results, day),
      // Present ONLY for a platform admin inside the admin rating window: the daily page
      // shows the banner and the Show results step off this and nothing else.
      ...(adminWindow ? { adminWindow } : {}),
      // Replay the Day: present whenever this A&R may replay the drop. `left` is what a replay
      // would walk (records neither rated, reported nor replayed); `walking` when they are in it.
      ...(replay ? { replay: { ...replay, left: Math.max(0, total - handled - handledDemo), walking: replayWalk,
        practiceLine: REPLAY_PRACTICE_LINE, intro: REPLAY_INTRO } } : {}),
      // An admin looking at the OPEN drop while another drop sits in its window gets a link
      // to it (the home page only ever resolves the open one). Admins only, by role.
      ...(await (async () => {
        if (adminWindow || !participant.user_id) return {};
        const u = await db.get('SELECT role, blocked FROM users WHERE uid = ?', [participant.user_id]);
        if (!u || u.role !== 'admin' || u.blocked) return {};
        const w = await dropInAdminWindow(ts);
        if (w && w.session.id !== session.id) return { liveReview: { id: w.session.id, label: dailyDayLabel(w.session.drop_day, dropNoOf(w.session)), untilLabel: etClockLabel(w.until) } };
        // No window: the latest closed drop, to play in demo mode.
        const c = await latestClosedDrop(ts);
        if (!c || c.id === session.id) return {};
        return { liveReview: { id: c.id, label: dailyDayLabel(c.drop_day, dropNoOf(c)), replay: true } };
      })()),
      // When the next set of records opens, relative to TODAY ("tomorrow" must mean tomorrow
      // for the reader), absent once it has passed. No stream or show to point at (retired
      // 2026-10-15 / 10-23); the page carries the YouTube subscribe line.
      ...(await (async () => {
        const sc = await dailySchedule();
        const fut = (t) => (t && t > ts ? etWhenLabel(t, etDay(ts)) : null);
        return { subscribeLine: SUBSCRIBE_LINE, subscribeUrl: LIVE_SUBSCRIBE_URL, subscribeCta: SUBSCRIBE_CTA,
          nextOpensWhen: day ? fut(dropWindowFor(etNextDay(day), sc).opensAt) : null };
      })()) },
    phase,
    progress: { voted, total, handled, reported: reportsTotal,
      // A short day still pays; only a 1-2 record day (a mis-push or a dry pool) does not.
      eligible: total >= ASYNC_MIN_FOR_BONUS,
      reportsLeft: Math.max(0, reportCapFor(total) - reportsTotal),
      reportCap: reportCapFor(total),
      finished: total > 0 && handled >= total,
      earned: earned ? Number(earned.points) : null,
      bonusRule: 'average' },
    // The comment cap lives on the server (COMMENT_MAX). Shipping it means the surface never
    // carries a second copy that can drift from what the server actually enforces.
    commentMax: COMMENT_MAX,
    queue,
    me: { name: participant.name, email: participant.email, total_points: participant.total_points },
    myTotalPoints: participant.total_points,
    refCode: participant.ref_code || null,
    participants: count,
  };
  // Same ad cascade as the live player. A drop is a new session every day, so in practice
  // this is the Revive game zone or the global banner; a per-day banner_id still wins.
  Object.assign(out, await adSlotFor(session, phase === 'waiting' ? 'lobby' : 'game'));

  // The scorecard. Only ever built in 'recap', which is only reachable once the day has
  // published — so this is the one place room_average is allowed to exist in a player
  // payload, and the seal is why it is gated on the phase rather than on the data.
  if (phase === 'recap') {
    out.recap = await buildRecap(participant, { detail: true });
    out.recap.completionBonus = earned ? Number(earned.points) : null;
    out.recap.streakBonus = await streakBonusPaid(session.id, participant.user_id);
    // For the results line: "You averaged N points per round & completed all rounds" or
    // "finishing the drop would have added N" — the same number either way.
    out.recap.finished = total > 0 && handled >= total;
    out.recap.bonusAvg = recapBonusAvg(out.recap);
    out.rank = out.recap.rank;
    // Replay the Day: the replay's own summary — what the replayed records would have paid, the
    // day with them, and the standing that beats (never the bottom of the field; the page prints
    // the grade alone when `ahead` is 0). Only through the replay door, only with replays made.
    if (opts.replay && Object.keys(demoVotes).length) {
      const t = await dailyDaySoFar(session, participant, demoVotes);
      const replayed = Object.keys(demoVotes).filter(id => !byRound.has(id)).length;
      const replayPts = t.rows.filter(r => demoVotes[r.roundId] && !byRound.has(r.roundId)).reduce((a, r) => a + r.points, 0);
      out.recap.replay = { points: t.points, replayPoints: replayPts, replayed, rated: t.rated, bullseyes: t.bullseyes,
        grade: t.grade, rows: t.rows.map(r => ({ ...r, replay: !!demoVotes[r.roundId] && !byRound.has(r.roundId) })),
        standing: await replayStanding(session, participant, t.points) };
    }
  }
  return out;
}

async function playerState(participant, opts = {}) {
  const sessionId = participant.session_id;
  const session = await db.get('SELECT id, name, status, scheduled_at, banner_id, poll_type, watch_url, lobby_message, broadcast_text, broadcast_at, broadcast_overlay, geo_mode, geo_label, geo_radius, owner_uid, series_id, mode, drop_day, async_state, window_opens_at, window_closes_at, results_at FROM sessions WHERE id = ?', [sessionId]);
  const pollType = session.poll_type === 'binary' ? 'binary' : 'rating'; // session default/hint only
  const count = (await db.get('SELECT COUNT(*) AS c FROM participants WHERE session_id = ? AND verified = 1', [sessionId])).c;
  // A&R Daily has no single active round — every record of the day is open at once — so it
  // never reaches activeRound(), which is single-round BY DEFINITION.
  if (isAsync(session)) return asyncPlayerState(participant, session, count, opts);
  const round = await activeRound(sessionId);
  // Poll type is PER-ROUND: the active round decides which widget the player sees.
  // Fall back to the session default when there's no round yet.
  const roundType = round ? (round.poll_type || pollType) : pollType;
  const isBinary = roundType === 'binary';

  let view = { phase: 'waiting' }; // waiting | voting | locked | results
  if (round) {
    const myVote = await db.get('SELECT * FROM votes WHERE round_id = ? AND participant_id = ?', [round.id, participant.id]);
    // Shape a round object for the player, carrying its poll_type + A/B labels on binary rounds.
    const roundBase = {
      id: round.id, idx: round.idx, poll_type: roundType, song_title: round.song_title, song_artist: round.song_artist,
      song_note: round.song_note, giveaway: round.giveaway, closes_at: round.closes_at,
    };
    // The player's own optional comment on this round, if they left one. Gated on
    // having voted — commenting requires a lock-in, so a non-voter can never have
    // one and the poll skips the lookup entirely. Point read on uniq_round_comment.
    const myCommentFor = async (rid) => {
      if (!myVote) return null;
      const c = await db.get('SELECT body FROM round_comments WHERE round_id = ? AND participant_id = ?', [rid, participant.id]);
      return c ? c.body : null;
    };
    if (isBinary) { roundBase.option_b_title = round.option_b_title; roundBase.option_b_artist = round.option_b_artist; }
    const myVoteShape = (v) => v
      ? (isBinary ? { pick: v.pick, predict_split: v.predict_split } : { taste: v.taste, predict: v.predict })
      : null;

    if (round.status === 'listening') {
      // The record is up and playing; nobody can vote yet. No dial, no clock — that's what
      // makes everyone's voting window identical once the host starts it. /api/vote refuses
      // this status outright, so the guard is real and not just a hidden button.
      view = { phase: 'listening', round: roundBase, myVote: null };
    } else if (round.status === 'voting') {
      view = {
        phase: myVote ? 'locked' : 'voting',
        round: roundBase,
        myVote: myVoteShape(myVote),
        myComment: await myCommentFor(round.id),
      };
    } else if (round.status === 'closed') {
      view = { phase: 'locked', round: { id: round.id, idx: round.idx, poll_type: roundType, song_title: round.song_title, ...(isBinary ? { option_b_title: round.option_b_title } : {}) }, tallying: true, myVote: myVoteShape(myVote), myComment: await myCommentFor(round.id) };
    } else if (round.status === 'ratified') {
      // Only three facts are needed here — the winner's name, THIS player's own row,
      // and the total count. Fetch exactly those instead of pulling the whole vote
      // set (which, on the 2.5s poll × every viewer, shipped O(votes) rows out of
      // Neon per poll — an O(viewers×votes) egress multiplier during the results screen).
      const winner = await db.get(
        `SELECT p.name FROM votes v JOIN participants p ON p.id = v.participant_id
         WHERE v.round_id = ? ORDER BY v.rank ASC LIMIT 1`, [round.id]);
      const mine = await db.get('SELECT * FROM votes WHERE round_id = ? AND participant_id = ?', [round.id, participant.id]);
      const totalPlayers = (await db.get('SELECT COUNT(*) AS c FROM votes WHERE round_id = ?', [round.id])).c;
      // FULLY BLIND during the session: players see their points, rank, and reaction
      // tier — but NOT the room average / split, NOT their exact "off by", NOT the
      // winner's guess. The answer is saved for the end-of-session recap reveal.
      const resultRound = { id: round.id, idx: round.idx, poll_type: roundType, song_title: round.song_title, song_artist: round.song_artist, giveaway: round.giveaway };
      if (isBinary) { resultRound.option_b_title = round.option_b_title; resultRound.option_b_artist = round.option_b_artist; }
      view = {
        phase: 'results',
        round: resultRound,
        winner: winner ? { name: winner.name || 'Someone' } : null,
        myResult: mine
          ? (isBinary
              ? { pick: mine.pick, predict_split: mine.predict_split, points: mine.points, rank: mine.rank, tier: mine.tier }
              : { taste: mine.taste, predict: mine.predict, points: mine.points, rank: mine.rank, tier: mine.tier })
          : null,
        totalPlayers,
        // The composer follows the player onto the results screen — the reveal
        // must never swap the screen out from under half-typed work.
        myComment: await myCommentFor(round.id),
      };
    } else {
      view = { phase: 'waiting' };
    }
  }


  // Liveness join feed (3.5d) — recent verified joiners. Names show only for COMPLETE
  // profiles; incomplete joiners appear as "someone". Count-only — no lean/direction.
  const joinRows = await db.all(
    `SELECT p.created_at, u.uid, u.name AS uname, u.profile_complete
     FROM participants p LEFT JOIN users u ON p.user_id = u.uid
     WHERE p.session_id = ? AND p.verified = 1 AND ${activeUserSql('u')}
     ORDER BY p.created_at DESC LIMIT 6`, [sessionId]);
  // Named (complete-profile) joiners carry their PUBLIC profile id so the feed can link
  // to /u/<id> — display name + public profile only, same PII surface as the boards.
  const joins = joinRows.map(r => ({
    name: r.profile_complete ? ((r.uname || '').toString().trim().slice(0, 40) || null) : null,
    id: r.profile_complete ? (r.uid || null) : null,
    at: Number(r.created_at) }));

  // $500 monthly-series hook (null unless this session competes for it) — drives the play
  // page giveaway banner + the third onboarding step.
  const giveaway = await giveawayContext(session);

  const out = {
    session: { id: sessionId, name: session.name, status: session.status, poll_type: pollType,
      scheduled_at: session.scheduled_at ? Number(session.scheduled_at) : null,
      watch_url: session.watch_url || null, lobby_message: session.lobby_message || null },
    poll_type: pollType,
    watch_url: session.watch_url || null,
    lobby_message: session.lobby_message || null,
    broadcast: session.broadcast_text ? { text: session.broadcast_text, at: Number(session.broadcast_at) } : null,
    me: { name: participant.name, email: participant.email, total_points: participant.total_points },
    myTotalPoints: participant.total_points,
    refCode: participant.ref_code || null,   // the plain invite link; no counter since 2026-11-21
    geo: { mode: session.geo_mode || 'off', label: session.geo_label || null, radius: session.geo_radius || null },
    pool: participant.pool || null,
    participants: count,
    joins,
    giveaway,
    ...view,
  };
  // Ad slot — EVERY phase, results and recap included (banner ads fund the show;
  // was lobby/voting/locked only until 2026-08-14).
  // Cascade: the room's own banner -> Revive zone (when configured) -> global banner.
  Object.assign(out, await adSlotFor(session, out.phase === 'waiting' ? 'lobby' : 'game'));
  if (session.status === 'completed') {
    out.phase = 'recap';
    out.recap = await buildRecap(participant);
  }
  return out;
}

// A referral counts as "real" only once the referred player actually plays — flip
// ref_credited on their first vote. Idempotent: the WHERE clause makes re-calls no-ops.
// This is the anti-farming gate (a fake account that never plays never counts).
// Revive ad-server config (Platform panel settings), cached per instance for 60s so
// the 2.5s player poll never adds settings reads to the hot path.
let _reviveCfg = { at: 0, cfg: null };
async function getReviveCfg() {
  if (Date.now() - _reviveCfg.at < 60000) return _reviveCfg.cfg;
  const rows = await db.all("SELECT k, v FROM settings WHERE k IN ('revive_delivery_url','revive_zone_lobby','revive_zone_game')", []);
  const m = Object.fromEntries(rows.map(r => [r.k, r.v]));
  const base = (m.revive_delivery_url || '').replace(/\/+$/, '');
  const cfg = (base && (m.revive_zone_lobby || m.revive_zone_game))
    ? { base, lobby: m.revive_zone_lobby || m.revive_zone_game, game: m.revive_zone_game || m.revive_zone_lobby }
    : null;
  _reviveCfg = { at: Date.now(), cfg };
  return cfg;
}

// per-instance cache for /api/watch-embed channel-live lookups (sid -> {videoId, at})
const _liveEmbedCache = new Map();

async function creditReferral(participant) {
  if (!participant || !participant.referred_by || participant.ref_credited) return;
  await db.run('UPDATE participants SET ref_credited = 1 WHERE id = ? AND referred_by IS NOT NULL AND ref_credited = 0', [participant.id]);
}

// Referral POINTS are retired (Kelby, 2026-11-21): creditReferralRounds and REFERRAL are gone.
// 'referral_round' and 'referral' rows already in point_events stay as paid history.

// The two plain invite links an A&R can share. Since 2026-11-21 they earn nothing and nothing
// counts them; they simply keep working. JOIN = ?ref=<uid> into this app (still recorded as
// users.referrer_uid at account creation, as history). SUBMIT = /r/<uid> on this app, which
// 302s to the review form. The uid is already public (the /u/<uid> profile URL).
function referralLinks(uid) {
  const u = encodeURIComponent(uid);
  return { join: `${publicBase()}/?ref=${u}`, submit: `${publicBase()}/r/${u}` };
}
// Where /r/<uid> sends the click. The FINAL form URL, not makinitmag.com/review (which only
// reaches it through two redirects nobody set up for this) and never the bare domain (it 301s
// to www — that extra hop silently broke the results callback for nine days).
const SUBMIT_FORM_URL = 'https://www.makinitmag.com/opportunities/anr-meeting';
// The profile photo as a data URI, or null. A stored data: URL is used as-is; an http(s) one
// (Vercel Blob) is fetched with a short timeout — a slow store costs the face, not the card.
async function photoDataUri(photoUrl) {
  const src = (photoUrl || '').toString().trim();
  if (!src) return null;
  if (src.startsWith('data:image/')) return src.length < 6 * 1024 * 1024 ? src : null;
  if (!/^https:\/\//i.test(src)) return null;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const r = await fetch(src, { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const ct = (r.headers.get('content-type') || '').split(';')[0].trim();
    if (!/^image\/(png|jpeg|jpg|gif|webp)$/.test(ct)) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 6 * 1024 * 1024) return null;
    return `data:${ct};base64,${buf.toString('base64')}`;
  } catch (e) { console.error('[refer] photo fetch failed:', e.message); return null; }
}
// ===== THE DAILY GRADE CARD (2026-10-15) =====
// "Do you have a better ear than <name>?" — one card per A&R per published day: their grade,
// accuracy and the good three counts (share-cards.js 'grade*'). Two looks, the A&R's pick
// (users.grade_card_style): 'photo' (their big photo is the ground of the card) or 'stats'.
// 'photo' needs users.photo_large_url (047); without it the card is 'stats', whatever was picked.
// The card rides the results email and is downloadable from /account#results. Posting it is
// the A&R's choice; the operator collabs with them on it.
const GRADE_CARD_STYLES = ['photo', 'stats'];
const GRADE_CARD_THUMB_WIDTH = 432;
const GRADE_CARD_EMAIL_WIDTH = 600;
const GRADE_CARD_USER_COLS = 'uid, name, primary_category, location, photo_url, photo_large_url, grade_card_style, blocked, deactivated_at, deleted_at';
function gradeCardStyleFor(u, asked) {
  const want = GRADE_CARD_STYLES.includes(asked) ? asked : (GRADE_CARD_STYLES.includes(u && u.grade_card_style) ? u.grade_card_style : null);
  if (want === 'stats') return 'stats';
  return u && u.photo_large_url ? 'photo' : 'stats';
}
function gradeCardType(style, fmt) { return (style === 'photo' ? 'gradePhoto' : 'gradeStats') + (fmt === 'story' ? 'Story' : ''); }
function gradeDayLabel(day) {
  const ts = etEpoch(day, 12);
  return ts == null ? null : new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' }).format(new Date(ts));
}
// One A&R's grade for one day, or null. THE SEAL: only a PUBLISHED daily drop has a grade
// anyone may see — until then the room average is exactly what the A&Rs are predicting.
async function gradeCardFacts(sessionId, uid) {
  const s = await db.get(
    "SELECT id, drop_day, drop_no FROM sessions WHERE id = ? AND mode = 'async' AND async_state = 'published' AND deleted_at IS NULL", [sessionId]);
  if (!s) return null;
  const pa = await db.get('SELECT * FROM participants WHERE session_id = ? AND user_id = ? AND verified = 1', [sessionId, uid]);
  if (!pa) return null;
  const recap = await buildRecap(pa);
  if (!recap.roundsPlayed || !recap.grade) return null;
  // Only the good three are ever printed (operator, 2026-10-15): Off and Way off are not counted here.
  const counts = { bullseye: 0, sharp: 0, close: 0 };
  const tiers = await db.all(
    `SELECT v.tier, COUNT(*) AS c FROM votes v JOIN rounds r ON r.id = v.round_id
      WHERE v.participant_id = ? AND r.status = 'ratified' GROUP BY v.tier`, [pa.id]);
  for (const t of tiers) if (Object.prototype.hasOwnProperty.call(counts, t.tier)) counts[t.tier] = Number(t.c) || 0;
  return { sessionId: s.id, day: s.drop_day, dayLabel: withDropNo(gradeDayLabel(dailyPublishDay(s.drop_day)), dropNoOf(s)), grade: recap.grade, accuracy: recap.accuracy, counts };
}
// THE STANDING CARD (operator, 2026-10-15): the same card, ALL-TIME — every published daily drop
// the A&R rated. Grade from the average accuracy of every rated record (the same per-round
// accuracy buildRecap uses), the good three counted across all of them, and how many drops.
// NO RANK, by decision: rank is what the weekly announcement reveals. One bounded read per call
// (one A&R's votes), on demand only — never on a fan-out path.
async function standingFacts(uid) {
  const rows = await db.all(
    `SELECT v.err, v.tier, r.poll_type, pa.session_id
       FROM participants pa
       JOIN sessions s ON s.id = pa.session_id
       JOIN votes v ON v.participant_id = pa.id
       JOIN rounds r ON r.id = v.round_id
      WHERE pa.user_id = ? AND pa.verified = 1 AND s.mode = 'async' AND s.async_state = 'published'
        AND s.deleted_at IS NULL AND r.status = 'ratified'`, [uid]);
  const accs = rows.map(m => roundAccuracy(m.err, m.poll_type === 'binary' ? 100 : 9)).filter(a => a != null);
  if (!accs.length) return null;
  const accuracy = Math.round((accs.reduce((a, b) => a + b, 0) / accs.length) * 100) / 100;
  const counts = { bullseye: 0, sharp: 0, close: 0 };
  for (const m of rows) if (Object.prototype.hasOwnProperty.call(counts, m.tier)) counts[m.tier]++;
  return { standing: true, sessionId: null, day: 'standing', dayLabel: null,
    drops: new Set(rows.map(m => m.session_id)).size, grade: gradeForAccuracy(accuracy), accuracy, counts };
}
// What the admin's Edit profile panel shows about the card (null when there is none yet).
async function adminGradeCardInfo(u) {
  const full = await db.get(`SELECT ${GRADE_CARD_USER_COLS} FROM users WHERE uid = ?`, [u.uid]);
  const facts = full ? await latestGradeCardFacts(full.uid) : null;
  const st = full ? await standingFacts(full.uid) : null;
  if (!facts && !st) return null;
  return { sessionId: facts ? facts.sessionId : null, dayLabel: facts ? facts.dayLabel : null, grade: facts ? facts.grade : null,
    standing: st ? { grade: st.grade, drops: st.drops } : null,
    style: gradeCardStyleFor(full), hasBigPhoto: !!full.photo_large_url };
}
// The newest published day this A&R played, as facts, or null. Bounded: five rows at most.
async function latestGradeCardFacts(uid) {
  const rows = await db.all(
    `SELECT s.id FROM participants pa JOIN sessions s ON s.id = pa.session_id
      WHERE pa.user_id = ? AND pa.verified = 1 AND s.mode = 'async' AND s.async_state = 'published' AND s.deleted_at IS NULL
      ORDER BY s.drop_day DESC LIMIT 5`, [uid]);
  for (const r of rows) { const f = await gradeCardFacts(r.id, uid); if (f) return f; }
  return null;
}
async function renderGradeCard(u, facts, { style, fmt = 'feed', width } = {}) {
  const st = gradeCardStyleFor(u, style);
  const data = { name: u.name || 'A&R', category: u.primary_category || null, location: u.location || null,
    photo: await photoDataUri(st === 'photo' ? u.photo_large_url : u.photo_url),
    grade: facts.grade, accuracy: facts.accuracy, counts: facts.counts, dayLabel: facts.dayLabel,
    standing: !!facts.standing, drops: facts.drops || 0 };
  // The big photo could not be fetched: the stats card, with the avatar, rather than a card
  // whose whole top is empty.
  let type = gradeCardType(st, fmt);
  if (st === 'photo' && !data.photo) { type = gradeCardType('stats', fmt); data.photo = await photoDataUri(u.photo_url); }
  try { return await shareCards.renderPng(type, data, width); }
  catch (e) {
    if (!data.photo) throw e;
    return shareCards.renderPng(gradeCardType('stats', fmt), { ...data, photo: null }, width);
  }
}
// The card as a public image URL for the results email: an <img> cannot carry a login, so the
// URL carries an HMAC of (day, A&R) instead. No expiry — the card is theirs to post whenever.
// Without NOTIFY_LINK_SECRET there is no URL and the email simply has no picture.
function gradeCardSig(sessionId, uid) {
  const secret = notifyLinkSecret();
  if (!secret || !sessionId || !uid) return null;
  return crypto.createHmac('sha256', secret).update(`gc1.${sessionId}.${uid}`).digest('base64url').slice(0, 22);
}
function gradeCardImageUrl(base, sessionId, uid, { style, fmt = 'feed', width } = {}) {
  const k = gradeCardSig(sessionId, uid);
  if (!k) return null;
  const q = new URLSearchParams({ k });
  if (style) q.set('style', style);
  if (fmt === 'story') q.set('fmt', 'story');
  if (width) q.set('w', String(width));
  return `${base}/api/card/grade/${encodeURIComponent(sessionId)}/${encodeURIComponent(uid)}.png?${q}`;
}
function gradeCardWidth(raw) {
  const w = parseInt(raw, 10);
  return Number.isFinite(w) && w >= 200 && w < 1080 ? w : undefined;
}
function gradeCardFilename(facts, fmt) {
  return `anr-grade-${facts.day || 'card'}${fmt === 'story' ? '-story' : ''}.png`;
}

// Durable first-touch attribution. `ref` is the referrer's uid off the join link (or, on a
// session link, a per-session participant code — the older form). Only a BRAND-NEW account is
// attributed, never a self-referral, and referrer_uid is set once and never reassigned.
async function attributeReferral(newUid, ref, sessionId) {
  const raw = (ref == null ? '' : String(ref)).trim().slice(0, 40);
  if (!raw || !newUid) return null;
  let inviterUid = null;
  const byUid = await db.get('SELECT uid, blocked, deactivated_at, deleted_at FROM users WHERE uid = ?', [raw]);
  if (byUid && !userInactive(byUid)) inviterUid = byUid.uid;
  else if (sessionId) {
    const inviter = await db.get('SELECT user_id FROM participants WHERE session_id = ? AND ref_code = ? AND verified = 1', [sessionId, raw.toUpperCase().slice(0, 12)]);
    if (inviter && inviter.user_id) inviterUid = inviter.user_id;
  }
  if (!inviterUid || inviterUid === newUid) return null;
  const r = await db.run('UPDATE users SET referrer_uid = ? WHERE uid = ? AND referrer_uid IS NULL', [inviterUid, newUid]);
  return r.changes ? inviterUid : null;
}

// Public, PII-safe state for the on-stream overlay. Shows the live truth (unlike the
// blind player view): current song/matchup, the running tally, the latest ratified
// result with the real room number, and a first-name leaderboard.
async function overlayState(session, lbScope) {
  const sessionId = session.id;
  const count = (await db.get('SELECT COUNT(*) AS c FROM participants WHERE session_id = ? AND verified = 1', [sessionId])).c;

  // A&R Daily has nothing to overlay — there is no stream, and every record of the day is
  // open at once. Falling through would be a SEAL VIOLATION, not just a cosmetic wrong:
  // activeRound() would pick one arbitrary record of the day and this function publishes its
  // running tally on a PUBLIC surface, while the room's average is exactly what every A&R is
  // still predicting. Refuse the whole shape; the leaderboard is safe and stays.
  if (isAsync(session)) {
    // The board is the only piece that still makes sense, and it is already a public shape
    // (it's what the homepage renders). Prefer the series board — the $500 race — since a
    // drop's own participant totals read 0 until the noon tally.
    const leaderboard = session.series_id
      ? (await homeSeriesBoard(session.series_id, 10)).map(r => ({ rank: r.rank, name: r.name, points: r.points }))
      : (await db.all(`SELECT p.name, p.total_points FROM participants p WHERE p.session_id = ? AND p.verified = 1 AND ${activeParticipantSql('p')} ORDER BY p.total_points DESC, p.created_at ASC LIMIT 10`, [sessionId]))
          .map((p, i) => ({ rank: i + 1, name: dispName(p.name), points: p.total_points }));
    return { session: { id: sessionId, name: session.name, status: session.status, mode: 'async', poll_type: 'rating' },
      participants: count, current: null, result: null, leaderboard,
      leaderboardScope: session.series_id ? 'series' : 'session', broadcast: null };
  }

  const round = await activeRound(sessionId);
  // Per-round poll type: the current/last round decides the lower-third shape.
  const isBinary = (round ? (round.poll_type || session.poll_type) : session.poll_type) === 'binary';
  const onlyFirst = dispName; // full display name (no first-word splitting)

  let current = null, result = null;
  if (round) {
    const votes = await db.all('SELECT * FROM votes WHERE round_id = ?', [round.id]);
    const base = {
      idx: round.idx, status: round.status, closes_at: round.closes_at, poll_type: round.poll_type || session.poll_type,
      song_title: round.song_title, song_artist: round.song_artist, giveaway: round.giveaway,
    };
    if (isBinary) { base.option_b_title = round.option_b_title; base.option_b_artist = round.option_b_artist; }
    if (round.status === 'listening') {
      // On deck: the record is on screen while it plays. No vote count (there are none)
      // and no clock — closes_at is null, so the overlay's timer stays off on its own.
      base.votes = 0;
      current = base;
    } else if (round.status === 'voting' || round.status === 'closed') {
      // Live tally: only the vote count is safe to show (the hype number). The room
      // average (rating) and the A/B split (binary) are the prediction targets — they
      // stay sealed until ratify, so we do NOT send them on the live payload at all.
      base.votes = votes.length;
      current = base;
    } else if (round.status === 'ratified') {
      const ranked = isBinary
        ? await db.all(`SELECT v.rank, v.pick, v.predict_split, v.points, p.name FROM votes v JOIN participants p ON p.id = v.participant_id WHERE v.round_id = ? ORDER BY v.rank ASC LIMIT 3`, [round.id])
        : await db.all(`SELECT v.rank, v.predict, v.points, p.name FROM votes v JOIN participants p ON p.id = v.participant_id WHERE v.round_id = ? ORDER BY v.rank ASC LIMIT 3`, [round.id]);
      result = {
        idx: round.idx, poll_type: round.poll_type || session.poll_type, song_title: round.song_title, song_artist: round.song_artist, giveaway: round.giveaway,
        option_b_title: isBinary ? round.option_b_title : undefined,
        room: isBinary ? { split_a: round.split_a } : { average: round.room_average },
        top: ranked.map(r => ({ name: onlyFirst(r.name), points: r.points, rank: r.rank,
          ...(isBinary ? { pick: r.pick, predict_split: r.predict_split } : { predict: r.predict }) })),
        winner: ranked[0] ? onlyFirst(ranked[0].name) : null,
      };
    }
  }

  // Leaderboard scope (?leader_scope= on the overlay URL): 'room' (default) = this
  // room's running totals; 'round' = the latest RATIFIED round only (points exist
  // only post-ratify, so nothing sealed can leak); 'series' = the $500 competition
  // board. An untagged room quietly falls back to room scope.
  let scope = (lbScope === 'round' || lbScope === 'series') ? lbScope : 'room';
  if (scope === 'series' && !session.series_id) scope = 'room';
  let leaderboard;
  if (scope === 'round') {
    const lastRat = await db.get("SELECT id FROM rounds WHERE session_id = ? AND status = 'ratified' ORDER BY idx DESC LIMIT 1", [sessionId]);
    const rows = lastRat ? await db.all(
      `SELECT p.name, v.points FROM votes v JOIN participants p ON p.id = v.participant_id
        WHERE v.round_id = ? AND v.points IS NOT NULL AND ${activeParticipantSql('p')} ORDER BY v.points DESC, v.rank ASC LIMIT 10`, [lastRat.id]) : [];
    leaderboard = rows.map((r, i) => ({ rank: i + 1, name: onlyFirst(r.name), points: r.points }));
  } else if (scope === 'series') {
    leaderboard = (await homeSeriesBoard(session.series_id, 10)).map(r => ({ rank: r.rank, name: r.name, points: r.points }));
  } else {
    const board = await db.all(`SELECT p.name, p.total_points FROM participants p WHERE p.session_id = ? AND p.verified = 1 AND ${activeParticipantSql('p')} ORDER BY p.total_points DESC, p.created_at ASC LIMIT 10`, [sessionId]);
    leaderboard = board.map((p, i) => ({ rank: i + 1, name: onlyFirst(p.name), points: p.total_points }));
  }
  return {
    session: { id: sessionId, name: session.name, status: session.status, poll_type: isBinary ? 'binary' : 'rating' },
    participants: count,
    current,
    result,
    leaderboard,
    leaderboardScope: scope,
    broadcast: (session.broadcast_text && session.broadcast_overlay) ? { text: session.broadcast_text, at: Number(session.broadcast_at) } : null,
  };
}

// Public series leaderboard (top N, live-computed) in the PII-safe shape the homepage
// uses. Shared by /api/home and the realtime leaderboard push so both stay identical.
// This is the board whose compute must be viewer-count-independent at scale: computed
// once here on ratify and pushed to every connected client, instead of recomputed per poll.
// Series points = vote points over the series' tagged sessions PLUS bonus point_events
// tagged to the series (referral milestones). Both live-summed — never a stored rollup.
// The UNION shape is shared by every series board (home, admin, public, share card).
const SERIES_POINTS_SRC = `
    SELECT p.user_id AS puid, v.points AS pts FROM votes v
      JOIN participants p ON v.participant_id = p.id
      JOIN rounds r       ON v.round_id = r.id
      JOIN sessions s     ON r.session_id = s.id
     WHERE s.series_id = ? AND s.deleted_at IS NULL AND v.points IS NOT NULL
    UNION ALL
    SELECT pe.user_id AS puid, pe.points AS pts FROM point_events pe WHERE pe.series_id = ?`;

async function homeSeriesBoard(seriesId, limit = 5) {
  const first = dispName; // full display name (no first-word splitting)
  const rows = await db.all(
    `SELECT u.uid, u.name, u.primary_category, u.location, u.photo_url, SUM(t.pts) AS pts
       FROM (${SERIES_POINTS_SRC}) t
       JOIN users u ON t.puid = u.uid
      WHERE u.profile_complete = 1 AND ${activeUserSql('u')}
      GROUP BY u.uid, u.name, u.primary_category, u.location, u.photo_url
      ORDER BY pts DESC, u.name ASC LIMIT ?`,
    [seriesId, seriesId, limit]);
  return rows.map((r, i) => ({ rank: i + 1, id: r.uid, name: first(r.name), category: r.primary_category || null, location: r.location || null, photoUrl: r.photo_url || null, points: Number(r.pts) || 0 }));
}

// ---- share-card data assembly (feeds share-cards.js) ----
// Names + Instagram are public promotional data (display name is already public per the PII
// rule; email/phone never appear here). Qualified A&Rs only (complete profile, not blocked).
const igClean = (s) => (s || '').toString().trim().replace(/^@+/, '').replace(/[^A-Za-z0-9_.]/g, '') || null;

// Top 8 A&Rs. Session scope = that night's top participants (matches the overlay board — all
// verified players). Series scope = the $500 competition board (QUALIFIED only: complete
// profile, not blocked), summed across the series' tagged sessions.
async function cardArsData({ sessionId, seriesId }, limit = 8) {
  if (sessionId) {
    const rows = await db.all(
      `SELECT p.name AS pname, u.name AS uname, u.instagram, p.total_points AS pts
         FROM participants p LEFT JOIN users u ON p.user_id = u.uid
        WHERE p.session_id = ? AND p.verified = 1 AND ${activeUserSql('u')}
        ORDER BY pts DESC, p.created_at ASC LIMIT ?`, [sessionId, limit]);
    return rows.map(r => ({ name: r.uname || r.pname || 'A&R', ig: igClean(r.instagram), points: Number(r.pts) || 0 }));
  }
  const rows = await db.all(
    `SELECT u.name, u.instagram, SUM(t.pts) AS pts
       FROM (${SERIES_POINTS_SRC}) t
       JOIN users u ON t.puid = u.uid
      WHERE u.profile_complete = 1 AND ${activeUserSql('u')}
      GROUP BY u.uid, u.name, u.instagram
      ORDER BY pts DESC, u.name ASC LIMIT ?`, [seriesId, seriesId, limit]);
  return rows.map(r => ({ name: r.name || 'A&R', ig: igClean(r.instagram), points: Number(r.pts) || 0 }));
}

// Top 8 songs by room average — RATING sessions only (binary/Versus excluded; they have a
// split, not a 0–9 average — see the parked Versus-infographic idea). IG parsed from the note.
async function cardSongsData(sessionId, limit = 8) {
  const rows = await db.all(
    // is_reference excluded: a major-artist record dropped in for A&Rs to rate is not a
    // submission under review, and printing it on the Top 8 would credit it as one.
    `SELECT song_title, song_artist, song_note, room_average FROM rounds
      WHERE session_id = ? AND status = 'ratified' AND room_average IS NOT NULL
        AND COALESCE(is_reference, 0) = 0
      ORDER BY room_average DESC, idx ASC LIMIT ?`, [sessionId, limit]);
  return rows.map(r => {
    const m = /(?:IG|instagram)[:\s]+@?([A-Za-z0-9_.]+)/i.exec(r.song_note || '');
    return { title: r.song_title || '—', artist: r.song_artist || '', ig: m ? m[1] : null, score: Number(r.room_average) };
  });
}

// ---- Charts (admin): "Makin' It HOT 100" and friends -----------------------------------
// A ranked chart of RECORDS or A&Rs across a series, a date range, or the last N rooms —
// feeding the Charts screen, the CSV export, and the Instagram carousel.
//
// Ranking is the ROOM AVERAGE with a MIN-VOTE FLOOR (operator's call, 2026-08-05): a 9.0
// from 4 voters must not outrank an 8.6 from 200, but the number PRINTED stays the room's
// real average, so the floor excludes rows rather than reweighting them into something no
// A&R ever voted. Excluded rounds come back in their own list instead of vanishing — a
// chart that silently truncates reads as "this is everything" when it isn't, and the
// operator needs to see what the floor cost before choosing where to put it.
//
// Versus/binary rounds never chart: a split isn't an average (same rule as cardSongsData).
// All of this scales with ROUNDS and is admin-triggered — it must never become reachable
// from the boot or poll path (CLAUDE.md #1 rule).

const CHART_DEFAULT_MIN_VOTES = 10;
const chartDate = ms => new Date(Number(ms) || 0)
  .toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
const chartDay = ms => new Date(Number(ms) || 0)
  .toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); // YYYY-MM-DD, for CSV/sorting
// Loose match for "same record, played twice": case/punctuation-insensitive title+artist.
const chartKey = s => (s == null ? '' : String(s)).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// THE HOT 100 OPT-OUT (056): a record whose artist unticked "Put my song up for the HOT 100"
// is left off EVERY HOT 100 list — the Daily Countdown carousel (countdownCarouselData) and
// the Charts screen's record charts (chartRecords → table, CSV, caption, chart slides and the
// chart notices). Nothing else reads it: the record's votes, average, points and Track Report
// are untouched. COALESCE so a row from before the column reads as on the list.
const HOT100_SQL = (a) => `COALESCE(${a}.hot100, 1) <> 0`;

// Resolve the requested scope to a concrete set of rooms + a human label.
// Soft-deleted rooms never chart. Returns null when the scope names something that's gone.
async function chartScope(q) {
  const pick = (where, params) => db.all(
    `SELECT id, name, series_id, status, COALESCE(scheduled_at, created_at) AS show_at
       FROM sessions WHERE deleted_at IS NULL ${where}
      ORDER BY COALESCE(scheduled_at, created_at) DESC`, params);
  if (q.scope === 'series') {
    const ser = await db.get('SELECT id, title FROM series WHERE id = ?', [q.seriesId]);
    if (!ser) return null;
    return { kind: 'series', label: ser.title, seriesId: ser.id, sessions: await pick('AND series_id = ?', [ser.id]) };
  }
  if (q.scope === 'range') {
    if (!(q.from >= 0) || !(q.to > q.from)) return null;
    return { kind: 'range', label: `${chartDate(q.from)} – ${chartDate(q.to)}`, from: q.from, to: q.to,
      sessions: await pick('AND COALESCE(scheduled_at, created_at) BETWEEN ? AND ?', [q.from, q.to]) };
  }
  if (q.scope === 'month') {
    // A calendar month in ET, by when each room TALLIED: a daily drop tallies at its window
    // close (a drop opened Sep 30 and closed Oct 1 is October's), a live show the night it ran.
    const m = /^(\d{4})-(\d{2})$/.exec(q.month || '');
    if (!m) return null;
    const y = +m[1], mo = +m[2];
    if (mo < 1 || mo > 12) return null;
    const pad = n => String(n).padStart(2, '0');
    const from = etEpoch(`${y}-${pad(mo)}-01`, 0);
    const to = etEpoch(mo === 12 ? `${y + 1}-01-01` : `${y}-${pad(mo + 1)}-01`, 0) - 1;
    // NAMED BY ITS PUBLICATION MONTH (operator, 2026-11-11): the chart of October's rooms is
    // released in November, so it is "HOT 100 — November 2026" on the cover, in the caption
    // and in the file names. `tallied` keeps the month that was counted readable on the console.
    const monthName = (yy, mm) => new Date(Date.UTC(yy, mm - 1, 15)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    const label = mo === 12 ? monthName(y + 1, 1) : monthName(y, mo + 1);
    return { kind: 'month', label, tallied: monthName(y, mo), month: q.month, from, to,
      sessions: await pick("AND status <> 'upcoming' AND COALESCE(window_closes_at, scheduled_at, created_at) BETWEEN ? AND ?", [from, to]) };
  }
  if (q.scope === 'last') {
    // "Last N rooms" means N rooms that actually RAN — an empty upcoming room isn't a show.
    const ran = await pick("AND status <> 'upcoming'", []);
    return { kind: 'last', label: `Last ${q.lastN} rooms`, lastN: q.lastN, sessions: ran.slice(0, q.lastN) };
  }
  return { kind: 'all', label: 'All time', sessions: await pick('', []) };
}

// Every ratified rating round in scope, split by the floor. Ties: more voters wins (a
// bigger room agreeing is the stronger result), then the earlier play — first to hit it.
const chartRank = (a, b) => b.score - a.score || b.votes - a.votes || a.showAt - b.showAt;
async function chartRecords(sessions, { minVotes, dedupe }) {
  if (!sessions.length) return { charting: [], excluded: [], pool: 0 };
  const ids = sessions.map(s => s.id);
  const ph = ids.map(() => '?').join(',');
  const rows = await db.all(
    `SELECT r.id, r.idx, r.song_title, r.song_artist, r.song_note, r.room_average, r.session_id,
            s.name AS session_name, COALESCE(s.scheduled_at, s.created_at) AS show_at,
            COUNT(v.id) AS votes
       FROM rounds r
       JOIN sessions s ON s.id = r.session_id
       LEFT JOIN votes v ON v.round_id = r.id AND v.taste IS NOT NULL
      WHERE r.session_id IN (${ph}) AND r.status = 'ratified'
        AND r.poll_type <> 'binary' AND r.room_average IS NOT NULL
        AND COALESCE(r.is_reference, 0) = 0
        AND ${HOT100_SQL('r')}
      GROUP BY r.id, r.idx, r.song_title, r.song_artist, r.song_note, r.room_average,
               r.session_id, s.name, s.scheduled_at, s.created_at`, ids);
  const all = rows.map(r => {
    const m = /(?:IG|instagram)[:\s]+@?([A-Za-z0-9_.]+)/i.exec(r.song_note || '');
    return {
      roundId: r.id, title: r.song_title || '—', artist: r.song_artist || '', ig: m ? m[1] : null,
      score: Number(r.room_average), votes: Number(r.votes) || 0, plays: 1,
      room: r.session_name, roomId: r.session_id, showAt: Number(r.show_at),
    };
  });
  const excluded = all.filter(r => r.votes < minVotes).sort(chartRank);
  let charting = all.filter(r => r.votes >= minVotes).sort(chartRank);
  if (dedupe) {
    // A record replayed in a later room charts ONCE, at its best showing. `plays` keeps the
    // repeat visible in the CSV instead of quietly dropping a row the operator can see.
    const best = new Map();
    for (const r of charting) {
      const k = chartKey(r.title) + '|' + chartKey(r.artist);
      const prev = best.get(k);
      if (prev) { prev.plays++; continue; }
      best.set(k, r);
    }
    charting = [...best.values()]; // already in ranked order — Map preserves insertion
  }
  return { charting, excluded, pool: all.length };
}

// Top A&Rs over the scope. A SERIES chart reads the public board verbatim (bonus
// point_events included) — that's the $500 board, and a chart that disagreed with it
// would be a support ticket. Other scopes sum vote points over the scoped rooms.
// Accuracy is the score card's number (buildRecap): each round's error as a distance on its
// OWN scale (9 rating / 100 Versus), averaged onto one 0..100 axis — here over every scored
// round in the scope rather than one session. CASE rather than MAX()/GREATEST() so one
// string runs on both dialects.
const CHART_ACC_SQL = `AVG(CASE WHEN v.err IS NULL THEN NULL
    WHEN r.poll_type = 'binary' THEN (CASE WHEN ABS(v.err) >= 100 THEN 0 ELSE 1 - ABS(v.err) / 100.0 END)
    ELSE (CASE WHEN ABS(v.err) >= 9 THEN 0 ELSE 1 - ABS(v.err) / 9.0 END) END) * 100`;
const CHART_DEFAULT_MIN_ROUNDS = 10;
async function chartArs(scope, sessions) {
  const ids = sessions.map(s => s.id);
  const ph = ids.map(() => '?').join(',');
  const shape = r => ({
    id: r.uid, name: r.name || 'A&R', ig: igClean(r.instagram),
    category: r.primary_category || null, location: r.location || null,
    points: Number(r.pts) || 0, rounds: r.rounds == null ? null : Number(r.rounds),
    accuracy: r.acc == null ? null : Math.round(Number(r.acc) * 100) / 100,
  });
  if (scope.kind === 'series') {
    const rows = await db.all(
      `SELECT u.uid, u.name, u.instagram, u.primary_category, u.location, SUM(t.pts) AS pts
         FROM (${SERIES_POINTS_SRC}) t JOIN users u ON t.puid = u.uid
        WHERE u.profile_complete = 1 AND ${activeUserSql('u')}
        GROUP BY u.uid, u.name, u.instagram, u.primary_category, u.location
        ORDER BY pts DESC, u.name ASC`, [scope.seriesId, scope.seriesId]);
    // Rounds-scored isn't derivable from the points union (it carries bonus events too),
    // so count it off the scoped rooms and merge.
    const counts = ids.length ? await db.all(
      `SELECT p.user_id AS uid, COUNT(v.id) AS rounds, ${CHART_ACC_SQL} AS acc
         FROM votes v JOIN participants p ON v.participant_id = p.id
         JOIN rounds r ON r.id = v.round_id
        WHERE r.session_id IN (${ph}) AND v.points IS NOT NULL AND p.user_id IS NOT NULL
        GROUP BY p.user_id`, ids) : [];
    const byUid = new Map(counts.map(c => [c.uid, c]));
    return rows.map(r => shape({ ...r, rounds: Number((byUid.get(r.uid) || {}).rounds) || 0,
      acc: (byUid.get(r.uid) || {}).acc }));
  }
  if (!ids.length) return [];
  const rows = await db.all(
    `SELECT u.uid, u.name, u.instagram, u.primary_category, u.location,
            SUM(v.points) AS pts, COUNT(v.id) AS rounds, ${CHART_ACC_SQL} AS acc
       FROM votes v
       JOIN participants p ON v.participant_id = p.id
       JOIN rounds r ON r.id = v.round_id
       JOIN users u ON p.user_id = u.uid
      WHERE r.session_id IN (${ph}) AND v.points IS NOT NULL
        AND u.profile_complete = 1 AND ${activeUserSql('u')}
      GROUP BY u.uid, u.name, u.instagram, u.primary_category, u.location
      ORDER BY pts DESC, u.name ASC`, ids);
  return rows.map(shape);
}

// Parse + clamp everything the chart endpoints accept, in one place so the JSON, the CSV
// and the carousel can never disagree about what was asked for.
function chartQuery(url) {
  const g = k => url.searchParams.get(k);
  // Number.isFinite, not `|| d` — a legitimate 0 (minVotes=0 turns the floor OFF) is
  // falsy, and `|| d` would silently restore the default floor the operator just cleared.
  const int = (k, d, lo, hi) => { const n = parseInt(g(k), 10); return Math.max(lo, Math.min(hi, Number.isFinite(n) ? n : d)); };
  const mode = ['records', 'ars', 'weekly1s'].includes(g('mode')) ? g('mode') : 'records';
  const scope = ['series', 'range', 'month', 'last', 'all'].includes(g('scope')) ? g('scope') : 'all';
  return {
    mode, scope,
    seriesId: g('seriesId') || null,
    from: parseInt(g('from'), 10) || 0,
    to: parseInt(g('to'), 10) || 0,
    lastN: int('lastN', 4, 1, 52),
    month: g('month') || null,          // YYYY-MM, scope=month
    minVotes: int('minVotes', CHART_DEFAULT_MIN_VOTES, 0, 100000),
    // A&R chart only: rank on points (default) or accuracy. minRounds is the accuracy
    // chart's floor — one lucky round is 100% and must not outrank a month of listening.
    sort: g('sort') === 'accuracy' ? 'accuracy' : 'points',
    // The A&R chart's floor, on either ranking (operator, 2026-10-12). Points defaults to 0 so
    // a series points chart still matches the public $500 board unless a floor is asked for;
    // accuracy defaults to 10 — one lucky round is 100% and must not outrank a month of listening.
    minRounds: int('minRounds', g('sort') === 'accuracy' ? CHART_DEFAULT_MIN_ROUNDS : 0, 0, 100000),
    // Print the room average (and the band key) on the records carousel and in its caption.
    // OFF by default: scores are private to the Track Report, like the Daily Countdown.
    scores: g('scores') === '1',
    limit: int('limit', 100, 1, 1000),
    per: int('per', 10, 5, 20),          // rows per carousel slide (IG caps a carousel at 20)
    order: g('order') === 'countdown' ? 'countdown' : 'top',
    dedupe: g('dedupe') !== '0',
    title: (g('title') || '').trim().slice(0, 40) || null,
  };
}

async function chartsData(q) {
  const scope = await chartScope(q);
  if (!scope) return null;
  const sessions = scope.sessions;
  const out = {
    mode: q.mode, order: q.order, minVotes: q.minVotes, limit: q.limit, per: q.per,
    dedupe: q.dedupe, scores: q.scores && q.mode !== 'ars', scaleMax: shareCards.CHART_SCALE_MAX, bands: shareCards.CHART_BANDS,
    scope: { kind: scope.kind, label: scope.label, tallied: scope.tallied || null, rooms: sessions.length,
      from: sessions.length ? Math.min(...sessions.map(s => Number(s.show_at))) : null,
      to: sessions.length ? Math.max(...sessions.map(s => Number(s.show_at))) : null },
    generatedAt: now(),
  };

  if (q.mode === 'ars') {
    const pool = await chartArs(scope, sessions);
    out.sort = q.sort;
    out.minRounds = q.minRounds;
    // Same rule as the record floor: under it you are EXCLUDED, not reweighted.
    let all = pool.filter(r => (r.rounds || 0) >= q.minRounds);
    if (q.sort === 'accuracy') {
      all = all.filter(r => r.accuracy != null)
        .sort((a, b) => b.accuracy - a.accuracy || b.points - a.points || a.name.localeCompare(b.name));
    }
    const rows = all.slice(0, q.limit).map((r, i) => ({ rank: i + 1, ...r }));
    out.rows = q.order === 'countdown' ? rows.slice().reverse() : rows;
    out.excluded = [];
    out.summary = { pool: pool.length, charting: rows.length, excluded: pool.length - all.length, votes: null };
    out.title = q.title || (q.sort === 'accuracy' ? 'Most Accurate A&Rs' : 'Top A&Rs');
    return out;
  }

  const { charting, excluded, pool } = await chartRecords(sessions, q);

  if (q.mode === 'weekly1s') {
    // One row per room that ran, newest first: its top record over the floor. A room whose
    // best record is UNDER the floor reports null rather than silently dropping out — the
    // gap in the week is the story.
    const bySession = new Map();
    for (const r of charting) if (!bySession.has(r.roomId)) bySession.set(r.roomId, r);
    const ran = sessions.filter(s => s.status !== 'upcoming').slice(0, q.limit);
    const rows = ran.map(s => {
      const top = bySession.get(s.id) || null;
      return { rank: 1, room: s.name, roomId: s.id, showAt: Number(s.show_at),
        showDate: chartDay(s.show_at), record: top };
    });
    out.rows = q.order === 'countdown' ? rows.slice().reverse() : rows;
    out.excluded = [];
    out.summary = { pool, charting: rows.filter(r => r.record).length, excluded: rows.filter(r => !r.record).length,
      votes: chartVoteSpread(charting) };
    out.title = q.title || 'Room #1s';
    return out;
  }

  const ranked = charting.slice(0, q.limit).map((r, i) => ({ rank: i + 1, ...r, showDate: chartDay(r.showAt) }));
  out.rows = q.order === 'countdown' ? ranked.slice().reverse() : ranked;
  // Keep the excluded preview small — it exists to justify the floor, not to be a second chart.
  out.excluded = excluded.slice(0, 25).map(r => ({ ...r, showDate: chartDay(r.showAt) }));
  out.summary = { pool, charting: charting.length, excluded: excluded.length,
    deduped: q.dedupe ? ranked.reduce((n, r) => n + (r.plays - 1), 0) : 0,
    votes: chartVoteSpread(charting) };
  out.title = q.title || 'Makin’ It HOT ' + (charting.length >= q.limit ? q.limit : charting.length);
  return out;
}

function chartVoteSpread(rows) {
  if (!rows.length) return null;
  const v = rows.map(r => r.votes).sort((a, b) => a - b);
  const mid = v.length % 2 ? v[(v.length - 1) / 2] : Math.round((v[v.length / 2 - 1] + v[v.length / 2]) / 2);
  return { min: v[0], median: mid, max: v[v.length - 1] };
}

const chartAcc = a => (a == null ? '' : Number(a).toFixed(1));
const csvEsc = v => { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };

// Contact details for a set of ranked A&Rs, in one query. `users.phone` is optional and
// often empty — plenty of A&Rs only ever gave a number at a session signup — so fall back
// to the most recent phone on their participant rows instead of exporting a dead column.
async function arsContacts(uids) {
  const ids = uids.filter(Boolean);
  if (!ids.length) return new Map();
  const ph = ids.map(() => '?').join(',');
  const rows = await db.all(
    `SELECT u.uid, u.email, u.sms_marketing_consent AS consent,
            COALESCE(NULLIF(TRIM(u.phone), ''),
                     (SELECT NULLIF(TRIM(p.phone), '') FROM participants p
                       WHERE p.user_id = u.uid AND NULLIF(TRIM(p.phone), '') IS NOT NULL
                       ORDER BY p.created_at DESC LIMIT 1)) AS phone
       FROM users u WHERE u.uid IN (${ph})`, ids);
  return new Map(rows.map(r => [r.uid, { email: r.email || '', phone: r.phone || '', consent: Number(r.consent) === 1 }]));
}

// The contact export: the A&R chart plus email + phone, for booking the top of a series
// (A&R Wars invites, Tastemaker outreach). Deliberately a SEPARATE format rather than two
// more columns on the normal CSV — that file feeds captions and carousels and gets passed
// around, and contact details must never ride along by default.
function chartsContactsCsv(d, contacts) {
  // sms_consent rides along because the phone column alone can't tell you whether a number
  // came with a marketing opt-in or only ever with a login code.
  const head = ['rank', 'name', 'instagram', 'email', 'phone', 'sms_consent', 'category', 'location', 'points', 'rounds_scored', 'accuracy'];
  const body = d.rows.map(r => {
    const c = contacts.get(r.id) || {};
    return [r.rank, r.name, r.ig ? '@' + r.ig : '', c.email || '', c.phone || '', c.consent ? 'yes' : 'no', r.category, r.location, r.points, r.rounds, chartAcc(r.accuracy)];
  });
  return [head.join(',')].concat(body.map(row => row.map(csvEsc).join(','))).join('\n');
}

// CSV per mode. Same rows, same order, same floor as the on-screen chart.
function chartsCsv(d) {
  const esc = csvEsc;
  let head, body;
  if (d.mode === 'ars') {
    head = ['rank', 'name', 'instagram', 'category', 'location', 'points', 'rounds_scored', 'accuracy'];
    body = d.rows.map(r => [r.rank, r.name, r.ig ? '@' + r.ig : '', r.category, r.location, r.points, r.rounds, chartAcc(r.accuracy)]);
  } else if (d.mode === 'weekly1s') {
    head = ['room', 'show_date', 'title', 'artist', 'instagram', 'room_average', 'votes'];
    body = d.rows.map(r => r.record
      ? [r.room, r.showDate, r.record.title, r.record.artist, r.record.ig ? '@' + r.record.ig : '', r.record.score.toFixed(1), r.record.votes]
      : [r.room, r.showDate, '', '', '', '', '']);
  } else {
    head = ['rank', 'title', 'artist', 'instagram', 'room_average', 'votes', 'plays', 'room', 'show_date', 'round_id'];
    body = d.rows.map(r => [r.rank, r.title, r.artist, r.ig ? '@' + r.ig : '', r.score.toFixed(1), r.votes, r.plays, r.room, r.showDate, r.roundId]);
  }
  return [head.join(',')].concat(body.map(row => row.map(esc).join(','))).join('\n');
}

// The Instagram caption (rewritten with the brand redesign, 2026-10-10, to the caption rules in
// ~/.claude/CLAUDE.md): the first line says what the post is in the words people search;
// records are RANK ONLY by default, like the slides (scores are private to the Track Report); comment
// keywords instead of links (a caption link is not clickable on Instagram); no emoji and no topic
// hashtags. @handles only on the first CHART_CAPTION_MENTIONS rows — Instagram stops notifying
// once a caption mentions more than 10 accounts — and plain names after that. Scores ride
// along only when the chart asks for them (&scores=1), the same switch as the slides.
const CHART_CAPTION_MENTIONS = 10;
function chartsCaption(d) {
  const L = [];
  const who = (i, ig, name) => (ig && i < CHART_CAPTION_MENTIONS ? '@' + ig : name || (ig ? ig : ''));
  if (d.mode === 'ars') {
    const acc = d.sort === 'accuracy';
    L.push(`${d.title}, ${d.scope.label}: the members of the Makin’ It A&R Team ${acc ? 'closest to the average' : 'with the most points'}.`, '');
    L.push('A&Rs rate new music from independent artists every day and score points for predicting the average rating.', '');
    d.rows.forEach((r, i) => L.push(`${r.rank}. ${who(i, r.ig, r.name)}${who(i, r.ig, r.name) !== r.name && r.name ? ' (' + r.name + ')' : ''} — ${acc
      ? chartAcc(r.accuracy) + '% accuracy' : r.points.toLocaleString() + ' pts'}`));
    L.push('', 'Comment #ANR to join the A&R Team');
    return L.join('\n');
  }
  // With &scores=1 the caption carries the averages and the band key, matching the slides.
  const sc = v => (d.scores ? ` (${v.toFixed(1)})` : '');
  const key = () => { if (d.scores) { d.bands.forEach(b => L.push(`${b.range}: ${b.label}`)); L.push(''); } };
  if (d.mode === 'weekly1s') {
    L.push(`${d.title}, ${d.scope.label}: the top-rated record from each session of the Makin’ It A&R Meeting.`, '');
    key();
    d.rows.forEach((r, i) => L.push(r.record
      ? `${r.room}: ${r.record.title} — ${who(i, r.record.ig, r.record.artist)}${sc(r.record.score)}`
      : `${r.room}: no record cleared the floor`));
  } else {
    L.push(`${d.title}, ${d.scope.label}: the highest-rated new music from independent artists, ranked by the Makin’ It A&R Team.`, '');
    L.push(`Every record was submitted for review to The A&R Meeting and rated by our A&Rs${d.scores ? ` from 0 to ${d.scaleMax}` : ''}. Swipe to see where each one placed.`, '');
    key();
    d.rows.forEach((r, i) => L.push(`${r.rank}. ${r.title} — ${who(i, r.ig, r.artist)}${sc(r.score)}`));
  }
  L.push('', 'Think you should be here? Submit your music free for a review by the A&R Team.', '',
    'Comment #REVIEW to Submit Music', 'Comment #ANR to join the A&R Team');
  return L.join('\n');
}

// The Track Report: everything the artist's report needs, computed live from one ratified
// rating round. Host- or queue-triggered only — never on the boot/poll path. Aggregates
// only: segments (role/city) surface at 3+ A&Rs; individual scores never leave the server.
//
// Rebuilt 2026-09-15 to docs/specs/track-report-spec.md: every headline is a sentence
// derived in track-report.js from the numbers here (the band, the histogram's shape, the
// segment gap, the prediction gap), so the pages cannot disagree with each other and nothing
// is written per record. Cut on purpose: "Room favorite · N% scored it 8+" (two people, and
// the histogram disproves it), "Top N%" (flatters only below ~25%), the in-room/remote pool
// tile (every Meeting vote is async), and gold on medians and modes (gold is money and first
// place only). Free vs paid (support_cents) is operator-only and never reaches this shape.
//
// The comparison set for "against the room" is the product's own history: every rated
// record of the A&R Meeting for a Meeting record, the series (or every live show) for a
// live-show record. Reference tracks are known records, not submissions, and are excluded
// from every denominator here.
const TRACK_MIN_FOR_CURVE = 20;    // rated records before the "against the room" page shows
const TRACK_MIN_FOR_SEGMENTS = 8;  // A&Rs before segments show (a small room would decompose)
function trackBandEdges() {
  const env = (process.env.TRACK_BAND_EDGES || '').split(',').map(Number).filter(Number.isFinite);
  return env.length === 2 && env[0] < env[1] ? env : trackReport.DEFAULT_EDGES;
}
async function songReportData(round, session) {
  const votes = await db.all(
    `SELECT v.taste, v.predict, u.primary_category AS cat, u.location AS loc
       FROM votes v
       JOIN participants p ON v.participant_id = p.id
       LEFT JOIN users u   ON p.user_id = u.uid
      WHERE v.round_id = ? AND v.taste IS NOT NULL`, [round.id]);
  const n = votes.length;
  if (!n) return null;
  const tastes = votes.map(v => Number(v.taste)).sort((a, b) => a - b);
  const mean = tastes.reduce((a, x) => a + x, 0) / n;
  const median = n % 2 ? tastes[(n - 1) / 2] : (tastes[n / 2 - 1] + tastes[n / 2]) / 2;
  const hist = Array(10).fill(0);
  tastes.forEach(t => { if (t >= 0 && t <= 9) hist[t]++; });
  const maxC = Math.max(...hist);
  const modes = hist.map((c, i) => [i, c]).filter(([, c]) => c === maxC && c > 0).map(([i]) => i);
  const preds = votes.map(v => Number(v.predict)).filter(Number.isFinite);
  const predictMean = preds.length ? preds.reduce((a, x) => a + x, 0) / preds.length : null;
  // Segments: only groups with 3+ A&Rs, top 4 by score. Names print plural ("Artists").
  const segment = (key, label) => {
    const m = {};
    votes.forEach(v => { const k = (v[key] || '').toString().trim(); if (k) (m[k] = m[k] || []).push(Number(v.taste)); });
    return Object.entries(m)
      .filter(([, a]) => a.length >= 3)
      .map(([name, a]) => ({ name: label(name), n: a.length, avg: a.reduce((x, y) => x + y, 0) / a.length }))
      .sort((a, b) => b.avg - a.avg).slice(0, 4);
  };
  const roles = n >= TRACK_MIN_FOR_SEGMENTS ? segment('cat', trackReport.plural) : [];
  const cities = n >= TRACK_MIN_FOR_SEGMENTS ? segment('loc', s => s) : [];
  // The comparison set. A Meeting record is measured against everything the Meeting has
  // rated; a live-show record against its series, or every live show when untagged.
  const meeting = isAsync(session);
  const what = meeting ? 'A&R Meeting' : 'A&R Room';
  const history = meeting
    ? await db.all(
      `SELECT r.room_average FROM rounds r JOIN sessions s ON r.session_id = s.id
        WHERE s.mode = 'async' AND s.deleted_at IS NULL AND r.status = 'ratified' AND r.room_average IS NOT NULL
          AND COALESCE(r.poll_type,'rating') <> 'binary' AND COALESCE(r.is_reference, 0) = 0`)
    : session.series_id
    ? await db.all(
      `SELECT r.room_average FROM rounds r JOIN sessions s ON r.session_id = s.id
        WHERE s.series_id = ? AND s.deleted_at IS NULL AND r.status = 'ratified' AND r.room_average IS NOT NULL
          AND COALESCE(r.poll_type,'rating') <> 'binary' AND COALESCE(r.is_reference, 0) = 0`, [session.series_id])
    : await db.all(
      `SELECT r.room_average FROM rounds r JOIN sessions s ON r.session_id = s.id
        WHERE s.mode IS NULL AND s.deleted_at IS NULL AND r.status = 'ratified' AND r.room_average IS NOT NULL
          AND COALESCE(r.poll_type,'rating') <> 'binary' AND COALESCE(r.is_reference, 0) = 0`);
  const dist = trackReport.distribution(history.map(r => r.room_average));
  const band = trackReport.bandFor(mean, trackBandEdges());
  const shape = trackReport.shapeOf(hist, n);
  const against = dist && dist.n >= TRACK_MIN_FOR_CURVE ? trackReport.againstRoom(mean, dist, 'the ' + what) : null;
  const who = trackReport.whoFor(roles, cities);
  const setup = trackReport.setupVsRecord(predictMean, mean);
  const steps = trackReport.nextActions({ band, who, setup });
  // Shared comments only, attributed (name · role · city); a blocked account's comment is
  // dropped for the same reason its votes are excluded from every board.
  // A CLOSED account's comment (deactivated or anonymized, 046) STAYS, credited "A&R" · role ·
  // city with no name: the report is the artist's page, and it must not change because
  // someone left. That is why this one site filters on blocked alone (closed-ok).
  const commentRows = await db.all(
    `SELECT c.body, p.name AS pname, u.name AS uname, u.primary_category, u.location,
            CASE WHEN u.deactivated_at IS NOT NULL OR u.deleted_at IS NOT NULL THEN 1 ELSE 0 END AS closed
       FROM round_comments c
       JOIN participants p ON p.id = c.participant_id
       LEFT JOIN users u ON u.uid = p.user_id
      WHERE c.round_id = ? AND c.status = 'shared' AND COALESCE(u.blocked, 0) = 0 /* closed-ok */
      ORDER BY c.created_at ASC`, [round.id]);
  const comments = commentRows.map(r => Number(r.closed)
    ? { body: r.body, name: 'A&R', role: r.primary_category || null, location: r.location || null }
    : {
      body: r.body,
      name: (r.uname || r.pname || 'A&R').toString().trim().slice(0, 40),
      role: r.primary_category || null,
      location: r.location || null,
    });
  const ig = igClean(round.artist_instagram) || (m => m ? igClean(m[1]) : null)(/(?:IG|instagram)[:\s]+@?([A-Za-z0-9_.]+)/i.exec(round.song_note || ''));
  // The Meeting's date is the day the record was rated (drop_day, ET); a live show's is
  // the night it aired.
  const dateLabel = meeting && /^\d{4}-\d{2}-\d{2}$/.test(session.drop_day || '')
    ? new Date(session.drop_day + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
    : new Date(Number(session.created_at) || Date.now()).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
  const fmtScore = trackReport.fmtScore;
  return {
    votes: n,
    title: round.song_title || 'Untitled',
    artist: round.song_artist || '',
    handle: ig ? '@' + ig : null,
    what, dateLabel,
    meta: `${n} A&Rs · The ${what} · ${dateLabel}`,
    mean: mean.toFixed(1),
    median: fmtScore(median),
    modes, hist,
    tail: hist.slice(7).reduce((a, x) => a + x, 0),
    predictMean: predictMean != null ? predictMean.toFixed(1) : null,
    band, shape, against, dist: against ? dist : null, who, setup, steps,
    sub: trackReport.decisionSub(n, shape, band),
    roles, cities, comments,
    // for the operator's band-calibration decision (spec §2): the comparison set's quartiles
    quartiles: dist ? { n: dist.n, q1: +dist.q1.toFixed(2), median: +dist.median.toFixed(2), q3: +dist.q3.toFixed(2), avg: +dist.avg.toFixed(2), edges: trackBandEdges() } : null,
  };
}

// The pages a record gets, in order. Conditional pages simply drop out (a record with no
// prediction has no "setup" page; a small room has no segments; the curve needs history)
// and the rest renumber, so "3 / 7" is always true. Comments take as many pages as they
// need. The share page — no score on it — is always last.
function trackReportPages(d) {
  const kinds = ['decision', 'split'];
  if (d.against) kinds.push('against');
  if (d.who) kinds.push('whofor');
  if (d.setup) kinds.push('setup');
  kinds.push('next');
  const pages = kinds.map(kind => ({ ...d, kind }));
  trackReport.pageComments(d.comments || []).forEach(cs => pages.push({ ...d, kind: 'comments', comments: cs }));
  pages.push({ ...d, kind: 'share' });
  pages.forEach((p, i) => { p.page = i + 1; p.total = pages.length; });
  return pages;
}

// A participant's personal score card for their session.
async function cardScoreData(participant) {
  const sessionId = participant.session_id;
  const session = await db.get('SELECT name FROM sessions WHERE id = ?', [sessionId]);
  const u = participant.user_id ? await db.get('SELECT name, instagram FROM users WHERE uid = ?', [participant.user_id]) : null;
  const pts = Number(participant.total_points) || 0;
  const rank = (await db.get('SELECT COUNT(*) AS c FROM participants WHERE session_id = ? AND verified = 1 AND total_points > ?', [sessionId, pts])).c + 1;
  const total = (await db.get('SELECT COUNT(*) AS c FROM participants WHERE session_id = ? AND verified = 1', [sessionId])).c;
  const bullseyes = (await db.get("SELECT COUNT(*) AS c FROM votes WHERE participant_id = ? AND tier = 'bullseye'", [participant.id])).c;
  const rounds = (await db.get('SELECT COUNT(*) AS c FROM votes WHERE participant_id = ? AND points IS NOT NULL', [participant.id])).c;
  return {
    name: (u && u.name) || participant.name || 'A&R', ig: igClean(u && u.instagram),
    rank, total, bullseyes, rounds, points: pts, session: session ? session.name : null,
  };
}

// Upload a PNG to Vercel Blob and return its public URL. Deterministic path (re-runnable).
async function uploadPng(pathname, buf) {
  const { put } = require('@vercel/blob');
  const r = await put(pathname, buf, {
    access: 'public', contentType: 'image/png', addRandomSuffix: false, allowOverwrite: true,
    token: process.env.BLOB_READ_WRITE_TOKEN,
  });
  return r.url;
}

// Recap email — a light, email-safe HTML wrapper around the four graphics (hosted URLs).
function recapEmailText(d, sessionName, manage) {
  return `Your A&R Room session record — ${sessionName}\n\nYou finished #${d.rank} of ${d.total}. `
    + `Share your A&R Record, the Top 8 Records, and the Top 8 A&Rs as one Instagram carousel. Add `
    + `@Makinit4indies as a collaborator to extend its reach. Return for the next evaluation at ANR.makinitmag.com.`
    + (manage ? `\n\n${notifyFooterText(manage)}` : '');
}
function recapEmailHtml({ name, sessionName, rank, total, cards, manage }) {
  const first = dispName(name); // greet with the full display name, not just the first word
  const imgs = [
    ['Your A&R Record', cards.score],
    ['Top 8 Songs', cards.songs],
    ['Top 8 A&Rs', cards.ars],
    ['Join the A&R Team', cards.promo],
  ].filter(([, u]) => !!u);
  const block = imgs.map(([alt, u]) =>
    `<a href="${u}" style="text-decoration:none"><img src="${u}" alt="${escapeHtml(alt)}" width="320" style="width:320px;max-width:100%;border-radius:14px;display:block;margin:0 auto 14px;border:1px solid #2e2750"></a>`
  ).join('');
  return `<div style="background:#0d0b16;padding:26px 16px;font-family:'DM Sans',system-ui,sans-serif;color:#f3f0fb">
    <div style="max-width:360px;margin:0 auto;text-align:center">
      <div style="font-family:'Space Mono',monospace;font-size:12px;letter-spacing:.24em;text-transform:uppercase;color:#a9a2c9">The A&amp;R Room</div>
      <h1 style="font-size:22px;margin:8px 0 4px">Your A&amp;R record, ${escapeHtml(first)}.</h1>
      <p style="font-size:15px;line-height:1.5;color:#a9a2c9;margin:0 0 20px">You finished <b style="color:#4bb749">#${rank}</b> of ${total} in <b style="color:#f3f0fb">${escapeHtml(sessionName)}</b>. Your verified session record is ready to share.</p>
      ${block}
      <div style="background:#171328;border:1px solid #6d5fe0;border-radius:14px;padding:16px;text-align:left;margin-top:6px">
        <div style="font-weight:700;font-size:14px;margin-bottom:6px">📲 Share your A&amp;R record</div>
        <div style="font-size:13px;line-height:1.6;color:#a9a2c9">Post all four graphics as one Instagram <b>carousel</b>. Add <b style="color:#f3f0fb">@Makinit4indies</b> as a <b>collaborator</b> and tag us with <b>#TheARRoom</b>.</div>
      </div>
      <p style="font-size:13px;color:#6f688f;margin:22px 0 0">Return for the next evaluation → <a href="https://anr.makinitmag.com" style="color:#4bb749;text-decoration:none">ANR.makinitmag.com</a></p>
      ${manage ? notifyFooterHtml(manage) : ''}
    </div>
  </div>`;
}

// ===== A&R DAILY: THE DAILY DIGEST =====
// Two INDEPENDENT emails go out at 3PM, and they stay independent on purpose.
//
// This one is for A&Rs: "here's how you did." The artist gets their own (026's Song Report,
// unchanged in shape) saying "here's how your record did." Different products for different
// people — and an artist who is also a registered A&R correctly receives both, which is a
// fact to preserve rather than a duplicate to dedupe.
//
// It also keeps a structural fact clean rather than fighting it: ARTISTS ARE NOT USERS.
// They exist only as rounds.artist_email with no uid, so they could never sit in
// notify_recipients (PK is (broadcast_id, uid, channel)), have no notify_prefs row, and
// cannot be given a signed manage link (np1.<uid>.<exp> is uid-scoped). Their footer and
// their compliance basis are different. That is the real reason the two mails are separate.
//
// The CTA lands correctly for free: under the 69-hour schedule the results publish at noon, three
// hours before today's records close, so "rate today's records" is true at send time and the
// reminder has real urgency. The recap email IS the acquisition email.

// The day's own results link and the reminder that TODAY's
// records close soon (the results mail lands 3 hours before the next close by construction).
function digestExtras({ streamUrl, resultsUrl, closesLabel, closesInHours }) {
  const remind = closesLabel
    ? `Today's records close at ${closesLabel}${closesInHours ? ` — in ${closesInHours} ${closesInHours === 1 ? 'hour' : 'hours'}` : ''}.`
    : null;
  return { streamUrl: streamUrl || null, resultsUrl: resultsUrl || null, remind };
}

// The Top Tracks live on Instagram now — the Makin' It Daily Countdown carousel — so the digest
// links there instead of carrying the retired Top 8 images (operator, 2026-10-02).
const DIGEST_IG_URL = 'https://www.instagram.com/makinit4indies/';
const DIGEST_IG_LABEL = 'See the Top Tracks on Instagram';

// The completion-bonus sentence under an A&R's rounds (results screen, digest, My results).
// Finished: the operator's wording. Not finished: what finishing would have added — the same
// number, their own average — so the miss is concrete for the next drop. Nothing when they
// averaged 0 or less (there is no bonus to have missed) or rated nothing.
function recapBonusAvg(recap) {
  const rounds = (recap && recap.rounds) || [];
  if (!rounds.length) return null;
  return completionBonusFor(rounds.reduce((a, r) => a + (Number(r.points) || 0), 0), rounds.length);
}
function completionLineText(recap) {
  if (!recap || recap.bonusAvg == null) return '';
  const n = (recap.rounds || []).length, total = Number(recap.totalRounds) || n;
  if (recap.finished) {
    const paid = recap.completionBonus != null ? recap.completionBonus : recap.bonusAvg;
    return `You averaged ${recap.bonusAvg} points per round & completed all rounds. So you get a bonus of ${paid} Points.`;
  }
  if (recap.bonusAvg <= 0) return '';
  return `You rated ${n} of ${total} rounds and averaged ${recap.bonusAvg} points per round. Finishing the drop would have added ${recap.bonusAvg} bonus points.`;
}

function dailyDigestEmailHtml({ name, dayLabel, recap = null, manage, playUrl, streamUrl, resultsUrl, closesLabel, closesInHours, cardUrl = null }) {
  const ex = digestExtras({ streamUrl, resultsUrl, closesLabel, closesInHours });
  const common = `<a href="${DIGEST_IG_URL}" style="display:block;border:1px solid #2e2750;color:#f3f0fb;text-decoration:none;font-weight:700;font-size:14px;padding:12px;border-radius:13px;margin:4px 0 0">${DIGEST_IG_LABEL}</a>`;

  // The personalised half. Present for anyone who rated at least one record, ABSENT (not
  // empty) for everyone else — the audience is unconditional, the block is not.
  //
  // THE SEAL IS SATISFIED: every row here is a ratified round on a published day, so
  // room_average is already public. This is composed after the whole day has tallied and
  // must never be moved anywhere earlier.
  // THE HEADLINE MUST NOT PROMISE WHAT THE BODY CANNOT DELIVER.
  //
  // The audience for this mail is unconditional and the personalised block is not — which is
  // right — but the headline was unconditional too, so an A&R who did not play was greeted
  // with "Yesterday's results, <their name>." followed by the Top 8 and nothing of their own.
  // That is precisely the "emails with no results" complaint: not a missing block, a headline
  // claiming a block that was never owed. Personalise the greeting only when there is
  // something personal under it, and say plainly why there isn't when there is not.
  const played = !!(recap && recap.rounds && recap.rounds.length);

  // A HEADLINE, NOT THE REPORT (operator, 2026-10-02). This block used to carry the whole
  // round-by-round table, which meant the mail WAS the results and nothing brought an A&R
  // back to the site — where today's records are waiting. It now says what the day paid and
  // links to the account page's "My results", which holds the record-by-record detail.
  // NO RANK here either: rank is what the weekly announcement reveals.
  let arBlock = '';
  if (played) {
    const stat = (k, v, c) => `<td style="width:33%;padding:12px 6px;text-align:center;background:#171328;border:1px solid #2e2750;border-radius:12px">
      <div style="font-family:'Space Mono',monospace;font-size:9.5px;letter-spacing:.15em;text-transform:uppercase;color:#8c84ad">${k}</div>
      <div style="font-family:'Space Mono',monospace;font-size:22px;font-weight:700;margin-top:4px;color:${c || '#f3f0fb'}">${v}</div></td>`;
    const n = recap.rounds.length;
    arBlock = `
      <div style="height:1px;background:#2e2750;margin:26px 0 20px"></div>
      <div style="font-family:'Space Mono',monospace;font-size:10.5px;letter-spacing:.2em;text-transform:uppercase;color:#8c84ad;text-align:left">How you did</div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="margin:10px 0 4px"><tr>
        ${stat('Points', recap.totalPoints == null ? '—' : recap.totalPoints, '#4bb749')}
        ${stat('Grade', recap.grade || '—')}
        ${stat('Bullseyes', recap.bullseyes || 0)}
      </tr></table>
      ${recap.completionBonus != null ? `<table role="presentation" width="100%" style="margin-top:8px"><tr>
        <td style="padding:11px 0 0;border-top:1px solid #2e2750;font-size:13.5px;font-weight:700;color:#f3f0fb;text-align:left">Completion bonus</td>
        <td align="right" style="padding:11px 0 0;border-top:1px solid #2e2750;font-family:'Space Mono',monospace;font-size:14px;font-weight:700;color:#f5c518">+${recap.completionBonus}</td>
      </tr></table>` : ''}
      ${recap.streakBonus ? `<table role="presentation" width="100%" style="margin-top:4px"><tr>
        <td style="padding:8px 0 0;font-size:13.5px;font-weight:700;color:#f3f0fb;text-align:left">Streak bonus · ${recap.streakBonus.days} drops in a row</td>
        <td align="right" style="padding:8px 0 0;font-family:'Space Mono',monospace;font-size:14px;font-weight:700;color:#f5c518">+${recap.streakBonus.points}</td>
      </tr></table>` : ''}
      ${completionLineText(recap) ? `<p style="font-size:14px;line-height:1.5;color:#a9a2c9;margin:14px 0 0;text-align:left">${escapeHtml(completionLineText(recap))}</p>` : ''}
      <p style="font-size:14px;line-height:1.5;color:#a9a2c9;margin:16px 0 0;text-align:left">You rated ${n} ${n === 1 ? 'record' : 'records'}. Your rating, your guess and the room average for each one are on your results page.</p>
      ${ex.resultsUrl ? `<a href="${ex.resultsUrl}" style="display:block;background:#4bb749;color:#0d0b16;text-decoration:none;font-weight:700;font-size:16px;padding:15px;border-radius:13px;margin:14px 0 0">See your results</a>` : ''}`;
  }

  return `<div style="background:#0d0b16;padding:26px 16px;font-family:'DM Sans',system-ui,sans-serif;color:#f3f0fb">
    <div style="max-width:400px;margin:0 auto;text-align:center">
      <div style="font-family:'Space Mono',monospace;font-size:12px;letter-spacing:.24em;text-transform:uppercase;color:#a9a2c9">A&amp;R Daily${dayLabel ? ' · ' + escapeHtml(dayLabel) : ''}</div>
      <h1 style="font-size:22px;margin:8px 0 4px">${played
        ? `Your results${name ? ', ' + escapeHtml(dispName(name)) : ''}.`
        : `The results.`}</h1>
      <p style="font-size:15px;line-height:1.5;color:#a9a2c9;margin:0 0 20px">${played
        ? `Here is how you did on the ${escapeHtml(dayLabel || '')} records.`
        : `You didn't rate the ${escapeHtml(dayLabel || '')} records, so there are no results of your own this time.`}</p>
      ${played && cardUrl ? `<img src="${escapeHtml(cardUrl)}" width="368" alt="Your grade card: ${escapeHtml(recap.grade || '')}" style="display:block;width:100%;max-width:368px;height:auto;margin:0 auto 12px;border:1px solid #2e2750;border-radius:12px">
      <p style="font-size:13.5px;line-height:1.5;color:#a9a2c9;margin:0 0 20px">Your grade card. Want to post it? Download it from ${ex.resultsUrl ? `<a href="${ex.resultsUrl}" style="color:#4bb749">your results page</a>` : 'your results page'} and we'll collab with you on Instagram.</p>` : ''}
      ${common}
      ${subscribeBlockHtml('ar')}
      ${arBlock}
      <div style="height:1px;background:#2e2750;margin:26px 0 18px"></div>
      ${ex.remind ? `<p style="font-size:14.5px;font-weight:700;color:#f3f0fb;margin:0 0 12px">${escapeHtml(ex.remind)}</p>` : ''}
      <a href="${playUrl}" style="display:block;background:#4bb749;color:#0d0b16;text-decoration:none;font-weight:700;font-size:16px;padding:15px;border-radius:13px">Rate today's records</a>
      <p style="font-size:13px;color:#8c84ad;margin:18px 0 0">Makin' It Magazine · A&amp;R Daily</p>
      ${manage ? notifyFooterHtml(manage) : ''}
    </div>
  </div>`;
}

function dailyDigestEmailText({ name, dayLabel, recap, manage, playUrl, streamUrl, resultsUrl, closesLabel, closesInHours, cardUrl = null }) {
  const ex = digestExtras({ streamUrl, resultsUrl, closesLabel, closesInHours });
  const lines = [`A&R Daily${dayLabel ? ' — ' + dayLabel : ''}`, ''];
  const played = !!(recap && recap.rounds && recap.rounds.length);
  lines.push(played
    ? `Your results${name ? ', ' + dispName(name) : ''}.`
    : `The results.`);
  if (!played) lines.push('', `You didn't rate the ${dayLabel || ''} records, so there are no results of your own this time.`.replace('the  records', 'these records'));
  lines.push('', `${DIGEST_IG_LABEL}: ${DIGEST_IG_URL}`);
  lines.push('', subscribeBlockText());
  if (played) {
    const n = recap.rounds.length;
    lines.push('', `Points ${recap.totalPoints} · Grade ${recap.grade || '—'} · Bullseyes ${recap.bullseyes || 0}`);
    if (cardUrl) lines.push(`Your grade card: ${cardUrl}`, `Want to post it? Download it from your results page and we'll collab with you on Instagram.`);
    if (recap.completionBonus != null) lines.push(`Completion bonus: +${recap.completionBonus}`);
    if (recap.streakBonus) lines.push(`Streak bonus (${recap.streakBonus.days} drops in a row): +${recap.streakBonus.points}`);
    if (completionLineText(recap)) lines.push(completionLineText(recap));
    lines.push('', `You rated ${n} ${n === 1 ? 'record' : 'records'}. Your rating, your guess and the room average for each one are on your results page.`);
    if (ex.resultsUrl) lines.push(`See your results: ${ex.resultsUrl}`);
  }
  lines.push('');
  if (ex.remind) lines.push(ex.remind);
  lines.push(`Rate today's records: ${playUrl}`);
  if (manage) lines.push('', notifyFooterText(manage));
  return lines.join('\n');
}

// "You missed yesterday's drop" — the digest's second group (operator, 2026-10-15, his words):
// someone who rated the drop before but none of this one. No results block (there is nothing
// of theirs to show) and no grade; just today's records, which are still open as this sends.
function dailyMissedEmailContent({ name, closesLabel, closesInHours }) {
  const ex = digestExtras({ closesLabel, closesInHours });
  return {
    lead: `${name ? 'Hey ' + dispName(name) + ', y' : 'Hey, y'}ou missed yesterday's drop, but you have time to rate the new ones now.`,
    remind: ex.remind,
  };
}
function dailyMissedEmailHtml(arg) {
  const c = dailyMissedEmailContent(arg);
  return `<div style="background:#0d0b16;padding:26px 16px;font-family:'DM Sans',system-ui,sans-serif;color:#f3f0fb">
    <div style="max-width:400px;margin:0 auto;text-align:center">
      <div style="font-family:'Space Mono',monospace;font-size:12px;letter-spacing:.24em;text-transform:uppercase;color:#a9a2c9">A&amp;R Daily</div>
      <h1 style="font-size:22px;line-height:1.3;margin:8px 0 12px">${escapeHtml(c.lead)}</h1>
      ${c.remind ? `<p style="font-size:15px;line-height:1.5;color:#a9a2c9;margin:0 0 6px">${escapeHtml(c.remind)}</p>` : ''}
      <a href="${arg.playUrl}" style="display:block;background:#4bb749;color:#0d0b16;text-decoration:none;font-weight:700;font-size:16px;padding:15px;border-radius:13px;margin-top:16px">Rate today's records</a>
      ${replayBlockHtml(arg.replayUrl, "yesterday's")}
      ${subscribeBlockHtml('ar')}
      <p style="font-size:13px;color:#8c84ad;margin:18px 0 0">Makin' It Magazine · A&amp;R Daily</p>
      ${arg.manage ? notifyFooterHtml(arg.manage) : ''}
    </div>
  </div>`;
}
function dailyMissedEmailText(arg) {
  const c = dailyMissedEmailContent(arg);
  const lines = ['A&R Daily', '', c.lead];
  if (c.remind) lines.push('', c.remind);
  lines.push('', `Rate today's records: ${arg.playUrl}`, ...replayBlockText(arg.replayUrl, "yesterday's"), '', subscribeBlockText());
  if (arg.manage) lines.push('', notifyFooterText(arg.manage));
  return lines.join('\n');
}
const DAILY_MISSED_SUBJECT = "You missed yesterday's drop";
// Replay the Day (053) in the missed mails: the second ask, under the main button. Nothing
// when the replay window is off (no url).
function replayBlockHtml(url, which) {
  if (!url) return '';
  return `<p style="font-size:15px;line-height:1.5;color:#a9a2c9;margin:22px 0 0">Want to see how you would have done ${escapeHtml(which)}? ${escapeHtml(REPLAY_INTRO)} ${escapeHtml(REPLAY_PRACTICE_LINE)}</p>
      <a href="${url}" style="display:block;border:1px solid #4bb749;color:#4bb749;text-decoration:none;font-weight:700;font-size:15px;padding:13px;border-radius:13px;margin-top:12px">Replay ${escapeHtml(which)} drop</a>`;
}
function replayBlockText(url, which) {
  if (!url) return [];
  return ['', `Want to see how you would have done ${which}? ${REPLAY_INTRO} ${REPLAY_PRACTICE_LINE}`, `Replay ${which} drop: ${url}`];
}

// "You've missed the last two drops" — the third group (operator, 2026-10-17: "motivate them to
// get back in the game"). The last daily mail they get until they rate again.
function dailyMissedTwiceEmailContent({ name, closesLabel, closesInHours }) {
  const ex = digestExtras({ closesLabel, closesInHours });
  return {
    lead: `${name ? 'Hey ' + dispName(name) + ', y' : 'Hey, y'}ou've missed the last two drops. Today's records are open now — rate them and get back in the game.`,
    why: "Every record you rate scores points, and finishing the day earns the completion bonus. A new week starts every Monday, so you are never out of it.",
    remind: ex.remind,
  };
}
function dailyMissedTwiceEmailHtml(arg) {
  const c = dailyMissedTwiceEmailContent(arg);
  return `<div style="background:#0d0b16;padding:26px 16px;font-family:'DM Sans',system-ui,sans-serif;color:#f3f0fb">
    <div style="max-width:400px;margin:0 auto;text-align:center">
      <div style="font-family:'Space Mono',monospace;font-size:12px;letter-spacing:.24em;text-transform:uppercase;color:#a9a2c9">A&amp;R Daily</div>
      <h1 style="font-size:22px;line-height:1.3;margin:8px 0 12px">${escapeHtml(c.lead)}</h1>
      <p style="font-size:15px;line-height:1.5;color:#a9a2c9;margin:0 0 6px">${escapeHtml(c.why)}</p>
      ${c.remind ? `<p style="font-size:15px;line-height:1.5;color:#a9a2c9;margin:0 0 6px">${escapeHtml(c.remind)}</p>` : ''}
      <a href="${arg.playUrl}" style="display:block;background:#4bb749;color:#0d0b16;text-decoration:none;font-weight:700;font-size:16px;padding:15px;border-radius:13px;margin-top:16px">Rate today's records</a>
      ${replayBlockHtml(arg.replayUrl, "yesterday's")}
      ${subscribeBlockHtml('ar')}
      <p style="font-size:13px;color:#8c84ad;margin:18px 0 0">Makin' It Magazine · A&amp;R Daily</p>
      ${arg.manage ? notifyFooterHtml(arg.manage) : ''}
    </div>
  </div>`;
}
function dailyMissedTwiceEmailText(arg) {
  const c = dailyMissedTwiceEmailContent(arg);
  const lines = ['A&R Daily', '', c.lead, '', c.why];
  if (c.remind) lines.push('', c.remind);
  lines.push('', `Rate today's records: ${arg.playUrl}`, ...replayBlockText(arg.replayUrl, "yesterday's"), '', subscribeBlockText());
  if (arg.manage) lines.push('', notifyFooterText(arg.manage));
  return lines.join('\n');
}
const DAILY_MISSED_TWICE_SUBJECT = "You've missed the last two drops";

// Queue the digest. ONE broadcast row per day, made idempotent by uniq_broadcast_kind_ref
// (kind='digest_daily', ref_id=<session id>) — a re-run of the publisher finds the existing
// row rather than making a second and mailing everyone twice.
//
// This is notifyAudience()'s FIRST production caller. It returns a {sql, params} fragment
// that ends mid-WHERE, so it composes by string append into an INSERT...SELECT — which
// keeps the fan-out one set-based statement rather than a per-user loop.
//
// ⚠️ toPg() numbers '?' TEXTUALLY, so params bind by position in the FINAL string, not by
// argument order. The broadcast id's '?' appears in the SELECT list, ahead of the audience
// fragment's topic '?' in the FROM/JOIN — hence [bcId, ...a.params] and not the reverse.
// Do not let a later edit move a '?' earlier without re-ordering this array.
//
// ONLY TWO GROUPS (operator, 2026-10-15; it used to be the whole opted-in list):
//   played   — rated at least one record of THIS drop: their results and grade card
//   missed   — rated none of this drop but rated the public drop before it: "you missed
//              yesterday's drop, but you have time to rate the new ones now"
//   missed 2 — rated neither of the last two but the public drop before those: "you've missed
//              the last two drops" (operator, 2026-10-17: motivate them to get back in the game).
// After that they fall out of the daily mail until they rate again; the weekly reaches them.
// Which of the three a recipient gets is decided at send time (drainDailyDigest), from the
// same facts this audience is built from.
//
// The extra fragment appends after the topic audience, so its '?'s bind after a.params.
async function enqueueDailyDigest(session) {
  const day = session.drop_day || etDay(Number(session.window_opens_at) || now());
  const prev = await previousPublicDrop(session);
  const prev2 = prev ? await previousPublicDrop(prev) : null;
  // "Rated the day" = at least one vote in it, for a verified participant. One ? per use.
  const played = `EXISTS (SELECT 1 FROM participants pa JOIN votes v ON v.participant_id = pa.id
          JOIN rounds r ON r.id = v.round_id AND r.session_id = pa.session_id
         WHERE pa.session_id = ? AND pa.user_id = u.uid AND pa.verified = 1)`;
  const ids = [session.id, prev && prev.id, prev2 && prev2.id].filter(Boolean);
  const extra = { sql: `\n       AND (${ids.map(() => played).join(' OR ')})`, params: ids };
  return enqueueDayBroadcast(session, 'digest_daily',
    `A&R Daily — ${dailyDayLabel(day, dropNoOf(session)) || 'the'} results`, `A&R Daily results for ${day}`, extra);
}
// The public daily drop before this one, or null. "Public" = what /daily lists: an unlisted
// test drop is never someone's "yesterday".
async function previousPublicDrop(session) {
  if (!session || !session.drop_day) return null;
  return db.get(
    `SELECT id, drop_day FROM sessions WHERE mode = 'async' AND deleted_at IS NULL AND id != ?
        AND (visibility IS NULL OR visibility != 'unlisted') AND drop_day < ?
      ORDER BY drop_day DESC LIMIT 1`, [session.id, session.drop_day]);
}

// ONE broadcast row per (kind, day), fanned out set-based to a topic's email audience. Shared
// by the results digest (digest_daily) and the open notice (daily_open); kind == topic.
// `extra` narrows the audience further: a {sql, params} fragment appended after it.
async function enqueueDayBroadcast(session, kind, subject, message, extra = null) {
  const a0 = notifyAudience(kind, 'email');
  if (!a0) return { broadcastId: null, queued: 0 };
  const a = extra ? { sql: a0.sql + extra.sql, params: [...a0.params, ...extra.params] } : a0;
  // uniq_broadcast_kind_ref is a PARTIAL unique index, and a bare ON CONFLICT (kind, ref_id)
  // does not match one without repeating its predicate — a dialect detail not worth encoding
  // in the statement. Let the index throw and re-read instead: the index is the real guard,
  // exactly as it is for two simultaneous daily pushes racing on uniq_session_drop_day.
  let existing = await db.get(
    'SELECT id FROM notify_broadcasts WHERE kind = ? AND ref_id = ?', [kind, session.id]);
  let bcId = existing ? existing.id : id(9);
  if (!existing) {
    try {
      await db.run(
        `INSERT INTO notify_broadcasts (id, subject, message, channels, created_by, status, created_at, kind, ref_id)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        [bcId, subject, message, 'email', null, 'sending', now(), kind, session.id]);
    } catch (e) { /* another invocation won the index — fall through and adopt its row */ }
    existing = await db.get('SELECT id FROM notify_broadcasts WHERE kind = ? AND ref_id = ?', [kind, session.id]);
    if (!existing) return { broadcastId: null, queued: 0 };
    bcId = existing.id;
  }
  await db.run(
    `INSERT INTO notify_recipients (broadcast_id, uid, channel, dest)
       SELECT ?, u.uid, 'email', u.email
       ${a.sql}
     ON CONFLICT (broadcast_id, uid, channel) DO NOTHING`,
    [bcId, ...a.params]);
  const q = (await db.get("SELECT COUNT(*) AS c FROM notify_recipients WHERE broadcast_id = ? AND status = 'pending'", [bcId])).c;
  return { broadcastId: bcId, queued: Number(q) || 0 };
}

// Send a chunk of the digest.
//
// ⚠️ NO PER-RECIPIENT PNG. recap/process renders and uploads one card per recipient at
// ~1-2s each, which is ~10 sends per 30s invocation and would never finish before the next
// day's drop. The round-by-round breakdown is an HTML table — which reads better than a
// 1080x1440 card at 16 rows anyway — so each send is one sendEmail() at ~200ms, 60-80 per
// tick. This is the single most important efficiency decision in the daily outputs.
// "Today's records are open" goes to the open drop itself, not the homepage: a daily player
// holds only a per-session token, so / shows them the sign-up pitch and the records are three
// screens away (2026-09-23, "people can't vote"). Same pick as /api/home's `daily`, so the email
// and the homepage always name the same drop. Falls back to / between close and open.
async function openDropUrl(base) {
  const open = await db.get(
    "SELECT id FROM sessions WHERE mode = 'async' AND status = 'live' AND deleted_at IS NULL AND (visibility IS NULL OR visibility != 'unlisted') ORDER BY window_opens_at DESC LIMIT 1");
  return base + (open ? '/daily?s=' + encodeURIComponent(open.id) : '/');
}

async function drainDailyDigest({ sessionId, broadcastId, limit = 40, deadline = null, base = null } = {}) {
  const bc = await db.get('SELECT * FROM notify_broadcasts WHERE id = ?', [broadcastId]);
  if (!bc) return { sent: 0, failed: 0, remaining: 0 };
  const session = await db.get('SELECT * FROM sessions WHERE id = ?', [sessionId]);
  const job = await db.get('SELECT * FROM recap_jobs WHERE session_id = ?', [sessionId]);
  const day = session && session.drop_day;
  const dayLabel = dailyDayLabel(day, dropNoOf(session));
  const playUrl = await openDropUrl(base || publicBase());
  // "Today's records close at 3:00 PM ET — in 3 hours": the drop that is open as this sends.
  const openDrop = await db.get(
    "SELECT window_closes_at, drop_day FROM sessions WHERE mode = 'async' AND status = 'live' AND deleted_at IS NULL AND (visibility IS NULL OR visibility != 'unlisted') ORDER BY window_opens_at DESC LIMIT 1");
  const openCloses = openDrop ? Number(openDrop.window_closes_at) || null : null;
  const extras = {
    streamUrl: await dailyStreamUrl(),
    closesLabel: openCloses && openCloses > now() ? etClockLabel(openCloses) + (etDay(openCloses) !== etDay() ? ' tomorrow' : '') : null,
    closesInHours: openCloses && openCloses > now() ? Math.round((openCloses - now()) / 3600000) || null : null,
  };
  const rows = await db.all(
    "SELECT * FROM notify_recipients WHERE broadcast_id = ? AND status = 'pending' LIMIT ?", [broadcastId, limit]);
  const prevDrop = await previousPublicDrop(session);
  let sent = 0, failed = 0;
  for (const r of rows) {
    if (deadline && Date.now() > deadline) break;
    // Claim before sending — the cron can double-invoke and there is no unsend.
    const claim = await db.run(
      "UPDATE notify_recipients SET status = 'sending' WHERE broadcast_id = ? AND uid = ? AND channel = ? AND status = 'pending'",
      [broadcastId, r.uid, r.channel]);
    if (!claim.changes) continue;
    try {
      // The personalised block only exists for A&Rs who actually played this day — which
      // is a participants row in THIS session, not merely a users row.
      const participant = await db.get(
        'SELECT * FROM participants WHERE session_id = ? AND user_id = ? AND verified = 1', [sessionId, r.uid]);
      const recap = participant ? await buildRecap(participant, { detail: true }) : null;
      if (recap) {
        const earned = await db.get(
          "SELECT points FROM point_events WHERE reason = 'async_complete' AND source_uid = ?", [`${sessionId}:${r.uid}`]);
        recap.completionBonus = earned ? Number(earned.points) : null;
        recap.streakBonus = await streakBonusPaid(sessionId, r.uid);
        const h = await asyncHandled(participant, session);
        recap.finished = h.total > 0 && h.handled >= h.total;
        recap.bonusAvg = recapBonusAvg(recap);
      }
      const u = await db.get('SELECT name FROM users WHERE uid = ?', [r.uid]);
      const manage = notifyManageUrl(base || publicBase(), r.uid);
      const name = (participant && participant.name) || (u && u.name) || null;
      // The audience is only those who played this day or one of the two before
      // (enqueueDailyDigest), so "did not play this one" means one of the two missed mails.
      const played = !!(recap && recap.roundsPlayed);
      let subject, html, textBody;
      if (played) {
        const arg = { name, dayLabel, recap, manage, playUrl, ...extras,
          // Per recipient: it is signed for THIS A&R and lands on their own results.
          resultsUrl: accountResultsUrl(base || publicBase(), r.uid),
          cardUrl: recap.grade ? gradeCardImageUrl(base || publicBase(), sessionId, r.uid, { width: GRADE_CARD_EMAIL_WIDTH }) : null };
        subject = recap.grade ? `Your A&R grade for ${dayLabel || 'the day'}: ${recap.grade}` : (bc.subject || 'A&R Daily');
        html = dailyDigestEmailHtml(arg); textBody = dailyDigestEmailText(arg);
      } else {
        const arg = { name, manage, playUrl, ...extras,
          replayUrl: (Number((await dailySchedule()).replayDays) || 0) > 0 ? `${base || publicBase()}/daily?s=${encodeURIComponent(sessionId)}&replay=1` : null };
        const playedPrev = prevDrop ? !!(await db.get(
          `SELECT 1 FROM participants pa JOIN votes v ON v.participant_id = pa.id
            WHERE pa.session_id = ? AND pa.user_id = ? AND pa.verified = 1 LIMIT 1`, [prevDrop.id, r.uid])) : false;
        if (playedPrev) { subject = DAILY_MISSED_SUBJECT; html = dailyMissedEmailHtml(arg); textBody = dailyMissedEmailText(arg); }
        else { subject = DAILY_MISSED_TWICE_SUBJECT; html = dailyMissedTwiceEmailHtml(arg); textBody = dailyMissedTwiceEmailText(arg); }
      }
      const out = await sendEmail(r.dest, subject, html, textBody, notifySendOpts(base || publicBase(), r.uid, 'digest_daily'));
      await noteEmailOutcome(r.dest, out);
      if (out.ok) { await db.run("UPDATE notify_recipients SET status = 'sent', sent_at = ?, error = NULL WHERE broadcast_id = ? AND uid = ? AND channel = ?", [now(), broadcastId, r.uid, r.channel]); sent++; }
      else { await db.run("UPDATE notify_recipients SET status = 'failed', error = ? WHERE broadcast_id = ? AND uid = ? AND channel = ?", [(out.error || 'send failed').slice(0, 200), broadcastId, r.uid, r.channel]); failed++; }
    } catch (e) {
      await db.run("UPDATE notify_recipients SET status = 'failed', error = ? WHERE broadcast_id = ? AND uid = ? AND channel = ?", [(e.message || 'error').slice(0, 200), broadcastId, r.uid, r.channel]); failed++;
    }
  }
  const remaining = Number((await db.get("SELECT COUNT(*) AS c FROM notify_recipients WHERE broadcast_id = ? AND status = 'pending'", [broadcastId])).c) || 0;
  if (!remaining) await db.run("UPDATE notify_broadcasts SET status = 'done' WHERE id = ?", [broadcastId]);
  return { sent, failed, remaining };
}

// ===== A&R DAILY — "voting is open" =====
// Queued by openAsyncDrop() inside its claim, drained by the lifecycle while the day is open.
// Nothing sealed can ride this mail: it goes out before a single rating exists, and it names
// only what the player surface already shows at the open (the count, the close, the bonus).
async function enqueueDailyOpen(session) {
  return enqueueDayBroadcast(session, 'daily_open',
    "A&R Daily — today's records are open", `A&R Daily open for ${session.drop_day || ''}`);
}

function dailyOpenEmailContent({ name, count, closesLabel, playUrl }) {
  const who = name ? dispName(name) + ', t' : 'T';
  const lead = `${who}oday's ${count ? count + ' ' : ''}${count === 1 ? 'record is' : 'records are'} open for rating.`;
  const how = 'Rate each one and predict the room average.';
  const when = closesLabel ? `Rating closes ${closesLabel}.` : '';
  const bonus = 'Rate every record before the close and your average round is added as a completion bonus.';
  return { lead, lines: [how, when, bonus].filter(Boolean), playUrl };
}
function dailyOpenEmailHtml(arg, manage) {
  const c = dailyOpenEmailContent(arg);
  return `<div style="background:#0d0b16;padding:26px 16px;font-family:'DM Sans',system-ui,sans-serif;color:#f3f0fb">
    <div style="max-width:400px;margin:0 auto;text-align:center">
      <div style="font-family:'Space Mono',monospace;font-size:12px;letter-spacing:.24em;text-transform:uppercase;color:#a9a2c9">A&amp;R Daily${arg.dayLabel ? ' · ' + escapeHtml(arg.dayLabel) : ''}</div>
      <h1 style="font-size:22px;margin:8px 0 10px">${escapeHtml(c.lead)}</h1>
      ${c.lines.map(l => `<p style="font-size:15px;line-height:1.5;color:#a9a2c9;margin:0 0 8px">${escapeHtml(l)}</p>`).join('')}
      <a href="${c.playUrl}" style="display:block;background:#4bb749;color:#0d0b16;text-decoration:none;font-weight:700;font-size:16px;padding:15px;border-radius:13px;margin-top:18px">Rate today's records</a>
      ${subscribeBlockHtml('ar')}
      <p style="font-size:13px;color:#8c84ad;margin:18px 0 0">Makin' It Magazine · A&amp;R Daily</p>
      ${manage ? notifyFooterHtml(manage) : ''}
    </div>
  </div>`;
}
function dailyOpenEmailText(arg, manage) {
  const c = dailyOpenEmailContent(arg);
  const lines = [`A&R Daily${arg.dayLabel ? ' — ' + arg.dayLabel : ''}`, '', c.lead, ...c.lines, '', `Rate today's records: ${c.playUrl}`, '', subscribeBlockText()];
  if (manage) lines.push('', notifyFooterText(manage));
  return lines.join('\n');
}

// ===== THE WEEKLY UPDATE — RETIRED 2026-10-23 =====
// The Thursday "results from Wednesday's show" mail is gone with the show (operator). Old
// 'digest_weekly' broadcasts and prefs rows stay in the tables as history; nothing reads them.

async function drainDailyOpen({ sessionId, limit = 40, deadline = null, base = null } = {}) {
  const bc = await db.get("SELECT * FROM notify_broadcasts WHERE kind = 'daily_open' AND ref_id = ?", [sessionId]);
  if (!bc) return { sent: 0, failed: 0, remaining: 0 };
  const session = await db.get('SELECT * FROM sessions WHERE id = ?', [sessionId]);
  if (!session) return { sent: 0, failed: 0, remaining: 0 };
  const root = base || publicBase();
  const count = Number((await db.get(
    "SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status IN ('voting','closed','ratified')", [sessionId])).c) || 0;
  const shared = { dayLabel: dailyDayLabel(session.drop_day, dropNoOf(session)), count,
    closesLabel: etWhenLabel(Number(session.window_closes_at), session.drop_day),
    playUrl: root + '/daily?s=' + encodeURIComponent(sessionId) };
  const rows = await db.all(
    "SELECT * FROM notify_recipients WHERE broadcast_id = ? AND status = 'pending' LIMIT ?", [bc.id, limit]);
  let sent = 0, failed = 0;
  for (const r of rows) {
    if (deadline && Date.now() > deadline) break;
    const claim = await db.run(
      "UPDATE notify_recipients SET status = 'sending' WHERE broadcast_id = ? AND uid = ? AND channel = ? AND status = 'pending'",
      [bc.id, r.uid, r.channel]);
    if (!claim.changes) continue;
    try {
      const u = await db.get('SELECT name FROM users WHERE uid = ?', [r.uid]);
      const manage = notifyManageUrl(root, r.uid);
      const arg = { ...shared, name: u && u.name };
      const out = await sendEmail(r.dest, bc.subject || 'A&R Daily', dailyOpenEmailHtml(arg, manage), dailyOpenEmailText(arg, manage),
        notifySendOpts(root, r.uid, 'daily_open'));
      await noteEmailOutcome(r.dest, out);
      if (out.ok) { await db.run("UPDATE notify_recipients SET status = 'sent', sent_at = ?, error = NULL WHERE broadcast_id = ? AND uid = ? AND channel = ?", [now(), bc.id, r.uid, r.channel]); sent++; }
      else { await db.run("UPDATE notify_recipients SET status = 'failed', error = ? WHERE broadcast_id = ? AND uid = ? AND channel = ?", [(out.error || 'send failed').slice(0, 200), bc.id, r.uid, r.channel]); failed++; }
    } catch (e) {
      await db.run("UPDATE notify_recipients SET status = 'failed', error = ? WHERE broadcast_id = ? AND uid = ? AND channel = ?", [(e.message || 'error').slice(0, 200), bc.id, r.uid, r.channel]); failed++;
    }
  }
  const remaining = Number((await db.get("SELECT COUNT(*) AS c FROM notify_recipients WHERE broadcast_id = ? AND status = 'pending'", [bc.id])).c) || 0;
  if (!remaining) await db.run("UPDATE notify_broadcasts SET status = 'done' WHERE id = ?", [bc.id]);
  return { sent, failed, remaining };
}

// ===== POST-SHOW ARTIST NOTICES =====
// Quiet hours (TCPA): artist SMS only sends 10AM-10:30PM ET. The show ends at 11PM, so a
// text queued at wrap sits pending until the next morning — /api/cron/artist-sms drains
// it. Email has no such window (inboxes are asynchronous by nature).
// The window edge is on a half hour, so the gate works in minutes-of-day, not whole hours.
const SMS_WINDOW_START_MIN = 10 * 60;      // 10:00 AM ET
const SMS_WINDOW_END_MIN = 22 * 60 + 30;   // 10:30 PM ET
const SMS_WINDOW_START_LABEL = '10 AM ET', SMS_WINDOW_END_LABEL = '10:30 PM ET';
function etHourMinute(ts = Date.now()) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
    hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date(ts));
  const num = (t) => parseInt(p.find(x => x.type === t)?.value ?? '', 10);
  // hour12:false can render midnight as "24" depending on ICU — normalize to 0-23.
  const h = num('hour'), m = num('minute');
  return { h: (Number.isFinite(h) ? h : 0) % 24, m: Number.isFinite(m) ? m : 0 };
}
function etHour(ts = Date.now()) { return etHourMinute(ts).h; }
function withinSmsWindow(ts = Date.now()) {
  const { h, m } = etHourMinute(ts);
  const mins = h * 60 + m;
  return mins >= SMS_WINDOW_START_MIN && mins < SMS_WINDOW_END_MIN;
}
// Human "when the queue next moves", for the panel's status line.
function nextSmsWindowLabel(ts = Date.now()) {
  return withinSmsWindow(ts) ? 'sending now' : `holds until ${SMS_WINDOW_START_LABEL}`;
}

// ===== ET DAY ARITHMETIC (A&R Daily) =====
// Everything above answers "what ET time is it NOW". A&R Daily needs the other direction:
// given an ET calendar day and a wall-clock hour, what epoch is that? The drop's whole
// schedule is wall clock — 12PM ET open, 12PM ET close, 3PM ET publish — and the window
// crosses the DST switch twice a year, so deriving the close as "open + 21h" would give an
// 8AM close in spring and a 10AM close in fall. Both ends resolve from wall clock instead.
//
// No tz library (package.json has none, deliberately); Intl is the only primitive.

// Minutes east of UTC for America/New_York at `ts` (always negative here). Derived by
// formatting the instant in ET, reading it back as if it were UTC, and differencing —
// which is DST-correct by construction because Intl did the work.
function etOffsetMinutes(ts) {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ts));
  const g = (t) => parseInt(p.find(x => x.type === t)?.value ?? '0', 10);
  const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second'));
  return Math.round((asUtc - Math.floor(ts / 1000) * 1000) / 60000);
}

// Epoch ms of an ET wall-clock time on an ET calendar day. 'YYYY-MM-DD' + hour (+ minute).
// Two-pass: guess with the offset at the naive instant, then re-read the offset AT that
// guess and correct. One correction is enough — offsets move by at most an hour and never
// twice within a day. THIS is what makes 12:00PM ET mean 12:00PM ET in both March and July.
function etEpoch(day, hh, mm = 0) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || '').trim());
  if (!m) return null;
  const naive = Date.UTC(+m[1], +m[2] - 1, +m[3], hh, mm, 0);
  let ts = naive - etOffsetMinutes(naive) * 60000;
  ts = naive - etOffsetMinutes(ts) * 60000;
  return ts;
}

// ET calendar-day arithmetic. Anchored at ET noon so a 23- or 25-hour DST day can never
// push the result onto the wrong date.
function etNextDay(day, n = 1) {
  const base = etEpoch(day, 12);
  if (base == null) return null;
  return chartDay(base + n * 86400000);
}

// chartDay() already renders the ET 'YYYY-MM-DD' (en-CA). Alias rather than write a second
// formatter — two of them that can disagree about what day it is would be a nasty bug.
const etDay = (ts = Date.now()) => chartDay(ts);

// Human labels, rendered SERVER-side and shipped as strings. The player surface never
// converts an epoch to ET wall clock itself: a browser in Lagos would print a different
// deadline than the one the server actually pays out on, and this is a cash-prize board.
// THE NAME OF A DAILY SET (operator, confirmed 2026-10-23): its CALCULATED publish date, the drop
// day + 2. A drop that opens on the 23rd is the 25th's set. It is worked out from drop_day, never
// read off results_at: a schedule change re-stamps results_at, and reading it is how the Oct 17
// and Oct 18 drops both came out as 10.20.26. Every place a daily set is named or dated for a
// reader goes through these two; drop_day itself stays the key everything is stored and queried by.
const DAILY_PUBLISH_OFFSET_DAYS = 2;
function dailyPublishDay(dropDay) {
  return /^\d{4}-\d{2}-\d{2}$/.test(dropDay || '') ? etNextDay(dropDay, DAILY_PUBLISH_OFFSET_DAYS) : null;
}
// A daily drop's NUMBER (052, operator 2026-10-25) is given when it opens and never changes or
// gets reused; it leads every label, with the publish date appended. A drop that has not opened
// yet (or a private one) has none, and its labels are the date alone.
function dropNoOf(s) { const n = Number(s && s.drop_no); return n > 0 ? n : null; }
function withDropNo(label, dropNo) { return dropNo && label ? `#${dropNo} · ${label}` : label; }
function dailyDayLabel(dropDay, dropNo = null) { return withDropNo(etDayLabel(dailyPublishDay(dropDay)), dropNo); }
// The internal session name: type + number + date, "Daily Drop #47 · Oct 27, 2026"; before the
// drop opens, "Daily Drop - Oct 27, 2026" (operator, 2026-10-03 / 2026-10-25).
function dailyDropName(dropDay, dropNo = null) {
  const ts = etEpoch(dailyPublishDay(dropDay), 12);
  const date = ts == null ? null : new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(ts));
  if (dropNo) return date ? `Daily Drop #${dropNo} · ${date}` : `Daily Drop #${dropNo}`;
  return date ? 'Daily Drop - ' + date : 'Daily Drop';
}
function etDayLabel(day) {
  const ts = etEpoch(day, 12);
  if (ts == null) return null;
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
    weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(ts));
}
function etClockLabel(ts) {
  if (!ts) return null;
  const s = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
    hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(Number(ts)));
  return s + ' ET';
}
// "at 12:00 PM ET tomorrow" — a complete phrase, because whether an instant is today or
// tomorrow is a question about the ET calendar and the browser must not be the one asked.
function etWhenLabel(ts, fromDay) {
  if (!ts) return null;
  const clock = etClockLabel(ts);
  const d = etDay(Number(ts));
  if (!fromDay || d === fromDay) return 'at ' + clock;
  if (d === etNextDay(fromDay)) return 'at ' + clock + ' tomorrow';
  return 'on ' + etDayLabel(d) + ' at ' + clock;
}

// ===== A&R DAILY — the async drop =====
// The daily schedule, as ET minutes-of-day. Defaults, not hardcodes: the drop builder takes
// explicit overrides so a test can run a 60-second window instead of waiting for noon.
// ===== A&R DAILY — the schedule, TUNABLE from the platform panel =====
// Defaults (the evening clock, operator 2026-10-17), as hours after the open:
//   -1  5:00 PM ET — the review site locks the day's track list and pushes it (Drupal's side)
//    0  6:00 PM ET — records open, and new A&Rs are emailed that voting is open (daily_open)
//   24  6:00 PM ET next day — rating closes and tallies. NO heads-up to artists any more
//       (operator, 2026-10-17): the artist hears from us once, with the Track Report.
//   24+ as soon as the tally finishes — both Instagram carousels render (stream_at = the close,
//       streamDays 0) and the Asana post tasks are made. Held privately: nothing is revealed.
//   36  6:00 AM ET the day after — RESULTS. The Daily Countdown POSTS (the operator's scheduled
//       job, through SocialBee) and that post IS the publish: the seal lifts on /daily and My
//       results, makinitmag gets the results callback. The Top A&Rs carousel posts at 9:00 AM.
//   45  3:00 PM ET — the EMAILS: the A&R results mail (or the missed-a-day / missed-two mail)
//       and the artists' Track Reports, `artistDelayMin` after publish. The results mail says
//       "today's records close at 6:00 PM ET — in 3 hours", which is true by construction.
//   46  4:00 PM ET — Brevo sync, so an artist's new top score is on the list the same day.
// So at 6 PM every day one drop opens and one closes, and two are in flight.
//
// WHY 6 PM (2026-10-16, from six weeks of production votes): A&Rs rate when the "voting is
// open" email lands, not at a natural hour — 46% of a day's raters start within three hours
// of the open, and the hourly peak moved with the open when it went from noon to 3 PM. The
// only time people come on their own is 7–11 PM ET, and nothing happens 11 PM–10 AM. A 3 PM
// open put the email burst in the middle of the workday (2 PM Central, noon Pacific — the
// audience is ~70% Eastern, ~20% Central) and the evening wave arrived separately. A 6 PM
// open stacks the burst on the evening window. 7 PM would collide with the Wednesday show.
//
// The stream and results are a DAY OFFSET after the close day plus an ET minute-of-day, never
// "close + 24h": the window crosses DST (see etEpoch), and a duration would drift an hour.
// The completion bonus is NOT a schedule setting any more (2026-10-31): it is the A&R's own
// average per rated round on the drop, paid at the tally — see completionBonusFor. The old
// `daily_bonus_tiers` row is ignored on read and deleted on the next panel save.
//
// Overrides live in `settings` (daily_open_min / daily_close_min / daily_stream_min /
// daily_results_min as ET minutes-of-day, daily_stream_days / daily_results_days as days after
// the close day) and are read through dailySchedule(), cached per instance for 30s. A closing time at or before the opening time means the NEXT day. Order is
// clamped: close <= stream <= results.
const DAILY_SCHEDULE_DEFAULTS = Object.freeze({
  openMin: 18 * 60, closeMin: 18 * 60,
  streamMin: 18 * 60, streamDays: 0,      // the carousels render at the close, as soon as the tally finishes
  resultsMin: 6 * 60, resultsDays: 1,     // results publish 6:00 AM the day after the close (36h) — when the countdown posts
  // Minutes after publish before the EMAILS go: the A&R results mail and the artists' Track
  // Reports both wait this long (540 = 3:00 PM after a 6:00 AM publish). The Instagram posts
  // go first, on purpose: the carousel is the reveal; the mail is the follow-up.
  artistDelayMin: 540,
  // THE ADMIN RATING WINDOW (2026-10-29, operator): minutes after the public close during
  // which a platform admin can still rate the drop, on the ordinary daily page, live on
  // stream. Nobody else can vote once the close passes, so rating on air anchors no one; the
  // admin's votes are ordinary votes (score, grade card, results mail, comments all real).
  // The tally — and the carousel render, the Asana tasks and the publish behind it — waits
  // for the window to end. 0 = off, and the day runs exactly as before.
  adminGraceMin: 0,
  // THE LIVE STREAM ON THE CLOSE NIGHT (operator, 2026-11-22, "a stronger sell"): the ET time
  // of day the operator goes live to score the just-closed drop inside the admin window. null =
  // no stream and nothing is announced. When set, the PUBLIC close queues an artist heads-up
  // ("reviewed live tonight at <time>"), the live call says the final result is on the stream,
  // and the Track Report says the record was scored live. Rendered live on the close day when
  // the time is after the close, else the next day.
  liveMin: null,
  // REPLAY THE DAY (053): how many days back from today an A&R may replay a published drop's
  // unrated records for practice (no points). 0 = off for A&Rs; platform admins are never capped.
  replayDays: 7,
});
const DAILY_SCHEDULE_KEYS = ['daily_open_min', 'daily_close_min', 'daily_stream_min', 'daily_stream_days',
  'daily_results_min', 'daily_results_days', 'daily_bonus_tiers', 'daily_artist_delay_min', 'daily_admin_grace_min',
  'daily_replay_days', 'daily_live_min'];
const DAILY_REPLAY_MAX_DAYS = 365;
const DAILY_ADMIN_GRACE_MAX_MIN = 12 * 60;

// Validate + normalize a schedule. Throws a readable message; returns { cfg, windowHours }.
// null/undefined input means "back to the defaults".
function parseDailySchedule(inp) {
  const D = DAILY_SCHEDULE_DEFAULTS;
  if (inp == null) return { cfg: null, windowHours: null };
  const min = (v, name) => {
    const n = Number(v == null || v === '' ? NaN : v);
    if (!Number.isInteger(n) || n < 0 || n > 1439) throw new Error(`${name} must be a time of day (0–1439 minutes)`);
    return n;
  };
  const days = (v, name) => {
    const n = Number(v == null || v === '' ? NaN : v);
    if (!Number.isInteger(n) || n < 0 || n > 3) throw new Error(`${name} must be 0–3 days after the close`);
    return n;
  };
  const cfg = {
    openMin: min(inp.openMin ?? D.openMin, 'openMin'),
    closeMin: min(inp.closeMin ?? D.closeMin, 'closeMin'),
    streamMin: min(inp.streamMin ?? D.streamMin, 'streamMin'),
    streamDays: days(inp.streamDays ?? D.streamDays, 'streamDays'),
    resultsMin: min(inp.resultsMin ?? D.resultsMin, 'resultsMin'),
    resultsDays: days(inp.resultsDays ?? D.resultsDays, 'resultsDays'),
  };
  if (cfg.resultsDays * 1440 + cfg.resultsMin < cfg.streamDays * 1440 + cfg.streamMin) {
    throw new Error('Results cannot publish before the livestream');
  }
  const windowHours = ((cfg.closeMin > cfg.openMin ? cfg.closeMin : cfg.closeMin + 1440) - cfg.openMin) / 60;
  if (windowHours < 1) throw new Error('The window must be at least one hour');
  // `tiers` / `finalPoints` from an older panel are accepted and ignored: the bonus is no
  // longer a setting (see completionBonusFor).
  const delay = Number(inp.artistDelayMin ?? D.artistDelayMin);
  if (!Number.isInteger(delay) || delay < 0 || delay > 24 * 60) throw new Error('The artist report hold must be whole minutes, 0–1440');
  cfg.artistDelayMin = delay;
  const grace = Number(inp.adminGraceMin ?? D.adminGraceMin);
  if (!Number.isInteger(grace) || grace < 0 || grace > DAILY_ADMIN_GRACE_MAX_MIN) throw new Error(`The admin rating window must be whole minutes, 0–${DAILY_ADMIN_GRACE_MAX_MIN}`);
  // The window must end before the results publish: the tally waits for it, and a publish
  // with nothing tallied would reveal a day that has no scores.
  const closeAbs = cfg.closeMin > cfg.openMin ? cfg.closeMin : cfg.closeMin + 1440;
  const resultsAbs = (cfg.closeMin > cfg.openMin ? 0 : 1440) + cfg.resultsDays * 1440 + cfg.resultsMin;
  if (grace > 0 && closeAbs + grace >= resultsAbs) throw new Error('The admin rating window must end before the results publish');
  cfg.adminGraceMin = grace;
  const liveRaw = inp.liveMin ?? D.liveMin;
  cfg.liveMin = liveRaw == null || liveRaw === '' ? null : min(liveRaw, 'liveMin');
  const replay = Number(inp.replayDays ?? D.replayDays);
  if (!Number.isInteger(replay) || replay < 0 || replay > DAILY_REPLAY_MAX_DAYS) throw new Error(`The replay window must be whole days, 0–${DAILY_REPLAY_MAX_DAYS}`);
  cfg.replayDays = replay;
  return { cfg, windowHours };
}

// When the tally may run for a day: the public close plus the admin rating window.
function dropGraceEndAt(session, sched = DAILY_SCHEDULE_DEFAULTS) {
  const closes = Number(session && session.window_closes_at) || 0;
  return closes + (Number(sched.adminGraceMin) || 0) * 60000;
}

// When the operator goes live to score a drop that closed at `closesAt`: the schedule's live
// time on the close day, or the next day when that time is already past the close. null when
// no stream time is set.
function liveAtAfterClose(closesAt, sched = DAILY_SCHEDULE_DEFAULTS) {
  if (closesAt == null || sched.liveMin == null) return null;
  const closeDay = etDay(Number(closesAt));
  const hm = [Math.floor(sched.liveMin / 60), sched.liveMin % 60];
  let at = etEpoch(closeDay, ...hm);
  if (at < Number(closesAt)) at = etEpoch(etNextDay(closeDay), ...hm);
  return at;
}
function dropLiveAt(session, sched = DAILY_SCHEDULE_DEFAULTS) {
  const closes = Number(session && session.window_closes_at) || null;
  return closes ? liveAtAfterClose(closes, sched) : null;
}
// A clock label that is safe inside a GSM-7 text: Intl pads "9:00 PM" with a narrow no-break
// space on newer ICUs, which would turn the whole message UCS-2.
function etClockPlain(ts) { return String(etClockLabel(ts) || '').replace(/[\u202f\u00a0]/g, ' '); }

let _dailySched = { at: 0, cfg: null };
async function dailySchedule() {
  if (_dailySched.cfg && Date.now() - _dailySched.at < 30000) return _dailySched.cfg;
  const D = DAILY_SCHEDULE_DEFAULTS;
  let cfg = { ...D };
  try {
    const rows = await db.all(`SELECT k, v FROM settings WHERE k IN (${DAILY_SCHEDULE_KEYS.map(() => '?').join(',')})`, DAILY_SCHEDULE_KEYS);
    const m = Object.fromEntries(rows.map(r => [r.k, r.v]));
    const parsed = parseDailySchedule({ openMin: m.daily_open_min ?? D.openMin, closeMin: m.daily_close_min ?? D.closeMin,
      streamMin: m.daily_stream_min ?? D.streamMin, streamDays: m.daily_stream_days ?? D.streamDays,
      resultsMin: m.daily_results_min ?? D.resultsMin, resultsDays: m.daily_results_days ?? D.resultsDays,
      artistDelayMin: m.daily_artist_delay_min ?? D.artistDelayMin,
      adminGraceMin: m.daily_admin_grace_min ?? D.adminGraceMin,
      replayDays: m.daily_replay_days ?? D.replayDays,
      liveMin: m.daily_live_min ?? D.liveMin });
    if (parsed.cfg) cfg = parsed.cfg;
  } catch (e) { console.error('[daily] schedule setting unreadable, using defaults:', e.message); }
  _dailySched = { at: Date.now(), cfg };
  return cfg;
}

// The stream and results epochs for a day that closed at `closesAt`, under a schedule.
// Split out because a day already past its close keeps the close it had (the panel save and
// the lifecycle both re-derive only what comes after it).
function dropAfterClose(closesAt, sched = DAILY_SCHEDULE_DEFAULTS) {
  if (closesAt == null) return { streamAt: null, resultsAt: null };
  const closeDay = etDay(Number(closesAt));
  const hm = (n) => [Math.floor(n / 60), n % 60];
  let streamAt = etEpoch(etNextDay(closeDay, sched.streamDays ?? 0), ...hm(sched.streamMin ?? sched.closeMin));
  let resultsAt = etEpoch(etNextDay(closeDay, sched.resultsDays ?? 0), ...hm(sched.resultsMin));
  if (streamAt < closesAt) streamAt = closesAt;
  if (resultsAt < streamAt) resultsAt = streamAt;
  return { streamAt, resultsAt };
}

// A day's window under a schedule: opens on `day`, closes the same day when the close is
// later than the open and the NEXT day otherwise; the stream and the results follow the close
// by whole days, never before it.
function dropWindowFor(day, sched = DAILY_SCHEDULE_DEFAULTS) {
  const hm = (n) => [Math.floor(n / 60), n % 60];
  const closeDay = sched.closeMin > sched.openMin ? day : etNextDay(day);
  const opensAt = etEpoch(day, ...hm(sched.openMin));
  const closesAt = etEpoch(closeDay, ...hm(sched.closeMin));
  return { opensAt, closesAt, ...dropAfterClose(closesAt, sched) };
}

// A day's livestream epoch: the stored column, else derived (a day created before 041).
function dropStreamAt(session, sched = DAILY_SCHEDULE_DEFAULTS) {
  if (session && session.stream_at != null) return Number(session.stream_at);
  const closes = Number(session && session.window_closes_at) || null;
  if (closes) return dropAfterClose(closes, sched).streamAt;
  return session && session.drop_day ? dropWindowFor(session.drop_day, sched).streamAt : null;
}

// What the platform panel shows: the schedule plus human labels for a sample day.
function dailyScheduleView(sched) {
  const day = etDay();
  const w = dropWindowFor(day, sched);
  const windowHours = ((sched.closeMin > sched.openMin ? sched.closeMin : sched.closeMin + 1440) - sched.openMin) / 60;
  const after = (t) => { const n = Math.round((etEpoch(etDay(t), 12) - etEpoch(day, 12)) / 86400000);
    return n === 0 ? '' : n === 1 ? ' next day' : ` ${n} days later`; };
  const lab = (t) => etClockLabel(t) + after(t);
  const hrs = (t) => Math.round((t - w.opensAt) / 360000) / 10;
  return { ...sched, windowHours, defaults: DAILY_SCHEDULE_DEFAULTS,
    opensLabel: lab(w.opensAt), closesLabel: lab(w.closesAt), streamLabel: lab(w.streamAt), resultsLabel: lab(w.resultsAt),
    lockLabel: etClockLabel(w.opensAt - 3600000),
    tallyLabel: lab(w.closesAt + (sched.adminGraceMin || 0) * 60000),
    liveLabel: sched.liveMin == null ? null : lab(liveAtAfterClose(w.closesAt, sched)),
    streamHours: hrs(w.streamAt), resultsHours: hrs(w.resultsAt),
    bonusRule: 'Finish every record before the close: the bonus is the A&R\'s own average points per round on the drop.' };
}
// A day is 4 random free records plus UP TO 12 paid, so its size is VARIABLE (4-16) and only
// reaches 16 when the paid queue is full or backlogged. This is a sanity ceiling on a bad
// push, not the expected count — nothing may treat 16 as given.
const DROP_MAX_SONGS = 24;
// Only guards a 1-2 record day (a mis-push, or a dry free pool) from paying a full completion
// bonus. Deliberately NOT near the typical day size: a floor of 8 would silently withhold the
// bonus on exactly the thin days when the pool needs the participation most.
const ASYNC_MIN_FOR_BONUS = 3;

const isAsync = (s) => !!s && s.mode === 'async';

// THE session state model (operator, 2026-10-15): Upcoming → Live (voting) → Closed (no more
// voting, results sealed) → Published (results public), plus Archived. DERIVED, never stored:
// `status` and `async_state` each carry half of it and both stay as they are — `status =
// 'completed'` is what lets /daily reveal averages, and `async_state` is the cron's claim
// token — so a third stored field could only drift from them. A live show has no Closed step
// in practice (each round reveals at its own ratify), so it goes Live → Published.
function sessionPhase(s) {
  if (!s) return null;
  if (s.status === 'archived') return 'archived';
  if (s.status === 'completed' || s.async_state === 'published') return 'published';
  if (isAsync(s)) {
    if (s.async_state === 'closing' || s.async_state === 'ratified') return 'closed';
    if (s.async_state === 'open') return 'live';
    return 'upcoming';
  }
  return s.status === 'live' ? 'live' : 'upcoming';
}

// A&R Daily has no per-round host controls. The day's records open together, close together
// and ratify together, on the clock — so every one of open / reopen / start-voting / unopen /
// close / extend / ratify would act on ONE arbitrary record of a day that has many open at
// once. Two of them are worse than merely wrong: per-round /ratify fires a series-board
// recompute AND an Ably publish per call (the exact cost the batched tally exists to avoid),
// and /extend would move one record's clock while the session window governs the rest.
// Returns true when it has already answered the request.
function refuseOnDrop(res, session) {
  if (!isAsync(session)) return false;
  bad(res, 'A&R Daily runs on the clock — records are not opened, closed or tallied one at a time', 409);
  return true;
}

// LEGACY (flat rule, drops that opened before 2026-10-31 — see completionBonusMode).
// The completion-bonus tier, anchored to the DROP DAY's absolute epochs. NOT minutes-of-day:
// the window crosses midnight, so an A&R who finishes at 2:00 AM is 120 minutes into the ET
// clock and a minutes-of-day comparison would read that as "before 3PM" and pay 100 instead
// of 25. Callers pass the A&R's LAST VOTE time, not now() — see maybeAwardCompletionBonus.
// Steps are HOURS AFTER THE OPEN (see DAILY_SCHEDULE_DEFAULTS), anchored to the day's own
// window_opens_at, so they move with the schedule and never depend on the ET clock.
function completionBonusPoints(session, ts, sched = LEGACY_FLAT_BONUS) {
  let opens = Number(session && session.window_opens_at) || null;
  const D = DAILY_SCHEDULE_DEFAULTS;
  if (!opens && session && session.drop_day) opens = etEpoch(session.drop_day, Math.floor(D.openMin / 60), D.openMin % 60);
  if (!opens) return sched.finalPoints;
  for (const t of sched.tiers) if (ts < opens + t.hours * 3600000) return t.points;
  return sched.finalPoints;   // any time before the close; the close itself is the vote guard's job
}

// The play link IS the product on an async day — the A&R listens here, not on a stream.
// Same http(s)-only discipline as cleanUrl (a javascript: value is XSS wherever it renders),
// but deliberately NOT host-allowlisted: the operator will use a CDN mp3 one day and a
// Spotify link the next, and an allowlist would reject tomorrow's host as broken.
const cleanPlayUrl = (u) => cleanUrl(u);

// A deterministic running order per A&R, so no two people walk the day's records in the same
// sequence — but the SAME person always gets the SAME order, on any device, forever. Pure
// function of (seedKey, sessionId): nothing is stored, so resume is free and there is no
// cursor to go stale when a round is deleted or a second tab votes.
//
// Why it matters beyond novelty: with a fixed order, drop-off concentrates on whatever sits
// at the end of the list, so the last record of the day would draw a fraction of the first's
// votes every single day. Shuffling per A&R spreads that evenly.
//
// SHA-256 in counter mode rather than a seeded PRNG: an LCG or xorshift is a promise about a
// specific implementation, and this order has to survive Node upgrades. SHA-256 is a spec.
// Rejection sampling keeps the shuffle unbiased (a bare `% bound` is not).
// Validate + normalize one song from the daily push. Returns { rec } or { err }.
// ALL-OR-NOTHING at the caller: the operator approved a specific set in Drupal and is looking
// at that page, so a red error they can act on beats silently creating a short day that nobody
// notices until noon.
function normalizeDropSong(raw, i) {
  const clip = (s, n) => (s == null ? '' : String(s)).trim().slice(0, n);
  const title = clip(raw && raw.title, 200);
  if (!title) return { err: { index: i, field: 'title', reason: 'required' } };
  // A record with no play link is unratable for the whole window — and a day of them is a
  // dead day. This is the one field that is fatal beyond the title.
  const playUrl = cleanPlayUrl(raw.playUrl || raw.play_url);
  if (!playUrl) return { err: { index: i, field: 'playUrl', reason: 'required, must be http(s)' } };
  return { rec: {
    ref: clip(raw.ref, 100) || null,
    url: cleanUrl(raw.url),
    title,
    artist: clip(raw.artist, 200),
    instagram: clip((raw.instagram || '').toString().replace(/^@+/, ''), 60) || null,
    profileUrl: cleanUrl(raw.profileUrl || raw.profile_url),
    // Unusable contact nulls out and is NOT fatal — matches /api/ingest/submission. The
    // artist just doesn't get a report; the caller surfaces it as a warning so Drupal can flag it.
    email: cleanArtistEmail(raw.email),
    phone: cleanArtistPhone(raw.phone),
    note: clip(raw.note ?? raw.ask, 500) || null,
    playUrl,
    scoutUid: clip(raw.scout && raw.scout.uid, 60) || null,
    scoutEmail: cleanArtistEmail(raw.scout && raw.scout.email),
    // A REFERENCE TRACK: a known record dropped in for A&Rs to rate. Fully votable and
    // scored; excluded from every chart, the Top 8 card and the artist report queue. Set
    // from the console only — Drupal pushes submissions, and a submission is never one.
    isReference: raw.isReference === true || raw.isReference === 1 ? 1 : 0,
    // SUPPORT LEVEL: what the artist paid, in dollars on the wire ("amount": 25 / "25.50" /
    // "$25"), cents in the column. 0 is a free submission; absent or unusable is NULL, which
    // the console prints as "—" rather than pretending to know. Unusable is a warning at the
    // caller, not a rejection — a mistyped amount must not kill the whole day.
    supportCents: cleanSupportCents(raw.amount),
    // THE THREE FORM ANSWERS (056, operator 2026-11-26). Song info for the A&R plus the HOT 100
    // opt-out. An older site omits the keys; that reads exactly like "before the question
    // existed": '' / '' / on the HOT 100. See songStageOf / usesAiOf / hot100Of.
    stage: songStageOf(raw.stage),
    usesAi: usesAiOf(raw.usesAi ?? raw.uses_ai),
    hot100: hot100Of(raw.hot100),
    // INDIE vs INDUSTRY (057). 'industry' only when the console says so (a Spotify fast-add of
    // a known record); every push from the review site is a submission, so ''.
    side: artistSideOf(raw.side ?? raw.artistSide),
    coverUrl: cleanUrl(raw.coverUrl || raw.cover_url),
  } };
}

// The Instagram handle last used for an artist (Spotify carries none), so a known artist's
// handle is typed once. Matched case-blind on the full credit, then the first artist. Admin-
// triggered only (the Spotify lookup): a scan of rounds is fine on a button, never on a poll.
async function rememberedInstagram(track) {
  const names = [...new Set([track.artist, track.primaryArtist].map(x => String(x || '').trim().toLowerCase()).filter(Boolean))];
  if (!names.length) return { instagram: null };
  const row = await db.get(
    `SELECT artist_instagram, song_artist, created_at FROM rounds
      WHERE LOWER(song_artist) IN (${names.map(() => '?').join(',')}) AND COALESCE(artist_instagram, '') <> ''
      ORDER BY created_at DESC LIMIT 1`, names);
  const ig = row ? igClean(row.artist_instagram) : null;
  return ig ? { instagram: ig, instagramFrom: { artist: row.song_artist, at: Number(row.created_at) || null } } : { instagram: null };
}

// The weekly Indie vs Industry Top 8, off weeklyReportData's ranking. date = "MM.DD–MM.DD".
function indieTop8Data(data) {
  const rows = (data.songs || []).slice(0, 8).map((r, i) => ({ rank: i + 1, title: r.title, artist: r.artist, handle: r.ig || null,
    side: r.side === 'industry' ? 'industry' : 'indie' }));
  const md = (day) => { const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(day || ''); return m ? `${m[1]}.${m[2]}` : ''; };
  const start = data.week && data.week.start;
  const date = start ? `${md(start)}–${md(etNextDay(start, 6))}` : '';
  const industry = rows.filter(r => r.side === 'industry').length;
  return { date, rows, counts: { indie: rows.length - industry, industry } };
}
// Caption per the caption rules: the keyword in plain words on the first line, a comment
// keyword instead of a link, @handles for the 8 (under Instagram's 10-mention limit), no
// topic hashtags. Rank only.
function indieTop8Caption(d) {
  const { indie, industry } = d.counts;
  const lines = [
    `Indie vs Industry: the Top 8 records of the week, rated blind by the Makin’ It A&R Team.`,
    `${indie} independent ${indie === 1 ? 'artist' : 'artists'} and ${industry} industry ${industry === 1 ? 'record' : 'records'} made this week’s Top 8 (${d.date}).`,
    '',
    ...d.rows.map(r => `${r.rank}. ${r.title}${r.artist ? ', ' + r.artist : ''}${r.handle ? ' @' + r.handle : ''} · ${r.side === 'industry' ? 'Industry' : 'Indie'}`),
    '',
    'Independent artists: Comment #REVIEW to submit your music for a free review by the A&R Team.',
  ];
  return lines.join('\n');
}

// The two sides of a daily drop (057). '' is independent (and every row from before the
// column); 'industry' is a known record from an established artist. Rated BLIND: the side
// never reaches a player while the drop is open.
function artistSideOf(v) {
  const s = (v == null ? '' : String(v)).trim().toLowerCase();
  return s === 'industry' || s === 'established' ? 'industry' : '';
}
const isIndustry = (r) => String((r && r.artist_side) || '') === 'industry';
// SQL: a record whose ARTIST we may contact (Track Report, heads-up, live call, Brevo, leads).
// A reference/off-charts record and an industry record are both out: neither artist submitted.
const ARTIST_REACHABLE_SQL = (a) =>
  `COALESCE(${a}.is_reference, 0) = 0 AND COALESCE(${a}.artist_side, '') <> 'industry'`;

// The submit form's answers, normalized. Anything unrecognized reads as unanswered ('')
// rather than failing the day — the caller warns so Drupal can see it.
const SONG_STAGES = ['released', 'done', 'wip'];
function songStageOf(v) {
  const s = (v == null ? '' : String(v)).trim().toLowerCase();
  return SONG_STAGES.includes(s) ? s : '';
}
function usesAiOf(v) {
  if (v === true) return 'yes';
  if (v === false) return 'no';
  const s = (v == null ? '' : String(v)).trim().toLowerCase();
  return s === 'yes' || s === 'no' ? s : '';
}
// ONLY an explicit "no" takes a song off the HOT 100. Missing, null or anything else is on:
// entries from before the question arrive as true, and an older site sends no key at all.
function hot100Of(v) {
  if (v === false || v === 0) return 0;
  const s = (v == null ? '' : String(v)).trim().toLowerCase();
  return s === 'false' || s === '0' || s === 'no' ? 0 : 1;
}
// The A&R-facing labels (operator's wording). '' shows nothing.
const SONG_STAGE_LABELS = { released: 'Released', done: 'Done, not released yet', wip: 'Still working on it' };
const USES_AI_LABELS = { yes: 'Uses AI', no: 'No AI' };

// A drop MUST be tagged into a series or its points never reach the $500 board — the whole
// unification premise, failing silently. Explicit -> the active series -> refuse. One rule,
// shared by the batch push and the hand-built queue, so they can never disagree about what
// a valid day is.
async function resolveDropSeries(explicitId) {
  const want = (explicitId || '').toString().trim() || null;
  if (want) {
    const ser = await db.get('SELECT id FROM series WHERE id = ?', [want]);
    return ser ? { seriesId: ser.id } : { error: 'Unknown seriesId' };
  }
  const active = await db.get("SELECT id FROM series WHERE status = 'active' ORDER BY created_at DESC LIMIT 1", []);
  if (active) return { seriesId: active.id };
  return { error: 'No active series — a drop with no series tag earns nothing on the board', status: 409 };
}

// Stage a day. ONE IMPLEMENTATION, TWO CALLERS — the advanceRoom discipline, again.
// Drupal pushes the approved set over /api/ingest/daily with its own secret; the operator
// stages one by hand over /api/admin/daily/drop when Drupal is down, when a day needs
// rebuilding, or to try the whole thing on a preview deployment. Identical validation and
// identical idempotency both ways: a hand-staged day must not be able to do anything the
// pushed one cannot, or the two paths start disagreeing about what a valid day is.
//
// Callers do their own auth and then hand the parsed body straight here.
async function stageDailyDrop(res, body) {
  const day = (body.day || etDay()).toString().trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return bad(res, 'day must be YYYY-MM-DD');
  // ±2 days of ET today: catches a typo that would otherwise create a drop in 2027 and sit
  // invisible until it opened.
  const dayTs = etEpoch(day, 12);
  if (dayTs == null || Math.abs(dayTs - now()) > 3 * 86400000) return bad(res, 'day is too far from today');

  const songs = Array.isArray(body.songs) ? body.songs : null;
  if (!songs || !songs.length) return bad(res, 'songs[] required');
  if (songs.length > DROP_MAX_SONGS) return bad(res, `too many songs (max ${DROP_MAX_SONGS})`);

  // ALL-OR-NOTHING. A silently-short day is worse than an error the operator can act on.
  const recs = [], rejected = [], warnings = [], seenRef = new Set(), seenSong = new Map();
  songs.forEach((raw, i) => {
    const { rec, err } = normalizeDropSong(raw, i);
    if (err) return rejected.push(err);
    if (rec.ref && seenRef.has(rec.ref)) return rejected.push({ index: i, field: 'ref', reason: 'duplicate in batch' });
    if (rec.ref) seenRef.add(rec.ref);
    // THE SAME SONG TWICE is a different mistake from the same ref twice, and the one that
    // actually happened (2026-09-11): a free submission and a paid one of the same record,
    // two refs, titles differing by a colon versus a dash. Both were rated, both were
    // reported to the artist, and the day carried 7 songs in 8 slots. Matched the way the
    // charts match a replay — case and punctuation stripped — and rejected like a
    // duplicate ref: this is the approval screen's mistake to fix, not one to half-stage.
    const key = dropSongKey(rec);
    if (seenSong.has(key)) return rejected.push({ index: i, field: 'title', reason: `same song as index ${seenSong.get(key)}` });
    seenSong.set(key, i);
    if (raw.email && !rec.email) warnings.push({ index: i, field: 'email', reason: 'unusable' });
    if (raw.phone && !rec.phone) warnings.push({ index: i, field: 'phone', reason: 'unusable' });
    if (raw.amount != null && String(raw.amount).trim() !== '' && rec.supportCents == null) {
      warnings.push({ index: i, field: 'amount', reason: 'unusable' });
    }
    if (raw.stage != null && String(raw.stage).trim() !== '' && !rec.stage) warnings.push({ index: i, field: 'stage', reason: 'unrecognized' });
    const ai = raw.usesAi ?? raw.uses_ai;
    if (ai != null && String(ai).trim() !== '' && !rec.usesAi) warnings.push({ index: i, field: 'usesAi', reason: 'unrecognized' });
    recs.push(rec);
  });
  if (rejected.length) return send(res, 400, { error: 'Batch rejected', rejected });

  // Link each scout's Makin' It identity to their A&R Team account while we still have the
  // email. Best-effort and non-fatal: scout_drupal_uid is stored on the round REGARDLESS,
  // because Drupal's own ambassador and promo reporting reads it and must not depend on us
  // having resolved the person. An unlinked scout simply earns no points yet.
  for (const r of recs) {
    if (r.scoutUid) { try { await linkScout(r.scoutUid, r.scoutEmail); } catch (e) { console.error('[scout] link failed:', e.message); } }
  }

  const ser = await resolveDropSeries(body.seriesId);
  if (ser.error) return bad(res, ser.error, ser.status || 400);
  const seriesId = ser.seriesId;

  const existing = await db.get('SELECT * FROM sessions WHERE drop_day = ? AND deleted_at IS NULL', [day]);
  if (existing) {
    const voted = (await db.get(
      'SELECT COUNT(*) AS c FROM votes v JOIN rounds r ON r.id = v.round_id WHERE r.session_id = ?', [existing.id])).c;
    const started = existing.status !== 'upcoming' || (existing.async_state && existing.async_state !== 'scheduled');
    if (Number(voted) > 0 || started) {
      return send(res, 409, { error: "Today's drop is already in play", sessionId: existing.id, votes: Number(voted) });
    }
    // Cold and unplayed: replace the record set in place (newest push wins, the same rule
    // 031/032 apply to a single staged record — here applied to the batch).
    await db.tx(async (tx) => {
      // Hand-added records survive a re-push: reference/off-charts ones and industry ones (057) —
      // the review site pushes submissions only and knows nothing of either.
      await tx.run("DELETE FROM rounds WHERE session_id = ? AND COALESCE(is_reference, 0) = 0 AND COALESCE(artist_side, '') <> 'industry'", [existing.id]);
      let i = 0;
      for (const s of recs) {
        i++;
        await tx.run(
          `INSERT INTO rounds (id, session_id, idx, queue_pos, poll_type, song_title, song_artist, song_note,
             giveaway, artist_email, artist_phone, artist_note, play_url, artist_instagram,
             artist_profile_url, ingest_ref, ingest_url, scout_drupal_uid, is_reference, support_cents, song_stage, uses_ai, hot100, artist_side, cover_url, status, opens_at, closes_at, created_at)
           VALUES (?,?,?,?, 'rating', ?,?,?, '', ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'pending', ?,?,?)`,
          [id(9), existing.id, i, i, s.title, s.artist || '', s.instagram ? ('IG: @' + s.instagram) : '',
           s.email, s.phone, s.note, s.playUrl, s.instagram, s.profileUrl, s.ref, s.url, s.scoutUid, s.isReference || 0, s.supportCents,
           s.stage || '', s.usesAi || '', s.hot100 === 0 ? 0 : 1, s.side || '', s.coverUrl || null,
           existing.window_opens_at, existing.window_closes_at, now()]);
      }
      const kept = await tx.all(
        "SELECT id FROM rounds WHERE session_id = ? AND (COALESCE(is_reference,0) = 1 OR COALESCE(artist_side,'') = 'industry') ORDER BY idx ASC", [existing.id]);
      let k = recs.length;
      for (const r of kept) { k++; await tx.run('UPDATE rounds SET idx = ?, queue_pos = ? WHERE id = ?', [k, k, r.id]); }
      if (seriesId && !existing.series_id) await tx.run('UPDATE sessions SET series_id = ? WHERE id = ?', [seriesId, existing.id]);
    });
    // Echo titles only — never the emails or phones back out (they came in over this wire,
    // that doesn't make them safe to reflect).
    await logDropEvent(existing.id, 'received', { detail: `${recs.length} records pushed again (replaced the day)` });
    return send(res, 200, { ok: true, replaced: true, sessionId: existing.id, day,
      rounds: recs.length, seriesId: seriesId || existing.series_id || null, warnings,
      records: dropRecordLinks(day, recs) });
  }

  let out;
  try {
    out = await createAsyncDrop({ day, name: body.name, seriesId, songs: recs,
      opensAt: body.opensAt, closesAt: body.closesAt, resultsAt: body.resultsAt, streamAt: body.streamAt });
  } catch (e) {
    // The partial unique index on drop_day is the REAL guard: two simultaneous pushes race
    // on the constraint, not on the SELECT above, and the loser lands here.
    if (/unique|duplicate/i.test(e.message || '')) {
      return send(res, 409, { error: "A drop already exists for that day" });
    }
    throw e;
  }
  await logDropEvent(out.sessionId, 'received', { detail: `${recs.length} records pushed` });
  return send(res, 200, { ok: true, replaced: false, ...out, seriesId, warnings,
    records: dropRecordLinks(day, recs) });
}

// One { ref, resultsUrl } per pushed record that carries a ref, in batch order.
function dropRecordLinks(day, recs) {
  return recs.filter(r => r.ref).map(r => ({ ref: r.ref, resultsUrl: recordResultsUrl(day, r.ref) }));
}

// Build one day of A&R Daily from the approved batch Drupal pushes.
//
// The day is VARIABLE in size — 4 random free records plus up to 12 paid — so nothing here
// assumes 16. idx is assigned AT INSERT (1..n) from the batch order, unlike a live show where
// advanceRoom() assigns it at open: with every record opening at once there is no "open time"
// to number from, and the per-A&R shuffle is a read-time concern that never touches idx.
//
// Rounds are created 'pending'; the lifecycle cron flips them all to 'voting' in one statement
// at the open. Ingest stays dumb and the open stays atomic.
async function createAsyncDrop({ day, name, seriesId, songs, opensAt, closesAt, resultsAt, streamAt }) {
  const sched = await dailySchedule();
  const dflt = dropWindowFor(day, sched);
  const wo = opensAt != null ? Number(opensAt) : dflt.opensAt;
  const wc = closesAt != null ? Number(closesAt) : dflt.closesAt;
  const after = dropAfterClose(wc, sched);
  const rp = resultsAt != null ? Number(resultsAt) : after.resultsAt;
  // An explicit results time with no stream time (a test, a hand-timed day) streams at the
  // close, so the graphics step can never land after the publish it feeds.
  let sa = streamAt != null ? Number(streamAt) : (resultsAt != null ? wc : after.streamAt);
  if (sa > rp) sa = rp;
  const sid = id(9), ts = now();
  await db.tx(async (tx) => {
    await tx.run(
      `INSERT INTO sessions (id, name, admin_token, owner_uid, status, mode, drop_day, async_state,
         window_opens_at, window_closes_at, results_at, stream_at, scheduled_at, default_minutes, poll_type,
         series_id, ingest_auto, created_at)
       VALUES (?,?,?,?, 'upcoming', 'async', ?, 'scheduled', ?,?,?,?,?, 5, 'rating', ?, 0, ?)`,
      // owner_uid NULL is deliberate: canAdminSession then admits only a platform admin, and
      // this batch carries every artist's email and phone. Same reasoning that tightened
      // /api/admin/ingest/latest.
      [sid, name || dailyDropName(day), id(12), null, day, wo, wc, rp, sa, wo, seriesId || null, ts]);
    let i = 0;
    for (const s of songs) {
      i++;
      await tx.run(
        `INSERT INTO rounds (id, session_id, idx, queue_pos, poll_type, song_title, song_artist, song_note,
           giveaway, artist_email, artist_phone, artist_note, play_url, artist_instagram,
           artist_profile_url, ingest_ref, ingest_url, scout_drupal_uid, is_reference, support_cents, song_stage, uses_ai, hot100, artist_side, cover_url, status, opens_at, closes_at, created_at)
         VALUES (?,?,?,?, 'rating', ?,?,?, '', ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'pending', ?,?,?)`,
        [id(9), sid, i, i, s.title, s.artist || '', s.instagram ? ('IG: @' + s.instagram) : '',
         s.email, s.phone, s.note, s.playUrl, s.instagram, s.profileUrl, s.ref, s.url, s.scoutUid, s.isReference || 0, s.supportCents,
           s.stage || '', s.usesAi || '', s.hot100 === 0 ? 0 : 1, s.side || '', s.coverUrl || null, wo, wc, ts]);
    }
  });
  return { sessionId: sid, day, rounds: songs.length, opensAt: wo, closesAt: wc, streamAt: sa, resultsAt: rp };
}

// Append one record to a day that has not opened yet. Deliberately the SAME insert as
// createAsyncDrop's loop — if the two ever drift, a hand-built day and a pushed one stop
// being the same kind of thing.
//
// idx is MAX+1 rather than a count, so deleting a record and adding another cannot hand out
// a number that is already on the day.
// One key for "the same song": title + artist, case and punctuation stripped — chartKey,
// so a duplicate is caught by exactly the rule the charts would later use to merge it.
const dropSongKey = (s) => chartKey(s.title) + '|' + chartKey(s.artist);

async function addDropRound(session, s) {
  const ts = now();
  const onDay = await db.all('SELECT idx, song_title, song_artist FROM rounds WHERE session_id = ?', [session.id]);
  const twin = onDay.find(r => dropSongKey({ title: r.song_title, artist: r.song_artist }) === dropSongKey(s));
  if (twin) {
    return { ok: false, error: `That song is already on this day as record ${twin.idx}`, duplicateOf: Number(twin.idx), rounds: onDay.length };
  }
  const top = await db.get('SELECT COALESCE(MAX(idx), 0) AS n FROM rounds WHERE session_id = ?', [session.id]);
  const idx = Number(top.n) + 1;
  if (idx > DROP_MAX_SONGS) {
    return { ok: false, error: `A day holds at most ${DROP_MAX_SONGS} records`, rounds: idx - 1 };
  }
  const rid = id(9);
  await db.run(
    `INSERT INTO rounds (id, session_id, idx, queue_pos, poll_type, song_title, song_artist, song_note,
       giveaway, artist_email, artist_phone, artist_note, play_url, artist_instagram,
       artist_profile_url, ingest_ref, ingest_url, scout_drupal_uid, is_reference, support_cents, song_stage, uses_ai, hot100, artist_side, cover_url, status, opens_at, closes_at, created_at)
     VALUES (?,?,?,?, 'rating', ?,?,?, '', ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'pending', ?,?,?)`,
    [rid, session.id, idx, idx, s.title, s.artist || '', s.instagram ? ('IG: @' + s.instagram) : '',
     s.email, s.phone, s.note, s.playUrl, s.instagram, s.profileUrl, s.ref, s.url, s.scoutUid, s.isReference || 0, s.supportCents,
           s.stage || '', s.usesAi || '', s.hot100 === 0 ? 0 : 1, s.side || '', s.coverUrl || null,
     session.window_opens_at, session.window_closes_at, ts]);
  const n = Number((await db.get('SELECT COUNT(*) AS c FROM rounds WHERE session_id = ?', [session.id])).c) || 0;
  return { ok: true, created: false, sessionId: session.id, day: session.drop_day, roundId: rid, idx, rounds: n };
}

// Support level, read off a round row: cents as a number, or null when never reported.
const supportCentsOf = (r) => (r.support_cents == null ? null : Number(r.support_cents));
// The day's TOP SUPPORTER is the record (or records — ties all carry it) at the highest paid
// amount. Computed from the rows at read time, never stored: a corrected amount moves the
// mark on the next refresh, and there is no second source of truth to drift. null when
// nothing on the day was paid for, so a day of free records has no top supporter rather than
// crowning a $0 one.
function topSupportCents(rows) {
  const top = (rows || []).reduce((m, r) => Math.max(m, supportCentsOf(r) || 0), 0);
  return top > 0 ? top : null;
}

// ===== THE WEEK — Monday through Sunday =====
// The Wednesday night show announces the PRECEDING week's top records, A&Rs and winners
// (operator, 2026-09-27; was Wed → Tue). A "week" is keyed on drop_day (the day a record
// OPENED), not on when it published: the Sunday drop closes Monday, streams Tuesday and
// publishes at noon Wednesday, hours before the show, so Mon → Sun by drop day is exactly the
// set that has fully settled by show time. Same Monday the winner-of-the-week posts use. Everything below is admin-triggered
// and scales with the week's rounds — it must never become reachable from a boot or poll
// path (CLAUDE.md #1 rule).
const WEEK_START_DOW = 1;               // 1 = Monday, in JS getDay() terms
const WEEKLY_PICKER_WEEKS = 16;          // complete weeks the weekly report's picker offers
const ET_DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// The weekday of an ET calendar day, read off the ET-noon instant so a DST day can never
// answer with the day either side of itself.
function etWeekday(day) {
  const ts = etEpoch(day, 12);
  if (ts == null) return null;
  const s = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' })
    .format(new Date(ts));
  const i = ET_DOW.indexOf(s);
  return i < 0 ? null : i;
}
// The Monday on or before `day`. Any day inside a week resolves to the same window, so
// the operator can hand this a Friday and still get that Friday's week.
function weekStartFor(day) {
  const dow = etWeekday(day);
  if (dow == null) return null;
  return etNextDay(day, -((dow - WEEK_START_DOW + 7) % 7));
}
function weekWindow(day) {
  const start = weekStartFor(day);
  if (!start) return null;
  const end = etNextDay(start, 6);
  return { start, end, startLabel: etDayLabel(start), endLabel: etDayLabel(end),
    label: etDayLabel(start) + ' – ' + etDayLabel(end) };
}
// The week the screen OPENS on: the last one that has fully ended. On Wednesday — show day —
// that is the seven drops the show is about (Mon → Sun), not the week that started Monday.
function lastCompleteWeekStart(today = etDay()) {
  const cur = weekStartFor(today);
  return cur ? etNextDay(cur, -7) : null;
}

// ===== MY RESULTS — the A&R's own results, a week at a time (2026-10-02) =====
// The "My results" section of /account (mockup public/_mock-account-results.html). It exists
// because the results email handed an A&R everything, so nothing brought them back to the
// site; the email is now a headline with a link here, and this is where results live.
//
// ONE A&R, ONE WEEK (Monday to Sunday, by the day a drop OPENED — the same week helpers the
// weekly report uses). Bounded: a week holds at most seven drops and the odd live session,
// each costs three index-friendly reads, and nothing here runs anywhere but this request.
//
// THE SEAL. A day carries numbers only once it is PUBLISHED (`async_state = 'published'`, or
// a completed live session, whose rounds revealed at ratify). A drop that has closed but not
// published is tallied in the database — room averages and points already exist on its rows —
// so that branch reads COUNTS ONLY and never selects a score. The open drop likewise ships how
// many records the A&R has dealt with, nothing else.
//
// NO RANK, by decision (operator, 2026-10-02): the page shows points, and the weekly
// announcement is where rank is revealed. Do not add a day or week rank here.
//
// A missed day is LISTED but carries nothing (operator: results are for the days an A&R took
// part in, not a history of the platform) — so a missed day emits no records and no averages.
const shortDay = (day) => {
  const ts = etEpoch(day, 12);
  return ts == null ? null : new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' }).format(new Date(ts));
};
// "today at 3:00 PM ET" / "at 3:00 PM ET tomorrow" / "on Sun, Oct 4 at 12:00 PM ET" — a whole
// phrase rendered here, because the browser must never turn an epoch into ET wall clock.
function whenFromToday(ts) {
  if (!ts) return null;
  const today = etDay();
  return etDay(Number(ts)) === today ? 'today at ' + etClockLabel(ts) : etWhenLabel(ts, today);
}
async function arResultsData(uid, weekDay) {
  const today = etDay();
  const thisWeek = weekStartFor(today);
  let start = /^\d{4}-\d{2}-\d{2}$/.test(String(weekDay || '')) ? weekStartFor(weekDay) : null;
  if (!start || start > thisWeek) start = thisWeek;
  const win = weekWindow(start);
  const u = await db.get('SELECT first_seen FROM users WHERE uid = ?', [uid]);
  // Paging back stops at the week the account was made: nothing of theirs is older than that.
  const firstWeek = (u && u.first_seen && weekStartFor(etDay(Number(u.first_seen)))) || thisWeek;
  const week = {
    start: win.start, end: win.end, range: shortDay(win.start) + ' – ' + shortDay(win.end),
    name: start === thisWeek ? 'This week' : (start === etNextDay(thisWeek, -7) ? 'Last week' : ''),
    current: start === thisWeek,
    prev: start > firstWeek ? etNextDay(start, -7) : null,
    next: start < thisWeek ? etNextDay(start, 7) : null,
  };

  // The week's sessions: every daily drop that opened in it, plus completed live sessions.
  const fromTs = etEpoch(win.start, 0), toTs = etEpoch(etNextDay(win.end), 0);
  const sessions = await db.all(
    `SELECT id, name, mode, status, async_state, drop_day, drop_no, visibility, scheduled_at, created_at, results_at
       FROM sessions
      WHERE deleted_at IS NULL AND (
            (mode = 'async' AND drop_day >= ? AND drop_day <= ?)
         OR ((mode IS NULL OR mode <> 'async') AND status = 'completed'
             AND COALESCE(scheduled_at, created_at) >= ? AND COALESCE(scheduled_at, created_at) < ?))`,
    [win.start, win.end, fromTs, toTs]);
  const ids = sessions.map(x => x.id);
  const parts = ids.length ? await db.all(
    `SELECT id, session_id FROM participants WHERE user_id = ? AND verified = 1 AND session_id IN (${ids.map(() => '?').join(',')})`,
    [uid, ...ids]) : [];
  const partBy = new Map(parts.map(x => [x.session_id, x.id]));
  // Replay the Day (053): a published daily drop inside the replay window gets a Replay button
  // on its row when records are left — the same rule as replayModeFor, without a participant.
  const sched = await dailySchedule();
  const me = await db.get('SELECT role, blocked FROM users WHERE uid = ?', [uid]);
  const nowTs = now();
  const replayOk = (sess) => {
    if (!me || me.blocked || sess.mode !== 'async' || sess.async_state !== 'published') return false;
    if (me.role === 'admin') return true;
    const r = Number(sess.results_at) || 0, days = Number(sched.replayDays) || 0;
    return days > 0 && r > 0 && r <= nowTs && r >= nowTs - days * 86400000;
  };
  const replayUrl = (sess) => '/daily?s=' + encodeURIComponent(sess.id) + '&replay=1';

  const days = [], accs = [];
  for (const sess of sessions) {
    const isDaily = sess.mode === 'async';
    const day = isDaily ? sess.drop_day : etDay(Number(sess.scheduled_at || sess.created_at));
    const base = { id: sess.id, kind: isDaily ? 'daily' : 'live', day, label: isDaily ? dailyDayLabel(day, dropNoOf(sess)) : etDayLabel(day) };
    const pid = partBy.get(sess.id) || null;
    const listed = !sess.visibility || sess.visibility !== 'unlisted';
    const state = isDaily ? (sess.async_state || 'scheduled') : 'published';

    if (state === 'closing' || state === 'ratified') {
      // SEALED: counts only. Do not select room_average, points, err or tier in this branch.
      if (!pid) continue;
      const c = await db.get(
        `SELECT COUNT(*) AS total, COUNT(v.id) AS rated
           FROM rounds r LEFT JOIN votes v ON v.round_id = r.id AND v.participant_id = ?
          WHERE r.session_id = ? AND r.status IN ('voting','closed','ratified')`, [pid, sess.id]);
      if (!Number(c.rated)) continue;
      const rAt = Number(sess.results_at) || null;
      days.push({ ...base, state: 'sealed', total: Number(c.total), rated: Number(c.rated),
        resultsDay: rAt ? (etDay(rAt) === today ? 'today' : etDayLabel(etDay(rAt))) : null,
        resultsClock: rAt ? etClockLabel(rAt) : null });
      continue;
    }
    if (state !== 'published') continue;   // scheduled or open: the open drop has its own card

    const rows = pid ? await db.all(
      `SELECT r.idx, r.poll_type, r.song_title, r.song_artist, r.option_b_title, r.room_average, r.split_a,
              v.id AS vid, v.taste, v.predict, v.pick, v.predict_split, v.points, v.err, v.tier
         FROM rounds r LEFT JOIN votes v ON v.round_id = r.id AND v.participant_id = ?
        WHERE r.session_id = ? AND r.status = 'ratified' ORDER BY r.idx ASC`, [pid, sess.id]) : [];
    const mine = rows.filter(x => x.vid != null);
    if (!mine.length) {
      // MISSED: listed so the gap is visible, and nothing else — no records, no averages.
      // Only public daily drops; a live session or a private room they were not in is not theirs.
      if (isDaily && listed) {
        const t = await db.get("SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status = 'ratified'", [sess.id]);
        const total = Number(t.c) || 0;
        // Less what they have already replayed: the button goes once nothing is left.
        const left = replayOk(sess) ? total - Number((await db.get(
          'SELECT COUNT(*) AS c FROM replay_votes rv JOIN rounds r ON r.id = rv.round_id WHERE rv.uid = ? AND r.session_id = ?', [uid, sess.id])).c) : 0;
        days.push({ ...base, state: 'missed', total, ...(left > 0 ? { replay: { left, url: replayUrl(sess) } } : {}) });
      }
      continue;
    }
    const bonusRow = isDaily ? await db.get(
      "SELECT points FROM point_events WHERE reason = 'async_complete' AND source_uid = ?", [`${sess.id}:${uid}`]) : null;
    const streakRow = isDaily ? await db.get(
      "SELECT points FROM point_events WHERE reason = 'streak_bonus' AND source_uid = ?", [`${sess.id}:${uid}`]) : null;
    const streakBonus = streakRow ? Number(streakRow.points) || 0 : 0;
    const bonus = (bonusRow ? Number(bonusRow.points) || 0 : 0) + streakBonus;
    // A finished day always holds a row (even at +0), so the row IS the finished flag; the
    // average is what finishing paid or would have paid — see completionLineText.
    const votePts = mine.reduce((a, m) => a + (Number(m.points) || 0), 0);
    const bonusAvg = isDaily ? completionBonusFor(votePts, mine.length) : null;
    const dayAccs = mine.map(m => roundAccuracy(m.err, m.poll_type === 'binary' ? 100 : 9)).filter(a => a != null);
    accs.push(...dayAccs);
    const num = (v) => (v == null ? null : Number(v));
    // Records they neither rated nor reported: what a replay of this day would walk.
    const skipped = isDaily && replayOk(sess) ? Number((await db.get(
      `SELECT COUNT(*) AS c FROM rounds r WHERE r.session_id = ? AND r.status = 'ratified' AND COALESCE(r.poll_type, 'rating') = 'rating'
          AND NOT EXISTS (SELECT 1 FROM votes v WHERE v.round_id = r.id AND v.participant_id = ?)
          AND NOT EXISTS (SELECT 1 FROM round_reports rr WHERE rr.round_id = r.id AND rr.participant_id = ?)
          AND NOT EXISTS (SELECT 1 FROM replay_votes rv WHERE rv.round_id = r.id AND rv.uid = ?)`, [sess.id, pid, pid, uid])).c) || 0 : 0;
    days.push({ ...base, state: 'published', total: rows.length, rated: mine.length,
      ...(skipped ? { replay: { left: skipped, url: replayUrl(sess) } } : {}),
      points: votePts + bonus, bonus, streakBonus, finished: isDaily ? !!bonusRow : null, bonusAvg,
      grade: dayAccs.length ? gradeForAccuracy(dayAccs.reduce((a, b) => a + b, 0) / dayAccs.length) : null,
      bullseyes: mine.filter(m => m.tier === 'bullseye').length,
      // Every record of a day they played, their own row filled where they rated it. The day is
      // published, so the room average on a record they skipped is already public.
      rounds: rows.map(m => {
        const voted = m.vid != null;
        if (m.poll_type === 'binary') return { kind: 'versus', title: m.song_title, titleB: m.option_b_title, voted,
          pick: voted ? m.pick : null, predict: voted ? num(m.predict_split) : null, average: num(m.split_a),
          points: voted ? Number(m.points) || 0 : null, tier: voted ? m.tier : null };
        return { kind: 'rating', title: m.song_title, artist: m.song_artist, voted,
          taste: voted ? m.taste : null, predict: voted ? num(m.predict) : null, average: num(m.room_average),
          points: voted ? Number(m.points) || 0 : null, tier: voted ? m.tier : null };
      }) });
  }
  days.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : (a.kind === 'live' ? -1 : 1)));

  const pub = days.filter(d => d.state === 'published');
  const stats = {
    points: pub.reduce((a, d) => a + d.points, 0),
    played: pub.length, published: pub.length + days.filter(d => d.state === 'missed').length,
    bullseyes: pub.reduce((a, d) => a + d.bullseyes, 0),
    grade: accs.length ? gradeForAccuracy(accs.reduce((a, b) => a + b, 0) / accs.length) : null,
    pending: days.filter(d => d.state === 'sealed').length,
  };

  // The open drop, first on the page: the visit should end in rating today's records.
  let open = null, next = null;
  const ts = now();
  const od = await db.get(
    "SELECT id, drop_day, drop_no, window_closes_at, results_at FROM sessions WHERE mode = 'async' AND status = 'live' AND async_state = 'open' AND deleted_at IS NULL AND (visibility IS NULL OR visibility != 'unlisted') ORDER BY window_opens_at DESC LIMIT 1");
  if (od && Number(od.window_closes_at) > ts) {
    const me = await db.get('SELECT id FROM participants WHERE session_id = ? AND user_id = ? AND verified = 1', [od.id, uid]);
    // "Dealt with" = rated OR reported, the same rule the completion bonus uses.
    const c = await db.get(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN v.id IS NOT NULL OR rr.round_id IS NOT NULL THEN 1 ELSE 0 END) AS handled
         FROM rounds r
         LEFT JOIN votes v ON v.round_id = r.id AND v.participant_id = ?
         LEFT JOIN round_reports rr ON rr.round_id = r.id AND rr.participant_id = ?
        WHERE r.session_id = ? AND r.status IN ('voting','closed','ratified')`, [me ? me.id : '', me ? me.id : '', od.id]);
    open = { id: od.id, url: '/daily?s=' + encodeURIComponent(od.id), dayLabel: dailyDayLabel(od.drop_day, dropNoOf(od)),
      total: Number(c.total) || 0, rated: Number(c.handled) || 0,
      closesWhen: whenFromToday(Number(od.window_closes_at)), resultsWhen: whenFromToday(Number(od.results_at) || null) };
  } else {
    const nx = await db.get(
      "SELECT window_opens_at FROM sessions WHERE mode = 'async' AND COALESCE(async_state,'scheduled') = 'scheduled' AND deleted_at IS NULL AND (visibility IS NULL OR visibility != 'unlisted') AND window_opens_at > ? ORDER BY window_opens_at ASC LIMIT 1", [ts]);
    if (nx) next = { opensWhen: whenFromToday(Number(nx.window_opens_at)) };
  }
  // The current streak (a count only; see streakFor for why no points ride with it).
  const streak = await streakFor(uid);
  return { week, stats, days, open, next, streak };
}
// The results email's link into that section: the signed refer-scope link when the secret is
// set (lands logged in), the plain page otherwise (which asks for a code).
function accountResultsUrl(base, uid) {
  const tok = mintReferLink(uid);
  return `${base}/account#results` + (tok ? `&rt=${tok}` : '');
}

// One week's report: the records ranked across every drop in the window, and the A&Rs ranked
// on the points those drops paid. Both #1s carry a tournament seat, which is why both lists
// are computed from the same window in one place rather than eyeballed off seven daily screens.
async function weeklyReportData(day, opts = {}) {
  const win = weekWindow(day);
  if (!win) return null;
  const limit = Math.max(1, Math.min(50, opts.limit || 8));
  const minVotes = Math.max(0, opts.minVotes || 0);

  // The week's sessions: every daily drop that opened in it, plus the completed LIVE rating
  // shows that ran in it — before A&R Daily (2026-09-02) the Daily Review was a live session,
  // and without them every week before September reads as empty. A live session is dated the
  // way My results dates it (ET day of scheduled_at, else created_at), so the two screens put
  // a show in the same week. Live sessions with no rating round (Verzuz, tournament nights)
  // stay out: a week's #1 A&R takes a seat, and that seat is won on rating records.
  const fromTs = etEpoch(win.start, 0), toTs = etEpoch(etNextDay(win.end), 0);
  const sessions = (await db.all(
    `SELECT id, name, mode, status, drop_day, series_id, async_state, scheduled_at, created_at
       FROM sessions s
      WHERE deleted_at IS NULL AND (
            (mode = 'async' AND drop_day BETWEEN ? AND ?)
         OR ((mode IS NULL OR mode <> 'async') AND status = 'completed'
             AND COALESCE(scheduled_at, created_at) >= ? AND COALESCE(scheduled_at, created_at) < ?
             AND EXISTS (SELECT 1 FROM rounds r WHERE r.session_id = s.id
                          AND r.status = 'ratified' AND r.poll_type <> 'binary')))`,
    [win.start, win.end, fromTs, toTs]))
    .map(s => Object.assign(s, s.mode === 'async' ? { live: false }
      : { live: true, drop_day: etDay(Number(s.scheduled_at || s.created_at)) }))
    .sort((a, b) => (a.drop_day < b.drop_day ? -1 : a.drop_day > b.drop_day ? 1 : 0));
  const ids = sessions.map(s => s.id);
  const drops = sessions.map(s => ({
    id: s.id, day: s.drop_day, dayLabel: etDayLabel(s.drop_day),
    weekday: ET_DOW[etWeekday(s.drop_day)] || null,
    // A completed live session revealed at ratify, so it is as final as a published drop.
    state: s.live ? 'published' : (s.async_state || 'scheduled'), series_id: s.series_id || null,
    live: s.live, name: s.live ? (s.name || 'Live show') : null,
  }));
  const base = {
    week: { start: win.start, end: win.end, label: win.label,
      startLabel: win.startLabel, endLabel: win.endLabel },
    drops, limit, minVotes, generatedAt: now(),
    // A week whose last drops have not published yet is READABLE but not final — the screen
    // has to say so, because the #1 seats are handed out off these two lists.
    settled: drops.length > 0 && drops.every(d => d.state === 'published'),
    pending: drops.filter(d => d.state !== 'published').map(d => d.dayLabel || d.day),
  };
  if (!ids.length) return Object.assign(base, { songs: [], ars: [], totals: null, top_support_cents: null });
  const ph = ids.map(() => '?').join(',');

  // ---- the records ----
  // Ratified rating rounds only, reference tracks excluded (a major-label record dropped in
  // for A&Rs to rate is not a submission, and #1 here buys a tournament seat). Same rule as
  // cardSongsData and the charts.
  const rows = await db.all(
    `SELECT r.id, r.idx, r.session_id, r.song_title, r.song_artist, r.artist_instagram,
            r.song_note, r.play_url, r.room_average, r.support_cents,
            r.ingest_url, r.artist_profile_url, r.artist_side,
            (SELECT COUNT(*) FROM votes v WHERE v.round_id = r.id AND v.taste IS NOT NULL) AS votes
       FROM rounds r
      WHERE r.session_id IN (${ph}) AND r.status = 'ratified'
        AND r.room_average IS NOT NULL AND r.poll_type <> 'binary'
        AND COALESCE(r.is_reference, 0) = 0
      ORDER BY r.idx ASC`, ids);
  const dayOf = new Map(sessions.map(s => [s.id, s.drop_day]));
  // The week's top supporter, not the day's: this list spans seven drops, and the mark has
  // to mean "paid the most of anyone this week" or it means nothing on a weekly table.
  const topCents = topSupportCents(rows);
  const all = rows.map(r => {
    // IG comes off the column the review site pushes; the note parse is the legacy fallback
    // for rows that predate it (same expression cardSongsData uses).
    const m = /(?:IG|instagram)[:\s]+@?([A-Za-z0-9_.]+)/i.exec(r.song_note || '');
    const d = dayOf.get(r.session_id);
    return {
      id: r.id, idx: r.idx, sessionId: r.session_id, day: d, dayLabel: etDayLabel(d),
      weekday: ET_DOW[etWeekday(d)] || null,
      title: r.song_title || '—', artist: r.song_artist || '',
      ig: igClean(r.artist_instagram) || (m ? igClean(m[1]) : null),
      play_url: r.play_url || '',
      // The submission on makinitmag.com (the admin deep link — this screen is platform-admin
      // only, the same surface the daily console shows it on) and the artist's public profile.
      ingest_url: r.ingest_url || null,
      artist_profile_url: r.artist_profile_url || null,
      score: Number(r.room_average), votes: Number(r.votes) || 0,
      support_cents: supportCentsOf(r),
      top_supporter: topCents != null && supportCentsOf(r) === topCents,
      // Indie vs Industry (057): the weekly Top 8 is ONE list, each record tagged.
      side: isIndustry(r) ? 'industry' : 'indie',
    };
  });
  // Ties: more voters wins (a bigger room agreeing is the stronger result), then the earlier
  // drop — first to hit the number.
  const rank = (a, b) => b.score - a.score || b.votes - a.votes
    || (a.day < b.day ? -1 : a.day > b.day ? 1 : 0) || a.idx - b.idx;
  let eligible = all.filter(r => r.votes >= minVotes).sort(rank);
  const under = all.filter(r => r.votes < minVotes).sort(rank);
  // The same record on two days in one week is a push mistake, not two records — and the
  // Top 8 is read on air, where the same title twice reads as the count being broken. It
  // charts ONCE at its best showing, with `plays` keeping the repeat visible rather than
  // quietly disappearing. Same loose title+artist match the charts use.
  const best = new Map();
  for (const r of eligible) {
    const k = chartKey(r.title) + '|' + chartKey(r.artist);
    const prev = best.get(k);
    if (prev) { prev.plays++; prev.alsoOn.push(r.dayLabel); continue; }
    r.plays = 1; r.alsoOn = [];
    best.set(k, r);
  }
  eligible = [...best.values()];   // already ranked — Map preserves insertion order
  eligible.forEach((r, i) => { r.rank = i + 1; });
  under.forEach(r => { r.rank = null; });

  // ---- the A&Rs ----
  // Points EARNED IN THE WINDOW: vote points off the week's rounds plus the completion bonus
  // those same drops paid. Referral milestones are deliberately out — they are series points
  // with no week attached, and a seat in A&R Wars must be won on the week's listening.
  // Qualified A&Rs only (complete profile, not blocked), matching the $500 board's rule.
  const voteRows = await db.all(
    `SELECT u.uid, u.name, u.instagram, u.primary_category, u.location,
            SUM(v.points) AS pts, COUNT(v.id) AS rounds,
            SUM(CASE WHEN v.tier = 'bullseye' THEN 1 ELSE 0 END) AS bullseyes,
            SUM(CASE WHEN v.tier IN ('bullseye','sharp') THEN 1 ELSE 0 END) AS strong,
            COUNT(DISTINCT r.session_id) AS days
       FROM votes v
       JOIN participants p ON v.participant_id = p.id
       JOIN rounds r ON r.id = v.round_id
       JOIN users u ON p.user_id = u.uid
      WHERE r.session_id IN (${ph}) AND v.points IS NOT NULL
        AND u.profile_complete = 1 AND ${activeUserSql('u')}
      GROUP BY u.uid, u.name, u.instagram, u.primary_category, u.location`, ids);
  // The completion bonus and the streak bonus live in point_events keyed '<sessionId>:<uid>' —
  // the only bonuses that belong to a specific drop, so the only ones a week can honestly claim.
  // `days` counts completions only (a streak day is also a completion day).
  const bonusRows = await db.all(
    `SELECT user_id, SUM(points) AS pts, SUM(CASE WHEN reason = 'async_complete' THEN 1 ELSE 0 END) AS days FROM point_events
      WHERE reason IN ('async_complete', 'streak_bonus') AND (${ids.map(() => 'source_uid LIKE ?').join(' OR ')})
      GROUP BY user_id`, ids.map(i => i + ':%'));
  const bonusBy = new Map(bonusRows.map(b => [b.user_id, { pts: Number(b.pts) || 0, days: Number(b.days) || 0 }]));
  const ars = voteRows.map(r => {
    const b = bonusBy.get(r.uid) || { pts: 0, days: 0 };
    const votePts = Number(r.pts) || 0;
    const rounds = Number(r.rounds) || 0;
    return {
      id: r.uid, name: r.name || 'A&R', ig: igClean(r.instagram),
      category: r.primary_category || null, location: r.location || null,
      points: votePts + b.pts, votePoints: votePts, bonusPoints: b.pts,
      rounds, bullseyes: Number(r.bullseyes) || 0, strong: Number(r.strong) || 0,
      days: Number(r.days) || 0, finished: b.days,
      avg: rounds ? Math.round((votePts / rounds) * 10) / 10 : 0,
    };
  }).sort((a, b) => b.points - a.points || b.bullseyes - a.bullseyes || b.rounds - a.rounds
    || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  ars.forEach((a, i) => { a.rank = i + 1; });

  // Per-day counts come off the PRE-dedupe list: the drops card answers "what ran that day",
  // which a record charting under another day would silently understate.
  const perDay = new Map();
  for (const r of all) perDay.set(r.sessionId, (perDay.get(r.sessionId) || 0) + 1);
  for (const d of drops) d.records = perDay.get(d.id) || 0;

  const totalVotes = all.reduce((n, r) => n + r.votes, 0);
  return Object.assign(base, {
    top_support_cents: topCents,
    songs: eligible.slice(0, limit),
    songsAll: eligible,
    songsUnder: under,
    ars: ars.slice(0, limit),
    arsAll: ars,
    totals: {
      drops: drops.length, records: all.length, charting: eligible.length,
      ars: ars.length, ratings: totalVotes,
      support_cents: all.reduce((n, r) => n + (r.support_cents || 0), 0),
    },
  });
}

function asyncQueueOrder(seedKey, sessionId, rounds) {
  const arr = (rounds || []).slice().sort((a, b) =>
    (Number(a.idx) - Number(b.idx)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (arr.length < 2) return arr;
  const seed = crypto.createHash('sha256').update(`${seedKey}|${sessionId}`).digest();
  let pool = Buffer.alloc(0), ctr = 0;
  const next32 = () => {
    if (pool.length < 4) {
      const c = Buffer.alloc(4); c.writeUInt32BE(ctr++, 0);
      pool = crypto.createHash('sha256').update(seed).update(c).digest();  // 32 bytes = 8 draws
    }
    const v = pool.readUInt32BE(0); pool = pool.subarray(4); return v;
  };
  for (let i = arr.length - 1; i > 0; i--) {
    const bound = i + 1;
    const limit = Math.floor(0x100000000 / bound) * bound;
    let r; do { r = next32(); } while (r >= limit);
    const j = r % bound;
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return interleaveSides(arr);
}

// INDIE vs INDUSTRY running order (operator, 2026-12-08): the two sides ALTERNATE, industry
// first, and when one side is smaller it is SPREAD EVENLY through the drop rather than run out
// halfway (4 industry + 8 indie = E I I E I I E I I E I I; 8 + 4 = E E I E E I …). Each side
// keeps the A&R's own shuffled order, so two A&Rs still start on different records. A day with
// one side only comes back untouched — the order every drop before 057 already had.
function interleaveSides(arr) {
  const E = arr.filter(isIndustry), I = arr.filter(r => !isIndustry(r));
  if (!E.length || !I.length) return arr;
  const N = arr.length, out = new Array(N).fill(null);
  if (E.length <= I.length) {
    for (let k = 0; k < E.length; k++) out[Math.floor(k * N / E.length)] = E[k];
    let j = 0; for (let x = 0; x < N; x++) if (!out[x]) out[x] = I[j++];
  } else {
    for (let k = 0; k < I.length; k++) out[Math.floor((k + 1) * N / I.length) - 1] = I[k];
    let j = 0; for (let x = 0; x < N; x++) if (!out[x]) out[x] = E[j++];
  }
  return out;
}

// The two sections under the report (operator, 2026-11-17). ONE big ask per email, and in the
// Track Report it is the testimonial, so the old "Share your Track Report" request is gone.
// Order: intro, the report, Hear feedback, the Brand Partnership Opportunity.
// TESTIMONIAL_PITCH is the site's own offer, word for word (mim: mim_wins_anr_pitch()). The
// offer is a collab post, not a sale: no price of ours, nothing to buy (the no-upsell test stands).
const HEAR_FEEDBACK_HEAD = 'Hear feedback on records?';
const HEAR_FEEDBACK_LINE = 'Join us daily at 9 PM ET / 6 PM PT on YouTube for the live feedback session and hear what people had to say about the records. Will your song set off the fire alarm?';
const HEAR_FEEDBACK_NOTE = "Turn on notifications for reminders. We're also live on TikTok and Instagram.";
const TESTIMONIAL_HEAD = 'Brand Partnership Opportunity';
const TESTIMONIAL_PITCH = [
  "We're investing $6,000 in an Ad Campaign to Promote the A&R Team. We want to partner with actual Artists, Producers, and Songwriters who've submitted and received feedback.",
  "If you submit a testimonial we'll do a collab post with you to further expose you to our Audience. If the post does well we will add it to the Ad campaign for even more people to see you.",
];
const TESTIMONIAL_URL = 'https://www.makinitmag.com/testimonial/review';
const TESTIMONIAL_CTA = 'Submit your testimonial';
const artistFirstName = (artist) => (artist ? String(artist).trim().split(/\s+/)[0] : '');

const artistEmailText = (d) => `Hi${artistFirstName(d.artist) ? ' ' + artistFirstName(d.artist) : ''},\n\n`
  + `${d.decision}\n\n`
  + `"${d.title}"${d.artist ? ' by ' + d.artist : ''} was rated by ${d.votes} A&Rs in The ${d.what} on ${d.dateLabel}.\n\n`
  + `YOUR TRACK REPORT\n\n`
  + `Official track rating: ${d.mean} out of 9. ${d.verdict || d.bandLabel}.\n\n`
  + (d.liveLine ? `${d.liveLine}\n\n` : '')
  + `Your Track Report is attached as ${d.pages.length} images.\n\n`
  + (d.watchUrl ? `${d.watchLabel || 'Watch the room hear your record'}: ${d.watchUrl}\n\n` : '')
  + artistCommentsText(d.comments)
  + `${HEAR_FEEDBACK_HEAD.toUpperCase()}\n\n${HEAR_FEEDBACK_LINE}\n${SUBSCRIBE_CTA}: ${LIVE_SUBSCRIBE_URL}\n${HEAR_FEEDBACK_NOTE}\n\n`
  + `${(TESTIMONIAL_HEAD + (d.artist ? ' for ' + d.artist : '')).toUpperCase()}\n\n${TESTIMONIAL_PITCH.join('\n\n')}\n${TESTIMONIAL_CTA}: ${TESTIMONIAL_URL}\n\n`
  + `Submit another record: https://${shareCards.SUBMIT_URL}`;

// The artist's report email, in four sections, each opened by a rule and a heading (operator,
// 2026-11-17): the intro (the decision first), Your Track Report (the rating as evidence, every
// report page, the A&R comments attributed), Hear feedback (the daily stream, one subscribe
// button), and the Brand Partnership Opportunity (the testimonial ask). Deliberately carries NO
// price or upsell — the operator's call: visibility first (see the postshow-artist-workflow memory).
// Built as a sibling of the site's own email template (mim docs/mockups/email-template-
// round1.html: the #0D0E12 masthead well, #17191D body, #24272C cards, green = go, 24px
// pill buttons, Open Sans), so the mail looks like the site the links land on.
// Comments are attributed (name · role · city) — attribution is the whole point: named people
// who scored the record, not anonymous opinion. Only 'shared' rows ever reach here.
function artistCommentsHtml(comments) {
  if (!comments || !comments.length) return '';
  const quotes = comments.map(c => {
    const meta = [c.role, c.location].filter(Boolean).map(escapeHtml).join(' · ');
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#24272C" style="background:#24272C;border:1px solid #2C2F34;border-radius:10px;margin-bottom:8px;"><tr>
        <td width="5" bgcolor="#4BB749" style="border-radius:10px 0 0 10px;font-size:1px;line-height:1px;">&nbsp;</td>
        <td style="padding:13px 14px;text-align:left;">
          <p style="margin:0;font-size:14px;line-height:1.55;color:#F6F7FB;">“${escapeHtml(c.body)}”</p>
          <p style="margin:9px 0 0;font-size:12.5px;font-weight:bold;color:#F6F7FB;">${escapeHtml(c.name)}</p>
          ${meta ? `<p style="margin:2px 0 0;font-size:11.5px;color:#8A94A6;">${meta}</p>` : ''}
        </td></tr></table>`;
  }).join('');
  return `<p style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#8A94A6;font-weight:bold;margin:24px 2px 9px;text-align:left;">What the A&amp;Rs said</p>
      ${quotes}
      <p style="font-size:11.5px;line-height:1.55;color:#8A94A6;margin:10px 2px 0;text-align:left;">Comments are the personal opinions of individual A&amp;Rs who scored the record. Not every A&amp;R left one.</p>`;
}
const artistCommentsText = (comments) => (!comments || !comments.length) ? ''
  : `What the A&Rs said\n\n`
    + comments.map(c => `"${c.body}"\n— ${c.name}${[c.role, c.location].filter(Boolean).length ? ' (' + [c.role, c.location].filter(Boolean).join(', ') + ')' : ''}`).join('\n\n')
    + `\n\nComments are the personal opinions of individual A&Rs who scored the record.\n\n`;

// A section opener for the artist mails: a green rule, then a heading. `title` is already escaped.
function artistSectionHtml(title) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:30px 0 16px;">
            <tr><td bgcolor="#4BB749" height="2" style="background:#4BB749;height:2px;font-size:1px;line-height:1px;">&nbsp;</td></tr>
            <tr><td align="center" style="padding:18px 4px 0;text-align:center;">
              <p style="margin:0;font-size:20px;line-height:1.3;font-weight:800;color:#F6F7FB;">${title}</p>
            </td></tr>
          </table>`;
}

function artistEmailHtml({ title, artist, mean, bandLabel, verdict, decision, votes, what, dateLabel, watchUrl, watchLabel, pages, comments, liveLine = null }) {
  what = what || 'A&R Meeting';
  const pageBlock = (pages || []).filter(Boolean).map((u, i) =>
    `<a href="${u}" style="text-decoration:none"><img src="${u}" alt="Track Report page ${i + 1}" width="320" style="width:320px;max-width:100%;border-radius:10px;display:block;margin:0 auto 10px;border:1px solid #2C2F34"></a>`
  ).join('');
  const liveBlock = liveLine ? `<p style="font-size:14px;line-height:1.6;color:#F6F7FB;margin:0 0 16px;">${escapeHtml(liveLine)}</p>` : '';
  // A live session keeps its own replay link. A daily record has none: the Hear feedback
  // section below is where every artist is sent to watch.
  const watchBlock = watchUrl ? `
      <p style="margin:6px 0 4px;"><a href="${watchUrl}" style="display:inline-block;background:#4BB749;color:#0D0E12;border-radius:24px;padding:12px 24px;font-size:13px;font-weight:bold;text-decoration:none;">${escapeHtml(watchLabel || 'Watch the room hear your record')}</a></p>
      <p style="font-size:12px;line-height:1.55;color:#8A94A6;margin:0 0 14px;">Go to your record in the replay. Short clips of the live response are the easiest thing to post.</p>` : '';
  const first = escapeHtml(artistFirstName(artist));
  const pill = 'display:inline-block;background:#4BB749;color:#0D0E12;border-radius:24px;padding:12px 24px;font-size:13px;font-weight:bold;text-decoration:none;';
  const body = 'font-size:14px;line-height:1.6;color:#B0B7C3;';
  return `<div style="background:#17191D;padding:26px 12px;font-family:'Open Sans',Helvetica,Arial,sans-serif;color:#F6F7FB;">
    <div style="max-width:600px;margin:0 auto;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#0D0E12" style="background:#0D0E12;border-radius:12px 12px 0 0;">
        <tr><td align="center" style="padding:20px 16px 18px;">
          <img src="https://makinitmag.com/sites/all/themes/mim2/images/mim-logo-email.png" alt="Makin' It Magazine" width="190" style="display:block;border:0;width:190px;max-width:70%;height:auto;margin:0 auto;">
          <p style="margin:14px 0 0;font-size:11px;letter-spacing:2.5px;text-transform:uppercase;color:#4BB749;font-weight:bold;">The ${escapeHtml(what)}</p>
          <p style="margin:5px 0 0;font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#8A94A6;">${escapeHtml(dateLabel || '')}</p>
        </td></tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#17191D" style="background:#17191D;border:1px solid #2C2F34;border-top:0;border-radius:0 0 12px 12px;">
        <tr><td style="padding:22px 18px 24px;text-align:center;">
          <p style="font-size:15px;line-height:1.5;color:#F6F7FB;margin:0 0 12px;">Hi${first ? ' ' + first : ''},</p>
          <h1 style="font-size:24px;line-height:1.25;margin:0 0 12px;color:#F6F7FB;">${escapeHtml(decision || '')}</h1>
          <p style="font-size:14px;line-height:1.6;color:#B0B7C3;margin:0;"><b style="color:#F6F7FB">“${escapeHtml(title)}”</b>${artist ? ' by ' + escapeHtml(artist) : ''} was rated by <b style="color:#F6F7FB">${escapeHtml(String(votes || 0))} A&amp;Rs</b> in The ${escapeHtml(what)} on ${escapeHtml(dateLabel || '')}.</p>
          ${artistSectionHtml('Your Track Report')}
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#24272C" style="background:#24272C;border:1px solid #2C2F34;border-radius:10px;margin-bottom:16px;">
            <tr><td align="center" style="padding:16px;">
              <p style="margin:0;font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#8A94A6;font-weight:bold;">Official track rating</p>
              <p style="margin:6px 0 0;font-family:'Space Mono',Menlo,monospace;font-size:40px;font-weight:bold;line-height:1.1;color:#4BB749;">${escapeHtml(mean)}</p>
              <p style="margin:4px 0 0;font-family:'Space Mono',Menlo,monospace;font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#8A94A6;">out of 9</p>
              <p style="margin:10px 0 0;font-size:17px;font-weight:800;line-height:1.3;color:#F6F7FB;">${escapeHtml(verdict || bandLabel || '')}</p>
            </td></tr>
          </table>
          ${liveBlock}
          ${pageBlock}
          ${watchBlock}
          ${artistCommentsHtml(comments)}
          ${artistSectionHtml(escapeHtml(HEAR_FEEDBACK_HEAD))}
          <p style="${body}margin:0 0 14px;">${escapeHtml(HEAR_FEEDBACK_LINE)}</p>
          <a href="${LIVE_SUBSCRIBE_URL}" style="${pill}">${SUBSCRIBE_CTA}</a>
          <p style="font-size:12.5px;line-height:1.55;color:#8A94A6;margin:12px 0 0;">${escapeHtml(HEAR_FEEDBACK_NOTE)}</p>
          ${artistSectionHtml(escapeHtml(TESTIMONIAL_HEAD + (artist ? ' for ' + artist : '')))}
          <p style="${body}margin:0 0 10px;">${escapeHtml(TESTIMONIAL_PITCH[0])}</p>
          <p style="${body}margin:0 0 14px;">${escapeHtml(TESTIMONIAL_PITCH[1])}</p>
          <a href="${TESTIMONIAL_URL}" style="${pill}">${TESTIMONIAL_CTA}</a>
          <p style="font-size:12.5px;color:#8A94A6;margin:30px 0 0;">Submit another record → <a href="https://${shareCards.SUBMIT_URL}" style="color:#4BB749;text-decoration:none;">${shareCards.SUBMIT_URL}</a></p>
        </td></tr>
      </table>
    </div>
  </div>`;
}

// Rounds eligible for an artist notice: ratified RATING rounds with votes (a Song Report
// needs a room average — Versus rounds have a split, not an average) and some contact.
const ARTIST_ELIGIBLE_SQL = `
  SELECT r.* FROM rounds r
   WHERE r.session_id = ? AND r.status = 'ratified' AND r.room_average IS NOT NULL
     AND COALESCE(r.poll_type,'rating') <> 'binary'
     AND ${ARTIST_REACHABLE_SQL('r')}
     AND EXISTS (SELECT 1 FROM votes v WHERE v.round_id = r.id AND v.taste IS NOT NULL)
   ORDER BY r.idx ASC`;

// Render + host this round's report pages, then mail them to the artist. Returns the
// hosted page URLs so the queue row can record exactly what was delivered.
// The page count varies by record (trackReportPages): conditional pages drop out and
// comments take as many as they need, so the URLs are the record of what went.
function liveReportLine(callAt, session, sched = DAILY_SCHEDULE_DEFAULTS) {
  const day = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'long' }).format(new Date(Number(callAt)));
  const scored = Number(callAt) < dropGraceEndAt(session, sched);
  return scored ? `Your record was scored live on ${day}'s stream.` : `Your record was played on ${day}'s live stream.`;
}
async function sendArtistReportEmail(round, session, dest) {
  const d = await songReportData(round, session);
  if (!d) return { ok: false, error: 'No eligible evaluations to report' };
  const pageData = trackReportPages(d);
  const pages = [];
  for (const pg of pageData) {
    const buf = await shareCards.renderPng('trackPage', pg);
    pages.push(await uploadPng(`artist/${session.id}/${round.id}-p${pg.page}.png`, buf));
  }
  const decision = d.band.headline.join(' ');
  const common = {
    title: d.title, artist: d.artist, mean: d.mean, bandLabel: d.band.label, verdict: d.band.verdict, decision, votes: d.votes,
    what: d.what, dateLabel: d.dateLabel,
    // A daily record has no replay: the Hear feedback section is where it is sent to watch.
    // A live session keeps its own replay link.
    watchUrl: isAsync(session) ? null : (session.watch_url || null),
    watchLabel: null,
    pages, comments: d.comments,
  };
  // The live stream (2026-11-22): a Go live press on the drop is the record of a stream. Pressed
  // while the drop was still being scored = "scored live"; after the tally = "played".
  if (isAsync(session)) {
    const call = await db.get('SELECT MIN(created_at) AS at FROM artist_live_calls WHERE session_id = ?', [session.id]);
    if (call && call.at) common.liveLine = liveReportLine(Number(call.at), session, await dailySchedule());
  }
  const html = artistEmailHtml(common);
  const text = artistEmailText(common);
  const r = await sendEmail(dest, `Track Report: “${d.title}” — ${decision}`, html, text, { tag: 'artist_report' });
  return r.ok ? { ok: true, pages } : { ok: false, error: r.error };
}

// Drain pending artist SMS — optionally scoped to one round (a per-round resend), one
// session (host-triggered at wrap), or across all of them (cron). A no-op outside the ET
// window: the rows simply stay pending and the cron gets them in the morning.
async function drainArtistSms({ sessionId = null, roundId = null, limit = 10 } = {}) {
  if (!withinSmsWindow()) return { sent: 0, failed: 0, held: true };
  const rows = roundId
    ? await db.all("SELECT * FROM artist_notices WHERE round_id = ? AND status = 'pending' AND channel = 'sms'", [roundId])
    : sessionId
    ? await db.all("SELECT * FROM artist_notices WHERE session_id = ? AND status = 'pending' AND channel = 'sms' ORDER BY created_at ASC LIMIT ?", [sessionId, limit])
    : await db.all("SELECT * FROM artist_notices WHERE status = 'pending' AND channel = 'sms' ORDER BY created_at ASC LIMIT ?", [limit]);
  let sent = 0, failed = 0;
  for (const row of rows) {
    // CLAIM the row before sending. Vercel states cron delivery "can occasionally invoke the
    // same scheduled run more than once", and the hourly cron overlaps the host's own
    // wrap-up drain — without this, two runs both read the row as pending and the artist
    // gets the same text twice. The conditional UPDATE makes exactly one run win.
    const claim = await db.run("UPDATE artist_notices SET status = 'sending' WHERE id = ? AND status = 'pending'", [row.id]);
    if (!claim.changes) continue; // another run already took it
    try {
      const round = await db.get('SELECT r.song_title, s.mode FROM rounds r JOIN sessions s ON s.id = r.session_id WHERE r.id = ?', [row.round_id]);
      const title = (round && round.song_title) || 'your record';
      const what = round && round.mode === 'async' ? 'A&R Meeting' : 'A&R Room';
      const body = artistNoticeSmsBody(what, title);
      const r = await sendSms(row.dest, body);
      if (r.ok) { await db.run("UPDATE artist_notices SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?", [now(), row.id]); sent++; }
      else { await db.run("UPDATE artist_notices SET status = 'failed', error = ? WHERE id = ?", [(r.error || 'send failed').slice(0, 300), row.id]); failed++; }
    } catch (e) {
      // Unknown outcome: park it as failed (visible in the panel) rather than pending —
      // re-queuing a row we may already have sent is the one thing worse than not sending.
      await db.run("UPDATE artist_notices SET status = 'failed', error = ? WHERE id = ?", [(e.message || 'error').slice(0, 300), row.id]); failed++;
    }
  }
  return { sent, failed, held: false };
}

// Enqueue one email + one SMS per eligible round that has contact info. Idempotent:
// re-running after a retroactive contact edit enqueues only the newly-reachable rounds
// (uniq_artist_notice + DO NOTHING), so nobody is double-mailed.
//
// ONE IMPLEMENTATION, TWO CALLERS — the advanceRoom discipline. The host presses a button
// at wrap-up on a live show; A&R Daily's publisher calls it from the cron. Nothing about
// the artist's mail changes between the two: it is the same template, the same queue and
// the same 026 shape. Only the trigger differs.
async function enqueueArtistNotices(sessionId, { sms = true } = {}) {
  const rounds = await db.all(ARTIST_ELIGIBLE_SQL, [sessionId]);
  let queuedEmail = 0, queuedSms = 0;
  for (const r of rounds) {
    const em = (r.artist_email || '').trim(), ph = (r.artist_phone || '').trim();
    if (em) {
      const ins = await db.run("INSERT INTO artist_notices (id, session_id, round_id, channel, dest, status, created_at) VALUES (?,?,?, 'email', ?, 'pending', ?) ON CONFLICT (round_id, channel) DO NOTHING",
        [id(12), sessionId, r.id, em, now()]);
      if (ins && ins.changes) queuedEmail++;
    }
    if (ph && sms) {
      const ins = await db.run("INSERT INTO artist_notices (id, session_id, round_id, channel, dest, status, created_at) VALUES (?,?,?, 'sms', ?, 'pending', ?) ON CONFLICT (round_id, channel) DO NOTHING",
        [id(12), sessionId, r.id, ph, now()]);
      if (ins && ins.changes) queuedSms++;
    }
  }
  return { queuedEmail, queuedSms };
}

// ===== A&R DAILY — the artist heads-up at the close =====
// Operator, 2026-09-27: when rating closes, each rated artist hears that the record "was rated
// and will appear on tomorrow's Livestream Countdown", with the operator's own line: "Tune in
// for results... have your fans tune in to participate in the comments." Email + SMS.
//
// THE SEAL: nothing here carries a score, a rank or a vote count. The stream is the reveal
// and the Track Report follows at results_at; this mail only says the record was rated.
// Eligibility is ARTIST_ELIGIBLE_SQL — the same "rated" the report uses — so a record behind
// a dead link that nobody rated is never told it was.
async function dailyStreamUrl() {
  const row = await db.get("SELECT v FROM settings WHERE k = 'daily_stream_url'");
  return (row && cleanUrl(row.v)) || LIVE_SUBSCRIBE_URL;
}

// `all` (the live-night notice, 2026-11-22): every rating record in the drop, rated or not —
// at the PUBLIC close nothing is ratified yet, and the stream plays the whole drop. The manual
// console send keeps the rated-only set (its copy says "was rated").
const ARTIST_ALL_RECORDS_SQL = `
  SELECT r.* FROM rounds r
   WHERE r.session_id = ? AND COALESCE(r.poll_type,'rating') <> 'binary'
     AND ${ARTIST_REACHABLE_SQL('r')}
   ORDER BY r.idx ASC`;
async function enqueueArtistHeadsups(sessionId, { all = false } = {}) {
  const rounds = await db.all(all ? ARTIST_ALL_RECORDS_SQL : ARTIST_ELIGIBLE_SQL, [sessionId]);
  let queued = 0;
  for (const r of rounds) {
    for (const [channel, dest] of [['email', (r.artist_email || '').trim()], ['sms', (r.artist_phone || '').trim()]]) {
      if (!dest) continue;
      const ins = await db.run(
        "INSERT INTO artist_headsups (id, session_id, round_id, channel, dest, status, created_at) VALUES (?,?,?,?,?, 'pending', ?) ON CONFLICT (round_id, channel) DO NOTHING",
        [id(12), sessionId, r.id, channel, dest, now()]);
      if (ins && ins.changes) queued++;
    }
  }
  return { queued };
}

// The heads-up (2026-10-15): the record was rated and the results come by email on the report
// day. No show to announce (the Wednesday show was retired 2026-10-23); the YouTube line stays.
// GSM-7, one segment: the report day is the only variable text besides the title.
// "tonight" when the stream is on the ET day the message goes, else the day's label.
function liveWhen(liveAt, atTs = now()) {
  return etDay(Number(liveAt)) === etDay(Number(atTs)) ? 'tonight' : 'on ' + etDayLabel(etDay(Number(liveAt)));
}
// With a live time (2026-11-22): the record is reviewed live tonight at <time>, the final
// score is on the stream — the operator's ask: give the artist a reason to watch and bring
// people. Without one, the older "rated, report on <day>" notice (manual send only).
function artistHeadsupSmsBody(title, reportAt, liveAt = null, atTs = now()) {
  if (liveAt) {
    const when = `${liveWhen(liveAt, atTs)} at ${etClockPlain(liveAt)}`;
    const frame = (t) => `"${t}" is being reviewed live ${when}. Final score on the stream. Watch: ${LIVE_SUBSCRIBE_SHORT} Reply STOP to opt out.`;
    return frame(fitSmsTitle(title, SMS_SINGLE_SEGMENT - frame('').length));
  }
  const day = reportAt ? etDayLabel(etDay(Number(reportAt))) : null;
  const frame = (t) => `"${t}" was rated by the A&R Team. Report by email${day ? ' ' + day : ''}. Subscribe + hit the bell: ${LIVE_SUBSCRIBE_SHORT} Reply STOP to opt out.`;
  return frame(fitSmsTitle(title, SMS_SINGLE_SEGMENT - frame('').length));
}
function artistHeadsupContent({ title, artist, reportAt, streamUrl, liveAt = null, atTs = now() }) {
  const reportLine = reportAt ? `Your full Track Report arrives by email on ${etDayLabel(etDay(Number(reportAt)))}.` : '';
  if (liveAt) {
    const when = liveWhen(liveAt, atTs);
    return {
      subject: `“${title}” is being reviewed live ${when}`,
      lead: `Your record is being reviewed live ${when}.`,
      body: `“${title}”${artist ? ' by ' + artist : ''} is being reviewed live ${when} at ${etClockPlain(liveAt)}. The final score is given on the stream.`,
      tune: 'Watch and bring your fans to the comments.',
      report: reportLine,
      streamUrl,
    };
  }
  return {
    subject: `“${title}” was rated by the A&R Team`,
    lead: 'Your song was rated.',
    body: `“${title}”${artist ? ' by ' + artist : ''} was rated by the A&R Team.${reportLine ? ' ' + reportLine : ''}`,
    tune: SUBSCRIBE_LINE,
    report: '',
    streamUrl,
  };
}
function artistHeadsupHtml(c) {
  return `<div style="background:#17191D;padding:26px 12px;font-family:'Open Sans',Helvetica,Arial,sans-serif;color:#F6F7FB;">
    <div style="max-width:600px;margin:0 auto;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#0D0E12" style="background:#0D0E12;border-radius:12px 12px 0 0;">
        <tr><td align="center" style="padding:20px 16px 18px;">
          <img src="https://makinitmag.com/sites/all/themes/mim2/images/mim-logo-email.png" alt="Makin' It Magazine" width="190" style="display:block;border:0;width:190px;max-width:70%;height:auto;margin:0 auto;">
          <p style="margin:14px 0 0;font-size:11px;letter-spacing:2.5px;text-transform:uppercase;color:#4BB749;font-weight:bold;">The A&amp;R Meeting</p>
        </td></tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#17191D" style="background:#17191D;border:1px solid #2C2F34;border-top:0;border-radius:0 0 12px 12px;">
        <tr><td style="padding:22px 18px 24px;text-align:center;">
          <h1 style="font-size:24px;line-height:1.25;margin:0 0 12px;color:#F6F7FB;">${escapeHtml(c.lead)}</h1>
          <p style="font-size:14px;line-height:1.6;color:#B0B7C3;margin:0 0 12px;">${escapeHtml(c.body)}</p>
          <p style="font-size:14px;line-height:1.6;color:#F6F7FB;font-weight:bold;margin:0 0 6px;">${escapeHtml(c.tune)}</p>
          <p style="font-size:14px;line-height:1.6;color:#B0B7C3;margin:0 0 14px;">${escapeHtml(SUBSCRIBE_LINE)}</p>
          <p style="margin:6px 0 14px;"><a href="${LIVE_SUBSCRIBE_URL}" style="display:inline-block;background:#4BB749;color:#0D0E12;border-radius:24px;padding:12px 24px;font-size:13px;font-weight:bold;text-decoration:none;">${SUBSCRIBE_CTA}</a></p>
          ${c.report ? `<p style="font-size:12.5px;line-height:1.55;color:#8A94A6;margin:0;">${escapeHtml(c.report)}</p>` : ''}
          <p style="font-size:12.5px;color:#8A94A6;margin:20px 0 0;">Submit another record → <a href="https://${shareCards.SUBMIT_URL}" style="color:#4BB749;text-decoration:none;">${shareCards.SUBMIT_URL}</a></p>
        </td></tr>
      </table>
    </div>
  </div>`;
}
const artistHeadsupText = (c) => [c.lead, '', c.body, '', c.tune, SUBSCRIBE_LINE, `${SUBSCRIBE_CTA}: ${LIVE_SUBSCRIBE_URL}`,
  ...(c.report ? ['', c.report] : []), '', `Submit another record: https://${shareCards.SUBMIT_URL}`].join('\n');

// Same claim discipline as drainArtistEmail / drainArtistSms: pending -> sending before the
// send, an unknown outcome parks as failed, never back to pending. SMS holds outside the ET
// window (the row stays pending and a later tick sends it).
async function drainArtistHeadsups({ sessionId, limit = 20, deadline = null } = {}) {
  const session = await db.get('SELECT * FROM sessions WHERE id = ?', [sessionId]);
  if (!session) return { sent: 0, failed: 0 };
  // The report has gone out (results_at): "your Track Report arrives on <day>" is no longer
  // true. Anything still pending is left, not sent late. (Was the stream time until the daily
  // stream was retired, 2026-10-15.)
  const reportAt = Number(session.results_at) || null;
  const liveAt = dropLiveAt(session, await dailySchedule());
  const until = liveAt || reportAt;
  if (!until || now() >= until) return { sent: 0, failed: 0, stale: true };
  const smsOk = withinSmsWindow();
  const rows = await db.all(
    `SELECT h.*, r.song_title, r.song_artist FROM artist_headsups h JOIN rounds r ON r.id = h.round_id
      WHERE h.session_id = ? AND h.status = 'pending' ${smsOk ? '' : "AND h.channel = 'email'"}
      ORDER BY h.created_at ASC LIMIT ?`, [sessionId, limit]);
  const streamUrl = await dailyStreamUrl();
  let sent = 0, failed = 0;
  for (const row of rows) {
    if (deadline && Date.now() > deadline) break;
    const claim = await db.run("UPDATE artist_headsups SET status = 'sending' WHERE id = ? AND status = 'pending'", [row.id]);
    if (!claim.changes) continue;
    try {
      const title = row.song_title || 'your record';
      const r = row.channel === 'sms'
        ? await sendSms(row.dest, artistHeadsupSmsBody(title, reportAt, liveAt))
        : await (async () => {
            const c = artistHeadsupContent({ title, artist: row.song_artist, reportAt, streamUrl, liveAt });
            return sendEmail(row.dest, c.subject, artistHeadsupHtml(c), artistHeadsupText(c), { tag: 'artist_headsup' });
          })();
      if (r.ok) { await db.run("UPDATE artist_headsups SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?", [now(), row.id]); sent++; }
      else { await db.run("UPDATE artist_headsups SET status = 'failed', error = ? WHERE id = ?", [(r.error || 'send failed').slice(0, 300), row.id]); failed++; }
    } catch (e) {
      await db.run("UPDATE artist_headsups SET status = 'failed', error = ? WHERE id = ?", [(e.message || 'error').slice(0, 300), row.id]); failed++;
    }
  }
  return { sent, failed };
}

// ===== "We're live" to the artists (051) =====
// Operator, 2026-10-25: the daily drop is played on a live stream, and one button tells every
// artist in the drop "we're live reviewing music now" by email and text, linking
// makinitmag.com/live. Every record counts, rated or not (the drop is usually still open), but
// reference tracks and Versus rounds never do. One message per ADDRESS per press: an artist with
// two records hears once, about their first record in the drop.
//
// THE SEAL: nothing here carries a score, a rank or a vote count. It only says we're live.
// QUIET HOURS DO NOT APPLY (operator, 2026-10-25): the host presses it when the stream starts,
// so the texts go then, whatever the hour. The other artist texts keep the ET window.
// `scoring` (2026-11-22): the drop is still being scored (async_state 'open' — the admin
// window, or the open day) so the operator's votes count and the final result is given on the
// stream. After the tally the stream is a replay, and the message says "playing", not
// "reviewing": by then the artist already holds the score.
function liveCallSmsBody(title, scoring = false) {
  const frame = scoring
    ? (t) => `Makin' It: We're live now scoring "${t}". The final result is on the stream. Watch: ${LIVE_SUBSCRIBE_SHORT} Reply STOP to opt out.`
    : (t) => `Makin' It: We're live now playing "${t}". Watch: ${LIVE_SUBSCRIBE_SHORT} Reply STOP to opt out.`;
  return frame(fitSmsTitle(title, SMS_SINGLE_SEGMENT - frame('').length));
}
function liveCallContent({ title, artist, scoring = false }) {
  const rec = `“${title}”${artist ? ' by ' + artist : ''}`;
  return {
    subject: scoring ? "We're live now, scoring your record" : "We're live now, playing your record",
    lead: "We're live now.",
    body: scoring
      ? `We're scoring records live right now, including ${rec}. The final result is given on the stream.`
      : `We're playing records live right now, including ${rec}.`,
    tune: 'Watch, and bring your fans to the comments.',
  };
}
function liveCallHtml(c) {
  return `<div style="background:#17191D;padding:26px 12px;font-family:'Open Sans',Helvetica,Arial,sans-serif;color:#F6F7FB;">
    <div style="max-width:600px;margin:0 auto;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#0D0E12" style="background:#0D0E12;border-radius:12px 12px 0 0;">
        <tr><td align="center" style="padding:20px 16px 18px;">
          <img src="https://makinitmag.com/sites/all/themes/mim2/images/mim-logo-email.png" alt="Makin' It Magazine" width="190" style="display:block;border:0;width:190px;max-width:70%;height:auto;margin:0 auto;">
          <p style="margin:14px 0 0;font-size:11px;letter-spacing:2.5px;text-transform:uppercase;color:#4BB749;font-weight:bold;">The A&amp;R Meeting</p>
        </td></tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#17191D" style="background:#17191D;border:1px solid #2C2F34;border-top:0;border-radius:0 0 12px 12px;">
        <tr><td style="padding:22px 18px 24px;text-align:center;">
          <h1 style="font-size:24px;line-height:1.25;margin:0 0 12px;color:#F6F7FB;">${escapeHtml(c.lead)}</h1>
          <p style="font-size:14px;line-height:1.6;color:#B0B7C3;margin:0 0 12px;">${escapeHtml(c.body)}</p>
          <p style="font-size:14px;line-height:1.6;color:#F6F7FB;font-weight:bold;margin:0 0 6px;">${escapeHtml(c.tune)}</p>
          <p style="margin:10px 0 8px;"><a href="${LIVE_SUBSCRIBE_URL}" style="display:inline-block;background:#4BB749;color:#0D0E12;border-radius:24px;padding:12px 24px;font-size:13px;font-weight:bold;text-decoration:none;">Watch live</a></p>
          <p style="font-size:12.5px;color:#B0B7C3;margin:0 0 14px;">${LIVE_SUBSCRIBE_SHORT}</p>
          <p style="font-size:12.5px;line-height:1.55;color:#8A94A6;margin:0;">${escapeHtml(SUBSCRIBE_LINE)}</p>
        </td></tr>
      </table>
    </div>
  </div>`;
}
const liveCallText = (c) => [c.lead, '', c.body, '', c.tune, `Watch live: ${LIVE_SUBSCRIBE_URL}`, '', SUBSCRIBE_LINE].join('\n');

// Who a press reaches. Pure over the rounds so the test can pin the dedupe; the route masks.
function liveCallPlan(rounds) {
  const seenEmail = new Map(), seenPhone = new Map();
  const records = [], emails = [], phones = [];
  rounds.forEach((r, i) => {
    const rec = { n: i + 1, roundId: r.id, title: r.song_title || '', artist: r.song_artist || '', email: 'none', sms: 'none' };
    records.push(rec);
    if (Number(r.is_reference) === 1) { rec.email = rec.sms = 'reference'; return; }
    if (isIndustry(r)) { rec.email = rec.sms = 'industry'; return; }
    const em = String(r.artist_email || '').trim();
    const emKey = em.toLowerCase();
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) {
      if (seenEmail.has(emKey)) rec.email = 'same:' + seenEmail.get(emKey);
      else { seenEmail.set(emKey, rec.n); rec.email = em; emails.push({ dest: em, round: r }); }
    }
    const ph = smsNormalize(r.artist_phone);
    if (ph) {
      if (seenPhone.has(ph)) rec.sms = 'same:' + seenPhone.get(ph);
      else { seenPhone.set(ph, rec.n); rec.sms = ph; phones.push({ dest: ph, round: r }); }
    }
  });
  return { records, emails, phones };
}
async function liveCallRounds(sessionId) {
  return db.all(
    `SELECT id, idx, song_title, song_artist, artist_email, artist_phone, is_reference, artist_side FROM rounds
      WHERE session_id = ? AND COALESCE(poll_type,'rating') <> 'binary'
      ORDER BY CASE WHEN idx IS NULL THEN 1 ELSE 0 END, idx ASC, created_at ASC`, [sessionId]);
}

// One press = one call_no. The rows are written first and then sent with a claim (pending ->
// sending), the same discipline as every other artist queue, so two tabs or a double click
// can't text anyone twice; a later request drains what a deadline left behind.
async function enqueueLiveCall(sessionId, byUid) {
  const plan = liveCallPlan(await liveCallRounds(sessionId));
  const last = await db.get('SELECT MAX(call_no) AS n FROM artist_live_calls WHERE session_id = ?', [sessionId]);
  const callNo = (Number(last && last.n) || 0) + 1;
  const at = now();
  for (const [channel, list] of [['email', plan.emails], ['sms', plan.phones]]) {
    for (const x of list) {
      await db.run(
        `INSERT INTO artist_live_calls (id, session_id, call_no, round_id, channel, dest, status, by_uid, created_at)
         VALUES (?,?,?,?,?,?, 'pending', ?, ?) ON CONFLICT (session_id, call_no, channel, dest) DO NOTHING`,
        [id(12), sessionId, callNo, x.round.id, channel, x.dest, byUid || null, at]);
    }
  }
  return { callNo, emails: plan.emails.length, texts: plan.phones.length };
}
async function drainLiveCall({ sessionId, deadline = null } = {}) {
  const lcSession = await db.get('SELECT async_state FROM sessions WHERE id = ?', [sessionId]);
  const scoring = !!(lcSession && lcSession.async_state === 'open');
  const rows = await db.all(
    `SELECT c.*, r.song_title, r.song_artist FROM artist_live_calls c LEFT JOIN rounds r ON r.id = c.round_id
      WHERE c.session_id = ? AND c.status = 'pending' ORDER BY c.call_no ASC, c.channel ASC, c.created_at ASC LIMIT 60`, [sessionId]);
  let sent = 0, failed = 0;
  for (const row of rows) {
    if (deadline && Date.now() > deadline) break;
    const claim = await db.run("UPDATE artist_live_calls SET status = 'sending' WHERE id = ? AND status = 'pending'", [row.id]);
    if (!claim.changes) continue;
    try {
      const title = row.song_title || 'your record';
      const r = row.channel === 'sms'
        ? await sendSms(row.dest, liveCallSmsBody(title, scoring))
        : await (async () => {
            const c = liveCallContent({ title, artist: row.song_artist, scoring });
            return sendEmail(row.dest, c.subject, liveCallHtml(c), liveCallText(c), { tag: 'artist_live' });
          })();
      if (r.ok) { await db.run("UPDATE artist_live_calls SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?", [now(), row.id]); sent++; }
      else { await db.run("UPDATE artist_live_calls SET status = 'failed', sent_at = ?, error = ? WHERE id = ?", [now(), (r.error || 'send failed').slice(0, 300), row.id]); failed++; }
    } catch (e) {
      await db.run("UPDATE artist_live_calls SET status = 'failed', sent_at = ?, error = ? WHERE id = ?", [now(), (e.message || 'error').slice(0, 300), row.id]); failed++;
    }
  }
  return { sent, failed };
}
// What the console card shows: who a press would reach (masked) and every press so far.
async function liveCallState(session) {
  const plan = liveCallPlan(await liveCallRounds(session.id));
  const mask = (v, ch) => v === 'none' || v === 'reference' || /^same:/.test(v) ? v : (ch === 'sms' ? maskPhone(v) : maskEmail(v));
  const rows = await db.all('SELECT call_no, channel, dest, status, error, created_at, sent_at FROM artist_live_calls WHERE session_id = ? ORDER BY call_no ASC', [session.id]);
  const calls = [];
  for (const r of rows) {
    let c = calls.find(x => x.callNo === Number(r.call_no));
    if (!c) { c = { callNo: Number(r.call_no), startedAt: Number(r.created_at), emailsSent: 0, textsSent: 0, failed: [], pending: 0, lastAt: null }; calls.push(c); }
    if (r.status === 'sent') r.channel === 'sms' ? c.textsSent++ : c.emailsSent++;
    else if (r.status === 'failed') c.failed.push({ channel: r.channel, to: r.channel === 'sms' ? maskPhone(r.dest) : maskEmail(r.dest), error: r.error || 'send failed' });
    else c.pending++;
    if (r.sent_at && Number(r.sent_at) > (c.lastAt || 0)) c.lastAt = Number(r.sent_at);
  }
  calls.forEach(c => { c.startedLabel = dropLogWhen(c.startedAt); c.lastLabel = c.lastAt ? dropLogWhen(c.lastAt) : null; });
  return {
    sessionId: session.id, link: LIVE_SUBSCRIBE_SHORT,
    artists: plan.records.filter(r => r.email !== 'reference').length,
    emails: plan.emails.length, texts: plan.phones.length,
    noContact: plan.records.filter(r => r.email === 'none' && r.sms === 'none').length,
    records: plan.records.map(r => ({ n: r.n, title: r.title, artist: r.artist, email: mask(r.email, 'email'), sms: mask(r.sms, 'sms') })),
    calls,
  };
}

// ===== Notify a chart's list (054) =====
// Operator, 2026-11-12: "send email and SMS to everyone who made the HOT 100 list, or any list I
// create from a chart." The audience IS the chart the Charts screen is showing — the same query
// string that drives the table, the CSV and the carousel — so the people told are exactly the
// people on the slides. Rows under the floor are out; reference tracks never chart. A record
// chart notifies ARTISTS (the contact on the round, like the Go live card); an A&R chart
// notifies A&Rs (users, with their opt-outs, bounces and SMS consent honoured, like the mass
// announcement). One message per ADDRESS per send: an artist with two charting records hears
// once, about the higher one.
//
// The list is identified by its canonical chart query (`chartListKey`), not a stored roster:
// "the same list" is reproducible from the console, and the send history keeps what went to
// whom. Artist texts keep the ET window (held, drained by the hourly cron); A&R texts go when
// pressed, as announcements do. No score or vote count rides along unless the chart asked for
// scores — the message is the operator's own words with merge tokens.
const CHART_TOKEN_RE = /\[\s*(first\s*name|name|artist|title|rank|chart\s*name|post\s*link)\s*\]/gi;
const CHART_NOTICE_BODY_MAX = 6000;
function renderChartTokens(text, vals, html) {
  const key = k => k.toLowerCase().replace(/\s+/g, '');
  const out = [];
  let last = 0;
  const src = String(text == null ? '' : text);
  for (const m of src.matchAll(CHART_TOKEN_RE)) {
    out.push(html ? escapeHtml(src.slice(last, m.index)) : src.slice(last, m.index));
    const k = key(m[1]);
    const v = k === 'firstname' ? vals.firstName : k === 'name' ? vals.name : k === 'artist' ? vals.artist
      : k === 'title' ? vals.title : k === 'rank' ? vals.rank : k === 'chartname' ? vals.chartName : vals.postLink;
    const s = v == null ? '' : String(v);
    if (html && k === 'postlink' && s) out.push(`<a href="${escapeHtml(s)}" style="color:#4bb749">${escapeHtml(s)}</a>`);
    else out.push(html ? escapeHtml(s) : s);
    last = m.index + m[0].length;
  }
  out.push(html ? escapeHtml(src.slice(last)) : src.slice(last));
  return out.join('');
}
// What makes a list the same list: everything that decides MEMBERSHIP. Order, per-slide and
// "show scores" change how it prints, not who is on it, so they stay out.
function chartListKey(q) {
  const parts = ['mode=' + q.mode, 'scope=' + q.scope];
  if (q.scope === 'series') parts.push('seriesId=' + (q.seriesId || ''));
  else if (q.scope === 'range') parts.push('from=' + q.from, 'to=' + q.to);
  else if (q.scope === 'month') parts.push('month=' + (q.month || ''));
  else if (q.scope === 'last') parts.push('lastN=' + q.lastN);
  parts.push('limit=' + q.limit);
  if (q.mode === 'ars') parts.push('sort=' + q.sort, 'minRounds=' + q.minRounds);
  else parts.push('minVotes=' + q.minVotes, 'dedupe=' + (q.dedupe ? 1 : 0));
  return parts.join('&');
}
const chartListLabel = (data) => `${data.title} — ${data.scope.label}`;
const CHART_EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
// Who a send reaches. `people` is every charting row with what happens to its email and
// its phone ('none' | 'same:<rank>' | 'opted out' | 'bounced' | 'no consent' | the address);
// `emails` / `phones` are the deduped recipients in rank order. Pure over the rows + a
// contact map so the test can pin the dedupe; the route masks before it answers.
function chartNoticePlanFrom(data, contacts) {
  const rows = (data.order === 'countdown' ? data.rows.slice().reverse() : data.rows);
  const seenEmail = new Map(), seenPhone = new Map();
  const people = [], emails = [], phones = [];
  for (const r of rows) {
    const c = contacts.get(data.mode === 'ars' ? r.id : r.roundId) || {};
    const p = data.mode === 'ars'
      ? { rank: r.rank, uid: r.id, name: r.name || 'A&R', title: '', artist: '', email: 'none', sms: 'none' }
      : { rank: r.rank, roundId: r.roundId, name: r.artist || '', title: r.title || '', artist: r.artist || '', email: 'none', sms: 'none' };
    people.push(p);
    const em = String(c.email || '').trim();
    if (CHART_EMAIL_RE.test(em)) {
      const k = em.toLowerCase();
      if (c.optOut) p.email = 'opted out';
      else if (c.bounced) p.email = 'bounced';
      else if (seenEmail.has(k)) p.email = 'same:' + seenEmail.get(k);
      else { seenEmail.set(k, p.rank); p.email = em; emails.push({ dest: em, person: p }); }
    }
    const ph = smsNormalize(c.phone);
    if (ph) {
      if (data.mode === 'ars' && !c.consent) p.sms = 'no consent';
      else if (seenPhone.has(ph)) p.sms = 'same:' + seenPhone.get(ph);
      else { seenPhone.set(ph, p.rank); p.sms = ph; phones.push({ dest: ph, person: p }); }
    }
  }
  return { mode: data.mode, people, emails, phones };
}
async function chartNoticeContacts(data) {
  const map = new Map();
  if (data.mode === 'ars') {
    const ids = data.rows.map(r => r.id).filter(Boolean);
    if (!ids.length) return map;
    const ph = ids.map(() => '?').join(',');
    // The phone falls back to the latest participant row the way the contact export does;
    // consent and the kill switches are on users, the only place they are recorded.
    const rows = await db.all(
      `SELECT u.uid, u.email, u.sms_marketing_consent AS consent, u.email_opt_out, u.email_bounced_at,
              COALESCE(NULLIF(TRIM(u.phone), ''),
                       (SELECT NULLIF(TRIM(p.phone), '') FROM participants p
                         WHERE p.user_id = u.uid AND NULLIF(TRIM(p.phone), '') IS NOT NULL
                         ORDER BY p.created_at DESC LIMIT 1)) AS phone
         FROM users u WHERE u.uid IN (${ph})`, ids);
    for (const r of rows) map.set(r.uid, { email: r.email || '', phone: r.phone || '', consent: Number(r.consent) === 1,
      optOut: Number(r.email_opt_out) === 1, bounced: !!r.email_bounced_at });
  } else {
    const ids = data.rows.map(r => r.roundId).filter(Boolean);
    if (!ids.length) return map;
    const ph = ids.map(() => '?').join(',');
    const rows = await db.all(`SELECT id, artist_email, artist_phone FROM rounds WHERE id IN (${ph})`, ids);
    for (const r of rows) map.set(r.id, { email: r.artist_email || '', phone: r.artist_phone || '' });
  }
  return map;
}
async function chartNoticePlan(data) {
  return chartNoticePlanFrom(data, await chartNoticeContacts(data));
}
// One message, rendered for ONE recipient. Shared by the send loop and "send test to me".
// Artists get the Meeting's email frame (the Go live card's); A&Rs get the announcement frame
// with the manage/unsubscribe footer their uid signs. The SMS always carries a way out.
function chartNoticeVals(send, rcpt) {
  const name = rcpt.name || '';
  return {
    firstName: firstNameOf(name) || (send.mode === 'ars' ? 'A&R' : ''),
    name, artist: rcpt.artist || name, title: rcpt.title || '', rank: rcpt.rank == null ? '' : '#' + rcpt.rank,
    chartName: send.list_label, postLink: send.post_url || '',
  };
}
function chartNoticeRender(send, rcpt, base) {
  const vals = chartNoticeVals(send, rcpt);
  const subject = renderChartTokens(send.subject || send.list_label, vals, false);
  const bodyText = renderChartTokens(send.body || '', vals, false);
  const bodyHtml = renderChartTokens(send.body || '', vals, true).replace(/\n/g, '<br>');
  const smsText = renderChartTokens(send.sms_body || '', vals, false);
  const post = send.post_url || '';
  const cta = post ? `<p style="margin:16px 0 8px;"><a href="${escapeHtml(post)}" style="display:inline-block;background:#4BB749;color:#0D0E12;border-radius:24px;padding:12px 24px;font-size:13px;font-weight:bold;text-decoration:none;">See the post</a></p>` : '';
  if (send.mode === 'ars') {
    const manage = notifyManageUrl(base, rcpt.uid);
    const html = `<div style="background:#0d0b16;padding:32px 20px;font-family:sans-serif">
      <div style="max-width:520px;margin:0 auto;background:#171328;border:1px solid #2e2750;border-radius:16px;padding:26px">
        <p style="font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:#4bb749;font-weight:700;margin:0 0 14px">${escapeHtml(send.list_label)}</p>
        <div style="font-size:15px;line-height:1.6;color:#f3f0fb">${bodyHtml}</div>${cta}
        <p style="font-size:12px;color:#6f688f;margin:22px 0 0">Makin' It Magazine · The A&amp;R Team · <a href="https://anr.makinitmag.com" style="color:#6d5fe0">anr.makinitmag.com</a></p>
        ${notifyFooterHtml(manage)}
      </div></div>`;
    return { subject, html, text: `${bodyText}${post ? '\n\n' + post : ''}\n\n${notifyFooterText(manage)}`, sms: `${smsText}\n${smsFooter(manage)}`, manage };
  }
  const html = `<div style="background:#17191D;padding:26px 12px;font-family:'Open Sans',Helvetica,Arial,sans-serif;color:#F6F7FB;">
    <div style="max-width:600px;margin:0 auto;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#0D0E12" style="background:#0D0E12;border-radius:12px 12px 0 0;">
        <tr><td align="center" style="padding:20px 16px 18px;">
          <img src="https://makinitmag.com/sites/all/themes/mim2/images/mim-logo-email.png" alt="Makin' It Magazine" width="190" style="display:block;border:0;width:190px;max-width:70%;height:auto;margin:0 auto;">
          <p style="margin:14px 0 0;font-size:11px;letter-spacing:2.5px;text-transform:uppercase;color:#4BB749;font-weight:bold;">${escapeHtml(send.list_label)}</p>
        </td></tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#17191D" style="background:#17191D;border:1px solid #2C2F34;border-top:0;border-radius:0 0 12px 12px;">
        <tr><td style="padding:22px 18px 24px;">
          <div style="font-size:15px;line-height:1.6;color:#F6F7FB;">${bodyHtml}</div>${cta}
          <p style="font-size:12.5px;line-height:1.55;color:#8A94A6;margin:18px 0 0;">${escapeHtml(SUBSCRIBE_LINE)} <a href="${LIVE_SUBSCRIBE_URL}" style="color:#4BB749">${LIVE_SUBSCRIBE_SHORT}</a></p>
        </td></tr>
      </table>
    </div>
  </div>`;
  const sms = /\bSTOP\b/i.test(smsText) ? smsText : `${smsText} Reply STOP to opt out.`;
  return { subject, html, text: `${bodyText}${post ? '\n\n' + post : ''}\n\n${SUBSCRIBE_LINE} ${LIVE_SUBSCRIBE_URL}`, sms, manage: null };
}
async function enqueueChartNotice({ q, data, plan, admin, subject, body, sms, wantEmail, wantSms, postUrl }) {
  const sendId = id(12), at = now();
  await db.run(
    `INSERT INTO chart_notices (id, list_key, list_label, mode, subject, body, sms_body, post_url, by_uid, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [sendId, chartListKey(q), chartListLabel(data), data.mode, subject || null, body || null, sms || null, postUrl || null, admin.uid, at]);
  // Rows go in 50 to a statement: one INSERT per recipient was ~200 round trips to Neon on a
  // HOT 100, which ate most of the request's 30s before a single message went out (2026-11-21).
  let emails = 0, texts = 0;
  const all = [];
  for (const [channel, list] of [['email', wantEmail ? plan.emails : []], ['sms', wantSms ? plan.phones : []]]) {
    for (const x of list) { all.push([channel, x]); channel === 'sms' ? texts++ : emails++; }
  }
  for (let i = 0; i < all.length; i += 50) {
    const chunk = all.slice(i, i + 50), params = [];
    for (const [channel, x] of chunk) {
      const p = x.person;
      params.push(id(12), sendId, channel, x.dest, p.uid || null, p.roundId || null, p.rank, p.name || null, p.title || null, p.artist || null, at);
    }
    await db.run(
      `INSERT INTO chart_notice_rcpts (id, send_id, channel, dest, uid, round_id, rank, name, title, artist, status, created_at)
       VALUES ${chunk.map(() => "(?,?,?,?,?,?,?,?,?,?,'pending',?)").join(',')} ON CONFLICT (send_id, channel, dest) DO NOTHING`, params);
  }
  return { sendId, emails, texts };
}
// Send what is pending. Artist texts (a records list) wait for the ET window — this is the one
// queue here that the hourly cron drains too; A&R texts go now, as announcements do.
async function drainChartNotices({ listKey = null, deadline = null, limit = 60, base = null } = {}) {
  const rows = listKey
    ? await db.all(`SELECT r.*, n.mode, n.list_label, n.subject, n.body, n.sms_body, n.post_url FROM chart_notice_rcpts r JOIN chart_notices n ON n.id = r.send_id
                     WHERE n.list_key = ? AND r.status = 'pending' ORDER BY r.created_at ASC, r.channel ASC, r.rank ASC LIMIT ?`, [listKey, limit])
    : await db.all(`SELECT r.*, n.mode, n.list_label, n.subject, n.body, n.sms_body, n.post_url FROM chart_notice_rcpts r JOIN chart_notices n ON n.id = r.send_id
                     WHERE r.status = 'pending' ORDER BY r.created_at ASC, r.channel ASC, r.rank ASC LIMIT ?`, [limit]);
  let sent = 0, failed = 0, held = 0;
  const b = base || publicBase();
  for (const row of rows) {
    if (deadline && Date.now() > deadline) break;
    if (row.channel === 'sms' && row.mode !== 'ars' && !withinSmsWindow()) { held++; continue; }
    const claim = await db.run("UPDATE chart_notice_rcpts SET status = 'sending' WHERE id = ? AND status = 'pending'", [row.id]);
    if (!claim.changes) continue;
    try {
      const m = chartNoticeRender(row, row, b);
      const r = row.channel === 'sms' ? await sendSms(row.dest, m.sms)
        : await sendEmail(row.dest, m.subject, m.html, m.text, row.mode === 'ars' ? notifySendOpts(b, row.uid, 'chart_notice') : { tag: 'chart_notice' });
      if (row.channel === 'email' && row.mode === 'ars') await noteEmailOutcome(row.dest, r);
      if (r.ok) { await db.run("UPDATE chart_notice_rcpts SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?", [now(), row.id]); sent++; }
      else { await db.run("UPDATE chart_notice_rcpts SET status = 'failed', sent_at = ?, error = ? WHERE id = ?", [now(), (r.error || 'send failed').slice(0, 300), row.id]); failed++; }
    } catch (e) {
      await db.run("UPDATE chart_notice_rcpts SET status = 'failed', sent_at = ?, error = ? WHERE id = ?", [now(), (e.message || 'error').slice(0, 300), row.id]); failed++;
    }
  }
  return { sent, failed, held };
}
// What the console shows: who a send would reach (masked), every send to this list, and the
// lists sent to lately (so "any list I create" is a click away again).
async function chartNoticeState(q, data, plan) {
  const listKey = chartListKey(q);
  const mask = (v, ch) => /^(none|same:|opted out|bounced|no consent)/.test(v) ? v : (ch === 'sms' ? maskPhone(v) : maskEmail(v));
  const rows = await db.all(
    `SELECT n.id AS send_id, n.subject, n.post_url, n.created_at AS started_at, n.mode, r.channel, r.dest, r.status, r.error, r.sent_at
       FROM chart_notices n LEFT JOIN chart_notice_rcpts r ON r.send_id = n.id WHERE n.list_key = ? ORDER BY n.created_at ASC`, [listKey]);
  const sends = [];
  for (const r of rows) {
    let c = sends.find(x => x.sendId === r.send_id);
    if (!c) { c = { sendId: r.send_id, subject: r.subject || '', postUrl: r.post_url || '', startedAt: Number(r.started_at), emailsSent: 0, textsSent: 0, failed: [], stuck: [], pending: 0, held: 0, lastAt: null }; sends.push(c); }
    if (!r.channel) continue;
    if (r.status === 'sent') r.channel === 'sms' ? c.textsSent++ : c.emailsSent++;
    else if (r.status === 'failed') c.failed.push({ channel: r.channel, to: r.channel === 'sms' ? maskPhone(r.dest) : maskEmail(r.dest), error: r.error || 'send failed' });
    // 'sending' = claimed but never finished: the request died mid-send (Vercel's 30s cap).
    // Nothing retries it on its own (it may or may not have arrived), so the card lists it.
    else if (r.status === 'sending') c.stuck.push({ channel: r.channel, to: r.channel === 'sms' ? maskPhone(r.dest) : maskEmail(r.dest) });
    else { c.pending++; if (r.channel === 'sms' && r.mode !== 'ars') c.held++; }
    if (r.sent_at && Number(r.sent_at) > (c.lastAt || 0)) c.lastAt = Number(r.sent_at);
  }
  sends.forEach(c => { c.startedLabel = dropLogWhen(c.startedAt); c.lastLabel = c.lastAt ? dropLogWhen(c.lastAt) : null; });
  const recent = await db.all(
    `SELECT list_key, MAX(list_label) AS list_label, MAX(created_at) AS last_at, COUNT(*) AS sends FROM chart_notices GROUP BY list_key ORDER BY MAX(created_at) DESC LIMIT 10`);
  return {
    listKey, listLabel: chartListLabel(data), mode: data.mode,
    people: plan.people.length, emails: plan.emails.length, texts: plan.phones.length,
    noContact: plan.people.filter(p => p.email === 'none' && p.sms === 'none').length,
    smsWindow: { open: withinSmsWindow(), from: SMS_WINDOW_START_LABEL, to: SMS_WINDOW_END_LABEL, holds: data.mode !== 'ars' },
    rows: plan.people.map(p => ({ rank: p.rank, name: p.name, title: p.title, artist: p.artist, email: mask(p.email, 'email'), sms: mask(p.sms, 'sms') })),
    sends,
    recent: recent.map(r => ({ listKey: r.list_key, label: r.list_label, lastAt: Number(r.last_at), lastLabel: dropLogWhen(Number(r.last_at)), sends: Number(r.sends) })),
  };
}

// The email half of the artist queue, with a CLAIM — the sibling of drainArtistSms.
//
// It had none: tolerable while a human clicked the button, a double-send bug the moment a
// cron drives it, and there is no unsend. Two invocations of the same scheduled run would
// both read a row as pending and mail the artist their report twice. The conditional
// UPDATE makes exactly one win. Extracting it fixes that for the existing route too.
async function drainArtistEmail({ sessionId = null, limit = 4, deadline = null } = {}) {
  const rows = sessionId
    ? await db.all("SELECT * FROM artist_notices WHERE session_id = ? AND status = 'pending' AND channel = 'email' ORDER BY created_at ASC LIMIT ?", [sessionId, limit])
    : await db.all("SELECT * FROM artist_notices WHERE status = 'pending' AND channel = 'email' ORDER BY created_at ASC LIMIT ?", [limit]);
  let sent = 0, failed = 0;
  for (const row of rows) {
    // Each of these renders and uploads 2-3 report PNGs at ~3-6s, so the budget is checked
    // per item rather than per batch.
    if (deadline && Date.now() > deadline) break;
    const claim = await db.run("UPDATE artist_notices SET status = 'sending' WHERE id = ? AND status = 'pending'", [row.id]);
    if (!claim.changes) continue;
    try {
      const session = await db.get('SELECT * FROM sessions WHERE id = ?', [row.session_id]);
      const round = await db.get('SELECT * FROM rounds WHERE id = ?', [row.round_id]);
      const out = await sendArtistReportEmail(round, session, row.dest);
      if (out.ok) { await db.run("UPDATE artist_notices SET status = 'sent', report_urls = ?, sent_at = ?, error = NULL WHERE id = ?", [JSON.stringify(out.pages), now(), row.id]); sent++; }
      else { await db.run("UPDATE artist_notices SET status = 'failed', error = ? WHERE id = ?", [(out.error || 'send failed').slice(0, 300), row.id]); failed++; }
    } catch (e) {
      // Unknown outcome parks as failed (visible in the panel) rather than back to pending:
      // re-queuing a row we may already have sent is the one thing worse than not sending.
      await db.run("UPDATE artist_notices SET status = 'failed', error = ? WHERE id = ?", [(e.message || 'error').slice(0, 300), row.id]); failed++;
    }
  }
  return { sent, failed };
}

// ===== ASANA POST KIT =====
// One task per show carrying the night's graphics + a caption that tags everyone, so the
// social post is assembled by the time the operator sits down to make it.
// Token lives in ASANA_TOKEN (env) — same shape as INGEST_TOKEN/ANALYTICS_TOKEN/Blob, and
// deliberately NOT the settings table: a PAT there would be echoed back by the platform
// GET to every admin. The project gid is not a secret and does live in settings.
const ASANA_API = process.env.ASANA_API_BASE || 'https://app.asana.com/api/1.0';
const ASANA_CALL_TIMEOUT_MS = Number(process.env.ASANA_CALL_TIMEOUT_MS) || 8000;
async function asanaFetch(path, opts = {}) {
  const token = process.env.ASANA_TOKEN;
  if (!token) throw new Error('Asana not configured (set ASANA_TOKEN)');
  // A hard per-call timeout: a call that never answers must surface as an error the console
  // can print, not as a gateway timeout it cannot (the leads button "stuck on Writing…").
  let r;
  try {
    r = await fetch(ASANA_API + path, {
      ...opts, headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) },
      signal: AbortSignal.timeout(ASANA_CALL_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`Asana did not answer ${opts.method || 'GET'} ${path.split('?')[0]} within ${ASANA_CALL_TIMEOUT_MS / 1000}s (${e.name || e.message})`);
  }
  const body = await r.text();
  if (!r.ok) {
    let msg = `Asana ${r.status}`;
    try { const j = JSON.parse(body); if (j.errors && j.errors[0]) msg += ': ' + j.errors[0].message; } catch (e) {}
    throw new Error(msg);
  }
  try { return JSON.parse(body); } catch (e) { return {}; }
}

// The caption: 8 A&R handles + 8 artist handles + the top record. Falls back to display
// names when someone has no IG on file, so the operator always sees who's missing a tag.
async function postKitCaption(sessionId, ars, songs) {
  const handle = (x) => (x.ig ? '@' + x.ig : (x.name || x.artist || '').trim()).trim();
  const arLine = ars.map(handle).filter(Boolean).join(' ');
  const songLine = songs.map(handle).filter(Boolean).join(' ');
  const top = songs[0];
  const lines = [];
  if (arLine) lines.push(`🏆 Top 8 A&Rs: ${arLine}`);
  if (songLine) lines.push(`🎧 Top 8 Records: ${songLine}`);
  if (top) lines.push(`Top-rated record of the session: “${top.title}”${top.artist ? ' — ' + top.artist : ''} (${Number(top.score).toFixed(1)})`);
  lines.push('#TheARRoom @Makinit4indies');
  return lines.join('\n');
}

// The night's (or the day's) graphics + the caption, as bytes in memory. One implementation
// so the Asana route and A&R Daily's publisher can never assemble different post kits.
// Returns null when there is nothing worth posting.
//
// Manual posting is the answer here, plainly: the Meta Graph API needs an IG Business
// account, App Review for instagram_content_publish and a 60-day token refresh cycle, which
// is precisely the infrastructure this project does not want to babysit. The operator gets a
// task with the PNGs attached and a paste-ready caption.
async function buildPostKit(session) {
  const sessionId = session.id;
  const ars = await cardArsData({ sessionId });
  const songs = session.poll_type === 'binary' ? [] : await cardSongsData(sessionId);
  if (!ars.length && !songs.length) return null;
  const files = [];
  if (ars.length) files.push({ name: 'top8-ars.png', kind: 'ars', buf: await shareCards.renderPng('ars', { list: ars, session: session.name }) });
  if (songs.length) files.push({ name: 'top8-songs.png', kind: 'songs', buf: await shareCards.renderPng('songs', { list: songs, session: session.name }) });
  // The top record's Track Report — highest room average of the session (reference tracks
  // are known records, never the top record). The first three pages: the decision, how it
  // split, and the next page the record has.
  const topRound = await db.get(
    `SELECT * FROM rounds WHERE session_id = ? AND status = 'ratified' AND room_average IS NOT NULL
       AND COALESCE(poll_type,'rating') <> 'binary' AND COALESCE(is_reference, 0) = 0 ORDER BY room_average DESC, idx ASC LIMIT 1`, [sessionId]);
  if (topRound) {
    const d = await songReportData(topRound, session);
    if (d) {
      for (const pg of trackReportPages(d).slice(0, 3)) {
        files.push({ name: `top-record-p${pg.page}.png`, kind: 'report' + pg.page, buf: await shareCards.renderPng('trackPage', pg) });
      }
    }
  }
  return { files, caption: await postKitCaption(sessionId, ars, songs), ars, songs };
}

// ===== SALES LEADS → ASANA (040) =====
// The operator sells Mimberships and performances to the artists whose records did best on
// the platform. This turns "the top N% of everything we have rated" into one Asana task per
// ARTIST, in a dedicated project carrying two custom fields (Date played, Average score), so
// the list can be worked in Asana rather than read off a screen.
//
// The cut is on RECORDS: every ratified rating round the platform has scored (live shows and
// daily drops alike, reference tracks and Versus rounds out, a replayed record counted once at
// its best showing) is ranked on room average and the top `pct` percent is kept. THEN the
// kept records collapse to artists — an artist with two records in the cut gets one task, on
// the higher one — so the task count is "artists in the top 30% of records", not 30% of
// artists. `pct` is the operator's dial (default 30), never hardcoded downstream.
// `minVotes` is the charts' floor, applied BEFORE the cut: a 8.0 from one A&R must not sit
// at #1 above an 7.6 from forty, and the floor EXCLUDES a record rather than reweighting
// it — the printed score stays the room's real average. Default 3; 0 turns it off.
//
// One artist = one email address; without an email, one Instagram handle; without either,
// one artist name (loose match, the charts' rule). The email is the strongest identity the
// submission form gives us, and it is also what the operator will write to.
const LEADS_DEFAULT_PCT = 30;
const LEADS_DEFAULT_MIN_VOTES = 3;
const LEADS_PROJECT_NAME = 'A&R Sales Leads';
const LEADS_FIELDS = [
  { key: 'date',  name: 'Date played',   resource_subtype: 'date' },
  { key: 'score', name: 'Average score', resource_subtype: 'number', precision: 1 },
];
const LEADS_BATCH = 12;   // tasks written per press — Vercel caps a request at 30s (vercel.json), the UI loops
const LEADS_BUDGET_MS = 16000;   // and a press stops WRITING at 16s regardless — Asana can take a second a call

// Every identifier a record carries for its artist, strongest first. Records that share ANY
// one of them are the same artist (transitively): a submission with an email and a later one
// from the same name without it must not become two tasks — the first production run's
// duplicate (2026-09-19). Two different artists with the exact same stage name would merge;
// on a sales list, where the task lists every record anyway, that is the cheaper mistake.
const leadIdKeys = (r) => {
  const keys = [];
  const em = (r.artist_email || '').trim().toLowerCase();
  if (em) keys.push('e:' + em);
  // Same handle resolution as the row itself: the column, else the legacy note parse.
  const m = /(?:IG|instagram)[:\s]+@?([A-Za-z0-9_.]+)/i.exec(r.song_note || '');
  const ig = igClean(r.artist_instagram) || (m ? igClean(m[1]) : null);
  if (ig) keys.push('i:' + ig.toLowerCase());
  const nm = chartKey(r.song_artist);
  if (nm) keys.push('n:' + nm);
  if (!keys.length) keys.push('t:' + chartKey(r.song_title));   // nothing at all: the record is its own artist
  return keys;
};
// Union-find over the records' identifiers → each record gets its group's key list (sorted so
// the canonical key, keys[0], is stable: e: before i: before n:). Pure; unit-tested.
function leadGroups(rows) {
  const parent = new Map();
  const find = (k) => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent.set(a, b); };
  const keysOf = rows.map(r => { const ks = leadIdKeys(r); ks.forEach(k => { if (!parent.has(k)) parent.set(k, k); }); ks.slice(1).forEach(k => union(ks[0], k)); return ks; });
  const members = new Map();
  for (const k of parent.keys()) { const root = find(k); if (!members.has(root)) members.set(root, new Set()); members.get(root).add(k); }
  return keysOf.map(ks => [...members.get(find(ks[0]))].sort());
}

// Every scorable record on the platform with the fields a lead needs, ranked. Read-only and
// admin-triggered: this is a full scan of rounds, which is fine for a button and would not be
// fine on a poll (rule #1). Returns { records, leads, cut, pct }.
async function salesLeadsData(opts = {}) {
  const pct = Math.min(100, Math.max(1, Number(opts.pct) || LEADS_DEFAULT_PCT));
  // Number.isFinite, not `||`: a legitimate 0 turns the floor off.
  const mv = parseInt(opts.minVotes, 10);
  const minVotes = Math.max(0, Number.isFinite(mv) ? mv : LEADS_DEFAULT_MIN_VOTES);
  const rows = await db.all(
    `SELECT r.id, r.idx, r.session_id, r.song_title, r.song_artist, r.artist_instagram, r.song_note,
            r.artist_email, r.artist_phone, r.play_url, r.room_average, r.support_cents, r.opens_at,
            s.name AS session_name, s.mode, s.drop_day, s.scheduled_at, s.created_at AS session_created,
            (SELECT COUNT(*) FROM votes v WHERE v.round_id = r.id AND v.taste IS NOT NULL) AS votes
       FROM rounds r JOIN sessions s ON s.id = r.session_id
      WHERE s.deleted_at IS NULL AND r.status = 'ratified' AND r.room_average IS NOT NULL
        AND COALESCE(r.poll_type,'rating') <> 'binary' AND ${ARTIST_REACHABLE_SQL('r')}`, []);
  const all = rows.map(r => {
    const m = /(?:IG|instagram)[:\s]+@?([A-Za-z0-9_.]+)/i.exec(r.song_note || '');
    // A daily drop is dated by its drop day; a live show by the night the round opened.
    const day = r.mode === 'async' && /^\d{4}-\d{2}-\d{2}$/.test(r.drop_day || '')
      ? r.drop_day : chartDay(r.opens_at || r.scheduled_at || r.session_created);
    return {
      id: r.id, idx: r.idx, sessionId: r.session_id, session: r.session_name || '',
      day, title: r.song_title || '—', artist: r.song_artist || '',
      ig: igClean(r.artist_instagram) || (m ? igClean(m[1]) : null),
      email: (r.artist_email || '').trim() || null, phone: (r.artist_phone || '').trim() || null,
      play_url: r.play_url || null, support_cents: supportCentsOf(r),
      score: Number(r.room_average), votes: Number(r.votes) || 0,
    };
  });
  leadGroups(rows).forEach((keys, i) => { all[i].keys = keys; all[i].artistKey = keys[0]; });
  const rank = (a, b) => b.score - a.score || b.votes - a.votes
    || (a.day < b.day ? -1 : a.day > b.day ? 1 : 0) || a.idx - b.idx;
  all.sort(rank);
  // A record pushed twice (the same title + artist) is one record at its best showing.
  const seen = new Map();
  for (const r of all) {
    const k = chartKey(r.title) + '|' + chartKey(r.artist);
    const prev = seen.get(k);
    if (prev) { prev.plays++; continue; }
    r.plays = 1; seen.set(k, r);
  }
  const kept = [...seen.values()];
  const records = kept.filter(r => r.votes >= minVotes);
  const excluded = kept.length - records.length;
  const cut = Math.ceil(records.length * pct / 100);
  const top = records.slice(0, cut);
  // Collapse to artists — first hit wins because `top` is already ranked; the rest of an
  // artist's records ride along as `others` so the task can list them.
  const byArtist = new Map();
  for (const r of top) {
    const lead = byArtist.get(r.artistKey);
    if (lead) { lead.others.push({ id: r.id, title: r.title, score: r.score, day: r.day }); continue; }
    byArtist.set(r.artistKey, { ...r, others: [] });
  }
  const leads = [...byArtist.values()];
  leads.forEach((l, i) => { l.rank = i + 1; });
  return { pct, minVotes, excluded, cut, total: records.length, leads };
}

const leadTaskName = (l) => `${l.artist || 'Unknown artist'} — “${l.title}” · ${l.score.toFixed(1)}`;
function leadTaskNotes(l) {
  const money = l.support_cents == null ? '—' : l.support_cents === 0 ? 'Free' : '$' + (l.support_cents / 100).toFixed(2);
  const lines = [
    `Artist: ${l.artist || '—'}`,
    `Record: ${l.title}`,
    `Average score: ${l.score.toFixed(1)} (${l.votes} A&R${l.votes === 1 ? '' : 's'})`,
    `Date played: ${etDayLabel(l.day) || l.day}${l.session ? ' — ' + l.session : ''}`,
    `Support level: ${money}`,
    '',
    `Email: ${l.email || '—'}`,
    `Phone: ${l.phone || '—'}`,
    `Instagram: ${l.ig ? '@' + l.ig : '—'}`,
    `Listen: ${l.play_url || '—'}`,
  ];
  if (l.others && l.others.length) {
    lines.push('', 'Also rated:');
    l.others.forEach(o => lines.push(`  ${o.title} · ${o.score.toFixed(1)} · ${etDayLabel(o.day) || o.day}`));
  }
  lines.push('', 'Generated by The A&R Team.', 'Lead ref: ' + l.artistKey);
  return lines.join('\n');
}
// The ref a task carries — the explicit line, or (tasks from before it existed) derived from
// the contact lines with the same precedence the canonical key uses: email, handle, name.
function parseLeadRef(notes) {
  const n = notes || '';
  let m = /^Lead ref: (.+?)\s*$/m.exec(n);   // keys may contain spaces (n:big room)
  if (m) return m[1];
  m = /^Email: (\S+@\S+)$/m.exec(n); if (m) return 'e:' + m[1].toLowerCase();
  m = /^Instagram: @?([A-Za-z0-9_.]+)$/m.exec(n); if (m) return 'i:' + m[1].toLowerCase();
  m = /^Artist: (.+)$/m.exec(n); if (m && m[1].trim() !== '—' && chartKey(m[1])) return 'n:' + chartKey(m[1]);
  return null;
}
// Reconcile the ledger with the project as it actually is (the first press of a run):
//  - two or more tasks carrying one ref → keep the newest, delete the rest (they are ours);
//  - a task with a ref and no ledger row → adopt it (a row with no record, so the next write
//    refreshes it); a row whose task is gone → mark it 'deleted' so the lead is NEVER
//    recreated (the operator removed it on purpose).
// This is what makes the feature self-healing after the two-loop race of 2026-09-19, and it
// is bounded by the press's deadline like everything else — the rest waits for the next press.
async function reconcileLeadsProject(proj, { deadline, mark, out }) {
  const tasks = [];
  let nextUrl = `/projects/${proj.gid}/tasks?opt_fields=name,notes,created_at&limit=100`;   // never `path`: it shadows the module for Vercel's tracer
  while (nextUrl) {
    const page = await asanaFetch(nextUrl);
    tasks.push(...(page.data || []));
    nextUrl = page.next_page && page.next_page.offset ? `/projects/${proj.gid}/tasks?opt_fields=name,notes,created_at&limit=100&offset=${encodeURIComponent(page.next_page.offset)}` : null;
  }
  mark('reconcile: ' + tasks.length + ' tasks in the project');
  const byRef = new Map();
  for (const t of tasks) { const ref = parseLeadRef(t.notes); if (!ref) continue; (byRef.get(ref) || byRef.set(ref, []).get(ref)).push(t); }
  const ledger = new Map((await db.all('SELECT * FROM asana_leads', [])).map(r => [r.artist_key, r]));
  const present = new Set(tasks.map(t => t.gid));
  let complete = true;
  for (const [ref, list] of byRef) {
    list.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));   // newest first
    const keep = list[0];
    for (const dup of list.slice(1)) {
      if (Date.now() > deadline) { complete = false; break; }
      try { await asanaFetch(`/tasks/${dup.gid}`, { method: 'DELETE' }); } catch (e) { if (!/Asana 404/.test(e.message)) { mark('reconcile: delete FAILED ' + e.message); continue; } }
      present.delete(dup.gid);
      out.merged++; mark('reconcile: removed duplicate ' + dup.gid + ' (' + ref + ')');
    }
    const row = ledger.get(ref);
    if (!row) {
      await db.run('INSERT INTO asana_leads (artist_key, task_gid, round_id, score, played_day, synced_at) VALUES (?, ?, NULL, NULL, NULL, ?) ON CONFLICT (artist_key) DO NOTHING', [ref, keep.gid, now()]);
    } else if (row.task_gid !== keep.gid) {
      await db.run('UPDATE asana_leads SET task_gid = ?, round_id = NULL WHERE artist_key = ?', [keep.gid, ref]);
    }
  }
  // An EMPTY project is a fresh one (the setting was just pointed at it), not a project the
  // operator emptied by hand — nothing is marked deleted off it.
  for (const row of (tasks.length ? ledger.values() : [])) {
    if (row.task_gid !== 'deleted' && !present.has(row.task_gid) && !byRef.has(row.artist_key)) {
      await db.run("UPDATE asana_leads SET task_gid = 'deleted' WHERE artist_key = ?", [row.artist_key]);
      mark('reconcile: task gone, ' + row.artist_key + ' stays out');
    }
  }
  out.reconciled = complete;
  return complete;
}

const asanaJson = (path, method, data) => asanaFetch(path, {
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data }) });

// The project + its two fields, created once and remembered in settings. The operator can
// point this at an existing project (Platform panel); a project the operator deleted in
// Asana is detected by a 404 on read and re-created.
async function ensureLeadsProject() {
  const get = async (k) => (await db.get('SELECT v FROM settings WHERE k = ?', [k]))?.v || null;
  const set = (k, v) => db.run('INSERT INTO settings (k,v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [k, v]);
  let project = await get('asana_leads_project');
  let workspace = await get('asana_workspace');
  if (project) {
    try {
      const p = await asanaFetch(`/projects/${project}?opt_fields=gid,name,permalink_url,workspace.gid,custom_field_settings.custom_field.(gid|name|resource_subtype)`);
      workspace = (p.data.workspace && p.data.workspace.gid) || workspace;
      return await ensureLeadsFields(p.data, workspace, set);
    } catch (e) {
      if (!/Asana 404/.test(e.message)) throw e;
      project = null;   // deleted on their side — make a new one
    }
  }
  if (!workspace) {
    const ws = await asanaFetch('/workspaces?opt_fields=gid,name,is_organization');
    const first = ws.data && ws.data[0];
    if (!first) throw new Error('the token has no Asana workspace');
    workspace = first.gid;
    await set('asana_workspace', workspace);
  }
  const body = { name: LEADS_PROJECT_NAME, workspace, default_view: 'list',
    notes: 'One task per artist from the top of the A&R Team board. Created by The A&R Team; re-syncs add new artists and update scores.' };
  let created;
  try {
    created = await asanaJson('/projects', 'POST', body);
  } catch (e) {
    // An organization workspace needs a team on the project. Use the first the token can see.
    if (!/team/i.test(e.message)) throw e;
    const teams = await asanaFetch(`/organizations/${workspace}/teams?opt_fields=gid,name`);
    const team = teams.data && teams.data[0];
    if (!team) throw e;
    created = await asanaJson('/projects', 'POST', { ...body, team: team.gid });
  }
  project = created.data.gid;
  await set('asana_leads_project', project);
  return await ensureLeadsFields({ ...created.data, custom_field_settings: [] }, workspace, set);
}

// Custom fields are a paid Asana feature. When they cannot be created the sync still runs —
// the score is in the task name and the date in the notes — and `fieldsError` tells the
// console why the columns are missing, rather than failing the whole list on a plan limit.
async function ensureLeadsFields(project, workspace, set) {
  const have = new Map((project.custom_field_settings || [])
    .map(s => s.custom_field).filter(Boolean).map(f => [f.name.toLowerCase(), f]));
  const fields = {};
  let fieldsError = null;
  for (const spec of LEADS_FIELDS) {
    const got = have.get(spec.name.toLowerCase());
    if (got) { fields[spec.key] = got.gid; continue; }
    try {
      let gid = null;
      // A field of that name may already exist in the workspace (from an earlier project).
      try {
        const ws = await asanaFetch(`/workspaces/${workspace}/custom_fields?opt_fields=gid,name,resource_subtype&limit=100`);
        const f = (ws.data || []).find(x => x.name.toLowerCase() === spec.name.toLowerCase() && x.resource_subtype === spec.resource_subtype);
        if (f) gid = f.gid;
      } catch (e) { /* fall through to create */ }
      if (!gid) {
        const body = { name: spec.name, resource_subtype: spec.resource_subtype, workspace };
        if (spec.precision != null) body.precision = spec.precision;
        gid = (await asanaJson('/custom_fields', 'POST', body)).data.gid;
      }
      await asanaJson(`/projects/${project.gid}/addCustomFieldSetting`, 'POST', { custom_field: gid, is_important: true });
      fields[spec.key] = gid;
    } catch (e) {
      fieldsError = fieldsError || e.message;
    }
  }
  await set('asana_leads_fields', JSON.stringify(fields));
  return { gid: project.gid, url: project.permalink_url || `https://app.asana.com/0/${project.gid}/list`, fields, fieldsError };
}

// The ledger row for a lead: any of its identifiers may have been the key an earlier sync
// wrote under (identities merge over time). Returns [primary, ...extras]; extras are duplicate
// tasks this feature created before the identities merged.
const leadLedgerRows = (ledger, lead) => lead.keys.map(k => ledger.get(k)).filter(Boolean);

// Write the leads into the project: a task per artist new to the list, an update for an
// artist whose best record changed. Bounded per call so one press never runs into Vercel's
// clock; returns `remaining` and the console presses again.
async function syncLeadsToAsana({ pct, minVotes, limit = LEADS_BATCH, budgetMs = LEADS_BUDGET_MS, trace = [], reconcile = false } = {}) {
  const t0 = Date.now();
  const mark = (what) => { trace.push(`${Date.now() - t0}ms ${what}`); };
  mark('start');
  // The clock starts before the project/field setup: the FIRST press does that work too, and
  // a press that overruns Vercel's cap comes back as a gateway error the console cannot read
  // — which looks like a button stuck on "Writing…" (2026-09-19, the first prod run).
  const deadline = Date.now() + budgetMs;
  const proj = await ensureLeadsProject();
  mark('project ready ' + proj.gid);
  const out = { ok: true, project: proj.gid, url: proj.url, fieldsError: proj.fieldsError,
    created: 0, updated: 0, skipped: 0, merged: 0, remaining: 0, failed: [], reconciled: null };
  if (reconcile) {
    const done = await reconcileLeadsProject(proj, { deadline, mark, out });
    if (!done) { mark('reconcile: out of time, the rest next press'); out.remaining = 1; out.trace = trace; return out; }
  }
  const data = await salesLeadsData({ pct, minVotes });
  mark('leads ready ' + data.leads.length);
  const ledger = new Map((await db.all('SELECT * FROM asana_leads', [])).map(r => [r.artist_key, r]));
  mark('ledger read ' + ledger.size);
  Object.assign(out, { leads: data.leads.length, cut: data.cut, total: data.total, pct: data.pct, minVotes: data.minVotes, excluded: data.excluded });
  let budget = limit;
  const fieldsFor = (l) => {
    const cf = {};
    // A date custom field takes an OBJECT, {date: 'YYYY-MM-DD'} — a bare string is a 400
    // ("DayAndDateTime is not a JSON object"), which is what every write in the first
    // production run hit (2026-09-19).
    if (proj.fields.date) cf[proj.fields.date] = { date: l.day };
    if (proj.fields.score) cf[proj.fields.score] = Number(l.score.toFixed(1));
    return Object.keys(cf).length ? cf : undefined;
  };
  for (const l of data.leads) {
    const rows = leadLedgerRows(ledger, l);
    // A task the operator deleted in Asana stays deleted: the lead is skipped for good.
    if (rows.some(r => r.task_gid === 'deleted')) { out.skipped++; continue; }
    const [row, ...extras] = rows;
    // Two tasks for one (now merged) artist: keep the first, remove the duplicates WE made.
    // The ledger row goes even when Asana already lost the task, or it would be recreated.
    for (const x of extras) {
      if (Date.now() > deadline) break;
      try { await asanaFetch(`/tasks/${x.task_gid}`, { method: 'DELETE' }); } catch (e) { if (!/Asana 404/.test(e.message)) { mark('merge FAILED ' + e.message); continue; } }
      await db.run('DELETE FROM asana_leads WHERE artist_key = ?', [x.artist_key]);
      ledger.delete(x.artist_key);
      out.merged++; mark('merged duplicate task ' + x.task_gid);
    }
    const same = row && row.round_id === l.id && Number(row.score) === l.score && row.played_day === l.day;
    if (same) { out.skipped++; continue; }
    if (budget <= 0 || Date.now() > deadline) { out.remaining++; continue; }
    budget--;
    const body = { name: leadTaskName(l), notes: leadTaskNotes(l) };
    const cf = fieldsFor(l);
    if (cf) body.custom_fields = cf;
    mark('write #' + l.rank + ' ' + (row ? 'update' : 'create'));
    try {
      let gid = row ? row.task_gid : null;
      if (gid) {
        try { await asanaJson(`/tasks/${gid}`, 'PUT', body); out.updated++; }
        catch (e) {
          if (!/Asana 404/.test(e.message)) throw e;
          // Deleted in Asana by the operator: honour it, never recreate.
          await db.run("UPDATE asana_leads SET task_gid = 'deleted' WHERE artist_key = ?", [row.artist_key]);
          mark('write #' + l.rank + ' task gone, stays out'); out.skipped++; continue;
        }
      }
      if (!gid) {
        const t = await asanaJson('/tasks', 'POST', { ...body, projects: [proj.gid] });
        gid = t.data && t.data.gid;
        if (!gid) throw new Error('Asana did not return a task id');
        out.created++;
      }
      await db.run(
        `INSERT INTO asana_leads (artist_key, task_gid, round_id, score, played_day, synced_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (artist_key) DO UPDATE SET task_gid = excluded.task_gid, round_id = excluded.round_id,
           score = excluded.score, played_day = excluded.played_day, synced_at = excluded.synced_at`,
        [row ? row.artist_key : l.artistKey, gid, l.id, l.score, l.day, now()]);
      mark('ledger #' + l.rank + ' ok');
    } catch (e) {
      mark('write #' + l.rank + ' FAILED ' + e.message);
      console.error('[asana-leads] task failed:', l.artistKey, e.message);
      out.failed.push({ artist: l.artist, title: l.title, error: e.message });
    }
  }
  mark('done');
  out.trace = trace;
  return out;
}

// ===== BREVO CONTACT SYNC (044) =====
// Two Brevo lists fed from the platform: every ARTIST whose record has been played (email +
// phone + their best score — never a name: the name on a round is whatever the submitter
// typed, so it is not sent), and
// every registered A&R with as much of their profile as we hold. Opt-outs here are NOT a
// filter (operator, 2026-10-05): Brevo's own unsubscribe governs its sends; the A&R's
// opt-out state rides along as an attribute so it can be segmented on.
//
// Key in BREVO_API_KEY (env, never the settings table — the platform GET echoes settings).
// The list ids are settings: created on the first sync, pasteable on the Platform panel.
// The ledger (brevo_sync) holds a hash per contact, so a run sends only what changed and the
// daily cron is cheap. Nothing is ever removed from a list.
const BREVO_API = process.env.BREVO_API_BASE || 'https://api.brevo.com/v3';
const BREVO_CALL_TIMEOUT_MS = Number(process.env.BREVO_CALL_TIMEOUT_MS) || 8000;
const BREVO_CHUNK = 2000;               // contacts per import call (~1MB, far under the 8MB limit)
const BREVO_BUDGET_MS = 16000;           // per press / per cron tick, like the leads sync
const BREVO_DAILY_GAP_MS = 23 * 3600000; // the cron's once-a-day spacing
const BREVO_SYNC_HOUR = 16;              // 4:00 PM ET, after the 3 PM emails (operator, 2026-10-17)
const BREVO_FOLDER = 'A&R Program';
const BREVO_LISTS = {
  // The operator's existing artists list (2026-10-06). A setting overrides it; blank returns here.
  artists: { setting: 'brevo_list_artists', name: 'A&R Program — Artists', defaultId: '119' },
  ars: { setting: 'brevo_list_ars', name: 'A&R Program — A&Rs', defaultId: '111' },
};
// The A&R profile as Brevo attributes. FIRSTNAME / LASTNAME / SMS are Brevo's built-ins;
// the rest are created on the first sync if missing.
// On A&R contacts (operator, 2026-10-09: the full profile was too much): their A&R invite link
// (join) and their artist submit link — beside name, email, phone. Plain links since
// 2026-11-21: they earn nothing. ANR_CARD_IMAGE (the Official A&R Card, which printed the
// referral QR codes) is no longer sent; values already in Brevo are left as they are.
const BREVO_ATTRS = {
  ANR_REFERRAL_LINK: 'text', ARTIST_REFERRAL_LINK: 'text',
  // On ARTIST contacts: ONE number, their best record's score, to segment good artists for
  // select opportunities (operator, 2026-10-05: a single value, nothing else).
  ARTIST_TOP_SCORE: 'float',
};
// A record's score counts only with at least this many ratings (operator, 2026-10-05: default
// 5) — a 9.0 from one A&R is not "good music". An artist with no record over the floor gets NO
// score, not a weaker one: the field is for filtering offers, so blank must mean "unproven".
// Setting `brevo_score_min_ratings` (the Brevo card); changing it changes the payloads, so the
// next sync re-sends exactly the contacts whose score moved.
const BREVO_SCORE_MIN_RATINGS = 5;
async function brevoScoreFloor() {
  const v = parseInt(await settingGet('brevo_score_min_ratings'), 10);
  return Number.isFinite(v) && v >= 1 ? v : BREVO_SCORE_MIN_RATINGS;
}

async function brevoFetch(path, opts = {}) {
  const key = process.env.BREVO_API_KEY;
  if (!key) throw new Error('Brevo not configured (set BREVO_API_KEY)');
  let r;
  try {
    r = await fetch(BREVO_API + path, {
      ...opts,
      headers: { 'api-key': key, accept: 'application/json', ...(opts.body ? { 'content-type': 'application/json' } : {}), ...(opts.headers || {}) },
      signal: AbortSignal.timeout(BREVO_CALL_TIMEOUT_MS),
    });
  } catch (e) {
    const where = `${opts.method || 'GET'} ${path.split('?')[0]}`;
    if (e.name === 'TimeoutError') throw new Error(`Brevo did not answer ${where} within ${BREVO_CALL_TIMEOUT_MS / 1000}s`);
    throw new Error(`Could not reach Brevo for ${where} (${(e.cause && e.cause.code) || e.message})`);
  }
  const body = await r.text();
  if (!r.ok) {
    let msg = `Brevo ${r.status}`;
    try { const j = JSON.parse(body); if (j.message) msg += ': ' + j.message; } catch (e) {}
    throw new Error(msg);
  }
  try { return JSON.parse(body); } catch (e) { return {}; }
}
const brevoJson = (path, method, data) => brevoFetch(path, { method, body: JSON.stringify(data) });
const settingGet = async (k) => (await db.get('SELECT v FROM settings WHERE k = ?', [k]))?.v || null;
const brevoListId = async (list) => (await settingGet(BREVO_LISTS[list].setting)) || BREVO_LISTS[list].defaultId || null;
const settingSet = (k, v) => db.run('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [k, v]);

// E.164 or nothing. Stored phones come in three shapes (raw form input, backfilled bare
// digits, +E.164); Brevo rejects anything that is not a full international number.
function brevoPhone(raw) {
  if (!raw) return null;
  const n = smsNormalize(raw);
  return n && /^\+\d{8,15}$/.test(n) ? n : null;
}
function brevoEmail(raw) {
  const e = (raw || '').toString().trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

// Every list the sync writes to: the two fixed lists, plus one per sidebet iteration
// ("Side Bet #1", "Side Bet #2", … — operator, 2026-10-06), numbered by the order the packs were
// created among those that have entries. A sidebet list's id is remembered per pack
// (`brevo_list_sidebet_<packId>`), so its name and number are fixed once it exists.
async function brevoTargets(sets) {
  const targets = [];
  for (const [k, l] of Object.entries(BREVO_LISTS)) {
    targets.push({ list: k, name: l.name, setting: l.setting, id: await brevoListId(k), items: sets[k] });
  }
  const packs = await db.all(
    `SELECT p.id FROM packs p WHERE EXISTS (SELECT 1 FROM sidebet_entries e WHERE e.pack_id = p.id)
      ORDER BY p.created_at, p.id`);
  for (const [i, pk] of packs.entries()) {
    const setting = 'brevo_list_sidebet_' + pk.id;
    targets.push({ list: 'sidebet:' + pk.id, name: `Side Bet #${i + 1}`, setting, packId: pk.id,
      id: await settingGet(setting), items: sets.sidebets.get(pk.id) || [] });
  }
  return targets;
}

// Create any list that has no id yet (in the "A&R Program" folder); ids remembered in settings.
async function ensureBrevoLists(targets) {
  let folderId = null;
  for (const t of targets) {
    if (t.id) continue;
    if (!folderId) {
      const folders = (await brevoFetch('/contacts/folders?limit=50&offset=0')).folders || [];
      folderId = (folders.find(f => f.name === BREVO_FOLDER) || {}).id;
      if (!folderId) folderId = (await brevoJson('/contacts/folders', 'POST', { name: BREVO_FOLDER })).id;
    }
    const made = await brevoJson('/contacts/lists', 'POST', { name: t.name, folderId });
    t.id = String(made.id);
    await settingSet(t.setting, t.id);
  }
}

async function ensureBrevoAttributes() {
  // The flag is the attribute set itself, so adding an attribute re-runs this once.
  const want = Object.keys(BREVO_ATTRS).join(',');
  if ((await settingGet('brevo_attrs_ok')) === want) return;
  const have = new Set(((await brevoFetch('/contacts/attributes')).attributes || []).map(a => a.name));
  for (const [name, type] of Object.entries(BREVO_ATTRS)) {
    if (have.has(name)) continue;
    await brevoJson(`/contacts/attributes/normal/${name}`, 'POST', { type });
  }
  await settingSet('brevo_attrs_ok', want);
}

// Both contact sets, deduped, phone collisions resolved. Each item: { key, list, contact }.
// Full scan of users + played rounds — admin- or cron-triggered only (rule #1).
// Closed accounts (046) are out — a deleted one's email is a tombstone and a deactivated one asked
// for no email. BLOCKED stays in, deliberately (operator: Brevo's own unsubscribe governs), so
// this is NOT activeUserSql().
async function brevoContacts() {
  const users = await db.all(
    `SELECT uid, email, name, phone, primary_category, location, photo_url
       FROM users WHERE email IS NOT NULL AND email <> ''
        AND deactivated_at IS NULL AND deleted_at IS NULL ORDER BY first_seen, uid`);
  // The score is read only where it is public: a ratified rating round, and for a daily drop
  // only once the day has PUBLISHED — a tallied-but-sealed day must not leak through Brevo.
  const rounds = await db.all(
    `SELECT r.artist_email, r.artist_phone,
            CASE WHEN r.status = 'ratified' AND r.room_average IS NOT NULL AND COALESCE(r.poll_type,'rating') <> 'binary'
                  AND (COALESCE(s.mode,'') <> 'async' OR s.async_state = 'published')
                 THEN r.room_average END AS score,
            (SELECT COUNT(*) FROM votes v WHERE v.round_id = r.id AND v.taste IS NOT NULL) AS ratings
       FROM rounds r JOIN sessions s ON s.id = r.session_id
      WHERE s.deleted_at IS NULL AND ${ARTIST_REACHABLE_SQL('r')}
        AND ((r.artist_email IS NOT NULL AND r.artist_email <> '') OR (r.artist_phone IS NOT NULL AND r.artist_phone <> ''))
      ORDER BY r.created_at, r.id`);
  // Brevo holds ONE contact per SMS number. A number claimed by two emails stays on the first
  // claimant (A&Rs first, then artists in submission order) and is left off the others, so
  // the whole row is not rejected over it.
  const phoneOwner = new Map();
  const claim = (phone, owner) => {
    if (!phone) return null;
    if (!phoneOwner.has(phone)) phoneOwner.set(phone, owner);
    return phoneOwner.get(phone) === owner ? phone : null;
  };
  const base = publicBase();
  const ars = [];
  for (const u of users) {
    const email = brevoEmail(u.email);
    if (!email) continue;
    const name = (u.name || '').trim();
    const sp = name.indexOf(' ');
    const links = referralLinks(u.uid);
    const attrs = {
      FIRSTNAME: sp > 0 ? name.slice(0, sp) : name, LASTNAME: sp > 0 ? name.slice(sp + 1) : '',
      ANR_REFERRAL_LINK: links.join, ARTIST_REFERRAL_LINK: links.submit,
    };
    // Blank text is dropped rather than sent: with emptyContactsAttributes off it would be a
    // no-op anyway, and it keeps the hash stable.
    for (const k of Object.keys(attrs)) if (attrs[k] === '') delete attrs[k];
    const phone = claim(brevoPhone(u.phone), 'e:' + email);
    if (phone) attrs.SMS = phone;
    ars.push({ key: 'e:' + email, list: 'ars', contact: { email, attributes: attrs } });
  }
  // Artists: one contact per email; the latest non-blank phone on any of their records wins,
  // and the best score over the ratings floor rides along as ARTIST_TOP_SCORE.
  const byEmail = new Map(), phoneOnly = new Map();
  const floor = await brevoScoreFloor();
  const note = (c, r) => {
    if (r.score == null || (Number(r.ratings) || 0) < floor) return;
    if (c.best == null || Number(r.score) > c.best) c.best = Number(r.score);
  };
  for (const r of rounds) {
    const email = brevoEmail(r.artist_email), phone = brevoPhone(r.artist_phone);
    if (email) { const c = byEmail.get(email) || { phone: null }; if (phone) c.phone = phone; note(c, r); byEmail.set(email, c); }
    else if (phone) { const c = phoneOnly.get(phone) || {}; note(c, r); phoneOnly.set(phone, c); }
  }
  const scoreAttrs = (c) => c.best != null ? { ARTIST_TOP_SCORE: Math.round(c.best * 10) / 10 } : {};
  const artists = [];
  for (const [email, c] of byEmail) {
    const phone = claim(c.phone, 'e:' + email);
    artists.push({ key: 'e:' + email, list: 'artists', contact: { email, attributes: { ...(phone ? { SMS: phone } : {}), ...scoreAttrs(c) } } });
  }
  for (const [phone, c] of phoneOnly) {
    if (phoneOwner.has(phone)) continue;   // already on someone's email contact
    phoneOwner.set(phone, 's:' + phone);
    artists.push({ key: 's:' + phone, list: 'artists', contact: { attributes: { SMS: phone, ...scoreAttrs(c) } } });
  }
  // Sidebet entrants, per iteration. Email only: every entrant is a users row, so their profile
  // already rides the A&Rs list — this just puts the same contact on that Side Bet's list.
  const entries = await db.all(
    `SELECT e.pack_id, u.email FROM sidebet_entries e JOIN users u ON u.uid = e.user_id
      WHERE u.email IS NOT NULL AND u.email <> '' AND u.deactivated_at IS NULL AND u.deleted_at IS NULL
      ORDER BY e.pack_id, e.created_at`);
  const sidebets = new Map();
  for (const e of entries) {
    const email = brevoEmail(e.email);
    if (!email) continue;
    if (!sidebets.has(e.pack_id)) sidebets.set(e.pack_id, []);
    sidebets.get(e.pack_id).push({ key: 'e:' + email, list: 'sidebet:' + e.pack_id, contact: { email } });
  }
  return { ars, artists, sidebets };
}
const brevoHash = (c) => crypto.createHash('sha256').update(JSON.stringify(c)).digest('hex').slice(0, 32);

// What would go on the next sync, per list — the console's readout and the sync's plan.
async function brevoPending() {
  const targets = await brevoTargets(await brevoContacts());
  const ledger = new Map((await db.all('SELECT list, contact_key, hash FROM brevo_sync')).map(r => [r.list + '|' + r.contact_key, r.hash]));
  for (const t of targets) {
    const items = t.items.map(it => ({ ...it, hash: brevoHash(it.contact) }));
    t.total = items.length;
    // The ledger is keyed by list AND id: pointing a list somewhere else (a setting, or a new
    // default in code) means nothing has been sent THERE yet, so everyone goes again.
    t.ledgerKey = t.list + '@' + t.id;
    t.pending = items.filter(it => ledger.get(t.ledgerKey + '|' + it.key) !== it.hash);
    delete t.items;
  }
  return targets;
}

// One budgeted pass. Re-runnable: whatever Brevo accepted is in the ledger, the rest goes next time.
async function syncContactsToBrevo({ budgetMs = BREVO_BUDGET_MS, ts = Date.now() } = {}) {
  const t0 = Date.now();
  await ensureBrevoAttributes();
  const targets = await brevoPending();
  await ensureBrevoLists(targets);
  for (const t of targets) t.ledgerKey = t.list + '@' + t.id;   // a list made just now has its id only now
  const out = { sent: {}, total: {}, remaining: 0, processIds: [] };
  for (const t of targets) {
    out.sent[t.list] = 0;
    out.total[t.list] = t.total;
    for (let i = 0; i < t.pending.length; i += BREVO_CHUNK) {
      if (Date.now() - t0 > budgetMs) { out.remaining += t.pending.length - i; break; }
      const chunk = t.pending.slice(i, i + BREVO_CHUNK);
      const r = await brevoJson('/contacts/import', 'POST', {
        jsonBody: chunk.map(it => it.contact), listIds: [Number(t.id)],
        updateExistingContacts: true, emptyContactsAttributes: false,
      });
      if (r.processId) out.processIds.push({ list: t.list, name: t.name, processId: r.processId, count: chunk.length });
      const at = now();
      for (const it of chunk) {
        await db.run(`INSERT INTO brevo_sync (list, contact_key, hash, synced_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (list, contact_key) DO UPDATE SET hash = excluded.hash, synced_at = excluded.synced_at`,
          [t.ledgerKey, it.key, it.hash, at]);
      }
      out.sent[t.list] += chunk.length;
    }
  }
  const last = { at: ts, sent: out.sent, total: out.total, remaining: out.remaining,
    processIds: out.processIds.length ? out.processIds : (JSON.parse((await settingGet('brevo_last_sync')) || '{}').processIds || []), error: null };
  await settingSet('brevo_last_sync', JSON.stringify(last));
  return out;
}

// The settings-row lock (the asana_leads_lock pattern): one sync at a time, platform-wide.
async function withBrevoLock(fn) {
  const lockUntil = String(Date.now() + 26000);
  await db.run("INSERT INTO settings (k, v) VALUES ('brevo_sync_lock', '0') ON CONFLICT (k) DO NOTHING");
  const claim = await db.run("UPDATE settings SET v = ? WHERE k = 'brevo_sync_lock' AND v < ?", [lockUntil, String(Date.now())]);
  if (!claim.changes) return { locked: true };
  try { return await fn(); }
  finally { await db.run("UPDATE settings SET v = '0' WHERE k = 'brevo_sync_lock' AND v = ?", [lockUntil]); }
}

// Cron: once a day (and onward on later ticks while a big first load still has `remaining`).
// Silent until BREVO_API_KEY is set. Creates a new Side Bet list itself when an iteration
// gets its first entrant.
async function brevoDailySync({ budgetMs = 8000, ts = Date.now() } = {}) {
  if (!process.env.BREVO_API_KEY) return null;
  const last = JSON.parse((await settingGet('brevo_last_sync')) || '{}');
  // After BREVO_SYNC_HOUR ET: the results publish at 6 AM and an artist's ARTIST_TOP_SCORE only
  // moves once a day is published, so a late-afternoon sync carries the day's new scores.
  const due = !last.at || last.remaining > 0 || last.error || (ts - last.at >= BREVO_DAILY_GAP_MS && etHour(ts) >= BREVO_SYNC_HOUR);
  if (!due) return null;
  // A failing Brevo retries once an hour, not on every 5-minute tick.
  if (last.error && last.errorAt && ts - last.errorAt < 3600000) return null;
  try {
    const r = await withBrevoLock(() => syncContactsToBrevo({ budgetMs, ts }));
    return r.locked ? null : r;
  } catch (e) {
    await settingSet('brevo_last_sync', JSON.stringify({ ...last, error: e.message, errorAt: ts }));
    throw e;
  }
}

async function adminState(session, opts = {}) {
  // Hosts (non-admin owners) see engagement — names, points, counts, socials — but NEVER
  // contact PII (email/phone). Only the platform admin (Makin' It) sees emails.
  const isAdmin = !!(opts.viewer && opts.viewer.role === 'admin');
  const sessionId = session.id;
  const pollType = session.poll_type === 'binary' ? 'binary' : 'rating'; // session default/hint
  const participants = await db.all(`
    SELECT p.id, p.name, p.email, p.verified, p.total_points, p.referred_by, p.pool, p.checkin_distance,
           u.instagram, u.tiktok,
           (SELECT COUNT(*) FROM participants c WHERE c.session_id = p.session_id AND c.referred_by = p.id AND c.ref_credited = 1) AS brought
    FROM participants p LEFT JOIN users u ON u.uid = p.user_id
    WHERE p.session_id = ? ORDER BY p.total_points DESC, p.created_at ASC`, [sessionId]);
  const rounds = await db.all('SELECT * FROM rounds WHERE session_id = ? ORDER BY idx ASC', [sessionId]);
  const round = await activeRound(sessionId);
  // Live console follows the CURRENT round's poll type, not the session default.
  const isBinary = (round ? (round.poll_type || pollType) : pollType) === 'binary';
  let liveVotes = [];
  if (round && (round.status === 'voting' || round.status === 'closed')) {
    liveVotes = isBinary
      ? await db.all(
          `SELECT v.pick, v.predict_split, v.locked_at, p.name FROM votes v
           JOIN participants p ON p.id = v.participant_id WHERE v.round_id = ? ORDER BY v.locked_at ASC`,
          [round.id]
        )
      : await db.all(
          `SELECT v.taste, v.predict, v.locked_at, p.name FROM votes v
           JOIN participants p ON p.id = v.participant_id WHERE v.round_id = ? ORDER BY v.locked_at ASC`,
          [round.id]
        );
  }
  // Live A/B split preview (binary only) — what % of locked votes have picked A so far.
  let liveSplit = null;
  if (isBinary && round && (round.status === 'voting' || round.status === 'closed')) {
    liveSplit = roomSplitA(liveVotes);
  }
  let ratifiedResults = null;
  if (round && round.status === 'ratified') {
    ratifiedResults = isBinary
      ? await db.all(
          `SELECT v.rank, v.pick, v.predict_split, v.err, v.points, v.tier, p.name FROM votes v
           JOIN participants p ON p.id = v.participant_id WHERE v.round_id = ? ORDER BY v.rank ASC`,
          [round.id]
        )
      : await db.all(
          `SELECT v.rank, v.taste, v.predict, v.err, v.points, v.tier, p.name FROM votes v
           JOIN participants p ON p.id = v.participant_id WHERE v.round_id = ? ORDER BY v.rank ASC`,
          [round.id]
        );
  }
  const queue = await queuedRounds(sessionId);
  const playedCount = (await db.get("SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status = 'ratified'", [sessionId])).c;
  // Banner library: global default + any uploaded for this session. We send a
  // short preview (not the full base64) to keep admin state light; the image
  // itself is fetched on demand or shown via its own id.
  const bannerRows = await db.all(
    `SELECT id, session_id, label, link_url, created_at FROM banners
      WHERE session_id = ? OR (session_id IS NULL AND (owner_uid IS NULL OR owner_uid = ?))
      ORDER BY created_at DESC`,
    [sessionId, session.owner_uid || '']
  );
  const globalBannerId = (await db.get("SELECT v FROM settings WHERE k = 'global_banner_id'"))?.v || null;
  // Latest song pushed from the magazine review site — drives the "Pull latest submission"
  // button in the queue form (shown only when one has been staged).
  let ingestLatest = null;
  const ingRow = await db.get("SELECT v FROM settings WHERE k = 'ingest_latest'");
  if (ingRow) { try { const r = JSON.parse(ingRow.v); ingestLatest = { title: r.title || '', artist: r.artist || '', at: r.at || null }; } catch (e) {} }
  const banners = bannerRows.map(b => ({
    id: b.id, label: b.label, link_url: b.link_url || null,
    scope: b.session_id ? 'session' : 'global',
    isGlobalDefault: b.id === globalBannerId,
  }));
  return {
    session: { id: session.id, name: session.name, status: session.status, admin_token: session.admin_token, banner_id: session.banner_id || null, default_minutes: session.default_minutes || DEFAULT_MINUTES, poll_type: pollType,
      watch_url: session.watch_url || null, submit_url: session.submit_url || null, lobby_message: session.lobby_message || null,
      broadcast: session.broadcast_text ? { text: session.broadcast_text, at: Number(session.broadcast_at) } : null,
      geo_mode: session.geo_mode || 'off', geo_lat: session.geo_lat ?? null, geo_lng: session.geo_lng ?? null, geo_radius: session.geo_radius || null, geo_label: session.geo_label || null,
      visibility: session.visibility || 'public', access_code: session.access_code || null,
      ingest_auto: (session.ingest_auto === 1 || session.ingest_auto === true) ? 1 : 0,
      scheduled_at: session.scheduled_at ? Number(session.scheduled_at) : null,
      series_id: session.series_id || null },
    pools: {
      in_person: participants.filter(p => p.pool === 'in_person').length,
      online: participants.filter(p => p.pool === 'online').length,
      unchecked: participants.filter(p => !p.pool).length,
    },
    poll_type: pollType,
    participants: participants.map(p => {
      const base = { id: p.id, name: p.name, verified: p.verified, total_points: p.total_points,
        referred_by: p.referred_by, pool: p.pool, checkin_distance: p.checkin_distance, brought: p.brought,
        instagram: p.instagram || null, tiktok: p.tiktok || null };
      if (isAdmin) { base.email = p.email; } // contact PII: platform admin only
      return base;
    }),
    verifiedCount: participants.filter(p => p.verified).length,
    rounds,
    queue,
    playedCount,
    activeRound: round || null,
    liveVotes,
    liveSplit,
    ratifiedResults,
    banners,
    globalBannerId,
    ingestLatest,
    serverNow: now(),
  };
}

// Small JSON GET against the nero.fan public API (used by the "Pull Song from
// Nero" helper). No auth needed; we send an Origin so their edge is happy and
// abort after 8s so a stalled fetch never hangs the admin request.
async function neroFetch(u) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(u, { headers: { 'Origin': 'https://www.nero.fan', 'Accept': 'application/json' }, signal: ctrl.signal });
    if (!r.ok) throw new Error('nero ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

// ----- go-live notifications: SMS + email fan-out when a session flips to live -----
// Fires once per session (idempotent via notification_log). Bounded + capped so it stays
// within the function budget; at large registrant counts this should move to a queued
// drain, but for the realistic early audience an inline concurrency-limited pass covers it.
// Audience = the session's own verified participants (registering for the session is the
// consent basis for its go-live notice). SMS additionally requires sms_marketing_consent.
const NOTIFY_CAP = 800;          // hard ceiling per go-live; overflow is logged, never silently dropped
const NOTIFY_CONCURRENCY = 8;

// Run fn over items with at most `limit` in flight (keeps the fan-out inside the budget).
async function runLimited(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; await fn(items[idx], idx); }
  });
  await Promise.all(workers);
}

function publicBaseFromReq(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'anr.makinitmag.com';
  return `${proto}://${host}`;
}
// Request-free flavour, for work driven by the cron rather than by a click. Every link in a
// daily send rides this, including the signed manage/unsubscribe link, so PUBLIC_BASE_URL
// is worth setting on any deployment that is not the production host.
function publicBase() {
  return (process.env.PUBLIC_BASE_URL || 'https://anr.makinitmag.com').replace(/\/+$/, '');
}
// The console link to ONE pushed record's results, handed back to makinitmag so the webform
// submission can keep it. Built from the day and the ref, never the round id: a cold re-push
// deletes and re-inserts every round, so a round id in a saved link would go dead.
// Admin-only page; the link itself carries no PII.
function recordResultsUrl(day, ref) {
  return publicBase() + '/admin?day=' + encodeURIComponent(day) + '&ref=' + encodeURIComponent(ref);
}

async function alreadyNotified(sessionId, participantId, channel) {
  return !!(await db.get('SELECT 1 FROM notification_log WHERE session_id = ? AND participant_id = ? AND channel = ?', [sessionId, participantId, channel]));
}
async function logNotify(sessionId, p, channel, destination, status, error) {
  try {
    await db.run('INSERT INTO notification_log (id, session_id, participant_id, user_id, channel, destination, status, error, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [id(12), sessionId, p.id, p.user_id || null, channel, destination || null, status, error || null, now()]);
  } catch (e) { /* unique-index race: another worker logged first — fine */ }
}

async function dispatchGoLiveNotifications(session, base, channels) {
  const wantEmail = !!(channels && channels.email);
  const wantSms = !!(channels && channels.sms);
  // Push (channels.push) is not wired yet — deferred behind the PWA shell; ignore it here.
  if (!wantEmail && !wantSms) return { attempted: 0, sent: 0, failed: 0 };
  const sessionId = session.id;
  // AUDIENCE vs GATE — keep these straight (028):
  //   AUDIENCE = this room's own verified participants. Registering for a room is what
  //     puts you on this list; it is NOT a platform-wide broadcast list.
  //   GATE = the room_live topic preference. The register screen carries a "notify me
  //     when this and future rooms go live" checkbox, so honouring the topic here is just
  //     honouring the box they ticked. Without this gate the settings page would offer a
  //     switch that does nothing, which is worse than not offering it.
  // Invite-only rooms use the SAME topic deliberately — see the NOTIFY_TOPICS comment.
  const topic = 'room_live';
  // Consent and phone come from `users`, NOT from the participant snapshot: the snapshot
  // is written at join time, so a room joined before an opt-out would otherwise still
  // carry a stale sms_marketing_consent = 1 and get texted.
  const parts = await db.all(
    `SELECT pt.id, pt.user_id, pt.email, COALESCE(u.phone, pt.phone) AS phone,
            COALESCE(u.sms_marketing_consent, pt.sms_marketing_consent) AS sms_marketing_consent,
            CASE WHEN ${activeUserSql('u')} THEN 0 ELSE 1 END AS blocked, COALESCE(u.email_opt_out, 0) AS email_opt_out,
            pe.enabled AS pref_email, ps.enabled AS pref_sms
       FROM participants pt
       LEFT JOIN users u ON u.uid = pt.user_id
       LEFT JOIN notify_prefs pe ON pe.uid = pt.user_id AND pe.topic = ? AND pe.channel = 'email'
       LEFT JOIN notify_prefs ps ON ps.uid = pt.user_id AND ps.topic = ? AND ps.channel = 'sms'
      WHERE pt.session_id = ? AND pt.verified = 1`,
    [topic, topic, sessionId]);
  if (!parts.length) return { attempted: 0, sent: 0, failed: 0 };
  // Absent pref row => the catalog default, exactly as notifyAudience() resolves it.
  const defEmail = notifyDefault(topic, 'email'), defSms = notifyDefault(topic, 'sms');
  const onEmail = p => (p.pref_email == null ? defEmail : Number(p.pref_email)) === 1;
  const onSms   = p => (p.pref_sms   == null ? defSms   : Number(p.pref_sms))   === 1;
  const capped = parts.slice(0, NOTIFY_CAP);
  if (parts.length > NOTIFY_CAP) console.warn(`[NOTIFY] session ${sessionId}: ${parts.length} participants exceeds cap ${NOTIFY_CAP}; notifying first ${NOTIFY_CAP}.`);
  const url = `${base}/?s=${encodeURIComponent(sessionId)}`;
  const name = session.name || 'The A&R Room';
  const subject = `${name} is live · Enter the A&R evaluation`;
  const text = `${name} is live in The A&R Room. Enter the evaluation: ${url}\n\n${subscribeBlockText()}`;
  let sent = 0, failed = 0;
  await runLimited(capped, NOTIFY_CONCURRENCY, async (p) => {
    if (Number(p.blocked) === 1) return;
    if (wantEmail && p.email && !Number(p.email_opt_out) && onEmail(p)
        && !(await alreadyNotified(sessionId, p.id, 'email'))) {
      const manage = notifyManageUrl(base, p.user_id);
      const html = `<div style="font-family:system-ui,sans-serif;font-size:16px;line-height:1.5">
    <p><strong>${escapeHtml(name)}</strong> is now live in The A&amp;R Room.</p>
    <p>Evaluate records, predict the room's consensus, and build your monthly ranking.</p>
    <p><a href="${url}" style="display:inline-block;background:#4bb749;color:#06210b;font-weight:700;padding:12px 20px;border-radius:10px;text-decoration:none">Enter the evaluation →</a></p>
    <p style="color:#666;font-size:13px">${url}</p>
    <p style="color:#444;font-size:14px">${escapeHtml(SUBSCRIBE_LINE)} <a href="${LIVE_SUBSCRIBE_URL}" style="color:#2d7a2b;font-weight:700">${SUBSCRIBE_CTA} →</a></p>
    ${notifyFooterHtml(manage)}</div>`;
      const r = await sendEmail(p.email, subject, html, `${text}\n\n${notifyFooterText(manage)}`, notifySendOpts(base, p.user_id, 'room_live'));
      await noteEmailOutcome(p.email, r);
      await logNotify(sessionId, p, 'email', p.email, r.ok ? 'sent' : 'failed', r.error);
      r.ok ? sent++ : failed++;
    }
    if (wantSms && p.phone && Number(p.sms_marketing_consent) === 1 && onSms(p)
        && !(await alreadyNotified(sessionId, p.id, 'sms'))) {
      const smsBody = goLiveSmsBody(name, url, notifyManageUrl(base, p.user_id));
      const r = await sendSms(p.phone, smsBody);
      await logNotify(sessionId, p, 'sms', p.phone, r.ok ? 'sent' : 'failed', r.error);
      r.ok ? sent++ : failed++;
    }
  });
  console.log(`[NOTIFY] session ${sessionId} go-live: ${sent} sent, ${failed} failed across ${capped.length} participants`);
  return { attempted: capped.length, sent, failed };
}

// ---------- ratify: compute result, points, ranks, bump totals ----------
async function ratifyRound(round) {
  // Poll type is now per-round (rounds.poll_type); the session is only a fallback for
  // any legacy round row that predates the column.
  const isBinary = (round.poll_type || 'rating') === 'binary';
  return db.tx(async (tx) => {
    const votes = await tx.all('SELECT * FROM votes WHERE round_id = ?', [round.id]);
    if (!votes.length) {
      if (isBinary) {
        await tx.run("UPDATE rounds SET status = 'ratified', split_a = NULL WHERE id = ?", [round.id]);
        return { ranked: [], split_a: null, poll_type: 'binary' };
      }
      await tx.run("UPDATE rounds SET status = 'ratified', room_average = NULL WHERE id = ?", [round.id]);
      return { ranked: [], room_average: null, poll_type: 'rating' };
    }

    let ranked, resultField;
    if (isBinary) {
      const actualA = roomSplitA(votes);
      ranked = rankBinaryVotes(votes, actualA);
      resultField = { split_a: actualA };
      await tx.run("UPDATE rounds SET status = 'ratified', split_a = ? WHERE id = ?", [actualA, round.id]);
    } else {
      const avg = roomAverage(votes);
      ranked = rankVotes(votes, avg);
      resultField = { room_average: avg };
      await tx.run("UPDATE rounds SET status = 'ratified', room_average = ? WHERE id = ?", [avg, round.id]);
    }
    for (const v of ranked) {
      await tx.run('UPDATE votes SET points = ?, err = ?, tier = ?, rank = ? WHERE id = ?', [v.points, v.err, v.tier, v.rank, v.id]);
    }
    // Bump each participant's running total by the points earned this round.
    // A round can be negative, but the cumulative leaderboard total never drops below 0.
    // This rollup is poll-type-agnostic — it just sums vote points.
    for (const v of ranked) {
      await tx.run('UPDATE participants SET total_points = CASE WHEN total_points + ? < 0 THEN 0 ELSE total_points + ? END WHERE id = ?', [v.points, v.points, v.participant_id]);
      // Also accrue to the durable user's lifetime total (floored at 0), for cross-event stats.
      await tx.run('UPDATE users SET lifetime_points = CASE WHEN lifetime_points + ? < 0 THEN 0 ELSE lifetime_points + ? END WHERE uid = (SELECT user_id FROM participants WHERE id = ?)', [v.points, v.points, v.participant_id]);
      // Count this round toward the user's lifetime rounds_voted (engagement stat).
      await tx.run('UPDATE users SET rounds_voted = rounds_voted + 1 WHERE uid = (SELECT user_id FROM participants WHERE id = ?)', [v.participant_id]);
    }
    return { ranked, ...resultField, poll_type: isBinary ? 'binary' : 'rating' };
  });
}

// Final standings for a settled pack. PII-safe by construction: display name, city and
// the two score numbers only — never email or phone, because this rides the public
// /api/sidebet response. Nothing here is readable before status='settled' (callers gate
// on it): the standings are derived from pick counts, which stay sealed until then.
const SIDEBET_RESULT_LIMIT = 25;
// Pick the Hits ballots rank 16 songs by default (operator, 2026-11-17; Pack 12 was 18). Only
// the DEFAULT for a new pack: every pack carries its own picks_required, set on the console form.
const HITS_DEFAULT_PICKS = 16;
async function sidebetResults(pack, limit = SIDEBET_RESULT_LIMIT) {
  const rows = await db.all(
    `SELECT se.rank, se.correct, se.distance, se.entry_no, u.name, u.location
       FROM sidebet_entries se JOIN users u ON u.uid = se.user_id
      WHERE se.pack_id = ? AND se.rank IS NOT NULL
      ORDER BY se.rank ASC, se.entry_no ASC
      LIMIT ?`, [pack.id, limit]);
  return rows.map(r => ({
    rank: Number(r.rank), correct: Number(r.correct), distance: Number(r.distance),
    name: dispName(r.name), location: r.location || null,
  }));
}

// ---------- routes ----------
// Queue (or open) a round in a live session. Shared by the console's queue form and the
// tournament's "Queue matchup" (045), so a tournament poll is an ordinary binary round that
// also remembers which match it belongs to (tournament_match_id).
// Returns { ok, payload } or { ok:false, error, status }.
async function queueRound(session, body) {
  const { song_title, song_artist, song_note, giveaway, option_b_title, option_b_artist, poll_type,
    artist_email, artist_phone, roundId, pack_song_a, pack_song_b, tournamentMatchId } = body;
  const sessionId = session.id;
  const fail = (error, status = 400) => ({ ok: false, error, status });
  {
    // A drop's records arrive as one approved batch from Drupal and are numbered at insert.
    // Hand-adding here would either auto-open into a running window or land a pending round
    // the lifecycle never picks up — and either way it breaks the day's idx sequence.
    if (isAsync(session)) return fail('A&R Daily records come from the approved daily push, not the queue form', 409);
    // `roundId` = "this form is already a queued round" — the console sends it when the form
    // was auto-filled from a review-site push, which stages the record server-side. Without
    // it, pressing Add would queue a SECOND copy of the song already sitting on deck. Scoped
    // to PENDING rounds in this room, so it can never rewrite one that's playing or ratified;
    // an unknown/stale id falls through to a normal insert rather than erroring at the host
    // mid-show. Everything below (open-if-idle, poll-type resolution) is shared.
    let bound = null;
    if (roundId) bound = await db.get("SELECT * FROM rounds WHERE id = ? AND session_id = ? AND status = 'pending'", [roundId, sessionId]);
    // Poll type is PER-ROUND now. Resolve it: explicit body value → the session's most
    // recent round's type (so it persists round-to-round) → the session default → rating.
    let pt = poll_type === 'binary' ? 'binary' : (poll_type === 'rating' ? 'rating' : null);
    if (!pt) {
      const last = await db.get('SELECT poll_type FROM rounds WHERE session_id = ? ORDER BY created_at DESC LIMIT 1', [sessionId]);
      pt = (last && last.poll_type) || (session.poll_type === 'binary' ? 'binary' : 'rating');
    }
    const isBinary = pt === 'binary';
    // Sidebet (033): a binary matchup queued FROM the service pack carries the two
    // pack_song ids, which is what lets the played set derive at settle instead of the
    // host re-ticking 18 boxes. Validated against the pack actually linked to THIS room
    // — an id from another pack would silently mark the wrong song as played, and that
    // decides a cash prize. A round is never rejected over this: an unrecognised id is
    // dropped and the host confirms by hand, which the settle checklist already expects.
    let packA = null, packB = null;
    if (isBinary && (pack_song_a || pack_song_b)) {
      const linked = await db.get("SELECT id FROM packs WHERE session_id = ? AND status <> 'settled' ORDER BY created_at DESC LIMIT 1", [sessionId]);
      if (linked) {
        const okSong = async (sid) => {
          if (!sid) return null;
          const r = await db.get('SELECT id FROM pack_songs WHERE id = ? AND pack_id = ?', [sid, linked.id]);
          return r ? r.id : null;
        };
        packA = await okSong(pack_song_a);
        packB = await okSong(pack_song_b);
      }
    }
    if (!song_title || !song_title.trim()) return fail(isBinary ? 'Song A title required' : 'Song title required');
    // Binary rounds need both sides; Song A reuses song_title/song_artist.
    if (isBinary && (!option_b_title || !option_b_title.trim())) return fail('Song B title required');
    // Queued songs don't get a round number (idx) until they're actually opened —
    // they're played in queue order, which may differ from the order added.
    const rid = bound ? bound.id : id(9);
    if (bound) {
      // Same fields, written over the record already on deck — the host's edits win over what
      // the review site pushed. queue_pos is left alone so a reordered queue stays reordered.
      await db.run(
        `UPDATE rounds SET poll_type = ?, song_title = ?, song_artist = ?, song_note = ?, giveaway = ?,
           option_b_title = ?, option_b_artist = ?, artist_email = ?, artist_phone = ?,
           pack_song_a = ?, pack_song_b = ?, tournament_match_id = COALESCE(?, tournament_match_id) WHERE id = ?`,
        [pt, song_title.trim(), (song_artist || '').trim(), (song_note || '').trim(), (giveaway || '').trim(),
         isBinary ? (option_b_title || '').trim() : null, isBinary ? (option_b_artist || '').trim() : null,
         cleanArtistEmail(artist_email), cleanArtistPhone(artist_phone), packA, packB, tournamentMatchId || null, rid]
      );
    } else {
      const maxPos = (await db.get("SELECT COALESCE(MAX(queue_pos),0) AS m FROM rounds WHERE session_id = ? AND status = 'pending'", [sessionId])).m;
      await db.run(
        `INSERT INTO rounds (id, session_id, idx, queue_pos, poll_type, song_title, song_artist, song_note, giveaway, option_b_title, option_b_artist, artist_email, artist_phone, pack_song_a, pack_song_b, tournament_match_id, status, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'pending', ?)`,
        [rid, sessionId, 0, Number(maxPos) + 1, pt, song_title.trim(), (song_artist || '').trim(), (song_note || '').trim(), (giveaway || '').trim(),
         isBinary ? (option_b_title || '').trim() : null, isBinary ? (option_b_artist || '').trim() : null,
         cleanArtistEmail(artist_email), cleanArtistPhone(artist_phone), packA, packB, tournamentMatchId || null, now()]
      );
    }
    // Straight to open unless a round is already in play — then it waits in the queue.
    // Removes the mandatory add-then-open two-step for the common case. As of 030 "open"
    // means LISTENING: the record goes up and the room hears it, and the host presses
    // Advance to start the clock. Opening straight into voting would start a countdown
    // before anyone had heard the song, which is the thing staging exists to prevent.
    const inPlay = await db.get("SELECT id FROM rounds WHERE session_id = ? AND status IN ('listening','voting','closed')", [sessionId]);
    if (!inPlay) {
      const started = (await db.get("SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status IN ('listening','voting','closed','ratified')", [sessionId])).c;
      await db.run("UPDATE rounds SET status = 'listening', idx = ?, opens_at = ?, closes_at = NULL WHERE id = ?",
        [Number(started) + 1, now(), rid]);
      if (session.status === 'upcoming') await db.run("UPDATE sessions SET status = 'live', scheduled_at = COALESCE(scheduled_at, ?) WHERE id = ?", [now(), sessionId]);
      await realtime.publish(sessionId, 'round');
      return { ok: true, payload: { roundId: rid, opened: true, status: 'listening' } };
    }
    return { ok: true, payload: { roundId: rid, opened: false } };
  }
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  // Tournaments (045): public page data + the reminder list, and the admin dashboard.
  if (p === '/api/tournament' || p.startsWith('/api/tournament/') || p.startsWith('/api/admin/tournament')) {
    const handled = await tournaments.handle(req, res, url);
    if (handled !== false) return;
  }

  // Pick the Hits (055): the notify list, its unsubscribe, and the admin tally + sends.
  if (p.startsWith('/api/hits/') || p === '/api/admin/hits' || p.startsWith('/api/admin/hits/')) {
    const handled = await hits.handle(req, res, url);
    if (handled !== false) return;
  }

  // ----- create session (admin bootstrap) -----
  if (p === '/api/session' && method === 'POST') {
    // Session creation is invite-only: only a platform admin or an upgraded host may create.
    // (Regular viewers never should have been able to — this closes that gap.)
    const creator = await userFromAuth(req);
    if (!creator || !(creator.role === 'admin' || creator.role === 'host')) return bad(res, 'Host access required', 403);
    const { name, defaultMinutes, scheduledAt, status, pollType, watchUrl, submitUrl, lobbyMessage, bannerId, geoLabel, geoLat, geoLng, geoRadius } = await readBody(req);
    if (!name || !name.trim()) return bad(res, 'Room name required');
    const sid = id(5).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || id(4);
    const adminToken = id(18);
    const dm = clampMinutes(defaultMinutes != null ? defaultMinutes : DEFAULT_MINUTES);
    // Poll type is fixed at creation; rounds inherit it. 'rating' (0-9) is the default.
    const pt = pollType === 'binary' ? 'binary' : 'rating';
    // Optional event config — a stream link and a lobby message.
    const wu = cleanUrl(watchUrl);
    const su = cleanUrl(submitUrl);
    const lm = (lobbyMessage || '').toString().trim().slice(0, 500) || null;
    const bid = bannerId || null; // optional default ad set at creation
    // Optional venue, settable at creation (geocoded address). Enforcement stays off
    // until the host turns geo_mode on later.
    const gla = Number(geoLat), gln = Number(geoLng);
    const haveGeo = Number.isFinite(gla) && Number.isFinite(gln) && Math.abs(gla) <= 90 && Math.abs(gln) <= 180;
    const grad = Number.isFinite(Number(geoRadius)) ? Math.min(5000, Math.max(25, Math.round(Number(geoRadius)))) : null;
    const glabel = (geoLabel || '').toString().trim().slice(0, 200) || null;
    // Owner = the logged-in user creating it (if any). Falls back to null (legacy token still works).
    const ownerUid = creator.uid; // gated above → always present
    // New sessions are 'live' by default, or 'upcoming' if a future start is given.
    const st = (status === 'upcoming' || (scheduledAt && Number(scheduledAt) > now())) ? 'upcoming' : 'live';
    // Host default banner: applied when the creator set one and no explicit banner came in.
    // (Watch/submit/description defaults prefill CLIENT-side so the host can clear them.)
    let bidFinal = bid;
    // Review-site auto-fill is a host default too: the show spins up a NEW room every week,
    // and a mode you have to re-arm every week is a mode that's off the night you forget.
    let ingestAutoFinal = 0;
    if (creator.host_defaults) {
      try {
        const hd = JSON.parse(creator.host_defaults);
        if (hd && hd.bannerId && !bidFinal) {
          const b = await db.get('SELECT id FROM banners WHERE id = ? AND (owner_uid = ? OR owner_uid IS NULL)', [hd.bannerId, creator.uid]);
          if (b) bidFinal = b.id;
        }
        // Re-checked at creation, not trusted from the stored blob: a host demoted since
        // setting it must not keep minting rooms that stream artist contact at them.
        if (hd && hd.ingestAuto && creator.role === 'admin') ingestAutoFinal = 1;
      } catch (e) { /* malformed defaults never block creation */ }
    }
    // A room born 'live' starts NOW — stamp scheduled_at so every started room has a
    // real start time (an unscheduled 'upcoming' room gets stamped at go-live instead).
    const ts = now();
    await db.run('INSERT INTO sessions (id, name, admin_token, owner_uid, status, scheduled_at, default_minutes, poll_type, watch_url, submit_url, lobby_message, banner_id, geo_lat, geo_lng, geo_radius, geo_label, ingest_auto, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [sid, name.trim(), adminToken, ownerUid, st, scheduledAt ? Number(scheduledAt) : (st === 'live' ? ts : null), dm, pt, wu, su, lm, bidFinal, haveGeo ? gla : null, haveGeo ? gln : null, haveGeo ? grad : null, glabel, ingestAutoFinal, ts]);
    return send(res, 200, { sessionId: sid, adminToken, pollType: pt });
  }

  // ===== HOST/ADMIN LOGIN (identity-based, email OTP — no per-session token) =====
  if (p === '/api/auth/request' && method === 'POST') {
    const { email } = await readBody(req);
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad(res, 'Enter a valid email');
    const em = email.toLowerCase();
    const code = code6();
    // Reuse the otps table with a sentinel session_id for auth-scope codes.
    await db.run("DELETE FROM otps WHERE email = ? AND session_id = '__auth__'", [em]);
    await db.run("INSERT INTO otps (email, session_id, code, expires_at, attempts) VALUES (?, '__auth__', ?, ?, 0)",
      [em, code, now() + 10 * 60 * 1000]);
    const r = await sendOtp(email, code, 'your account');
    // PII-safe "what's already on file" hint so the Join flow can skip steps a returning
    // member has already done (name/phone fields, the profile step). Booleans only.
    const prior = await db.get('SELECT name, phone, profile_complete FROM users WHERE email = ?', [em]);
    const known = {
      exists: !!prior,
      hasName: !!(prior && (prior.name || '').trim()),
      hasPhone: !!(prior && (prior.phone || '').replace(/\D/g, '').length >= 7),
      profileComplete: !!(prior && prior.profile_complete),
    };
    return send(res, 200, { sent: true, devCode: r.devCode || null, known });
  }

  if (p === '/api/auth/verify' && method === 'POST') {
    const { email, code, name, phone, notifyRooms, ref } = await readBody(req);
    if (!email || !code) return bad(res, 'Email and code required');
    const em = email.toLowerCase();
    const otp = await db.get("SELECT * FROM otps WHERE email = ? AND session_id = '__auth__'", [em]);
    if (!otp) return bad(res, 'Request a code first');
    if (now() > Number(otp.expires_at)) return bad(res, 'Code expired. Request a new one.');
    if (String(otp.code) !== String(code).trim()) {
      await db.run("UPDATE otps SET attempts = attempts + 1 WHERE email = ? AND session_id = '__auth__'", [em]);
      return bad(res, 'Incorrect code');
    }
    // Find or create the durable user.
    let user = await db.get('SELECT * FROM users WHERE email = ?', [em]);
    if (!user) {
      const uid = id(12);
      await db.run('INSERT INTO users (uid, email, first_seen, last_seen) VALUES (?,?,?,?)', [uid, em, now(), now()]);
      user = await db.get('SELECT * FROM users WHERE uid = ?', [uid]);
      // The join link's ?ref= rides the signup: a brand-new account is attributed to the A&R
      // whose link brought it in (never a self-referral, never reassigned).
      await attributeReferral(user.uid, ref, null);
    } else {
      await db.run('UPDATE users SET last_seen = ? WHERE uid = ?', [now(), user.uid]);
    }
    // Blocked accounts can't log in (admins are never blocked).
    if (user.blocked) return bad(res, 'This account has been suspended.', 403);
    // Logging in with the email code IS how a deactivated A&R comes back (046).
    await reactivateUser(user);
    // "Join the A&R Team" signup carries a display name + optional phone — set them on
    // the account (phone present => SMS opt-in, same model as a session join).
    const sName = (name || '').toString().trim().slice(0, MAX_NAME);
    if (sName) { await db.run("UPDATE users SET name = COALESCE(NULLIF(?, ''), name) WHERE uid = ?", [sName, user.uid]); user.name = user.name || sName; }
    const sPhoneRaw = (phone || '').toString().trim();
    if (sPhoneRaw && !sPhoneRaw.includes('•') && sPhoneRaw.replace(/\D/g, '').length >= 7) {
      // DERIVATION SITE 1 of 3 (see also /api/join/verify and /api/join/account).
      // Phone presence is still the consent basis for anyone who has never opened the
      // contact center. Once they HAVE (sms_pref_set_at set), the number is still saved
      // but consent is left exactly as they set it — otherwise a deliberate opt-out gets
      // silently reversed by the next signup, which is a real TCPA problem (028).
      if (user.sms_pref_set_at == null) {
        await db.run('UPDATE users SET phone = ?, sms_marketing_consent = 1, sms_consent_at = ? WHERE uid = ?', [sPhoneRaw, now(), user.uid]);
      } else {
        await db.run('UPDATE users SET phone = ? WHERE uid = ?', [sPhoneRaw, user.uid]);
      }
    }
    // Registration checkbox: "Notify me when this and future rooms go live." Absent =>
    // write nothing, so an older client can never silently unsubscribe anybody.
    await applyRegisterNotifyChoice(user.uid, notifyRooms);
    // First-account-is-admin: the operator's first host login on a fresh install becomes
    // admin (a session can't exist without a host, so this fires before any player joins).
    if (user.role !== 'admin' && await maybePromoteFirstAdmin(user.uid)) user.role = 'admin';
    // ADMIN_EMAIL fallback/override: promote the configured superuser at login.
    const adminEmail = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();
    if (adminEmail && em === adminEmail && user.role !== 'admin') {
      await db.run("UPDATE users SET role = 'admin' WHERE uid = ?", [user.uid]);
      user.role = 'admin';
    }
    // Issue a durable auth token.
    const token = id(24);
    await db.run('INSERT INTO auth_tokens (token, uid, created_at, last_used, expires_at) VALUES (?,?,?,?,?)',
      [token, user.uid, now(), now(), now() + AUTH_TTL]);
    await db.run("DELETE FROM otps WHERE email = ? AND session_id = '__auth__'", [em]);
    return send(res, 200, { token, role: user.role, uid: user.uid, email: user.email, name: user.name || null, perms: effectivePerms(user) });
  }

  // Who am I? (validates a stored auth token)
  if (p === '/api/auth/me' && method === 'GET') {
    const user = await userFromAuth(req);
    if (!user) return bad(res, 'Not logged in', 401);
    return send(res, 200, { uid: user.uid, email: user.email, name: user.name || null, role: user.role, perms: effectivePerms(user) });
  }

  // Log out this device, or all devices for this user.
  if (p === '/api/auth/logout' && method === 'POST') {
    const { allDevices } = await readBody(req);
    const tok = req.headers['x-auth-token'];
    if (!tok) return send(res, 200, { ok: true });
    if (allDevices) {
      const t = await db.get('SELECT uid FROM auth_tokens WHERE token = ?', [tok]);
      if (t) await db.run('DELETE FROM auth_tokens WHERE uid = ?', [t.uid]);
    } else {
      await db.run('DELETE FROM auth_tokens WHERE token = ?', [tok]);
    }
    return send(res, 200, { ok: true });
  }

  // List sessions the logged-in user can manage (admin: all; host: owned), grouped by status.
  if (p === '/api/auth/sessions' && method === 'GET') {
    const user = await userFromAuth(req);
    if (!user) return bad(res, 'Not logged in', 401);
    // Extra columns power the session cards: series_id (series chip), poll_type
    // (game-type attr), geo_mode (location-rule attr), ar_count (verified
    // participants — labelled "A&Rs" in the UI), and round_count (ratified, i.e.
    // scored, rounds). All cheap at this scale. Newest first: the room you just
    // ended should be at the top of its group, not the bottom.
    // mode / async_state / results_at let the console tell a daily drop that is OPEN from one
    // that has closed and is waiting on its results: both are status='live' (flipping a drop to
    // 'completed' at the close would reveal the averages on /daily before results go out).
    const cols = `id, name, status, scheduled_at, owner_uid, created_at, series_id, poll_type, geo_mode,
      mode, async_state, results_at,
      (SELECT COUNT(*) FROM participants pp WHERE pp.session_id = sessions.id AND pp.verified = 1) AS ar_count,
      (SELECT COUNT(*) FROM rounds rr WHERE rr.session_id = sessions.id AND rr.status = 'ratified') AS round_count`;
    const rows = user.role === 'admin'
      ? await db.all(`SELECT ${cols} FROM sessions WHERE deleted_at IS NULL ORDER BY created_at DESC`, [])
      : await db.all(`SELECT ${cols} FROM sessions WHERE owner_uid = ? AND deleted_at IS NULL ORDER BY created_at DESC`, [user.uid]);
    return send(res, 200, { role: user.role, sessions: rows.map(r => ({ ...r, phase: sessionPhase(r) })) });
  }

  // ----- request OTP -----
  if (p === '/api/join/request' && method === 'POST') {
    const { sessionId, email, accessCode } = await readBody(req);
    const session = await db.get('SELECT * FROM sessions WHERE id = ?', [sessionId]);
    if (!session || session.deleted_at) return bad(res, 'Room not found', 404);
    if ((session.status === 'completed' || session.status === 'archived') && !(await replayJoinOpen(session))) return bad(res, 'This room is closed');
    // Invite-only gate: a session with an access code only mints OTPs for people who
    // have it. Returning players re-joining still pass through here, so the code
    // guards every entry into the room. Case/whitespace-insensitive.
    if (session.access_code) {
      const given = (accessCode || '').toString().trim().toUpperCase();
      if (given !== session.access_code.trim().toUpperCase()) {
        return send(res, 403, { error: 'access_code_required', message: given ? 'That room code isn’t right.' : 'This room is invite-only — enter the room code.' });
      }
    }
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad(res, 'Enter a valid email');
    const code = code6();
    await db.run('DELETE FROM otps WHERE email = ? AND session_id = ?', [email.toLowerCase(), sessionId]);
    await db.run('INSERT INTO otps (email, session_id, code, expires_at, attempts) VALUES (?,?,?,?,0)',
      [email.toLowerCase(), sessionId, code, now() + 10 * 60 * 1000]);
    const r = await sendOtp(email, code, session.name);
    const prior = await db.get('SELECT name, phone FROM users WHERE email = ?', [email.toLowerCase()]);
    // What's on file, as BOOLEANS (the /api/auth/request `known` shape): the code screen
    // shows only the fields still missing. Nothing personal goes back before the code is
    // checked — this used to return the display name to anyone who typed an email.
    const known = {
      exists: !!prior,
      hasName: !!(prior && (prior.name || '').trim()),
      hasPhone: !!(prior && (prior.phone || '').replace(/\D/g, '').length >= 7),
    };
    return send(res, 200, { sent: true, devCode: r.devCode || null,
      sessionName: session.name, watchUrl: session.watch_url || null,
      returning: !!prior, known });
  }

  // ----- verify OTP + create/return participant -----
  if (p === '/api/join/verify' && method === 'POST') {
    const { sessionId, email, code, name, phone, keepPhone, ref, notifyRooms } = await readBody(req);
    const em = (email || '').toLowerCase();
    // Phone handling: ignore the masked hint if it's ever echoed back; only a value with
    // real digits counts as a newly typed number.
    const phRaw = (phone || '').trim();
    const newPhone = (phRaw && !phRaw.includes('•') && phRaw.replace(/\D/g, '').length >= 7) ? phRaw : '';
    const refIn = (ref || '').toString().trim().toUpperCase().slice(0, 12) || null;
    const otp = await db.get('SELECT * FROM otps WHERE email = ? AND session_id = ?', [em, sessionId]);
    if (!otp) return bad(res, 'Request a code first');
    if (otp.attempts >= 6) return bad(res, 'Too many attempts. Request a new code.');
    if (now() > Number(otp.expires_at)) return bad(res, 'Code expired. Request a new one.');
    if (String(code).trim() !== otp.code) {
      await db.run('UPDATE otps SET attempts = attempts + 1 WHERE email = ? AND session_id = ?', [em, sessionId]);
      return bad(res, 'Incorrect code');
    }
    // Re-check the session is still open (belt-and-suspenders: could close between
    // requesting a code and verifying). You can only register for upcoming/live sessions.
    const vSession = await db.get('SELECT * FROM sessions WHERE id = ?', [sessionId]);
    if (!vSession || vSession.deleted_at || ((vSession.status === 'completed' || vSession.status === 'archived') && !(await replayJoinOpen(vSession)))) return bad(res, 'This room is closed', 400);
    // ---- durable user identity (keyed on email, spans all sessions) ----
    // Recognize a returning player by email; create a permanent uid the first time.
    let user = await db.get('SELECT * FROM users WHERE email = ?', [em]);
    if (user && user.blocked) return bad(res, 'This account has been suspended.', 403);
    if (user) await reactivateUser(user);   // a verified code brings a deactivated A&R back (046)
    // A returning A&R's code screen hides the name field when one is on file, so a blank
    // name means "keep mine" — and THIS session's participant row still needs it.
    const typedName = (name || '').trim().slice(0, MAX_NAME);
    const joinName = typedName || (user ? (user.name || '').trim().slice(0, MAX_NAME) : '');
    if (!joinName) return bad(res, 'Add a display name');
    const storedDigits = user ? (user.phone || '').replace(/\D/g, '') : '';
    // Providing a phone number IS the SMS opt-in (disclosure sits under the field). The
    // effective phone is: a newly typed number, OR the stored number kept by a returning
    // user (keepPhone flag, field left as the mask). Consent = does an effective phone
    // exist. Derived server-side; no client consent flag is trusted.
    const keepingStored = (keepPhone === true || keepPhone === 1 || keepPhone === '1') && storedDigits.length >= 7;
    const effectivePhone = newPhone || (keepingStored ? user.phone : '');
    const consent = (effectivePhone.replace(/\D/g, '').length >= 7) ? 1 : 0;
    // DERIVATION SITE 2 of 3. `consent` above is the phone-presence derivation; it governs
    // only until an A&R makes an explicit SMS decision in the contact center. After that
    // (sms_pref_set_at set) their stored choice wins and this join must not touch it — in
    // BOTH directions, so neither a re-typed number nor an omitted one can flip it (028).
    const prefSet = !!(user && user.sms_pref_set_at != null);
    let effConsent = consent;

    if (user) {
      await db.run('UPDATE users SET last_seen = ?, name = COALESCE(NULLIF(?,\'\'), name) WHERE uid = ?',
        [now(), typedName, user.uid]);
      // Save a newly typed number (masked/echoed values were filtered out above). A number
      // is data — storing it is always fine; only the CONSENT flag is protected.
      if (newPhone) await db.run('UPDATE users SET phone = ? WHERE uid = ?', [newPhone, user.uid]);
      const wasConsented = user.sms_marketing_consent === 1 || user.sms_marketing_consent === true;
      if (prefSet) {
        effConsent = wasConsented ? 1 : 0;   // their explicit choice stands, untouched
      } else if (consent && !wasConsented) {
        // Consent reconciliation (unchanged for anyone who never set a preference). A
        // phone present (new or kept) => opted in, stamped on a fresh opt-in.
        await db.run('UPDATE users SET sms_marketing_consent = 1, sms_consent_at = ? WHERE uid = ?', [now(), user.uid]);
      } else if (!consent && wasConsented) {
        // Had consent, provided/kept no number now => withdrawal. The stored number stays
        // on file; sms_consent_at is never cleared, sms_optout_at records the withdrawal.
        await db.run('UPDATE users SET sms_marketing_consent = 0, sms_optout_at = ? WHERE uid = ?', [now(), user.uid]);
      }
    } else {
      const uid = id(12);
      await db.run('INSERT INTO users (uid, email, name, phone, sms_marketing_consent, sms_consent_at, first_seen, last_seen, sessions_played, lifetime_points) VALUES (?,?,?,?,?,?,?,?,0,0)',
        [uid, em, joinName, effectivePhone || null, consent, consent ? now() : null, now(), now()]);
      user = { uid, email: em, isNewAccount: true };
    }
    // The per-session participant records the phone + consent for THIS signup. For an A&R
    // who has set an explicit preference, the snapshot mirrors their LIVE account consent
    // rather than re-deriving it — otherwise the admin export (and anything else reading
    // the snapshot) would claim a consent they've since revoked.
    const ph = effectivePhone || (prefSet ? (user.phone || '') : '');

    // ---- per-session player record (participants = this user, in this session) ----
    let participant = await db.get('SELECT * FROM participants WHERE session_id = ? AND email = ?', [sessionId, em]);
    const token = id(18);
    if (participant) {
      await db.run('UPDATE participants SET verified = 1, token = ?, user_id = ?, name = COALESCE(NULLIF(?,\'\'), name), phone = COALESCE(NULLIF(?,\'\'), phone), sms_marketing_consent = CASE WHEN ? = 1 THEN 1 ELSE sms_marketing_consent END WHERE id = ?',
        [token, user.uid, joinName, ph, effConsent, participant.id]);
      // An explicit opt-out must also clear a stale snapshot left by an earlier signup —
      // the CASE above only ever raises the flag, never lowers it.
      if (prefSet && !effConsent) await db.run('UPDATE participants SET sms_marketing_consent = 0 WHERE id = ?', [participant.id]);
      // Give an existing referral-less participant a code if they somehow lack one.
      if (!participant.ref_code) await db.run('UPDATE participants SET ref_code = ? WHERE id = ?', [refCode(), participant.id]);
    } else {
      const pid = id(9);
      // Resolve the inviter for the per-session record: a code must map to a DIFFERENT,
      // verified participant in THIS session, and must not be a self-referral by email.
      // Anything else -> organic for the session display.
      let referredBy = null;
      if (refIn) {
        const inviter = await db.get('SELECT id, email, user_id FROM participants WHERE session_id = ? AND ref_code = ? AND verified = 1', [sessionId, refIn]);
        if (inviter && inviter.email !== em) referredBy = inviter.id;
      }
      // Durable FIRST-TOUCH attribution for the referral points: only a brand-new account
      // counts as "brought in" — referring an existing player never earns (their round history
      // would pay instantly otherwise). The ref is the referrer's uid off the durable join link,
      // or the per-session code above; set once, never reassigned.
      if (user.isNewAccount) await attributeReferral(user.uid, ref, sessionId);
      // Generate a unique-per-session code for the new player.
      let myCode = refCode();
      for (let tries = 0; tries < 5; tries++) {
        const clash = await db.get('SELECT 1 FROM participants WHERE session_id = ? AND ref_code = ?', [sessionId, myCode]);
        if (!clash) break;
        myCode = refCode();
      }
      await db.run('INSERT INTO participants (id, session_id, user_id, email, name, phone, sms_marketing_consent, ref_code, referred_by, token, verified, total_points, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,0,?)',
        [pid, sessionId, user.uid, em, joinName, ph || null, effConsent, myCode, referredBy, token, now()]);
      // First time this user appears in this session → count it toward sessions_played.
      await db.run('UPDATE users SET sessions_played = sessions_played + 1 WHERE uid = ?', [user.uid]);
    }
    // Registration checkbox: "Notify me when this and future rooms go live." Absent =>
    // write nothing, so an older client can never silently unsubscribe anybody.
    await applyRegisterNotifyChoice(user.uid, notifyRooms);
    await db.run('DELETE FROM otps WHERE email = ? AND session_id = ?', [em, sessionId]);
    return send(res, 200, { token });
  }

  // ----- register a logged-in account holder into a session (no OTP) -----
  // They're already identity-verified via their A&R account, so one tap adds them as a
  // participant. Only for upcoming/live sessions. Returns a per-session player token.
  if (p === '/api/join/account' && method === 'POST') {
    const user = await userFromAuth(req);
    if (!user) return bad(res, 'Not logged in', 401);
    if (user.blocked) return bad(res, 'This account has been suspended.', 403);
    const { sessionId, accessCode, notifyRooms } = await readBody(req);
    const session = await db.get('SELECT * FROM sessions WHERE id = ?', [sessionId]);
    if (!session || session.deleted_at) return bad(res, 'Room not found', 404);
    if ((session.status === 'completed' || session.status === 'archived') && !(await replayJoinOpen(session))) return bad(res, 'This room is closed — you can only register for upcoming or live rooms', 400);
    const em = (user.email || '').toLowerCase();
    // DERIVATION SITE 3 of 3 — the one-tap path, and the easiest to miss. Once an A&R has
    // made an explicit SMS decision, the snapshot mirrors their LIVE account consent
    // instead of re-deriving it from phone presence, so a one-tap re-join can't quietly
    // resurrect a consent they revoked (028).
    const consent = (user.sms_pref_set_at != null)
      ? ((user.sms_marketing_consent === 1 || user.sms_marketing_consent === true) ? 1 : 0)
      : (((user.phone || '').replace(/\D/g, '').length >= 7) ? 1 : 0);
    const token = id(18);
    let participant = await db.get('SELECT * FROM participants WHERE session_id = ? AND email = ?', [sessionId, em]);
    // Invite-only gate for the one-tap account join: same rule as /api/join/request.
    // Someone already seated in this session re-authing doesn't need the code again.
    if (session.access_code && !participant) {
      const given = (accessCode || '').toString().trim().toUpperCase();
      if (given !== session.access_code.trim().toUpperCase()) {
        return send(res, 403, { error: 'access_code_required', message: given ? 'That room code isn’t right.' : 'This room is invite-only — enter the room code.' });
      }
    }
    if (participant) {
      await db.run('UPDATE participants SET verified = 1, token = ?, user_id = ?, name = COALESCE(NULLIF(?,\'\'), name), phone = COALESCE(NULLIF(?,\'\'), phone), sms_marketing_consent = ? WHERE id = ?',
        [token, user.uid, (user.name || '').trim(), user.phone || '', consent, participant.id]);
      if (!participant.ref_code) await db.run('UPDATE participants SET ref_code = ? WHERE id = ?', [refCode(), participant.id]);
    } else {
      const pid = id(9);
      let myCode = refCode();
      for (let tries = 0; tries < 5; tries++) { const clash = await db.get('SELECT 1 FROM participants WHERE session_id = ? AND ref_code = ?', [sessionId, myCode]); if (!clash) break; myCode = refCode(); }
      await db.run('INSERT INTO participants (id, session_id, user_id, email, name, phone, sms_marketing_consent, ref_code, referred_by, token, verified, total_points, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,0,?)',
        [pid, sessionId, user.uid, em, (user.name || '').trim(), user.phone || null, consent, myCode, null, token, now()]);
      await db.run('UPDATE users SET sessions_played = sessions_played + 1, last_seen = ? WHERE uid = ?', [now(), user.uid]);
    }
    // Registration checkbox: "Notify me when this and future rooms go live." Absent =>
    // write nothing, so an older client can never silently unsubscribe anybody.
    await applyRegisterNotifyChoice(user.uid, notifyRooms);
    return send(res, 200, { token });
  }

  // ----- set / update name -----
  if (p === '/api/me/name' && method === 'POST') {
    const participant = await participantFromReq(req);
    if (!participant) return bad(res, 'Not authenticated', 401);
    const { name } = await readBody(req);
    if (!name || !name.trim()) return bad(res, 'Name required');
    await db.run('UPDATE participants SET name = ? WHERE id = ?', [name.trim(), participant.id]);
    return send(res, 200, { ok: true });
  }

  // ----- player live state (polled) -----
  if (p === '/api/me/state' && method === 'GET') {
    const participant = await participantFromReq(req);
    if (!participant) return bad(res, 'Not authenticated', 401);
    // ?replay=1: the page came through a Replay the Day door (053).
    return send(res, 200, await playerState(participant, { replay: url.searchParams.get('replay') === '1' }));
  }

  // Player's profile (3.5a) — lives on the durable `users` row behind the participant.
  // ===== HOST DEFAULTS (prefill for new rooms: watch/submit/description/banner) =====
  if (p === '/api/me/host-defaults' && method === 'GET') {
    const u = await userFromAuth(req);
    if (!u || !(u.role === 'admin' || u.role === 'host')) return bad(res, 'Host access required', 403);
    let d = {}; try { d = JSON.parse(u.host_defaults || '{}') || {}; } catch (e) {}
    let banner = null;
    if (d.bannerId) {
      const b = await db.get('SELECT id, label FROM banners WHERE id = ?', [d.bannerId]);
      if (b) banner = { id: b.id, label: b.label || null }; else d.bannerId = null;
    }
    return send(res, 200, { defaults: { watchUrl: d.watchUrl || '', submitUrl: d.submitUrl || '', lobbyMessage: d.lobbyMessage || '', bannerId: d.bannerId || null, ingestAuto: d.ingestAuto ? 1 : 0 }, banner });
  }
  if (p === '/api/me/host-defaults' && method === 'POST') {
    const u = await userFromAuth(req);
    if (!u || !(u.role === 'admin' || u.role === 'host')) return bad(res, 'Host access required', 403);
    const body = await readBody(req);
    let cur = {}; try { cur = JSON.parse(u.host_defaults || '{}') || {}; } catch (e) {}
    const d = {
      watchUrl: cleanUrl(body.watchUrl) || null,
      submitUrl: cleanUrl(body.submitUrl) || null,
      lobbyMessage: (body.lobbyMessage || '').toString().trim().slice(0, 500) || null,
      bannerId: ('bannerId' in body) ? (body.bannerId || null) : (cur.bannerId || null),
      // Auto-fill default for NEW rooms. Preserved when absent (the console saves the three
      // text defaults on their own) — an older client must never silently switch it off.
      ingestAuto: ('ingestAuto' in body) ? ((body.ingestAuto === 1 || body.ingestAuto === true || body.ingestAuto === '1') ? 1 : 0) : (cur.ingestAuto ? 1 : 0),
    };
    // Same gate as arming a single room: the staged push carries artist contact.
    if (d.ingestAuto && u.role !== 'admin') return bad(res, 'Admin only', 403);
    if (d.bannerId) {
      const b = await db.get('SELECT id FROM banners WHERE id = ? AND (owner_uid = ? OR owner_uid IS NULL)', [d.bannerId, u.uid]);
      if (!b) d.bannerId = null;
    }
    await db.run('UPDATE users SET host_defaults = ? WHERE uid = ?', [JSON.stringify(d), u.uid]);
    return send(res, 200, { ok: true, defaults: d });
  }
  // Upload a personal default banner (room-less, owned by the host). It only ever
  // shows in the OWNER's rooms — assigned automatically to rooms they create.
  if (p === '/api/me/host-defaults/banner' && method === 'POST') {
    const u = await userFromAuth(req);
    if (!u || !(u.role === 'admin' || u.role === 'host')) return bad(res, 'Host access required', 403);
    if (blockedByPerm(u, 'ads')) return bad(res, 'Ads are not enabled for this account', 403);
    const body = await readBody(req);
    if (body.__tooBig) return bad(res, 'Image too large — keep banners under ~500KB', 413);
    const { image_data, link_url, label } = body;
    if (!image_data || !/^data:image\/(png|jpeg|jpg|gif|webp);base64,/.test(image_data)) {
      return bad(res, 'Provide a PNG, JPG, GIF, or WebP image');
    }
    if (image_data.length > 900000) return bad(res, 'Image too large — keep banners under ~500KB');
    if (link_url && !/^https?:\/\//i.test(link_url)) return bad(res, 'Link must start with http:// or https://');
    const bid2 = id(9);
    await db.run('INSERT INTO banners (id, session_id, owner_uid, label, image_data, link_url, created_at) VALUES (?,NULL,?,?,?,?,?)',
      [bid2, u.uid, (label || '').trim() || null, image_data, (link_url || '').trim() || null, now()]);
    let cur = {}; try { cur = JSON.parse(u.host_defaults || '{}') || {}; } catch (e) {}
    cur.bannerId = bid2;
    await db.run('UPDATE users SET host_defaults = ? WHERE uid = ?', [JSON.stringify(cur), u.uid]);
    return send(res, 200, { bannerId: bid2 });
  }

  if (p === '/api/me/profile' && method === 'GET') {
    const userId = await resolveUserId(req);
    if (!userId) return bad(res, 'Not authenticated', 401);
    const u = await db.get('SELECT * FROM users WHERE uid = ?', [userId]);
    if (!u) return bad(res, 'Not found', 404);
    let cats = []; try { cats = JSON.parse(u.categories || '[]'); } catch {}
    return send(res, 200, {
      profile: {
        name: u.name || '', categories: cats, primaryCategory: u.primary_category || '',
        location: u.location || '', instagram: u.instagram || '', tiktok: u.tiktok || '',
        photoUrl: u.photo_url || null, complete: !!u.profile_complete,
        // Private-to-self contact fields. This is a header-authenticated route only
        // (the notify-link token can NEVER reach it), so the real values are safe here.
        phone: u.phone || '',
      },
      categoriesAvailable: PROFILE_CATEGORIES,
      notify: await notifyPrefsFor(u),
    });
  }

  // Save profile (3.5a). Validates categories against the allowlist, recomputes the
  // qualification flag. Name is set at registration (not changed here); socials optional.
  if (p === '/api/me/profile' && method === 'POST') {
    const userId = await resolveUserId(req);
    if (!userId) return bad(res, 'Not authenticated', 401);
    const body = await readBody(req);
    const complete = await applyProfileUpdate(userId, body);
    return send(res, 200, { ok: true, complete });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // ADMIN: read + edit any A&R's profile (2026-10-07). The Users screen could search
  // for a person but offered no way to open or fix their profile — the operator had to
  // ask the A&R to do it. Same fields and the same validation as the self-serve save
  // (applyProfileUpdate), so an admin edit can never produce a profile the A&R could not
  // have saved themselves. Email and phone are READ here (the admin list already shows
  // the email) but never written: email is the identity key and the phone number's
  // TCPA consent side-effects live on /api/me/notify-prefs only.
  // ─────────────────────────────────────────────────────────────────────────
  if (p === '/api/admin/users/profile' && method === 'GET') {
    const admin = await userFromAuth(req);
    if (!admin || admin.role !== 'admin') return bad(res, 'Admin only', 403);
    const uid = url.searchParams.get('uid') || '';
    const u = await db.get('SELECT * FROM users WHERE uid = ?', [uid]);
    if (!u) return bad(res, 'User not found', 404);
    let cats = []; try { cats = JSON.parse(u.categories || '[]'); } catch {}
    res.setHeader('Cache-Control', 'private, no-store');
    return send(res, 200, {
      profile: {
        id: u.uid, name: u.name || '', email: u.email || '', phone: u.phone || '',
        categories: cats, primaryCategory: u.primary_category || '',
        location: u.location || '', instagram: u.instagram || '', tiktok: u.tiktok || '',
        photoUrl: u.photo_url || null, complete: !!u.profile_complete, role: u.role, blocked: !!u.blocked,
      },
      categoriesAvailable: PROFILE_CATEGORIES,
      gradeCard: await adminGradeCardInfo(u),
    });
  }
  // The A&R's grade card, pulled by an admin (operator, 2026-10-15) — e.g. to post or collab on
  // it. Same renderer and the same seal as the A&R's own download: only a published day they
  // played. `style` overrides their pick for this download only; nothing is saved.
  if (p === '/api/admin/users/grade-card' && method === 'GET') {
    const admin = await userFromAuth(req);
    if (!admin || admin.role !== 'admin') return bad(res, 'Admin only', 403);
    const u = await db.get(`SELECT ${GRADE_CARD_USER_COLS} FROM users WHERE uid = ?`, [url.searchParams.get('uid') || '']);
    if (!u) return bad(res, 'User not found', 404);
    const sid = (url.searchParams.get('s') || '').toString();
    const facts = url.searchParams.get('scope') === 'standing' ? await standingFacts(u.uid)
      : sid ? await gradeCardFacts(sid, u.uid) : await latestGradeCardFacts(u.uid);
    if (!facts) return bad(res, 'No grade card yet', 404);
    const fmt = url.searchParams.get('fmt') === 'story' ? 'story' : 'feed';
    try {
      const png = await renderGradeCard(u, facts, { style: url.searchParams.get('style'), fmt, width: gradeCardWidth(url.searchParams.get('w')) });
      const head = { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' };
      if (url.searchParams.get('dl') === '1') {
        const who = String(u.name || u.uid).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'anr';
        head['Content-Disposition'] = `attachment; filename="${who}-${gradeCardFilename(facts, fmt)}"`;
      }
      res.writeHead(200, head);
      return res.end(png);
    } catch (e) {
      console.error('[admin/grade-card] render failed:', e.message);
      return bad(res, 'Card render failed', 500);
    }
  }
  if (p === '/api/admin/users/profile' && method === 'POST') {
    const admin = await userFromAuth(req);
    if (!admin || admin.role !== 'admin') return bad(res, 'Admin only', 403);
    const body = await readBody(req);
    const u = await db.get('SELECT uid FROM users WHERE uid = ?', [body.uid || '']);
    if (!u) return bad(res, 'User not found', 404);
    const complete = await applyProfileUpdate(u.uid, body);
    return send(res, 200, { ok: true, complete });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // NOTIFICATION CONTACT CENTER (028) — read/write an A&R's own subscriptions.
  // ─────────────────────────────────────────────────────────────────────────
  // Dual auth: the normal header token wins; failing that, a signed manage-link token
  // (see verifyNotifyLink). These live on their OWN paths, deliberately not under
  // /api/me/profile, so the link token has no route to the profile handler.
  //
  // resolveNotifyActor returns { user, viaLink } — viaLink narrows what may be read
  // (masked contact only) and written (never the phone number).
  async function resolveNotifyActor(req, url) {
    const userId = await resolveUserId(req);
    if (userId) {
      const u = await db.get('SELECT * FROM users WHERE uid = ?', [userId]);
      if (u) return { user: u, viaLink: false };
    }
    const v = await verifyNotifyLink(req, url);
    if (v.error) return { error: v.error, status: v.status };
    return { user: v.user, viaLink: true };
  }

  // One-click unsubscribe (2026-10-06): the target of the List-Unsubscribe header on every
  // mail to a registered A&R. Gmail/Yahoo POST `List-Unsubscribe=One-Click` here with no
  // page in between, so the signed `nt` token is the whole identity. It sets the GLOBAL
  // kill switch (email_opt_out) — the person pressed Unsubscribe on a mail from us, and
  // turning off one topic while the others keep coming is not what that button means.
  // A browser GET lands on the contact center with the same token, where the choice is finer.
  // Same scope rule as the manage link: never resolveUserId, never a session.
  if (p === '/api/notify/unsubscribe' && (method === 'POST' || method === 'GET')) {
    const v = await verifyNotifyLink(req, url);
    res.setHeader('Cache-Control', 'no-store');
    if (v.error) {
      if (method === 'GET') { res.writeHead(302, { Location: '/profile' }); return res.end(); }
      return bad(res, v.error, v.status);
    }
    if (method === 'GET') {
      res.writeHead(302, { Location: '/profile#nt=' + encodeURIComponent(url.searchParams.get('nt') || '') });
      return res.end();
    }
    await db.run('UPDATE users SET email_opt_out = 1 WHERE uid = ?', [v.uid]);
    return send(res, 200, { ok: true, unsubscribed: true });
  }
  if (p === '/api/me/notify-prefs' && (method === 'GET' || method === 'POST')) {
    const actor = await resolveNotifyActor(req, url);
    if (actor.error) return bad(res, actor.error, actor.status);
    const u = actor.user;
    // A manage link must never be cached by a shared proxy, and must not leak into the
    // Referer of anything the settings page links out to.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');

    if (method === 'POST') {
      const body = await readBody(req);

      // --- Phone. HEADER AUTH ONLY: changing the number is an account change, and a
      // leaked manage link must never be able to REDIRECT someone's texts. ---
      if ('phone' in body) {
        if (actor.viaLink) return bad(res, 'login_required', 403);
        const rawPhone = (body.phone || '').toString().trim().slice(0, 40);
        const digits = rawPhone.replace(/\D/g, '');
        if (rawPhone && digits.length < 7) return bad(res, 'That mobile number looks incomplete', 400);
        if (rawPhone) {
          await db.run('UPDATE users SET phone = ?, sms_pref_set_at = ? WHERE uid = ?', [rawPhone, now(), u.uid]);
        } else {
          // No number, no consent — regardless of what the topic rows say.
          await db.run('UPDATE users SET phone = NULL, sms_marketing_consent = 0, sms_optout_at = ?, sms_pref_set_at = ? WHERE uid = ?',
            [now(), now(), u.uid]);
        }
        await db.run('UPDATE participants SET phone = ? WHERE user_id = ?', [rawPhone || null, u.uid]);
        u.phone = rawPhone || null;   // so the smsConsent branch below sees the new number
      }

      // --- SMS master (the TCPA record). Never inferred from the topic rows. ---
      if ('smsConsent' in body) {
        const wantSms = body.smsConsent === true || body.smsConsent === 1;
        const hasPhone = !!(u.phone && String(u.phone).replace(/\D/g, '').length >= 7);
        if (wantSms && !hasPhone) return bad(res, 'Add a mobile number first', 400);
        if (wantSms) {
          // sms_consent_at records the GRANT, stamped on each 0 -> 1 transition.
          await db.run('UPDATE users SET sms_marketing_consent = 1, sms_consent_at = ?, sms_pref_set_at = ? WHERE uid = ?',
            [now(), now(), u.uid]);
        } else {
          // The number stays on file — revoking consent is not deleting the contact.
          // sms_consent_at is NEVER cleared; sms_optout_at records the withdrawal, so
          // the pair reads as a consent history rather than a mutable flag.
          await db.run('UPDATE users SET sms_marketing_consent = 0, sms_optout_at = ?, sms_pref_set_at = ? WHERE uid = ?',
            [now(), now(), u.uid]);
        }
        await db.run('UPDATE participants SET sms_marketing_consent = ? WHERE user_id = ?', [wantSms ? 1 : 0, u.uid]);
      }

      // --- Global email kill switch (one-click unsubscribe-all). ---
      if ('emailOptOut' in body) {
        const off = body.emailOptOut === true || body.emailOptOut === 1;
        await db.run('UPDATE users SET email_opt_out = ?, email_opt_out_at = ? WHERE uid = ?',
          [off ? 1 : 0, off ? now() : null, u.uid]);
      }

      // --- Per-topic rows. Only allowlisted (topic, channel) pairs are ever written. ---
      const topics = (body.topics && typeof body.topics === 'object') ? body.topics : {};
      let touchedSms = false;
      for (const [topic, channels] of Object.entries(topics)) {
        if (!channels || typeof channels !== 'object') continue;
        for (const channel of NOTIFY_CHANNELS) {
          if (!(channel in channels)) continue;
          if (!notifyTopicOffers(topic, channel)) continue;   // unknown topic or channel not offered
          await setNotifyPref(u.uid, topic, channel, !!channels[channel], actor.viaLink ? 'link' : 'prefs');
          if (channel === 'sms') touchedSms = true;
        }
      }
      // Toggling an SMS topic in the contact center is an explicit SMS decision, so the
      // phone-presence derivation stops guessing for this user from here on. Note this
      // does NOT flip the master: inferring a TCPA record change from a narrower choice
      // is worse than leaving it explicit.
      if (touchedSms) await db.run('UPDATE users SET sms_pref_set_at = COALESCE(sms_pref_set_at, ?) WHERE uid = ?', [now(), u.uid]);
    }

    const fresh = await db.get('SELECT * FROM users WHERE uid = ?', [u.uid]);
    const out = await notifyPrefsFor(fresh);
    // Contact fields are MASKED for a link holder: enough to recognise the account,
    // never enough to harvest it. Header-authenticated callers get the real values.
    out.email = actor.viaLink ? maskEmail(fresh.email) : (fresh.email || '');
    out.phone = actor.viaLink ? maskPhone(fresh.phone) : (fresh.phone || '');
    out.name = fresh.name || '';
    out.viaLink = actor.viaLink;
    // Changing the number is an account change: a leaked link must never be able to
    // REDIRECT someone's texts. The client hides the phone field when this is false.
    out.canEditPhone = !actor.viaLink;
    out.topicsAvailable = Object.fromEntries(
      Object.entries(NOTIFY_TOPICS).map(([k, v]) => [k, { label: v.label, channels: Object.keys(v.channels) }]));
    return send(res, 200, out);
  }

  // One-click unsubscribe: everything off, no confirm step, no login. CAN-SPAM wants
  // this to just work — a link that demands a login is a spam complaint waiting to happen.
  if (p === '/api/me/notify-prefs/unsubscribe-all' && method === 'POST') {
    const actor = await resolveNotifyActor(req, url);
    if (actor.error) return bad(res, actor.error, actor.status);
    const u = actor.user;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    await db.run('UPDATE users SET email_opt_out = 1, email_opt_out_at = ?, sms_marketing_consent = 0, sms_optout_at = ?, sms_pref_set_at = ? WHERE uid = ?',
      [now(), now(), now(), u.uid]);
    await db.run('UPDATE participants SET sms_marketing_consent = 0 WHERE user_id = ?', [u.uid]);
    for (const [topic, spec] of Object.entries(NOTIFY_TOPICS)) {
      for (const channel of Object.keys(spec.channels)) {
        await setNotifyPref(u.uid, topic, channel, false, actor.viaLink ? 'link' : 'prefs');
      }
    }
    return send(res, 200, { ok: true });
  }

  // Upload a profile photo (3.5a). Receives a client-cropped, downscaled square as a
  // data URL. Stored on Vercel Blob (public CDN) when BLOB_READ_WRITE_TOKEN is set;
  // otherwise falls back to storing the data URL inline so the feature still works
  // before a Blob store exists (migrate by adding the token + re-uploading).
  if (p === '/api/me/photo' && method === 'POST') {
    const userId = await resolveUserId(req);
    if (!userId) return bad(res, 'Not authenticated', 401);
    // 3MB: the 400px avatar plus the big copy of the same crop (imageLarge, up to 1200px).
    const body = await readBody(req, 3 * 1024 * 1024);
    if (body.__tooBig) return bad(res, 'Image too large — try again (crop makes a small file)', 413);
    const dataUrl = (body.image || '').toString();
    const m = dataUrl.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return bad(res, 'Invalid image');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 1024 * 1024) return bad(res, 'Image too large', 413);
    let photoUrl = dataUrl, storage = 'fallback';
    if (process.env.BLOB_READ_WRITE_TOKEN) {
      try {
        const { put } = require('@vercel/blob');
        const r = await put(`avatars/${userId}-${now()}.${m[1] === 'png' ? 'png' : 'jpg'}`, buf,
          { access: 'public', contentType: `image/${m[1]}`, token: process.env.BLOB_READ_WRITE_TOKEN });
        photoUrl = r.url; storage = 'blob';
      } catch (e) {
        console.error('[blob] upload failed, using data-URL fallback:', e && e.message);
        storage = 'error:' + ((e && e.message) || 'unknown').slice(0, 80);
      }
    }
    // The big copy of the SAME crop, for the big-photo grade card (047). Blob only: a ~1MB data
    // URL is not something to keep inline on the users row. Every upload replaces it, and an
    // upload without one (an old client, or a source photo too small for a big copy) clears it,
    // so the big card never shows a different photo from the avatar.
    let photoLargeUrl = null;
    const big = (body.imageLarge || '').toString().match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
    if (big && storage === 'blob') {
      const bigBuf = Buffer.from(big[2], 'base64');
      if (bigBuf.length <= 2 * 1024 * 1024) {
        try {
          const { put } = require('@vercel/blob');
          const r = await put(`avatars/${userId}-${now()}-large.${big[1] === 'png' ? 'png' : 'jpg'}`, bigBuf,
            { access: 'public', contentType: `image/${big[1]}`, token: process.env.BLOB_READ_WRITE_TOKEN });
          photoLargeUrl = r.url;
        } catch (e) { console.error('[blob] large photo upload failed:', e && e.message); }
      }
    }
    await db.run('UPDATE users SET photo_url = ?, photo_large_url = ? WHERE uid = ?', [photoUrl, photoLargeUrl, userId]);
    return send(res, 200, { ok: true, photoUrl, hasLargePhoto: !!photoLargeUrl, storage }); // storage tells us which path ran
  }

  // Diagnostic: is Vercel Blob configured for this runtime? Boolean only, no secret.
  if (p === '/api/health/blob' && method === 'GET') {
    return send(res, 200, { configured: !!process.env.BLOB_READ_WRITE_TOKEN });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // ADMIN USER MANAGEMENT — searchable users list + block (reversible) + delete (hard).
  // ─────────────────────────────────────────────────────────────────────────
  if (p === '/api/admin/users' && method === 'GET') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const status = url.searchParams.get('status') || '';      // active | blocked | ''
    const skill = url.searchParams.get('skill') || '';        // a category
    const skillMode = url.searchParams.get('skillMode') === 'any' ? 'any' : 'primary'; // primary|any
    const loc = (url.searchParams.get('location') || '').trim().toLowerCase();
    const sort = url.searchParams.get('sort') || 'recent';    // recent | points | name | sessions | series
    const where = [], params = [];
    if (q) { where.push('(LOWER(u.name) LIKE ? OR LOWER(u.email) LIKE ?)'); params.push('%' + q + '%', '%' + q + '%'); }
    if (status === 'blocked') where.push('u.blocked = 1');
    else if (status === 'active') where.push(activeUserSql('u'));
    else if (status === 'closed') where.push('(u.deactivated_at IS NOT NULL OR u.deleted_at IS NOT NULL)');
    if (skill && PROFILE_CATEGORIES.includes(skill)) {
      // 'primary' matches the headline role; 'any' matches anyone with that role at all
      // (categories is a JSON array, so a quoted-token LIKE is a safe contains check).
      if (skillMode === 'any') { where.push('u.categories LIKE ?'); params.push('%"' + skill + '"%'); }
      else { where.push('u.primary_category = ?'); params.push(skill); }
    }
    if (loc) { where.push('LOWER(u.location) LIKE ?'); params.push('%' + loc + '%'); }
    const whereSql = where.length ? ('WHERE ' + where.join(' AND ')) : '';
    // Series participated: distinct series a user has scored votes in.
    const seriesSub = `(SELECT COUNT(DISTINCT s.series_id) FROM votes v JOIN participants p ON v.participant_id = p.id JOIN rounds r ON v.round_id = r.id JOIN sessions s ON r.session_id = s.id WHERE p.user_id = u.uid AND s.series_id IS NOT NULL)`;
    const sessSub = `(SELECT COUNT(DISTINCT session_id) FROM participants WHERE user_id = u.uid AND verified = 1)`;
    const orderSql = sort === 'points' ? 'u.lifetime_points DESC' : sort === 'name' ? 'u.name ASC'
      : sort === 'sessions' ? `${sessSub} DESC` : sort === 'series' ? `${seriesSub} DESC` : 'u.last_seen DESC';
    const total = (await db.get(`SELECT COUNT(*) AS c FROM users u ${whereSql}`, params)).c;
    const rows = await db.all(
      `SELECT u.uid, u.name, u.email, u.role, u.blocked, u.deactivated_at, u.deleted_at, u.host_perms, u.giveaway_eligible, u.profile_complete, u.primary_category, u.location, u.photo_url, u.lifetime_points, u.last_seen,
         ${sessSub} AS sessions, ${seriesSub} AS series_participated
       FROM users u ${whereSql} ORDER BY ${orderSql} LIMIT 100`, params);
    return send(res, 200, {
      total: Number(total) || 0,
      users: rows.map(r => ({ id: r.uid, name: r.name || null, email: r.email, role: r.role, blocked: !!r.blocked,
        account: r.deleted_at != null ? 'deleted' : r.deactivated_at != null ? 'deactivated' : 'active',
        perms: r.role === 'host' ? effectivePerms(r) : null,
        giveaway: r.role === 'host' ? hostGiveawayEligible(r) : null,
        profileComplete: !!r.profile_complete, primaryCategory: r.primary_category || null, location: r.location || null,
        photoUrl: r.photo_url || null, points: Number(r.lifetime_points) || 0, sessions: Number(r.sessions) || 0,
        seriesParticipated: Number(r.series_participated) || 0,
        lastSeen: r.last_seen ? Number(r.last_seen) : null })),
      categories: PROFILE_CATEGORIES,
    });
  }

  // Block / unblock a user (reversible). Admins can't be blocked. Blocking logs them out.
  if (p === '/api/admin/users/block' && method === 'POST') {
    const admin = await userFromAuth(req);
    if (!admin || admin.role !== 'admin') return bad(res, 'Admin only', 403);
    const { uid, blocked } = await readBody(req);
    const u = await db.get('SELECT uid, role, deleted_at FROM users WHERE uid = ?', [uid]);
    if (!u) return bad(res, 'User not found', 404);
    if (u.role === 'admin') return bad(res, "Admins can't be blocked");
    if (u.deleted_at != null) return bad(res, 'This account was deleted by its owner');
    const b = blocked ? 1 : 0;
    await db.run('UPDATE users SET blocked = ? WHERE uid = ?', [b, uid]);
    if (b) await db.run('DELETE FROM auth_tokens WHERE uid = ?', [uid]); // force-logout
    return send(res, 200, { ok: true, blocked: !!b });
  }

  // Grant/revoke the host role (platform-admin only) — the invite-only upgrade. Only toggles
  // between 'host' and 'player'; never touches admins.
  if (p === '/api/admin/users/role' && method === 'POST') {
    const admin = await userFromAuth(req);
    if (!admin || admin.role !== 'admin') return bad(res, 'Admin only', 403);
    const { uid, role } = await readBody(req);
    if (!uid) return bad(res, 'uid required');
    if (role !== 'host' && role !== 'player') return bad(res, 'Role must be host or player');
    const u = await db.get('SELECT uid, role FROM users WHERE uid = ?', [uid]);
    if (!u) return bad(res, 'User not found', 404);
    if (u.role === 'admin') return bad(res, "Can't change an admin's role here");
    await db.run('UPDATE users SET role = ? WHERE uid = ?', [role, uid]);
    return send(res, 200, { ok: true, uid, role });
  }

  // Set a host's feature permissions (platform-admin only): { sms, ads, export, broadcast }.
  if (p === '/api/admin/users/perms' && method === 'POST') {
    const admin = await userFromAuth(req);
    if (!admin || admin.role !== 'admin') return bad(res, 'Admin only', 403);
    const { uid, perms } = await readBody(req);
    if (!uid) return bad(res, 'uid required');
    const u = await db.get('SELECT uid, host_perms FROM users WHERE uid = ?', [uid]);
    if (!u) return bad(res, 'User not found', 404);
    // Merge: only the provided keys change; the rest keep their current value.
    let merged = {}; try { merged = JSON.parse(u.host_perms || '{}') || {}; } catch (e) {}
    const clean = {};
    HOST_PERMS.forEach(k => { clean[k] = (perms && k in perms) ? !!perms[k] : !!merged[k]; });
    await db.run('UPDATE users SET host_perms = ? WHERE uid = ?', [JSON.stringify(clean), uid]);
    return send(res, 200, { ok: true, uid, perms: clean });
  }

  // Include / exclude a host from the monthly $500 giveaway (platform-admin only): { uid, on }.
  // Only meaningful for hosts (admins are always in); the session must still be series-tagged.
  if (p === '/api/admin/users/giveaway' && method === 'POST') {
    const admin = await userFromAuth(req);
    if (!admin || admin.role !== 'admin') return bad(res, 'Admin only', 403);
    const { uid, on } = await readBody(req);
    if (!uid) return bad(res, 'uid required');
    const u = await db.get('SELECT uid FROM users WHERE uid = ?', [uid]);
    if (!u) return bad(res, 'User not found', 404);
    await db.run('UPDATE users SET giveaway_eligible = ? WHERE uid = ?', [on ? 1 : 0, uid]);
    return send(res, 200, { ok: true, uid, giveaway: !!on });
  }

  // Delete = ANONYMIZE (operator, 2026-10-06): "we delete the person, not the history." Same
  // anonymizeUser() as an A&R's own delete — votes, points and comments stay inside the
  // averages and reports they were already part of; everything that identifies them goes.
  // (This route used to hard-delete votes, which rewrote published room averages.)
  if (p === '/api/admin/users/delete' && method === 'POST') {
    const admin = await userFromAuth(req);
    if (!admin || admin.role !== 'admin') return bad(res, 'Admin only', 403);
    const { uid, confirmName } = await readBody(req);
    const u = await db.get('SELECT uid, name, email, role, deleted_at FROM users WHERE uid = ?', [uid]);
    if (!u) return bad(res, 'User not found', 404);
    if (u.role === 'admin') return bad(res, "Admins can't be deleted here");
    if (u.deleted_at != null) return bad(res, 'Already deleted');
    const expected = (u.name && u.name.trim()) ? u.name : u.email;
    if ((confirmName || '') !== expected) return bad(res, 'Does not match — type it exactly to confirm');
    await anonymizeUser(uid);
    return send(res, 200, { ok: true, deleted: true });
  }

  // ----- an A&R closes their OWN account (046) -----
  // Account token ONLY (X-Auth-Token): never a player token, never a signed rf1/np1 link —
  // a link forwarded out of someone's inbox must not be able to close their account.
  // Hosts and admins are refused: they own rooms, banners and the show itself.
  const closeGate = async () => {
    const user = await userFromAuth(req);
    if (!user) return { err: ['Log in to manage your account', 401] };
    if (user.role !== 'player') return { err: ["Host accounts can't be closed here. Contact Makin' It to close this account.", 403] };
    return { user };
  };
  if (p === '/api/me/account/deactivate' && method === 'POST') {
    const g = await closeGate(); if (g.err) return bad(res, ...g.err);
    const { confirm } = await readBody(req);
    if (confirm !== true) return bad(res, 'Confirm to deactivate');
    await deactivateUser(g.user.uid);
    return send(res, 200, { ok: true, deactivated: true });
  }
  // Delete is permanent, so it asks for a FRESH code sent to the address on file — a 30-day
  // token left signed in on a shared device is not enough. Own otp scope ('__close__') so a
  // login code can't be replayed here, or this code used to log in.
  if (p === '/api/me/account/delete-code' && method === 'POST') {
    const g = await closeGate(); if (g.err) return bad(res, ...g.err);
    const em = g.user.email.toLowerCase();
    const code = code6();
    await db.run("DELETE FROM otps WHERE email = ? AND session_id = '__close__'", [em]);
    await db.run("INSERT INTO otps (email, session_id, code, expires_at, attempts) VALUES (?, '__close__', ?, ?, 0)",
      [em, code, now() + 10 * 60 * 1000]);
    const r = await sendOtp(g.user.email, code, 'deleting your account');
    // sendOtp hands the code back on a FAILED send so a login can still go through; here that
    // would put the delete code on the screen of whoever holds the device — the one thing the
    // code exists to rule out. Only the console provider (local dev) shows it.
    if (r.fallback) return bad(res, "We couldn't send the code. Try again in a minute.", 502);
    return send(res, 200, { sent: true, to: maskEmail(g.user.email), devCode: r.devCode || null });
  }
  if (p === '/api/me/account/delete' && method === 'POST') {
    const g = await closeGate(); if (g.err) return bad(res, ...g.err);
    const { code, confirmText } = await readBody(req);
    if (String(confirmText || '').trim() !== 'DELETE') return bad(res, 'Type DELETE to confirm');
    const em = g.user.email.toLowerCase();
    const otp = await db.get("SELECT * FROM otps WHERE email = ? AND session_id = '__close__'", [em]);
    if (!otp) return bad(res, 'Request a code first');
    if (now() > Number(otp.expires_at)) return bad(res, 'Code expired. Request a new one.');
    if (Number(otp.attempts) >= 5) return bad(res, 'Too many tries. Request a new code.');
    if (String(otp.code) !== String(code || '').trim()) {
      await db.run("UPDATE otps SET attempts = attempts + 1 WHERE email = ? AND session_id = '__close__'", [em]);
      return bad(res, 'Incorrect code');
    }
    await anonymizeUser(g.user.uid);
    return send(res, 200, { ok: true, deleted: true });
  }

  // Public profile (no auth) — PII-safe: photo, name, role(s), city, socials, and
  // competition stats (points, sessions, current series rank). 404 for blocked/missing.
  if (p === '/api/profile' && method === 'GET') {
    const uid = url.searchParams.get('u') || url.searchParams.get('id');
    if (!uid) return bad(res, 'Profile id required');
    const u = await db.get('SELECT uid, name, categories, primary_category, location, instagram, tiktok, photo_url, blocked, deactivated_at, deleted_at, lifetime_points FROM users WHERE uid = ?', [uid]);
    if (userInactive(u)) return bad(res, 'Profile not found', 404);
    let cats = []; try { cats = JSON.parse(u.categories || '[]'); } catch {}
    const sessions = (await db.get('SELECT COUNT(DISTINCT session_id) AS c FROM participants WHERE user_id = ? AND verified = 1', [uid])).c;
    // Current series rank: rank among qualified (complete, non-blocked) A&Rs in the active
    // series, by summed points. Null if no active series or they haven't qualified there.
    let seriesRank = null, seriesTitle = null;
    const ser = (await db.get("SELECT id, title FROM series WHERE status = 'active' ORDER BY created_at DESC LIMIT 1", []))
      || (await db.get('SELECT id, title FROM series ORDER BY created_at DESC LIMIT 1', []));
    if (ser) {
      const ranked = await db.all(
        `SELECT u2.uid, SUM(v.points) AS pts FROM votes v
         JOIN participants p ON v.participant_id = p.id
         JOIN users u2       ON p.user_id = u2.uid
         JOIN rounds r       ON v.round_id = r.id
         JOIN sessions s     ON r.session_id = s.id
         WHERE s.series_id = ? AND s.deleted_at IS NULL AND v.points IS NOT NULL AND u2.profile_complete = 1 AND ${activeUserSql('u2')}
         GROUP BY u2.uid ORDER BY pts DESC`, [ser.id]);
      const idx = ranked.findIndex(r => r.uid === uid);
      if (idx >= 0) { seriesRank = idx + 1; seriesTitle = ser.title; }
    }
    return send(res, 200, {
      profile: {
        id: u.uid, name: u.name || 'A&R', categories: cats, primaryCategory: u.primary_category || null,
        location: u.location || null, instagram: u.instagram || null, tiktok: u.tiktok || null,
        photoUrl: u.photo_url || null,
        stats: { points: Number(u.lifetime_points) || 0, sessions: Number(sessions) || 0, seriesRank, seriesTitle },
      },
    });
  }

  // ----- beta feedback (public; no auth required) -----
  // Logs the text to the DB for later review, then best-effort emails the admin (with
  // the optional screenshot as an attachment). Email failure NEVER blocks the submit —
  // the DB log is the source of truth. The screenshot is emailed, not stored in the DB.
  if (p === '/api/feedback' && method === 'POST') {
    const body = await readBody(req);
    const message = (body.message || '').toString().trim();
    if (!message) return bad(res, 'Please enter a message');
    if (message.length > 4000) return bad(res, 'Message is too long (max 4000 characters)');
    const sessionId = (body.sessionId || '').toString().slice(0, 64) || null;
    const contactEmail = (body.contactEmail || '').toString().trim().slice(0, 200) || null;
    const userAgent = (req.headers['user-agent'] || '').toString().slice(0, 400) || null;

    // Resolve participant + session context if the caller is a known player.
    let participant = null;
    try { participant = await participantFromReq(req); } catch (e) { /* anonymous is fine */ }
    const effectiveSessionId = (participant && participant.session_id) || sessionId;
    let sessionName = '';
    if (effectiveSessionId) {
      const s = await db.get('SELECT name FROM sessions WHERE id = ?', [effectiveSessionId]);
      if (s) sessionName = s.name;
    }

    // Validate the optional screenshot (emailed only). Cap the size to keep the request
    // sane; a base64 image > ~7MB (~5.25MB raw) is rejected rather than stored/sent.
    let image = null;
    if (body.image && typeof body.image === 'string') {
      const m = body.image.match(/^data:(image\/(png|jpeg|jpg|webp|gif));base64,(.+)$/);
      if (!m) return bad(res, 'Screenshot must be a PNG, JPEG, WEBP or GIF image');
      const b64 = m[3];
      if (b64.length > 7 * 1024 * 1024) return bad(res, 'Screenshot is too large (max ~5MB)');
      const ext = m[2] === 'jpeg' ? 'jpg' : m[2];
      image = { dataBase64: b64, mime: m[1], filename: `screenshot.${ext}` };
    }

    // 1) Durable log first — this is the record you'll review later.
    const fid = id(10);
    await db.run(
      'INSERT INTO feedback (id, session_id, participant_id, message, had_screenshot, contact_email, user_agent, emailed, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [fid, effectiveSessionId, participant ? participant.id : null, message, image ? 1 : 0, contactEmail, userAgent, 0, now()]
    );

    // 2) Best-effort email to the admin. Never blocks the response.
    const adminEmail = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();
    if (adminEmail) {
      sendFeedback(adminEmail, {
        message, sessionName, sessionId: effectiveSessionId || '',
        fromName: participant ? (participant.name || '') : '',
        fromEmail: contactEmail || (participant ? participant.email : '') || '',
        userAgent, image,
      }).then(r => {
        if (r && r.ok) db.run('UPDATE feedback SET emailed = 1 WHERE id = ?', [fid]).catch(() => {});
      }).catch(() => { /* swallow — DB log already captured it */ });
    }

    return send(res, 200, { ok: true });
  }

  // ----- public overlay state (no auth; PII-safe display data for OBS/venue screens) -----
  // Keyed only by session id. Returns what's safe to show on a stream: session name,
  // current song/matchup, live tally, the most recent ratified result, and a first-name
  // leaderboard. No emails, phones, or sign-up answers ever leave this endpoint.
  // ----- public session info (no auth) — lets the player page show the room name/status
  // BEFORE login, so the header isn't blank on a fresh session. PII-safe: name + status
  // + lightweight join context only.
  if (p === '/api/session/info' && method === 'GET') {
    const sessionId = url.searchParams.get('s') || url.searchParams.get('sessionId');
    const session = sessionId ? await db.get('SELECT id, name, status, deleted_at, watch_url, lobby_message, banner_id, mode FROM sessions WHERE id = ?', [sessionId]) : null;
    if (!session || session.deleted_at) return bad(res, 'Room not found', 404);
    const out = {
      id: session.id,
      name: session.name,
      status: session.status,
      // The surface a link belongs on, decided BEFORE the first state request — play.html
      // and daily.html are different products, and each sends the other's links home.
      // (It also lets a page pick its polling strategy at boot rather than after.)
      mode: session.mode === 'async' ? 'async' : 'live',
      closed: session.status === 'completed' || session.status === 'archived',
      watchUrl: session.watch_url || null,
      lobbyMessage: session.lobby_message || null,
    };
    // Same ad cascade the in-room state carries (room banner -> Revive -> global),
    // so the banner is on screen from the JOIN screens on — the slot is never empty
    // while ads fund the show. Pre-join counts as lobby for zone choice. All public
    // data (banner image URL + link, Revive zone id) — no PII.
    Object.assign(out, await adSlotFor(session, 'lobby'));
    return send(res, 200, out);
  }

  if (p === '/api/overlay/state' && method === 'GET') {
    const sessionId = url.searchParams.get('s') || url.searchParams.get('sessionId');
    const host = url.searchParams.get('host') || url.searchParams.get('h');
    let session = null;
    if (sessionId) {
      session = await db.get('SELECT * FROM sessions WHERE id = ?', [sessionId]);
    } else if (host) {
      // Host-keyed overlay: a STABLE URL that follows the host's current room — their live
      // session if one is running, else their soonest upcoming one. Lets a host set the OBS
      // browser source once and reuse it every week without editing the URL. Keyed on the
      // owner's uid; the response carries session.id so the client rebuilds QR links when
      // the resolved room changes (e.g. next week's session).
      // Drops are excluded from BOTH lookups. A drop created that morning is `live` all day
      // and would otherwise steal the OBS source from the evening's actual broadcast — and
      // there is nothing to overlay on a drop anyway.
      session = await db.get("SELECT * FROM sessions WHERE owner_uid = ? AND status = 'live' AND deleted_at IS NULL AND (mode IS NULL OR mode <> 'async') ORDER BY created_at DESC LIMIT 1", [host])
        || await db.get("SELECT * FROM sessions WHERE owner_uid = ? AND status = 'upcoming' AND deleted_at IS NULL AND (mode IS NULL OR mode <> 'async') ORDER BY (scheduled_at IS NULL), scheduled_at ASC, created_at DESC LIMIT 1", [host]);
    }
    if (!session) return bad(res, 'Room not found', 404);
    return send(res, 200, await overlayState(session, (url.searchParams.get('leader_scope') || url.searchParams.get('lb') || '').toLowerCase()));
  }

  // ----- check in to an event (sets the player's pool: in_person | online) -----
  // Called when the player taps "Check in" at first lock-in. We use precise coords
  // ONLY to compute distance, then discard them — we persist only the pool + a coarse
  // distance for the host's auditing. Accuracy-aware: a low-confidence reading near the
  // boundary is admitted (the venue's own GPS is imprecise indoors).
  if (p === '/api/checkin' && method === 'POST') {
    const participant = await participantFromReq(req);
    if (!participant) return bad(res, 'Not authenticated', 401);
    const { lat, lng, accuracy, declined } = await readBody(req);
    const session = await db.get('SELECT geo_mode, geo_lat, geo_lng, geo_radius FROM sessions WHERE id = ?', [participant.session_id]);
    const mode = session ? session.geo_mode : 'off';
    if (mode === 'off' || session.geo_lat == null || session.geo_lng == null) {
      // No geofence configured — everyone is simply "online" (or unpooled). Nothing to check.
      await db.run("UPDATE participants SET pool = COALESCE(pool, 'online') WHERE id = ?", [participant.id]);
      return send(res, 200, { pool: 'online', checked_in: true, geofenced: false });
    }
    // Player declined to share location.
    if (declined || lat == null || lng == null) {
      if (mode === 'required') return bad(res, 'This event needs your location to check you in. Please allow location access.', 422);
      // optional mode: treat as online
      await db.run("UPDATE participants SET pool = 'online', checkin_distance = NULL WHERE id = ?", [participant.id]);
      return send(res, 200, { pool: 'online', checked_in: true, geofenced: true });
    }
    const la = Number(lat), ln = Number(lng), acc = Number(accuracy) || 0;
    if (!Number.isFinite(la) || !Number.isFinite(ln)) return bad(res, 'Invalid location reading');
    const radius = session.geo_radius || DEFAULT_GEO_RADIUS;
    const dist = distanceYards(session.geo_lat, session.geo_lng, la, ln);
    // Admit if within radius, OR if the reading's own uncertainty (accuracy, in meters
    // -> yards) plausibly places them inside. This forgives bad indoor GPS.
    const accYards = acc * 1.09361;
    const inPerson = dist <= radius || (dist - accYards) <= radius;
    const coarse = Math.round(dist); // store coarse distance only — never raw coords
    if (inPerson) {
      await db.run("UPDATE participants SET pool = 'in_person', checkin_distance = ? WHERE id = ?", [coarse, participant.id]);
      return send(res, 200, { pool: 'in_person', checked_in: true, geofenced: true, distance: coarse });
    }
    // Out of radius.
    if (mode === 'required') {
      return send(res, 200, { pool: null, checked_in: false, geofenced: true, distance: coarse,
        message: 'You\u2019re outside the event location and can\u2019t participate in this in-person session.' });
    }
    await db.run("UPDATE participants SET pool = 'online', checkin_distance = ? WHERE id = ?", [coarse, participant.id]);
    return send(res, 200, { pool: 'online', checked_in: true, geofenced: true, distance: coarse });
  }

  // ----- cast vote -----
  // Ably realtime token: mint a subscribe-only token for a session's channel. The API
  // key never leaves the server. Returns { enabled:false } when no key is configured so
  // the client falls back to polling. Also serves as the Ably authUrl for renewals.
  if (p === '/api/ably/token' && method === 'GET') {
    if (!realtime.isEnabled()) return send(res, 200, { enabled: false });
    const sessionId = url.searchParams.get('s') || url.searchParams.get('sessionId');
    if (!sessionId) return bad(res, 'session required');
    try {
      const tr = await realtime.tokenRequest(sessionId, null);
      return send(res, 200, tr);
    } catch (e) {
      console.error('[realtime] token error:', e.message);
      return send(res, 200, { enabled: false }); // fail soft -> client polls
    }
  }

  // ----- ingest a song from the magazine's review site (Drupal /review page) -----
  // That page shows a random submission; its "Send to A&R Room" button POSTs the shown song
  // here. We stash it as the latest staged submission; the host then clicks "Pull latest
  // submission" in the queue form (same UX as Pull from Nero). Token-gated + CORS'd to the
  // magazine origin; disabled (503) until INGEST_TOKEN is set in the environment.
  if (p === '/api/ingest/submission' && method === 'OPTIONS') {
    return send(res, 204, '', ingestCors(req));
  }
  if (p === '/api/ingest/submission' && method === 'POST') {
    const cors = ingestCors(req);
    const token = process.env.INGEST_TOKEN || '';
    if (!token) return send(res, 503, { error: 'Ingest not configured' }, cors);
    const body = await readBody(req);
    const given = req.headers['x-ingest-token'] || body.token || '';
    if (given !== token) return send(res, 401, { error: 'Bad token' }, cors);
    const clip = (s, n) => (s == null ? '' : String(s)).trim().slice(0, n);
    // email/phone ride along so the post-show report card can reach the artist without
    // the host retyping contact info mid-show. Private — staged, never publicly emitted.
    // `note` is the artist's own context from the submission form ("this isn't mixed, I
    // recorded it on Bandlab last night"). It tells the room HOW TO HEAR the record and it
    // is the differentiator of the whole review — the host reads it on air — yet until now
    // it never reached the room at all. Accepts `note` or the older `ask` spelling. `playUrl` lets a pulled record carry its own link.
    // `ref`/`url` tie the round back to the Drupal node; `scout` is the A&R whose referral
    // link the artist submitted through (see the daily push for how it resolves to points).
    const rec = { title: clip(body.title, 200), artist: clip(body.artist, 200),
      instagram: clip((body.instagram || '').toString().replace(/^@+/, ''), 60) || null,
      email: cleanArtistEmail(body.email), phone: cleanArtistPhone(body.phone),
      note: clip(body.note || body.ask, 500) || null,
      playUrl: cleanPlayUrl(body.playUrl || body.play_url),
      profileUrl: cleanUrl(body.profileUrl || body.profile_url),
      ref: clip(body.ref, 100) || null,
      url: cleanUrl(body.url),
      scoutUid: clip(body.scout && body.scout.uid, 60) || null,
      // The submit form's three answers (056); absent = unanswered / on the HOT 100.
      stage: songStageOf(body.stage), usesAi: usesAiOf(body.usesAi ?? body.uses_ai), hot100: hot100Of(body.hot100),
      source: clip(body.source, 60) || 'makinitmag', at: now() };
    if (!rec.title && !rec.artist) return send(res, 400, { error: 'Need at least a title or artist' }, cors);
    await db.run("INSERT INTO settings (k,v) VALUES ('ingest_latest', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", [JSON.stringify(rec)]);
    // Rooms in auto mode fill their queue form from this push — nudge them now instead of
    // making the host wait out the console's poll (which drops to 15s once Ably connects).
    // No new channel or token scope: this is the room's own channel, which the console is
    // already subscribed to. Bounded + non-fatal; a realtime hiccup just costs the poll.
    let autoRooms = [], queued = 0;
    try {
      // Drops are never auto-fill targets. stageIngestRound's newest-push-wins DELETE is
      // scoped by session, so a single stray /review push into a running day could otherwise
      // delete one of its records. (stageIngestRound refuses async too — belt and braces,
      // because either guard alone would be one edit away from being the only one.)
      autoRooms = await db.all("SELECT id, poll_type, status FROM sessions WHERE ingest_auto = 1 AND status = 'live' AND deleted_at IS NULL AND (mode IS NULL OR mode <> 'async') ORDER BY created_at DESC LIMIT 5", []);
      for (const s of autoRooms) {
        // Stage it as a real queued round FIRST, so the console's refresh (and the deck's
        // next press) both see the record rather than only the form text.
        if (await stageIngestRound(s, rec)) queued++;
        await realtime.publish(s.id, 'ingest');
      }
    } catch (e) { console.error('[ingest] auto stage/notify failed:', e.message); }
    return send(res, 200, { ok: true, staged: { title: rec.title, artist: rec.artist }, autoRooms: autoRooms.length, queued }, cors);
  }

  // ----- A&R DAILY: the approved daily batch from Drupal -----
  // The operator reviews and approves the day's records on a Drupal page (4 drawn at random
  // from the free pool + up to 12 paid, weighted by amount — ALL of that maths lives there),
  // then pushes the approved set here as ONE batch. No pool table and no selection logic in
  // this repo; a shadow copy is how the two systems stop agreeing. The one number that does
  // cross is each record's `amount` (what the artist paid — the support level), stored as
  // rounds.support_cents purely so the console can tell paid from free on the recap.
  //
  // No CORS and no OPTIONS: this is server-to-server from PHP, not a browser button.
  // Its own secret because the blast radius differs — /submission stages one row a host can
  // ignore, this creates a room and every artist's contact details.
  if (p === '/api/ingest/daily' && method === 'POST') {
    // DAILY_INGEST_TOKEN ONLY — deliberately NOT falling back to INGEST_TOKEN. The fallback
    // read as convenient and quietly destroyed the whole reason this has its own secret:
    // INGEST_TOKEN guards a push that stages ONE row a host can ignore, while this one
    // creates a live room carrying up to sixteen artists' email addresses and phone numbers.
    // Sharing the secret means the lower-value integration's blast radius becomes this one's.
    // Unset ⇒ 503, and the day simply cannot be pushed until it is configured.
    if (!dailyIngestAuth(req, res)) return;
    return stageDailyDrop(res, await readBody(req));
  }

  // ----- A&R DAILY: support levels for records ALREADY pushed -----
  // `amount` joined the push (037) after weeks of drops had run, so every record pushed
  // before it reads "—" on the console. This takes {ref, amount} pairs and writes them onto
  // the matching rounds by ingest_ref — the same `entry/<id>` key a re-push updates by. It
  // touches support_cents and nothing else (a played day's votes, points and averages are
  // untouchable here by construction), and it is safe to re-run: the same pairs land the
  // same values. Per-row reporting rather than all-or-nothing, because a backfill is a
  // correction, not a day: one bad row should not hold up the other forty.
  // Same secret as the push — this is Drupal talking to the app, server-to-server.
  if (p === '/api/ingest/daily/support' && method === 'POST') {
    if (!dailyIngestAuth(req, res)) return;
    const body = await readBody(req);
    const songs = Array.isArray(body.songs) ? body.songs : null;
    if (!songs || !songs.length) return bad(res, 'songs[] required');
    if (songs.length > 500) return bad(res, 'too many songs (max 500)');
    // Optional: pin the write to ONE day's session, so a ref can only land on the round it
    // was pushed as. Belt and braces — an entry is pushed once — but a backfill file is
    // organised by day and carries the sessionId the push returned, so use it.
    const sessionId = (body.sessionId == null ? '' : String(body.sessionId)).trim() || null;
    const rejected = [], unknown = [];
    let updated = 0, rounds = 0;
    for (let i = 0; i < songs.length; i++) {
      const raw = songs[i] || {};
      const ref = (raw.ref == null ? '' : String(raw.ref)).trim().slice(0, 100);
      if (!ref) { rejected.push({ index: i, field: 'ref', reason: 'required' }); continue; }
      const cents = cleanSupportCents(raw.amount);
      if (cents == null) { rejected.push({ index: i, field: 'amount', reason: 'unusable' }); continue; }
      const r = sessionId
        ? await db.run('UPDATE rounds SET support_cents = ? WHERE ingest_ref = ? AND session_id = ?', [cents, ref, sessionId])
        : await db.run('UPDATE rounds SET support_cents = ? WHERE ingest_ref = ?', [cents, ref]);
      if (r.changes) { updated++; rounds += Number(r.changes) || 0; } else unknown.push(ref);
    }
    return send(res, 200, { ok: true, updated, rounds, unknown, rejected });
  }

  // ═════════════════════════════════════════════════════════════════════════
  // SIDEBET (033) — the A&R Wars prediction contest at /sidebet.
  // ═════════════════════════════════════════════════════════════════════════
  // Entrants predict WHICH songs from the monthly service pack get PLAYED at A&R
  // Wars. Set membership, not ratings — nothing here reads votes, and no points are
  // awarded. Identity is the existing email OTP (/api/auth/request + /api/auth/verify);
  // an entrant becomes a users row with NO participants row, which is the point: the
  // contest seeds the durable audience.
  //
  // SEALED: pick counts are never emitted before status='settled'. The tiebreak
  // ranking is built from the entries themselves, so a live "340 people picked this"
  // would make copying the crowd the dominant strategy. sidebetPublicPack() is the
  // ONLY shape sent to a player, and it has no aggregate in it at all.

  // Public read: the open pack, its songs, and (with an auth token) your own entry.
  if (p === '/api/sidebet' && method === 'GET') {
    const slug = (url.searchParams.get('pack') || '').trim();
    // Resolution (Pick the Hits, 2026-11-11): the one OPEN pack wins. With none open, a pack
    // whose picks closed but whose results aren't out yet. With neither, the page is in its
    // NOT-OPEN-YET state (pack: null) and links the latest results. An explicit ?pack= (slug
    // or id) reaches any non-draft pack — that's the results page an email links to.
    const latestSettled = await db.get("SELECT id, slug, name FROM packs WHERE status = 'settled' ORDER BY settled_at DESC LIMIT 1", []);
    const lastResults = latestSettled ? { pack: latestSettled.slug || latestSettled.id, name: latestSettled.name } : null;
    const pack = slug
      ? await db.get("SELECT * FROM packs WHERE (slug = ? OR id = ?) AND status <> 'draft'", [slug, slug])
      : (await db.get("SELECT * FROM packs WHERE status = 'open' ORDER BY created_at DESC LIMIT 1", []))
        || (await db.get("SELECT * FROM packs WHERE status = 'closed' ORDER BY closes_at DESC LIMIT 1", []));
    if (!pack) return send(res, 200, { pack: null, state: 'preregister', lastResults });
    const isOpen = pack.status === 'open' && now() < Number(pack.closes_at);
    const weighted = pack.status === 'settled' && pack.scoring === 'weighted';
    const songs = await db.all('SELECT id, title, artist, row_no FROM pack_songs WHERE pack_id = ? ORDER BY row_no', [pack.id]);
    const out = {
      pack: {
        id: pack.id, name: pack.name, picksRequired: pack.picks_required,
        downloadUrl: pack.download_url || null, prizeText: pack.prize_text || null,
        sponsorText: pack.sponsor_text || null,
        warsAt: Number(pack.wars_at), closesAt: Number(pack.closes_at),
        status: pack.status, songCount: songs.length,
        // Server clock, so a device with a wrong date can't think entries are still open.
        nowMs: now(),
        open: isOpen,
      },
      // preregister | open | closed | results — the four states of the page.
      state: isOpen ? 'open' : pack.status === 'settled' ? 'results' : 'closed',
      lastResults,
      // Is a pack taking picks right now? Turns the results page's notify form into "Pick the Hits".
      openNow: isOpen || !!(await db.get("SELECT 1 AS x FROM packs WHERE status = 'open' AND closes_at > ? LIMIT 1", [now()])),
      banner: pack.banner_id ? await getBanner(pack.banner_id) : null,
      songs: songs.map(s => ({ id: s.id, title: s.title, artist: s.artist || null })),
      entry: null,
    };
    const user = await userFromAuth(req);
    if (user) {
      const e = await db.get('SELECT * FROM sidebet_entries WHERE pack_id = ? AND user_id = ?', [pack.id, user.uid]);
      if (e) {
        const picks = await db.all('SELECT pack_song_id FROM sidebet_picks WHERE entry_id = ? ORDER BY position', [e.id]);
        out.entry = {
          entryNo: e.entry_no, updatedAt: Number(e.updated_at),
          picks: picks.map(x => x.pack_song_id),
          correct: e.correct == null ? null : Number(e.correct),
          rank: e.rank == null ? null : Number(e.rank),
          // Pick the Hits: only a ballot with a finished A&R Team profile counts.
          eligible: await hits.isEligible(user.uid),
        };
        if (weighted) out.entry.result = await hits.entryResult(pack, e);
      }
    }
    // Results are readable only once settled — before that there is nothing to read and
    // pick counts are sealed. A Pick the Hits pack publishes ranks only (hits.publicResults).
    if (weighted) out.hits = await hits.publicResults(pack);
    else if (pack.status === 'settled') out.results = await sidebetResults(pack);
    return send(res, 200, out);
  }

  // Save / update an entry. Requires a verified account (X-Auth-Token) — the unique
  // index on (pack_id, user_id) is what makes "one entry per person" real, so the
  // identity behind it has to have been proven first.
  if (p === '/api/sidebet/entry' && method === 'POST') {
    const user = await userFromAuth(req);
    if (!user) return bad(res, 'Verify your email first', 401);
    if (user.blocked) return bad(res, 'This account has been suspended.', 403);
    const body = await readBody(req);
    const pack = body.packId
      ? await db.get('SELECT * FROM packs WHERE id = ?', [body.packId])
      : await db.get("SELECT * FROM packs WHERE status = 'open' ORDER BY created_at DESC LIMIT 1", []);
    if (!pack) return bad(res, 'No contest is open right now', 404);
    if (pack.status !== 'open') return bad(res, 'Entries are closed');
    // The cut-off is enforced HERE, not just in the UI: entries editable once songs
    // are playing would let someone submit a list they already know the answer to.
    if (now() >= Number(pack.closes_at)) return bad(res, 'Entries closed');

    const songs = await db.all('SELECT id FROM pack_songs WHERE pack_id = ?', [pack.id]);
    const valid = new Set(songs.map(s => s.id));
    const check = validatePicks(body.picks, valid, Number(pack.picks_required));
    if (!check.ok) return bad(res, check.error);

    const t = now();
    const existing = await db.get('SELECT * FROM sidebet_entries WHERE pack_id = ? AND user_id = ?', [pack.id, user.uid]);
    const entryId = existing ? existing.id : id(12);
    await db.tx(async (tx) => {
      if (existing) {
        // first_submitted_at is deliberately NOT touched: it is the record of when they
        // first entered. The TIEBREAK reads updated_at — the list that actually
        // competed — so an early throwaway entry rewritten at the deadline gets the
        // late timestamp it earned.
        await tx.run('UPDATE sidebet_entries SET updated_at = ? WHERE id = ?', [t, entryId]);
        await tx.run('DELETE FROM sidebet_picks WHERE entry_id = ?', [entryId]);
      } else {
        const c = await tx.get('SELECT COUNT(*) AS n FROM sidebet_entries WHERE pack_id = ?', [pack.id]);
        await tx.run('INSERT INTO sidebet_entries (id, pack_id, user_id, entry_no, first_submitted_at, updated_at, created_at) VALUES (?,?,?,?,?,?,?)',
          [entryId, pack.id, user.uid, Number(c.n) + 1, t, t, t]);
      }
      for (let i = 0; i < body.picks.length; i++) {
        await tx.run('INSERT INTO sidebet_picks (entry_id, pack_song_id, position) VALUES (?,?,?)',
          [entryId, body.picks[i], i + 1]);
      }
    });
    const e = await db.get('SELECT entry_no, updated_at FROM sidebet_entries WHERE id = ?', [entryId]);
    return send(res, 200, { ok: true, entryNo: e.entry_no, updatedAt: Number(e.updated_at), edited: !!existing,
      eligible: await hits.isEligible(user.uid) });
  }

  // ----- sidebet admin (platform admin only: a pack spans no single room) -----
  if (p === '/api/admin/sidebet' && method === 'GET') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const packs = await db.all('SELECT * FROM packs ORDER BY created_at DESC', []);
    const out = [];
    for (const k of packs) {
      const sc = await db.get('SELECT COUNT(*) AS n FROM pack_songs WHERE pack_id = ?', [k.id]);
      const ec = await db.get('SELECT COUNT(*) AS n FROM sidebet_entries WHERE pack_id = ?', [k.id]);
      out.push({
        id: k.id, name: k.name, slug: k.slug || null, picksRequired: k.picks_required,
        downloadUrl: k.download_url || null, prizeText: k.prize_text || null,
        sponsorText: k.sponsor_text || null, bannerId: k.banner_id || null,
        warsAt: Number(k.wars_at), closesAt: Number(k.closes_at),
        sessionId: k.session_id || null, status: k.status, scoring: k.scoring || null,
        settledAt: k.settled_at ? Number(k.settled_at) : null,
        songs: Number(sc.n), entries: Number(ec.n),
      });
    }
    // The create form needs the banner library and the room list; both are admin-scoped
    // and small, so they ride this call rather than costing two more round trips.
    const banners = await db.all('SELECT id, label, session_id FROM banners ORDER BY created_at DESC LIMIT 100', []);
    const rooms = await db.all(
      "SELECT id, name, status FROM sessions WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 50", []);
    return send(res, 200, {
      defaultPicks: HITS_DEFAULT_PICKS,
      packs: out,
      banners: banners.map(b => ({ id: b.id, label: b.label || 'Untitled banner', image: `/api/banner/image?id=${b.id}` })),
      rooms: rooms.map(r => ({ id: r.id, name: r.name, status: r.status })),
    });
  }

  if (p === '/api/admin/sidebet' && method === 'POST') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const b = await readBody(req);
    const name = (b.name || '').toString().trim();
    if (!name) return bad(res, 'Service pack title is required');
    const picks = Math.max(1, Math.min(50, parseInt(b.picksRequired, 10) || HITS_DEFAULT_PICKS));
    // Pick the Hits has no tournament: wars_at is now the RESULTS date and defaults to the
    // cut-off. It may not be before the cut-off (results can't come out while picks are open).
    const closesAt = Number(b.closesAt);
    const warsAt = Number(b.warsAt) || closesAt;
    if (!closesAt) return bad(res, 'The cut-off is required');
    if (closesAt > warsAt) return bad(res, 'The cut-off must be before the results date');

    const existing = b.id ? await db.get('SELECT * FROM packs WHERE id = ?', [b.id]) : null;
    if (b.id && !existing) return bad(res, 'Unknown iteration', 404);
    // Only one open pack at a time — /sidebet resolves to a single pack with no
    // disambiguation, so a second open one would silently shadow the first.
    if (b.status === 'open') {
      const other = await db.get("SELECT id, name FROM packs WHERE status = 'open' AND id <> ?", [b.id || '']);
      if (other) return bad(res, `"${other.name}" is already open. Close it first.`);
    }
    const fields = {
      name,
      slug: (b.slug || '').toString().trim() || null,
      picks_required: picks,
      download_url: (b.downloadUrl || '').toString().trim() || null,
      prize_text: (b.prizeText || '').toString().trim() || null,
      sponsor_text: (b.sponsorText || '').toString().trim() || null,
      banner_id: (b.bannerId || '').toString().trim() || null,
      wars_at: warsAt,
      closes_at: closesAt,
      session_id: (b.sessionId || '').toString().trim() || null,
      status: ['draft', 'open', 'closed', 'settled'].includes(b.status) ? b.status : (existing ? existing.status : 'draft'),
    };
    if (existing) {
      // picks_required can't move once entries exist — every stored entry is exactly
      // the old length, so changing it would silently invalidate all of them.
      const ec = await db.get('SELECT COUNT(*) AS n FROM sidebet_entries WHERE pack_id = ?', [existing.id]);
      if (Number(ec.n) > 0 && picks !== Number(existing.picks_required)) {
        return bad(res, `${ec.n} ${Number(ec.n) === 1 ? 'entry already exists' : 'entries already exist'} with ${existing.picks_required} picks — that number can no longer change.`);
      }
      const sets = Object.keys(fields).map(k => `${k} = ?`).join(', ');
      await db.run(`UPDATE packs SET ${sets} WHERE id = ?`, [...Object.values(fields), existing.id]);
      return send(res, 200, { ok: true, id: existing.id });
    }
    const pid = id(12);
    const cols = ['id', ...Object.keys(fields), 'opens_at', 'created_at'];
    const vals = [pid, ...Object.values(fields), now(), now()];
    await db.run(`INSERT INTO packs (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, vals);
    return send(res, 200, { ok: true, id: pid });
  }

  // Load the songs from a CSV. Row order becomes row_no and is LOAD-BEARING: it breaks
  // ties in the consensus ranking, so it is fixed before any entry exists.
  if (p === '/api/admin/sidebet/songs' && method === 'POST') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const b = await readBody(req);
    const pack = await db.get('SELECT * FROM packs WHERE id = ?', [b.packId || '']);
    if (!pack) return bad(res, 'Unknown iteration', 404);
    // Every pick points at a pack_songs row, so replacing the list after entries exist
    // would repoint or orphan all of them. Get the CSV right before opening.
    const ec = await db.get('SELECT COUNT(*) AS n FROM sidebet_entries WHERE pack_id = ?', [pack.id]);
    if (Number(ec.n) > 0) return bad(res, `${ec.n} ${Number(ec.n) === 1 ? 'entry' : 'entries'} already point at these songs — the list can no longer be replaced.`);

    const rows = Array.isArray(b.songs) ? b.songs : [];
    const clean = [], seen = new Set();
    for (const r of rows) {
      const title = (r && r.title || '').toString().trim().slice(0, 200);
      const artist = (r && r.artist || '').toString().trim().slice(0, 200);
      if (!title) return bad(res, `Row ${clean.length + 1} has no title`);
      const k = (title + '|' + artist).toLowerCase();
      if (seen.has(k)) return bad(res, `"${title}" appears twice`);
      seen.add(k);
      clean.push({ title, artist });
    }
    if (clean.length < Number(pack.picks_required)) {
      return bad(res, `Only ${clean.length} songs — you can't pick ${pack.picks_required} out of ${clean.length}`);
    }
    const t = now();
    await db.tx(async (tx) => {
      await tx.run('DELETE FROM pack_songs WHERE pack_id = ?', [pack.id]);
      for (let i = 0; i < clean.length; i++) {
        await tx.run('INSERT INTO pack_songs (id, pack_id, row_no, title, artist, played, created_at) VALUES (?,?,?,?,?,0,?)',
          [id(12), pack.id, i + 1, clean[i].title, clean[i].artist || null, t]);
      }
    });
    return send(res, 200, { ok: true, songs: clean.length });
  }

  // The service-pack songs for whatever sidebet iteration is linked to THIS room, so the
  // console can offer them when queuing a Versus matchup. Deliberately its own one-shot
  // call rather than a field on /api/admin/state: state is polled every couple of seconds
  // during a live show, and this list never changes mid-round.
  if (p === '/api/admin/sidebet/room-songs' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId') || '';
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const pack = await db.get(
      "SELECT id, name FROM packs WHERE session_id = ? AND status <> 'settled' ORDER BY created_at DESC LIMIT 1", [sessionId]);
    if (!pack) return send(res, 200, { pack: null, songs: [] });
    const songs = await db.all('SELECT id, title, artist FROM pack_songs WHERE pack_id = ? ORDER BY title', [pack.id]);
    return send(res, 200, {
      pack: { id: pack.id, name: pack.name },
      songs: songs.map(x => ({ id: x.id, title: x.title, artist: x.artist || null })),
    });
  }

  // Settle checklist: every pack song, pre-ticked from the Versus rounds that played it.
  if (p === '/api/admin/sidebet/checklist' && method === 'GET') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const pack = await db.get('SELECT * FROM packs WHERE id = ?', [url.searchParams.get('packId') || '']);
    if (!pack) return bad(res, 'Unknown iteration', 404);
    const songs = await db.all('SELECT id, title, artist, row_no, played FROM pack_songs WHERE pack_id = ? ORDER BY row_no', [pack.id]);
    // Derived: a song is auto-marked when it was one side of a started Versus round.
    // Every A&R Wars matchup is a two-song binary round, so the full set falls out with
    // no extra host work. The host still confirms — a swapped song or a hand-typed
    // matchup has to be fixable, and a title compare must never decide a cash prize.
    const derived = new Set();
    if (pack.session_id) {
      const rs = await db.all(
        "SELECT pack_song_a, pack_song_b FROM rounds WHERE session_id = ? AND status <> 'pending'", [pack.session_id]);
      for (const r of rs) { if (r.pack_song_a) derived.add(r.pack_song_a); if (r.pack_song_b) derived.add(r.pack_song_b); }
    }
    return send(res, 200, {
      picksRequired: Number(pack.picks_required),
      status: pack.status,
      sessionId: pack.session_id || null,
      songs: songs.map(s => ({
        id: s.id, title: s.title, artist: s.artist || null, rowNo: s.row_no,
        // `played` once anything has been saved; otherwise the derived set is the seed.
        played: Number(s.played) === 1 || (Number(s.played) === 0 && derived.has(s.id)),
        derived: derived.has(s.id),
      })),
    });
  }

  // Settle: mark what was played, score every entry, publish. Re-runnable while closed.
  if (p === '/api/admin/sidebet/settle' && method === 'POST') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const b = await readBody(req);
    const pack = await db.get('SELECT * FROM packs WHERE id = ?', [b.packId || '']);
    if (!pack) return bad(res, 'Unknown iteration', 404);
    // The A&R Wars rule (a list of PLAYED songs) is kept for history. Pick the Hits tallies
    // at /api/admin/hits/settle.
    const played = Array.isArray(b.played) ? [...new Set(b.played)] : [];
    const need = Number(pack.picks_required);
    // A miscount doesn't error on its own — it quietly crowns the wrong person. So the
    // count is a hard gate rather than a warning.
    if (played.length !== need) {
      return bad(res, `${played.length} songs marked, ${need} required.`);
    }
    const songs = await db.all('SELECT id, row_no FROM pack_songs WHERE pack_id = ?', [pack.id]);
    const byId = new Map(songs.map(s => [s.id, s]));
    for (const sid of played) if (!byId.has(sid)) return bad(res, 'A marked song is not in this pack');

    const truth = new Set(played);
    const playedSongs = played.map(sid => ({ id: sid, row_no: byId.get(sid).row_no }));

    // Consensus ranking: played songs ordered by how many entries picked them.
    const counts = new Map();
    const countRows = await db.all(
      `SELECT sp.pack_song_id AS sid, COUNT(*) AS n
         FROM sidebet_picks sp JOIN sidebet_entries se ON se.id = sp.entry_id
        WHERE se.pack_id = ? GROUP BY sp.pack_song_id`, [pack.id]);
    for (const r of countRows) counts.set(r.sid, Number(r.n));
    const consensus = consensusRanking(playedSongs, counts);

    const entries = await db.all('SELECT id, updated_at FROM sidebet_entries WHERE pack_id = ?', [pack.id]);
    const scored = [];
    for (const e of entries) {
      const picks = await db.all('SELECT pack_song_id, position FROM sidebet_picks WHERE entry_id = ?', [e.id]);
      const { correct, distance } = scoreEntry(picks, truth, consensus);
      scored.push({ id: e.id, updated_at: Number(e.updated_at), correct, distance });
    }
    const ranked = rankEntries(scored);

    await db.tx(async (tx) => {
      await tx.run('UPDATE pack_songs SET played = 0 WHERE pack_id = ?', [pack.id]);
      for (const sid of played) await tx.run('UPDATE pack_songs SET played = 1 WHERE id = ?', [sid]);
      for (const r of ranked) {
        await tx.run('UPDATE sidebet_entries SET correct = ?, distance = ?, rank = ? WHERE id = ?',
          [r.correct, r.distance, r.rank, r.id]);
      }
      await tx.run("UPDATE packs SET status = 'settled', settled_at = ?, scoring = 'played' WHERE id = ?", [now(), pack.id]);
    });
    const fresh = await db.get('SELECT * FROM packs WHERE id = ?', [pack.id]);
    return send(res, 200, { ok: true, entries: ranked.length, results: await sidebetResults(fresh) });
  }

  // ===== ANALYTICS DATA FEED (static-token gated; machine-readable) =====
  // A raw, PII-safe data pull across the most recent N shows — the per-session CSV/JSON
  // exports bundled into ONE call, PLUS a STABLE pseudonymous A&R id (`ar`) so cross-session
  // analysis (retention, repeat behavior) is possible — which the per-session anonymized
  // exports can't do (their Player-N ids don't span sessions). Gated by a static
  // ANALYTICS_TOKEN (like INGEST_TOKEN) so it can be queried programmatically without an
  // interactive admin login; disabled (503) until the token is set. PII-safe: identity is a
  // one-way HMAC (keyed by the token) — never a name/email/phone/uid. Bounded to the window,
  // off every hot path (NOT boot/poll — the #1 rule); rides existing indexes.
  if (p === '/api/analytics/export' && method === 'GET') {
    const token = process.env.ANALYTICS_TOKEN || '';
    if (!token) return send(res, 503, { error: 'Analytics feed not configured (set ANALYTICS_TOKEN)' });
    const given = (req.headers['x-analytics-token'] || url.searchParams.get('token') || '').toString();
    const eq = given.length === token.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
    if (!eq) return send(res, 401, { error: 'Bad token' });
    const window = Math.max(1, Math.min(52, parseInt(url.searchParams.get('window') || '12', 10) || 12));
    // Stable, one-way pseudonym for a durable user (keyed by the token; participants with no
    // user_id fall back to a per-participant pseudonym so the row is still analyzable).
    const arId = (uid, pid) => 'AR-' + crypto.createHmac('sha256', token).update(uid ? 'u:' + uid : 'p:' + pid).digest('hex').slice(0, 10);
    // Most recent non-deleted shows that actually ran (>=1 vote).
    const cand = await db.all('SELECT id, name, created_at, poll_type, series_id FROM sessions WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 200', []);
    if (!cand.length) return send(res, 200, { generatedAt: Date.now(), window, sessions: [], participants: [], rounds: [], votes: [] });
    const cph = cand.map(() => '?').join(',');
    const vc = await db.all(`SELECT r.session_id AS sid, COUNT(v.id) AS c FROM rounds r JOIN votes v ON v.round_id = r.id WHERE r.session_id IN (${cph}) GROUP BY r.session_id`, cand.map(s => s.id));
    const vcMap = new Map(vc.map(r => [r.sid, Number(r.c) || 0]));
    const winSessions = cand.filter(s => (vcMap.get(s.id) || 0) > 0).slice(0, window);
    if (!winSessions.length) return send(res, 200, { generatedAt: Date.now(), window, sessions: [], participants: [], rounds: [], votes: [] });
    const ids = winSessions.map(s => s.id);
    const wph = ids.map(() => '?').join(',');
    // Short opaque per-session key for the payload (not the internal id).
    const sidKey = {}; winSessions.forEach((s, i) => { sidKey[s.id] = 'S' + (i + 1); });
    const parts = await db.all(`SELECT id, session_id, user_id, verified, total_points, referred_by, ref_credited, pool FROM participants WHERE session_id IN (${wph})`, ids);
    const pMap = new Map(parts.map(p => [p.id, p]));
    const arOf = (pid) => { const p = pMap.get(pid); return p ? arId(p.user_id, p.id) : null; };
    const rounds = await db.all(`SELECT id, session_id, idx, status, poll_type, room_average, split_a FROM rounds WHERE session_id IN (${wph}) ORDER BY session_id, idx`, ids);
    const rIdx = new Map(rounds.map(r => [r.id, r.idx]));
    const votes = await db.all(
      `SELECT v.round_id, r.session_id AS sid, v.participant_id AS pid, v.taste, v.predict, v.pick, v.predict_split,
              v.err, v.points, v.tier, v.rank, v.locked_at
         FROM votes v JOIN rounds r ON v.round_id = r.id WHERE r.session_id IN (${wph})`, ids);
    return send(res, 200, {
      generatedAt: Date.now(),
      window,
      note: 'PII-safe. `ar` is a stable one-way pseudonym per A&R across sessions (retention-safe). No names/emails/phones.',
      sessions: winSessions.map(s => ({ s: sidKey[s.id], name: s.name, date: Number(s.created_at) || null, pollType: s.poll_type === 'binary' ? 'binary' : 'rating', seriesId: s.series_id || null })),
      participants: parts.map(p => ({ s: sidKey[p.session_id], ar: arId(p.user_id, p.id), verified: (p.verified === 1 || p.verified === true) ? 1 : 0, points: Number(p.total_points) || 0, referredByAr: p.referred_by ? arOf(p.referred_by) : null, refCredited: (p.ref_credited === 1 || p.ref_credited === true) ? 1 : 0, pool: p.pool || null })),
      rounds: rounds.map(r => ({ s: sidKey[r.session_id], round: r.idx, status: r.status, pollType: r.poll_type === 'binary' ? 'binary' : 'rating', roomAverage: r.room_average == null ? null : Number(r.room_average), splitA: r.split_a == null ? null : Number(r.split_a) })),
      votes: votes.map(v => ({ s: sidKey[v.sid], round: rIdx.get(v.round_id) ?? null, ar: arOf(v.pid), taste: v.taste == null ? null : Number(v.taste), predict: v.predict == null ? null : Number(v.predict), pick: v.pick || null, predictSplit: v.predict_split == null ? null : Number(v.predict_split), error: v.err == null ? null : Number(v.err), points: v.points == null ? null : Number(v.points), tier: v.tier || null, rank: v.rank == null ? null : Number(v.rank), lockedAt: v.locked_at == null ? null : Number(v.locked_at) })),
    });
  }

  // Send a one-off test SMS to verify the Twilio config (no session needed). Reports the
  // active provider so the UI can flag when SMS_PROVIDER is still 'console' (logs, no send).
  if (p === '/api/admin/sms/test' && method === 'POST') {
    const user = await userFromAuth(req);
    if (!user) return bad(res, 'Not logged in', 401);
    const { to } = await readBody(req);
    if (!to || !to.trim()) return bad(res, 'Phone number required');
    const testBody = 'Test from The A&R Room: your SMS setup is working. Reply STOP to opt out.';
    const r = await sendSms(to.trim(), testBody);
    // channel + segments: a plain GSM-7 text in one segment is the transactional default,
    // and the panel says which channel it went by.
    return send(res, 200, { ok: !!r.ok, provider: SMS_PROVIDER, channel: r.channel || null,
      segments: smsSegments(testBody).segments, error: r.error || null });
  }

  // Host pulls the latest staged submission into the queue form (mirrors nero-pull).
  if (p === '/api/admin/ingest/latest' && method === 'GET') {
    // Platform-admin only — matches the UI's own gating ("Drupal ingest is platform-only"),
    // and the staged payload now carries the submitter's email/phone (PII rule): a plain
    // logged-in host must not be able to read another artist's contact info.
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const row = await db.get("SELECT v FROM settings WHERE k = 'ingest_latest'");
    if (!row) return send(res, 200, { empty: true });
    try { return send(res, 200, JSON.parse(row.v)); }
    catch (e) { return send(res, 200, { empty: true }); }
  }

  if (p === '/api/vote' && method === 'POST') {
    const participant = await participantFromReq(req);
    if (!participant) return bad(res, 'Not authenticated', 401);
    // Blocked accounts can't vote (and their existing votes are already excluded from
    // every board). Also stamp activity so "last seen" reflects real play, not just login.
    if (participant.user_id) {
      const pu = await db.get('SELECT blocked FROM users WHERE uid = ?', [participant.user_id]);
      if (pu && pu.blocked) return bad(res, 'This account has been suspended.', 403);
      await db.run('UPDATE users SET last_seen = ? WHERE uid = ?', [now(), participant.user_id]);
    }
    const body = await readBody(req);
    const session = await db.get('SELECT id, poll_type, geo_mode, mode, status, deleted_at, series_id, drop_day, drop_no, window_opens_at, window_closes_at, async_state, results_at FROM sessions WHERE id = ?', [participant.session_id]);
    // `roundId` is honored ONLY on a drop. A live client never sends it and the live branch
    // below is unchanged, so the existing live e2e section is this change's regression test.
    let round;
    if (isAsync(session)) {
      // Every record of the day is open at once, so there is no "the active round" to infer —
      // and inferring one would land the vote on the wrong record every time. Explicit id,
      // scoped to the caller's own session: the /api/comment precedent, verbatim.
      if (!body.roundId) return bad(res, 'Pick a record first');
      round = await db.get('SELECT * FROM rounds WHERE id = ? AND session_id = ?', [body.roundId, participant.session_id]);
      if (!round) return bad(res, 'Round not found', 404);
      if (session.deleted_at || session.status === 'archived') return bad(res, 'This room is closed');
      // Replay the Day (053): a closed drop this A&R may replay. The rating is validated like a
      // real one and kept OUT of votes (see replayModeFor); the real result comes straight back
      // — the round is final, nobody can move its average. Returns before every real-vote branch.
      if (round.status !== 'voting' && now() >= Number(session.window_closes_at || 0)) {
        const replay = await replayModeFor(participant, session);
        if (replay && (round.poll_type || 'rating') === 'rating' && !(await db.get('SELECT id FROM votes WHERE round_id = ? AND participant_id = ?', [round.id, participant.id]))) {
          const t = Number(body.taste), pr = Number(body.predict);
          if (!Number.isInteger(t) || t < 0 || t > 9) return bad(res, 'Rating must be 0–9');
          if (!(pr >= 0 && pr <= 9)) return bad(res, 'Prediction must be 0.0–9.0');
          const mine = { taste: t, predict: pr, at: now() };
          await setReplayVote(participant.user_id, round.id, mine);
          const replayVotes = await replayVotesFor(participant.user_id, session.id);
          let result = null;
          try { result = { reveal: await dailyRoundReveal(session, round, participant, mine, replayVotes), total: await dailyDaySoFar(session, participant, replayVotes) }; }
          catch (e) { result = null; }   // a record nobody rated has no average to show
          return send(res, 200, { locked: true, replay: true, result });
        }
      }
      if (round.status !== 'voting') return bad(res, 'Evaluation is not open');
      // The SESSION window is the single source of truth — deliberately not round.closes_at,
      // so an accidental per-record edit can never hold one record open longer than the rest.
      if (now() < Number(session.window_opens_at)) return bad(res, 'Evaluation is not open');
      // After the public close ONLY a platform admin may still vote, and only inside the
      // admin rating window (dailySchedule().adminGraceMin) while the day is still 'open' —
      // once the tally has claimed it, nobody. Everyone else: time is up, as before.
      if (now() >= Number(session.window_closes_at)) {
        const win = await adminGraceFor(participant, session);
        if (!win) return bad(res, 'Time is up');
      }
      if ((round.poll_type || 'rating') !== 'rating') return bad(res, 'A&R Daily is rating rounds only');
    } else {
      round = await activeRound(participant.session_id);
      if (!round || round.status !== 'voting') return bad(res, 'Evaluation is not open');
      if (round.closes_at && now() > Number(round.closes_at)) return bad(res, 'Time is up');
    }
    const existing = await db.get('SELECT id FROM votes WHERE round_id = ? AND participant_id = ?', [round.id, participant.id]);
    if (existing) return bad(res, 'You already locked in');
    // Per-round poll type (the open round decides the vote shape); session is a fallback.
    const isBinary = (round.poll_type || (session && session.poll_type)) === 'binary';
    // Geo gate: when enforcement is on, a player must check in before their FIRST
    // lock-in. The client intercepts this code and shows the check-in prompt.
    // 'required' demands an at-venue check-in specifically — an 'online' pool from an
    // earlier optional phase doesn't count once the host tightens the mode; the player
    // is sent back through check-in (which upgrades them to in_person at the venue).
    // LIVE ONLY. A drop is by definition not at a venue — enforcing a check-in would lock
    // every remote A&R out of the primary points engine.
    if (!isAsync(session) && session && session.geo_mode && session.geo_mode !== 'off') {
      const needCheckin = session.geo_mode === 'required'
        ? participant.pool !== 'in_person'
        : !participant.pool;
      if (needCheckin) return send(res, 428, { error: 'checkin_required', geo_mode: session.geo_mode });
    }

    if (isBinary) {
      // Binary vote: pick a side + predict the room's A/B split. Reject rating-shaped votes.
      const { pick, predict_split } = body;
      if (body.taste != null || body.predict != null) return bad(res, 'This is a Versus round — pick a side and predict the split');
      const pk = String(pick || '').toUpperCase();
      if (pk !== 'A' && pk !== 'B') return bad(res, 'Pick a side: A or B');
      const sp = Number(predict_split);
      if (!(sp >= 0 && sp <= 100)) return bad(res, 'Split prediction must be 0–100');
      await db.run('INSERT INTO votes (id, round_id, participant_id, pick, predict_split, locked_at) VALUES (?,?,?,?,?,?)',
        [id(9), round.id, participant.id, pk, sp, now()]);
      await creditReferral(participant);
      return send(res, 200, { locked: true });
    }

    // Rating vote (unchanged): rate 0–9, predict the room average 0.0–9.0.
    const { taste, predict } = body;
    if (body.pick != null || body.predict_split != null) return bad(res, 'This is a rating round — rate the song and predict the average');
    const t = Number(taste), pr = Number(predict);
    if (!Number.isInteger(t) || t < 0 || t > 9) return bad(res, 'Rating must be 0–9');
    if (!(pr >= 0 && pr <= 9)) return bad(res, 'Prediction must be 0.0–9.0');
    await db.run('INSERT INTO votes (id, round_id, participant_id, taste, predict, locked_at) VALUES (?,?,?,?,?,?)',
      [id(9), round.id, participant.id, t, pr, now()]);
    await creditReferral(participant);
    if (isAsync(session)) {
      // The completion bonus is paid at the tally (the average rule needs scored rounds), so
      // the response carries progress only; `progress.finished` is what the done screen reads.
      const prog = await asyncProgress(participant, session);
      return send(res, 200, { locked: true, ...prog });
    }
    return send(res, 200, { locked: true });
  }

  // ----- optional round comment (player) -----
  // After locking in, an A&R may leave ONE short note about the record. SEALED, exactly
  // like the vote split: no other player, no overlay, no public surface ever reads it.
  // "This one's a 9 for me" leaks vote direction as surely as the room average would, so
  // the only readers are the author and the host. There is no public read path.
  //
  // The write window deliberately does NOT slam shut at the reveal. Ratify swaps the
  // player's screen out from under the composer, and losing half-typed work there is the
  // fastest way to teach people not to bother — so a comment stays writable for as long
  // as the room is open. Requires a vote on that round (no lock-in, no comment).
  //
  // No points are awarded. Points on this board are accuracy-derived; paying for free
  // text would put non-accuracy points on a cash-prize board and reward volume over
  // quality — and every extra comment lands in the host's approval queue.
  // ----- report a record that cannot be evaluated (A&R Daily) -----
  // On a live show a dead link is obvious to the host within seconds. Across a 21-hour
  // window with nobody watching, the A&Rs are the only smoke detector — so this is a real
  // surface, not a support queue: two fixed reasons, and the optional body is advisory.
  if (p === '/api/report-round' && method === 'POST') {
    const participant = await participantFromReq(req);
    if (!participant) return bad(res, 'Not authenticated', 401);
    const { roundId, reason, body: rawBody } = await readBody(req);
    if (!roundId) return bad(res, 'Round required');
    if (!['not_playable', 'other'].includes(reason)) return bad(res, 'Unknown reason');
    // Scoped to THIS participant's session — the /api/comment precedent. A round id from
    // another room is not theirs to report.
    const round = await db.get('SELECT id, session_id FROM rounds WHERE id = ? AND session_id = ?',
      [roundId, participant.session_id]);
    if (!round) return bad(res, 'Round not found', 404);
    const note = (rawBody == null ? '' : String(rawBody)).trim().slice(0, 280) || null;
    const session = await db.get('SELECT * FROM sessions WHERE id = ?', [participant.session_id]);
    // A report is part of the live day (it counts as handled for the bonus and reaches the
    // review site at publish). After the close — a replay (053), or anyone on a closed drop —
    // there is nothing for it to do; only an admin inside the rating window may still file one.
    if (isAsync(session) && now() >= Number(session.window_closes_at || 0) && !(await adminGraceFor(participant, session))) {
      return bad(res, 'Reports closed with the drop');
    }

    // THE CAP. A reported record counts as handled for the completion bonus (see
    // asyncHandled), so without a ceiling "report everything, collect the bonus" is the
    // dominant strategy. Counted per A&R per day and checked BEFORE the upsert, but a
    // re-report of a record they have already reported is an edit, not a new one — it must
    // not be refused just because they are at the cap.
    const already = await db.get(
      'SELECT id FROM round_reports WHERE round_id = ? AND participant_id = ?', [round.id, participant.id]);
    if (!already && isAsync(session)) {
      const h = await asyncHandled(participant, session);
      if (reportsLeftFor(h) <= 0) {
        return bad(res, `You can report ${reportCapFor(h.total)} ${reportCapFor(h.total) === 1 ? 'record' : 'records'} a day. Rate the rest to finish your day.`);
      }
    }

    // One report each, so the console's count is PEOPLE, not clicks — which is what makes
    // it a usable threshold for "pull this record".
    await db.run(
      `INSERT INTO round_reports (id, round_id, session_id, participant_id, reason, body, created_at)
       VALUES (?,?,?,?,?,?,?) ON CONFLICT (round_id, participant_id)
       DO UPDATE SET reason = excluded.reason, body = excluded.body, created_at = excluded.created_at`,
      [id(9), round.id, round.session_id, participant.id, reason, note, now()]);
    const c = (await db.get('SELECT COUNT(*) AS c FROM round_reports WHERE round_id = ?', [round.id])).c;
    const out = { ok: true, reports: Number(c) || 0 };
    if (isAsync(session)) {
      // A report can be the last thing standing between an A&R and a finished day; the bonus
      // itself is paid at the tally, so only progress (with `finished`) is returned here.
      Object.assign(out, await asyncProgress(participant, session));
    }
    return send(res, 200, out);
  }

  if (p === '/api/comment' && method === 'POST') {
    const participant = await participantFromReq(req);
    if (!participant) return bad(res, 'Not authenticated', 401);
    if (participant.user_id) {
      const pu = await db.get('SELECT blocked FROM users WHERE uid = ?', [participant.user_id]);
      if (pu && pu.blocked) return bad(res, 'This account has been suspended.', 403);
    }
    const { roundId, body: rawBody } = await readBody(req);
    if (!roundId) return bad(res, 'Round required');
    // Scope to THIS participant's session — a round id from another room is not theirs
    // to comment on. Also why the client sends an explicit round id rather than letting
    // the server infer the active round: once the host opens the next round, a Save from
    // a lingering results screen would otherwise land on the wrong record.
    const round = await db.get('SELECT id, session_id, poll_type FROM rounds WHERE id = ? AND session_id = ?', [roundId, participant.session_id]);
    if (!round) return bad(res, 'Round not found', 404);
    // Rating rounds only. A Versus round puts two songs head to head, so "the record" is
    // ambiguous — and the artist workflow already skips binary rounds entirely.
    if ((round.poll_type || 'rating') === 'binary') return bad(res, 'Versus rounds do not take comments');
    const sess = await db.get('SELECT status, deleted_at FROM sessions WHERE id = ?', [participant.session_id]);
    if (!sess || sess.deleted_at || sess.status === 'archived') return bad(res, 'This room is closed');
    const voted = await db.get('SELECT id FROM votes WHERE round_id = ? AND participant_id = ?', [round.id, participant.id]);
    if (!voted) {
      // A replayed record (053) is practice: the artist's report already went out, and a note
      // written after seeing the average is not the note the live drop asks for.
      if (participant.user_id && await db.get('SELECT 1 AS x FROM replay_votes WHERE uid = ? AND round_id = ?', [participant.user_id, round.id])) return bad(res, 'Notes go to the artist only on the live drop');
      return bad(res, 'Lock in your vote first');
    }

    const text = String(rawBody == null ? '' : rawBody).trim().slice(0, COMMENT_MAX);
    const ts = now();
    // Clearing the box deletes the comment outright — an empty row would otherwise sit
    // in the host's queue as a blank card forever.
    if (!text) {
      await db.run('DELETE FROM round_comments WHERE round_id = ? AND participant_id = ?', [round.id, participant.id]);
      return send(res, 200, { saved: true, body: '' });
    }
    // Comments are shared by DEFAULT (029) — the host rejects the occasional bad one
    // rather than approving every good one. An edit therefore stays shared, EXCEPT on a
    // comment the host already rejected: 'hidden' is sticky, or editing would be a
    // one-click way to undo a rejection.
    await db.run(
      `INSERT INTO round_comments (id, round_id, session_id, participant_id, body, status, created_at, updated_at)
       VALUES (?,?,?,?,?, 'shared', ?, ?)
       ON CONFLICT (round_id, participant_id)
       DO UPDATE SET body = excluded.body,
                     status = CASE WHEN round_comments.status = 'hidden' THEN 'hidden' ELSE 'shared' END,
                     updated_at = excluded.updated_at`,
      [id(9), round.id, round.session_id, participant.id, text, ts, ts]);
    return send(res, 200, { saved: true, body: text });
  }

  // Resolve a channel "/live" watch link to the CURRENT live video id, so the host
  // can keep a permanent link (youtube.com/@handle/live) and the play page still
  // gets a real embed whenever the channel is live. Direct video URLs short-circuit
  // without any network call. Cached per instance for 2 minutes; the client asks at
  // most every few minutes — this never rides the 2.5s poll.
  if (p === '/api/watch-embed' && method === 'GET') {
    const sid = url.searchParams.get('s');
    if (!sid) return bad(res, 'session required');
    const sess = await db.get('SELECT watch_url FROM sessions WHERE id = ? AND deleted_at IS NULL', [sid]);
    const wu = (sess && sess.watch_url || '').trim();
    if (!wu) return send(res, 200, { videoId: null });
    const direct = /(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|live\/|embed\/|shorts\/)|[?&]v=)([A-Za-z0-9_-]{11})/.exec(wu);
    if (direct) return send(res, 200, { videoId: direct[1] });
    // Only channel-live forms get resolved (@handle, /c/, /user/, /channel/, legacy vanity).
    if (!/^https?:\/\/(?:www\.)?youtube\.com\/[^?#]+\/live\/?(?:[?#].*)?$/i.test(wu)) {
      return send(res, 200, { videoId: null });
    }
    const cached = _liveEmbedCache.get(sid);
    if (cached && Date.now() - cached.at < 120000) return send(res, 200, { videoId: cached.videoId, channelId: cached.channelId || null, live: !!cached.live, cached: true });
    let videoId = null, channelId = null, live = false;
    // A /channel/UC…/live URL carries the channel id in plain sight — grab it up front
    // (it also powers the embed/live_stream?channel= fallback the operator uses on
    // the magazine site).
    const ucInUrl = /youtube\.com\/channel\/(UC[0-9A-Za-z_-]{22})\//.exec(wu);
    if (ucInUrl) channelId = ucInUrl[1];
    try {
      const r = await fetch(wu, {
        redirect: 'follow',
        signal: AbortSignal.timeout(6000),
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', 'Accept-Language': 'en' },
      });
      const html = await r.text();
      live = /"isLiveNow"\s*:\s*true/.test(html);
      const canon = /<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})"/.exec(html);
      // Trust the video id only when the stream is live RIGHT NOW — a scheduled or
      // ended stream would embed as a countdown/replay, not the show.
      if (canon && live) videoId = canon[1];
      // Channel id appears under different keys depending on live state — try each.
      const uc = /"channelId"\s*:\s*"(UC[0-9A-Za-z_-]{22})"/.exec(html)
        || /"externalId"\s*:\s*"(UC[0-9A-Za-z_-]{22})"/.exec(html)
        || /itemprop="(?:channelId|identifier)" content="(UC[0-9A-Za-z_-]{22})"/.exec(html)
        || /youtube\.com\/channel\/(UC[0-9A-Za-z_-]{22})/.exec(html);
      if (uc) channelId = uc[1]; // never changes for a channel
    } catch (e) { /* unreachable/slow -> treat as not live; cache the miss */ }
    _liveEmbedCache.set(sid, { videoId, channelId, live, at: Date.now() });
    return send(res, 200, { videoId, channelId, live });
  }

  // ===== EXTERNAL CONTROL (Stream Deck / any HTTP button) =====
  // A long-lived per-HOST key, so a deck is configured ONCE and never again: the key
  // resolves to whichever room that host currently has live (same live-then-upcoming
  // resolution the host-keyed overlay uses). Buttons are static URLs forever.
  //
  // GET is accepted deliberately. Stream Deck's built-in website action and most of its
  // HTTP plugins only do GET, and an endpoint the operator can't actually wire up is worth
  // nothing. The key may ride a header (preferred) or the query string (what the simple
  // plugins can manage) — same shape as the existing INGEST_TOKEN/ANALYTICS_TOKEN pattern.
  //
  // SCOPE IS ROUND CONTROL ONLY. These endpoints cannot read A&R contact details, touch
  // settings, or delete anything — so a key that leaks costs the operator a disrupted show,
  // not a data breach. It is revocable and regenerable from the console.
  if (p.startsWith('/api/control/')) {
    const given = (req.headers['x-control-key'] || url.searchParams.get('k') || url.searchParams.get('key') || '').toString();
    if (!given || given.length < 12) return send(res, 401, { error: 'Bad key' });
    // Compare in the DB by exact match (the column is uniquely indexed). A timing-safe
    // compare against every row would mean scanning the table on each press.
    const host = await db.get('SELECT uid, blocked, deactivated_at, deleted_at FROM users WHERE control_key = ?', [given]);
    if (userInactive(host)) return send(res, 401, { error: 'Bad key' });
    // The daily reveal overlay (/overlay/daily) reads its state here, keyed by the host, with
    // no room to resolve: the state names the drop. Read-only, GET, no-store. The report page
    // is served ONLY for the round and page the state currently names — a leaked key can see
    // what the stream is showing, and nothing else.
    const act0 = p.slice('/api/control/'.length);
    if (act0 === 'daily-overlay') {
      res.setHeader('Cache-Control', 'private, no-store');
      // ?part=record: the "now rating" strip's own state (its own browser source).
      if (url.searchParams.get('part') === 'record') return send(res, 200, { state: await dailyRecordState(host.uid) });
      return send(res, 200, { state: await dailyOverlayState(host.uid) });
    }
    if (act0 === 'daily-report-page') {
      const st = await dailyOverlayState(host.uid);
      const rid = url.searchParams.get('r'), page = parseInt(url.searchParams.get('page') || '0', 10);
      if (!st || !st.report || st.report.roundId !== rid || page !== st.report.page) return send(res, 404, { error: 'Not on the overlay' });
      const round = await db.get('SELECT * FROM rounds WHERE id = ?', [rid]);
      const session = round ? await db.get('SELECT * FROM sessions WHERE id = ?', [round.session_id]) : null;
      const d = round && session ? await songReportData(round, session) : null;
      if (!d) return send(res, 404, { error: 'Nothing to report' });
      const pages = trackReportPages(d);
      if (page > pages.length) return send(res, 404, { error: 'No such page' });
      const buf = await shareCards.renderPng('trackPage', pages[page - 1]);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' });
      return res.end(buf);
    }
    // Explicit room wins; otherwise the host's live room, then their soonest upcoming one.
    const wanted = url.searchParams.get('s') || url.searchParams.get('sessionId');
    const session = wanted
      ? await db.get('SELECT * FROM sessions WHERE id = ? AND owner_uid = ? AND deleted_at IS NULL', [wanted, host.uid])
      // Drops excluded from both: a Stream Deck is configured once and must keep resolving to
      // the show, not to whatever drop happens to be open on a Wednesday afternoon.
      : (await db.get("SELECT * FROM sessions WHERE owner_uid = ? AND status = 'live' AND deleted_at IS NULL AND (mode IS NULL OR mode <> 'async') ORDER BY created_at DESC LIMIT 1", [host.uid])
        || await db.get("SELECT * FROM sessions WHERE owner_uid = ? AND status = 'upcoming' AND deleted_at IS NULL AND (mode IS NULL OR mode <> 'async') ORDER BY (scheduled_at IS NULL), scheduled_at ASC, created_at DESC LIMIT 1", [host.uid]));
    if (!session) return send(res, 404, { error: 'No live room' });

    const act = p.slice('/api/control/'.length);
    // Read-only: what the next press would do. Safe on GET by any definition.
    if (act === 'state') {
      const stage = await nextStage(session.id);
      const r = stage.round;
      return send(res, 200, { room: session.name, action: stage.action, label: stage.label,
        round: r ? { idx: r.idx, status: r.status, song_title: r.song_title, closes_at: r.closes_at ? Number(r.closes_at) : null } : null });
    }
    if (act === 'advance') {
      const out = await advanceRoom(session, { minutes: url.searchParams.get('minutes') });
      return send(res, out.ok ? 200 : 400, out);
    }
    if (act === 'extend') {
      // An explicit ?s= can still point the deck at a drop even though the fallback lookups
      // exclude them — and activeRound() would hand back one arbitrary record of the day.
      // Moving the day's close is a session-level decision, not a per-record button.
      if (isAsync(session)) return send(res, 400, { error: 'A&R Daily runs on the clock — nothing to extend' });
      const round = await activeRound(session.id);
      if (!round || round.status !== 'voting') return send(res, 400, { error: 'No round is taking votes' });
      const mins = url.searchParams.get('minutes'), secs = url.searchParams.get('seconds');
      const add = (mins != null ? Number(mins) * 60 : (Number(secs) || 30)) * 1000;
      if (!Number.isFinite(add) || add <= 0 || add > 60 * 60 * 1000) return send(res, 400, { error: 'Bad duration' });
      const base = Math.max(Number(round.closes_at) || now(), now());
      await db.run("UPDATE rounds SET closes_at = ? WHERE id = ?", [base + add, round.id]);
      await realtime.publish(session.id, 'round');
      return send(res, 200, { ok: true, action: 'extend', added: add / 1000, closes_at: base + add });
    }
    return send(res, 404, { error: 'Unknown control action' });
  }

  // Mint / rotate / clear this host's control key. Returns the key in full ONLY here —
  // it's the one place the operator copies it from.
  if (p === '/api/me/control-key' && (method === 'POST' || method === 'GET' || method === 'DELETE')) {
    const user = await userFromAuth(req);
    if (!user) return bad(res, 'Sign in first', 401);
    if (method === 'GET') {
      const row = await db.get('SELECT control_key FROM users WHERE uid = ?', [user.uid]);
      return send(res, 200, { key: (row && row.control_key) || null });
    }
    if (method === 'DELETE') {
      await db.run('UPDATE users SET control_key = NULL WHERE uid = ?', [user.uid]);
      return send(res, 200, { key: null });
    }
    const key = 'k_' + id(18);
    await db.run('UPDATE users SET control_key = ? WHERE uid = ?', [key, user.uid]);
    return send(res, 200, { key });
  }

  // ===== ADMIN =====
  // Round history for the console's Rounds tab. Fetched lazily when the tab opens
  // (NOT on the 2s poll), so it adds nothing to the steady-state request path.
  // Powers per-round Song Reports after the show.
  if (p === '/api/admin/rounds' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId');
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const rounds = await db.all(
      `SELECT r.id, r.idx, r.status, r.song_title, r.song_artist, r.song_note, r.giveaway, r.poll_type,
              r.option_b_title, r.option_b_artist, r.room_average, r.split_a, r.artist_email, r.artist_phone,
              r.play_url, r.artist_note, r.ingest_ref, r.ingest_url, r.scout_drupal_uid,
              (SELECT COUNT(*) FROM votes v WHERE v.round_id = r.id) AS votes,
              -- People, not clicks (uniq_round_report), which is what makes it a usable
              -- threshold for "pull this record".
              (SELECT COUNT(*) FROM round_reports rr WHERE rr.round_id = r.id) AS reports,
              (SELECT COUNT(*) FROM round_reports rr WHERE rr.round_id = r.id AND rr.reason = 'not_playable') AS reports_broken,
              (SELECT COUNT(*) FROM round_comments c WHERE c.round_id = r.id) AS comments,
              (SELECT COUNT(*) FROM round_comments c WHERE c.round_id = r.id AND c.status = 'shared') AS comments_shared,
              (SELECT COUNT(*) FROM round_comments c WHERE c.round_id = r.id AND c.status = 'hidden') AS comments_hidden,
              -- Per-round notice state drives the Rounds-tab 📨 button: whether it reads
              -- "send" or "resend", and whether the last attempt failed (and why).
              (SELECT n.status   FROM artist_notices n WHERE n.round_id = r.id AND n.channel = 'email') AS notice_email_status,
              (SELECT n.sent_at  FROM artist_notices n WHERE n.round_id = r.id AND n.channel = 'email') AS notice_email_at,
              (SELECT n.error    FROM artist_notices n WHERE n.round_id = r.id AND n.channel = 'email') AS notice_email_error,
              (SELECT n.status   FROM artist_notices n WHERE n.round_id = r.id AND n.channel = 'sms')   AS notice_sms_status,
              (SELECT n.sent_at  FROM artist_notices n WHERE n.round_id = r.id AND n.channel = 'sms')   AS notice_sms_at,
              (SELECT n.error    FROM artist_notices n WHERE n.round_id = r.id AND n.channel = 'sms')   AS notice_sms_error
         FROM rounds r WHERE r.session_id = ? ORDER BY r.idx ASC`, [sessionId]);
    // Artist contact is host-facing only (it's how they reach the artist post-show) and
    // this endpoint is already admin/owner-gated — it never reaches a public surface.
    return send(res, 200, { rounds: rounds.map(r => ({
      id: r.id, idx: r.idx, status: r.status, song_title: r.song_title, song_artist: r.song_artist,
      song_note: r.song_note || '', giveaway: r.giveaway || '', poll_type: r.poll_type || 'rating',
      option_b_title: r.option_b_title || null, option_b_artist: r.option_b_artist || null,
      room_average: r.room_average != null ? Number(r.room_average) : null,
      split_a: r.split_a != null ? Number(r.split_a) : null,
      artist_email: r.artist_email || '', artist_phone: r.artist_phone || '',
      // The console's mid-window repair kit: the link to fix, the artist's ask to read, and
      // a deep link back to the submission in Drupal for the non-urgent corrections.
      play_url: r.play_url || '', artist_note: r.artist_note || '',
      ingest_ref: r.ingest_ref || null, ingest_url: r.ingest_url || null,
      // The scout's DRUPAL uid is deliberately not emitted — the console shows who found a
      // record by display name, and that lookup belongs on a profile surface, not here.
      scouted: !!r.scout_drupal_uid,
      votes: Number(r.votes) || 0,
      reports: Number(r.reports) || 0,
      reports_broken: Number(r.reports_broken) || 0,
      comments: Number(r.comments) || 0,
      comments_shared: Number(r.comments_shared) || 0,
      comments_hidden: Number(r.comments_hidden) || 0,
      notice: {
        email: r.notice_email_status
          ? { status: r.notice_email_status, at: r.notice_email_at != null ? Number(r.notice_email_at) : null, error: r.notice_email_error || null }
          : null,
        sms: r.notice_sms_status
          ? { status: r.notice_sms_status, at: r.notice_sms_at != null ? Number(r.notice_sms_at) : null, error: r.notice_sms_error || null }
          : null,
      },
    })),
    // Rides along so the per-round resend dialog can warn that a text will be held,
    // without hardcoding the window in the client or spending a request to ask.
    smsWindow: { open: withinSmsWindow(), from: SMS_WINDOW_START_LABEL, to: SMS_WINDOW_END_LABEL },
    });
  }

  // ----- round comments: the host's moderation queue (admin/owner only) -----
  // The ONLY read path for comment bodies besides the author's own. Comments are 'shared'
  // by default (029) — this queue is where the host REJECTS the occasional bad one, not
  // where they approve the good ones. PII surface matches the public boards exactly —
  // display name, role, city. Never the commenter's email or phone.
  if (p === '/api/admin/comments' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId');
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const rows = await db.all(
      `SELECT c.id, c.round_id, c.body, c.status, c.updated_at,
              p.name AS pname, u.name AS uname, u.primary_category, u.location,
              u.photo_url, COALESCE(u.blocked, 0) AS blocked, v.taste
         FROM round_comments c
         JOIN participants p ON p.id = c.participant_id
         LEFT JOIN users u ON u.uid = p.user_id
         LEFT JOIN votes v ON v.round_id = c.round_id AND v.participant_id = c.participant_id
        WHERE c.session_id = ?
        ORDER BY c.created_at ASC`, [sessionId]);
    return send(res, 200, { comments: rows.map(r => ({
      id: r.id, round_id: r.round_id, body: r.body, status: r.status,
      name: (r.uname || r.pname || 'A&R').toString().trim().slice(0, 40),
      role: r.primary_category || null,
      location: r.location || null,
      photo: r.photo_url || null,
      taste: r.taste != null ? Number(r.taste) : null,
      blocked: !!Number(r.blocked),
      updated_at: Number(r.updated_at),
    })) });
  }

  // Reject one comment, or every comment on a round ("Reject all" / "Restore all").
  // Exactly two states: 'shared' (the default — goes to the artist) and 'hidden' (the
  // host rejected it). 027's 'pending' was retired in 029 — a status that still gates
  // sends but nothing produces reads as "held for review" while meaning "unreachable".
  if (p === '/api/admin/comment' && method === 'POST') {
    const { sessionId, commentId, roundId, status } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    if (!['shared', 'hidden'].includes(status)) return bad(res, 'Bad status');
    let r;
    if (commentId) {
      r = await db.run('UPDATE round_comments SET status = ? WHERE id = ? AND session_id = ?', [status, commentId, sessionId]);
    } else if (roundId) {
      r = await db.run('UPDATE round_comments SET status = ? WHERE round_id = ? AND session_id = ?', [status, roundId, sessionId]);
    } else return bad(res, 'commentId or roundId required');
    return send(res, 200, { ok: true, changed: r.changes || 0 });
  }

  // ===== MASS NOTIFY (admin role only): email/SMS announcement to ALL users =====
  // Chunked-queue pattern (same as recap emails): start builds the queue in two
  // set-based INSERT..SELECTs; the panel then drives small process batches.
  if (p === '/api/admin/notify/audience' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    // email_opt_out (028) is the global kill switch every unsubscribe link sets. Without
    // it here, an A&R who unsubscribed would still be counted — and still be mailed.
    // Both audiences are reported so the composer can show what each choice reaches.
    const count = async (frag) => Number((await db.get(`SELECT COUNT(*) AS c ${frag.sql}`, frag.params)).c) || 0;
    const all = announcementAudience('all'), eng = announcementAudience('engaged');
    return send(res, 200, { email: await count(all.email), sms: await count(all.sms),
      engaged: { email: await count(eng.email), sms: await count(eng.sms) },
      engagedDays: ENGAGED_DAYS, newAccountDays: NEW_ACCOUNT_DAYS });
  }

  // Subscription readout for the Platform panel (028): who would actually receive each
  // topic right now. This is how the operator can see the contact center working before
  // any digest sender exists. A handful of bounded COUNT(*)s, admin-triggered only —
  // never on the boot or poll path.
  if (p === '/api/admin/notify/topics' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const topics = [];
    for (const [key, spec] of Object.entries(NOTIFY_TOPICS)) {
      const counts = {};
      for (const channel of Object.keys(spec.channels)) {
        counts[channel] = { count: await notifyAudienceCount(key, channel), default: !!spec.channels[channel] };
      }
      topics.push({ key, label: spec.label, channels: counts });
    }
    const optedOut = Number((await db.get('SELECT COUNT(*) AS c FROM users WHERE COALESCE(email_opt_out,0) = 1')).c) || 0;
    const explicit = Number((await db.get('SELECT COUNT(DISTINCT uid) AS c FROM notify_prefs')).c) || 0;
    // Boolean only — never the secret itself.
    return send(res, 200, { topics, emailOptedOut: optedOut, withExplicitPrefs: explicit,
      manageLinksConfigured: !!notifyLinkSecret() });
  }
  if (p === '/api/admin/notify/start' && method === 'POST') {
    const admin = await platformAdmin(req);
    if (!admin) return bad(res, 'Admin only', 403);
    const body = await readBody(req);
    const message = (body.message || '').toString().trim().slice(0, NOTIFY_MESSAGE_MAX);
    const subject = (body.subject || '').toString().trim().slice(0, 150);
    const wantEmail = !!body.email, wantSms = !!body.sms;
    // Audience (2026-10-06): 'engaged' (the default — active within ENGAGED_DAYS or new) or
    // 'all'. Everyone is a deliberate choice on the composer, not what a blast does by itself.
    const audience = body.audience === 'all' ? 'all' : 'engaged';
    if (!message) return bad(res, 'Write the message first');
    if (!wantEmail && !wantSms) return bad(res, 'Pick at least one channel');
    if (wantEmail && !subject) return bad(res, 'Email needs a subject');
    const bcId = id(9);
    await db.run('INSERT INTO notify_broadcasts (id, subject, message, channels, created_by, status, created_at) VALUES (?,?,?,?,?,?,?)',
      [bcId, subject || null, message, [wantEmail && 'email', wantSms && 'sms'].filter(Boolean).join('+'), admin.uid, 'sending', now()]);
    const aud = announcementAudience(audience);
    if (wantEmail) await db.run(
      `INSERT INTO notify_recipients (broadcast_id, uid, channel, dest)
         SELECT ?, u.uid, 'email', u.email ${aud.email.sql}`, [bcId, ...aud.email.params]);
    if (wantSms) await db.run(
      `INSERT INTO notify_recipients (broadcast_id, uid, channel, dest)
         SELECT ?, u.uid, 'sms', u.phone ${aud.sms.sql}`, [bcId, ...aud.sms.params]);
    const q = (await db.get("SELECT COUNT(*) AS c FROM notify_recipients WHERE broadcast_id = ? AND status = 'pending'", [bcId])).c;
    return send(res, 200, { broadcastId: bcId, queued: Number(q) || 0 });
  }
  // "Send test to me": the announcement exactly as the audience would get it (tokens filled
  // with the admin's own name and links, their own manage link, the same HTML and the same
  // SMS body) to the LOGGED-IN admin's own email and/or phone. Nothing is queued or logged
  // as a broadcast, nobody else is touched, and the SMS consent gate is not consulted —
  // they asked for it themselves, on their own number. Subject is prefixed [TEST] so a test
  // is never mistaken for the real send in an inbox.
  if (p === '/api/admin/notify/test' && method === 'POST') {
    const admin = await platformAdmin(req);
    if (!admin) return bad(res, 'Admin only', 403);
    const body = await readBody(req);
    const message = (body.message || '').toString().trim().slice(0, NOTIFY_MESSAGE_MAX);
    const subject = (body.subject || '').toString().trim().slice(0, 150);
    const wantEmail = !!body.email, wantSms = !!body.sms;
    if (!message) return bad(res, 'Write the message first');
    if (!wantEmail && !wantSms) return bad(res, 'Pick at least one channel');
    if (wantEmail && !subject) return bad(res, 'Email needs a subject');
    const me = await db.get('SELECT uid, email, phone FROM users WHERE uid = ?', [admin.uid]);
    if (!me) return bad(res, 'Account not found', 404);
    const m = await renderAnnouncement({ subject, message }, me.uid, publicBaseFromReq(req));
    const out = { email: null, sms: null };
    if (wantEmail) {
      if (!me.email) out.email = { ok: false, error: 'No email on your account' };
      else { const r = await sendEmail(me.email, '[TEST] ' + m.subject, m.html, m.text); out.email = { ok: !!r.ok, error: r.error || null, to: maskEmail(me.email) }; }
    }
    if (wantSms) {
      if (!me.phone || String(me.phone).length < 7) out.sms = { ok: false, error: 'No phone number on your account (add one on your profile)' };
      else {
        const r = await sendSms(me.phone, m.sms);
        const seg = smsSegments(m.sms);
        out.sms = { ok: !!r.ok, error: r.error || null, to: maskPhone(me.phone), channel: r.channel || null,
          provider: SMS_PROVIDER, gsm7: seg.encoding === 'gsm7', segments: seg.segments, chars: [...m.sms].length };
      }
    }
    return send(res, 200, out);
  }
  if (p === '/api/admin/notify/process' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const { broadcastId, limit } = await readBody(req);
    const bc = await db.get('SELECT * FROM notify_broadcasts WHERE id = ?', [broadcastId]);
    if (!bc) return bad(res, 'Broadcast not found', 404);
    const n = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 20);
    const batch = await db.all("SELECT * FROM notify_recipients WHERE broadcast_id = ? AND status = 'pending' LIMIT ?", [broadcastId, n]);
    let sentN = 0, failedN = 0;
    const base = publicBaseFromReq(req);
    for (const r of batch) {
      const m = await renderAnnouncement(bc, r.uid, base);
      const out = r.channel === 'email'
        ? await sendEmail(r.dest, m.subject, m.html, m.text, notifySendOpts(base, r.uid, 'announcement'))
        : await sendSms(r.dest, m.sms);
      if (r.channel === 'email') await noteEmailOutcome(r.dest, out);
      if (out.ok) { sentN++; await db.run("UPDATE notify_recipients SET status = 'sent', sent_at = ? WHERE broadcast_id = ? AND uid = ? AND channel = ?", [now(), broadcastId, r.uid, r.channel]); }
      else { failedN++; await db.run("UPDATE notify_recipients SET status = 'failed', error = ? WHERE broadcast_id = ? AND uid = ? AND channel = ?", [(out.error || 'send failed').slice(0, 200), broadcastId, r.uid, r.channel]); }
    }
    const remaining = Number((await db.get("SELECT COUNT(*) AS c FROM notify_recipients WHERE broadcast_id = ? AND status = 'pending'", [broadcastId])).c) || 0;
    if (!remaining) await db.run("UPDATE notify_broadcasts SET status = 'done' WHERE id = ?", [broadcastId]);
    const totals = await db.get("SELECT SUM(CASE WHEN status='sent' THEN 1 ELSE 0 END) AS sent, SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed FROM notify_recipients WHERE broadcast_id = ?", [broadcastId]);
    return send(res, 200, { sent: Number(totals.sent) || 0, failed: Number(totals.failed) || 0, remaining });
  }

  // ===== PLATFORM ANALYTICS (admin role only) — traction/engagement dashboard =====
  // Cross-session engagement + RETENTION over the most recent N shows. This is the one
  // thing the per-session anonymized exports can't answer (their Player-N ids don't span
  // sessions); here we compute retention off the durable users.uid behind each participant.
  // PII-safe by construction: emits only counts/aggregates (+ non-PII room names), never
  // any name/email/phone/uid. Admin-triggered, bounded to the window, off every hot path —
  // NOT on the boot/poll path (the #1 rule). Every query rides an existing index
  // (idx_round_session, idx_votes_round, idx_part_session).
  // ---- Charts: ranked records / A&Rs over a series, date range, or the last N rooms ----
  // Platform-admin only. It spans EVERY room regardless of owner, so it is not a host tool;
  // a per-host flavour would need the scope query filtered by owner_uid first.
  // ?format=csv returns the same rows as a download; ?format=caption returns the IG text.
  if (p === '/api/admin/charts' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const q = chartQuery(url);
    const data = await chartsData(q);
    if (!data) return bad(res, 'Scope not found', 404);
    const format = (url.searchParams.get('format') || 'json').toLowerCase();
    const slug = (data.title + '-' + data.scope.label).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (format === 'csv') {
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${slug}.csv"` });
      return res.end(chartsCsv(data));
    }
    if (format === 'contacts') {
      // A&Rs only — a record has no person behind it to contact.
      if (data.mode !== 'ars') return bad(res, 'The contact export is for the Top A&Rs chart only');
      const csv = chartsContactsCsv(data, await arsContacts(data.rows.map(r => r.id)));
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${slug}-contacts.csv"` });
      return res.end(csv);
    }
    if (format === 'caption') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(chartsCaption(data));
    }
    return send(res, 200, data);
  }

  if (p === '/api/admin/analytics' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const window = Math.max(1, Math.min(52, parseInt(url.searchParams.get('window') || '12', 10) || 12));
    // Recent non-deleted sessions (small table; capped). We keep the most recent `window`
    // that actually ran (>=1 vote), so empty upcoming rooms never pollute the traction view.
    const cand = await db.all(
      'SELECT id, name, created_at, poll_type FROM sessions WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 200', []);
    if (!cand.length) return send(res, 200, { window, generatedAt: Date.now(), shows: [], overview: { shows: 0, uniqueARs: 0, returningARs: 0, returningRate: 0, registrations: 0, totalVotes: 0, avgActivePerShow: 0, activationPct: null, avgDepth: 0, strongReadPct: 0, bullseyePct: 0, creditedReferrals: 0 }, retention: { histogram: [], uniqueARs: 0, returningARs: 0, returningRate: 0 }, accuracy: { bullseye: 0, sharp: 0, close: 0, off: 0, wayoff: 0, total: 0 } });
    const candIds = cand.map(s => s.id);
    const ph = candIds.map(() => '?').join(',');
    // Which candidates have any votes (via the indexed rounds->votes path), newest first.
    const voteCounts = await db.all(
      `SELECT r.session_id AS sid, COUNT(v.id) AS c
         FROM rounds r JOIN votes v ON v.round_id = r.id
        WHERE r.session_id IN (${ph}) GROUP BY r.session_id`, candIds);
    const vcMap = new Map(voteCounts.map(r => [r.sid, Number(r.c) || 0]));
    const winSessions = cand.filter(s => (vcMap.get(s.id) || 0) > 0).slice(0, window);
    if (!winSessions.length) return send(res, 200, { window, generatedAt: Date.now(), shows: [], overview: { shows: 0, uniqueARs: 0, returningARs: 0, returningRate: 0, registrations: 0, totalVotes: 0, avgActivePerShow: 0, activationPct: null, avgDepth: 0, strongReadPct: 0, bullseyePct: 0, creditedReferrals: 0 }, retention: { histogram: [], uniqueARs: 0, returningARs: 0, returningRate: 0 }, accuracy: { bullseye: 0, sharp: 0, close: 0, off: 0, wayoff: 0, total: 0 } });
    const ids = winSessions.map(s => s.id);
    const wph = ids.map(() => '?').join(',');
    // One pass over the window's votes (indexed by round->session): carries the session,
    // the round idx (for the in-show fill curve), the participant (active + retention),
    // and the tier (accuracy). Everything else aggregates from this in JS.
    const voteRows = await db.all(
      `SELECT r.session_id AS sid, r.idx AS idx, v.participant_id AS pid, v.tier AS tier
         FROM votes v JOIN rounds r ON v.round_id = r.id
        WHERE r.session_id IN (${wph})`, ids);
    const partRows = await db.all(
      `SELECT id, session_id, user_id, verified, ref_credited FROM participants WHERE session_id IN (${wph})`, ids);
    const roundRows = await db.all(
      `SELECT session_id AS sid, COUNT(*) AS c FROM rounds
        WHERE session_id IN (${wph}) AND status = 'ratified' GROUP BY session_id`, ids);

    const pidToUser = new Map(partRows.map(p => [p.id, p.user_id || ('anon:' + p.id)]));
    const regBySession = new Map();
    const credBySession = new Map();
    for (const p of partRows) {
      if (p.verified === 1 || p.verified === true) regBySession.set(p.session_id, (regBySession.get(p.session_id) || 0) + 1);
      if (p.ref_credited === 1 || p.ref_credited === true) credBySession.set(p.session_id, (credBySession.get(p.session_id) || 0) + 1);
    }
    const ratifiedBySession = new Map(roundRows.map(r => [r.sid, Number(r.c) || 0]));

    // Per-session accumulation.
    const per = new Map(ids.map(id => [id, { votes: 0, tiers: {}, activePids: new Set(), roundCounts: new Map() }]));
    const TIERS = ['bullseye', 'sharp', 'close', 'off', 'wayoff'];
    const accuracy = { bullseye: 0, sharp: 0, close: 0, off: 0, wayoff: 0, total: 0 };
    const userShows = new Map(); // durable uid -> Set(session ids active in)
    for (const v of voteRows) {
      const s = per.get(v.sid); if (!s) continue;
      s.votes++;
      s.activePids.add(v.pid);
      s.roundCounts.set(v.idx, (s.roundCounts.get(v.idx) || 0) + 1);
      const t = TIERS.includes(v.tier) ? v.tier : null;
      if (t) { s.tiers[t] = (s.tiers[t] || 0) + 1; accuracy[t]++; accuracy.total++; }
      const uid = pidToUser.get(v.pid);
      if (uid) { let set = userShows.get(uid); if (!set) { set = new Set(); userShows.set(uid, set); } set.add(v.sid); }
    }

    const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
    // Build show rows in chronological order (oldest -> newest) so the trend reads left-to-right.
    const shows = winSessions.slice().reverse().map(s => {
      const acc = per.get(s.id);
      const active = acc.activePids.size;
      const ratified = ratifiedBySession.get(s.id) || 0;
      const registered = regBySession.get(s.id) || 0;
      const idxs = [...acc.roundCounts.keys()].sort((a, b) => a - b);
      const counts = idxs.map(i => acc.roundCounts.get(i));
      const third = Math.max(1, Math.floor(idxs.length / 3));
      return {
        name: s.name, date: Number(s.created_at) || null, pollType: s.poll_type === 'binary' ? 'binary' : 'rating',
        registered, active, activationPct: registered ? Math.round(active / registered * 100) : null,
        votes: acc.votes, rounds: ratified,
        avgPerRound: ratified ? Math.round(acc.votes / ratified * 10) / 10 : 0,
        depth: active ? Math.round(acc.votes / active * 10) / 10 : 0,
        firstThird: counts.length ? Math.round(mean(counts.slice(0, third)) * 10) / 10 : 0,
        lastThird: counts.length ? Math.round(mean(counts.slice(-third)) * 10) / 10 : 0,
        creditedReferrals: credBySession.get(s.id) || 0,
        tiers: TIERS.reduce((o, t) => (o[t] = acc.tiers[t] || 0, o), {}),
      };
    });

    // Retention: how many of the window's shows each durable A&R was active in.
    const showCounts = [...userShows.values()].map(set => set.size);
    const uniqueARs = showCounts.length;
    const returningARs = showCounts.filter(n => n >= 2).length;
    const maxK = shows.length;
    const histogram = [];
    for (let k = 1; k <= maxK; k++) histogram.push({ shows: k, count: showCounts.filter(n => n === k).length });

    const totalVotes = shows.reduce((a, s) => a + s.votes, 0);
    const totalActive = shows.reduce((a, s) => a + s.active, 0);
    const totalReg = shows.reduce((a, s) => a + s.registered, 0);
    const overview = {
      shows: shows.length,
      uniqueARs, returningARs,
      returningRate: uniqueARs ? Math.round(returningARs / uniqueARs * 100) : 0,
      registrations: totalReg,
      totalVotes,
      avgActivePerShow: shows.length ? Math.round(totalActive / shows.length * 10) / 10 : 0,
      activationPct: totalReg ? Math.round(totalActive / totalReg * 100) : null,
      avgDepth: totalActive ? Math.round(totalVotes / totalActive * 10) / 10 : 0,
      strongReadPct: accuracy.total ? Math.round((accuracy.bullseye + accuracy.sharp) / accuracy.total * 100) : 0,
      bullseyePct: accuracy.total ? Math.round(accuracy.bullseye / accuracy.total * 100) : 0,
      creditedReferrals: shows.reduce((a, s) => a + s.creditedReferrals, 0),
    };
    return send(res, 200, { window, generatedAt: Date.now(), shows, overview, retention: { histogram, uniqueARs, returningARs, returningRate: overview.returningRate }, accuracy });
  }

  // ===== PLATFORM CONTROL PANEL (admin role only) =====
  // Everything platform-scoped in one payload: the banner library + system settings.
  if (p === '/api/admin/platform' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const banners = await db.all('SELECT id, session_id, label, link_url, created_at FROM banners ORDER BY created_at DESC', []);
    const globalBannerId = (await db.get("SELECT v FROM settings WHERE k = 'global_banner_id'"))?.v || null;
    const houseSubmitUrl = (await db.get("SELECT v FROM settings WHERE k = 'house_submit_url'"))?.v || null;
    return send(res, 200, {
      banners: banners.map(b => ({ id: b.id, label: b.label || null, link: b.link_url || null,
        scope: b.session_id ? 'room' : 'global', roomId: b.session_id || null,
        isGlobalDefault: b.id === globalBannerId })),
      settings: { houseSubmitUrl,
        reviveDeliveryUrl: (await db.get("SELECT v FROM settings WHERE k = 'revive_delivery_url'"))?.v || null,
        reviveZoneLobby: (await db.get("SELECT v FROM settings WHERE k = 'revive_zone_lobby'"))?.v || null,
        reviveZoneGame: (await db.get("SELECT v FROM settings WHERE k = 'revive_zone_game'"))?.v || null,
        asanaProject: (await db.get("SELECT v FROM settings WHERE k = 'asana_project'"))?.v || null,
        asanaLeadsProject: (await db.get("SELECT v FROM settings WHERE k = 'asana_leads_project'"))?.v || null,
        dailyStreamUrl: await dailyStreamUrl() },
      dailySchedule: dailyScheduleView(await dailySchedule()),
      smsProvider: (process.env.SMS_PROVIDER || 'none'),
      // The PAT itself is an env var and never leaves the server — only whether it's set.
      asanaToken: !!process.env.ASANA_TOKEN,
      brevoKey: !!process.env.BREVO_API_KEY,
      cronConfigured: !!process.env.CRON_SECRET,
    });
  }
  // System settings — allowlisted keys only; empty string clears back to the default.
  if (p === '/api/admin/settings' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const body = await readBody(req);
    if ('houseSubmitUrl' in body) {
      const v = cleanUrl(body.houseSubmitUrl);
      if (v) await db.run("INSERT INTO settings (k,v) VALUES ('house_submit_url', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", [v]);
      else await db.run("DELETE FROM settings WHERE k = 'house_submit_url'");
    }
    // Revive ad server: delivery base URL + a zone per placement. Empty clears.
    const setOrClear = async (k, v) => {
      if (v) await db.run(`INSERT INTO settings (k,v) VALUES ('${k}', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, [v]);
      else await db.run(`DELETE FROM settings WHERE k = '${k}'`);
    };
    if ('reviveDeliveryUrl' in body) await setOrClear('revive_delivery_url', cleanUrl(body.reviveDeliveryUrl));
    if ('reviveZoneLobby' in body) await setOrClear('revive_zone_lobby', String(parseInt(body.reviveZoneLobby, 10) || '') || null);
    if ('reviveZoneGame' in body) await setOrClear('revive_zone_game', String(parseInt(body.reviveZoneGame, 10) || '') || null);
    // Asana project gid for the post kit (digits; the PAT itself is ASANA_TOKEN in env).
    // The Livestream Countdown link that rides the artist heads-up, the Track Report email and
    // the A&R results email (a channel's /live link works: it resolves to whichever stream is on).
    if ('dailyStreamUrl' in body) await setOrClear('daily_stream_url', cleanUrl(body.dailyStreamUrl));
    if ('asanaProject' in body) await setOrClear('asana_project', (body.asanaProject || '').toString().trim().replace(/\D/g, '').slice(0, 30) || null);
    // The sales-leads project (040). Clearing it makes the next sync create a fresh one; the
    // remembered field gids go with it because they are read back off the project anyway.
    if ('asanaLeadsProject' in body) {
      const next = (body.asanaLeadsProject || '').toString().trim().replace(/\D/g, '').slice(0, 30) || null;
      const prev = (await db.get("SELECT v FROM settings WHERE k = 'asana_leads_project'"))?.v || null;
      await setOrClear('asana_leads_project', next);
      await db.run("DELETE FROM settings WHERE k = 'asana_leads_fields'");
      // A different project is a fresh start: the ledger describes tasks in the old one.
      if (next !== prev) await db.run('DELETE FROM asana_leads');
    }
    // Brevo list ids (044). Blank = back to the default list. A different list is a fresh start
    // with no clearing needed: the ledger is keyed by list id, so nothing reads as sent there.
    for (const [field, list] of [['brevoListArtists', 'artists'], ['brevoListArs', 'ars']]) {
      if (!(field in body)) continue;
      const k = BREVO_LISTS[list].setting;
      const next = (body[field] || '').toString().trim().replace(/\D/g, '').slice(0, 20) || null;
      await setOrClear(k, next);
    }
    // The ratings a record needs before its score goes on the artist's Brevo contact.
    if ('brevoScoreMinRatings' in body) {
      const n = parseInt(body.brevoScoreMinRatings, 10);
      await setOrClear('brevo_score_min_ratings', Number.isFinite(n) && n >= 1 ? String(Math.min(n, 100000)) : null);
    }
    // A&R Daily schedule. Saved values are validated as a whole; null puts the defaults back.
    // Every drop that has NOT opened is re-stamped to the new window here, because a cold day
    // is nothing but its window — otherwise "the schedule changed" would only be true from
    // the day after tomorrow, and the operator would be looking at a console that disagrees
    // with the settings they just saved.
    let restamped = 0;
    if ('dailySchedule' in body) {
      let parsed;
      try { parsed = parseDailySchedule(body.dailySchedule); } catch (e) { return bad(res, e.message); }
      if (!parsed.cfg) { for (const k of DAILY_SCHEDULE_KEYS) await db.run('DELETE FROM settings WHERE k = ?', [k]); }
      else {
        const c = parsed.cfg;
        await setOrClear('daily_open_min', String(c.openMin));
        await setOrClear('daily_close_min', String(c.closeMin));
        await setOrClear('daily_stream_min', String(c.streamMin));
        await setOrClear('daily_stream_days', String(c.streamDays));
        await setOrClear('daily_results_min', String(c.resultsMin));
        await setOrClear('daily_results_days', String(c.resultsDays));
        await db.run('DELETE FROM settings WHERE k = ?', ['daily_bonus_tiers']);   // retired 2026-10-31
        await setOrClear('daily_artist_delay_min', String(c.artistDelayMin));
        await setOrClear('daily_admin_grace_min', String(c.adminGraceMin));
        await setOrClear('daily_replay_days', String(c.replayDays));
        await setOrClear('daily_live_min', c.liveMin == null ? null : String(c.liveMin));
      }
      _dailySched.at = 0;
      const sched = await dailySchedule();
      const cold = await db.all(
        `SELECT id, drop_day FROM sessions WHERE mode = 'async' AND deleted_at IS NULL
           AND COALESCE(async_state, 'scheduled') = 'scheduled' AND drop_day IS NOT NULL`, []);
      for (const d of cold) {
        const w = dropWindowFor(d.drop_day, sched);
        await db.run('UPDATE sessions SET window_opens_at = ?, window_closes_at = ?, results_at = ?, stream_at = ?, scheduled_at = ? WHERE id = ?',
          [w.opensAt, w.closesAt, w.resultsAt, w.streamAt, w.opensAt, d.id]);
        await db.run('UPDATE rounds SET opens_at = ?, closes_at = ? WHERE session_id = ?', [w.opensAt, w.closesAt, d.id]);
        restamped++;
      }
      // A day that has OPENED but not published follows the new stream and results times
      // too: nothing has been revealed yet, so moving them is safe in both directions (an
      // earlier time simply fires on the next tick). The window itself is history and stays.
      // This is also how a day already in flight when the schedule changes picks it up.
      const sealed = await db.all(
        `SELECT id, drop_day, window_closes_at FROM sessions WHERE mode = 'async' AND deleted_at IS NULL
           AND async_state IN ('open','closing','ratified') AND drop_day IS NOT NULL`, []);
      for (const d of sealed) {
        const closes = Number(d.window_closes_at) || dropWindowFor(d.drop_day, sched).closesAt;
        const a = dropAfterClose(closes, sched);
        await db.run('UPDATE sessions SET results_at = ?, stream_at = ? WHERE id = ?', [a.resultsAt, a.streamAt, d.id]);
        restamped++;
      }
    }
    _reviveCfg.at = 0; // bust the poll-path cache so changes apply within a poll
    return send(res, 200, { ok: true, restamped });
  }

  // Results for ONE past round — powers the Rounds tab's click-to-expand.
  // Host-only; ratified rounds only (live vote direction stays sealed).
  if (p === '/api/admin/round/results' && method === 'GET') {
    const roundId = url.searchParams.get('roundId') || url.searchParams.get('r');
    if (!roundId) return bad(res, 'roundId required');
    const round = await db.get('SELECT * FROM rounds WHERE id = ?', [roundId]);
    if (!round) return bad(res, 'Round not found', 404);
    const session = await canAdminSession(req, round.session_id);
    if (!session) return bad(res, 'Admin auth failed', 401);
    if (round.status !== 'ratified') return bad(res, 'Round isn\u2019t ratified yet');
    const isBinary = (round.poll_type || session.poll_type) === 'binary';
    const rows = isBinary
      ? await db.all(
          `SELECT v.rank, v.pick, v.predict_split, v.err, v.points, v.tier, p.name FROM votes v
           JOIN participants p ON p.id = v.participant_id WHERE v.round_id = ? ORDER BY v.rank ASC`, [round.id])
      : await db.all(
          `SELECT v.rank, v.taste, v.predict, v.err, v.points, v.tier, p.name FROM votes v
           JOIN participants p ON p.id = v.participant_id WHERE v.round_id = ? ORDER BY v.rank ASC`, [round.id]);
    return send(res, 200, {
      poll_type: isBinary ? 'binary' : 'rating',
      round: { id: round.id, idx: round.idx, song_title: round.song_title, song_artist: round.song_artist,
        option_b_title: round.option_b_title || null,
        room_average: round.room_average != null ? Number(round.room_average) : null,
        split_a: round.split_a != null ? Number(round.split_a) : null },
      rows,
    });
  }

  if (p === '/api/admin/state' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId');
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const viewer = await userFromAuth(req); // null for legacy per-session token → treated as non-admin (redacted)
    return send(res, 200, await adminState(session, { viewer }));
  }

  // ----- pull the currently-playing song from a nero.fan live page -----
  // If the session's submission link points at a nero.fan live room, read the
  // now-playing submission from nero's public API and hand it back so the host
  // can one-tap queue it. Their submissionName -> our title, submitterName -> artist.
  if (p === '/api/admin/nero-pull' && method === 'POST') {
    const { sessionId } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const su = session.submit_url || '';
    const m = /nero\.fan\/([^/?#]+)\/live\b/i.exec(su);
    if (!m) return bad(res, 'This room has no nero.fan live link', 400);
    const username = m[1];
    try {
      const resolved = await neroFetch(`https://api.nero.fan/sessions/overlay/resolve/${encodeURIComponent(username)}`);
      const neroSid = resolved && resolved.sessionId;
      if (!neroSid) return bad(res, 'Could not find that nero.fan room', 404);
      const state = await neroFetch(`https://api.nero.fan/sessions/state/${encodeURIComponent(neroSid)}`);
      const cur = state && state.current;
      if (!cur || !cur.submissionName) return send(res, 200, { playing: false });
      return send(res, 200, {
        playing: true,
        title: cur.submissionName || '',
        artist: cur.submitterName || '',
        instagram: (cur.submitterSocials && cur.submitterSocials.instagram) || null,
        note: cur.note || null,
      });
    } catch (e) {
      return bad(res, 'Could not reach nero.fan — try again', 502);
    }
  }

  if (p === '/api/admin/round' && method === 'POST') {
    const body = await readBody(req);
    const session = await canAdminSession(req, body.sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const r = await queueRound(session, body);
    if (!r.ok) return bad(res, r.error, r.status || 400);
    return send(res, 200, r.payload);
  }

  // ---- the staged advance: one action drives the whole show ----
  // Open Round -> Open Voting -> Ratify -> Open Round. The console's big button and the
  // Stream Deck both land here (via /api/control/advance), so they can never disagree.
  // Ratify needs two presses; the first returns confirmNeeded and changes nothing.
  if (p === '/api/admin/advance' && method === 'POST') {
    const { sessionId, minutes } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const out = await advanceRoom(session, { minutes });
    return send(res, out.ok ? 200 : 400, out);
  }

  // What the next Advance press will do, without doing it. Lets the console label its button
  // from the same source of truth the press itself uses.
  if (p === '/api/admin/advance/state' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId');
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const stage = await nextStage(sessionId);
    return send(res, 200, { action: stage.action, label: stage.label,
      round: stage.round ? { id: stage.round.id, idx: stage.round.idx, status: stage.round.status, song_title: stage.round.song_title } : null });
  }

  // Start the clock on a listening round. This is the 'vote' stage of advance, exposed
  // directly so the console can offer it with an explicit duration.
  if (p === '/api/admin/round/start-voting' && method === 'POST') {
    const { sessionId, roundId, minutes } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    if (refuseOnDrop(res, session)) return;
    const round = await db.get('SELECT * FROM rounds WHERE id = ? AND session_id = ?', [roundId, sessionId]);
    if (!round) return bad(res, 'Round not found', 404);
    if (round.status !== 'listening') return bad(res, 'That round is not on deck');
    const dur = clampMinutes(minutes != null ? minutes
      : (session.default_minutes != null ? session.default_minutes : DEFAULT_MINUTES)) * 60 * 1000;
    const closes = now() + dur;
    await db.run("UPDATE rounds SET status = 'voting', closes_at = ? WHERE id = ?", [closes, roundId]);
    await clearAdvanceArm(sessionId);
    await realtime.publish(sessionId, 'round');
    return send(res, 200, { ok: true, closes_at: closes });
  }

  // Send a listening round back to the queue — the host opened the wrong song. Only before
  // voting starts; once a clock has run there are votes to protect.
  if (p === '/api/admin/round/unopen' && method === 'POST') {
    const { sessionId, roundId } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    if (refuseOnDrop(res, session)) return;
    const round = await db.get('SELECT * FROM rounds WHERE id = ? AND session_id = ?', [roundId, sessionId]);
    if (!round) return bad(res, 'Round not found', 404);
    if (round.status !== 'listening') return bad(res, 'Only a round that has not started voting can go back to the queue');
    await db.run("UPDATE rounds SET status = 'pending', idx = 0, opens_at = NULL, closes_at = NULL WHERE id = ?", [roundId]);
    await clearAdvanceArm(sessionId);
    await realtime.publish(sessionId, 'round');
    return send(res, 200, { ok: true });
  }

  // Reorder a queued song up/down, or delete it from the queue.
  if (p === '/api/admin/round/move' && method === 'POST') {
    const { sessionId, roundId, dir } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const q = await queuedRounds(sessionId);
    const i = q.findIndex(r => r.id === roundId);
    if (i < 0) return bad(res, 'Not in queue', 404);
    const j = dir === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= q.length) return send(res, 200, { ok: true }); // already at an end
    await db.tx(async (tx) => {
      await tx.run('UPDATE rounds SET queue_pos = ? WHERE id = ?', [q[j].queue_pos, q[i].id]);
      await tx.run('UPDATE rounds SET queue_pos = ? WHERE id = ?', [q[i].queue_pos, q[j].id]);
    });
    return send(res, 200, { ok: true });
  }

  // Remove a round. Two jobs behind one endpoint:
  //   * a PENDING (queued) song — pull it back off the queue, as always.
  //   * a round that actually STARTED but drew ZERO evaluations — the accident case: the
  //     host leans on Advance and a record gets opened, closed and ratified with nobody
  //     voting. There is no history worth keeping, and it otherwise sits in the round
  //     numbering, the Rounds tab and the artist-notice surfaces forever.
  // A round WITH votes is never deletable here: those points are somebody's score on a
  // cash-prize board, and vaporising them is not an undo. Soft-delete the room instead.
  if (p === '/api/admin/round/delete' && method === 'POST') {
    const { sessionId, roundId } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const round = await db.get('SELECT * FROM rounds WHERE id = ? AND session_id = ?', [roundId, sessionId]);
    if (!round) return bad(res, 'Round not found', 404);
    const votes = Number((await db.get('SELECT COUNT(*) AS c FROM votes WHERE round_id = ?', [roundId])).c) || 0;
    if (round.status !== 'pending' && votes > 0) {
      return bad(res, `This round has ${votes} evaluation${votes === 1 ? '' : 's'} — only a round nobody voted on can be deleted`);
    }
    await db.tx(async (tx) => {
      // A comment needs a locked-in vote, so a zero-vote round shouldn't have any — clear
      // them (and any queued artist notice) anyway so nothing is left orphaned by id.
      await tx.run('DELETE FROM round_comments WHERE round_id = ?', [roundId]);
      await tx.run('DELETE FROM artist_notices WHERE round_id = ?', [roundId]);
      await tx.run('DELETE FROM votes WHERE round_id = ?', [roundId]);
      await tx.run('DELETE FROM rounds WHERE id = ? AND session_id = ?', [roundId, sessionId]);
      // Close the gap in the numbering. idx is assigned at open as (started rounds)+1, so
      // a hole would make the NEXT round reuse a number already on the board.
      if (round.status !== 'pending' && round.idx) {
        await tx.run("UPDATE rounds SET idx = idx - 1 WHERE session_id = ? AND idx > ? AND status IN ('listening','voting','closed','ratified')",
          [sessionId, round.idx]);
      }
      // A DROP numbers its records at insert rather than at open, so pulling one out of a
      // day still being built leaves a hole the operator can see ("Record 1, 2, 4"). Close
      // it too — but only for async, because a live room's pending rounds are an unnumbered
      // queue ordered by queue_pos and renumbering them would mean nothing.
      if (round.status === 'pending' && round.idx && isAsync(session)) {
        await tx.run("UPDATE rounds SET idx = idx - 1, queue_pos = queue_pos - 1 WHERE session_id = ? AND idx > ? AND status = 'pending'",
          [sessionId, round.idx]);
      }
    });
    // An arm pointing at a round that no longer exists must not survive to tally the next one.
    if (session.advance_armed_round === roundId) await clearAdvanceArm(sessionId);
    // Deleting a started round changes what every player is looking at (the live record, or
    // the results screen they're on), so push — a queued removal is host-only.
    if (round.status !== 'pending') await realtime.publish(sessionId, 'round');
    return send(res, 200, { ok: true, status: round.status, idx: round.idx || null });
  }

  if (p === '/api/admin/round/open' && method === 'POST') {
    const { sessionId, roundId, minutes } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    if (refuseOnDrop(res, session)) return;
    const round = await db.get('SELECT * FROM rounds WHERE id = ? AND session_id = ?', [roundId, sessionId]);
    if (!round) return bad(res, 'Round not found', 404);
    // Don't open a new round while another is mid-flight (voting or awaiting tally).
    const inPlay = await db.get("SELECT id FROM rounds WHERE session_id = ? AND status IN ('listening','voting','closed') AND id != ?", [sessionId, roundId]);
    if (inPlay) return bad(res, 'Close and tally the current round first');
    // Assign the real round number now, at open time = number of rounds already started + 1.
    let idx = round.idx;
    if (!idx || round.status === 'pending') {
      const started = (await db.get("SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status IN ('listening','voting','closed','ratified')", [sessionId])).c;
      idx = Number(started) + 1;
    }
    // Voting window in minutes, clamped to 2–60.
    const dur = clampMinutes(minutes != null ? minutes : DEFAULT_MINUTES) * 60 * 1000;
    await db.run("UPDATE rounds SET status = 'voting', idx = ?, opens_at = ?, closes_at = ? WHERE id = ?",
      [idx, now(), now() + dur, roundId]);
    // Opening a round on an 'upcoming' (pre-registration) session takes it live.
    if (session.status === 'upcoming') {
      await db.run("UPDATE sessions SET status = 'live', scheduled_at = COALESCE(scheduled_at, ?) WHERE id = ?", [now(), sessionId]);
    }
    await realtime.publish(sessionId, 'round');
    return send(res, 200, { ok: true });
  }

  if (p === '/api/admin/round/extend' && method === 'POST') {
    const { sessionId, roundId, minutes, seconds } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    if (refuseOnDrop(res, session)) return;
    const round = await db.get('SELECT * FROM rounds WHERE id = ? AND session_id = ?', [roundId, sessionId]);
    if (!round) return bad(res, 'Round not found', 404);
    const add = (minutes != null ? Number(minutes) * 60 : (Number(seconds) || 30)) * 1000;
    const base = Math.max(Number(round.closes_at) || now(), now());
    await db.run("UPDATE rounds SET status = 'voting', closes_at = ? WHERE id = ?", [base + add, roundId]);
    await realtime.publish(sessionId, 'round');
    return send(res, 200, { ok: true });
  }

  if (p === '/api/admin/round/close' && method === 'POST') {
    const { sessionId, roundId } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    if (refuseOnDrop(res, session)) return;
    await db.run("UPDATE rounds SET status = 'closed', closes_at = ? WHERE id = ? AND session_id = ?",
      [now(), roundId, sessionId]);
    await realtime.publish(sessionId, 'round');
    return send(res, 200, { ok: true });
  }

  // Reopen an accidentally-closed round (closed -> voting again). Only works before
  // it's been tallied/ratified. Gives it a fresh voting window.
  if (p === '/api/admin/round/reopen' && method === 'POST') {
    const { sessionId, roundId, minutes } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    if (refuseOnDrop(res, session)) return;
    const round = await db.get('SELECT * FROM rounds WHERE id = ? AND session_id = ?', [roundId, sessionId]);
    if (!round) return bad(res, 'Round not found', 404);
    if (round.status !== 'closed') return bad(res, 'Only a closed (not yet tallied) round can be reopened');
    const inPlay = await db.get("SELECT id FROM rounds WHERE session_id = ? AND status = 'voting' AND id != ?", [sessionId, roundId]);
    if (inPlay) return bad(res, 'Another round is currently open');
    const dur = clampMinutes(minutes != null ? minutes : DEFAULT_MINUTES) * 60 * 1000;
    await db.run("UPDATE rounds SET status = 'voting', closes_at = ? WHERE id = ?", [now() + dur, roundId]);
    await realtime.publish(sessionId, 'round');
    return send(res, 200, { ok: true });
  }

  // Edit a song's details — at ANY status, including ratified. Only DESCRIPTIVE fields are
  // writable here (title/artist/note/giveaway/B-side/contact); votes, room_average, points
  // and tiers are never touched, so editing a tallied round can't move a score or a board.
  // Ratified edits exist for the post-show artist workflow: fix a typo, or add the artist's
  // email/phone retroactively so they can be sent their report card. Cards + reports render
  // live from current data, so an edit is picked up by the next render automatically.
  if (p === '/api/admin/round/edit' && method === 'POST') {
    const { sessionId, roundId, song_title, song_artist, song_note, giveaway, option_b_title, option_b_artist,
      artist_email, artist_phone, play_url, artist_note, amount } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const round = await db.get('SELECT * FROM rounds WHERE id = ? AND session_id = ?', [roundId, sessionId]);
    if (!round) return bad(res, 'Round not found', 404);
    if (song_title !== undefined && !String(song_title).trim()) return bad(res, 'Song title can\'t be empty');
    // play_url joins the DESCRIPTIVE allowlist — this route has never been able to touch
    // votes, points or status and still cannot. It earns its place because of one scenario:
    // a dead link at 12:05 PM is a dead record for the next 21 hours, nobody is watching the
    // way a host watches a live show, and the fix cannot round-trip through a CMS. This is
    // the single most operationally important thing the daily console does.
    if (play_url !== undefined && String(play_url).trim() && !cleanPlayUrl(play_url)) {
      return bad(res, 'That play link needs to be a full http(s) URL');
    }
    const isBinary = (round.poll_type || session.poll_type) === 'binary';
    if (isBinary && option_b_title !== undefined && !String(option_b_title).trim()) return bad(res, 'Song B title can\'t be empty');
    if (artist_email !== undefined && String(artist_email).trim() && !cleanArtistEmail(artist_email)) {
      return bad(res, 'That artist email doesn\'t look like an address');
    }
    // Support level (what the artist paid) joins the descriptive allowlist for the hand-built
    // day and for correcting a push. Dollars in, cents stored; blank clears to "not reported".
    if (amount !== undefined && amount != null && String(amount).trim() !== '' && cleanSupportCents(amount) == null) {
      return bad(res, 'Support needs to be a dollar amount, like 25 or 25.50 (0 for a free submission)');
    }
    // Contact fields are PATCH-style (only written when the caller sends them), so an
    // older client that doesn't know about them can't blank them out.
    await db.run(
      `UPDATE rounds SET song_title = COALESCE(NULLIF(?,''), song_title),
         song_artist = ?, song_note = ?, giveaway = ?,
         option_b_title = CASE WHEN ? = 1 THEN COALESCE(NULLIF(?,''), option_b_title) ELSE option_b_title END,
         option_b_artist = CASE WHEN ? = 1 THEN ? ELSE option_b_artist END,
         artist_email = CASE WHEN ? = 1 THEN ? ELSE artist_email END,
         artist_phone = CASE WHEN ? = 1 THEN ? ELSE artist_phone END,
         play_url = CASE WHEN ? = 1 THEN ? ELSE play_url END,
         artist_note = CASE WHEN ? = 1 THEN ? ELSE artist_note END,
         support_cents = CASE WHEN ? = 1 THEN ? ELSE support_cents END
       WHERE id = ?`,
      [(song_title || '').trim(), (song_artist || '').trim(), (song_note || '').trim(), (giveaway || '').trim(),
       isBinary ? 1 : 0, (option_b_title || '').trim(),
       isBinary ? 1 : 0, (option_b_artist || '').trim(),
       artist_email !== undefined ? 1 : 0, cleanArtistEmail(artist_email),
       artist_phone !== undefined ? 1 : 0, cleanArtistPhone(artist_phone),
       play_url !== undefined ? 1 : 0, cleanPlayUrl(play_url),
       // 500 to match what the ingest already accepts for the same column.
       artist_note !== undefined ? 1 : 0, (artist_note == null ? '' : String(artist_note)).trim().slice(0, 500) || null,
       amount !== undefined ? 1 : 0, cleanSupportCents(amount),
       roundId]
    );
    await realtime.publish(sessionId, 'round');
    return send(res, 200, { ok: true });
  }

  if (p === '/api/admin/round/ratify' && method === 'POST') {
    const { sessionId, roundId } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    if (refuseOnDrop(res, session)) return;
    const round = await db.get('SELECT * FROM rounds WHERE id = ? AND session_id = ?', [roundId, sessionId]);
    if (!round) return bad(res, 'Round not found', 404);
    return send(res, 200, await ratifyAndPublish(round, session));
  }

  if (p === '/api/admin/session/end' && method === 'POST') {
    const { sessionId } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    await db.run("UPDATE sessions SET status = 'completed' WHERE id = ?", [sessionId]);
    // Non-fatal: a bonus hiccup must never block the host ending the show.
    let liveBonusPaid = 0;
    try { liveBonusPaid = await awardLiveCompletion(session); }
    catch (e) { console.error('[live-bonus] award failed:', e.message); }
    await realtime.publish(sessionId, 'status');
    return send(res, 200, { ok: true, liveBonusPaid });
  }

  // Set session lifecycle status: upcoming | live | completed | archived.
  // Used for go-live, complete, archive, and reopen (completed/archived -> live).
  if (p === '/api/admin/session/status' && method === 'POST') {
    const { sessionId, status, notify } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const valid = ['upcoming', 'live', 'completed', 'archived'];
    if (!valid.includes(status)) return bad(res, 'Invalid status');
    // A daily drop's status belongs to the lifecycle (open → live, publish → completed).
    // "Back to upcoming" on an OPEN drop left it async_state='open' but status='upcoming',
    // and every /daily lookup (status='live') fell back to the day before — mid-review
    // (2026-10-25). These are live-show buttons; a drop never takes them.
    if (session.mode === 'async') return send(res, 409, { error: 'A daily drop opens, closes and publishes on its own schedule. Its status cannot be changed here.' });
    const wasLive = session.status === 'live';
    // Going live stamps the actual start time when the host never scheduled one, so
    // every started room carries a real scheduled_at (migration 025 backfilled history;
    // this keeps the guarantee going forward). A pre-set schedule is never overwritten.
    if (status === 'live') {
      await db.run('UPDATE sessions SET status = ?, scheduled_at = COALESCE(scheduled_at, ?) WHERE id = ?', [status, now(), sessionId]);
    } else {
      await db.run('UPDATE sessions SET status = ? WHERE id = ?', [status, sessionId]);
    }
    // Same award as /session/end — this is the other path a show reaches 'completed' by, and
    // one implementation with two callers is the rule everywhere else in this file.
    if (status === 'completed' && wasLive) {
      try { await awardLiveCompletion(session); } catch (e) { console.error('[live-bonus] award failed:', e.message); }
    }
    // On go-live, the host chooses which channels notify registrants (notify:{email,sms,push})
    // from the confirm dialog. No notify object => notify nothing. Idempotent per
    // (session, participant, channel) so a reopen never re-notifies. Non-fatal — a send
    // hiccup must never fail the go-live itself.
    if (status === 'live' && !wasLive && notify) {
      // SMS requires the sms permission (hosts are email-only unless granted); email is always allowed.
      const channels = { email: !!notify.email, push: !!notify.push, sms: !!notify.sms && !blockedByPerm(await userFromAuth(req), 'sms') };
      try { await dispatchGoLiveNotifications(session, publicBaseFromReq(req), channels); }
      catch (e) { console.error(`[NOTIFY] go-live dispatch error: ${e.message}`); }
    }
    await realtime.publish(sessionId, 'status');
    return send(res, 200, { ok: true, status });
  }

  // Soft-delete a session (admin only). The row + all its data are retained; it's just
  // hidden from listings. Restorable by clearing deleted_at. Player links to a deleted
  // session stop working (treated as closed).
  if (p === '/api/admin/session/delete' && method === 'POST') {
    const { sessionId, restore } = await readBody(req);
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const session = await db.get('SELECT id FROM sessions WHERE id = ?', [sessionId]);
    if (!session) return bad(res, 'Room not found', 404);
    if (restore) {
      await db.run('UPDATE sessions SET deleted_at = NULL WHERE id = ?', [sessionId]);
      return send(res, 200, { ok: true, restored: true });
    }
    // Soft-delete. Also clear a 'live' status: a deleted session must never
    // remain live (a deleted+live row is the contradictory state that caused the
    // stuck-live confusion during the outage cleanup). Completed/upcoming are left
    // as-is so a restore returns the session to a sensible status.
    await db.run(
      "UPDATE sessions SET deleted_at = ?, status = CASE WHEN status = 'live' THEN 'completed' ELSE status END WHERE id = ?",
      [now(), sessionId]
    );
    return send(res, 200, { ok: true, deleted: true });
  }

  // Full session detail for the admin Create/Edit form (prefill) + the delete
  // dependents check. "Dependents" = participant-generated data (audit §G): any
  // votes OR any verified participants OR any ratified rounds. Empty rounds with no
  // votes do NOT count — a session clicked together but never played is disposable.
  if (p === '/api/admin/session/get' && method === 'GET') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const sessionId = url.searchParams.get('id') || url.searchParams.get('sessionId');
    const s = await db.get('SELECT * FROM sessions WHERE id = ?', [sessionId]);
    if (!s) return bad(res, 'Room not found', 404);
    const votes = await db.get('SELECT COUNT(*) AS n FROM votes WHERE round_id IN (SELECT id FROM rounds WHERE session_id = ?)', [sessionId]);
    const parts = await db.get('SELECT COUNT(*) AS n FROM participants WHERE session_id = ? AND verified = 1', [sessionId]);
    const rrounds = await db.get("SELECT COUNT(*) AS n FROM rounds WHERE session_id = ? AND status = 'ratified'", [sessionId]);
    const v = Number(votes.n) || 0, pc = Number(parts.n) || 0, rr = Number(rrounds.n) || 0;
    return send(res, 200, {
      session: {
        id: s.id, name: s.name, status: s.status, pollType: s.poll_type,
        defaultMinutes: s.default_minutes, scheduledAt: s.scheduled_at, seriesId: s.series_id || null,
        watchUrl: s.watch_url || null, submitUrl: s.submit_url || null, lobbyMessage: s.lobby_message || null,
        geoMode: s.geo_mode || 'off', geoLat: s.geo_lat, geoLng: s.geo_lng,
        geoRadius: s.geo_radius, geoLabel: s.geo_label || null,
        visibility: s.visibility || 'public', accessCode: s.access_code || null,
        ingestAuto: (s.ingest_auto === 1 || s.ingest_auto === true) ? 1 : 0,
      },
      dependents: { votes: v, participants: pc, ratifiedRounds: rr, hasDependents: (v > 0 || pc > 0 || rr > 0) },
    });
  }

  // Hard cascade-delete (admin). PERMANENT — removes the session and its entire
  // dependent tree. The reversible everyday action is soft-delete (/delete); this is
  // the rare, intentional destroy, gated by exact-name confirmation (audit §G).
  // Transactional: all-or-nothing, so a mid-cascade failure can't manufacture the
  // orphan rows the whole model exists to prevent.
  if (p === '/api/admin/session/purge' && method === 'POST') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const { sessionId, confirmName } = await readBody(req);
    const s = await db.get('SELECT id, name FROM sessions WHERE id = ?', [sessionId]);
    if (!s) return bad(res, 'Room not found', 404);
    if ((confirmName || '') !== s.name) return bad(res, 'Name does not match — type the exact room name to confirm');
    // Delete in FK order: votes/comments/notices -> rounds -> participants -> banners -> otps -> session.
    // Feedback merely references the session (it's general product feedback that happened to
    // be tagged); keep the content but NULL the reference so purge leaves no dangling pointer.
    await db.tx(async (tx) => {
      await tx.run('DELETE FROM votes WHERE round_id IN (SELECT id FROM rounds WHERE session_id = ?)', [sessionId]);
      await tx.run('DELETE FROM round_comments WHERE session_id = ?', [sessionId]);
      // artist_notices hangs off both session and round; it was missed when 026 added it,
      // which left the send queue orphaned after a purge.
      await tx.run('DELETE FROM artist_notices WHERE session_id = ?', [sessionId]);
      await tx.run('DELETE FROM rounds WHERE session_id = ?', [sessionId]);
      await tx.run('DELETE FROM participants WHERE session_id = ?', [sessionId]);
      await tx.run('DELETE FROM banners WHERE session_id = ?', [sessionId]);
      await tx.run('DELETE FROM otps WHERE session_id = ?', [sessionId]);
      await tx.run('UPDATE feedback SET session_id = NULL WHERE session_id = ?', [sessionId]);
      await tx.run('DELETE FROM sessions WHERE id = ?', [sessionId]);
    });
    return send(res, 200, { ok: true, purged: true });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // SERIES LAYER
  // A series is a DISPLAY container that groups tagged sessions into a monthly
  // competition. Membership is the explicit `sessions.series_id` tag — never the
  // dates/target (those are display only). Leaderboard points are LIVE-COMPUTED
  // by summing votes.points across a series' tagged sessions, so the board stays
  // correct through retroactive tagging, re-ratification, and vote corrections.
  // ─────────────────────────────────────────────────────────────────────────

  // Create a series (admin).
  if (p === '/api/admin/series/create' && method === 'POST') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const { title, description, targetSessions, qualifyCount, startDate, endDate, status } = await readBody(req);
    if (!title || !title.trim()) return bad(res, 'Series title required');
    const sid = id(9);
    const st = ['upcoming', 'active', 'closed'].includes(status) ? status : 'upcoming';
    const qc = qualifyCount != null ? Math.min(Math.max(parseInt(qualifyCount, 10) || 8, 1), 100) : 8;
    await db.run(
      'INSERT INTO series (id, title, description, status, target_sessions, qualify_count, start_date, end_date, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [sid, title.trim().slice(0, 120), (description || '').toString().trim().slice(0, 1000) || null, st,
       targetSessions != null ? Number(targetSessions) : null, qc,
       startDate != null ? Number(startDate) : null, endDate != null ? Number(endDate) : null, now()]
    );
    return send(res, 200, { ok: true, seriesId: sid });
  }

  // List all series with a tagged-session count (admin).
  if (p === '/api/admin/series/list' && method === 'GET') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const rows = await db.all(
      `SELECT s.*, (SELECT COUNT(*) FROM sessions ss WHERE ss.series_id = s.id AND ss.deleted_at IS NULL) AS session_count
       FROM series s ORDER BY s.created_at DESC`, []);
    return send(res, 200, { series: rows });
  }

  // Edit a series' display metadata or status (admin). Only provided fields change.
  if (p === '/api/admin/series/edit' && method === 'POST') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const body = await readBody(req);
    const series = await db.get('SELECT id FROM series WHERE id = ?', [body.seriesId]);
    if (!series) return bad(res, 'Series not found', 404);
    const sets = [], vals = [];
    if ('title' in body)          { const t = (body.title || '').toString().trim(); if (!t) return bad(res, 'Series title can\'t be empty'); sets.push('title = ?'); vals.push(t.slice(0, 120)); }
    if ('description' in body)    { sets.push('description = ?'); vals.push((body.description || '').toString().trim().slice(0, 1000) || null); }
    if ('status' in body)         { const st = ['upcoming', 'active', 'closed'].includes(body.status) ? body.status : 'upcoming'; sets.push('status = ?'); vals.push(st); }
    if ('targetSessions' in body) { sets.push('target_sessions = ?'); vals.push(body.targetSessions != null ? Number(body.targetSessions) : null); }
    if ('qualifyCount' in body)   { sets.push('qualify_count = ?'); vals.push(Math.min(Math.max(parseInt(body.qualifyCount, 10) || 8, 1), 100)); }
    if ('startDate' in body)      { sets.push('start_date = ?'); vals.push(body.startDate != null ? Number(body.startDate) : null); }
    if ('endDate' in body)        { sets.push('end_date = ?'); vals.push(body.endDate != null ? Number(body.endDate) : null); }
    if (!sets.length) return bad(res, 'Nothing to update');
    vals.push(body.seriesId);
    await db.run(`UPDATE series SET ${sets.join(', ')} WHERE id = ?`, vals);
    return send(res, 200, { ok: true });
  }

  // Tag (or untag) a session into a series (admin). seriesId null/'' clears the tag.
  if (p === '/api/admin/series/tag' && method === 'POST') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const { sessionId, seriesId } = await readBody(req);
    const session = await db.get('SELECT id FROM sessions WHERE id = ?', [sessionId]);
    if (!session) return bad(res, 'Room not found', 404);
    if (seriesId) {
      const series = await db.get('SELECT id FROM series WHERE id = ?', [seriesId]);
      if (!series) return bad(res, 'Series not found', 404);
    }
    await db.run('UPDATE sessions SET series_id = ? WHERE id = ?', [seriesId || null, sessionId]);
    return send(res, 200, { ok: true, sessionId, seriesId: seriesId || null });
  }

  // Series leaderboard — LIVE-COMPUTED (admin/internal view; full identity).
  // Sums votes.points across the series' tagged (non-deleted) sessions, grouped by
  // the durable user behind each participant. `limit` query param caps the cut.
  if (p === '/api/admin/series/leaderboard' && method === 'GET') {
    const user = await userFromAuth(req);
    if (!user || user.role !== 'admin') return bad(res, 'Admin only', 403);
    const seriesId = url.searchParams.get('seriesId') || url.searchParams.get('id');
    if (!seriesId) return bad(res, 'seriesId required');
    const seriesRow = await db.get('SELECT qualify_count FROM series WHERE id = ?', [seriesId]);
    const qualifyCount = seriesRow ? (seriesRow.qualify_count || 8) : 8;
    // Default to a generous view (50) so the admin sees beyond the cut; the cut
    // line is drawn at qualifyCount. An explicit ?limit= overrides.
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 1), 200);
    const rows = await db.all(
      `SELECT u.uid AS user_id, u.name, u.email, u.profile_complete, u.primary_category, u.location, SUM(t.pts) AS series_points
       FROM (${SERIES_POINTS_SRC}) t
       JOIN users u ON t.puid = u.uid
       WHERE ${activeUserSql('u')}
       GROUP BY u.uid, u.name, u.email, u.profile_complete, u.primary_category, u.location
       ORDER BY series_points DESC, u.name ASC
       LIMIT ?`, [seriesId, seriesId, limit]);
    // Admin sees everyone (incl. incomplete), but the A&R Wars cut only counts qualified
    // (complete) profiles — an incomplete top scorer doesn't take a qualifying slot.
    let q = 0;
    const leaderboard = rows.map((r, i) => {
      const complete = !!r.profile_complete;
      const qualifies = complete && q < qualifyCount;
      if (qualifies) q++;
      return { rank: i + 1, userId: r.user_id, name: r.name, email: r.email, points: Number(r.series_points) || 0,
        profileComplete: complete, category: r.primary_category || null, location: r.location || null, qualifies };
    });
    return send(res, 200, { seriesId, qualifyCount, leaderboard });
  }

  // Public series leaderboard (no auth) — PII-safe: display name + points + rank only.
  // Feeds the public homepage standings. Never emits email/phone.
  if (p === '/api/series/leaderboard' && method === 'GET') {
    const seriesId = url.searchParams.get('seriesId') || url.searchParams.get('id');
    if (!seriesId) return bad(res, 'seriesId required');
    const series = await db.get('SELECT id, title, status FROM series WHERE id = ?', [seriesId]);
    if (!series) return bad(res, 'Series not found', 404);
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '10', 10) || 10, 1), 50);
    // Qualified-only: only complete profiles appear publicly (3.5c gate). Category +
    // location are public by design (they're what makes a leaderboard row "real").
    const rows = await db.all(
      `SELECT u.uid, u.name, u.primary_category, u.location, u.photo_url, SUM(t.pts) AS series_points
       FROM (${SERIES_POINTS_SRC}) t
       JOIN users u ON t.puid = u.uid
       WHERE u.profile_complete = 1 AND ${activeUserSql('u')}
       GROUP BY u.uid, u.name, u.primary_category, u.location, u.photo_url
       ORDER BY series_points DESC, u.name ASC
       LIMIT ?`, [seriesId, seriesId, limit]);
    return send(res, 200, {
      series: { id: series.id, title: series.title, status: series.status },
      leaderboard: rows.map((r, i) => ({ rank: i + 1, id: r.uid, name: dispName(r.name), category: r.primary_category || null, location: r.location || null, photoUrl: r.photo_url || null, points: Number(r.series_points) || 0 })),
    });
  }

  // Public homepage data (no auth). Session-aware: the live session (if any), the next
  // upcoming session, the active series leaderboard, and past winners. PII-safe — first
  // name + points only, never email/phone. One call powers the whole front door.
  if (p === '/api/home' && method === 'GET') {
    const firstName = dispName; // full display name (no first-word splitting)
    // Live session (most recent if more than one is somehow live). Unlisted sessions
    // never surface here — they're reachable only by direct link/QR.
    // `live` means the weekly BROADCAST. A drop is also status='live' for 21 hours a day, so
    // without the mode filter it would win this ORDER BY on any Wednesday it was created
    // after the show — and the live show would silently vanish from the homepage.
    const liveRow = await db.get("SELECT * FROM sessions WHERE status = 'live' AND deleted_at IS NULL AND (mode IS NULL OR mode <> 'async') AND (visibility IS NULL OR visibility != 'unlisted') ORDER BY created_at DESC LIMIT 1", []);
    let live = null;
    if (liveRow) {
      const arCount = (await db.get('SELECT COUNT(*) AS c FROM participants WHERE session_id = ? AND verified = 1', [liveRow.id])).c;
      const round = await activeRound(liveRow.id);
      let nowPlaying = null;
      if (round) nowPlaying = liveRow.poll_type === 'binary'
        ? (round.song_title + ' VS ' + (round.option_b_title || 'B'))
        : (round.song_title + (round.song_artist ? ' — ' + round.song_artist : ''));
      live = { id: liveRow.id, name: liveRow.name, pollType: liveRow.poll_type, watchUrl: liveRow.watch_url || null, submitUrl: liveRow.submit_url || null, arCount: Number(arCount) || 0, nowPlaying };
    }
    // Today's drop — A&R Daily. Its own key, never folded into `live`: the two coexist
    // (a drop is open every day, a show runs on Wednesday) and the homepage renders the drop
    // as the permanent hero with a live show stacking above it. No `nowPlaying` — every
    // record of the day is open at once, so there is no such thing.
    const dropRow = await db.get("SELECT * FROM sessions WHERE mode = 'async' AND status = 'live' AND deleted_at IS NULL AND (visibility IS NULL OR visibility != 'unlisted') ORDER BY window_opens_at DESC LIMIT 1", []);
    let daily = null;
    if (dropRow) {
      const songs = (await db.get("SELECT COUNT(*) AS c FROM rounds WHERE session_id = ? AND status IN ('voting','closed','ratified')", [dropRow.id])).c;
      daily = { id: dropRow.id, name: dropRow.name, day: dropRow.drop_day,
        songs: Number(songs) || 0,                       // VARIABLE — never assume 16
        closesAt: dropRow.window_closes_at == null ? null : Number(dropRow.window_closes_at),
        resultsAt: dropRow.results_at == null ? null : Number(dropRow.results_at),
        submitUrl: dropRow.submit_url || null };
    }
    // Next upcoming session: earliest future start, else most recently created upcoming.
    const nextRow = await db.get("SELECT id, name, scheduled_at, watch_url, submit_url FROM sessions WHERE status = 'upcoming' AND deleted_at IS NULL AND (mode IS NULL OR mode <> 'async') AND (visibility IS NULL OR visibility != 'unlisted') ORDER BY (scheduled_at IS NULL), scheduled_at ASC, created_at DESC LIMIT 1", []);
    const next = nextRow ? { id: nextRow.id, name: nextRow.name, scheduledAt: nextRow.scheduled_at, watchUrl: nextRow.watch_url || null, submitUrl: nextRow.submit_url || null } : null;
    // Active series (else most recent) + its live-computed top 5.
    const serRow = (await db.get("SELECT id, title, status FROM series WHERE status = 'active' ORDER BY created_at DESC LIMIT 1", []))
      || (await db.get("SELECT id, title, status FROM series ORDER BY created_at DESC LIMIT 1", []));
    let series = null;
    if (serRow) {
      series = { id: serRow.id, title: serRow.title, status: serRow.status,
        leaderboard: await homeSeriesBoard(serRow.id) };
    }
    // Past winners — no winner model yet; empty until an A&R Wars close records them.
    // Recent A&Rs (activity ticker) — complete profiles only (they carry the photo/role/
    // location the ticker shows, and it doubles as a "complete to appear" pull). Public-
    // safe: display name + city + role + photo; never email/phone.
    const arRows = await db.all(
      `SELECT uid, name, primary_category, location, photo_url FROM users WHERE profile_complete = 1 AND ${activeUserSql('')} ORDER BY first_seen DESC LIMIT 12`, []);
    const recentARs = arRows.map(u => ({ id: u.uid, name: u.name, category: u.primary_category || null, location: u.location || null, photoUrl: u.photo_url || null }));
    // The "Top talent scouts" board was retired 2026-11-21 with scouting points.
    // House submission link for the homepage's submit section when no room link applies
    // (single source of truth: the platform setting, falling back to the built-in).
    const houseSubmitUrl = (await db.get("SELECT v FROM settings WHERE k = 'house_submit_url'"))?.v || 'https://www.makinitmag.com/review';

    // ---- The front door's proof block ----
    // YESTERDAY's board, deliberately, not the cumulative series board. A stranger reading
    // 12,480 concludes they are three months behind; reading 784 concludes they could have
    // done that. "Everyone starts over at noon" is what turns a hierarchy into an invitation,
    // and it is also just true about the product.
    //
    // Its own key rather than a field on `daily`: `daily` is TODAY's open drop, and the last
    // published day is a different session entirely (on the noon-to-3PM gap, both exist).
    const lastPub = await db.get(
      `SELECT id, drop_day, drop_no FROM sessions WHERE mode = 'async' AND async_state = 'published'
         AND deleted_at IS NULL AND (visibility IS NULL OR visibility != 'unlisted')
       ORDER BY published_at DESC LIMIT 1`, []);
    let yesterday = null;
    if (lastPub) {
      // Same shape cardArsData already ranks by — participants by points within ONE session.
      // Display name, role, city and points only: this is the most public surface there is,
      // and the PII rule keeps email and phone off it.
      // total_points > 0 because a board padded with people who scored nothing is not proof
      // of anything — it just makes a short day look like a big one.
      const rows = await db.all(
        `SELECT p.name AS pname, p.total_points, u.name AS uname, u.primary_category, u.location, u.photo_url
           FROM participants p LEFT JOIN users u ON u.uid = p.user_id
          WHERE p.session_id = ? AND p.verified = 1 AND p.total_points > 0 AND ${activeUserSql('u')}
          ORDER BY p.total_points DESC, p.created_at ASC LIMIT 8`, [lastPub.id]);
      yesterday = {
        day: lastPub.drop_day, dayLabel: dailyDayLabel(lastPub.drop_day, dropNoOf(lastPub)),
        board: rows.map((r, i) => ({
          rank: i + 1, name: dispName(r.uname || r.pname),
          category: r.primary_category || null, location: r.location || null,
          photoUrl: r.photo_url || null, points: Number(r.total_points) || 0,
        })),
      };
    }

    // "On the team." One bounded COUNT, and it is the membership rather than the qualified
    // subset — someone who just joined is on the team before their profile is complete.
    const teamCount = Number((await db.get(`SELECT COUNT(*) AS c FROM users WHERE ${activeUserSql('')}`, [])).c) || 0;

    // ---- Try one right now ----
    // Records that ALREADY RAN, so the average is a settled fact rather than a claim, and a
    // stranger can score themselves against it before signing up. Ratified only: room_average
    // does not exist before ratify, which is exactly what the seal guarantees — so there is
    // no way for this to leak a live day's direction.
    // Bounded: 24 recent rounds, each with one indexed count, then the best few by turnout.
    const tryRows = await db.all(
      `SELECT r.id, r.song_title, r.song_artist, r.room_average,
              (SELECT COUNT(*) FROM votes v WHERE v.round_id = r.id AND v.taste IS NOT NULL) AS voters
         FROM rounds r
        WHERE r.status = 'ratified' AND r.room_average IS NOT NULL
          AND COALESCE(r.poll_type,'rating') <> 'binary'
        ORDER BY r.created_at DESC LIMIT 24`, []);
    // THE ARTIST'S NAME IS NOT EMITTED (operator's call, 2026-09-02). A room average is
    // already public on charts and the Top 8 cards, but those show records that did WELL —
    // this pool is whatever ran most recently, so it puts real names against low scores on
    // the most prominent page the project has. The title alone carries the demo.
    // Dropped at the SOURCE rather than hidden in the markup: this payload is anonymous and
    // CDN-cacheable, so a name merely hidden client-side is still one view-source away.
    const tryIt = tryRows
      .filter(r => Number(r.voters) >= 5)   // "3 A&Rs rated this" is not proof of anything
      .slice(0, 5)
      .map(r => ({ title: r.song_title, avg: Number(r.room_average), voters: Number(r.voters) || 0 }));

    // Everything here is anonymous and cacheable — no per-viewer field on the one endpoint
    // worth putting behind a CDN, which would be a PII/seal leak waiting to happen.
    // "13 records left" is a client-side patch using the viewer's own session token.
    // The daily clock, as labels, so the landing copy never hardcodes a time of day: the
    // schedule is a platform-panel setting (it moved from noon to 3PM on 2026-09-20) and the
    // page must follow it without an edit. Today's window under the CURRENT setting.
    const schedW = dropWindowFor(etDay(), await dailySchedule());
    const schedule = { opensLabel: etClockLabel(schedW.opensAt), closesLabel: etClockLabel(schedW.closesAt),
      streamLabel: etClockLabel(schedW.streamAt), resultsLabel: etClockLabel(schedW.resultsAt) };
    let winners = [];
    try { winners = await tournaments.homeWinners(); } catch (e) { console.error('[home] winners failed:', e.message); }
    return send(res, 200, { live, daily, yesterday, teamCount, tryIt, next, series, winners, recentARs, houseSubmitUrl, schedule });
  }


  // Update event config after creation: watch link, lobby message, sign-up prompt.
  // Each field is optional; only fields present in the body are changed. Send an
  // empty string to clear a field.
  if (p === '/api/admin/session/config' && method === 'POST') {
    const body = await readBody(req);
    const session = await canAdminSession(req, body.sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const sets = [], vals = [];
    if ('name' in body)         { const nm = (body.name || '').toString().trim(); if (!nm) return bad(res, 'Room name can\'t be empty'); sets.push('name = ?'); vals.push(nm.slice(0, 120)); }
    if ('bannerId' in body)     { sets.push('banner_id = ?'); vals.push(body.bannerId || null); }
    if ('defaultMinutes' in body) { sets.push('default_minutes = ?'); vals.push(clampMinutes(body.defaultMinutes)); }
    if ('watchUrl' in body)      { sets.push('watch_url = ?');     vals.push(cleanUrl(body.watchUrl)); }
    if ('submitUrl' in body)     { sets.push('submit_url = ?');    vals.push(cleanUrl(body.submitUrl)); }
    if ('lobbyMessage' in body)  { sets.push('lobby_message = ?'); vals.push((body.lobbyMessage || '').toString().trim().slice(0, 500) || null); }
    // Geo: enforcement mode is independent of the venue pin (set venue early, enforce later).
    if ('geoMode' in body) {
      const m = ['off', 'optional', 'required'].includes(body.geoMode) ? body.geoMode : 'off';
      sets.push('geo_mode = ?'); vals.push(m);
    }
    if ('geoLat' in body && 'geoLng' in body) {
      const la = Number(body.geoLat), ln = Number(body.geoLng);
      if (Number.isFinite(la) && Number.isFinite(ln) && Math.abs(la) <= 90 && Math.abs(ln) <= 180) {
        sets.push('geo_lat = ?'); vals.push(la);
        sets.push('geo_lng = ?'); vals.push(ln);
      } else return bad(res, 'Invalid venue coordinates');
    }
    if ('geoRadius' in body) {
      const r = Math.round(Number(body.geoRadius));
      sets.push('geo_radius = ?'); vals.push(Number.isFinite(r) && r > 0 ? Math.min(5000, Math.max(25, r)) : DEFAULT_GEO_RADIUS);
    }
    if ('geoLabel' in body) { sets.push('geo_label = ?'); vals.push((body.geoLabel || '').toString().trim().slice(0, 200) || null); }
    // Scheduled start: epoch ms, or empty to clear (countdown shows while Upcoming).
    if ('scheduledAt' in body) {
      const t = Number(body.scheduledAt);
      sets.push('scheduled_at = ?'); vals.push(Number.isFinite(t) && t > 0 ? t : null);
    }
    // Invite-only controls: unlisted visibility + optional join access code.
    if ('visibility' in body) {
      const v = body.visibility === 'unlisted' ? 'unlisted' : 'public';
      sets.push('visibility = ?'); vals.push(v);
    }
    if ('accessCode' in body) {
      const c = (body.accessCode || '').toString().trim().toUpperCase().slice(0, 24);
      sets.push('access_code = ?'); vals.push(c || null);
    }
    // Review-site submission delivery: 0 = stage behind the pull button, 1 = auto-fill the
    // queue form the moment a push lands. Platform-admin only, matching the pull itself —
    // the staged payload carries the artist's email/phone, so a plain host must not be able
    // to arm a mode that streams it into their console.
    if ('ingestAuto' in body) {
      const on = body.ingestAuto === 1 || body.ingestAuto === true || body.ingestAuto === '1';
      if (on && !(await platformAdmin(req))) return bad(res, 'Admin only', 403);
      sets.push('ingest_auto = ?'); vals.push(on ? 1 : 0);
    }
    if (!sets.length) return bad(res, 'Nothing to update');
    vals.push(body.sessionId);
    await db.run(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`, vals);
    return send(res, 200, { ok: true });
  }

  // Geocode an address -> lat/lng for the venue pin. Host-only. Uses OpenStreetMap
  // Nominatim (no API key). Network failures degrade gracefully — the host can always
  // enter coordinates manually or use device location instead.
  if (p === '/api/admin/session/geocode' && method === 'POST') {
    const { sessionId, address } = await readBody(req);
    // Either an admin of the given session, OR any logged-in host (for pre-creation lookup).
    let authed = false;
    if (sessionId) { authed = !!(await canAdminSession(req, sessionId)); }
    else { authed = !!(await userFromAuth(req)); }
    if (!authed) return bad(res, 'Auth failed', 401);
    const q = (address || '').toString().trim();
    if (!q) return bad(res, 'Enter an address');
    try {
      const u = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(q);
      const r = await fetch(u, { headers: { 'User-Agent': 'TheA&RRoom/1.0 (event check-in)' } });
      if (!r.ok) return bad(res, 'Geocoding service unavailable — enter coordinates manually', 502);
      const arr = await r.json();
      if (!arr || !arr.length) return bad(res, 'No match for that address — try a more specific one', 404);
      const hit = arr[0];
      return send(res, 200, { lat: Number(hit.lat), lng: Number(hit.lon), label: hit.display_name });
    } catch (e) {
      return bad(res, 'Geocoding failed — enter coordinates manually', 502);
    }
  }

  // City autocomplete for the profile Location field (player-auth). Returns "City, ST"
  // suggestions via OpenStreetMap, so locations standardize (which sharpens the admin
  // Location filter). Degrades to [] on any error — the field still accepts free text.
  if (p === '/api/geo/cities' && method === 'GET') {
    if (!(await resolveUserId(req))) return bad(res, 'Not authenticated', 401);
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 2) return send(res, 200, { cities: [] });
    try {
      const u = 'https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=8&featuretype=city&q=' + encodeURIComponent(q);
      const r = await fetch(u, { headers: { 'User-Agent': 'TheA&RRoom/1.0 (profile city)' } });
      if (!r.ok) return send(res, 200, { cities: [] });
      const arr = await r.json();
      const seen = new Set(), cities = [];
      for (const hit of (arr || [])) {
        const a = hit.address || {};
        const city = a.city || a.town || a.village || a.hamlet || a.municipality;
        const region = a.state || a.region || a.country;
        if (!city || !region) continue;
        const label = `${city}, ${stateAbbr(region) || region}`;
        if (seen.has(label)) continue;
        seen.add(label); cities.push(label);
        if (cities.length >= 5) break;
      }
      return send(res, 200, { cities });
    } catch (e) { return send(res, 200, { cities: [] }); }
  }

  // Live broadcast: push a message to every player in the session, or clear it.
  // The message + timestamp ride along in player state; the client shows it once
  // per (broadcast_at) value, so re-sending the same text re-pops it.
  if (p === '/api/admin/session/broadcast' && method === 'POST') {
    const { sessionId, text, clear, overlay } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    if (blockedByPerm(await userFromAuth(req), 'broadcast')) return bad(res, 'Broadcast is not enabled for this account', 403);
    if (clear) {
      await db.run('UPDATE sessions SET broadcast_text = NULL, broadcast_at = NULL, broadcast_overlay = FALSE WHERE id = ?', [sessionId]);
      await realtime.publish(sessionId, 'broadcast');
      return send(res, 200, { ok: true, cleared: true });
    }
    const msg = (text || '').toString().trim().slice(0, 500);
    if (!msg) return bad(res, 'Broadcast message is empty');
    await db.run('UPDATE sessions SET broadcast_text = ?, broadcast_at = ?, broadcast_overlay = ? WHERE id = ?', [msg, now(), overlay ? 1 : 0, sessionId]);
    await realtime.publish(sessionId, 'broadcast');
    return send(res, 200, { ok: true, at: now() });
  }

  // ===== ADS / BANNERS =====
  // Upload a banner image (sent as a base64 data URI from the browser).
  // scope: 'global' | 'session'. Optional link_url (opens in new tab on tap).
  if (p === '/api/admin/banner/upload' && method === 'POST') {
    const body = await readBody(req);
    if (body.__tooBig) return bad(res, 'Image too large — keep banners under ~500KB', 413);
    const { sessionId, scope, image_data, link_url, label } = body;
    // Room context OR platform admin (control panel uploads are global by definition).
    const session = sessionId ? await canAdminSession(req, sessionId) : null;
    if (!session && !(await platformAdmin(req))) return bad(res, 'Admin auth failed', 401);
    if (blockedByPerm(await userFromAuth(req), 'ads')) return bad(res, 'Ads are not enabled for this account', 403);
    if (!image_data || !/^data:image\/(png|jpeg|jpg|gif|webp);base64,/.test(image_data)) {
      return bad(res, 'Provide a PNG, JPG, GIF, or WebP image');
    }
    if (image_data.length > 900000) return bad(res, 'Image too large — keep banners under ~500KB');
    if (link_url && !/^https?:\/\//i.test(link_url)) return bad(res, 'Link must start with http:// or https://');
    const bid = id(9);
    const ownerSession = (scope === 'global' || !sessionId) ? null : sessionId;
    await db.run(
      'INSERT INTO banners (id, session_id, label, image_data, link_url, created_at) VALUES (?,?,?,?,?,?)',
      [bid, ownerSession, (label || '').trim() || null, image_data, (link_url || '').trim() || null, now()]
    );
    return send(res, 200, { bannerId: bid });
  }

  // ---- Shareable report graphics (PNG, 1080×1440). Rendered on demand from live data. ----
  // score = personal (player token); songs/ars/promo = public promo (display name + IG + points,
  // no email/phone). Binary/Versus sessions are excluded from Top 8 Songs.
  // The four referral graphics (/api/card/refer) were retired 2026-11-21 with referral points.

  // ---- The daily grade card (see gradeCardFacts). Three doors, one renderer:
  //   /api/card/grade/<day>/<uid>.png?k=  public, signed — the results email's <img>
  //   /api/me/grade-card                  the A&R's own, logged in or by refer link
  //   /api/me/grade-card/latest           what the account page needs to show it
  // All of them 404 for a day that has not published (the seal) or that the A&R did not play.
  if (p.startsWith('/api/card/grade/') && p.endsWith('.png') && method === 'GET') {
    const parts = p.slice('/api/card/grade/'.length, -'.png'.length).split('/').map(x => decodeURIComponent(x));
    if (parts.length !== 2 || !/^[A-Za-z0-9_-]{4,40}$/.test(parts[0]) || !/^[A-Za-z0-9_-]{6,32}$/.test(parts[1])) return bad(res, 'Not found', 404);
    const [sid, uid] = parts;
    const want = gradeCardSig(sid, uid), k = (url.searchParams.get('k') || '').toString();
    if (!want || k.length !== want.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(want))) return bad(res, 'Not found', 404);
    const u = await db.get(`SELECT ${GRADE_CARD_USER_COLS} FROM users WHERE uid = ?`, [uid]);
    if (userInactive(u)) return bad(res, 'Not found', 404);
    const facts = await gradeCardFacts(sid, uid);
    if (!facts) return bad(res, 'Not found', 404);
    const fmt = url.searchParams.get('fmt') === 'story' ? 'story' : 'feed';
    try {
      const png = await renderGradeCard(u, facts, { style: url.searchParams.get('style'), fmt, width: gradeCardWidth(url.searchParams.get('w')) });
      const head = { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400, s-maxage=604800' };
      if (url.searchParams.get('dl') === '1') head['Content-Disposition'] = `attachment; filename="${gradeCardFilename(facts, fmt)}"`;
      res.writeHead(200, head);
      return res.end(png);
    } catch (e) {
      console.error('[card/grade] render failed:', e.message);
      return bad(res, 'Card render failed', 500);
    }
  }
  if (p === '/api/me/grade-card/latest' && method === 'GET') {
    const uid = await resolveReferUid(req, url);
    if (!uid) return bad(res, 'Not logged in', 401);
    const u = await db.get(`SELECT ${GRADE_CARD_USER_COLS} FROM users WHERE uid = ?`, [uid]);
    if (userInactive(u)) return bad(res, 'Not logged in', 401);
    const facts = await latestGradeCardFacts(uid);
    const st = await standingFacts(uid);
    return send(res, 200, {
      card: facts ? { sessionId: facts.sessionId, dayLabel: facts.dayLabel, grade: facts.grade } : null,
      standing: st ? { grade: st.grade, drops: st.drops } : null,
      style: gradeCardStyleFor(u), picked: GRADE_CARD_STYLES.includes(u.grade_card_style) ? u.grade_card_style : null,
      hasBigPhoto: !!u.photo_large_url,
    });
  }
  if (p === '/api/me/grade-card' && method === 'GET') {
    const uid = await resolveReferUid(req, url);
    if (!uid) return bad(res, 'Not logged in', 401);
    const u = await db.get(`SELECT ${GRADE_CARD_USER_COLS} FROM users WHERE uid = ?`, [uid]);
    if (userInactive(u)) return bad(res, 'Not logged in', 401);
    const sid = (url.searchParams.get('s') || '').toString();
    const facts = url.searchParams.get('scope') === 'standing' ? await standingFacts(uid)
      : sid ? await gradeCardFacts(sid, uid) : await latestGradeCardFacts(uid);
    if (!facts) return bad(res, 'No grade for that day', 404);
    const fmt = url.searchParams.get('fmt') === 'story' ? 'story' : 'feed';
    try {
      const png = await renderGradeCard(u, facts, { style: url.searchParams.get('style'), fmt, width: gradeCardWidth(url.searchParams.get('w')) });
      const head = { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' };
      if (url.searchParams.get('dl') === '1') head['Content-Disposition'] = `attachment; filename="${gradeCardFilename(facts, fmt)}"`;
      res.writeHead(200, head);
      return res.end(png);
    } catch (e) {
      console.error('[me/grade-card] render failed:', e.message);
      return bad(res, 'Card render failed', 500);
    }
  }
  // The A&R's pick. A WRITE, so a real login only — the refer link is read-only by design.
  if (p === '/api/me/grade-card-style' && method === 'POST') {
    const uid = await resolveUserId(req);
    if (!uid) return bad(res, 'Not logged in', 401);
    const body = await readBody(req);
    const style = (body.style || '').toString();
    if (!GRADE_CARD_STYLES.includes(style)) return bad(res, 'Pick photo or stats');
    await db.run('UPDATE users SET grade_card_style = ? WHERE uid = ?', [style, uid]);
    const u = await db.get(`SELECT ${GRADE_CARD_USER_COLS} FROM users WHERE uid = ?`, [uid]);
    return send(res, 200, { ok: true, picked: style, style: gradeCardStyleFor(u) });
  }

  // /api/card/anr/<uid>.png (the Official A&R Card for Brevo blasts) was retired 2026-11-21:
  // it printed the referral QR codes. It now falls through to the generic card route's 404.

  if (p.startsWith('/api/card/') && method === 'GET') {
    const kind = p.slice('/api/card/'.length);
    const numbers = url.searchParams.get('numbers') === '1';
    const sid = url.searchParams.get('s');
    const seriesId = url.searchParams.get('series');
    const sendPng = (buf, cache) => { res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': cache }); return res.end(buf); };
    try {
      if (kind === 'tournament') return await tournaments.card(req, res, url);
      if (kind === 'promo') {
        return sendPng(await shareCards.renderPng('promo', {}), 'public, max-age=86400');
      }
      if (kind === 'songs') {
        const session = sid ? await db.get('SELECT id, name, poll_type FROM sessions WHERE id = ? AND deleted_at IS NULL', [sid]) : null;
        if (!session) return bad(res, 'Room not found', 404);
        if (session.poll_type === 'binary') return bad(res, 'Top Songs is not available for Versus sessions', 409);
        const list = await cardSongsData(sid);
        if (!list.length) return bad(res, 'No rated songs yet', 404);
        return sendPng(await shareCards.renderPng('songs', { list, session: session.name, showNumbers: numbers }), 'public, max-age=300');
      }
      if (kind === 'ars') {
        let data;
        if (seriesId) {
          const ser = await db.get('SELECT id, title FROM series WHERE id = ?', [seriesId]);
          if (!ser) return bad(res, 'Series not found', 404);
          data = { list: await cardArsData({ seriesId }), scope: ser.title, showNumbers: numbers };
        } else {
          const session = sid ? await db.get('SELECT id, name FROM sessions WHERE id = ? AND deleted_at IS NULL', [sid]) : null;
          if (!session) return bad(res, 'Room not found', 404);
          data = { list: await cardArsData({ sessionId: sid }), session: session.name, showNumbers: numbers };
        }
        if (!data.list.length) return bad(res, 'No ranked A&Rs yet', 404);
        return sendPng(await shareCards.renderPng('ars', data), 'public, max-age=300');
      }
      if (kind === 'score') {
        const participant = await participantFromReq(req);
        if (!participant) return bad(res, 'Not logged in', 401);
        return sendPng(await shareCards.renderPng('score', await cardScoreData(participant)), 'private, max-age=120');
      }
      // Song Report (paid artist tier) — HOST-ONLY: the host generates it and delivers
      // it to the paying artist; there's no in-app paywall. Per ratified rating round.
      // ?r=<roundId>&page=1|2|3 -> one PNG page. Page 3 (segments) needs 8+ votes so
      // small samples never decompose into near-individual scores.
      if (kind === 'song-report') {
        const roundId = url.searchParams.get('r');
        if (!roundId) return bad(res, 'r (roundId) required');
        const round = await db.get('SELECT * FROM rounds WHERE id = ?', [roundId]);
        if (!round) return bad(res, 'Round not found', 404);
        const session = await canAdminSession(req, round.session_id);
        if (!session) return bad(res, 'Host auth required', 401);
        if (session.poll_type === 'binary') return bad(res, 'Track Reports cover rating rounds (Versus reports come later)', 409);
        if (round.status !== 'ratified' || round.room_average == null) return bad(res, 'Ratify the round first — the report reads final scores');
        const d = await songReportData(round, session);
        if (!d) return bad(res, 'No eligible evaluations to report', 404);
        const pages = trackReportPages(d);
        // ?meta=1: the page list (so the console can fetch exactly the pages this record
        // has) plus the derived sentences and the comparison set's quartiles, which is the
        // operator's data for the band-calibration decision (spec §2).
        if (url.searchParams.get('meta')) {
          return send(res, 200, { total: pages.length, kinds: pages.map(p => p.kind), decision: d.band.headline.join(' '),
            band: d.band.key, mean: d.mean, votes: d.votes, quartiles: d.quartiles, steps: d.steps, comments: d.comments.length });
        }
        const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
        if (page > pages.length) return bad(res, `This report has ${pages.length} pages`, 404);
        return sendPng(await shareCards.renderPng('trackPage', pages[page - 1]), 'private, no-store');
      }
      // The A&R Meeting Recap cover (9:16) / thumbnail (16:9) for a daily drop, rendered
      // live off the day's records and board. Platform-admin: it names the day's A&Rs before
      // the stream reveals them, and a drop spans no room owner. ?s=<sessionId>.
      // One results-carousel slide, rendered live: ?s=<sessionId>&set=song|ar&slide=N.
      // Platform-admin: it ranks the day's A&Rs by name, and a drop spans no room owner.
      if (kind === 'results') {
        if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
        const session = sid ? await db.get("SELECT * FROM sessions WHERE id = ? AND mode = 'async' AND deleted_at IS NULL", [sid]) : null;
        if (!session) return bad(res, 'Drop not found', 404);
        const set = url.searchParams.get('set') === 'ar' ? 'ar' : 'song';
        const slide = Math.max(1, parseInt(url.searchParams.get('slide') || '1', 10) || 1);
        const rd = await resultsCarouselData(session, set);
        if (!rd) return bad(res, 'Nothing to show yet', 404);
        const sl = rd.slides.find(x => x.slide === slide);
        if (!sl) return bad(res, `This carousel has ${rd.total} slides`, 404);
        return sendPng(await shareCards.renderPng(rd.card, sl), 'private, no-store');
      }
      // Chart carousel (admin): slide 0 is the cover, 1..N the list pages, N+1 the closing
      // slide. Same query params as /api/admin/charts, plus &per= (rows per page) and &slide=.
      // Rank only for records unless &scores=1 (scores are private to the Track Report); the A&R chart keeps
      // its points or accuracy — that board is public.
      if (kind === 'chart') {
        if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
        const q = chartQuery(url);
        const data = await chartsData(q);
        if (!data) return bad(res, 'Scope not found', 404);
        const slide = Math.max(0, parseInt(url.searchParams.get('slide') || '0', 10) || 0);
        const base = { mode: data.mode, title: data.title, period: data.scope.label, sort: data.sort,
          scores: data.scores, bands: data.bands };
        const pages = Math.ceil(data.rows.length / q.per);
        if (slide === 0) return sendPng(await shareCards.renderPng('chartSlide', { ...base, kind: 'cover', count: data.rows.length }), 'private, no-store');
        if (slide === pages + 1 && pages > 0) return sendPng(await shareCards.renderPng('chartSlide', { ...base, kind: 'team' }), 'private, no-store');
        const chunk = data.rows.slice((slide - 1) * q.per, slide * q.per);
        if (!chunk.length) return bad(res, 'No such slide', 404);
        const p2 = n => String(n).padStart(2, '0');
        const shaped = chunk.map(r => {
          if (data.mode === 'ars') return { rank: p2(r.rank), top: r.rank === 1, line1: r.name, sub: r.location || r.category || '', handle: r.ig || '',
            value: data.sort === 'accuracy' ? chartAcc(r.accuracy) : (r.points || 0).toLocaleString(), unit: data.sort === 'accuracy' ? '%' : 'pts' };
          if (data.mode === 'weekly1s') return { rank: '#1', top: false,
            line1: r.record ? r.record.title : '—',
            sub: r.record ? [r.record.artist, chartDate(r.showAt)].filter(Boolean).join(' · ') : r.room + ' · no record cleared the floor',
            handle: r.record ? r.record.ig || '' : '', value: data.scores && r.record ? r.record.score.toFixed(1) : '' };
          return { rank: p2(r.rank), top: r.rank === 1, line1: r.title, sub: r.artist || '', handle: r.ig || '',
            value: data.scores ? r.score.toFixed(1) : '' };
        });
        const first = chunk[0], last = chunk[chunk.length - 1];
        const span = data.mode === 'weekly1s' ? `${chunk.length} sessions`
          : (first.rank === last.rank ? `#${first.rank}` : `#${Math.min(first.rank, last.rank)}–${Math.max(first.rank, last.rank)}`);
        return sendPng(await shareCards.renderPng('chartSlide', { ...base, kind: 'list', span, rows: shaped }), 'private, no-store');
      }
      return bad(res, 'Unknown card', 404);
    } catch (e) {
      console.error('[card] render failed:', e.message);
      return bad(res, 'Card render failed', 500);
    }
  }

  // ---- /account: the header the account page needs (who you are) plus the current streak.
  // Replaced /api/me/referrals on 2026-11-21, when referral and scouting points were retired:
  // no links lane, no counters, no graphics. Either token, or the signed link.
  if (p === '/api/me/account' && method === 'GET') {
    const uid = await resolveReferUid(req, url);
    if (!uid) return bad(res, 'Not logged in', 401);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const u = await db.get('SELECT uid, name, primary_category, location, photo_url, blocked, deactivated_at, deleted_at FROM users WHERE uid = ?', [uid]);
    if (userInactive(u)) return bad(res, 'Not logged in', 401);
    return send(res, 200, {
      me: { uid: u.uid, name: u.name || null, hasPhoto: !!u.photo_url, photoUrl: u.photo_url || null,
        location: u.location || null, primaryCategory: u.primary_category || null },
      streak: await streakFor(u.uid),
    });
  }
  // ---- /account "My results": the A&R's own results for one week. Same auth as the rest of
  // the account page — either token, or the signed link the results email carries. It reads
  // ONLY the caller's own votes; see arResultsData for the seal.
  if (p === '/api/me/results' && method === 'GET') {
    const uid = await resolveReferUid(req, url);
    if (!uid) return bad(res, 'Not logged in', 401);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const u = await db.get('SELECT uid, blocked, deactivated_at, deleted_at FROM users WHERE uid = ?', [uid]);
    if (userInactive(u)) return bad(res, 'Not logged in', 401);
    return send(res, 200, await arResultsData(uid, url.searchParams.get('week')));
  }
  // QR code as SVG (self-hosted; used by the vertical overlay's "Scan to Win $500" join code).
  if (p === '/api/qr' && method === 'GET') {
    const data = url.searchParams.get('d') || '';
    if (!data) return bad(res, 'missing d', 400);
    try {
      const QRCode = require('qrcode');
      const svg = await QRCode.toString(data.slice(0, 1024), { type: 'svg', margin: 1, color: { dark: '#0c0a15', light: '#ffffff' } });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
      return res.end(svg);
    } catch (e) { console.error('[qr] failed:', e.message); return bad(res, 'qr failed', 500); }
  }

  // ---- Post-session recap email carousel (admin/owner). Renders the shared cards once, then
  // emails each voter their Score Card + the Top 8s + Promo. Processed in chunks off the
  // request path (client loops /process); requires Vercel Blob to host the images. ----
  if (p === '/api/admin/session/recap/status' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId');
    if (!(await canAdminSession(req, sessionId))) return bad(res, 'Not authorized', 403);
    const one = async (sql, args) => (await db.get(sql, args)).c;
    const eligibleSql = `SELECT COUNT(*) AS c FROM participants p WHERE p.session_id = ? AND p.verified = 1 AND p.email IS NOT NULL AND p.email <> '' AND ${activeParticipantSql('p')} AND EXISTS (SELECT 1 FROM votes v WHERE v.participant_id = p.id)`;
    const eligible = await one(eligibleSql, [sessionId]);
    const total = await one('SELECT COUNT(*) AS c FROM recap_emails WHERE session_id = ?', [sessionId]);
    const sent = await one("SELECT COUNT(*) AS c FROM recap_emails WHERE session_id = ? AND status = 'sent'", [sessionId]);
    const failed = await one("SELECT COUNT(*) AS c FROM recap_emails WHERE session_id = ? AND status = 'failed'", [sessionId]);
    return send(res, 200, { configured: !!process.env.BLOB_READ_WRITE_TOKEN, eligible, total, sent, failed, pending: total - sent - failed });
  }

  // Start (or refresh) a recap job: render + host the shared cards, enqueue eligible voters.
  if (p === '/api/admin/session/recap/start' && method === 'POST') {
    const { sessionId } = await readBody(req);
    if (!(await canAdminSession(req, sessionId))) return bad(res, 'Not authorized', 403);
    if (!process.env.BLOB_READ_WRITE_TOKEN) return bad(res, 'Image hosting not configured (set BLOB_READ_WRITE_TOKEN)', 409);
    const session = await db.get('SELECT id, name, poll_type FROM sessions WHERE id = ? AND deleted_at IS NULL', [sessionId]);
    if (!session) return bad(res, 'Room not found', 404);
    try {
      const arsUrl = await uploadPng(`recap/${sessionId}/ars.png`, await shareCards.renderPng('ars', { list: await cardArsData({ sessionId }), session: session.name }));
      let songsUrl = null;
      if (session.poll_type !== 'binary') {
        const songs = await cardSongsData(sessionId);
        if (songs.length) songsUrl = await uploadPng(`recap/${sessionId}/songs.png`, await shareCards.renderPng('songs', { list: songs, session: session.name }));
      }
      const promoUrl = await uploadPng(`recap/${sessionId}/promo.png`, await shareCards.renderPng('promo', {}));
      await db.run('INSERT INTO recap_jobs (session_id, ars_url, songs_url, promo_url, created_at) VALUES (?,?,?,?,?) ON CONFLICT (session_id) DO UPDATE SET ars_url = excluded.ars_url, songs_url = excluded.songs_url, promo_url = excluded.promo_url',
        [sessionId, arsUrl, songsUrl, promoUrl, now()]);
      const voters = await db.all(`SELECT p.id, p.email FROM participants p WHERE p.session_id = ? AND p.verified = 1 AND p.email IS NOT NULL AND p.email <> '' AND ${activeParticipantSql('p')} AND EXISTS (SELECT 1 FROM votes v WHERE v.participant_id = p.id)`, [sessionId]);
      for (const v of voters) {
        await db.run("INSERT INTO recap_emails (id, session_id, participant_id, email, status, created_at) VALUES (?,?,?,?, 'pending', ?) ON CONFLICT (session_id, participant_id) DO NOTHING", [id(12), sessionId, v.id, v.email, now()]);
      }
      const total = (await db.get('SELECT COUNT(*) AS c FROM recap_emails WHERE session_id = ?', [sessionId])).c;
      const pending = (await db.get("SELECT COUNT(*) AS c FROM recap_emails WHERE session_id = ? AND status = 'pending'", [sessionId])).c;
      return send(res, 200, { ok: true, total, pending });
    } catch (e) {
      console.error('[recap] start failed:', e.message);
      return bad(res, 'Recap setup failed: ' + e.message, 500);
    }
  }

  // Process a chunk of pending recap emails (render+host each score card, send). Idempotent.
  if (p === '/api/admin/session/recap/process' && method === 'POST') {
    const { sessionId, limit } = await readBody(req);
    if (!(await canAdminSession(req, sessionId))) return bad(res, 'Not authorized', 403);
    const job = await db.get('SELECT * FROM recap_jobs WHERE session_id = ?', [sessionId]);
    if (!job) return bad(res, 'No recap job — start it first', 400);
    const session = await db.get('SELECT name FROM sessions WHERE id = ?', [sessionId]);
    const n = Math.min(Math.max(parseInt(limit, 10) || 6, 1), 20);
    const batch = await db.all("SELECT * FROM recap_emails WHERE session_id = ? AND status = 'pending' ORDER BY created_at ASC LIMIT ?", [sessionId, n]);
    let sent = 0, failed = 0;
    for (const row of batch) {
      try {
        const participant = await db.get('SELECT * FROM participants WHERE id = ?', [row.participant_id]);
        const d = await cardScoreData(participant);
        const scoreUrl = await uploadPng(`recap/${sessionId}/score-${row.participant_id}.png`, await shareCards.renderPng('score', d));
        const manage = notifyManageUrl(publicBaseFromReq(req), participant && participant.user_id);
        const html = recapEmailHtml({ name: d.name, sessionName: session.name, rank: d.rank, total: d.total, cards: { score: scoreUrl, songs: job.songs_url, ars: job.ars_url, promo: job.promo_url }, manage });
        const r = await sendEmail(row.email, `Your A&R Room session record — ${session.name}`, html, recapEmailText(d, session.name, manage),
          notifySendOpts(base, row.user_id, 'recap'));
        await noteEmailOutcome(row.email, r);
        if (r.ok) { await db.run("UPDATE recap_emails SET status = 'sent', score_url = ?, sent_at = ?, error = NULL WHERE id = ?", [scoreUrl, now(), row.id]); sent++; }
        else { await db.run("UPDATE recap_emails SET status = 'failed', error = ? WHERE id = ?", [(r.error || 'send failed').slice(0, 300), row.id]); failed++; }
      } catch (e) {
        await db.run("UPDATE recap_emails SET status = 'failed', error = ? WHERE id = ?", [(e.message || 'error').slice(0, 300), row.id]); failed++;
      }
    }
    const remaining = (await db.get("SELECT COUNT(*) AS c FROM recap_emails WHERE session_id = ? AND status = 'pending'", [sessionId])).c;
    return send(res, 200, { ok: true, sent, failed, remaining });
  }

  // ---- Post-show ARTIST NOTICES: every artist whose record was rated gets their full
  // Song Report by email + a heads-up SMS (queued to the 10AM-8PM ET window). Same
  // chunked-queue shape as the recap carousel above — admin-triggered, small batches,
  // never on the boot/request path. ----
  if (p === '/api/admin/session/artist-notices/status' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId');
    if (!(await canAdminSession(req, sessionId))) return bad(res, 'Not authorized', 403);
    const rounds = await db.all(ARTIST_ELIGIBLE_SQL, [sessionId]);
    const withEmail = rounds.filter(r => (r.artist_email || '').trim()).length;
    const withPhone = rounds.filter(r => (r.artist_phone || '').trim()).length;
    const q = await db.all(
      'SELECT channel, status, COUNT(*) AS c FROM artist_notices WHERE session_id = ? GROUP BY channel, status', [sessionId]);
    const tally = (ch, st) => Number((q.find(r => r.channel === ch && r.status === st) || {}).c) || 0;
    // How many A&R comments this batch would carry. Comments ship by DEFAULT (029), so
    // host inaction means they all go out — the count belongs on the send panel, at the
    // moment it's actionable, not only in the Rounds tab where it's easy to never open.
    const cmt = await db.get(
      `SELECT COUNT(*) AS c FROM round_comments rc
         JOIN rounds r ON r.id = rc.round_id
        WHERE rc.session_id = ? AND rc.status = 'shared'
          AND r.status = 'ratified' AND COALESCE(r.poll_type,'rating') <> 'binary'`, [sessionId]);
    return send(res, 200, {
      configured: !!process.env.BLOB_READ_WRITE_TOKEN,
      rounds: rounds.length, withEmail, withPhone, missing: rounds.length - withEmail,
      comments: Number(cmt && cmt.c) || 0,
      smsWindow: { open: withinSmsWindow(), label: nextSmsWindowLabel(),
        from: SMS_WINDOW_START_LABEL, to: SMS_WINDOW_END_LABEL },
      email: { sent: tally('email', 'sent'), failed: tally('email', 'failed'), pending: tally('email', 'pending') },
      sms: { sent: tally('sms', 'sent'), failed: tally('sms', 'failed'), pending: tally('sms', 'pending') },
    });
  }

  // Enqueue one email + one SMS per eligible round that has contact info.
  // The implementation is enqueueArtistNotices() — shared with A&R Daily's publisher, so a
  // drop's artists get exactly the mail a live show's artists get.
  if (p === '/api/admin/session/artist-notices/start' && method === 'POST') {
    const { sessionId } = await readBody(req);
    if (!(await canAdminSession(req, sessionId))) return bad(res, 'Not authorized', 403);
    if (!process.env.BLOB_READ_WRITE_TOKEN) return bad(res, 'Image hosting not configured (set BLOB_READ_WRITE_TOKEN)', 409);
    const q = await enqueueArtistNotices(sessionId);
    return send(res, 200, { ok: true, ...q, smsHolds: !withinSmsWindow() });
  }

  // Process a chunk. Email sends immediately (rendering + hosting the 3 report pages per
  // round). SMS sends ONLY inside the ET window — outside it the rows stay pending and
  // the cron picks them up in the morning.
  if (p === '/api/admin/session/artist-notices/process' && method === 'POST') {
    const { sessionId, limit } = await readBody(req);
    if (!(await canAdminSession(req, sessionId))) return bad(res, 'Not authorized', 403);
    const session = await db.get('SELECT * FROM sessions WHERE id = ? AND deleted_at IS NULL', [sessionId]);
    if (!session) return bad(res, 'Room not found', 404);
    const n = Math.min(Math.max(parseInt(limit, 10) || 4, 1), 10);
    // drainArtistEmail() carries the pending->sending claim this route used to lack.
    const { sent, failed } = await drainArtistEmail({ sessionId, limit: n });
    // SMS: only inside the window. Drained here when the host wraps during the day;
    // otherwise the cron gets them tomorrow morning.
    const smsOut = await drainArtistSms({ sessionId, limit: n });
    const rem = await db.get("SELECT COUNT(*) AS c FROM artist_notices WHERE session_id = ? AND status = 'pending' AND channel = 'email'", [sessionId]);
    const smsRem = await db.get("SELECT COUNT(*) AS c FROM artist_notices WHERE session_id = ? AND status = 'pending' AND channel = 'sms'", [sessionId]);
    return send(res, 200, { ok: true, sent, failed, remaining: Number(rem.c) || 0,
      sms: { ...smsOut, remaining: Number(smsRem.c) || 0, held: !withinSmsWindow() } });
  }

  // Send (or RE-send) the notice for ONE round. The room-wide queue above is deliberately
  // idempotent — `ON CONFLICT DO NOTHING` means a round that already sent can never send
  // again — which is right for "run the batch twice" but leaves the host stuck when a
  // single address had a typo, an inbox bounced, or contact arrived after the batch ran.
  // This is the per-round escape hatch, and the only path that intentionally re-sends.
  //
  // The destination is re-read from the round EVERY time rather than reusing the queued
  // row's snapshot: fixing a wrong address and pressing resend is the whole point, so a
  // stale dest would defeat it. The report itself is re-rendered too, so comments shared
  // since the first send are included.
  if (p === '/api/admin/session/artist-notices/resend' && method === 'POST') {
    const { sessionId, roundId, email: wantEmail, sms: wantSms } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Not authorized', 403);
    if (!roundId) return bad(res, 'roundId required');
    // Eligibility is the same rule the batch uses — a ratified rating round with real
    // evaluations. Checked here rather than trusted from the client so a hand-made request
    // can't mail a report for a Versus round (which has no room average to report).
    const eligible = await db.all(ARTIST_ELIGIBLE_SQL, [sessionId]);
    const round = eligible.find(r => r.id === roundId);
    if (!round) return bad(res, 'That round has no report to send — it needs to be a ratified song round with evaluations', 409);
    const em = (round.artist_email || '').trim(), ph = (round.artist_phone || '').trim();
    if (!wantEmail && !wantSms) return bad(res, 'Pick at least one channel');
    if (wantEmail && !em) return bad(res, 'No artist email on this round — add it with ✎ first', 409);
    if (wantSms && !ph) return bad(res, 'No artist phone on this round — add it with ✎ first', 409);
    if (wantEmail && !process.env.BLOB_READ_WRITE_TOKEN) return bad(res, 'Image hosting not configured (set BLOB_READ_WRITE_TOKEN)', 409);

    // Reset the queue row (or create it) to pending with the CURRENT destination, so the
    // uniq_artist_notice index keeps one row per round per channel and the audit trail
    // shows the address we actually used.
    async function requeue(channel, dest) {
      await db.run(
        `INSERT INTO artist_notices (id, session_id, round_id, channel, dest, status, created_at)
         VALUES (?,?,?,?,?, 'pending', ?)
         ON CONFLICT (round_id, channel) DO UPDATE
           SET dest = excluded.dest, status = 'pending', error = NULL, sent_at = NULL`,
        [id(12), sessionId, roundId, channel, dest, now()]);
    }

    const out = { ok: true, email: null, sms: null };
    if (wantEmail) {
      await requeue('email', em);
      const row = await db.get("SELECT id FROM artist_notices WHERE round_id = ? AND channel = 'email'", [roundId]);
      try {
        const r = await sendArtistReportEmail(round, session, em);
        if (r.ok) {
          await db.run("UPDATE artist_notices SET status = 'sent', report_urls = ?, sent_at = ?, error = NULL WHERE id = ?", [JSON.stringify(r.pages), now(), row.id]);
          out.email = { ok: true, dest: em };
        } else {
          await db.run("UPDATE artist_notices SET status = 'failed', error = ? WHERE id = ?", [(r.error || 'send failed').slice(0, 300), row.id]);
          out.email = { ok: false, error: r.error || 'send failed' };
        }
      } catch (e) {
        await db.run("UPDATE artist_notices SET status = 'failed', error = ? WHERE id = ?", [(e.message || 'error').slice(0, 300), row.id]);
        out.email = { ok: false, error: (e.message || 'error') };
      }
    }
    if (wantSms) {
      await requeue('sms', ph);
      // TCPA quiet hours still apply — a per-round resend is not a reason to text someone
      // at 2AM. Outside the window the row stays pending and the cron sends it at 10AM ET.
      const s = await drainArtistSms({ roundId });
      out.sms = s.held
        ? { ok: true, held: true, label: nextSmsWindowLabel() }
        : { ok: s.sent > 0, held: false, error: s.sent > 0 ? null : 'send failed' };
    }
    return send(res, 200, out);
  }

  // Cron: drain artist SMS queued overnight, across ALL sessions, once the ET window
  // opens. Vercel Cron hits this on a schedule; CRON_SECRET-gated (Vercel sends it as a
  // Bearer token). A no-op outside the window — safe to call as often as you like.
  // Bounded (LIMIT) and index-backed (idx_artist_notice_pending): never a table scan.
  if (p === '/api/cron/artist-sms' && (method === 'GET' || method === 'POST')) {
    const secret = process.env.CRON_SECRET || '';
    if (!secret) return bad(res, 'Cron not configured (set CRON_SECRET)', 503);
    const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      || url.searchParams.get('token') || '';
    const ok = given.length === secret.length && given.length > 0
      && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret));
    if (!ok) return bad(res, 'Bad token', 401);
    if (!withinSmsWindow()) return send(res, 200, { ok: true, skipped: 'outside the ET send window', etHour: etHour() });
    const out = await drainArtistSms({ limit: 25 });
    const charts = await drainChartNotices({ limit: 25 });
    const rem = await db.get("SELECT COUNT(*) AS c FROM artist_notices WHERE status = 'pending' AND channel = 'sms'");
    return send(res, 200, { ok: true, ...out, charts, remaining: Number(rem.c) || 0 });
  }

  // ---- A&R Daily lifecycle: open at noon, close + tally at noon next day, publish at 3PM ----
  // Its OWN path, deliberately not folded into /api/cron/artist-sms: that handler returns
  // early whenever withinSmsWindow() is false, which would silently skip the drop lifecycle
  // for 11.5 hours a day — including the noon close.
  if (p === '/api/cron/daily' && (method === 'GET' || method === 'POST')) {
    const secret = process.env.CRON_SECRET || '';
    if (!secret) return bad(res, 'Cron not configured (set CRON_SECRET)', 503);
    const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      || url.searchParams.get('token') || '';
    const okTok = given.length === secret.length && given.length > 0
      && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret));
    if (!okTok) return bad(res, 'Bad token', 401);
    return send(res, 200, { ok: true, ...(await runAsyncDropLifecycle()) });
  }


  // ===== THE LIVE REVEAL (2026-10-29) — the admin rating window's stream overlay =====
  // During the admin rating window the operator rates the just-closed drop live. After each
  // lock-in he presses Show results: the round's average is FINAL at that moment (nobody else
  // can vote past the public close, and his was the last vote), so the server computes the
  // real result — average, his gap, points, a round grade, the day so far — stores it as the
  // overlay state for his account and the OBS browser source (/overlay/daily?k=<control key>)
  // paints it. The Track Report pager works the same way: the state names a round and a page,
  // the overlay fetches that page through the control key.
  //
  // Admin-only, after the public close only, own vote only. The overlay reads through the
  // host's control key (round control's existing secret) — never an admin token in an OBS
  // field. The state lives in `settings` (k = daily_overlay:<uid>): one row per admin, read on
  // a 2s poll from ONE OBS machine, so the cost never scales with viewers.
  if ((p === '/api/admin/daily/reveal' || p === '/api/admin/daily/overlay') && (method === 'POST' || method === 'GET')) {
    // The daily page holds a per-session PLAYER token; the console an account token. Either
    // resolves to the same person, and the role check is on users.role, never on the token.
    const admin = await adminFromAnyToken(req);
    if (!admin) return bad(res, 'Admin auth failed', 401);
    if (method === 'GET') return send(res, 200, { state: await dailyOverlayState(admin.uid), record: await dailyRecordState(admin.uid) });
    const body = await readBody(req);
    const sid = (body.s || body.sessionId || '').toString();
    const session = sid ? await db.get('SELECT * FROM sessions WHERE id = ? AND deleted_at IS NULL', [sid]) : null;
    if (!session || !isAsync(session)) return bad(res, 'Not a daily drop', 404);
    if (now() < Number(session.window_closes_at || 0)) return bad(res, 'The drop is still open to everyone — the reveal waits for the public close');
    const dropLabel = withDropNo(await dailySetDate(session), dropNoOf(session));
    if (p === '/api/admin/daily/reveal') {
      const round = body.roundId ? await db.get('SELECT * FROM rounds WHERE id = ? AND session_id = ?', [body.roundId, session.id]) : null;
      if (!round) return bad(res, 'Round not found', 404);
      const participant = await db.get('SELECT * FROM participants WHERE session_id = ? AND user_id = ? AND verified = 1', [session.id, admin.uid]);
      const demoVotes = participant ? await replayVotesFor(admin.uid, session.id) : {};
      const mine = participant ? (await db.get('SELECT * FROM votes WHERE round_id = ? AND participant_id = ? AND taste IS NOT NULL', [round.id, participant.id])) || demoVotes[round.id] || null : null;
      if (!mine) return bad(res, 'Lock in your own rating first');
      const reveal = await dailyRoundReveal(session, round, participant, mine, demoVotes);
      const total = await dailyDaySoFar(session, participant, demoVotes);
      const state = { view: 'reveal', at: now(), drop: { id: session.id, label: dropLabel }, reveal, total };
      await setDailyOverlayState(admin.uid, state);
      // The strip keeps the outcome after the reveal row drops away: Average and Points for
      // the record it is showing, until the next record.
      const rec = await dailyRecordState(admin.uid);
      if (rec && rec.on && rec.roundId === round.id) {
        await setDailyRecordState(admin.uid, { ...rec, at: now(), stage: 'result', rating: reveal.rated, predict: reveal.predicted,
          result: { avg: reveal.avg, points: reveal.points, tier: reveal.tier } });
      }
      return send(res, 200, { ok: true, state });
    }
    const view = (body.view || '').toString();
    if (!['idle', 'total', 'report', 'record'].includes(view)) return bad(res, 'view must be idle, total, report or record');
    // record: the "now rating" strip. {roundId, position, total} puts a record up; {off:true}
    // takes it down. Separate state from the reveal (see dailyRecordState).
    if (view === 'record') {
      if (body.off) { const st = { on: false, at: now(), drop: { id: session.id, label: dropLabel } }; await setDailyRecordState(admin.uid, st); return send(res, 200, { ok: true, state: st }); }
      // THE LIVE SEQUENCE (2026-11-13, operator: "Rating: 5 shows up on overlay · Prediction: 4.8
      // ... updates live as I move the toggle · Prediction Locked In"). The phone posts the
      // admin's OWN rating and prediction as he sets them (`stage` rating | locked); they ride
      // the strip's state. His own numbers before the lock-in, nothing about the room: the
      // average reaches the strip only through the reveal route below (stage 'result').
      const liveNum = (v, max, dec) => { if (v == null || v === '') return null; const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= max ? (dec ? Math.round(n * 10) / 10 : (Number.isInteger(n) ? n : null)) : null; };
      const live = body.stage != null ? { stage: body.stage === 'locked' ? 'locked' : 'rating', rating: liveNum(body.rating, 9, false), predict: liveNum(body.predict, 9, true) } : null;
      if (live) {
        const prevR = await dailyRecordState(admin.uid);
        if (prevR && prevR.on && prevR.roundId === body.roundId) {
          // Never step back from a result: the lock post and the reveal post race each other.
          if (prevR.stage === 'result') return send(res, 200, { ok: true, state: prevR });
          const st = { ...prevR, at: now(), ...live };
          await setDailyRecordState(admin.uid, st);
          return send(res, 200, { ok: true, state: st });
        }
      }
      const round = body.roundId ? await db.get('SELECT id, song_title, song_artist, artist_instagram FROM rounds WHERE id = ? AND session_id = ?', [body.roundId, session.id]) : null;
      if (!round) return bad(res, 'Round not found', 404);
      const pos = parseInt(body.position, 10), tot = parseInt(body.total, 10);
      const st = { on: true, at: now(), drop: { id: session.id, label: dropLabel }, roundId: round.id,
        title: round.song_title || 'Untitled', artist: round.song_artist || '',
        handle: igClean(round.artist_instagram) ? '@' + igClean(round.artist_instagram) : null,
        position: Number.isInteger(pos) && pos > 0 ? pos : null, total: Number.isInteger(tot) && tot > 0 ? tot : null,
        ...(live || {}) };
      await setDailyRecordState(admin.uid, st);
      return send(res, 200, { ok: true, state: st });
    }
    const prev = await dailyOverlayState(admin.uid);
    if (view === 'idle') { const st = { view: 'idle', at: now(), drop: { id: session.id, label: dropLabel } }; await setDailyOverlayState(admin.uid, st); return send(res, 200, { ok: true, state: st }); }
    const participant = await db.get('SELECT * FROM participants WHERE session_id = ? AND user_id = ? AND verified = 1', [session.id, admin.uid]);
    if (!participant) return bad(res, 'You have not joined this drop');
    if (view === 'total') {
      const st = { view: 'total', at: now(), drop: { id: session.id, label: dropLabel }, total: await dailyDaySoFar(session, participant, await replayVotesFor(admin.uid, session.id)) };
      await setDailyOverlayState(admin.uid, st); return send(res, 200, { ok: true, state: st });
    }
    // report: a round + a page. Only a record the admin has rated (the reveal's rule), and
    // only with votes to report (songReportData is null on an unrated record).
    const round = body.roundId ? await db.get('SELECT * FROM rounds WHERE id = ? AND session_id = ?', [body.roundId, session.id]) : null;
    if (!round) return bad(res, 'Round not found', 404);
    const mine = (await db.get('SELECT id FROM votes WHERE round_id = ? AND participant_id = ? AND taste IS NOT NULL', [round.id, participant.id]))
      || (await replayVotesFor(admin.uid, session.id))[round.id] || null;
    if (!mine) return bad(res, 'Lock in your own rating first');
    const d = await songReportData(round, session);
    if (!d) return bad(res, 'Nothing to report yet');
    const pages = trackReportPages(d);
    const page = Math.max(1, Math.min(pages.length, parseInt(body.page, 10) || 1));
    const st = { view: 'report', at: now(), drop: { id: session.id, label: dropLabel },
      report: { roundId: round.id, page, total: pages.length, kinds: pages.map(x => x.kind),
        labels: pages.map(x => TRACK_PAGE_LABELS[x.kind] || x.kind), title: d.title, artist: d.artist },
      // keep the last reveal and total so the overlay can fall back to them after Close
      ...(prev && prev.reveal ? { reveal: prev.reveal } : {}), ...(prev && prev.total ? { total: prev.total } : {}) };
    await setDailyOverlayState(admin.uid, st);
    return send(res, 200, { ok: true, state: st });
  }

  // Same lifecycle, host-triggered: a manual "run it now" when a cron is late, and the way
  // the suite drives it (e2e.test.js asserts /api/cron/* is 503 with no CRON_SECRET set, so
  // the tests can't go through that door). One implementation, two callers — the advanceRoom
  // discipline.
  if (p === '/api/admin/daily/tick' && method === 'POST') {
    const body = await readBody(req);
    if (!(await platformAdmin(req))) return bad(res, 'Admin auth failed', 401);
    return send(res, 200, { ok: true, ...(await runAsyncDropLifecycle({ ts: body.at })) });
  }

  // Stage a day BY HAND — the same builder Drupal's push uses, behind the admin login
  // instead of a shared secret. It exists because "a missing drop is an incident, not an
  // empty state": if Drupal is down at 11:50 AM, the operator needs a way to put a day up
  // that does not involve waiting for someone else's CMS. It is also the only way to try
  // the whole thing on a deployment where DAILY_INGEST_TOKEN is not set.
  //
  // Platform-admin only, for the same reason /api/ingest/daily has its own secret: the
  // payload carries every artist's contact details, and a drop has no owner_uid.
  if (p === '/api/admin/daily/drop' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    return stageDailyDrop(res, await readBody(req));
  }

  // ---- Build tomorrow's drop a record at a time, the way the live queue is built. ----
  // /daily/drop is a BATCH: it takes an approved set and replaces the day, which is right
  // for a Drupal push and wrong for a person typing records in one by one. This adds ONE,
  // creating the day on the first record so there is no separate "create the day" step.
  //
  // It shares normalizeDropSong and resolveDropSeries with the batch, so a hand-built day
  // cannot end up in a shape the pushed one could not — same required fields, same series
  // rule, same contact handling.
  if (p === '/api/admin/daily/round' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const body = await readBody(req);

    // Which day. An explicit day wins; otherwise carry on with whatever is already being
    // built, and start the next empty day when nothing is.
    let day = (body.day || '').toString().trim();
    if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return bad(res, 'day must be YYYY-MM-DD');
    if (!day) {
      const building = await db.get(
        `SELECT drop_day FROM sessions WHERE mode = 'async' AND deleted_at IS NULL
           AND COALESCE(async_state,'scheduled') = 'scheduled'
         ORDER BY window_opens_at ASC LIMIT 1`, []);
      if (building) day = building.drop_day;
      else {
        const today = etDay();
        const taken = await db.get("SELECT id FROM sessions WHERE drop_day = ? AND deleted_at IS NULL", [today]);
        day = taken ? etNextDay(today) : today;
      }
    }
    const dayTs = etEpoch(day, 12);
    if (dayTs == null || Math.abs(dayTs - now()) > 3 * 86400000) return bad(res, 'day is too far from today');

    const { rec, err } = normalizeDropSong(body, 0);
    if (err) {
      return bad(res, err.field === 'title' ? 'Give the record a title'
        : 'A play link is required — a record nobody can hear is a dead record for the whole window');
    }

    const existing = await db.get('SELECT * FROM sessions WHERE drop_day = ? AND deleted_at IS NULL', [day]);

    // ADDING TO A DAY THAT IS ALREADY OPEN IS REFUSED, and this is the reason: the
    // completion bonus counts against a LIVE denominator, so a record added mid-window
    // silently un-finishes everyone who already completed the day — including people
    // already paid, who would now read 9/10. Deleting a zero-vote record is the supported
    // direction; adding is not.
    if (existing && (existing.async_state || 'scheduled') !== 'scheduled') {
      return send(res, 409, { error: "That day is already open — adding a record now would un-finish every A&R who already completed it. Delete a record instead, or build the next day.",
        sessionId: existing.id, day, state: existing.async_state });
    }

    if (!existing) {
      const ser = await resolveDropSeries(body.seriesId);
      if (ser.error) return bad(res, ser.error, ser.status || 400);
      let out;
      try {
        out = await createAsyncDrop({ day, name: body.name, seriesId: ser.seriesId, songs: [rec],
          opensAt: body.opensAt, closesAt: body.closesAt, resultsAt: body.resultsAt, streamAt: body.streamAt });
      } catch (e) {
        // Two admins starting the same day at once race on uniq_session_drop_day; the loser
        // adopts the winner's day rather than erroring at a person who did nothing wrong.
        if (!/unique|duplicate/i.test(e.message || '')) throw e;
        const won = await db.get('SELECT * FROM sessions WHERE drop_day = ? AND deleted_at IS NULL', [day]);
        if (!won) throw e;
        const r2 = await addDropRound(won, rec);
        return send(res, r2.ok ? 200 : 409, r2);
      }
      return send(res, 200, { ok: true, created: true, sessionId: out.sessionId, day,
        rounds: 1, seriesId: ser.seriesId, opensAt: out.opensAt, closesAt: out.closesAt, resultsAt: out.resultsAt });
    }

    const added = await addDropRound(existing, rec);
    return send(res, added.ok ? 200 : 409, added);
  }

  // ---- Add from Spotify (operator, 2026-12-08): paste track links, get the form filled. ----
  // Reads each link off Spotify's Web API and returns title, artist(s), cover and a clean play
  // link, plus the Instagram handle we used last time for that artist (Spotify has no social
  // links). It FILLS the console's form and adds nothing: "Add to the drop" still decides.
  // Platform-admin only; at most 20 links a press (one Spotify call each, inside a request).
  if (p === '/api/admin/spotify/lookup' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    if (!spotify.configured()) {
      return send(res, 503, { configured: false,
        error: 'Spotify is not set up. Add SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in Vercel (the GoodEar app on developer.spotify.com).' });
    }
    const body = await readBody(req);
    const list = (Array.isArray(body.urls) ? body.urls : String(body.urls || body.url || '').split(/\s+/))
      .map(x => String(x || '').trim()).filter(Boolean);
    if (!list.length) return bad(res, 'Paste a Spotify track link');
    if (list.length > 20) return bad(res, 'At most 20 links at a time');
    const items = [];
    try {
      for (const u of list) {
        const r = await spotify.lookup(u);
        if (r.ok) Object.assign(r, await rememberedInstagram(r.track));
        items.push(r);
      }
    } catch (e) {
      return send(res, e.status || 502, { configured: true, error: e.message });
    }
    return send(res, 200, { configured: true, items });
  }

  // ---- Move a drop that has not opened yet to another day. ----
  // The case this exists for: the review site's noon lock-in is pressed at 12:01, so the
  // push is dated TOMORROW and today has no drop — and nothing on the console could fix it.
  // A drop runs off drop_day and its window (window_opens_at / window_closes_at /
  // results_at); the session-config screen only writes scheduled_at and the name, which a
  // drop never reads, so renaming it or moving its "scheduled start" changed nothing about
  // when the cron would open it. This moves the whole window, and the records with it.
  //
  // Only a COLD day moves. Once a drop is open its deadline has been shown to A&Rs and the
  // completion-bonus tiers are anchored to it — the same reason a re-push cannot replace a
  // started day. A day that already has a drop is refused too (uniq_session_drop_day is the
  // real guard; the pre-check is the readable error).
  //
  // When the new day's noon has already passed, the drop is opened in the same request, so
  // "move it to today" means open now — not on the next five-minute tick. `at` overrides the
  // clock for the suite, exactly as /daily/tick accepts it.
  if (p === '/api/admin/daily/move' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const body = await readBody(req);
    const toDay = (body.toDay || '').toString().trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(toDay)) return bad(res, 'toDay must be YYYY-MM-DD');
    const dayTs = etEpoch(toDay, 12);
    if (dayTs == null || Math.abs(dayTs - now()) > 3 * 86400000) return bad(res, 'toDay is too far from today');

    const fromDay = (body.fromDay || '').toString().trim();
    const session = body.sessionId
      ? await db.get("SELECT * FROM sessions WHERE id = ? AND mode = 'async' AND deleted_at IS NULL", [body.sessionId])
      : (fromDay ? await db.get("SELECT * FROM sessions WHERE mode = 'async' AND drop_day = ? AND deleted_at IS NULL", [fromDay]) : null);
    if (!session) return bad(res, 'No such drop', 404);
    if (session.drop_day === toDay) return send(res, 200, { ok: true, moved: false, opened: false, sessionId: session.id, day: toDay });

    if ((session.async_state || 'scheduled') !== 'scheduled') {
      return send(res, 409, { error: 'That day is already open — its deadline has been shown to A&Rs and cannot move',
        sessionId: session.id, day: session.drop_day, state: session.async_state });
    }
    const voted = (await db.get(
      'SELECT COUNT(*) AS c FROM votes v JOIN rounds r ON r.id = v.round_id WHERE r.session_id = ?', [session.id])).c;
    if (Number(voted) > 0) return send(res, 409, { error: 'That day has been evaluated and cannot move', sessionId: session.id, votes: Number(voted) });
    const taken = await db.get('SELECT id FROM sessions WHERE drop_day = ? AND deleted_at IS NULL', [toDay]);
    if (taken) return send(res, 409, { error: `A drop already exists for ${toDay}`, sessionId: taken.id, day: toDay });

    const win = dropWindowFor(toDay, await dailySchedule());
    // The operator's own name stays; only the untouched default follows the day.
    // An auto-named drop follows its new day (either naming); a hand-named one keeps its name.
    const name = isDefaultDropName(session.name, session.drop_day) ? dailyDropName(toDay) : session.name;
    try {
      await db.tx(async (tx) => {
        // status back to 'upcoming': a cold drop is upcoming by definition, and the open
        // step flips it to live. This undoes a stray "go live" pressed on the live-show side.
        await tx.run(
          `UPDATE sessions SET drop_day = ?, name = ?, window_opens_at = ?, window_closes_at = ?, results_at = ?,
             stream_at = ?, scheduled_at = ?, status = 'upcoming' WHERE id = ?`,
          [toDay, name, win.opensAt, win.closesAt, win.resultsAt, win.streamAt, win.opensAt, session.id]);
        await tx.run('UPDATE rounds SET opens_at = ?, closes_at = ? WHERE session_id = ?', [win.opensAt, win.closesAt, session.id]);
      });
    } catch (e) {
      if (/unique|duplicate/i.test(e.message || '')) return send(res, 409, { error: `A drop already exists for ${toDay}`, day: toDay });
      throw e;
    }

    const at = body.at != null ? Number(body.at) : now();
    let opened = false;
    if (at >= win.opensAt) {
      const fresh = await db.get('SELECT * FROM sessions WHERE id = ?', [session.id]);
      opened = await openAsyncDrop(fresh);
    }
    return send(res, 200, { ok: true, moved: true, opened, sessionId: session.id, day: toDay, from: session.drop_day,
      opensAt: win.opensAt, closesAt: win.closesAt, streamAt: win.streamAt, resultsAt: win.resultsAt,
      opensLabel: etClockLabel(win.opensAt), closesLabel: etWhenLabel(win.closesAt, toDay),
      streamLabel: etWhenLabel(win.streamAt, toDay), resultsLabel: etWhenLabel(win.resultsAt, toDay) });
  }

  // ---- The daily console's one status call. ----
  // Platform-admin only: a drop has no owner_uid (the batch carries 16 artists' contact
  // details, so canAdminSession admits only platform admins), and this readout carries the
  // whole day's operational state.
  //
  // Bounded by the day's size and by a handful of indexed aggregates — nothing here scales
  // with the number of A&Rs beyond one COUNT DISTINCT over the day's votes.
  if (p === '/api/admin/daily/status' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const wantDay = url.searchParams.get('day');
    // The RUNNING day, not merely the latest one. Once the operator starts building
    // tomorrow, tomorrow has the later window_opens_at and would otherwise displace today's
    // open drop on the screen — exactly when they most need to see it.
    const session = wantDay
      ? await db.get("SELECT * FROM sessions WHERE mode = 'async' AND drop_day = ? AND deleted_at IS NULL", [wantDay])
      : (await db.get(`SELECT * FROM sessions WHERE mode = 'async' AND deleted_at IS NULL
                         AND COALESCE(async_state,'scheduled') <> 'scheduled'
                       ORDER BY window_opens_at DESC LIMIT 1`, []))
        || (await db.get(`SELECT * FROM sessions WHERE mode = 'async' AND deleted_at IS NULL
                           ORDER BY window_opens_at ASC LIMIT 1`, []));

    // The day being BUILT, alongside whatever is running. Its own key so the console can
    // show both at once — fixing today's broken link and stacking tomorrow's records are
    // different jobs and the operator does them on the same screen.
    const nextRow = await db.get(
      `SELECT * FROM sessions WHERE mode = 'async' AND deleted_at IS NULL
         AND COALESCE(async_state,'scheduled') = 'scheduled'
       ORDER BY window_opens_at ASC LIMIT 1`, []);
    let building = null;
    if (nextRow) {
      const qr = await db.all(
        `SELECT id, idx, song_title, song_artist, play_url, artist_note, artist_email, artist_phone, support_cents,
                artist_instagram, artist_side, cover_url, is_reference
           FROM rounds WHERE session_id = ? ORDER BY idx ASC`, [nextRow.id]);
      const qTop = topSupportCents(qr);
      building = {
        id: nextRow.id, day: nextRow.drop_day, dayLabel: dailyDayLabel(nextRow.drop_day, dropNoOf(nextRow)),
        opensLabel: etClockLabel(nextRow.window_opens_at),
        series_id: nextRow.series_id || null,
        max: DROP_MAX_SONGS,
        top_support_cents: qTop,
        rounds: qr.map(r => ({ id: r.id, idx: r.idx, song_title: r.song_title,
          song_artist: r.song_artist || '', play_url: r.play_url || '',
          artist_note: r.artist_note || '',
          support_cents: supportCentsOf(r), top_supporter: qTop != null && supportCentsOf(r) === qTop,
          hasEmail: !!(r.artist_email || '').trim(), hasPhone: !!(r.artist_phone || '').trim(),
          instagram: igClean(r.artist_instagram), side: isIndustry(r) ? 'industry' : 'indie',
          cover_url: r.cover_url || null, offCharts: Number(r.is_reference) === 1 })),
      };
    }

    // Every drop the picker can offer. Bounded to a fortnight because this is a "go back and
    // check yesterday's sends" control, not an archive browser — and it must stay a cheap
    // read on a screen the operator refreshes all day.
    const recent = await db.all(
      `SELECT drop_day, drop_no, async_state, window_opens_at FROM sessions
        WHERE mode = 'async' AND deleted_at IS NULL
        ORDER BY window_opens_at DESC LIMIT 14`, []);
    const days = recent.map(r => ({ day: r.drop_day, label: dailyDayLabel(r.drop_day, dropNoOf(r)),
      state: r.async_state || 'scheduled' }));

    // No drop is an INCIDENT, not an empty state — if Drupal has not pushed, the site is
    // back to the exact failure this whole build exists to fix. Say so plainly.
    //
    // An EXPLICITLY PICKED day that no longer exists is a different fact and must not wear
    // the same alarm: nothing is wrong with the show, the operator just chose a day that was
    // deleted or never built. Same shape, honest message.
    if (!session) return send(res, 200, { drop: null, building, days, day: wantDay || null,
      message: wantDay
        ? `No drop for ${etDayLabel(wantDay) || wantDay}. Pick another day.`
        : 'No drop is staged. Nothing for A&Rs to do.' });

    const day = session.drop_day;
    const rounds = await db.all(
      `SELECT r.id, r.idx, r.status, r.song_title, r.song_artist, r.play_url, r.artist_note,
              r.artist_instagram, r.song_note, r.ingest_ref, r.ingest_url, r.room_average, r.artist_email, r.artist_phone, r.support_cents,
              r.hot100, r.artist_side, r.cover_url, r.is_reference,
              (SELECT COUNT(*) FROM votes v WHERE v.round_id = r.id) AS votes,
              (SELECT COUNT(*) FROM round_reports rr WHERE rr.round_id = r.id) AS reports,
              (SELECT COUNT(*) FROM round_comments c WHERE c.round_id = r.id AND c.status = 'shared') AS comments_shared
         FROM rounds r WHERE r.session_id = ? ORDER BY r.idx ASC`, [session.id]);
    const live = rounds.filter(r => ['voting', 'closed', 'ratified'].includes(r.status));
    const topCents = topSupportCents(rounds);
    const arsPlaying = Number((await db.get(
      `SELECT COUNT(DISTINCT v.participant_id) AS c FROM votes v JOIN rounds r ON r.id = v.round_id
        WHERE r.session_id = ?`, [session.id])).c) || 0;
    const finished = Number((await db.get(
      "SELECT COUNT(*) AS c FROM point_events WHERE reason = 'async_complete' AND source_uid LIKE ?",
      [session.id + ':%'])).c) || 0;
    const job = await db.get('SELECT * FROM recap_jobs WHERE session_id = ?', [session.id]);
    const bc = await db.get("SELECT id FROM notify_broadcasts WHERE kind = 'digest_daily' AND ref_id = ?", [session.id]);

    // The four queue tallies, in the SAME {sent, failed, pending} shape
    // artist-notices/status already returns, so the console's panel component is reusable.
    const tallyOf = async (sql, params) => {
      const rows = await db.all(sql, params);
      const g = (st) => Number((rows.find(r => r.status === st) || {}).c) || 0;
      // 'sending' is a claimed row mid-flight; it is still owed, so it counts as pending.
      return { sent: g('sent'), failed: g('failed'), pending: g('pending') + g('sending') };
    };
    const notices = await db.all(
      'SELECT channel, status, COUNT(*) AS c FROM artist_notices WHERE session_id = ? GROUP BY channel, status', [session.id]);
    const chan = (ch) => {
      const g = (st) => Number((notices.find(r => r.channel === ch && r.status === st) || {}).c) || 0;
      return { sent: g('sent'), failed: g('failed'), pending: g('pending') + g('sending') };
    };
    const digest = bc
      ? await tallyOf('SELECT status, COUNT(*) AS c FROM notify_recipients WHERE broadcast_id = ? GROUP BY status', [bc.id])
      : { sent: 0, failed: 0, pending: 0 };

    const artistDelayMin = (await dailySchedule()).artistDelayMin;
    const holdUntil = session.published_at
      ? Number(session.published_at) + artistDelayMin * 60000 : null;
    // Cheap (two small queries, no photo fetch); the seal has lifted only after publish, so
    // before then this is the operator's own preview of what the carousels will say.
    const rsSong = await resultsCarouselData(session, 'song', { photo: false }).catch(() => null);
    const rsAr = await resultsCarouselData(session, 'ar', { photo: false }).catch(() => null);
    return send(res, 200, {
      days, day,
      drop: {
        id: session.id, day, dayLabel: dailyDayLabel(day, dropNoOf(session)), name: session.name,
        status: session.status, async_state: session.async_state || 'scheduled',
        opens_at: Number(session.window_opens_at) || null,
        closes_at: Number(session.window_closes_at) || null,
        results_at: Number(session.results_at) || null,
        published_at: session.published_at ? Number(session.published_at) : null,
        opensLabel: etClockLabel(session.window_opens_at),
        closesLabel: etClockLabel(session.window_closes_at),
        resultsLabel: etWhenLabel(Number(session.results_at), day),
        streamLabel: etWhenLabel(dropStreamAt(session, await dailySchedule()), day),
        // Untagged means the day's points never reach the $500 board — the whole
        // unification premise, failing silently. The console paints this red.
        series_id: session.series_id || null,
        records: live.length, total: rounds.length,
        // The day's highest support amount, or null when nothing on the day was paid for.
        top_support_cents: topCents,
      },
      rounds: rounds.map(r => ({
        id: r.id, idx: r.idx, status: r.status,
        song_title: r.song_title, song_artist: r.song_artist,
        play_url: r.play_url || '', artist_note: r.artist_note || '',
        // The handle the console tags in the "Now playing" comment. Older rows carry it only
        // in song_note ("IG: @x"), the same fallback the cards use.
        instagram: igClean(r.artist_instagram)
          || (m => m ? igClean(m[1]) : null)(/(?:IG|instagram)[:\s]+@?([A-Za-z0-9_.]+)/i.exec(r.song_note || '')),
        ingest_ref: r.ingest_ref || null, ingest_url: r.ingest_url || null,
        room_average: r.room_average != null ? Number(r.room_average) : null,
        hasEmail: !!(r.artist_email || '').trim(), hasPhone: !!(r.artist_phone || '').trim(),
        // Support level: 0 = free, > 0 = paid (cents), null = not reported. top_supporter
        // marks the record(s) at the day's highest amount so the console can set them apart.
        support_cents: supportCentsOf(r), top_supporter: topCents != null && supportCentsOf(r) === topCents,
        // false = the artist opted out of the HOT 100 (056): rated as usual, left off the countdown.
        hot100: Number(r.hot100 ?? 1) !== 0,
        // Indie vs Industry (057) and the "Leave off the charts" flag (is_reference).
        side: isIndustry(r) ? 'industry' : 'indie', cover_url: r.cover_url || null,
        offCharts: Number(r.is_reference) === 1,
        votes: Number(r.votes) || 0, reports: Number(r.reports) || 0,
        comments_shared: Number(r.comments_shared) || 0,
      })),
      engagement: { ars: arsPlaying, finished },
      // Comments ship by DEFAULT (029) and there is no unsend, so the count of what is
      // about to go out belongs here, next to the hold that is the only chance to stop it.
      comments: rounds.reduce((n, r) => n + (Number(r.comments_shared) || 0), 0),
      cards: { stage: (job && job.stage) || null,
        // The results carousels: hosted slide lists (JSON arrays) at publish, captions, and
        // the slide counts so the console can render a set live slide by slide.
        results: { song: parseJsonArray(job && job.results_song_urls), ar: parseJsonArray(job && job.results_ar_urls),
          // Live, like the Asana task: a stored caption keeps whatever wording was current at render.
          songCaption: rsSong ? resultsCaption(rsSong) : ((job && job.results_song_caption) || null),
          arCaption: rsAr ? resultsCaption(rsAr) : ((job && job.results_ar_caption) || null),
          songCount: rsSong ? rsSong.total : 0, arCount: rsAr ? rsAr.total : 0,
          // The Daily Countdown's artist mentions (comments, four a comment) and who to tag on each
          // slide: the record's handle on a rank slide; '' on the cover, the closing slides and a record with no handle.
          songComments: rsSong ? countdownComments(rsSong).comments : [],
          songTags: rsSong ? rsSong.slides.map(sl => (sl.kind === 'rank' ? (sl.handle || '') : sl.kind === 'group' ? (sl.handles || []).join(', ') : '')) : [] },
        // The winner posts (039): hosted at publish, captions, and whether each has a subject yet.
        asana: !!(await dailyAsanaProject()),
        // The automatic tasks: { song: { url, next, total, done, error }, ar: {...} }, or null when
        // this day was never queued (rendered before the step shipped).
        asanaTasks: (() => { try { return job && job.asana_tasks ? JSON.parse(job.asana_tasks) : null; } catch (e) { return null; } })() },
      queues: { digest, artistEmail: chan('email'), artistSms: chan('sms') },
      artistHold: { until: holdUntil, held: !!(holdUntil && now() < holdUntil),
        minutes: artistDelayMin },
      smsWindow: { open: withinSmsWindow(), label: nextSmsWindowLabel(),
        from: SMS_WINDOW_START_LABEL, to: SMS_WINDOW_END_LABEL },
      building,
      blobConfigured: !!process.env.BLOB_READ_WRITE_TOKEN,
    });
  }

  // ===== THE WEEKLY REPORT — last week's ranking (the Wednesday show was retired 2026-10-23) =====
  // One window (Mon → Sun), two ranked lists, one call. Platform-admin only for the same
  // reason the daily status is: it spans every host's drops and carries the artists'
  // Instagram handles and what they paid.
  // ---- Indie vs Industry: the weekly combined Top 8 (operator, 2026-12-08) ----
  // The week's Top 8 from the weekly report (the same ranking the screen shows, so the post and
  // the screen can never disagree), each record tagged Indie or Industry. format=png (default,
  // the 1080×1350 post; &download=1 names the file) or format=caption. Rank only. Admin only:
  // an unsettled week still previews, flagged, like the rest of the weekly screen.
  if (p === '/api/admin/weekly/indie-top8' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const wantWeek = (url.searchParams.get('week') || '').trim();
    const anchor = weekWindow(wantWeek) ? wantWeek : lastCompleteWeekStart();
    const data = await weeklyReportData(anchor, { limit: 8, minVotes: 0 });
    if (!data) return bad(res, 'That is not a day I can resolve to a week', 400);
    const d = indieTop8Data(data);
    if (!d.rows.length) return bad(res, 'No rated records that week', 404);
    if (url.searchParams.get('format') === 'caption') return send(res, 200, { caption: indieTop8Caption(d), counts: d.counts, week: data.week, settled: data.settled !== false });
    const buf = await shareCards.renderPng('indieTop8', d);
    const head = { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' };
    if (url.searchParams.get('download') === '1') head['Content-Disposition'] = `attachment; filename="indie-vs-industry-top8-${data.week.start}.png"`;
    res.writeHead(200, head);
    return res.end(buf);
  }

  if (p === '/api/admin/weekly/status' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const wantWeek = (url.searchParams.get('week') || '').trim();
    // Any day inside a week resolves to that week, so a picked Friday still lands on its
    // Monday. With nothing asked for, the screen opens on the last COMPLETE week — the
    // one the show is about.
    const anchor = weekWindow(wantWeek) ? wantWeek : lastCompleteWeekStart();
    const limit = parseInt(url.searchParams.get('limit'), 10);
    const minVotes = parseInt(url.searchParams.get('minVotes'), 10);
    const data = await weeklyReportData(anchor, {
      limit: Number.isFinite(limit) ? limit : 8,
      minVotes: Number.isFinite(minVotes) ? minVotes : 0,
    });
    if (!data) return bad(res, 'That is not a day I can resolve to a week', 400);

    // The picker is every week, newest first: the week in progress (marked — they preview
    // it before the show) and the WEEKLY_PICKER_WEEKS complete weeks before it, with no gaps.
    // An empty week stays in the list and says so on the screen, rather than vanishing and
    // making the weeks either side of it look adjacent.
    const seen = new Set(), weeks = [];
    const liveStart = weekStartFor(etDay());
    for (let i = 0, st = liveStart; i <= WEEKLY_PICKER_WEEKS && st; i++, st = etNextDay(st, -7)) {
      seen.add(st);
      weeks.push({ start: st, label: weekWindow(st).label, current: st === liveStart });
    }
    if (!seen.has(data.week.start)) {
      weeks.unshift({ start: data.week.start, label: data.week.label, current: data.week.start === liveStart });
    }
    return send(res, 200, Object.assign({ weeks }, data));
  }

  // A results-carousel caption as text — the same builder the publish stores. ?set=song|ar.
  // ONE record's results: the Daily console's Results view, and where a makinitmag
  // submission's saved resultsUrl lands. Platform admin only. Counts are always shown; each
  // A&R's rating and comment only once the record is ratified, because vote direction is
  // sealed until the tally and a comment leaks it just as surely. Display names only, the
  // same PII surface as the comment queue.
  if (p === '/api/admin/daily/record' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const roundId = url.searchParams.get('roundId');
    if (!roundId) return bad(res, 'roundId required');
    const r = await db.get(
      `SELECT r.*, s.drop_day, s.drop_no, s.mode,
              (SELECT COUNT(*) FROM votes v WHERE v.round_id = r.id AND v.taste IS NOT NULL) AS ratings,
              (SELECT COUNT(*) FROM round_reports rr WHERE rr.round_id = r.id) AS reports,
              (SELECT COUNT(*) FROM round_comments c WHERE c.round_id = r.id AND c.status = 'shared') AS comments_shared
         FROM rounds r JOIN sessions s ON s.id = r.session_id
        WHERE r.id = ? AND s.deleted_at IS NULL`, [roundId]);
    if (!r || r.mode !== 'async') return bad(res, 'Record not found', 404);
    const sealed = r.status !== 'ratified';
    let rows = [];
    if (!sealed) {
      const nameOf = (x) => (x.uname || x.pname || 'A&R').toString().trim().slice(0, 40);
      const votes = await db.all(
        `SELECT v.participant_id, v.taste, p.name AS pname, u.name AS uname
           FROM votes v JOIN participants p ON p.id = v.participant_id LEFT JOIN users u ON u.uid = p.user_id
          WHERE v.round_id = ? AND v.taste IS NOT NULL`, [r.id]);
      const comments = await db.all(
        `SELECT c.participant_id, c.body, c.status, p.name AS pname, u.name AS uname
           FROM round_comments c JOIN participants p ON p.id = c.participant_id LEFT JOIN users u ON u.uid = p.user_id
          WHERE c.round_id = ?`, [r.id]);
      const by = new Map();
      for (const v of votes) by.set(v.participant_id, { name: nameOf(v), rating: Number(v.taste), comment: null, hidden: false });
      for (const c of comments) {
        const row = by.get(c.participant_id) || { name: nameOf(c), rating: null, comment: null, hidden: false };
        row.comment = c.body; row.hidden = c.status === 'hidden';
        by.set(c.participant_id, row);
      }
      rows = [...by.values()].sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || a.name.localeCompare(b.name));
    }
    return send(res, 200, {
      record: {
        id: r.id, idx: r.idx, status: r.status, day: r.drop_day, dayLabel: dailyDayLabel(r.drop_day, dropNoOf(r)),
        song_title: r.song_title, song_artist: r.song_artist,
        support_cents: supportCentsOf(r),
        room_average: r.room_average != null ? Number(r.room_average) : null,
        ratings: Number(r.ratings) || 0, reports: Number(r.reports) || 0,
        comments_shared: Number(r.comments_shared) || 0,
        ingest_ref: r.ingest_ref || null, ingest_url: r.ingest_url || null,
      },
      sealed, rows,
    });
  }

  // The results posts feed for the mim-dev scheduling job (SOCIAL_FEED_TOKEN). Default: the
  // drop that publishes next — closed and tallied ('ratified'), not yet published. ?s=<id> or
  // ?drop=<number> picks one.
  if (p === '/api/social/daily-results' && method === 'GET') {
    if (!socialFeedAuth(req, res)) return;
    const sid = url.searchParams.get('s'), dropNo = parseInt(url.searchParams.get('drop') || '', 10);
    const session = sid ? await db.get("SELECT * FROM sessions WHERE id = ? AND mode = 'async' AND deleted_at IS NULL", [sid])
      : dropNo > 0 ? await db.get("SELECT * FROM sessions WHERE drop_no = ? AND mode = 'async' AND deleted_at IS NULL", [dropNo])
      : await db.get("SELECT * FROM sessions WHERE mode = 'async' AND deleted_at IS NULL AND async_state = 'ratified' ORDER BY results_at ASC LIMIT 1", []);
    if (!session) return send(res, 404, { error: 'No drop is waiting to publish' });
    if (!['ratified', 'published'].includes(session.async_state)) return send(res, 409, { error: 'That drop has not been tallied yet', state: session.async_state || null });
    const plan = await dailySocialPlan(session, publicBaseFromReq(req));
    if (!plan) return send(res, 404, { error: 'Nothing to post for that drop' });
    return send(res, 200, plan, { 'Cache-Control': 'private, no-store' });
  }
  if (p === '/api/social/daily-results/slide' && method === 'GET') {
    if (!socialFeedAuth(req, res)) return;
    const sid = url.searchParams.get('s');
    const session = sid ? await db.get("SELECT * FROM sessions WHERE id = ? AND mode = 'async' AND deleted_at IS NULL", [sid]) : null;
    if (!session || !['ratified', 'published'].includes(session.async_state)) return bad(res, 'Drop not found', 404);
    const rd = await resultsCarouselData(session, url.searchParams.get('set') === 'ar' ? 'ar' : 'song');
    const sl = rd && rd.slides.find(x => x.slide === (parseInt(url.searchParams.get('slide') || '1', 10) || 1));
    if (!sl) return bad(res, 'No such slide', 404);
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' });
    return res.end(await shareCards.renderPng(rd.card, sl));
  }

  if (p === '/api/admin/daily/results-caption' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const sid = url.searchParams.get('s');
    const session = sid ? await db.get("SELECT * FROM sessions WHERE id = ? AND mode = 'async' AND deleted_at IS NULL", [sid]) : null;
    if (!session) return bad(res, 'Drop not found', 404);
    const rd = await resultsCarouselData(session, url.searchParams.get('set') === 'ar' ? 'ar' : 'song', { photo: false });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' });
    return res.end(rd ? resultsCaption(rd) : '');
  }

  // Run the publish + drain once by hand, for a cron that never fired. Same implementation
  // the cron uses, so a manual run can never do something the scheduled one would not.
  if (p === '/api/admin/daily/publish' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const { day } = await readBody(req);
    const session = day
      ? await db.get("SELECT * FROM sessions WHERE mode = 'async' AND drop_day = ? AND deleted_at IS NULL", [day])
      : await db.get(`SELECT * FROM sessions WHERE mode = 'async' AND deleted_at IS NULL
                       AND async_state IN ('ratified','published') ORDER BY window_opens_at DESC LIMIT 1`, []);
    if (!session) return bad(res, 'No drop found for that day', 404);
    if ((session.async_state || 'scheduled') === 'published') {
      // Already out. Re-running is still useful — it drains whatever is left queued — but
      // it must never re-publish or re-queue the digest.
      return send(res, 200, { ok: true, alreadyPublished: true, ...(await runAsyncDropLifecycle()) });
    }
    if ((session.async_state || 'scheduled') !== 'ratified') {
      return bad(res, `The day is ${session.async_state || 'scheduled'} — it has to finish tallying before it can publish`, 409);
    }
    const published = await publishDailyDrop(session);
    return send(res, 200, { ok: true, published, ...(await runAsyncDropLifecycle()) });
  }

  // ---- The results callback: did makinitmag actually get the day, and re-send the ones it did not. ----
  // The callback is silent by design when RESULTS_CALLBACK_URL / _TOKEN are unset, which
  // also means a misconfigured URL looks EXACTLY like a working one from the console: the
  // day publishes, the A&Rs get their email, and nothing on any screen says the submission
  // system was never told. That is the failure this readout exists to make visible.
  //
  // Read-only, and it carries no contact details — just each published day, what its push
  // did, and whether the two env vars exist (never the token itself).
  // ----- The drop log (050) -----
  if (p === '/api/admin/daily/log' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const session = await db.get("SELECT * FROM sessions WHERE id = ? AND mode = 'async'", [url.searchParams.get('s') || '']);
    if (!session) return bad(res, 'No such drop', 404);
    return send(res, 200, { sessionId: session.id, day: session.drop_day, dayLabel: dailyDayLabel(session.drop_day, dropNoOf(session)),
      lines: await dropLog(session) });
  }
  // ----- "We're live" to the artists (051) -----
  // GET = who a press would reach (masked) + every press so far. POST {s, send:true} starts a
  // press; a drop that already had one needs {again:true} too (the console asks twice). POST {s}
  // alone sends what a deadline left pending — the console repeats it until pending is 0.
  // Platform-admin: the queue holds artists' real addresses.
  if (p === '/api/admin/live-call' && (method === 'GET' || method === 'POST')) {
    const admin = await platformAdmin(req);
    if (!admin) return bad(res, 'Admin only', 403);
    const body = method === 'POST' ? await readBody(req) : {};
    const sid = String((method === 'GET' ? url.searchParams.get('s') : body.s) || '');
    const session = await db.get('SELECT * FROM sessions WHERE id = ? AND deleted_at IS NULL', [sid]);
    if (!session) return bad(res, 'No such session', 404);
    if (method === 'GET') return send(res, 200, await liveCallState(session));
    let started = null;
    if (body.send) {
      const prior = await db.get('SELECT COUNT(*) AS n FROM artist_live_calls WHERE session_id = ?', [session.id]);
      if (Number(prior && prior.n) && !body.again) return bad(res, 'The artists in this drop were already told. Press Send again to tell them again.', 409);
      started = await enqueueLiveCall(session.id, admin.uid);
      if (!started.emails && !started.texts) return bad(res, 'No artist in this drop has an email or phone on file', 400);
    }
    const drained = await drainLiveCall({ sessionId: session.id, deadline: Date.now() + 18000 });
    return send(res, 200, { ok: true, started, ...drained, ...(await liveCallState(session)) });
  }
  // ----- Notify a chart's list (054) -----
  // GET ?<chart query> = who a send would reach (masked) + every send to this list + the lists
  // sent to lately. POST {q, send:true, subject, body, sms, email, texts, postUrl} composes and
  // sends; a list that already had a send needs {again:true} (the console asks twice). POST {q}
  // alone drains what a deadline or the SMS window left pending. Platform-admin only: the
  // queue holds real addresses, and a chart spans every room.
  if (p === '/api/admin/charts/notify' && (method === 'GET' || method === 'POST')) {
    // The send budget counts from HERE, not from the drain: building the chart and queueing
    // 180 rows took most of Vercel's 30s on the Nov 2026 HOT 100, the drain then took its own
    // 18s, and the function was killed mid-send. The console got a bare "Error".
    const t0 = Date.now();
    const admin = await platformAdmin(req);
    if (!admin) return bad(res, 'Admin only', 403);
    const body = method === 'POST' ? await readBody(req) : {};
    const qs = method === 'GET' ? url.search : String(body.q || '');
    const q = chartQuery(new URL('http://x/?' + qs.replace(/^\?/, '')));
    if (q.mode === 'weekly1s') return bad(res, 'Room #1s is not a list of people — pick Top Records or Top A&Rs');
    const data = await chartsData(q);
    if (!data) return bad(res, 'Scope not found', 404);
    const plan = await chartNoticePlan(data);
    if (method === 'GET') return send(res, 200, await chartNoticeState(q, data, plan));
    let started = null;
    // "Send them again" for rows stuck in 'sending' (a request that died mid-send). Explicit,
    // because the message may already have arrived; a minute's grace so a drain running right
    // now is never doubled.
    if (body.retryStuck) {
      await db.run(`UPDATE chart_notice_rcpts SET status = 'pending' WHERE status = 'sending'
                      AND send_id IN (SELECT id FROM chart_notices WHERE list_key = ? AND created_at < ?)`, [chartListKey(q), now() - 60000]);
    }
    if (body.send) {
      const subject = String(body.subject || '').trim().slice(0, 150);
      const text = String(body.body || '').trim().slice(0, CHART_NOTICE_BODY_MAX);
      const sms = String(body.sms || '').trim().slice(0, CHART_NOTICE_BODY_MAX);
      const wantEmail = !!body.email, wantSms = !!body.texts;
      const postUrl = String(body.postUrl || '').trim().slice(0, 500);
      if (!wantEmail && !wantSms) return bad(res, 'Pick at least one channel');
      if (wantEmail && (!subject || !text)) return bad(res, 'Email needs a subject and a message');
      if (wantSms && !sms) return bad(res, 'Write the text message');
      if (postUrl && !/^https?:\/\//i.test(postUrl)) return bad(res, 'The post link must start with http');
      const prior = await db.get('SELECT COUNT(*) AS n FROM chart_notices WHERE list_key = ?', [chartListKey(q)]);
      if (Number(prior && prior.n) && !body.again) return bad(res, 'This list was already sent to. Press Send again to send another message.', 409);
      if ((wantEmail ? plan.emails.length : 0) + (wantSms ? plan.phones.length : 0) === 0) return bad(res, 'Nobody on this list has a reachable email or phone', 400);
      started = await enqueueChartNotice({ q, data, plan, admin, subject, body: text, sms, wantEmail, wantSms, postUrl });
    }
    const drained = await drainChartNotices({ listKey: chartListKey(q), deadline: t0 + 20000, base: publicBaseFromReq(req) });
    return send(res, 200, { ok: true, started, ...drained, ...(await chartNoticeState(q, data, plan)) });
  }
  // "Send test to me": the message rendered for the list's #1 (real tokens), to the admin's own
  // email and phone only. Records nothing; the consent gate is not consulted (their own number).
  if (p === '/api/admin/charts/notify/test' && method === 'POST') {
    const admin = await platformAdmin(req);
    if (!admin) return bad(res, 'Admin only', 403);
    const body = await readBody(req);
    const q = chartQuery(new URL('http://x/?' + String(body.q || '').replace(/^\?/, '')));
    if (q.mode === 'weekly1s') return bad(res, 'Room #1s is not a list of people');
    const data = await chartsData(q);
    if (!data) return bad(res, 'Scope not found', 404);
    const subject = String(body.subject || '').trim().slice(0, 150);
    const text = String(body.body || '').trim().slice(0, CHART_NOTICE_BODY_MAX);
    const sms = String(body.sms || '').trim().slice(0, CHART_NOTICE_BODY_MAX);
    const wantEmail = !!body.email, wantSms = !!body.texts;
    if (!wantEmail && !wantSms) return bad(res, 'Pick at least one channel');
    if (wantEmail && (!subject || !text)) return bad(res, 'Email needs a subject and a message');
    if (wantSms && !sms) return bad(res, 'Write the text message');
    const me = await db.get('SELECT uid, name, email, phone FROM users WHERE uid = ?', [admin.uid]);
    if (!me) return bad(res, 'Account not found', 404);
    const plan = await chartNoticePlan(data);
    const first = plan.people[0] || { rank: 1, name: me.name || '', title: '', artist: '' };
    const sendRow = { mode: data.mode, list_label: chartListLabel(data), subject, body: text, sms_body: sms, post_url: String(body.postUrl || '').trim() };
    const m = chartNoticeRender(sendRow, { ...first, uid: me.uid }, publicBaseFromReq(req));
    const out = { email: null, sms: null, sample: { rank: first.rank, name: first.name, title: first.title } };
    if (wantEmail) {
      if (!me.email) out.email = { ok: false, error: 'No email on your account' };
      else { const r = await sendEmail(me.email, '[TEST] ' + m.subject, m.html, m.text); out.email = { ok: !!r.ok, error: r.error || null, to: maskEmail(me.email) }; }
    }
    if (wantSms) {
      if (!me.phone || String(me.phone).length < 7) out.sms = { ok: false, error: 'No phone number on your account (add one on your profile)' };
      else {
        const r = await sendSms(me.phone, m.sms);
        const seg = smsSegments(m.sms);
        out.sms = { ok: !!r.ok, error: r.error || null, to: maskPhone(me.phone), channel: r.channel || null,
          gsm7: seg.encoding === 'gsm7', segments: seg.segments, chars: [...m.sms].length };
      }
    }
    return send(res, 200, out);
  }
  // Record (or clear) an Instagram post being scheduled in SocialBee. Called by the daily browser
  // automation from the logged-in console once it has scheduled a post (so it needs no secret of
  // its own), or by the operator by hand. `postAt` is when the post goes out, as ET wall clock
  // 'YYYY-MM-DDTHH:MM' — never converted in the browser. `source` = 'automation' | 'manual'.
  // Replaces any earlier mark for the same post (a re-schedule is one line, not two).
  if (p === '/api/admin/daily/log/ig' && method === 'POST') {
    const admin = await platformAdmin(req);
    if (!admin) return bad(res, 'Admin only', 403);
    const body = await readBody(req);
    const session = await db.get("SELECT id FROM sessions WHERE id = ? AND mode = 'async'", [String(body.s || '')]);
    if (!session) return bad(res, 'No such drop', 404);
    const ev = String(body.post || '');
    if (!DROP_LOG_IG[ev]) return bad(res, 'post must be ig_countdown or ig_ars');
    await db.run('DELETE FROM drop_events WHERE session_id = ? AND event = ?', [session.id, ev]);
    if (body.clear) return send(res, 200, { ok: true, cleared: true });
    let postAt = null;
    if (body.postAt) {
      const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(String(body.postAt));
      if (!m) return bad(res, 'postAt must be YYYY-MM-DDTHH:MM (ET)');
      postAt = etEpoch(m[1], Number(m[2]), Number(m[3]));
      if (postAt == null) return bad(res, 'Bad date');
    }
    const link = body.url ? cleanUrl(body.url) : null;
    const by = body.source === 'automation' ? 'By the daily automation' : `By ${admin.name || 'admin'}`;
    const at = now();
    await logDropEvent(session.id, ev, { at, targetAt: postAt, url: link, by: admin.uid, detail: by });
    return send(res, 200, { ok: true, at, atLabel: dropLogWhen(at), postAt, postAtLabel: dropLogWhen(postAt) });
  }

  if (p === '/api/admin/daily/results' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 60, 1), 200);
    const rows = await db.all(
      `SELECT s.id, s.drop_day, s.published_at, s.results_status, s.results_attempts, s.results_pushed_at,
              (SELECT COUNT(*) FROM rounds r WHERE r.session_id = s.id AND r.ingest_ref IS NOT NULL AND r.ingest_ref <> '') AS records
         FROM sessions s
        WHERE s.mode = 'async' AND s.deleted_at IS NULL AND s.published_at IS NOT NULL
        ORDER BY s.published_at DESC LIMIT ?`, [limit]);
    const days = rows.map(r => ({
      sessionId: r.id, day: r.drop_day,
      publishedAt: r.published_at == null ? null : Number(r.published_at),
      status: r.results_status || null,
      attempts: Number(r.results_attempts) || 0,
      pushedAt: r.results_pushed_at == null ? null : Number(r.results_pushed_at),
      records: Number(r.records) || 0,
    }));
    return send(res, 200, {
      ok: true,
      configured: !!(process.env.RESULTS_CALLBACK_URL && process.env.RESULTS_CALLBACK_TOKEN),
      // The host only — enough to tell "pointed at the right site" from "pointed at a
      // preview", without printing the token or the full path into a browser console.
      endpoint: (() => { try { return new URL(process.env.RESULTS_CALLBACK_URL || '').origin; } catch { return null; } })(),
      maxAttempts: RESULTS_MAX_ATTEMPTS,
      owed: days.filter(d => d.status !== 'sent').length,
      days,
    });
  }

  // ---- Re-send the results for days that never reached makinitmag. ----
  // The cron's own probe cannot do this: it looks only at days with results_status IS NULL
  // and under the attempt cap, which is right for "a host was down for ten minutes" and
  // useless for the case that actually happened — the URL was wrong for weeks, so every day
  // in the backlog is settled as 'failed'/'unknown_day' or was never attempted and has since
  // aged past the cap. Clearing the marker is the whole point of this route, so it is the
  // ONE place that may overwrite a settled result. Their endpoint is idempotent (it answers
  // 200 {ok,updated:N}), so re-sending a day they already have costs nothing.
  //
  // Oldest first, so a partial run leaves the backlog in a sensible place, and bounded per
  // request: each day is one 10s-timeout POST and this runs inside a request, not a cron.
  if (p === '/api/admin/daily/results/resend' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    if (!(process.env.RESULTS_CALLBACK_URL && process.env.RESULTS_CALLBACK_TOKEN)) {
      return bad(res, 'The results callback is not configured — set RESULTS_CALLBACK_URL and RESULTS_CALLBACK_TOKEN', 503);
    }
    const body = await readBody(req);
    const days = Array.isArray(body.days) ? body.days.map(d => String(d).trim()).filter(Boolean) : [];
    const limit = Math.min(Math.max(Number(body.limit) || 10, 1), 25);
    // A day already delivered is skipped unless asked for by name or with includeSent — the
    // backlog run is for what did NOT arrive.
    const includeSent = days.length > 0 || body.includeSent === true;

    let rows;
    if (days.length) {
      rows = await db.all(
        `SELECT * FROM sessions WHERE mode = 'async' AND deleted_at IS NULL AND published_at IS NOT NULL
            AND drop_day IN (${days.map(() => '?').join(',')}) ORDER BY published_at ASC`, days);
      const found = new Set(rows.map(r => r.drop_day));
      const missing = days.filter(d => !found.has(d));
      if (missing.length) return bad(res, `No published drop for ${missing.join(', ')}`, 404);
    } else {
      rows = await db.all(
        `SELECT * FROM sessions WHERE mode = 'async' AND deleted_at IS NULL AND published_at IS NOT NULL
            ${includeSent ? '' : "AND COALESCE(results_status, '') <> 'sent'"}
          ORDER BY published_at ASC`, []);
    }
    const remaining = Math.max(rows.length - limit, 0);
    const out = [];
    for (const row of rows.slice(0, limit)) {
      // Clear the marker so pushDayResults will act: it refuses a settled day, and the
      // attempt count on a long-dead day is at the cap.
      await db.run('UPDATE sessions SET results_status = NULL, results_attempts = 0 WHERE id = ?', [row.id]);
      const fresh = await db.get('SELECT * FROM sessions WHERE id = ?', [row.id]);
      let status;
      try { status = await pushDayResults(fresh); }
      catch (e) { status = 'error'; console.error(`[results] resend ${row.drop_day} threw: ${e.message}`); }
      const recs = await buildDayResults(fresh);
      out.push({ day: row.drop_day, sessionId: row.id, status: status || 'skipped', records: recs.length });
    }
    return send(res, 200, {
      ok: true, attempted: out.length, remaining,
      sent: out.filter(d => d.status === 'sent').length,
      results: out,
    });
  }

  // ---- Backfill artist contacts from an export (2026-09-22). ----
  // Rounds from before the contact fields existed have no email / phone / Instagram, which
  // is what the sales-leads project is worked from. The operator uploads the review-site's
  // submission exports (artist, title, email, phone, instagram); each round MISSING a field
  // is matched — title + artist first, then the artist name alone — and ONLY its blank fields
  // are filled. Nothing already on a round is overwritten. `apply: false` previews.
  // Platform-admin only: the payload is artist PII across every room.
  if (p === '/api/admin/rounds/contact-backfill' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const body = await readBody(req, 6 * 1024 * 1024);
    // The site's own records are always in the pool (operator, 2026-09-22): an artist whose
    // later submission carried email + phone fills their earlier one that had only a handle.
    // The uploaded file is optional on top of that.
    const fileContacts = Array.isArray(body.contacts) ? body.contacts : [];
    const apply = body.apply === true;
    const own = await db.all(
      `SELECT r.song_title AS title, r.song_artist AS artist, r.artist_email AS email, r.artist_phone AS phone, r.artist_instagram AS instagram
         FROM rounds r JOIN sessions s ON s.id = r.session_id
        WHERE s.deleted_at IS NULL AND COALESCE(r.is_reference, 0) = 0
          AND (COALESCE(r.artist_email,'') <> '' OR COALESCE(r.artist_phone,'') <> '' OR COALESCE(r.artist_instagram,'') <> '')`, []);
    const contacts = [...own, ...fileContacts];
    if (!contacts.length) return bad(res, 'No contacts to work from');
    const igOf = (v) => {
      let x = (v == null ? '' : String(v)).trim().replace(/^'+/, '');
      const m = /instagram\.com\/([A-Za-z0-9_.]+)/i.exec(x); if (m) x = m[1];
      return igClean(x.split(/\s+/)[0] || '');
    };
    const phoneOf = (v) => { const d = (v == null ? '' : String(v)).replace(/\D/g, '').replace(/^1(\d{10})$/, '$1'); return d.length >= 7 && d.length <= 15 && !/^0+$/.test(d) ? d : null; };
    // Merge rows into one best contact per key: a later row's value wins per field only where
    // the earlier had none, so the most complete picture of an artist is kept.
    const merge = (into, c) => { for (const k of ['email', 'phone', 'instagram']) if (!into[k] && c[k]) into[k] = c[k]; return into; };
    const byPair = new Map(), byArtist = new Map(), byIg = new Map(), byEmail = new Map();
    let usable = 0;
    for (const raw of contacts) {
      const c = { email: cleanArtistEmail(raw.email), phone: phoneOf(raw.phone), instagram: igOf(raw.instagram || raw.ig) };
      if (!c.email && !c.phone && !c.instagram) continue;
      const a = chartKey(raw.artist || raw.name), t = chartKey(raw.title);
      usable++;
      if (a && t) byPair.set(t + '|' + a, merge(byPair.get(t + '|' + a) || {}, c));
      if (a) byArtist.set(a, merge(byArtist.get(a) || {}, c));
      if (c.instagram) byIg.set(c.instagram.toLowerCase(), merge(byIg.get(c.instagram.toLowerCase()) || {}, c));
      if (c.email) byEmail.set(c.email, merge(byEmail.get(c.email) || {}, c));
    }
    const rounds = await db.all(
      `SELECT r.id, r.song_title, r.song_artist, r.artist_email, r.artist_phone, r.artist_instagram, r.status, s.name AS session
         FROM rounds r JOIN sessions s ON s.id = r.session_id
        WHERE s.deleted_at IS NULL AND COALESCE(r.poll_type,'rating') <> 'binary' AND COALESCE(r.is_reference, 0) = 0
          AND (COALESCE(r.artist_email,'') = '' OR COALESCE(r.artist_phone,'') = '' OR COALESCE(r.artist_instagram,'') = '')`, []);
    // Writes are time-boxed (Vercel's 30s cap; each UPDATE is a Neon round trip): a press
    // applies what fits in ~15s and reports `remaining`; the console presses again. Re-running
    // is safe by construction — a filled round leaves the candidate set.
    const t0 = Date.now(), budgetMs = 15000;
    const out = { apply, usable, candidates: rounds.length, matched: 0, applied: 0, remaining: 0, filled: { email: 0, phone: 0, instagram: 0 }, rows: [], unmatched: [] };
    for (const r of rounds) {
      const a = chartKey(r.song_artist), t = chartKey(r.song_title);
      const ownIg = igClean(r.artist_instagram), ownEm = cleanArtistEmail(r.artist_email);
      // Every level contributes; where two disagree the earlier wins. Precedence (operator,
      // 2026-09-22): the email and the handle the round already carries are UNIQUE
      // identifiers, so they outrank a name match; title + artist beats the artist name
      // alone. A round's own title hit (it is in the pool itself) must not stop the artist's
      // OTHER records from completing it, hence the merge across levels.
      const levels = [
        ['email', ownEm ? byEmail.get(ownEm) : null],
        ['instagram', ownIg ? byIg.get(ownIg.toLowerCase()) : null],
        ['title', a && t ? byPair.get(t + '|' + a) : null],
        ['artist', a ? byArtist.get(a) : null],
      ].filter(([, v]) => v);
      const c = levels.length ? levels.reduce((acc, [, v]) => merge(acc, v), {}) : null;
      const via = levels.map(([k]) => k).join('+');
      if (!c) { if (out.unmatched.length < 400) out.unmatched.push({ artist: r.song_artist, title: r.song_title }); continue; }
      const fill = {};
      if (!(r.artist_email || '').trim() && c.email) fill.artist_email = c.email;
      if (!(r.artist_phone || '').trim() && c.phone) fill.artist_phone = c.phone;
      if (!(r.artist_instagram || '').trim() && c.instagram) fill.artist_instagram = c.instagram;
      const keys = Object.keys(fill);
      if (!keys.length) continue;
      out.matched++;
      keys.forEach(k => { out.filled[k.replace('artist_', '')]++; });
      if (out.rows.length < 600) out.rows.push({ id: r.id, artist: r.song_artist, title: r.song_title, session: r.session, via, ...Object.fromEntries(keys.map(k => [k.replace('artist_', ''), fill[k]])) });
      if (apply) {
        if (Date.now() - t0 > budgetMs) { out.remaining++; continue; }
        await db.run(`UPDATE rounds SET ${keys.map(k => k + ' = ?').join(', ')} WHERE id = ?`, [...keys.map(k => fill[k]), r.id]);
        out.applied++;
      }
    }
    return send(res, 200, out);
  }

  // ---- Sales leads → Asana (040): the top of the board as one task per artist. ----
  // Preview: the ranked list the sync would write, with each artist's sync state.
  if (p === '/api/admin/leads' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const data = await salesLeadsData({ pct: url.searchParams.get('pct'), minVotes: url.searchParams.get('minVotes') });
    const ledger = new Map((await db.all('SELECT * FROM asana_leads', [])).map(r => [r.artist_key, r]));
    const project = (await db.get("SELECT v FROM settings WHERE k = 'asana_leads_project'"))?.v || null;
    return send(res, 200, {
      pct: data.pct, minVotes: data.minVotes, excluded: data.excluded, cut: data.cut, total: data.total,
      leads: data.leads.map(l => {
        const [row, ...extras] = leadLedgerRows(ledger, l);
        return { rank: l.rank, id: l.id, artist: l.artist, title: l.title, score: l.score, votes: l.votes,
          day: l.day, dayLabel: etDayLabel(l.day) || l.day, session: l.session,
          email: l.email, phone: l.phone, ig: l.ig, play_url: l.play_url, support_cents: l.support_cents,
          others: l.others.length,
          synced: row ? { taskId: row.task_gid, at: Number(row.synced_at), duplicates: extras.length,
            current: row.round_id === l.id && Number(row.score) === l.score && row.played_day === l.day } : null };
      }),
      hasToken: !!process.env.ASANA_TOKEN, project,
      projectUrl: project ? `https://app.asana.com/0/${project}/list` : null,
      batch: LEADS_BATCH,
    });
  }
  // Diagnostic: every step the sync takes before it writes a task, with timings, so a stall
  // can be named from the console rather than guessed at from a hung button.
  if (p === '/api/admin/leads/check' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const steps = [];
    const step = async (name, fn) => {
      const t0 = Date.now();
      try { const v = await fn(); steps.push({ name, ms: Date.now() - t0, ok: true, result: v }); return v; }
      catch (e) { steps.push({ name, ms: Date.now() - t0, ok: false, error: e.message }); return null; }
    };
    steps.push({ name: 'ASANA_TOKEN set', ok: !!process.env.ASANA_TOKEN, ms: 0 });
    steps.push({ name: 'Asana API base', ok: true, ms: 0, result: ASANA_API });
    if (process.env.ASANA_TOKEN) {
      const me = await step('GET /users/me', async () => {
        const m = await asanaFetch('/users/me?opt_fields=name,workspaces.name');
        return { name: m.data.name, workspaces: (m.data.workspaces || []).map(w => w.name) };
      });
      if (me) await step('project + fields (ensureLeadsProject)', async () => {
        const p = await ensureLeadsProject();
        return { project: p.gid, url: p.url, fields: p.fields, fieldsError: p.fieldsError };
      });
    }
    await step('leads query (salesLeadsData)', async () => {
      const d = await salesLeadsData({ pct: url.searchParams.get('pct'), minVotes: url.searchParams.get('minVotes') });
      return { leads: d.leads.length, cut: d.cut, total: d.total };
    });
    await step('ledger (asana_leads)', async () => ({ rows: Number((await db.get('SELECT COUNT(*) AS n FROM asana_leads'))?.n || 0) }));
    return send(res, 200, { steps, totalMs: steps.reduce((a, x) => a + x.ms, 0) });
  }
  // Rebuild (2026-09-22, after the contact backfill): empty the project and forget the ledger,
  // so the next sync re-derives every artist from the corrected records — identities regroup
  // (a record once keyed by name now has an email) and every task's notes are rewritten.
  // Bounded per press like the sync; the console loops until the project is empty, then
  // runs the ordinary sync. Same lock, so it cannot interleave with a press elsewhere.
  if (p === '/api/admin/leads/rebuild' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    if (!process.env.ASANA_TOKEN) return bad(res, 'Asana not configured (set ASANA_TOKEN)', 409);
    const lockUntil = String(Date.now() + 26000);
    await db.run("INSERT INTO settings (k, v) VALUES ('asana_leads_lock', '0') ON CONFLICT (k) DO NOTHING");
    const claim = await db.run("UPDATE settings SET v = ? WHERE k = 'asana_leads_lock' AND v < ?", [lockUntil, String(Date.now())]);
    if (!claim.changes) return bad(res, 'A sync is already running (another tab or window). Wait for it to finish, then press again.', 409);
    const t0 = Date.now();
    try {
      const project = (await db.get("SELECT v FROM settings WHERE k = 'asana_leads_project'"))?.v || null;
      if (!project) { await db.run('DELETE FROM asana_leads'); return send(res, 200, { ok: true, deleted: 0, remaining: 0, done: true }); }
      const page = await asanaFetch(`/projects/${project}/tasks?opt_fields=gid&limit=100`);
      const tasks = page.data || [];
      let deleted = 0, stalled = null;
      for (const t of tasks) {
        if (Date.now() - t0 > LEADS_BUDGET_MS) break;
        // One slow or rate-limited delete must not end the rebuild (2026-09-25: a DELETE that
        // Asana did not answer in 8s failed the whole press). Stop this press here; the task
        // is still in the project, so the next press simply meets it again — or gets a 404,
        // which counts as done.
        try { await asanaFetch(`/tasks/${t.gid}`, { method: 'DELETE' }); }
        catch (e) { if (/Asana 404/.test(e.message)) { deleted++; continue; } stalled = e.message; break; }
        deleted++;
      }
      const remaining = (page.next_page ? 100 : tasks.length) - deleted;
      const done = remaining <= 0;
      if (done) await db.run('DELETE FROM asana_leads');
      return send(res, 200, { ok: true, deleted, remaining: Math.max(0, remaining), done, stalled, pause: stalled && /429|rate/i.test(stalled) ? 15 : stalled ? 3 : 0 });
    } catch (e) {
      console.error('[asana-leads] rebuild failed:', e.message);
      return bad(res, 'Rebuild failed: ' + e.message, 502);
    } finally {
      await db.run("UPDATE settings SET v = '0' WHERE k = 'asana_leads_lock' AND v = ?", [lockUntil]);
    }
  }
  // ---- Brevo contacts (044) ----
  // Readout: key set, list ids, contacts per list, how many the next sync would send, the last
  // run and the state of its import jobs (Brevo imports asynchronously — a rejected batch only
  // shows up there).
  if (p === '/api/admin/brevo' && method === 'GET') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const plan = await brevoPending();
    const last = JSON.parse((await settingGet('brevo_last_sync')) || 'null');
    const lists = {};
    for (const t of plan) lists[t.list] = { id: t.id || null, name: t.name, total: t.total, pending: t.pending.length, sidebet: !!t.packId };
    let imports = [];
    if (process.env.BREVO_API_KEY && last && last.processIds) {
      for (const pr of last.processIds.slice(-4)) {
        try { const d = await brevoFetch(`/processes/${pr.processId}`); imports.push({ ...pr, status: d.status || null, report: d.export_url || null }); }
        catch (e) { imports.push({ ...pr, status: 'unknown', error: e.message }); }
      }
    }
    return send(res, 200, { configured: !!process.env.BREVO_API_KEY, lists, last, imports, scoreMinRatings: await brevoScoreFloor() });
  }
  // One budgeted pass; the console loops while `remaining` > 0. The first press creates the
  // folder, both lists and the A&R attributes.
  if (p === '/api/admin/brevo/sync' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    if (!process.env.BREVO_API_KEY) return bad(res, 'Brevo not configured (set BREVO_API_KEY)', 409);
    try {
      const r = await withBrevoLock(() => syncContactsToBrevo());
      if (r.locked) return bad(res, 'A Brevo sync is already running. Wait for it to finish, then press again.', 409);
      return send(res, 200, { ok: true, ...r });
    } catch (e) {
      console.error('[brevo] sync failed:', e.message);
      const last = JSON.parse((await settingGet('brevo_last_sync')) || '{}');
      await settingSet('brevo_last_sync', JSON.stringify({ ...last, error: e.message, errorAt: Date.now() }));
      return bad(res, 'Brevo sync failed: ' + e.message, 502);
    }
  }

  // Create the project (once) and write the tasks. Bounded per press; the console loops
  // while `remaining` > 0.
  if (p === '/api/admin/leads/asana' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    if (!process.env.ASANA_TOKEN) return bad(res, 'Asana not configured (set ASANA_TOKEN)', 409);
    const trace = [];
    // The request ALWAYS answers inside Vercel's 30s cap: past 22s it returns what it has
    // reached (the trace) rather than dying at the gateway as a page the console cannot read.
    // Whatever Asana had already accepted is in the ledger, so the next press continues.
    let timer;
    const cutoff = new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), 22000); });
    try {
      trace.push('0ms body');
      const { pct, minVotes, reconcile } = await readBody(req);
      trace.push('body read');
      // ONE press at a time, platform-wide. Two loops running together (a forgotten tab plus
      // a fresh one, 2026-09-19) each read the ledger before the other wrote it and doubled
      // the project. The lock is a settings row holding its expiry; the claim is a conditional
      // UPDATE so two instances cannot both win it (epoch ms are 13 digits, so text compares).
      const lockUntil = String(Date.now() + 26000);
      await db.run("INSERT INTO settings (k, v) VALUES ('asana_leads_lock', '0') ON CONFLICT (k) DO NOTHING");
      const claim = await db.run("UPDATE settings SET v = ? WHERE k = 'asana_leads_lock' AND v < ?", [lockUntil, String(Date.now())]);
      if (!claim.changes) { clearTimeout(timer); return bad(res, 'A sync is already running (another tab or window). Wait for it to finish, then press again.', 409); }
      let r;
      try { r = await Promise.race([syncLeadsToAsana({ pct, minVotes, trace, reconcile: !!reconcile }), cutoff]); }
      finally { if (!r || !r.timedOut) await db.run("UPDATE settings SET v = '0' WHERE k = 'asana_leads_lock' AND v = ?", [lockUntil]); }
      clearTimeout(timer);
      if (r.timedOut) {
        console.error('[asana-leads] press timed out; trace:', trace.join(' | '));
        return send(res, 200, { ok: false, timedOut: true, created: 0, updated: 0, skipped: 0, remaining: 0, failed: [], trace });
      }
      return send(res, 200, r);
    } catch (e) {
      clearTimeout(timer);
      console.error('[asana-leads] sync failed:', e.message, trace.join(' | '));
      return send(res, 502, { error: 'Asana sync failed: ' + e.message, trace });
    }
  }

  // ---- Asana post kit: the night's graphics + a tag-everyone caption, as one task. ----
  // Preview (also powers "Copy caption", which works with or without Asana configured).
  if (p === '/api/admin/session/post-kit' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId');
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Not authorized', 403);
    const ars = await cardArsData({ sessionId });
    const songs = session.poll_type === 'binary' ? [] : await cardSongsData(sessionId);
    const project = (await db.get("SELECT v FROM settings WHERE k = 'asana_project'"))?.v || null;
    return send(res, 200, {
      caption: await postKitCaption(sessionId, ars, songs),
      ars: ars.length, songs: songs.length,
      topRecord: songs.length ? { title: songs[0].title, artist: songs[0].artist, score: songs[0].score } : null,
      configured: !!(process.env.ASANA_TOKEN && project) && !!process.env.BLOB_READ_WRITE_TOKEN,
      hasToken: !!process.env.ASANA_TOKEN, hasProject: !!project,
      blob: !!process.env.BLOB_READ_WRITE_TOKEN,
    });
  }

  // Create the task: render the graphics, then upload each as a real Asana attachment
  // (not a link) so the operator can download and post them straight from the task.
  if (p === '/api/admin/session/asana-task' && method === 'POST') {
    const { sessionId } = await readBody(req);
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Not authorized', 403);
    if (!process.env.ASANA_TOKEN) return bad(res, 'Asana not configured (set ASANA_TOKEN)', 409);
    const project = (await db.get("SELECT v FROM settings WHERE k = 'asana_project'"))?.v || null;
    if (!project) return bad(res, 'Set the Asana project ID in the Platform panel first', 409);
    try {
      const kit = await buildPostKit(session);
      if (!kit) return bad(res, 'Nothing to post yet — no ranked A&Rs or rated songs', 404);
      const { files, caption } = kit;
      const dateLabel = new Date(Number(session.scheduled_at || session.created_at) || Date.now())
        .toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
      const task = await asanaFetch('/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: {
          name: `A&R Room post kit — ${session.name} (${dateLabel})`,
          notes: `Caption (paste as-is):\n\n${caption}\n\n—\nPost the graphics as one Instagram carousel. Add @Makinit4indies as a collaborator.\nGenerated by The A&R Room.`,
          projects: [String(project)],
        } }),
      });
      const gid = task && task.data && task.data.gid;
      if (!gid) return bad(res, 'Asana did not return a task id', 502);
      // Attachments are uploaded one at a time — Asana takes one file per request.
      const attached = [];
      for (const f of files) {
        const form = new FormData();
        form.set('parent', gid);
        form.set('file', new Blob([f.buf], { type: 'image/png' }), f.name);
        await asanaFetch('/attachments', { method: 'POST', body: form });
        attached.push(f.name);
      }
      const permalink = (task.data && task.data.permalink_url) || `https://app.asana.com/0/${project}/${gid}`;
      return send(res, 200, { ok: true, taskId: gid, url: permalink, attached });
    } catch (e) {
      console.error('[asana] task failed:', e.message);
      return bad(res, 'Asana task failed: ' + e.message, 502);
    }
  }

  // ---- A&R Daily → Asana: one task per Instagram post (operator, 2026-10-02) ----
  // set=song  "Daily Countdown — <date>": the countdown slides attached in carousel order, and in
  //           the notes the caption, the four-artist comments and who to tag on each slide.
  // set=ar    "Top A&Rs — <date>": the Top 8 A&R slides (placement only) and the caption.
  // The slides come from the hosted copies when the day has them, else they render here.
  // Vercel cuts a request at 30s and a 19-slide countdown can outrun that, so a press attaches
  // what fits in DAILY_ASANA_BUDGET_MS and returns { done:false, taskId, next }; the console
  // presses again with those until done. A second press WITHOUT taskId makes a second task.
  if (p === '/api/admin/daily/asana-task' && method === 'POST') {
    if (!(await platformAdmin(req))) return bad(res, 'Admin only', 403);
    const t0 = Date.now();
    const body = await readBody(req);
    const set = body.set === 'ar' ? 'ar' : 'song';
    const session = body.s ? await db.get("SELECT * FROM sessions WHERE id = ? AND mode = 'async' AND deleted_at IS NULL", [body.s]) : null;
    if (!session) return bad(res, 'Drop not found', 404);
    if (!['ratified', 'published'].includes(session.async_state)) return bad(res, 'The day has not tallied yet', 409);
    if (!process.env.ASANA_TOKEN) return bad(res, 'Asana not configured (set ASANA_TOKEN)', 409);
    const project = (await db.get("SELECT v FROM settings WHERE k = 'asana_project'"))?.v || null;
    if (!project) return bad(res, 'Set the Asana project ID in the Platform panel first', 409);
    try {
      if (!(await resultsCarouselData(session, set))) return bad(res, 'Nothing to post yet', 404);
      const st = { gid: body.taskId ? String(body.taskId).replace(/\D/g, '') : null, next: parseInt(body.next, 10) || 0 };
      await dailyAsanaAdvance(session, set, st, { project, deadline: t0 + DAILY_ASANA_BUDGET_MS });
      return send(res, 200, { ok: true, taskId: st.gid, url: st.url || `https://app.asana.com/0/${project}/${st.gid}`,
        attached: st.next, total: st.total, next: st.next, done: !!st.done });
    } catch (e) {
      console.error('[asana] daily task failed:', e.message);
      return bad(res, 'Asana task failed: ' + e.message, 502);
    }
  }

  // Serve a banner image by id (used by <img src>). Public — banners are shown to players.
  if (p === '/api/banner/image' && method === 'GET') {
    const bid = url.searchParams.get('id');
    const b = await db.get('SELECT image_data FROM banners WHERE id = ?', [bid]);
    if (!b) return bad(res, 'Not found', 404);
    const m = /^data:(image\/[a-z+]+);base64,(.*)$/i.exec(b.image_data);
    if (!m) return bad(res, 'Bad image', 500);
    const buf = Buffer.from(m[2], 'base64');
    // Banner URLs are content-addressed: a new upload gets a fresh id(9), so the
    // bytes at a given ?id= never change. Cache for a year, immutable — this is the
    // single biggest DB-egress win (was max-age=300, which re-pulled the full ~500KB
    // blob out of Neon every 5 min per viewer and blew the data-transfer quota).
    res.writeHead(200, { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=31536000, immutable' });
    return res.end(buf);
  }

  // Assign / clear a banner at a given level.
  // target: 'global' | 'session'.  bannerId null/empty clears it.
  // (The 'song' target was removed — per-round ads were over-engineering.)
  if (p === '/api/admin/banner/assign' && method === 'POST') {
    const { sessionId, target, bannerId } = await readBody(req);
    const session = sessionId ? await canAdminSession(req, sessionId) : null;
    if (!session && !(target === 'global' && await platformAdmin(req))) return bad(res, 'Admin auth failed', 401);
    if (blockedByPerm(await userFromAuth(req), 'ads')) return bad(res, 'Ads are not enabled for this account', 403);
    const val = bannerId || null;
    if (target === 'global') {
      if (val) await db.run("INSERT INTO settings (k,v) VALUES ('global_banner_id', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", [val]);
      else await db.run("DELETE FROM settings WHERE k = 'global_banner_id'");
    } else if (target === 'session') {
      await db.run('UPDATE sessions SET banner_id = ? WHERE id = ?', [val, sessionId]);
    } else {
      return bad(res, 'Unknown target');
    }
    return send(res, 200, { ok: true });
  }

  // Delete a banner from the library (and clear any assignments pointing at it).
  if (p === '/api/admin/banner/delete' && method === 'POST') {
    const { sessionId, bannerId } = await readBody(req);
    const session = sessionId ? await canAdminSession(req, sessionId) : null;
    if (!session && !(await platformAdmin(req))) return bad(res, 'Admin auth failed', 401);
    if (blockedByPerm(await userFromAuth(req), 'ads')) return bad(res, 'Ads are not enabled for this account', 403);
    await db.tx(async (tx) => {
      await tx.run('UPDATE sessions SET banner_id = NULL WHERE banner_id = ?', [bannerId]);
      await tx.run('UPDATE rounds SET banner_id = NULL WHERE banner_id = ?', [bannerId]);
      await tx.run("DELETE FROM settings WHERE k = 'global_banner_id' AND v = ?", [bannerId]);
      await tx.run('DELETE FROM banners WHERE id = ?', [bannerId]);
    });
    return send(res, 200, { ok: true });
  }

  // ===== DATA EXPORT (host-only) =====
  // Pulls the full session dataset — participants, rounds, and every vote with
  // computed scores — for analysis or fan-list building.
  //   format = csv | json
  //   anon   = 1  -> replace names/emails with "A&R N" (safe to share)
  if (p === '/api/admin/export' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId');
    const session = await canAdminSession(req, sessionId);
    if (!session) return bad(res, 'Admin auth failed', 401);
    const exporter = await userFromAuth(req);
    if (blockedByPerm(exporter, 'export')) return bad(res, 'Export is not enabled for this account', 403);
    const redact = !!(exporter && exporter.role === 'host'); // hosts export engagement, never contact PII
    const format = (url.searchParams.get('format') || 'json').toLowerCase();
    const anon = url.searchParams.get('anon') === '1';

    const participants = await db.all(
      'SELECT id, user_id, name, email, phone, sms_marketing_consent, ref_code, referred_by, ref_credited, pool, checkin_distance, total_points, created_at FROM participants WHERE session_id = ? AND verified = 1 ORDER BY created_at ASC',
      [sessionId]
    );
    const rounds = await db.all(
      "SELECT id, idx, poll_type, song_title, song_artist, option_b_title, option_b_artist, room_average, split_a, opens_at, closes_at, status FROM rounds WHERE session_id = ? AND status = 'ratified' ORDER BY idx ASC",
      [sessionId]
    );
    // Poll type is per-round. A single-type session exports cleanly (one column set); a
    // MIXED session uses a union shape with a round_type column and both sets (blank where N/A).
    const roundTypeById = {};
    rounds.forEach(r => { roundTypeById[r.id] = r.poll_type === 'binary' ? 'binary' : 'rating'; });
    const typesPresent = new Set(rounds.map(r => roundTypeById[r.id]));
    const mixed = typesPresent.size > 1;
    const isBinary = !mixed && (typesPresent.has('binary') || (rounds.length === 0 && session.poll_type === 'binary'));
    const votes = await db.all(
      `SELECT v.round_id, v.participant_id, v.taste, v.predict, v.pick, v.predict_split, v.err, v.points, v.tier, v.rank, v.locked_at
         FROM votes v JOIN rounds r ON r.id = v.round_id
        WHERE r.session_id = ? AND r.status = 'ratified'`,
      [sessionId]
    );

    // Stable anonymization: map each participant to "A&R N" by join order. The `player`
    // JSON key is a data field name and stays put; only the visible label was repositioned.
    const labelById = {};
    participants.forEach((pt, i) => { labelById[pt.id] = `A&R ${i + 1}`; });
    const roomAvgByRound = {}, splitAByRound = {};
    rounds.forEach(r => { roomAvgByRound[r.id] = r.room_average; splitAByRound[r.id] = r.split_a; });

    const cleanParticipants = participants.map((pt, i) => {
      const referredByLabel = pt.referred_by ? (labelById[pt.referred_by] || null) : null;
      const credited = (pt.ref_credited === 1 || pt.ref_credited === true) ? 1 : 0;
      if (anon) return { player: labelById[pt.id], total_points: pt.total_points, referred_by: referredByLabel, referral_credited: credited, pool: pt.pool || null };
      // Host export: engagement only — no email/phone/consent/answer.
      if (redact) return { player: labelById[pt.id], name: pt.name, referred_by: referredByLabel, referral_credited: credited, pool: pt.pool || null, total_points: pt.total_points, joined_at: Number(pt.created_at) };
      return { player: labelById[pt.id], name: pt.name, email: pt.email, phone: pt.phone || null, sms_marketing_consent: (pt.sms_marketing_consent === 1 || pt.sms_marketing_consent === true) ? 1 : 0, referred_by: referredByLabel, referral_credited: credited, pool: pt.pool || null, checkin_distance: pt.checkin_distance ?? null, user_id: pt.user_id, total_points: pt.total_points, joined_at: Number(pt.created_at) };
    });

    const cleanVotes = votes.map(v => {
      const rt = roundTypeById[v.round_id] || 'rating';
      const base = {
        player: labelById[v.participant_id] || 'A&R ?',
        round: (rounds.find(r => r.id === v.round_id) || {}).idx,
      };
      if (mixed) base.round_type = rt;
      if (rt === 'binary') {
        base.pick = v.pick;
        base.predict_split = v.predict_split;
        base.split_a = splitAByRound[v.round_id];
      } else {
        base.rating = v.taste;
        base.prediction = v.predict;
        base.room_average = roomAvgByRound[v.round_id];
      }
      base.error = v.err;
      base.points = v.points;
      base.tier = v.tier;
      base.rank = v.rank;
      base.locked_at = Number(v.locked_at);
      return base;
    });

    const cleanRounds = rounds.map(r => {
      const rt = roundTypeById[r.id];
      const isBin = rt === 'binary';
      if (anon) {
        const o = { round: r.idx };
        if (mixed) o.round_type = rt;
        if (isBin) o.split_a = r.split_a; else o.room_average = r.room_average;
        return o;
      }
      const o = { round: r.idx };
      if (mixed) o.round_type = rt;
      if (isBin) { o.song_a_title = r.song_title; o.song_a_artist = r.song_artist; o.song_b_title = r.option_b_title; o.song_b_artist = r.option_b_artist; o.split_a = r.split_a; }
      else { o.song_title = r.song_title; o.song_artist = r.song_artist; o.room_average = r.room_average; }
      o.opened_at = Number(r.opens_at); o.closed_at = Number(r.closes_at);
      return o;
    });

    if (format === 'csv') {
      // One row per vote — the richest single flat table for analysis. A mixed session
      // uses a union header (round_type + both column sets); pure sessions stay clean.
      const headers = mixed
        ? (anon
            ? ['player', 'round', 'round_type', 'rating', 'prediction', 'room_average', 'pick', 'predict_split', 'split_a', 'error', 'points', 'tier', 'rank']
            : ['player', 'name', 'email', 'round', 'round_type', 'song_a', 'song_b', 'rating', 'prediction', 'room_average', 'pick', 'predict_split', 'split_a', 'error', 'points', 'tier', 'rank', 'locked_at'])
        : isBinary
        ? (anon
            ? ['player', 'round', 'pick', 'predict_split', 'split_a', 'error', 'points', 'tier', 'rank']
            : ['player', 'name', 'email', 'round', 'song_a', 'song_b', 'pick', 'predict_split', 'split_a', 'error', 'points', 'tier', 'rank', 'locked_at'])
        : (anon
            ? ['player', 'round', 'rating', 'prediction', 'room_average', 'error', 'points', 'tier', 'rank']
            : ['player', 'name', 'email', 'round', 'song_title', 'rating', 'prediction', 'room_average', 'error', 'points', 'tier', 'rank', 'locked_at']);
      const nameById = {}, emailById = {};
      participants.forEach(pt => { nameById[pt.id] = pt.name; emailById[pt.id] = pt.email; });
      const songAByRound = {}, songBByRound = {}, songByRound = {};
      rounds.forEach(r => { songAByRound[r.id] = r.song_title; songBByRound[r.id] = r.option_b_title; songByRound[r.id] = r.song_title; });
      const esc = (val) => {
        const s = val == null ? '' : String(val);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      };
      const lines = [headers.join(',')];
      for (const v of votes) {
        const pid = v.participant_id;
        const r = rounds.find(rr => rr.id === v.round_id) || {};
        const rt = roundTypeById[v.round_id] || 'rating';
        let row;
        if (mixed) {
          // Union row: populate the columns for this round's type, blanks for the rest.
          const isBin = rt === 'binary';
          const rating = isBin ? null : v.taste, prediction = isBin ? null : v.predict, roomAvg = isBin ? null : roomAvgByRound[v.round_id];
          const pick = isBin ? v.pick : null, psplit = isBin ? v.predict_split : null, splitA = isBin ? splitAByRound[v.round_id] : null;
          const songA = isBin ? songAByRound[v.round_id] : songByRound[v.round_id], songB = isBin ? songBByRound[v.round_id] : null;
          row = anon
            ? [labelById[pid], r.idx, rt, rating, prediction, roomAvg, pick, psplit, splitA, v.err, v.points, v.tier, v.rank]
            : [labelById[pid], nameById[pid], emailById[pid], r.idx, rt, songA, songB, rating, prediction, roomAvg, pick, psplit, splitA, v.err, v.points, v.tier, v.rank, Number(v.locked_at)];
        } else if (isBinary) {
          row = anon
            ? [labelById[pid], r.idx, v.pick, v.predict_split, splitAByRound[v.round_id], v.err, v.points, v.tier, v.rank]
            : [labelById[pid], nameById[pid], emailById[pid], r.idx, songAByRound[v.round_id], songBByRound[v.round_id], v.pick, v.predict_split, splitAByRound[v.round_id], v.err, v.points, v.tier, v.rank, Number(v.locked_at)];
        } else {
          row = anon
            ? [labelById[pid], r.idx, v.taste, v.predict, roomAvgByRound[v.round_id], v.err, v.points, v.tier, v.rank]
            : [labelById[pid], nameById[pid], emailById[pid], r.idx, songByRound[v.round_id], v.taste, v.predict, roomAvgByRound[v.round_id], v.err, v.points, v.tier, v.rank, Number(v.locked_at)];
        }
        lines.push(row.map(esc).join(','));
      }
      const fname = `anr-${sessionId}${anon ? '-anon' : ''}.csv`;
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${fname}"` });
      return res.end(lines.join('\n'));
    }

    // JSON (default)
    const payload = {
      session: { id: anon ? undefined : session.id, name: session.name, poll_type: mixed ? 'mixed' : (isBinary ? 'binary' : 'rating'), exported_at: now(), anonymized: anon },
      participants: cleanParticipants,
      rounds: cleanRounds,
      votes: cleanVotes,
    };
    const fname = `anr-${sessionId}${anon ? '-anon' : ''}.json`;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="${fname}"` });
    return res.end(JSON.stringify(payload, null, 2));
  }

  return bad(res, 'Not found', 404);
}

// ---------- static ----------
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.webp': 'image/webp' };
function serveStatic(res, file) {
  const full = path.join(PUBLIC, file);
  if (!full.startsWith(PUBLIC) || !fs.existsSync(full)) { send(res, 404, 'Not found'); return; }
  const ext = path.extname(full);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
}

// ═══ TOURNAMENTS — A&R Wars + the $1,000 Music Review Tournament (045) ══════════════════
// Routes, data and graphics live in tournament.js; it is handed the helpers it needs here so
// the module stays testable and this file grows by a handful of lines.
const tournaments = require('./tournament')({
  db, id, now, send, bad, readBody, platformAdmin, realtime, shareCards, photoDataUri, uploadPng,
  sendEmail, escapeHtml, asanaFetch, asanaProject: dailyAsanaProject, weeklyReportData,
  lastCompleteWeekStart, etNextDay, etClockLabel, etEpoch, igClean, publicBase, queueRound, canAdminSession,
  userInactive, maskEmail, noteEmailOutcome, referralLinks, sendSms, maskPhone,
});

// ═══ PICK THE HITS (055) — the side bet without the tournament: weighted tally, the notify
// list, and the "pack is open" / results sends. Lives in hits.js, handed what it needs here.
const hits = require('./hits')({
  db, id, now, send, bad, readBody, platformAdmin, sendEmail, escapeHtml, sendSms, smsNormalize,
  maskEmail, maskPhone, publicBase, activeUserSql, dispName, noteEmailOutcome,
});

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    // Bare root = the public homepage; root WITH a session param (?s=) is the voting
    // page (preserves existing QR/share links of the form /?s=<id>). /play is explicit.
    // Bare root = THE FRONT DOOR (The A&R Team pitch, session-aware for a member); root WITH
    // a session param (?s=) is still the live voting page, which preserves every QR code and
    // share link ever printed. /play stays explicit.
    // home.html is retained but unrouted — it is the pre-rebrand homepage, kept for reference
    // until the sections it still owns (winners, the how-it-works copy) are confirmed dead.
    if (url.pathname === '/') return serveStatic(res, url.searchParams.get('s') ? 'play.html' : 'landing.html');
    if (url.pathname === '/play') return serveStatic(res, 'play.html');
    // A&R Daily — the async queue walk. Its own page, deliberately: play.html narrates a
    // live show, and this one exists to be the opposite of that.
    if (url.pathname === '/daily') return serveStatic(res, 'daily.html');
    // The drop in the admin rating window, by a stable address (the home page only ever links
    // the OPEN drop). Anyone can hit it; only an admin can rate what it lands on. With no drop
    // in a window it goes home. no-store: never cache a 302 to yesterday's drop.
    if (url.pathname === '/daily/closed') {
      const w = await dropInAdminWindow();
      const target = w ? w.session : await latestClosedDrop();   // no window: the latest closed drop, to replay
      res.writeHead(302, { Location: target ? `/daily?s=${encodeURIComponent(target.id)}${w ? '' : '&replay=1'}` : '/', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (url.pathname.startsWith('/u/')) return serveStatic(res, 'profile.html'); // public A&R profile
    if (url.pathname === '/join' || url.pathname === '/profile') return serveStatic(res, 'join.html'); // team signup + self-serve profile edit
    if (url.pathname === '/admin') return serveStatic(res, 'admin.html');
    // Pick the Hits (055). /sidebet stays as the old address for links already out.
    if (url.pathname === '/hits' || url.pathname === '/sidebet') return serveStatic(res, 'sidebet.html');
    // Tournament landing pages (045): /wars = the latest A&R Wars, /tournament/<slug> = any.
    if (url.pathname === '/wars' || url.pathname === '/tournament' || url.pathname.startsWith('/tournament/')) return serveStatic(res, 'tournament.html');
    // The A&R's account (2026-10-01): ONE page with sections — My results (the default since
    // 2026-11-21, when the Earn points / referral section was retired), My profile, and a tab
    // to the edit form. /refer still serves the same file
    // so every link already out there (email footers, the signed [card link], QR'd flyers'
    // copy) lands on the same page and section.
    if (url.pathname === '/account' || url.pathname === '/refer') return serveStatic(res, 'account.html');
    if (url.pathname === '/overlay') return serveStatic(res, 'overlay.html');
    // The tournament stream overlay (vertical 1080x1920 OBS source; reads the sealed public feed).
    if (url.pathname === '/overlay/wars') return serveStatic(res, 'wars-overlay.html');
    // The daily reveal overlay (vertical 1080x1920 OBS source; reads its state through the host's control key).
    if (url.pathname === '/overlay/daily') return serveStatic(res, 'daily-overlay.html');
    // Stable submit link for QR codes: /submit?s=<session> 302s to wherever that
    // session's submission link points RIGHT NOW (Nero, review site, anything).
    // The QR encodes this route, so the host can change the destination mid-show
    // and every printed/on-screen code keeps working. no-store: never cache a 302
    // to a stale destination.
    // An A&R's submit link, posted before 2026-11-21. It keeps working: a plain 302 to the
    // review form. Nothing is counted (referral_clicks is left in place as history) and no
    // ref rides along, because a referral earns nothing any more.
    if (url.pathname.startsWith('/r/')) {
      res.writeHead(302, { Location: SUBMIT_FORM_URL, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (url.pathname === '/submit') {
      const sid = url.searchParams.get('s');
      let dest = null;
      if (sid) {
        try { const row = await db.get('SELECT submit_url FROM sessions WHERE id = ? AND deleted_at IS NULL', [sid]); dest = row && row.submit_url; }
        catch (e) { /* fall through to the house default */ }
      }
      if (!dest) dest = (await db.get("SELECT v FROM settings WHERE k = 'house_submit_url'"))?.v || null;
      dest = dest || 'https://www.makinitmag.com/review'; // built-in last resort
      res.writeHead(302, { Location: dest, 'Cache-Control': 'no-store' });
      return res.end();
    }
    // Google Analytics bootstrap, generated from GA_MEASUREMENT_ID (GA4, e.g. G-XXXX).
    // Pages include <script async src="/analytics.js">; with no id set it's a no-op, so
    // analytics is off in dev/preview and until the operator configures it in prod.
    if (url.pathname === '/analytics.js') {
      const gaId = (process.env.GA_MEASUREMENT_ID || '').trim();
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=600' });
      if (!/^G-[A-Za-z0-9]+$/.test(gaId)) return res.end('/* analytics disabled (no GA_MEASUREMENT_ID) */');
      return res.end(
        `(function(){var s=document.createElement('script');s.async=1;` +
        `s.src='https://www.googletagmanager.com/gtag/js?id=${gaId}';document.head.appendChild(s);` +
        `window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}window.gtag=gtag;` +
        `gtag('js',new Date());gtag('config','${gaId}');})();`
      );
    }
    // Direct asset paths: serve the file if it exists. If not, an unknown PAGE request
    // (no file extension, .html, or a browser navigation) redirects to the homepage;
    // a missing asset (.js/.css/.png/etc.) still gets a plain 404 so we never hand HTML
    // back for a script/image request. (API 404s are handled in handleApi as JSON.)
    const rel = url.pathname.replace(/^\//, '') || 'home.html';
    const full = path.join(PUBLIC, rel);
    if (full.startsWith(PUBLIC) && fs.existsSync(full) && fs.statSync(full).isFile()) {
      return serveStatic(res, rel);
    }
    const ext = path.extname(url.pathname).toLowerCase();
    const wantsHtml = (req.headers.accept || '').includes('text/html');
    if (!ext || ext === '.html' || wantsHtml) {
      res.writeHead(302, { Location: '/' });
      return res.end();
    }
    return send(res, 404, 'Not found');
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'Server error' });
  }
});

// Ensure the schema exists. Idempotent (CREATE TABLE IF NOT EXISTS), so it's
// safe to call on every cold start in serverless. Memoized so repeated calls
// within a warm function are cheap.
//
// SELF-HEALING: a successful init is cached for the instance's lifetime, but a
// FAILED init clears the cache so the next request retries. Without this, a
// single transient DB hiccup during a cold start would leave _initPromise as a
// permanently-rejected promise, bricking that warm instance into returning
// errors for its entire lifetime even after the database recovered.
let _initPromise = null;
function ensureInit() {
  if (!_initPromise) {
    _initPromise = db.init().catch((err) => {
      _initPromise = null; // allow the next call to retry instead of caching the failure
      throw err;
    });
  }
  return _initPromise;
}

// Local mode: run directly with `node server.js` → bind a port and listen.
// Serverless (Vercel): the file is `require`d by api/index.js, which calls
// ensureInit() itself and forwards requests — so we must NOT listen here.
if (require.main === module) {
  (async () => {
    await ensureInit();
    server.listen(PORT, () => {
      console.log(`The A&R Room running on http://localhost:${PORT}  (db: ${db.engine}, email: ${require('./email').PROVIDER})`);
      console.log(`  Players:  http://localhost:${PORT}/`);
      console.log(`  Admin:    http://localhost:${PORT}/admin`);
    });
  })();
}

module.exports = server;
module.exports.ensureInit = ensureInit;
// Exported for tests: the artist-SMS quiet-hours gate is a TCPA constraint, so it's
// asserted directly against fixed timestamps rather than inferred from a live clock.
module.exports._withinSmsWindow = withinSmsWindow;
module.exports._artistNoticeSmsBody = artistNoticeSmsBody;
module.exports._goLiveSmsBody = goLiveSmsBody;
module.exports._fitSmsTitle = fitSmsTitle;
module.exports._syncLeadsToAsana = syncLeadsToAsana;
module.exports._brevoDailySync = brevoDailySync;
module.exports._leadGroups = leadGroups;
module.exports._parseLeadRef = parseLeadRef;
module.exports._etHour = etHour;
// Pure template (no secrets) — exported so the artist-facing email can be rendered and
// eyeballed without a live Blob token or a real send.
module.exports._artistEmailHtml = artistEmailHtml;
module.exports._trackReportPages = trackReportPages;
module.exports._drainArtistSms = drainArtistSms;
// Exported for tests: minting a manage link is what a real sender does, and the scope
// test needs a genuine token to prove it's rejected everywhere except the prefs routes.
module.exports._mintNotifyLink = mintNotifyLink;
// Exported for tests: A&R Daily's schedule is ET wall clock across a DST boundary, and the
// per-A&R queue order has to be stable forever. Both are pure and asserted directly.
module.exports._etEpoch = etEpoch;
module.exports._etNextDay = etNextDay;
module.exports._weekWindow = weekWindow;
module.exports._weekStartFor = weekStartFor;
module.exports._dailyDigestEmailText = dailyDigestEmailText;
module.exports._DAILY_STREAM_NAME = DAILY_STREAM_NAME;
module.exports._sessionPhase = sessionPhase;
module.exports._bustDailySchedule = () => { _dailySched.at = 0; };
module.exports._dropAfterClose = dropAfterClose;
module.exports._dropStreamAt = dropStreamAt;
module.exports._artistHeadsupSmsBody = artistHeadsupSmsBody;
module.exports._liveCallSmsBody = liveCallSmsBody;
module.exports._liveCallContent = liveCallContent;
module.exports._liveReportLine = liveReportLine;
module.exports._liveAtAfterClose = liveAtAfterClose;
module.exports._liveCallPlan = liveCallPlan;
module.exports._chartNoticePlanFrom = chartNoticePlanFrom;
module.exports._renderChartTokens = renderChartTokens;
module.exports._chartListKey = chartListKey;
module.exports._chartNoticeRender = chartNoticeRender;
module.exports._artistHeadsupContent = artistHeadsupContent;
module.exports._artistHeadsupText = artistHeadsupText;
module.exports._artistHeadsupHtml = artistHeadsupHtml;
module.exports._SUBSCRIBE = { url: LIVE_SUBSCRIBE_URL, line: SUBSCRIBE_LINE, cta: SUBSCRIBE_CTA };
module.exports._artistEmailHtml = artistEmailHtml;
module.exports._artistEmailText = artistEmailText;
module.exports._dailyOpenEmailText = dailyOpenEmailText;
module.exports._enqueueDailyOpen = enqueueDailyOpen;
module.exports._NOTIFY_TOPICS = NOTIFY_TOPICS;
module.exports._notifyAudience = notifyAudience;
module.exports._announcementAudience = announcementAudience;
module.exports._noteEmailOutcome = noteEmailOutcome;
module.exports._notifyUnsubscribeUrl = notifyUnsubscribeUrl;
module.exports._ENGAGED = { ENGAGED_DAYS, NEW_ACCOUNT_DAYS, WEEKLY_SUNSET_SENDS };
module.exports._lastCompleteWeekStart = lastCompleteWeekStart;
module.exports._weeklyReportData = weeklyReportData;
module.exports._etDay = etDay;
module.exports._asyncQueueOrder = asyncQueueOrder;
module.exports._interleaveSides = interleaveSides;
module.exports._artistSideOf = artistSideOf;
module.exports._artistEligibleSql = ARTIST_ELIGIBLE_SQL;
module.exports._indieTop8Data = indieTop8Data;
module.exports._indieTop8Caption = indieTop8Caption;
module.exports._completionBonusPoints = completionBonusPoints;
module.exports._completionBonusFor = completionBonusFor;
module.exports._completionBonusMode = completionBonusMode;
module.exports._sweepCompletionBonuses = sweepCompletionBonuses;
module.exports._sweepStreakBonuses = sweepStreakBonuses;
module.exports._streakLength = streakLength;
module.exports._streakMultiplier = streakMultiplier;
module.exports._streakFor = streakFor;
module.exports._STREAK = STREAK;
module.exports._completionLineText = completionLineText;
module.exports._dropWindowFor = dropWindowFor;
module.exports._DAILY_SCHEDULE_DEFAULTS = DAILY_SCHEDULE_DEFAULTS;
module.exports._liveVoteResult = liveVoteResult;
module.exports._dropGraceEndAt = dropGraceEndAt;
module.exports._dailyPublishDay = dailyPublishDay;
module.exports._dailyDayLabel = dailyDayLabel;
module.exports._dailyDropName = dailyDropName;
module.exports._dailySetDate = dailySetDate;
module.exports._parseDailySchedule = parseDailySchedule;
module.exports._renderNotifyTokens = renderNotifyTokens;
module.exports._openDropUrl = openDropUrl;
module.exports._mintReferLink = mintReferLink;
module.exports._referralLinks = referralLinks;
module.exports._buildRecap = buildRecap;
module.exports._enqueueDailyDigest = enqueueDailyDigest;
module.exports._dailyDigestEmailHtml = dailyDigestEmailHtml;
module.exports._dailyMissedEmailHtml = dailyMissedEmailHtml;
module.exports._dailyMissedEmailText = dailyMissedEmailText;
module.exports._dailyMissedTwiceEmailHtml = dailyMissedTwiceEmailHtml;
module.exports._dailyMissedTwiceEmailText = dailyMissedTwiceEmailText;
module.exports._DAILY_MISSED_TWICE_SUBJECT = DAILY_MISSED_TWICE_SUBJECT;
module.exports._DAILY_MISSED_SUBJECT = DAILY_MISSED_SUBJECT;
module.exports._previousPublicDrop = previousPublicDrop;
module.exports._gradeCardFacts = gradeCardFacts;
module.exports._standingFacts = standingFacts;
module.exports._gradeCardImageUrl = gradeCardImageUrl;
module.exports._gradeCardStyleFor = gradeCardStyleFor;
module.exports._FIRST_WEEK_DAYS = FIRST_WEEK_DAYS;
// Exported for tests: the results callback is an OUTBOUND integration with retry semantics,
// and both halves (what we send, and when we stop trying) are asserted directly.
module.exports._buildDayResults = buildDayResults;
module.exports._pushDayResults = pushDayResults;
module.exports._recapDateLabel = recapDateLabel;
module.exports._resultsCarouselData = resultsCarouselData;
module.exports._countdownCarouselData = countdownCarouselData;
module.exports._countdownComments = countdownComments;
module.exports._countdownSlidePlan = countdownSlidePlan;
module.exports._dailySocialPlan = dailySocialPlan;
module.exports._dailyAsanaNotes = dailyAsanaNotes;
module.exports._advanceDailyAsanaTasks = advanceDailyAsanaTasks;
module.exports._dailyAsanaTaskName = dailyAsanaTaskName;
module.exports._resultsCaption = resultsCaption;
module.exports._weekStartOf = weekStartOf;
module.exports._resultsPages = resultsPages;
module.exports._arResultsData = arResultsData;
module.exports._accountResultsUrl = accountResultsUrl;
module.exports._songReportData = songReportData;
module.exports._songStageOf = songStageOf;
module.exports._usesAiOf = usesAiOf;
module.exports._hot100Of = hot100Of;
module.exports._songStageLabels = SONG_STAGE_LABELS;
module.exports._tournaments = tournaments;
