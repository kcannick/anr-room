// spotify.js — read a track's details off a Spotify link (operator, 2026-12-08).
//
// The console's "Add from Spotify" box: paste a track link, and the title, artist, cover and a
// clean play link fill the form. This is the OFFICIAL Web API with the client-credentials flow
// (the app is "GoodEar" on the Makin' It developer account): no user sign-in, catalog reads
// only. Not the web-player token scripts the Service Pack once tried, which Spotify refuses.
//
// Env: SPOTIFY_CLIENT_ID + SPOTIFY_CLIENT_SECRET. Unset = not configured, and the route says
// so instead of failing. SPOTIFY_API_BASE / SPOTIFY_ACCOUNTS_BASE point the tests at a mock.

const TIMEOUT_MS = 8000;
const apiBase = () => process.env.SPOTIFY_API_BASE || 'https://api.spotify.com/v1';
const accountsBase = () => process.env.SPOTIFY_ACCOUNTS_BASE || 'https://accounts.spotify.com';

function configured() {
  return !!(process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET);
}

// A track id out of anything a person is likely to paste:
//   https://open.spotify.com/track/<id>?si=…          (the share link)
//   https://open.spotify.com/intl-de/track/<id>       (a localised link)
//   spotify:track:<id>                                (the desktop app's "copy URI")
//   <id>                                              (22 base62 characters on their own)
// Album, playlist and artist links are refused by name, so the console can say what was wrong.
function parseTrackLink(input) {
  const raw = (input == null ? '' : String(input)).trim();
  if (!raw) return { error: 'empty' };
  let m = /^spotify:(track|album|playlist|artist|episode|show):([A-Za-z0-9]{22})$/.exec(raw);
  if (m) return m[1] === 'track' ? { id: m[2] } : { error: `That is a Spotify ${m[1]}, not a track`, kind: m[1] };
  if (/^[A-Za-z0-9]{22}$/.test(raw)) return { id: raw };
  let u;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw); } catch (e) { return { error: 'Not a link' }; }
  const host = u.hostname.toLowerCase();
  if (host === 'spotify.link' || host.endsWith('.app.link')) {
    return { error: 'That is a Spotify short link. Open it, then copy the full open.spotify.com track link' };
  }
  if (host !== 'open.spotify.com' && host !== 'play.spotify.com') return { error: 'Not a Spotify link' };
  m = /^\/(?:intl-[a-z-]+\/)?(?:embed\/)?(track|album|playlist|artist|episode|show)\/([A-Za-z0-9]{22})(?:\/|$)/i.exec(u.pathname);
  if (!m) return { error: 'Not a Spotify track link' };
  const kind = m[1].toLowerCase();
  return kind === 'track' ? { id: m[2] } : { error: `That is a Spotify ${kind}, not a track`, kind };
}

// The link we store: the bare track URL, no ?si= (it is a per-share tracking id).
const trackUrl = (id) => `https://open.spotify.com/track/${id}`;

async function fetchJson(url, init) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { ...init, signal: ctl.signal });
    let body = null;
    try { body = await r.json(); } catch (e) { body = null; }
    return { status: r.status, body };
  } finally { clearTimeout(t); }
}

// Client-credentials token, cached per instance until a minute before it expires.
let tok = null;
async function token() {
  if (tok && tok.exp > Date.now()) return tok.value;
  const basic = Buffer.from(`${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`).toString('base64');
  const { status, body } = await fetchJson(accountsBase() + '/api/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  if (status !== 200 || !body || !body.access_token) {
    const e = new Error(status === 400 || status === 401 ? 'Spotify refused the app keys. Check SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET' : `Spotify sign-in failed (${status})`);
    e.status = 502; throw e;
  }
  tok = { value: body.access_token, exp: Date.now() + Math.max(60, (Number(body.expires_in) || 3600) - 60) * 1000 };
  return tok.value;
}

// What the console needs from a track. Artists are joined with ", " (Spotify does not say who
// is featured); `artist` is the first credit, the one the Instagram memory looks up.
function shapeTrack(t) {
  const artists = (t.artists || []).map(a => a && a.name).filter(Boolean);
  const album = t.album || {};
  const imgs = (album.images || []).slice().sort((a, b) => (b.width || 0) - (a.width || 0));
  return {
    id: t.id,
    title: t.name || '',
    artist: artists.join(', '),
    primaryArtist: artists[0] || '',
    album: album.name || '',
    releaseDate: album.release_date || '',
    durationMs: Number(t.duration_ms) || null,
    explicit: !!t.explicit,
    isrc: (t.external_ids && t.external_ids.isrc) || '',
    coverUrl: (imgs[0] && imgs[0].url) || null,
    playUrl: trackUrl(t.id),
  };
}

async function getTrack(id) {
  const call = async () => fetchJson(`${apiBase()}/tracks/${encodeURIComponent(id)}`, { headers: { Authorization: 'Bearer ' + await token() } });
  let { status, body } = await call();
  if (status === 401) { tok = null; ({ status, body } = await call()); }   // a token revoked early
  if (status === 200 && body && body.id) return { track: shapeTrack(body) };
  if (status === 404 || status === 400) return { error: 'Spotify has no track at that link' };
  if (status === 429) return { error: 'Spotify is limiting requests. Try again in a minute' };
  return { error: `Spotify did not answer (${status})` };
}

// One pasted link → { input, ok, track } or { input, ok:false, error }.
async function lookup(input) {
  const p = parseTrackLink(input);
  if (p.error) return { input, ok: false, error: p.error };
  try {
    const r = await getTrack(p.id);
    return r.track ? { input, ok: true, track: r.track } : { input, ok: false, error: r.error };
  } catch (e) {
    if (e.status === 502) throw e;   // the keys are wrong: every link would fail the same way
    return { input, ok: false, error: e.name === 'AbortError' ? 'Spotify took too long to answer' : 'Could not reach Spotify' };
  }
}

const _resetToken = () => { tok = null; };

module.exports = { configured, parseTrackLink, trackUrl, shapeTrack, lookup, _resetToken };
