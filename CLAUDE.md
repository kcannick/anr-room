# Project: The A&R Room

A music-review game. A&Rs rate records 0–9 and predict the room average, scoring on how well
they "read the room." The core is **A&R Daily**, an async daily drop; live rooms and pop-up
event sessions run on the same engine. Points add up on boards (live-computed). It began as a
weekly live broadcast (Wed 7–11 PM ET) with a monthly **Series** feeding **A&R Wars**, an
8-competitor tournament with a cash prize (docs/anr-room-roadmap.md 6.4).

> **NO PRIZES (operator, 2026-10-19 / 2026-10-23, commit 4b9e36c).** Every prize is retired:
> no $500 Monthly A&R Award, no A&R Wars cash, no $1,000 artist Giveaway / Promo Budget /
> Music Tournament, no Wednesday show (and so no Thursday results mail). The tournaments are
> retired with them; their tooling is still in the code, dormant, with its prize defaults
> (`tournament.js` `KIND`, admin.html `TN_KIND_PRIZE`). Cash attracted the wrong players; the
> game is for people who enjoy it. The reward is **recognition**: published boards, and
> something special for the Top A&R of the week (a free ad, an interview, a spotlight).
> Many bullets below were written while the prizes existed. Read every "$500 board",
> "cash-prize board", "$1,000", "Wednesday show" and "A&R Wars seat" there as HISTORY.
> **Boards (operator, 2026-11-22, not built):** lifetime points and windowed points are
> separate numbers. Boards filter by daily / weekly / monthly / quarterly / yearly /
> lifetime / group / series. The Top A&R chart is weekly, Monday to Sunday. The front page is
> a TRAILING 30 CALENDAR DAYS across every session type (daily drops, live, pop-up events), so
> anyone who plays for 30 days can make it.

Operator: Makin' It Magazine (makinitmag.com). The operator is a marketing person and
ex-coder (NOT a developer) who wants a reliable tool, not infrastructure to babysit.

## Tech stack
- Node.js + Express (single server, no framework beyond Express)
- SQLite in dev (`SQLITE_PATH`, default `./anr-room.db`) / Neon Postgres in prod (`DATABASE_URL`)
- Vercel serverless deployment (api/index.js wraps server.js)
- GitHub: kcannick/anr-room
- Email: Resend + Mandrill via email.js
- Frontend: vanilla HTML/CSS/JS (public/play.html, admin.html, overlay.html) — no build step

## Commands
- `node server.js` — run locally (persistent server; this is also how a non-serverless host would run it)
- `npm test` — full suite (scoring.test.js + sidebet.test.js + migrate.test.js + e2e.test.js). **Expected: 0 failed** (1,796 passed as of 2026-10-03; the count grows with features — green is the invariant).
- `node migrate.js` — apply migrations (light, boot-safe)
- `node migrate.js --run-heavy` — apply migrations INCLUDING heavy data work (deploy-time only)
- `node migrate.js --status` — show migration state

## CRITICAL workflow rules (hard-won; do not violate)
- **Never put work that scales with row count on the boot/request path.** A per-user recompute
  in postMigrate on every cold start caused a multi-day production outage. Heavy work is gated
  behind `allowHeavy` (true only from `migrate.js --run-heavy`). This is the #1 rule.
- **Migrations:** numbered sequentially in /migrations, additive (`ADD COLUMN IF NOT EXISTS`),
  statements separated by a line of exactly `--->`. Heavy/destructive conversion goes behind
  the allowHeavy gate. Indexes that depend on a migration-added column belong in the migration,
  NOT the base SCHEMA array in db.js (SCHEMA runs before migrations).
- **Test before delivering.** Keep the suite green (0 failures). Run `npm test` after changes.
- **Mockup-first for UI.** Build/approve a visual mockup before writing front-end code.
  Approved mockups exist (see Design assets below) — build to match them.
- **Live vote split/lean is SEALED until results.** Never expose the room's average or A/B
  split on the overlay or in any liveness feature during an active round — it's what players
  are predicting. Vote COUNT is OK; vote DIRECTION is not. Server-enforced. **Round comments
  fall under this rule too** — "this one's a 9 for me" leaks direction just as surely, so a
  comment body is readable ONLY by its author and the host. There is no public read path.
- **Static files cache aggressively** — test in incognito after deploy.
- **The Vercel function bundle only contains what `includeFiles` names.** The CDN serves
  `public/` directly, so `/landing.html` can be up while `/`, `/daily`, `/admin` and every
  other clean route (served by the function's own `serveStatic`) answer "Not found". That was
  the 2026-09-20 outage: `includeFiles` listed only `assets/**`. It is `{assets/**,public/*}`
  now — keep `public/*` in it, and keep `public/brand` (32MB) out of it.
- **PII discipline:** public/leaderboard/overlay endpoints emit display name + points only.
  Email/phone never leave via a public surface.

## Architecture decisions (settled — don't re-litigate)
- **Stay on managed services (Vercel + Ably when live-push is needed). Do NOT self-host.**
  The operator wants a tool, not ops. $200/mo budget has ample room. Cold-start fragility
  was a code bug (fixed), not an inherent serverless problem.
- **Identity:** `users` is the durable spine (uid, email unique, role). `participants` links a
  user to a session (participant.user_id → users.uid). Votes link via participant_id. The
  profile feature lives on `users`. Display names are NON-unique (disambiguated by photo/
  location/socials).
- **Series leaderboard is LIVE-COMPUTED**, never stored — sum votes.points across a series'
  tagged (non-deleted) sessions, grouped by user. Stays correct through retroactive tagging
  and re-ratification. Never denormalize into a stored rollup.
- **Scaling the leaderboard = PUSH, not caching.** The target is 2,000–5,000 concurrent (a
  celebrity-reviewer scenario). The mechanism is the push migration (Ably): the board
  recomputes only when it actually CHANGES (a round is ratified, ~10x/hour), then is pushed
  to all connected clients at once — so compute cost is independent of viewer count. This
  replaces today's polling (where cost = viewers × poll-rate). Under push, a leaderboard
  cache is unnecessary. STATUS: the push migration (Ably) has SHIPPED — the board recomputes
  on ratify and is pushed to all connected clients, so no leaderboard cache is needed.
- **Series membership = the explicit `sessions.series_id` tag.** Dates/target_sessions are
  DISPLAY ONLY, never filters. qualify_count (per-series) drives the A&R Wars cut.
- **Closing a series is a status flip** (`series.status = 'closed'`); qualifiers are read live
  off the final board. No snapshot/lock needed (the board only moves when tagged sessions get
  new votes).
- **No points for round comments** (decided 2026-07-26). Points on this board are
  accuracy-derived; paying for free text puts non-accuracy points on what was then a CASH-prize board
  (compounding the open attorney item on referral points), rewards volume over quality, and
  scales the host's approval queue with room size. The reward is recognition instead — the
  A&R's name goes to the artist. If it's ever revisited, the only defensible version is
  points when the HOST SHARES a comment (merit-gated, unfarmable), and it belongs in the
  same attorney question as referral points.
- **Legal:** free-entry, skill-only audience competition; artist placement $ and viewer points
  stay walled. SMS marketing consent separate from 2FA (TCPA). Attorney has cleared the prize
  structure; A2P 10DLC registered.
- **Admin:** first account on a fresh install becomes admin (`maybePromoteFirstAdmin`, at
  auth/verify), replacing reliance on `ADMIN_EMAIL` — which stays as a fallback/override.
  SHIPPED (with the profile build).

## Current state (migrations through 056 on main; 057 Indie vs Industry on its branch; suite green)
The **weekly show is feature-complete and prod-verified.** Everything below is on `main` and
live on anr.makinitmag.com.
> **Keep this section honest against git, not against intent.** On 2026-08-05 this file
> claimed 028 had shipped while the migration was still untracked locally and `main` was
> level with `origin/main` — a whole feature, and a migration prod had never run, sitting
> unpushed. "SHIPPED" here must mean pushed to origin, not merely built and green.
- **The daily grade card + the daily email rules** (047, 2026-10-15; built on branch
  `claude/grade-card`, NOT yet merged or deployed when written). Mockup: mim repo
  `docs/mockups/anr-grade-card-round2.html`, options A and C.
  - **Card** (`share-cards.js` `gradePhoto[Story]` / `gradeStats[Story]`): "Do you have a better
    ear than <name>?", the grade, accuracy, and ONLY Bullseye / Sharp / Close (Off and Way off
    are never printed — operator). "$500 cash" in gold (removed 2026-10-23), makinitmag.com/ANR, no QR, no invite
    link, no headcount. A = the A&R's big photo is the top of the card; C = stats-led, small face.
    The A&R picks (`users.grade_card_style`); A needs `users.photo_large_url`, else C.
  - **Big photo:** both crop modals (join.html, play.html) now also send `imageLarge`, the SAME
    crop at up to 1200px (skipped under 800px). The A&R's own crop is the focus point; nothing
    detects faces. Stored on Blob only; every upload replaces or clears it.
  - **Doors:** `/api/card/grade/<day>/<uid>.png?k=` (public, HMAC with NOTIFY_LINK_SECRET, for
    the email `<img>`), `/api/me/grade-card` (own card, download), `/api/me/grade-card/latest`,
    `POST /api/me/grade-card-style` (login only). All 404 before the day PUBLISHES (the seal).
    Account page: "Your grade card" at the top of My results (no separate mockup was made).
    Admin: Users → Edit profile shows the A&R's latest card (preview, look, download):
    `/api/admin/users/grade-card?uid=` (admin only; the style is per download, never saved).
  - **Standing card** (operator, 2026-10-15): the same card ALL-TIME (`standingFacts`: every
    published daily drop rated; grade from the average accuracy of every rated record; the good
    three summed; "Standing · N drops" where the date goes). NO RANK, by decision. `scope=standing`
    on `/api/me/grade-card` and the admin door; the account page and admin panel switch
    Latest day / Standing.
  - **Daily email rules (operator):** `digest_daily` is ON by default but goes ONLY to who rated
    the published drop (results + card; subject "Your A&R grade for <day>: <grade>") or who rated
    none of it but rated the public drop before (`dailyMissedEmail*`, his line: "you missed
    yesterday's drop, but you have time to rate the new ones now"). Missed two in a row = no
    daily mail. `daily_open` is RETIRED except a new account's first 7 days until they play
    (`firstWeek`; an explicit ON no longer widens it). The weekly's default now goes to everyone
    outside the daily reach (`dailyReachSql`: first week or seen in the last 4 days).
- **Reliability spine:** outage fix + self-healing ensureInit + boot-safe deploy-step
  migrations; soft-delete clears live; unique email index. Neon TLS now fully verified
  (`rejectUnauthorized: true`; `PGSSL=no-verify` is the escape hatch). pg BIGINT/NUMERIC
  parsed as JS numbers at the driver (SQLite returns numbers, PG returned strings — the
  mismatch was invisible to the SQLite test suite and produced nonsense share-card ranks).
- **Series layer** (011): series table + `sessions.series_id` + qualify_count; admin UI
  (management panel, inline session tagging, configurable cut, Close series) + public series
  leaderboard on the homepage. Live-computed, never stored (see architecture below).
- **Profile / liveness / homepage** (3.5): profiles on `users` (display name, categories,
  location, IG/TikTok, photo via Vercel Blob; private email/phone/notify opt-in), the
  completeness gate (name + ≥1 category + primary category + location, via
  `isProfileComplete()`), join feed + count-only liveness, single-page session-aware
  homepage, tap-to-start YouTube
  embed. Watch-embed resolves a channel `/live` link to the current live video (or the
  channel-id `live_stream` fallback); the embed shows for live rooms only.
- **Binary ("Verzuz") polls:** full player + overlay + export; split SEALED until ratify.
- **Push migration (Ably):** board recomputes on ratify and pushes to all clients; polling
  drops to a 15s heartbeat when connected, 2s fallback otherwise. No leaderboard cache needed.
- **Growth + monetization + ops:** ~~referral points~~ (RETIRED 2026-11-21 — see the streak
  bullet below); invite-only rooms (unlisted + access code); share cards (Score Card, Top 8
  A&Rs, Top 8 Songs — Satori/Blob) + recap emails (chunked queue); host-only **Song
  Report** (per-round analytics PNGs — rebuilt as the **Track Report**, see below) + a Rounds-tab round-history browser; **Platform
  control panel** (global banners, allowlisted system settings, SMS test) + host defaults
  (per-host watch/submit/description/banner prefills); **Revive ad server** (ads.cannick.com,
  zones 8=lobby/9=game, phase-aware cascade room→Revive→global, iframe-only); **mass
  announcements** (email/SMS to all A&Rs, chunked queue, SMS consent-gated).
- **Scoring (re-locked 2026-07-06):** compare at one decimal, round-HALF-UP via integer math
  (`Math.round((sum*10)/n)/10`); exact-tenths error; BULLSEYE = exact hit only → always 125;
  a 5.65 room average rounds to 5.7 so a 5.7 prediction earns the 100 + 25 bonus.
  **NOTE — rating scale moves 0-9 → 0-10 at v1 launch** (decided 2026-07-09; not built).
  Do it FORWARD-ONLY (per-round scale marker, e.g. `rounds.rating_max` default 10; legacy
  rounds stay 9) — points are accuracy-derived so leaderboards don't break across scales;
  do NOT rewrite history (avoids the heavy per-row migration the #1 rule warns against).
  Scale-relative bits: scoring.js `FAR=5.0` + the grade `acc=100*(1-avgErr/9)`; Song Report
  `Array(10)`/"out of 9"; all "0–9" copy. See the `scoring-scale-0-10` memory for the full plan.

- **Post-show artist workflow** (026): every artist whose record was rated gets their FULL
  Song Report (now the Track Report, below) free by email + the replay link + carousel-post instructions (no price
  / no upsell — operator's call, visibility first; a test asserts the copy stays clean), plus
  a heads-up SMS **queued to a 10AM–10:30PM ET window** (TCPA; the show ends at 11PM so texts
  drain the next morning via the `/api/cron/artist-sms` Vercel Cron — needs `CRON_SECRET`,
  and hourly cron needs Vercel **Pro**). Artist email/phone lands on `rounds` three ways:
  the Drupal ingest payload, the host queue form, or **retroactively** — `round/edit` now
  accepts RATIFIED rounds (descriptive fields + contact ONLY; votes/score/points are never
  writable there). Rounds tab flags ⚠ on any rated round with no contact. Also: an **Asana
  post kit** button (one task/show: Top 8 A&Rs + Top 8 Songs + the top record's report pages
  as real attachments, plus a 16-handle caption) — `ASANA_TOKEN` in env (never the settings
  table), project id in the Platform panel; caption is copyable even when unconfigured.
  `/api/admin/ingest/latest` tightened to platform-admin (it now carries submitter PII).
  Cron drains CLAIM rows (`pending`→`sending`) before sending — Vercel documents that cron
  delivery can double-invoke, and the hourly job overlaps the host's own wrap-up drain.
  **Per-round resend** (`artist-notices/resend`, Rounds-tab 📨): the room-wide queue is
  idempotent by design, so it can NEVER re-send a round that already went out — which is
  right for "run the batch twice" and useless when one address had a typo or bounced. This
  is the only intentional re-send path. It re-reads the destination off the round every
  time (reusing the queued row's stale dest would defeat the point), re-renders the report
  (so comments shared since are included), and UPSERTs the one `uniq_artist_notice` row
  back to pending rather than creating a second. Eligibility is re-checked server-side.
  SMS still obeys the ET window — a resend is not a reason to text at 2AM. `/api/admin/rounds`
  carries per-round `notice.{email,sms}` state (colours the button, labels it send vs
  resend) plus `smsWindow` so the dialog never hardcodes the hours.
  **Operator setup: docs/post-show-setup.md** (env vars, the Hobby-cron deploy trap, Asana).
- **Optional round comments** (027): after locking in, an A&R may leave ONE short note
  (≤500 chars — raised from 280 on 2026-09-02, operator's call: a tweet's length was too
  short to say what they heard AND why, which is the half the artist can use) on a rating round. Own table `round_comments`, never a column on `votes`
  (that table is read by every board sum and ratify recompute). SEALED like the split.
  **REJECT-BY-EXCEPTION as of 029** (operator's call — 027 originally shipped approve-in):
  comments default to `status='shared'` and ride the artist's report email attributed by
  A&R name + role + city; the host's job in the Rounds tab is REJECTING the odd bad one,
  not approving each good one. Approve-in was reversed because host inaction meant nothing
  ever shipped, which kills the feature on any week the queue doesn't get worked. 029
  retired `pending` entirely rather than leaving it as an unused third state — a status
  that still gates sends but nothing produces reads as "held for review" while meaning
  "unreachable". Exactly two states: `shared | hidden`. `hidden` is STICKY across an A&R's
  edit (else editing is a one-click undo of the host's rejection); editing a shared comment
  keeps it shared. **The tradeoff to remember: inaction now ships everything**, and there
  is no unsend — so the artist-notices send panel prints how many comments are about to go
  out, with a link into the Rounds tab, and the confirm dialog repeats it.
  The write window deliberately stays open past ratify and the composer is ONE DOM node
  moved between the locked and results screens (plus a localStorage mirror) — the reveal
  must never eat half-typed work. Versus rounds take no comments. **No points** (see below).

- **Notification contact center** (028): A&Rs choose how they're contacted. Own table
  `notify_prefs (uid, topic, channel, enabled)` — never columns on `users`, because topics
  and channels grow and the audience query must be one set-based `INSERT…SELECT` on BOTH
  dialects (JSON-on-users is where SQLite and PG diverge). **Sparse by design:** a row
  exists only where someone chose, absent rows resolve to the `NOTIFY_TOPICS` catalog
  default via `LEFT JOIN … COALESCE(p.enabled, <literal>)` — so it shipped with **zero
  backfill**, and adding a topic is a constant edit. (Inline the default as a literal;
  `COALESCE(int_col, $n)` can make PG fail to infer a param type.) Topics: `room_live`
  (email+sms, default ON), `digest_daily` / `digest_weekly` (email, default OFF, **no
  sender built** — prefs only). Invite-only rooms deliberately use `room_live` too: an
  unexposed topic that still gates sends is a trap.
  **The bug it fixes:** phone presence *was* consent, re-derived at THREE sites
  (`/api/auth/verify`, `/api/join/verify`, `/api/join/account`), so you could not have a
  number on file and be opted out, and any opt-out was silently reversed by the next join.
  `users.sms_pref_set_at` (non-null = explicit decision) freezes the derivation for that
  user in BOTH directions; `sms_marketing_consent` + `sms_consent_at` stay the TCPA record
  (`sms_consent_at` is never cleared — `sms_optout_at` records the withdrawal). The go-live
  fan-out now reads live consent off `users`, not the per-session participant snapshot,
  which could claim a consent since revoked. **The subscribe moment is a checkbox at
  registration** (all three paths, checked by default); an absent `notifyRooms` writes
  nothing, so older clients never unsubscribe anyone. Manage/unsubscribe links ride the
  go-live, recap and announcement messages, signed with `NOTIFY_LINK_SECRET`
  (`np1.<uid>.<exp>` HMAC, 30d, fragment `#nt=`): **prefs-scope only** — never wired into
  `resolveUserId`/`userFromAuth`, masked contact on read, and it cannot change the phone
  number (a leaked link must not redirect someone's texts). Fails closed when unset;
  minting returns null and footers fall back to a login link. `email_opt_out` is the
  global kill switch and now gates the mass announcement, which previously honored nothing.
  Platform panel has a per-topic audience readout.

- **Charts / "Makin' It HOT 100"** (no migration — pure read layer): an admin-only Charts
  screen that ranks **records** or **A&Rs** over a series, a date range, the last N rooms,
  or all time, and emits three things off ONE query string (so the screen, the CSV and the
  carousel can never disagree): a ranked table, a CSV, and an Instagram carousel of 1080×1440
  PNGs (cover + list slides, 10–20 rows each) through the existing Satori pipeline, plus a
  copyable caption. **Ranking = room average with a MIN-VOTE FLOOR** (operator's call): a 9.0
  from 4 voters must not outrank an 8.6 from 200, but the number PRINTED stays the room's real
  average — so the floor EXCLUDES rows rather than reweighting them into a score nobody voted.
  Excluded rounds come back in their own list and render below a cut line, because a chart
  that silently truncates reads as "this is everything" when it isn't. Versus rounds never
  chart (a split isn't an average). A record replayed in a later room charts once at its best
  showing, with a `plays` count kept in the CSV (`dedupe=0` turns it off). "Room #1s" is the
  top record from each of the last N rooms; a room whose best is under the floor reports null
  rather than dropping out. A SERIES A&R chart reads `SERIES_POINTS_SRC` verbatim so it can
  never disagree with the public $500 board. **Platform-admin only** — it spans every room
  regardless of owner; a per-host flavour would need the scope query filtered by `owner_uid`.
  Endpoints: `/api/admin/charts` (`?format=csv|caption`) + `/api/card/chart?slide=N`.
  **Rebuilt to the brand 2026-10-10** (operator-approved mockup `public/brand/hot100/`): one
  `chartSlide` element, 1080×1350, a sibling of the Daily Countdown — cover (HOT + the count in
  green) · list pages (13° rank blocks, gold at #1 only) · a closing "Ranked by the Makin' It A&R
  Team / Join the A&R Team" slide (`slide = pages + 1`). **Records are RANK ONLY** on the slides
  and in the caption, like the Countdown (scores are private to the Track Report); the A&R chart
  keeps points/accuracy. No $500 pill, no "The A&R Room" eyebrow, no red. The caption follows the
  global caption rules: keyword first line, `Comment #REVIEW` / `Comment #ANR` instead of links,
  no emoji or topic hashtags, @handles on the first 10 rows only (Instagram's mention limit).
  **"Show scores"** (console checkbox → `&scores=1`, 2026-10-12, operator's ask) prints each
  record's average and the band key (`0–2.9 Keep it in the studio` / `3–5.9 Release Ready` /
  `6+ Potential Single`, half-open) on the cover, every page and in the caption; off by default.
  Never applies to the A&R chart. **Min rounds works on both A&R rankings** (2026-10-12): points
  defaults to 0 so a series chart still matches the public $500 board until a floor is set,
  accuracy to 10; the console remembers each separately.
  `CHART_SCALE_MAX` in share-cards.js is the 0–9 ceiling and moves with the 0–10 switch.
  **A month's chart is NAMED FOR ITS PUBLICATION MONTH** (operator, 2026-11-11): the rooms that
  tallied in October are released in November, so `scope=month&month=2026-10` is labelled
  "November 2026" on the cover, in the caption and in the download names; `scope.tallied` carries
  the month counted and the console prints both. The same rule as the daily set's publish date.
  **Notify this list** (054, 2026-11-12, operator: "send email and SMS to everyone who made the hot
  100 list... or any list that I create from chart"; branch `claude/chart-notify-list`): a card at the
  bottom of the Charts screen that emails + texts everyone on the chart ON SCREEN, as it stands. **The
  audience IS the chart's query** — `GET/POST /api/admin/charts/notify` takes the same query string as
  the table, so the card, the CSV and the carousel can never disagree; rows under the floor, reference
  tracks and Versus are out; Room #1s hides the card (not a list of people). **A list's identity is
  `chartListKey(q)`** = what decides MEMBERSHIP (mode, scope, size, floor, dedupe) — order, per-slide
  and show-scores stay out — so "any list I create" is reproducible, and the send history doubles as
  the saved-lists readout ("Lists sent to lately", click one and the screen rebuilds it as it stands
  today, `chApplyListKey`). A records chart reaches the ARTISTS on the rounds (`artist_email/phone`);
  a Top A&Rs chart reaches `users`, skipping opt-outs and bounced addresses, texting only numbers with
  marketing consent. **One message per address** (`chartNoticePlanFrom`, case-blind email, sms.js
  `normalize` phone): an artist with two charting records hears once, about the higher rank; the
  "Who gets what" table says `same as #3`. Merge tokens `[first name] [name] [artist] [title] [rank]
  [chart name] [post link]` (`renderChartTokens`; the post link is also the email's "See the post"
  button). Own queue `chart_notices` + `chart_notice_rcpts` (claimed pending→sending, `UNIQUE
  (send_id, channel, dest)`); the route drains 18s then returns, the hourly `/api/cron/artist-sms`
  drains the rest. **Artist texts keep the 10 AM–10:30 PM ET window** (held, "Send pending texts now"
  on the card); A&R texts go when pressed, like announcements. Artist SMS gets "Reply STOP to opt
  out." unless STOP is already in it; A&R mail/SMS carry the manage-link footers. **A second message to
  the same list is an explicit Send again** (409 without `again:true`; the confirm says when it was
  last sent). **Send test to me** (`/notify/test`) renders the list's #1 to the admin's own email and
  phone, `[TEST]` subject, records nothing. No score, average or vote count rides along unless the
  operator types one. The composer draft is per device (`anr_chnotify_draft`) so changing the scope
  never eats typed work. Platform-admin only. Mockup `public/_mock-chart-notify.html` (approved
  2026-11-12).

- **Staged rounds + one-button show control + host buzzer** (030): a round now opens into a
  new **`listening`** status — the record is on the overlay and in everyone's hands while it
  plays, with NO dial and NO clock — and the host explicitly opens voting when it ends. That
  makes every A&R's voting window identical and stops anyone rating three bars in. The guard
  is real: `/api/vote` requires `status='voting'`, so listening rounds are refused at the
  server, not just hidden in the UI. `listening` needed no schema change (rounds.status is
  free TEXT; a listening round simply has `closes_at = NULL`).
  **One Advance action drives the whole show** — Open Round → Open Voting → Ratify → Open
  Round — implemented ONCE in `advanceRoom()` and called by both the console's big button
  and the Stream Deck, so a physical key and the screen can't drift. **Ratify is
  double-pressed**: first press arms, second commits. The arm lives in the DB
  (`sessions.advance_armed_at` + `advance_armed_round`, 8s window) precisely because Vercel
  may route the two presses to different instances — an in-memory arm would never fire. The
  round id is stored with it so a stale arm can't tally the NEXT song.
  **Stream Deck / external control:** `users.control_key` (per HOST, not per room) →
  `/api/control/{advance,extend,state}`. The key resolves to whichever room that host has
  live (same live-then-upcoming resolution as the host-keyed overlay), so a deck is
  configured ONCE and never re-pointed. GET is accepted deliberately — Stream Deck's built-in
  action and most of its plugins only do GET. **Scope is round control only**: it cannot read
  A&R contact details, change settings, or delete anything, so a leaked key costs a disrupted
  show, not a breach. Revocable + regenerable from the console (rolling invalidates instantly).
  **Host buzzer:** WebAudio in admin.html (no asset files), edge-triggered on the ROUND id so
  it fires once — the clock sits at 0:00 for as long as the host takes to tally and a plain
  `<=0` test would re-fire on every 250ms tick. Last 5s tick; sticky per-device mute. It does
  NOT auto-close the round. Note browsers block audio until the tab is interacted with, so
  the context is primed on first click.
  Tests use a `startVoting()` helper (idempotent — a no-op unless something is listening)
  after each add-round, since adding a record now puts it on deck rather than starting a clock.

- **Review-site submissions straight to the fields** (031): `sessions.ingest_auto` = 1 makes
  the console fill the queue form the moment a push from makinitmag.com/review lands, instead
  of lighting up "Pull latest submission" — one press per song instead of two. Set per room
  (Edit room settings) AND as a **host default** (My rooms → Defaults): the show spins up a
  NEW room every week, so a per-room-only flag is off the week you forget. **Platform-admin
  only to arm** (per room and as a default, re-checked against the live role at creation
  rather than trusted from the stored blob) because the staged payload carries the artist's
  email/phone; turning it OFF is not privileged. It fills the FORM, never the room — "Add &
  open round" still gates what the room sees. **It does NOT make a song openable from the
  Stream Deck**: Advance drives off the server-side queue (`nextStage()` → `none` → 400
  "Nothing queued"), and a filled form is browser text the server has never seen. Delivering
  the push into the QUEUE instead would fix that; the operator chose the form (2026-08-12).
  The newest push always wins (operator's call), so auto-fill can replace a record staged but
  not added — hence the one-press undo, the 2s field flash, and no `focus()` steal. It
  baselines on console open so a record staged before you got there stays behind the button,
  and baselines even when the slot is EMPTY (or the first push of the night gets eaten as the
  baseline). **No submit-link heuristic**: the link decides which pull BUTTON shows, but it
  must never silently override the explicit room toggle — the first pass skipped
  nero.fan-linked rooms and would have read as broken rather than off. The ingest POST
  publishes to live auto rooms on the room's existing Ably channel so it lands in ~1s instead
  of on the console's 15s connected-poll heartbeat. The staging slot is still ONE GLOBAL
  settings row: two pushes before you add = the first is gone, and two auto rooms would draw
  from the same slot — fine for a one-operator show, a per-room queue is a different change.

- **Delete a played round nobody evaluated** (no migration): `round/delete` used to only pull
  a PENDING song off the queue. It now also deletes a round that STARTED but drew ZERO votes
  — the accident one-button Advance makes easy: lean on the key and a record is opened, ended
  and ratified on an empty room, then sits in the numbering, the Rounds tab and the artist-
  notice surfaces forever with no way out (unopen only rescues a `listening` round). A round
  WITH votes is refused at the server: those points are somebody's score on the board, and vaporising them is not an undo — soft-delete the room instead. The delete is one
  transaction (comments → notices → votes → round) and then **closes the gap in the
  numbering**, because idx is assigned at open as (started rounds)+1, so a hole makes the NEXT
  record reuse a number already on the board. It also clears an Advance arm pointing at the
  dead round (else it could tally the next song) and pushes `round` — deleting a started round
  changes what every player is looking at. Console: a red 🗑 in the Rounds tab, offered only
  when `votes === 0`.

- **A&R Wars side contest — "the sidebet"** (033): a free-entry prediction contest at
  **/sidebet**. Entrants pick which songs from the monthly A&R Service Pack will actually be
  **PLAYED** at A&R Wars, put them in order, and the most-right entry wins a sponsor-funded
  cash prize. **Set membership, not ratings** — nothing reads votes, room averages or the
  series board, and **no points are awarded**, so it never touches the $500 board.
  **18 = the bracket** (8 competitors → 4+2 matchups + a 3-poll final = 9 binary polls × 2
  songs), but it is `packs.picks_required`, never hardcoded — it moves if the format does.
  **Winner: most correct** (operator's call — perfect-or-nothing would leave the prize unpaid
  most months). Ties break on **order distance** (Spearman footrule) against the **consensus
  ranking**: the played songs ordered by how many entrants picked them, count-ties broken by
  **CSV row order**, which is why `pack_songs.row_no` is load-bearing and fixed before any
  entry exists. Last resort is earliest `updated_at` — the list that actually competed, NOT
  first submission, or an early throwaway rewritten at the deadline would keep the early
  timestamp as a free option.
  **SEALED like the vote split: pick counts are never emitted before settle.** The tiebreak
  ranking is built from the entries themselves, so a live "340 people picked this" would make
  copying the crowd dominant — every entry converges, every entry ties, and the winner is
  whoever submitted first. There is no public read path and no aggregate in the player payload.
  **Identity is the existing email OTP** (`/api/auth/request` + `/api/auth/verify` reused
  verbatim; phone collected, not verified — email is the unique key an entry attaches to, so
  verifying a phone would prove the wrong fact). An entrant becomes a `users` row with **no
  `participants` row**: a durable verified account that never played a session, which is the
  second job this does — **the contest seeds the audience**. `UNIQUE(pack_id, user_id)` is what
  makes "one entry per person" real rather than a rule in the copy.
  The form is **last** (they've done the picking, so it reads as keeping their work, not a
  toll) and picks stay client-side until the code verifies, so bailing leaves no half-entry.
  Entries are **editable until `closes_at`**, enforced server-side — editable past the first
  song would let someone submit a list they already know the answer to.
  **Admin (platform-admin only; a pack spans no room):** iterations list, create form (title ·
  picks · download link · Wars date · cut-off, plus prize/sponsor/banner), **CSV song loader**
  (row order shown and explained; blocked on blanks, duplicates, or fewer songs than picks),
  and a **settle checklist** that **refuses to run at anything but exactly `picks_required`** —
  a miscount doesn't error, it quietly crowns the wrong person. Settle is re-runnable while
  unsettled so a corrected checklist re-scores everyone.
  **The played set derives**: queuing a Versus matchup from the pack stamps
  `rounds.pack_song_a/b` (validated against the pack linked to THAT room — a foreign id is
  dropped, never stamped), so the 18 fall out of the 9 matchups; the host confirms rather than
  ticking 18 boxes. Hand-typed matchups still work — the checklist is confirm-or-correct.
  **The CSV cannot be replaced once entries exist** (every pick points at a `pack_songs` row),
  and `picks_required` freezes then too. **Sponsor banner reuses the `banners` table**
  (`packs.banner_id`) and play.html's `.ad-slot` treatment on every screen — with **no fallback
  to the global house banner**, because the page says "courtesy of our sponsor". Scoring lives
  in `sidebet.js` (pure, unit-tested like scoring.js). Spec:
  docs/specs/sidebet-contest-spec.md. Mockups: `public/_mock-sidebet.html` (player) and
  `public/_mock-sidebet-admin.html` (console).

- **A&R Daily — the async daily drop** (034 + 035). **SHIPPED and live** — pushed to origin
  2026-09-09 and running daily. (This line read "NOT YET PUSHED" for several days after the
  work actually went out, which is the exact failure the warning at the top of this section
  is about: the claim went stale in the direction that made the file *understate* what was
  live, and a session read it and planned against a deploy that had already happened.
  Re-check against `git log origin/main` before trusting any status word here.)
  This inverts the product: **the daily drop is the thing and
  the live show becomes a special event on top of it.** The bottleneck it fixes is
  post-authentication — someone converts and then has nothing to do until Wednesday, nobody
  can play at work, and artist slots are capped at whatever fits 7–11PM ET.
  **The day is 4–16 records, never a fixed 16** (4 drawn from the free pool + up to 12 paid).
  Nothing hardcodes a count, on either side of the wire.
  - **A drop is a `sessions` row**, not a new entity — `SERIES_POINTS_SRC`, `buildRecap`,
    `cardArsData`/`cardSongsData`, `ARTIST_ELIGIBLE_SQL` and the post kit are all session-keyed,
    so a separate table would mean re-plumbing all of it. `sessions.mode` is a new ORTHOGONAL
    axis, not a fifth `status` (nullable ⇒ every existing row keeps today's behaviour with zero
    backfill — the `visibility`/`ingest_auto` precedent). `sessions.async_state` earns its own
    column because the 9AM→noon gap (tallied but not published) cannot be expressed in `status`,
    and flipping to `completed` at 9AM would trip `playerState`'s recap branch and reveal every
    room average three hours early. It is also the cron's claim token.
  - **The window is absolute epochs, never a duration.** `clampMinutes` pins live windows to
    2–60 minutes; and `opens_at + 21h` would give an 8AM close in spring and a 10AM close in
    autumn. Both ends resolve from ET wall clock (`etEpoch`, two-pass so a DST guess converges).
  - **Per-A&R queue order is a seeded shuffle** (SHA-256 counter mode → unbiased Fisher–Yates),
    a pure function of (uid, session): nothing stored, resume is free, no cursor to go stale,
    and drop-off spreads across the whole day instead of starving whatever sits last.
    **`votes` IS the cursor** — the server returns every record with a `voted` flag.
  - **The seal is STRICTER here than on a live show: omit keys, don't null them.** A
    `room_average: null` is itself a tell once one record tallies. And **no per-record vote
    counts**: across a 21-hour window with everything open at once, "record 7 has 180
    evaluations" is a popularity signal, which is the direction-adjacent inference the rule
    forbids. Only the session-level participant count ships.
  - **Completion bonus** = a `point_events` row, never a multiplier on `votes.points` (which
    would make "max 125" untrue everywhere and multiply NEGATIVE rounds into a penalty).
    `source_uid` is the composite `${session}:${uid}` — a bare uid pays once ever, a bare session
    id pays once per day across all users — and `milestone` is a literal 1, or two racers defeat
    the index and pay twice. **AS OF 2026-10-31 the amount is ONE MORE RECORD AT THE A&R'S OWN
    AVERAGE** (`completionBonusFor`: their vote points on the drop ÷ rounds rated, rounded,
    floored at 0), **paid at the tally** inside the lifecycle's closing step (votes.points do not
    exist before the close), not at the finish instant. The flat 100/75/50/25 tiers by finish
    time are gone — 92% of finishers rate the whole drop in one sitting and nothing downstream
    benefits from an early finish. The 034–048 tier rows stand as paid history; a drop that
    already paid a flat row before its close finishes under the flat rule (`completionBonusMode`,
    `LEGACY_FLAT_BONUS`) so one day is never paid two ways. Copy (operator's words): bar "Rated
    Full Drop for Daily Bonus Points"; results "You averaged 74 points per round & completed all
    rounds. So you get a bonus of 74 Points."; a non-finisher sees what finishing would have added
    (`completionLineText`, also in the digest and My results). The bonus is no longer a panel
    setting (`daily_bonus_tiers` ignored on read, deleted on save).
  - **Report a record** (`round_reports`, `UNIQUE (round_id, participant_id)` so the count is
    PEOPLE not clicks). A reported record counts as HANDLED for the bonus — otherwise reporting
    a dead link honestly strands the reporter one short, which teaches everyone to stay quiet.
    **Capped at 3/day, floored at `min(3, total-1)`** (operator, 2026-09-02): there is no day
    size on which you can report your way to a bonus without rating at least one record.
  - **`/daily` is its own page** (`public/daily.html`), not a branch inside play.html, with the
    join plumbing extracted to **`public/auth.js`** as a pure refactor first. Built to the
    approved design canvas (Archivo 800/900 + Space Mono, the 13° device, gold = money and
    first place only). **No live count, join ticker, giveaway, host message, chime, countdown,
    banner, embedded player or Ably** — a live session is a notification with a link.
    Three mechanisms were ported deliberately: the composer is ONE appendChild-moved node so a
    half-typed note survives the reveal; `cmtPruneDrafts` keeps a SET of the whole day (guarded
    on empty, built as strings) instead of play.html's single key; and the reset edge guards on
    the round id and nothing else, or a background refetch wipes a half-set dial. Draft keys are
    now session-scoped (`anr_cmt_<sid>_<rid>`) because the flat namespace meant whichever
    surface pruned last destroyed the other's drafts.
  - **Noon publish → two INDEPENDENT emails.** The A&R digest (common Top 8 block + a
    personalised round-by-round table for anyone who played) is `notifyAudience()`'s first
    production caller — its `{sql, params}` fragment composes into one set-based
    `INSERT…SELECT`, and `toPg()` numbers `?` TEXTUALLY so the params bind by position in the
    final string. **No per-recipient PNG** (that is ~10 sends per invocation and would never
    finish); the table is HTML. The artist's Song Report is unchanged from 026 in shape —
    only the trigger becomes automatic — and stays separate because **artists are not users**:
    no uid, so no `notify_recipients` row, no `notify_prefs`, no signed manage link. Someone
    who is both gets both, deliberately. Artist notices are **held one hour** past publish
    (`ARTIST_NOTICE_DELAY_MIN`) because 029's reject-by-exception loses its human checkpoint
    under a cron and there is no unsend.
  - **`digest_daily` stays default OFF.** Flipping it turns an opt-in list into a daily send to
    the whole registered base — a deliverability decision disguised as a one-literal change.
    Run a week on a manual list first, then flip as its own commit.
  - **Every queue claims its rows.** `drainArtistEmail` is extracted out of the route WITH the
    `pending→sending` claim it never had (fine when a human clicks, a double-send bug under a
    cron), and the publish claims on `recap_jobs.claimed_at` with a 10-minute staleness escape.
  - **Cards are best-effort; the reveal is not.** The plan said skip the publish entirely
    without `BLOB_READ_WRITE_TOKEN`; that stalls the reveal indefinitely on an env var, which
    is worse than a graphic-less email. The day always publishes and the failure is logged.
  - **Console opens on A&R Daily**; the live-show tooling moves behind a mode switch (a change
    to which screen boots, not a rewrite). `round/edit` gains `play_url` + `artist_note` on its
    DESCRIPTIVE-only allowlist — **fixing a dead link mid-window is the most operationally
    important thing here**, and it cannot round-trip through a CMS. A missing drop renders as an
    incident, not an empty state. **The records table shows each record's score and sorts
    three ways** (drop order · score highest first · countdown lowest first, remembered per
    device) with the play link as a real link — this is how the live countdown show of the
    previous day's drop is run off the console. Ties rank by votes then drop order; an
    unscored record has no rank and sits last.
  - **The schedule moved to the afternoon (2026-09-20, operator's call, standing):** open
    **3:00 PM ET**, close 3:00 PM ET next day, reveal stream 5:00 PM, publish **6:00 PM**,
    artist reports 7:00 PM — `DAILY_SCHEDULE_DEFAULTS` moved with it (15/15/18) so a panel
    "reset to defaults" lands on the same clock. Reason: the
    deadline day gets a full working afternoon, the reminder carries day-of urgency, and
    results go live in the evening. The 9/19 drop that was open at the time was extended by
    a one-off SQL update (no route extends an OPEN day; the panel save only re-stamps cold and
    sealed days). `/api/home` now carries `schedule.{opens,closes,results}Label` and the
    landing page reads every "at <time>" off it — no hardcoded noon anywhere public.
  - **The schedule is a SETTING** (2026-09-15): `DAILY_SCHEDULE_DEFAULTS` (as of 2026-09-20:
    open 3:00 PM ET, close 3:00 PM ET next day = 24h, results 6:00 PM ET (a livestream reveal
    runs at 5PM off the console's post-tally scores), artist reports an hour after
    (`artistDelayMin` 60, the 1-hour hold is now that setting); bonus 100/75/50
    within 6/12/18 HOURS OF THE OPEN, 25 before close) overridden by `settings` rows
    `daily_open_min / daily_close_min / daily_results_min / daily_bonus_tiers`, read via
    `dailySchedule()` (30s per-instance cache). Platform panel → System settings. Saving
    RE-STAMPS every cold drop's window (a cold day is nothing but its window); an open day
    keeps the window it started with, but bonus steps are computed live off `window_opens_at`
    + hours, so a mid-day tier change does apply to finishes after the save. Close at or before
    open = next day; results clamp to ≥ close.
  - **A cold drop can be MOVED to another day** (`/api/admin/daily/move`, 2026-09-11): the
    review-site noon lock-in pressed at 12:01 pushes a day dated TOMORROW, and nothing on the
    console could fix it — a drop runs off `drop_day` + `window_opens_at/closes_at/results_at`,
    which the session-config screen never writes (it writes `scheduled_at` + name, which a drop
    never reads). The move rewrites the window and the rounds with it, restores
    `status='upcoming'`, and opens the drop in the same request when the target day's noon has
    passed (`openAsyncDrop()`, the lifecycle's open step extracted so ONE drop can open without
    running the tick over every day). Refused once `async_state <> 'scheduled'` or any vote
    exists, and when the target day already has a drop. **No console button yet** (mockup first).
  - Setup: **docs/daily-setup.md**. Needs Vercel **Pro** (a `*/5` cron fails a Hobby deploy),
    `DAILY_INGEST_TOKEN` (separate from `INGEST_TOKEN` — different blast radius), `CRON_SECRET`,
    and `PUBLIC_BASE_URL` on anything that is not the production host.
  - **Reference tracks** (035): the operator can hand-add a known record from a major artist
    so A&Rs have something familiar to rate. Fully votable and SCORED; excluded from the
    charts, the Top 8 card and the artist report queue — three separate queries, three
    predicates. A flag, not "has no artist_email": absence of contact already skips the
    report but says nothing about the charts, and a real submission whose artist typo'd
    their address would then vanish from the HOT 100 for the wrong reason. It also SURVIVES
    a Drupal re-push (which replaces the day's records wholesale), with survivors renumbered
    after the batch so idx stays 1..n; a NON-reference hand-add is still cleared, or a record
    typed in while Drupal was down would duplicate when the real day lands.
  - **Results callback** (035): at publish the app POSTs each record's outcome to
    makinitmag (`rated | not_playable | unrated`, plus rating and report counts) so the
    artist status page can confirm a review rather than promise one. **Fires at PUBLISH, not
    at the 9AM tally** — the other side asked for 9AM; the day is scored at 9 but results do
    not reach A&Rs until noon, and handing averages over in that window would put them on a
    public page three hours before the people who rated see them. Retried from its own probe
    (a published day has left the lifecycle's working set), their 404 terminal, gives up at
    24 attempts recorded as `failed` rather than `sent`. Dormant without
    `RESULTS_CALLBACK_URL` / `_TOKEN`, so a preview deploy cannot post into production
    Drupal. Wire contract: **docs/specs/daily-drop-integration-spec.md**.
    **Console readout + backlog re-send** (2026-09-16): dormant and MISCONFIGURED look
    identical from every screen — the day publishes, the A&Rs get their email, and nothing
    says the artists' status pages were never updated, which is how it ran wrong for weeks.
    The daily console's **Submission system** card (`GET /api/admin/daily/results`) prints
    configured / endpoint HOST (never the token) and every published day's result;
    `POST /api/admin/daily/results/resend` sends the backlog. The cron cannot do that
    catch-up: its probe is `results_status IS NULL` under the attempt cap, so a settled
    `failed`/`unknown_day` — or a day that aged past the cap while the URL was wrong — is
    invisible to it forever. The resend route is therefore the ONE place that clears a
    settled marker, safe only because their endpoint is idempotent. Bounded at 10 days a
    press (each is a 10s-timeout POST inside a request), oldest first; refuses 503 rather
    than settling days against an unset URL.
  - **The digest headline was the "no results" bug** (2026-09-09). A&Rs reported emails with
    no results while another replied with their rounds quoted underneath — both true at once.
    The personalised block was correctly absent for anyone who did not play, but the HEADLINE
    was unconditional, so a non-player got "Yesterday's results, <their name>." over the Top 8
    and nothing of their own. Fixed: personalise the greeting only when there is something
    personal beneath it, and say plainly why there isn't when there is not.
  - **Banner + the Live step flow** (2026-09-30, operator's call): `/daily` carries the sponsor
    banner at the TOP of the page (same `#adTop` box and cascade as play.html — `adSlotFor()`:
    the drop's banner_id → Revive game zone → global banner; hidden when nothing is set), and
    rates in the same steps as Live: Rate it → Next → Predict the Average → Lock it in (Back
    keeps both) → note → Next record. Live adopted DAILY's wording (Rate it / Predict the
    Average / Lock it in; Versus step 2 = "Predict the split") — "Room" vocabulary is out of
    the rating steps. Mockup: `public/_mock-daily-banner.html`.
  - **Still open:** `sessions.live_bonus` has no value set (~300 makes one live show ≈ three
    perfect async days; without it the broadcast is decorative on the unified board), the
    scouting-points curve, and Nero retirement (`#btnNeroPull` + the scrape helper are still
    in admin.html — the plan calls for removing them as the first piece of the subtraction
    pass, deliberately not done here since it touches the live console).

- **The A&R Meeting Recap graphics** (036) — **RETIRED 2026-10-02** with the daily stream, along with
  the countdown clip captions and the daily Top 8 cards + post caption: no longer rendered, routes
  and console sections removed, `recap_jobs` columns left in place (additive schema). Kept for history: the daily noon live stream (count down yesterday's
  records, reveal the Top 8 A&Rs, close on the top artists) gets an Instagram Live cover
  (9:16, 1080×1920) and a YouTube thumbnail (16:9, 1920×1080) plus a caption, rendered by the
  daily publish alongside the Top 8 cards and hosted at `daily/<day>/recap-{cover,thumb}.png`
  (`recap_jobs.recap_cover_url / recap_thumb_url / recap_caption`). The DATE is the hero
  field (MM.DD.YY of `results_at` — the day the stream AIRS, not `drop_day`) because it is
  what tells thirty near-identical videos apart. The names panel fills itself: the day's
  artists (IG handle where we have one, else the artist name; reference tracks never print)
  and the Top 8 A&Rs — **artists in DROP order, A&Rs ALPHABETISED, never ranked**, because
  the stream is the reveal and the cover goes up before it. Built to the brand
  (`anr-brand` skill: Archivo + Space Mono, green-only accent, the 13° block/rule/tick/cut)
  in Satori — the first cards on Archivo (`assets/fonts/archivo-v25-latin-{800,900}.ttf`;
  the older DM Sans cards are untouched). Console: the daily screen's graphics card shows
  both with download names, and falls back to a live admin-only render
  (`/api/card/recap-cover|recap-thumb?s=`) when Blob is unset or before publish, so there
  is always a cover; **Copy recap caption** reads the stored text or builds it live
  (`/api/admin/daily/recap-caption`). Same best-effort contract as the Top 8 cards: the
  caption is built first and kept when hosting fails. The Chrome-rendered original lives
  untracked in the main checkout at `public/graphics/` (a local design tool, not app code).

- **Support level on the daily console** (037): `rounds.support_cents` — what the artist paid
  to submit (0 = free, > 0 = paid, NULL = not reported). It arrives as `amount` (dollars) on
  the daily push song object, the hand-built round, and `round/edit` (PATCH-style; blank
  clears). **This is the one exception to "no amounts cross the wire"** (integration spec
  §1/§14), and it exists for exactly one job: on the live recap the operator plays free
  records for a minute, paid records in full, and singles out the day's **top supporter**.
  Top supporter is NOT stored — `/api/admin/daily/status` computes it at read time as the
  record(s) at the day's highest amount (ties all carry it; a day with nothing paid has
  none, so a $0 record is never crowned). NULL is printed as "—", never as Free: the
  console must not guess. Admin-only display — it scores nothing, ranks nothing on any
  board, and the player payload never carries it (tested). Console: a Support column on
  the records table and the builder queue, a gold row + "Top supporter" pill, an
  "Order: support, highest first" sort, and a Support ($) field on the builder form and
  the edit dialog. Drupal sends `amount` on the push (spec §14; `mim_anr_meeting.push.inc`),
  and `POST /api/ingest/daily/support` (same token) takes `{ref, amount}` pairs to backfill
  records pushed before the field existed — per-row reporting, re-runnable, touches
  support_cents only. Run from live Drupal with `terminus drush mim.live -- php-eval` (the
  token stays on the server). One-off on 2026-09-13.

- **Schedule change + results carousels** (038, 2026-09-13). **The daily schedule moved**: the drop
  opens at **12:00 PM ET and closes at 12:00 PM ET the next day** (a 24-hour window; the moment
  the next day opens), the operator runs the **reveal stream at 2:00 PM**, and results **publish
  at 3:00 PM** (digest, artist reports, social posts). Was open noon / close 9AM / publish noon.
  (The times are platform-panel settings — see the schedule bullet above; the carousel work
  here landed alongside that change.)
  **The results carousels**: two Instagram carousels posted after the reveal stream — the day's
  **top record** (trophy · "Top Track" · date; title, artist, handle → the other records
  **ranked WITHOUT scores**, six to a slide, split evenly across as many slides as the day needs
  → "Submit your music / Free Review by the A&R Team", closing line B) and the day's **top A&R**
  (name, city, handle, **the profile photo when there is one** → the other top A&Rs with points
  → "Join the A&R Team / Win $500 as the month's top A&R"). Rendered by the 3PM publish through
  Satori (`shareCards` type `resultsSlide`, 1080×1350) and hosted at
  `daily/<day>/results-{song,ar}-N.png`; `recap_jobs.results_{song,ar}_urls` (JSON arrays, null
  when any slide failed to host) + `results_{song,ar}_caption`. Live admin-only render at
  `/api/card/results?s=&set=&slide=`, captions at `/api/admin/daily/results-caption?s=&set=`,
  the daily status carries `cards.results`. The profile photo is fetched into a data URI at
  render (4s timeout, 3MB cap, best-effort) because Satori cannot fetch. Public surface: display
  name, city, handle, points. Mockup (approved through five rounds of operator comments):
  `public/brand/daily/carousel.html`. The promo brand system (marks, ads, key art, share
  graphics) lives in `public/brand/` — see `docs/promo-asset-list.md`.

- **The winner posts** (RETIRED 2026-10-23 with their routes; history follows) (039, 2026-09-18; simplified 2026-09-21; weekly only 2026-10-03): **Top
  Track / Top A&R of the Week**, one 1080×1350 portrait graphic each, posted as Instagram
  **collab posts** so they land on the winner's own feed. One Satori element, `winnerPost`,
  built to `public/brand/winners/winner.html` after four operator rounds. **The card is the
  person placing:** Congratulations / NAME in caps / "Selected for the next $1,000 Music
  Tournament" (the artist; no song title — "artist name big with Instagram is the important
  thing") or "Selected for the A&R Wars Tournament / $500 Cash Prize!" (the A&R), "@handle" with a drawn
  Instagram glyph under the name (no parentheses), the profile photo top right beside the small
  Meeting header. No
  date, score, grade, bullseyes, city or title on the card; the caption carries the record, the
  numbers, the house comment keyword instead of a link, and at most five hashtags. **The
  winners ARE the weekly report's #1s** (`weeklyReportData`, Monday–Sunday — the ranking the
  weekly live show reads on air), so the posted winner is always the announced one; an
  unsettled week still previews, flagged `settled:false` and warned on the console. Renders on
  demand (`/api/card/winner?week=&post=`, `/api/admin/weekly/winners?week=`), stores nothing.
  **The daily pair was retired 2026-10-03** (the Daily Countdown carousel centres the day's
  winner); the publish no longer renders it, the day render returns 400, and the 039
  `recap_jobs.winner_*` columns stay unused. Console: "Winners of the week" on the daily
  graphics card, week picker defaulting to the last complete week.


- **The Track Report** (no migration, 2026-09-15) — the artist's report, rebuilt around the
  decision. Spec: **docs/specs/track-report-spec.md** (built from the Room Report Redesign
  mockup). The old three pages opened with a big green number and buried the instruction on
  the last card; the report now opens with a sentence the artist can act on — "Release it.
  Don't put money behind it yet." — and the score sits under it as evidence. **What to spend
  (operator, 2026-10-15) replaced that line:** every report gives an amount off the room
  average (`SPEND` in track-report.js, fixed edges, independent of the band edges): under 3
  don't invest · 3–4 up to $300 over the first 3 months · 4–5 at least $300 · 5–6 worth putting
  some money behind, not over $1,000 in 3 months without a response · 6–7 invest at least
  $1,500 · 7–8 work out what you can afford and how long to push it as a single · 8+ the same,
  don't do it on your own (investor or consultant).
  It is the decision headline and always step 02 on the What now page. A dollar
  amount in the email is advice about the artist's own release; the no-upsell test still
  bans anything that sells ours. **The verdict** (2026-10-15, decided 10-14): the score on page 1
  and in the email reads with the MEANING of the average's whole number (`RATING_MEANINGS` /
  `verdictFor` in track-report.js — 6.4 and 6.9 are both "Potential Single", never rounded up),
  replacing "out of 9 · <band>". The band name stays internal (charts, keys). **Every headline
  is derived** in `track-report.js` (pure, `track-report.test.js`) from numbers `songReportData`
  already had: the BAND (edges 3 / 6, the chart key's cuts; `TRACK_BAND_EDGES=a,b` overrides),
  the histogram's SHAPE (consensus / divided / spread / thin — "Agreement, with three
  believers."), the record AGAINST THE ROOM (a marker on the real distribution of everything
  the Meeting has rated, bucketed at 0.5 — replaces "Top 61%", which only flatters below ~25%),
  WHO IT'S FOR (role/city segments as targeting — "Artists. Not managers."), SETUP VS RECORD
  (the prediction gap with a meaning: over-predicted = the packaging oversells), and WHAT NOW
  (three next actions from band + biggest segment gap + prediction direction). Comments get
  their own page(s), attributed name · role · city. The SHARE page carries the title, the
  artist and "N A&Rs heard it" with **no score** — postable at 2.1 or 8.4.
  **Cut on purpose:** "Room favorite · N% scored it 8+", "Top N%", the in-room/remote pool
  tile, the rank-in-session line, gold on medians and modes (gold is money and first place
  only). **The page list varies per record** (`trackReportPages`): a page whose data is
  missing drops out and the rest renumber, so the console fetches `?meta=1` first and the
  queue row's `report_urls` is the record of what went. One element type, `trackPage`
  (1080×1350, Archivo + Space Mono, the [A&R] MEETING / [A&R] ROOM lockup by `sessions.mode`,
  green = scoring, purple = the prediction game, the cut only on the share page). Reference
  tracks are excluded from every denominator. The comparison set is the Meeting's own history
  for a Meeting record (needs 20 rated records before the page shows), the series or every
  live show for a live one. Email rebuilt as a sibling of the site's template (mim
  `docs/mockups/email-template-round1.html`): decision first, the rating as evidence, the
  pages, the comments, the post instructions; still no price or upsell (tested). **Re-laid out
  2026-11-17 (operator):** four sections, each opened by a rule and a heading — intro ("Hi
  <first name>," + the decision), Your Track Report, Hear feedback on records? (the daily
  9 PM ET / 6 PM PT stream, ONE Subscribe on YouTube button), Brand Partnership Opportunity for
  <artist> (the testimonial ask, the site's `mim_wins_anr_pitch()` copy word for word, button to
  makinitmag.com/testimonial/review). ONE big ask per email: the "Share your Track Report"
  carousel request and the mid-report subscribe block are GONE (tested). The SMS says
  "has been rated", never "evaluated live". **Still open (spec §2):** calibrating the band
  edges to the real quartiles — `?meta=1` returns them — and naming the 7+ raters with
  consent; and a hosted report page → `reportUrl` in the §12 callback.

- **The weekly report** (no migration, 2026-09-16) — the screen the Wednesday show is read off.
  `/api/admin/weekly/status` (platform-admin; it spans every host and carries artist handles and
  what they paid) over a **Mon → Sun window keyed on `drop_day`** (was Wed → Tue until the
  69-hour schedule, 2026-09-27) — the day a record OPENED, not
  when it published, so the Tuesday drop's 3PM-Wednesday publish still lands inside the week the
  7PM show reads. The screen defaults to the **last COMPLETE week**, never the one that opened at
  noon the same day. `weekStartFor` / `weekWindow` / `lastCompleteWeekStart` in server.js are the
  only date logic; they anchor on ET noon like every other day helper, so a DST week is still
  seven ET days. Console: `#weekly` in admin.html, reached from the mode switch, reusing the
  daily `.dltable` — the host reads the same shapes on air seven days a week.
  **Top 8 Records**: title, artist, Instagram, day, support, play link, score, ratings. Ranked on
  room average; ties break on ratings, then the earlier drop. Reference tracks and Verzuz rounds
  never chart (same rule as `cardSongsData`). A record pushed on **two days charts once**, at its
  best showing, with `plays` / `alsoOn` keeping the repeat visible — the same title twice in a
  Top 8 read on air looks like the count is broken. **#1 is seeded into the Artist Tournament.**
  **Top 8 A&Rs**: points, rounds reviewed, bullseyes, days played, plus the one line the host says
  out loud. Points are **only what the window paid** — vote points on the week's rounds plus the
  completion bonus those drops paid (`point_events.source_uid` is `'<sessionId>:<uid>'`, the only
  bonus a day owns). **Referral milestones stay out**: series points with no week attached, and
  the seat must be won on the week's listening. Qualified A&Rs only (complete profile, not
  blocked), the $500 board's rule. **#1 takes a seat in A&R Wars.**
  A week whose drops have not all published reports `settled: false` and names the missing days —
  **do not hand out a seat off a week that is still settling.** "Copy the read sheet" on each
  table gives the same rows as plain text for the host's script. No cards, no cron, no send: this
  is a read-only screen, and every query is admin-triggered (CLAUDE.md #1 rule).

- **Referral rework — `/refer`, per-round referral points, 5× scouting, per-user graphics**
  (no migration, 2026-09-18). **RETIRED 2026-11-21 — see "Referral and scouting points retired
  + the streak bonus" at the end of this section; what follows is history.** Two links per A&R, both carrying their `users.uid` (already
  public as the `/u/<uid>` profile URL): **join** = `anr.makinitmag.com/?ref=<uid>` and
  **submit** = `www.makinitmag.com/review?ref=<uid>`. The uid replaces the Drupal uid on the
  scouting link, so an A&R needs no Makin' It account; `creditScoutPoints` resolves by our uid
  first, `drupal_uid` second (older links). Drupal passes `scout.uid` back verbatim (spec §3).
  **A&R referral points** (`creditReferralRounds`, replacing `creditReferralMilestones`):
  the referrer earns **1 point per round the invitee lands within 1.5 of the average**
  (the `close` tier), **only in the invitee's first 30 days** (from `users.first_seen` — when
  the referral happened, not the first vote), **capped at 240 per invitee** for life. Binary
  rounds skipped. `point_events` reason `referral_round`, `source_uid` = `<invitee>:<round>`
  (cap counted with `substr`, not `LIKE` — uids are base64url and may contain `_`). Old
  `referral` milestone rows stay as paid history. The weekly report never sees these (its
  bonus filter is `<sessionId>:<uid>`), which is right: a seat is won on the week's listening.
  **Scouting** = `Math.round(avg × 5)` (7.1 → 36), no floor; the 250-per-point curve is gone.
  **Self-referrals earn nothing** (operator, 2026-09-22): an A&R submitting their OWN record
  through their own link is matched on the artist email (`isSelfScout`, case-blind) — the only
  artist identity the push carries. Attribution still lands on the round (Drupal reports off
  it); the points and the `/refer` artist lane skip it.
  **Attribution** (`attributeReferral`): `ref` resolves to a users.uid first, then the older
  per-session participant code; only a brand-new account, never self, set once. Rides
  `/api/auth/verify` (the `/join` signup — new `ref` field) and `/api/join/verify`. Client:
  the landing page and join page stash `?ref=` under `rt_ref` (session-less — the old
  `rt_ref_<sid>` key died with the session, and a daily drop is a new session every day);
  auth.js sends the per-session key first, `rt_ref` second, and clears both on join.
  **`/refer` page** (now `public/account.html`'s Earn points section — see the account bullet; mockup `design/refer/`): links with copy buttons, the
  two lanes with totals and per-invitee / per-record rows, four graphics. Auth is EITHER token
  (`resolveUserId`) — a daily player holds only a per-session player token, so the page picks
  any `rt_token_*` on the device; with nothing it runs an email-code login. `GET
  /api/me/referrals` (display names only, never email/phone) and `GET /api/card/refer?kind=
  card|story|join|submit` (registered BEFORE the `/api/card/` prefix route, or it 404s;
  `private, no-store`). **The artist lane is sealed**: a scouted record shows its average and
  points only once ratified AND, for a daily drop, published — the 9AM–3PM gap leaks otherwise.
  **Graphics** (`share-cards.js` `refer*`): Satori, Archivo + Space Mono, the 13° cut kept
  BELOW the copy on the two flyers, gold on the $1,000 only, QR as a PNG data URI (rasterised
  from the `qrcode` SVG by resvg), profile photo fetched with a 5s timeout and retried without
  on a decode failure. Copy is the operator's verbatim: "Official A&R", "$1,000 Giveaway",
  "$1,000 Promo Budget". Satori has no inline runs, so the card's statement is laid as wrapped
  words with the money words gold.
  **Announcement merge tokens** (2026-09-18): `[first name]`, `[card link]`, `[submit link]`,
  `[join link]` in the mass announcement's subject and body (`renderNotifyTokens`, case and
  spacing forgiven, unknown brackets untouched; HTML escapes around them and makes link
  tokens anchors). `[card link]` is a **signed `rf1` deep link** into `/refer` (`mintReferLink`,
  same secret and TTL as the `np1` manage link, refer-scope only: `/api/me/referrals` +
  `/api/card/refer` via `X-Refer-Link` / `?rt=`, never `resolveUserId`); without
  `NOTIFY_LINK_SECRET` it degrades to the plain page, which asks for a code. The page keeps
  it in sessionStorage and scrubs the fragment. Console: click-to-insert chips under the
  composer.

- **Sales leads → Asana** (040, 2026-09-19, on main): the platform as a lead source for Mimberships and
  performances. Platform panel card: the **top N% of every ratified rating record** (live +
  daily; reference tracks and Versus out; a re-pushed record counted once at its best), ranked
  on room average, then **collapsed to one task per ARTIST** on their highest record. **Identity is
  transitive** (`leadGroups`, union-find over email / Instagram / name — the first prod run
  made a duplicate when one submission had an email and the next only the name); the ledger
  is looked up by ANY of the group's keys and an extra task the feature made is deleted on
  the next sync (`merged`). **The project is the truth** (2026-09-19, after two racing loops —
  a forgotten tab plus a fresh one — doubled ~115 tasks): every task's notes end in `Lead
  ref: <key>`, the first press of a run `reconcileLeadsProject`s (dedupe by ref keeping the
  newest, adopt unknown tasks, mark hand-deleted rows `task_gid='deleted'` — never
  recreated; an EMPTY project marks nothing), a settings-row lock (`asana_leads_lock`,
  conditional UPDATE) makes a concurrent press a 409, and changing the project setting
  clears the ledger. **Rebuild** (`/api/admin/leads/rebuild`, 2026-09-22): deletes the
  project's tasks in time-boxed presses, clears the ledger when empty, the console then runs
  the ordinary sync — for after a contact backfill regroups artists. The cut is on RECORDS, then artists — an artist whose best sits
  below the cut is not a lead. `pct` is the operator's dial (default 30), never hardcoded past
  `salesLeadsData`. **A min-A&Rs floor (`minVotes`, default 3, 0 = off) is applied BEFORE the
  cut and EXCLUDES rather than reweights** — the charts' rule; the operator's first prod run
  had an 8.0 from one A&R at #1 (2026-09-19). Both dials are on the card. Writes to Asana highest first: project **"A&R Sales Leads"** created on
  the first press and remembered (`asana_leads_project`; an existing project id can be pasted
  in System settings), custom fields **Date played** (date) + **Average score** (number, 1dp)
  created in the workspace if missing and attached to the project. **Custom fields are a paid
  Asana feature** — without them the tasks still go out (score in the name, date in the notes)
  and `fieldsError` tells the card why the columns are missing. Task notes carry contact,
  support level, play link and the artist's other rated records; no price, no upsell (tested).
  **Re-runnable by design:** the `asana_leads` ledger (artist_key → task gid + the record it
  describes) means a second press creates only new artists, UPDATES a task whose artist scored
  higher, skips the rest without touching Asana, recreates a task deleted on their side, and
  never removes an artist who dropped out of the cut. 12 tasks per press AND a 16s write budget from request start (Vercel's 30s cap; the first press also creates the project + fields, and an overrun comes back as a gateway error the console cannot read), the console loops.
  Full scan of rounds, admin-triggered only (rule #1). Tests drive a mock Asana on
  `ASANA_API_BASE` (env override of the API base). Doc: **docs/sales-leads-asana.md**.

- **SMS discipline: conservative transactional texts + the SMS→MMS switch + "send test to
  me"** (no migration, 2026-09-20, operator's call). Carriers bill SMS per SEGMENT, and one
  emoji, em dash or curly quote turns the whole text UCS-2 (70 chars a segment instead of
  160). So: **(1) transactional texts are GSM-7 inside one 160-character segment** wherever
  the message allows — `artistNoticeSmsBody` trims a long title ("..." not "…"),
  `goLiveSmsBody` is plain text (its two links make it an MMS by LENGTH alone); the SMS test
  message is the plain default. **(2) sms.js decides the channel once, for every caller**
  (`shouldSendAsMms`: anything outside GSM-7, or > 160 characters → MMS; `SMS_MMS_AUTO=0`
  turns it off). Twilio sends MMS when a `MediaUrl` rides along, so the switch attaches the
  site mark (`SMS_MMS_MEDIA_URL`, default `<PUBLIC_BASE_URL>/mark-color.png`); the number /
  Messaging Service must be MMS-capable (US/CA). `sendSms` returns `channel`; `sms.test.js`
  (unit + a mock-Twilio wire check on `TWILIO_API_BASE`) is in `npm test`. **(3) The mass
  announcement composer has "Send test to me"** (`POST /api/admin/notify/test`): renders the
  announcement through the same `renderAnnouncement()` the real loop uses (tokens with the
  admin's own name/links, their own manage link), sends to the logged-in admin's own
  email/phone only, `[TEST]` subject prefix, no broadcast or recipient rows, consent gate not
  consulted (their own number), masked destinations in the reply. The composer shows a live
  SMS readout (characters / plain text / segments, or "will send as MMS" and why) that
  mirrors the sms.js rule; the per-recipient footer is not counted, so a message near 160 is
  already an MMS by the time it goes.

- **The 69-hour schedule** (041, 2026-09-27, operator's call — "more production time and
  notification between events"). **SHIPPED 2026-10-01** (PR #12, merged to main). After any deploy of it: the
  schedule must be SAVED once on the platform panel and the livestream link set. Hours after the open: **−1** track list locked
  (review site) · **0** 3PM ET open + A&Rs emailed "voting is open" (new topic `daily_open`,
  email only, **default ON**) · **24** 3PM close + tally + each rated artist gets a heads-up by
  email AND SMS ("rated and will appear on tomorrow's Livestream Countdown", the operator's
  "Tune in for results. Have your fans tune in to participate in the comments." verbatim) ·
  **48** 3PM **Makin' It HOT 100 Daily Countdown** (`DAILY_STREAM_NAME`, one constant shared with the clip captions; `sessions.stream_at`; cover/caption are DATED BY THE DAY THEY POST = `results_at`, the time beside it is the stream's) — the ranked graphics render HERE
  (`recap_jobs.rendered_at`) so clips/carousels can go up after the stream · **69** noon
  results: seal lifts on /daily, A&R digest (now with the stream link, a personal results link
  and "today's records close at 3:00 PM ET — in 3 hours"), artist Track Reports (email only —
  the text went at the close), makinitmag callback. **The seal holds through the stream**
  (operator's call): the page must not spoil the countdown. Three drops are in flight at once.
  Stream/results are a DAY OFFSET after the close day + an ET minute (`daily_stream_days/_min`,
  `daily_results_days/_min`), never a duration (DST). `artistDelayMin` default 60 → 0 (the
  report is 45h after the tally — that IS the rejection window). 041 deletes the stored
  `daily_results_min` / `daily_artist_delay_min` rows so the new defaults apply. Heads-up is its
  own queue (`artist_headsups`), not a second kind on `artist_notices` (whose unique index the
  resend UPSERTs against); it stops sending once the stream has happened. Livestream link =
  `daily_stream_url` system setting. **Deploy note:** a day already open/tallied keeps its old
  results_at until the schedule is SAVED once on the panel (the save re-stamps unpublished
  days); publish renders the graphics itself when the stream step never ran.
  **Week is now Mon → Sun** (`WEEK_START_DOW = 1`, was Wed → Tue): the Sunday drop publishes
  at noon Wednesday, before the show that announces the week. `digest_daily` stays default OFF.

- **The Makin' It Daily Countdown carousel** (no migration, SHIPPED 2026-10-02):
  replaces the daily stream as the results announcement AND replaces the Top Track results
  carousel (the `song` set — the Top A&R `ar` carousel is unchanged). One Instagram carousel,
  **rank only — never a score, average or vote count** (scores are private to the Track Report):
  cover · one slide per record from #N up to #1 · the A&R Team (thanks + "Become an A&R",
  makinitmag.com/ANR) · artists (submit + $1,000 Music Tournament). 8–16 records → 11–19 slides,
  inside Instagram's 20 (`COUNTDOWN_MAX_RECORDS = 17`). **A rank slide never shows the size of the
  field** (operator: "3rd place isn't last unless we say only 3 were racing"): its blocks run from
  its own rank to #1. Every rank slide stands alone, since artists repost only theirs. Order = the
  console countdown sort (average, then ratings, then drop order). Satori element `countdownSlide`
  (share-cards.js), data `countdownCarouselData` + caption `countdownCarouselCaption` (server.js),
  hosted at `daily/<day>/countdown-N.png` in the existing `recap_jobs.results_song_*` columns and
  served by the existing `/api/card/results?set=song` + `results-caption` routes. **The caption
  names nobody** — Instagram stops notifying once a caption mentions more than 10 accounts — so
  artists are tagged on their own slides (the console prints who under each slide) and mentioned
  in comments, FOUR a comment, bottom up (`countdownComments`): "Follow all the artists who made
  the countdown: @a, @b, Name, @c" — names only, no ranks or titles; an artist with two records
  is mentioned once; an artist with no Instagram handle is not mentioned. The caption asks by
  COMMENT KEYWORD, not link ("Comment #REVIEW to Submit Music" / "Comment #ANR to join the A&R
  Team", operator's wording). **Instagram allows 5 hashtags a post** — the keywords count, so the
  countdown carries 3 more (`COUNTDOWN_TAGS`); every other IG caption uses `IG_TAGS` (5). Approved mockup:
  `public/brand/countdown/`. **"HOT 100" is for the MONTHLY countdown post only** —
  `DAILY_STREAM_NAME` is now "Makin' It Daily Countdown".
  **Retired with it (2026-10-02):** the daily Top 8 A&Rs / Top 8 Records cards and their caption,
  the Meeting Recap Live cover / YouTube thumbnail / caption, and the countdown clip captions. The
  A&R digest no longer carries the Top 8 images; it links Instagram ("See the Top Tracks on
  Instagram", @Makinit4indies) instead. The live-show post kit (Asana) still uses the Top 8 cards.
  **Asana (2026-10-02; AUTOMATIC from 042, 2026-10-03):** the daily cron makes ONE TASK PER POST on
  its own once a day's slides render (`advanceDailyAsanaTasks`, queued by `recap_jobs.asana_tasks`
  = '{}' at render/publish; days rendered before 042 are never back-filled; gid saved the moment
  Asana returns it, so a long countdown resumes over several ticks on the SAME task; claimed via
  `asana_claimed_at`; 12 failed attempts then it stops and the console offers the manual button).
  The console shows each task's state with a link. The manual route makes — "Makin' It Daily Countdown —
  <date>" (slides attached in order; notes = caption, the four-artist comments, who to tag on each
  slide) and "Top A&Rs — <date>". `POST /api/admin/daily/asana-task {s, set, taskId?, next?}`
  attaches what fits in 20s and returns `{done, taskId, next}`; the console presses on until done.
  Same `asana_project` setting as the live post kit. The **Top A&R carousel is the TOP 8 only,
  PLACEMENT ONLY** — no points on the slides or in its caption (`RESULTS_MAX_ARS = 8`).
  Its caption lists the 8 by INSTAGRAM NAME (display name when there is no handle), and the post
  is a COLLAB with the #1 A&R with the other seven tagged — the Asana task's notes say who
  (operator, 2026-10-03). The slides' footer reads "Join the A&R Team" over makinitmag.com/ANR (a
  bare URL had no call to action). An Asana task state can carry `replaceGid`: the engine deletes
  that task (Asana trash) before making the new one — how tasks made with old content are redone.

- **Backfill artist contacts** (no migration, 2026-09-22): rounds from before the contact
  fields existed had no email/phone/Instagram, which is what the sales-leads project is worked
  from. Platform panel → "Backfill artist contacts": upload a CSV (`artist, title, email,
  phone, instagram` — the review-site exports merged), `POST /api/admin/rounds/contact-backfill`
  `{contacts, apply}` matches every round missing a field — **the site's own records are always
  in the pool** (an artist's later submission completes their earlier one), the file adds more —
  by the email / handle the round already has (unique identifiers win), then title+artist, then
  artist alone (all levels merge), and fills ONLY blank fields (nothing on a round is ever overwritten; preview first;
  re-runnable). Handles the exports' quirks: leading `'`, `@`, profile URLs → handle, `1`-prefixed
  phones → 10 digits. Platform-admin only (PII across every room).

- **The A&R account — one page with sections** (no migration, 2026-10-01; mockup
  `public/_mock-account.html`). `/account` (`public/account.html`) is the A&R's home:
  a header (photo, name, "Official A&R · city", rank/points pill) over tabs. **Earn points**
  is the default section and IS the old referral page — `/refer` serves the same file, so
  email footers, the signed `[card link]` (`#rt=`) and every link already out still land
  there. Intro copy is the operator's verbatim. **My profile** renders the public record
  from the public `/api/profile?u=` (the same data as `/u/<uid>`). **Edit profile** is NOT
  re-implemented: the tab goes to `/profile` (join.html's edit mode — photo crop, city
  lookup, notification settings and the `#nt=` manage-link mode all live there), which shows
  the same tab strip in edit mode so it reads as one account. The greyed "Sessions" and
  "Rounds" tabs became ONE tab, **My results** (next bullet). **Graphics are SHOWN, not described** (operator: nobody should have
  to download a graphic to see it): `/api/card/refer?kind=&thumb=1&v=` is the SAME Satori
  render rasterised at 432px (`renderPng(type, data, outWidth)`), fetched with the auth
  header and shown as blob URLs one at a time. `v` = `referGraphicVersion(u)`, a hash of
  what the graphic prints (uid, name, role, city, photo): a matching `v` is
  `private, max-age=86400`, anything else and the full download are `no-store`, so the
  cache is per-A&R and a new photo shows on the next visit.
  **Scouting first, and bigger** (operator, 2026-10-02): referring artists to submit is the
  secondary game — the thing an A&R is always doing outside of rating — so the Scout talent
  panel leads (larger heading, signal border, its link inside it, the $1,000 strip) and
  Recruit A&Rs follows, smaller; the submit flyer precedes the join flyer. Copy is the
  operator's verbatim ("Refer artists to submit to earn bonus points. The higher their music
  scores, the more points you get." / "Know someone with a good ear for music? Share your
  Recruit link with them. Earn more points the better they do."). **Top talent scouts** on
  the landing page: `/api/home.topScouts`, the top 3 by lifetime `point_events` reason
  `scout` (complete, unblocked profiles; name/role/city/photo/points/records, nothing
  private), hidden until someone has scouting points. Card names are the operator's:
  **"Official A&R Card - Feed" / "Official A&R Card - Story"**. Nav: home, landing and the
  play page link one "My account"; the daily page's bonus-points CTAs still go to `/refer`.
  A device holding only a per-session player token can use the account page but `/profile`
  still asks for an email code (join.html's edit mode reads `rt_auth_token` only).

- **My results — the results live on the site, the email points at them** (no migration,
  2026-10-02; mockup `public/_mock-account-results.html`). **LIVE: merged to main as PR #16
  on 2026-10-02, which carried the account page (PR #13's commits) with it.**
  The operator's reason: the results email handed an A&R everything, so nothing brought them
  back to the site, where today's records are waiting. Two halves:
  - **`/account#results`** (`GET /api/me/results?week=YYYY-MM-DD`, `arResultsData`). One A&R,
    one week (Monday to Sunday by the day a drop OPENED, `weekStartFor`/`weekWindow`). Top to
    bottom: the OPEN drop (how many they have dealt with, when voting closes, a button into
    `/daily?s=`), the week's four numbers (points, played, bullseyes, grade), then each day
    newest first, opening into the daily page's record table (rating, guess, room average,
    points, completion bonus). Arrows page a week at a time and stop at the week the account
    was made. Earn points stays the DEFAULT tab (operator: the push is on getting people to
    refer artists). Auth is `resolveReferUid` — either token or the signed `rf1` link — so the
    refer-scope link now reads three things: referrals, graphics, own results.
  - **THE SEAL:** a day carries numbers only when `async_state = 'published'` (or a completed
    live session). A closed-but-unpublished day is already tallied in the database, so that
    branch selects COUNTS ONLY ("You rated 5 of 5", when results come out) — never add a score
    column to it. The open drop likewise ships a count and nothing else. Tested at each stage.
  - **NO RANK, by decision** (operator, 2026-10-02): the section shows points; the weekly
    announcement is where rank is REVEALED, and showing it daily would make that an
    announcement of something already known. Not for a day, not for the week. (The header
    pill's series rank and the daily page's own recap screen still show a rank — not changed
    here, operator not yet asked.)
  - **A missed day is listed and carries nothing** (operator: results are for the days an A&R
    took part in, not a history of the platform) — no records, no averages, and it does not
    open. Only public daily drops are listed as missed. A record they skipped on a day they
    DID play shows its average with no points of theirs.
  - **The digest is a HEADLINE now.** `dailyDigestEmailHtml/Text` lost the round-by-round
    table and the Rank tile: points, grade, bullseyes, the completion bonus, one sentence, and
    a green **See your results** button to `accountResultsUrl(base, uid)` =
    `/account#results&rt=<rf1>` (signed per recipient so it lands logged in; plain
    `/account#results` without `NOTIFY_LINK_SECRET`, which asks for a code). account.html
    keeps the section when it scrubs the token from the hash. The Top 8 graphics, the stream
    link and "Rate today's records" are unchanged. A non-player still gets no personal block.
  - The daily page's done, sealed and recap screens link **My past results**; the edit form's
    copy of the tab strip (join.html) carries the tab too.

- **Brevo contact sync** (044, 2026-10-06): two Brevo lists — **Artists** (the operator's
  existing list **119**, `BREVO_LISTS.artists.defaultId`; a setting overrides it) — every played artist, reference tracks out; **email + phone ONLY**,
  operator: round names are unreliable — plus ONE number, `ARTIST_TOP_SCORE`, for segmenting
  good artists: the best room average among records with ≥ `brevo_score_min_ratings`
  ratings, default **5**, NO fallback below the floor (blank = unproven); daily scores only once
  the day is PUBLISHED (the seal)) and **A&Rs** (existing list **111**; every `users` row with an email, **opt-outs
  and blocked NOT filtered** — operator's call, Brevo's unsubscribe governs. Sends name, phone and
  THREE LINKS only (operator 2026-10-09: the full profile was too much): `ANR_CARD_IMAGE` — a
  PUBLIC, non-expiring PNG URL of the Official A&R Card for email blasts,
  `/api/card/anr/<uid>.png?v=<referGraphicVersion>` (800px; prints only public-profile data;
  current `v` = CDN-cached a year, stale `v` = today's card for 1h; blocked/unknown = 404) —
  `ANR_REFERRAL_LINK` (join), `ARTIST_REFERRAL_LINK` (submit)). `brevo_sync` ledger holds a payload
  hash per (list, contact) so only new/changed contacts go; `POST /contacts/import` with
  `emptyContactsAttributes:false`; never removes anyone. Plus a **"Side Bet #N"** list per sidebet iteration
  (email only; N = creation order among packs with entries; created in folder "A&R Program" when
  its first entrant syncs; id in `brevo_list_sidebet_<packId>`). First **Sync now** (Platform
  panel card) creates the attributes; then `runAsyncDropLifecycle` runs it once a day
  (≥23h apart, after 4AM ET; continues on later ticks while `remaining`; failures retry hourly).
  Brevo allows one SMS number per contact, so a phone already claimed (A&Rs first) is left off
  the next contact. `BREVO_API_KEY` env; `BREVO_API_BASE` is the test mock. Doc: docs/brevo-sync.md.
- **The evening clock — daily drop opens 6:00 PM ET, results publish with the countdown post**
  (048, 2026-10-17; branch `claude/ar-program-release-timing-d614ef`, PR #54 open when written).
  Six weeks of prod votes: A&Rs rate when the OPEN EMAIL lands (46% of a day's raters start within
  3h of the open; the peak moved with the open from noon to 3PM), the only self-driven window is
  7–11PM ET, nothing happens 11PM–10AM, audience ~70% Eastern / 20% Central, Wed drops draw the
  most raters and Fri the fewest. The operator's chain (Day 1 = open day): **5PM** Drupal lock +
  push · **6PM open** (email burst lands on the evening window; 7PM collides with the show) ·
  **6PM next day close + tally**, both carousels render AT THE CLOSE (`streamDays 0`) and are held
  privately · **6AM Day 3 = PUBLISH** (`resultsDays 1, resultsMin 6:00`): the Daily Countdown
  POSTS from @makinit4indies via SocialBee (the operator's scheduled Claude job in Chrome) with
  @TheAnRTeam + the top 3 artists as collabs — the post IS the reveal; seal lifts, callback fires ·
  **9AM** Top A&Rs carousel · **3PM** the EMAILS (`artistDelayMin` 540 now holds BOTH the A&R
  mail and the Track Reports) · **4PM** Brevo (`BREVO_SYNC_HOUR`). 36h open→publish, two drops in
  flight. Bonus steps **6 / 16 / 21 h** (midnight / 10AM / 3PM) — RETIRED 2026-10-31, see the 034 bullet.
  **Artist heads-up at the close RETIRED** (operator): the artist hears from the program once,
  with the report; the cron queues no `artist_headsups` (manual send kept). **Three A&R mails:**
  results · missed yesterday · **missed the last two** (`dailyMissedTwiceEmail*`, "get back in the
  game"), then nothing until they rate again; every daily mail carries the Wednesday show line.
  **Weekly mail → THURSDAY noon** (`WEEKLY_SEND_DOW 4`): the results of Wednesday's show (Top 8 +
  the two seats + replay) to EVERY subscribed A&R — `nudge` (non-engaged only, 4-send sunset) is
  OFF. Instagram API caps a carousel at **10 slides**: top 3 individual, the rest grouped ≤4 a
  slide only when needed (mockup `public/brand/countdown/group.html`, Satori build pending).
  048 deletes the stored 09-27 rows. **After deploy: SAVE the schedule once on the panel**, move
  the Drupal lock-in to 5PM, schedule the posting job. Doc: **docs/daily-schedule-2026-10-16.md**.
  **LIVE 2026-10-17** (PR #54 merged, prod verified; mim Live lock 17:00). **Grouped slides BUILT
  the same day** (operator approved the mockup): `countdownSlidePlan(n)` in server.js — one a slide
  while cover + n + 2 ≤ 10, else #3/#2/#1 alone and #n…#4 grouped from the bottom, ≤ `CD_GROUP_MAX`
  (4) a slide, bigger groups first (16 → 4/3/3/3; 8 → 3/2); `countdownSlide` kind `group` (`lo`,
  `hi`, `rows`, `handles`) in share-cards.js, ticks lit as a range, never gold, a long title wraps
  to two lines on the four-up; the Asana notes and the console tag readout list every handle on a
  grouped slide.
  The schedule bullets below describe older clocks.
- **Daily live stream RETIRED from every communication** (no migration, 2026-10-15, operator's
  call; the Wednesday show this bullet describes was itself RETIRED 2026-10-23 — the YouTube
  subscribe line stays, the show line is gone from every mail): the only live stream is **The A&R Room on Wednesday at 7:00 PM ET**, where the week's
  Top 8 are announced and the week's finalist for the $1,000 Music Tournament is picked.
  `WEEKLY_SHOW_LINE` / `WEEKLY_SHOW_CTA` are the ONE definition; the artist heads-up (email +
  SMS) now says "rated · Track Report by email on <day> · Top 8 of the week on The A&R Room
  live, Wed 7PM ET" and stops sending at `results_at` (was `stream_at`); the daily digest and
  the Track Report email carry the Wednesday show line and link; `/api/home` async carries
  `weeklyShow` instead of `streamWhen/streamName`; the `daily_stream_url` setting is now the
  Wednesday show's link (panel label changed). **Kept:** `stream_at` as the time the Daily
  Countdown graphics render (console label "Daily Countdown graphics render at"), the Instagram
  countdown carousel and its Asana task, `DAILY_STREAM_NAME` as that carousel's name. The 041
  bullet below describes the hours as built; its "Livestream Countdown" wording is history.
  **YouTube subscribe touch point (same day):** every recurring mail (daily open, digest,
  weekly update, go-live, artist heads-up email + SMS, Track Report for daily records) and the
  /daily post-close screen carry `SUBSCRIBE_LINE` ("Subscribe to our YouTube channel and hit
  the bell so you're notified when we go live and can see if you made it.") and a "Subscribe
  on YouTube" link to `LIVE_SUBSCRIBE_URL` = **https://www.makinitmag.com/live**, which 301s
  to the channel's live page with `?sub_confirmation=1` (verified; `makinitmag.com.live` is
  NOT a domain). One block, `subscribeBlockHtml('ar'|'artist')` / `subscribeBlockText()`.
  `dailyStreamUrl()` falls back to that URL when the panel setting is empty. The heads-up SMS
  says "subscribe + hit the bell: makinitmag.com/live" and stays inside one GSM-7 segment.

- **Email engagement gate** (043, 2026-10-06). The audit (Mandrill activity export joined to
  users/prefs/votes, per-address table kept local in `docs/reports/`, gitignored): the daily
  "records are open" notice went to every address (~766/day), 4% clicked, 607 of 776 recipients
  had neither clicked nor rated in 30 days. Now: **`daily_open` is default-ON for ENGAGED
  accounts only** — `users.last_seen` within `ENGAGED_DAYS` (30; stamped at login AND at vote)
  or `first_seen` within `NEW_ACCOUNT_DAYS` (14) — an explicit ON keeps it regardless
  (`engagedSql()` composed into `notifyAudience`; `(p.enabled = 1 OR gate)`). **`digest_weekly`
  flipped to default ON with a real sender** (`enqueueWeeklyUpdate`/`drainWeeklyUpdate`, kind
  `digest_weekly`, ref_id = the Monday; queued by the daily cron on Wednesday ≥1PM ET for the
  last complete week; names/ranks only, no scores): by default it goes to the NON-engaged only
  and **sunsets after `WEEKLY_SUNSET_SENDS` (4) sent weeklies with no activity since**
  (counted via `notify_recipients.sent_at > users.last_seen`, index `idx_notify_rcpt_uid`); an
  explicit ON is never sunset. **`users.email_bounced_at`** is set by `noteEmailOutcome` when
  the provider rejects an ADDRESS (hard-bounce/invalid/spam/unsub — `isDeadAddress` in
  email.js; soft bounces never) and every email audience skips it; nothing clears it (email
  is the identity key) — the operator clears by hand. **Every A&R mail carries
  `List-Unsubscribe` + `List-Unsubscribe-Post: One-Click`** → `POST /api/notify/unsubscribe?nt=
  <np1>` sets `email_opt_out` (the global switch — that is what the inbox button means); GET
  redirects into `/profile#nt=`. **Sends are tagged** per stream in Mandrill/Resend
  (`sendEmail(..., { tag, unsubscribe })`: daily_open, digest_daily, digest_weekly,
  announcement, room_live, recap, otp, artist_report, artist_headsup) so provider reporting can
  split by stream. **Mass announcements default to the engaged audience** (`audience:
  'engaged'|'all'` on `notify/start`; the composer's "Send to" select; `notify/audience` reports
  both counts). One-off data pass run against prod the same day: stale pending rows from the
  Aug/Sep broadcasts cancelled, the 7 bouncing addresses stamped, explicit OFF prefs written
  for the 132 accounts with zero opens and no play.

- **Tournament tooling — A&R Wars + the $1,000 Music Review Tournament** (045, 2026-10-07;
  REVERSES the 2026-07-01 "no bracket layer" decision — the operator asked for the layer).
  ONE model keyed on `tournaments.kind` (`ar` | `artist`): `tournament_competitors` (a ROW copied
  from the profile, editable, never written back; `seat` = order filled, drives the weekly
  flyers; `seed` = the bracket), `tournament_matches` (7 rows, 1v8 4v5 3v6 2v7),
  `tournament_subscribers` (the landing page's reminder list — email only, no account, one-click
  unsubscribe), `rounds.tournament_match_id`. Pure bracket rules in `bracket.js` (tested); data +
  routes in `tournament.js`, installed by server.js with the helpers it needs. **A matchup is an
  ordinary binary round** queued by `queueRound()` (the queue-form route refactored into it) with
  `pack_song_a/b` stamped for a pack pick, so Pick the Hits settles off the same rows; **ratify
  decides the match** (`split_a > 50` = A; a 50 or a zero-vote poll leaves it to the host's
  Decide button; a host decision is sticky; override clears everything downstream); the final is
  `final_polls` (3) decided at a majority but the console still asks for poll 3 (the side bet
  needs 18 songs); the final's winner sets `status='complete'` + `winner_competitor_id`, and
  `/api/home.winners` (hardcoded `[]` until now) lists complete tournaments. **The seal holds
  on the public page**: a poll's `split_a` is null until ratified, only the count ships.
  **Graphics are a WEEKLY qualifier series** (operator): one big slot (that week's qualifier) +
  8 small seats (everyone picked so far, silhouettes for the rest); final promo = all 8 filled,
  big slot a question mark + "Who has the Best Ear?" (operator's wording); champion set after;
  $500 printed ONCE per graphic; a one-line premise on every state. Satori elements
  `tournamentFeed/Story/Thumb/Bracket` (purple lockup block — head-to-head), rendered live and
  admin-only at `/api/card/tournament?t=&kind=&filled=&stage=`; Publish hosts to Blob at
  `tournaments/<slug>/<key>-<kind>.png` and makes one Asana task per row (caption per the SEO
  rule, no topic hashtags, ≤4 mentions a comment).
  **The final package** (no migration, 2026-10-14, operator's ask): once all 8 seats are filled,
  each competitor gets their OWN feed + story to post — stage `package` + `featured=N` on the same
  flyer element (them big, all 8 seats, purple ring on theirs, headline "<Name> plays for $500."
  so the amount still prints once, and TWO asks on the field: "RSVP to watch live ·
  <host>/wars" left, "Join the A&R Team · makinitmag.com/ANR" right, where the prize block sits on
  the other states — `d.cta2` in `warsFoot`). Rows `pkg1..8` (`asana:false` — NO Asana task, the
  competitor's post is not the operator's queue; publish hosts the files only). Delivery is
  **`POST /api/admin/tournament/package-send {tournamentId, key, force?}`**: the competitor
  briefing in the operator's words verbatim (`PACKAGE_COPY` — on camera, download the Service
  Pack + pick 18, 3 rounds = 90s / a full song / 3 full songs, 5 songs no repeats, $500 + a
  magazine feature, ties by current-series points, RSVP link, the competitor's PERSONAL join link
  `?ref=<uid>` and review referral link, makinitmag.com/push for Service Pack artists, the daily
  drop, a Bonus Points block, "Reply with your makinitmag.com username so we can add a Win to
  your account", the caption) with **both PNGs ATTACHED** (`sendEmail` now takes
  `opts.attachments`, mapped for Resend and Mandrill; renders on the fly when unpublished, so
  Blob is not a gate). One row per request (the console's "Publish all 8" / "Email every
  competitor" loop); idempotent on `graphics[key].sentAt` unless `force`; `sentTo` is the MASKED
  address. **A heads-up TEXT follows the email** (2026-10-15: "<Wars> #N: we just sent an email
  to <address> with all the details for the tournament. Check Spam and the Promotions tab if you
  don't see it. Good luck!", GSM-7, one segment for a short address else MMS by sms.js, to `users.phone`
  with no marketing-consent gate — their own seat; no phone = no text, state `sms` on the row).
  **"Send test to me"** (`package-test`, 2026-10-15) mails the ADMIN their own copy of one
  competitor's package (`[TEST]` subject, same text) and records nothing — the dress rehearsal the
  operator asked for.
  A competitor with no account (`contact: none`), closed, or bounced is refused with a
  reason — the per-competitor zip (`graphics.zip?key=pkgN`: feed, story, caption) is the hand-DM
  path; the bare zip leaves the package rows out. The round format lives ONLY in the email copy.
  `email_opt_out` is not honoured here (their own participation). Mockup `?stage=package&me=N`
  in `public/brand/wars/flyer-{feed,story}.html`. Public page `/wars` (latest Wars) and
  `/tournament/<slug>` (`public/tournament.html`, 15s refetch while live, no Ably); reminder
  sent by the daily cron `remind_min` before `event_at` (claimed rows, tagged
  `tournament_reminder`) or by hand. Console: the Tournaments mode (setup · field with
  weekly-winner candidates + search · live bracket with Queue matchup / Decide / Override ·
  graphics rows · reminder list + CSV · wrap). Platform-admin only. Spec + API contract:
  **docs/specs/tournament-spec.md**; mockups `public/_mock-tournament*.html`,
  `public/brand/wars/`. Dev seed: `scripts/dev-seed-tournament.js`.

- **Close your own account — Deactivate / Delete** (046, 2026-10-05/06, operator's call).
  Panel at the bottom of `/profile` edit mode (join.html), built to the approved mockup
  `public/_mock-account-close.html` (approved 2026-10-11).
  **"Delete" = ANONYMIZE — "we delete the person, not the history"** (operator, 2026-10-06):
  a true delete would reshape published reports. The A&R's own Delete AND the console's admin
  Delete both run `anonymizeUser` (the admin route used to hard-delete votes).
  Two timestamps on `users`, separate from the admin's `blocked`:
  - **Deactivate** (`deactivated_at`, reversible): nothing removed; off every board, page and
    audience; all tokens revoked. **Logging in with the email code brings it back**, same points.
  - **Delete** (`deleted_at`, permanent, `anonymizeUser`): name, email, phone,
    photo, handles, links, prefs and an unsettled Sidebet entry go; the email becomes
    `deleted+<uid>@deleted.invalid` so the address can sign up fresh from zero. **KEPT:** the
    row, votes, point_events, round_reports, round_comments AND the generic demographics
    (role, categories, city) — they feed the Track Report's averages and "Who it's for"
    segments, and the report is moving onto the site as a live page, so it must not change
    because someone left. A closed account's comment is credited "A&R" · role · city, no name;
    the report's comment query is the one site filtering on `blocked` alone (`closed-ok`).
  - **Both leave the boards** — a closed account can't place on any board.
  - **One predicate:** `activeUserSql(alias)` / `activeParticipantSql(p)` / `userInactive(u)` in
    server.js. Every board, payout (scout, referral), audience, profile and signed link goes
    through it; an e2e guard fails on a hand-written `blocked = 0`. The per-session participant
    boards (live leaderboard, daily "yesterday" board) had NO blocked filter before — they do now.
  - Endpoints: `POST /api/me/account/deactivate {confirm:true}`; `/delete-code` then
    `/delete {code, confirmText:'DELETE'}`. **Account token only** (never a player token or an
    rf1/np1 link); hosts/admins refused. The code is its own otp scope (`__close__`) and is
    NEVER shown on screen on a failed send (sendOtp's login fallback would defeat it).
  - **Brevo:** closing an account deletes the Brevo contact (`brevoForget`, best-effort) and
    clears its `brevo_sync` ledger rows; the sync skips deactivated/deleted accounts (but still
    NOT blocked ones — the operator's Brevo rule). A reactivated A&R re-syncs on the next run.
- **Referral link clicks** (049, built 2026-09-23 as 041, renumbered at merge 2026-10-17): the submit link an A&R shares is now
  `<publicBase>/r/<uid>`, which records the open in `referral_clicks` and 302s (no-store) to
  `https://www.makinitmag.com/opportunities/anr-meeting?ref=<uid>` — the FINAL form URL, with
  `www.` (the bare domain 301s), not `/review` (which only reaches the form through two old
  redirects). One row per (ET day, uid, visitor); visitor = sha256(ip|ua|day)[:32], so the raw
  IP/UA are never stored. Previewers/crawlers are kept as `kind='bot'` rows so the filter can be
  checked; A&Rs only ever see human rows. GET only (HEAD redirects, uncounted); an invalid uid
  still 302s, without the ref; unknown/blocked uids redirect uncounted; the insert is
  best-effort — a tracking failure never stops the artist. **Diagnosis only: clicks award
  nothing** (credit still comes only from a submission Drupal attributes). Links posted before
  this (`makinitmag.com/review?ref=`) go straight to Drupal and are never counted — accepted
  (Kelby, 2026-09-23); no Drupal-side counter. `/api/me/referrals` carries `clicks.{week,total}`
  (last 7 ET days / all time). **On a preview deploy** the link is built off `publicBase()`
  (`PUBLIC_BASE_URL`, else the production host): with it unset, preview-issued links point at
  prod and count there — only for a uid that exists in prod; with it set to the preview host,
  they count in the preview DB. Both are fine for a diagnosis number. Spec:
  docs/specs/referral-click-tracking-prompt.md. The account page (`/account`, which `/refer` serves) prints one line under the scout link
  ("N people opened your link this week · M all time", or "No one has opened this link yet."),
  built to the approved mockup `public/_mock-refer-clicks.html`.
- **The daily drop log** (050, 2026-10-23, operator's ask; branch `claude/daily-drops-activity-log-f33944`,
  NOT merged when written). A **Log** card on the A&R Daily console, for the day the picker shows:
  Received · Opened · voting-is-open email · Closed · Tallied · Graphics rendered · Asana tasks ·
  Revealed · **IG post scheduled** (Countdown, Top A&Rs) · results email · Track Reports ·
  Makinitmag updated, each with an ET time and a detail (counts, failures), oldest first; red =
  30 minutes past due or failed. **Most lines are read off columns that already exist** (published_at,
  rendered_at, the notify/artist queues, the callback); `drop_events` holds ONLY what nothing else
  recorded: each push, the open, the close, the tally (written inside the claim that makes each step
  happen once — a handful of rows a day), and the IG schedule marks. Asana's finish time is
  `asana_tasks[set].doneAt`. Days from before 050 show the PLANNED open/close, tagged "scheduled".
  **The IG lines are written by the daily SocialBee browser automation** (scheduled task
  `socialbee-daily-carousels`, disabled until this deploys) via `POST /api/admin/daily/log/ig
  {s, post: ig_countdown|ig_ars, postAt: 'YYYY-MM-DDTHH:MM' ET, source, url}` from the logged-in
  console (no new secret); the card's "Mark scheduled" is the hand fallback. A re-schedule replaces
  the mark. `GET /api/admin/daily/log?s=`; both platform-admin only. Mockup: `public/_mock-daily-log.html`.

- **"We're live" to the artists** (051, 2026-10-25, operator: the daily drop is now played on a
  live stream). A **Go live** card at the top of the A&R Daily console (mockup
  `public/_mock-live-call.html`): one press emails + texts EVERY artist in the drop — rated or not,
  reference tracks and Versus out — "We're live now reviewing music", linking makinitmag.com/live
  (`LIVE_SUBSCRIBE_URL`). **One message per ADDRESS per press** (`liveCallPlan`: email case-blind,
  phone via sms.js `normalize`; an artist with two records hears once, about the first).
  **Quiet hours do NOT apply** (operator) — the texts go when pressed; every other artist text
  keeps the ET window. Own queue `artist_live_calls` (not `artist_headsups`, whose
  UNIQUE(round_id, channel) is one-per-record-ever), keyed by `call_no` so **Send again** is a
  second press (the server refuses a second press without `again:true`; the card asks twice).
  Rows are claimed pending→sending; `POST /api/admin/live-call {s}` drains leftovers, `GET` is the
  masked recipient list + every press. Each press is a line on the drop Log. Platform-admin only.
  No score, rank or count in the message (the seal).
- **The admin rating window + the live reveal overlay** (no migration, 2026-10-29, operator's
  idea: "live is more important than the post... it's the sales floor"). The operator rates the
  just-CLOSED drop live on stream without skewing anyone. **The public close stays 6PM**; a
  schedule setting `daily_admin_grace_min` (`DAILY_SCHEDULE_DEFAULTS.adminGraceMin`, default 0 =
  off, panel field "Admin rating window after the close", max 12h, must end before the publish)
  keeps the drop rateable for a PLATFORM ADMIN only: `/api/vote` refuses everyone else from the
  close as before, and admits an admin only while `async_state = 'open'` and before close + grace
  (`adminGraceFor`, one rule for the vote route and `asyncPlayerState`, which keeps the admin's
  `queue`/`done` phase and ships `async.adminWindow` to nobody else). **The admin's votes are
  ORDINARY votes** — in the room average, scored by the tally, on the grade card, in the results
  mail, comments to the artist — so nothing downstream changed. The lifecycle's close step waits
  for `dropGraceEndAt()`; render, Asana tasks and publish follow the tally as before, which is why
  the window must sit well clear of the 6AM publish (11PM is the intended setting; check the
  SocialBee task's run time before moving it later). **The reveal:** after each lock-in the daily
  page (admin only, inside the window) shows **Show results** → `POST /api/admin/daily/reveal
  {s, roundId}` computes the round's FINAL result off the live votes (nobody else can vote, his
  was the last: `liveVoteResult` = `roomAverage` + `accuracyPoints`, exactly what `ratifyRound`
  will pay; a per-ROUND letter grade via `roundAccuracy`/`gradeForAccuracy`; the day so far) and
  stores it as the overlay state (`settings` k = `daily_overlay:<uid>`, JSON). `POST
  /api/admin/daily/overlay {s, view: idle|total|report, roundId?, page?}` drives the rest: the
  **Track Report pager** puts one page of the artist's real report on the overlay (`trackReportPages`
  on `songReportData`, which reads votes live, so an unratified round renders). Admin routes take
  EITHER token (`adminFromAnyToken`: account token or the daily page's player token; the role is
  read off `users`). **The overlay** `/overlay/daily?k=<control key>` (`public/daily-overlay.html`,
  vertical 1080×1920 like the Wars overlay, cards inside y 250–1400, WebAudio sound, no gold) polls
  `/api/control/daily-overlay` every 2s through the host's existing Stream Deck control key — no
  admin token in an OBS field — and fetches report pages from `/api/control/daily-report-page`,
  which serves ONLY the round+page the state currently names (a leaked key sees what the stream
  shows, nothing else). The overlay URL is listed under Stream Deck / external control. **Seal
  decision (operator): the stream reveals averages the evening before the 6AM countdown post; the
  post is promotion for the people featured. Do not re-raise.** Supersedes the 10-25 "rate the open
  drop openly" call. No rank anywhere on the overlay (the 10-02 rule). The operator's later verdict
  (10-30): the window was "over-engineered"; what he wanted was DEMO MODE, which became Replay the
  Day (next bullet). The window stays, set to 0. A stable link, `/daily/closed`, 302s to the drop
  in the window, else to the latest closed drop through the replay door (`&replay=1`), and the
  open drop shows an admin-only banner to it (`async.liveReview`). Mockups:
  `public/_mock-daily-reveal-overlay.html`, `public/_mock-daily-grace.html` (+ sample report PNGs
  in `public/_mock-assets/track-report/`).
- **Replay the Day** (053, 2026-10-31, operator: "a mode where a person can replay the day... they
  get immediate results against the actual scores from that day... for everyone, not just admin").
  Any A&R replays a PUBLISHED drop's unrated records for practice: the ordinary `/daily` walk in a
  replay state (`/daily?s=<id>&replay=1`), rate → predict → lock, and the real average comes back
  WITH the lock-in (`/api/vote` → `{replay:true, result:{reveal,total}}`), shown after a short
  delay with the average counting up (operator: "don't just pop up the number"). **Nothing is a
  vote:** ratings live in `replay_votes (uid, round_id)`, which no board, tally, report, email,
  bonus or chart reads; "would have earned" everywhere; `REPLAY_PRACTICE_LINE` ("Practice only.
  No points are awarded.") on the banner, the offer, the mails. **No note box, no report, no bonus
  bar** on a replay round (server refuses both: comment → "Notes go to the artist only on the live
  drop"; `report-round` is closed with the drop for everyone but an admin in the window). **The
  door is explicit:** a published drop is the recap unless `?replay=1` (else the results email
  would land everyone in a walk); `/api/me/state` ships `async.replay {left, walking, admin,
  label, intro, practiceLine}` whenever the A&R MAY replay, and the recap carries
  `recap.replay {points, replayPoints, replayed, grade, bullseyes, rows, standing}` after a
  replay. **Standing is positive-framed** (`replayStanding`: "ahead of N of M A&Rs who rated this
  drop", M = the OTHER raters; the page prints the grade alone when N = 0). **Cap (operator):**
  A&Rs replay drops whose results are within `replayDays` (schedule setting `daily_replay_days`,
  default 7, 0 = off, panel field "Replay the Day window"); **platform admins any closed drop**,
  tallied or tallying (the 10-29 stream demo: Show results + the report pager stay admin-only on
  the same page; an admin on an UNPUBLISHED drop walks it without the door). `replayModeFor` is
  the one rule; `replayJoinOpen` lets someone who never joined the drop join it now (the missed-day
  button). **Doors:** My results (`/api/me/results` day rows carry `replay {left, url}` on a missed
  day or a played day with records left; button "Replay the Day" / "Replay the N you skipped"),
  the recap screen's Replay panel, and the two missed-day mails (`replayBlockHtml/Text`, under the
  main button; absent when the window is 0). Mockup `public/_mock-replay.html` (seven screens, no
  new pages). An anonymous front-page try-it is NOT built (operator "not committed").
  **An admin's replay lock-in fires the overlay reveal** (PR #84, 2026-11-03). **The "now rating"
  strip** (2026-11-04, operator: "show the current song, artist, and IG in the overlay instead of
  having the phone screen on stream... entirely too busy... just title, artist, Instagram"): a
  SEPARATE browser source, `/overlay/daily?view=record&k=<control key>` (listed under Stream Deck /
  external control), for the face-cam scene only — **1920×1080** (that scene's size; it is scaled
  to ~920 wide inside the vertical show, so the type is drawn about twice the mockup's size) — a
  strip across the top of the frame (the bottom of the camera window is the platform's chat),
  title with the artist beside it, the handle on the right, "Now rating · Record N of M". Its own state row
  (`daily_record:<uid>`, `dailyRecordState`), read via `/api/control/daily-overlay?part=record`, so
  the reveal source is untouched. Driven by an admin switch on the daily page, **Record on stream**
  (`anr_rec_stream`, per device): on, every record landed on is posted (`POST /api/admin/daily/
  overlay {view:'record', roundId, position, total}`); off, See results and Exit post `{off:true}`.
  Public promotional fields only — nothing about the room. Mockup
  `public/_mock-daily-nowrating-overlay.html` (over the operator's real scene,
  `public/_mock-assets/scene-daily-live.webp`).
  **The live sequence** (2026-11-13, operator: "Rating: 5 shows up on overlay · Prediction: 4.8
  ... updates live as I move the toggle · Prediction Locked In lock sound · brief processing ·
  reveal with sound effects based on score — Bullseye!"). With Record on stream on, the phone
  posts the admin's OWN rating and prediction as he sets them (`recLive`, the same record route
  with `stage: rating|locked`, slider throttled to ~3/s); the strip shows them as two tiles, a
  green "Prediction locked in" bar at the lock, and after the reveal Average + Points until the
  next record (the reveal route stamps `stage:'result'` on the strip's state; a late lock post
  can never undo it). The strip polls every 0.5s while a record is up. **`?layout=row`** on the
  reveal source turns the tall card into ONE ROW in the slot under the primary 16:9 (x 90–990,
  y 898–1078, the QR card's slot): lock sound → "checking" with ticks → the average counts up →
  the tier call with its own sting (Bullseye fanfare / Sharp / Close / a low drop for Off and
  Way off) → points and grade → gone after ~8s. All sound comes from the reveal source. The
  total and the Track Report pager still use the tall card. **Mandatory stream elements
  (operator) are never covered:** the header, the Submit Music call to action, the primary and
  the secondary 16:9. The game shows on the facecam-large scene only; the Music Video scene is
  Live Feedback Requests and carries no A&R source. The OBS collection is shared with the Live
  Feedback tool (makinitmag.com) — brief, positions and stills for the PC session:
  `docs/obs-handoff/` (also in the Streaming drive, `Review Music/A&R overlay handoff`).
  Mockup `public/_mock-daily-live-sequence.html`.
  **Camera tiles** (2026-11-16, operator: "to the Right and/or left of me"): the streaming PC's
  own song bar (`live-feedback/songbar.html`, Streaming drive) now draws the title for both
  platforms and the QR slot is gone (Submit Music sits there), so the strip and the row reveal
  no longer fit that scene. `?view=record&tiles=side` (same 1920×1080 source, same `part=record`
  state, no server change) draws NO title: Rating left, Prediction right of the host between the
  song bar and the fire meter (y 318–817 of the source), and runs the whole sequence with its own
  sound — Locked, checking, Average counting up, the tier call, Points — holding the result until
  the next record. `&reveal=0` on the reveal source skips the reveal there and keeps the day
  total and report pager. Mockup `public/_mock-daily-cam-tiles.html`.
- **Tournament stream overlay** (no migration, 2026-10-25; branch `claude/wars-stream-overlay`,
  NOT merged when written). `/overlay/wars` (`public/wars-overlay.html`): an OBS browser source,
  **vertical 1080×1920 only** (the stream goes to Instagram Live / TikTok via Restream; the
  operator: "Vertical ONLY"). `view=bracket|matchup|champion|countdown`, one OBS source per view;
  `t=<slug>` or the latest `kind`. Reads ONLY the public `/api/tournament` feed every 2s, so the
  seal is the server's: an open poll shows its vote COUNT, the split appears after ratify (e2e
  asserts the page never calls an admin route). Cards stay inside y 250–1400 (the apps draw over
  the top ~230px and the bottom ~500px). No prize printed. Built to the approved mockup
  `public/_mock-tournament-overlay.html`. The OBS scene collection (8 scenes; audio is the
  operator's RØDECaster, so no audio sources; Social Stream Ninja for comments, alerts, viewer
  total) lives in the Streaming shared drive, `A&R Wars/OBS scene collection/`, not in the repo.

- **Pick the Hits** (055, 2026-11-13; branch `claude/pick-the-hits`, NOT merged when written). The side
  bet without the tournament, at **/hits** (/sidebet still works). **Scoring (operator):** each ballot
  ranks N songs (`picks_required`, set per pack on the console; **default 16** from 2026-11-17 — `HITS_DEFAULT_PICKS`; Pack 12 ran 18); #1 gives a song N points … #N gives 1; songs rank by total (ties:
  how many ballots picked it, then CSV row order); the ballot closest to that order wins — distance =
  sum over the final top N of |ballot position − final rank|, a missing song counts as N+1; ties go to
  the earlier `updated_at` (`sidebet.js` `weightedTally` / `ballotDistance` / `rankByDistance`).
  **Only ballots with a finished A&R Team profile count**, for the winner AND the song ranking.
  `/api/admin/hits/settle` (refused while picks are open; re-runnable) writes `pack_songs.points /
  pickers / final_rank` and `sidebet_entries.correct (= in the top N) / distance / exact / rank`,
  `packs.scoring = 'weighted'`. The old played-set settle is kept for history (`scoring = 'played'`).
  **The page has four states** (`/api/sidebet` → `state`): preregister (no pack open: name, email,
  phone — ALL required, operator 2026-11-13 — into `hits_subscribers`, no email code) · open ·
  closed (results coming + the form) · results (`?pack=<id|slug>`: winner, the Top N by RANK ONLY,
  your own result, then the form or "Pick the Hits" when the next pack is open). Never prints the
  number of entrants. **Two admin sends** on the console's Results & sends card (`hits.js`):
  "the pack is open" (email + text to the list, email to every past entrant, only while open) and
  the public results email (winner, top 10, Notify me / Pick the Hits, Get featured → /push).
  Rows in `hits_sends` (unique per pack/kind/channel/address, claimed before send), so a second
  press reaches only new people; one-click unsubscribe per subscriber; Send test to me; list CSV.
  Mockups: `public/_mock-pick-the-hits-results.html`, `public/_mock-pick-the-hits-landing.html`.

- **Referral and scouting points retired + the streak bonus** (no migration, 2026-11-21, Kelby:
  A&Rs are rewarded for consistent rating and participation, not for promoting the platform;
  branch `claude/no-referral-points-streaks-71f44f`, NOT merged when written). A&R points now come
  only from listening and rating, plus the completion, live-show and streak bonuses.
  **Removed:** `creditReferralRounds`, `creditScoutPoints`/`scoutPointsFor`/`SCOUT_MULTIPLIER`, the
  account page's Earn points section, `/api/me/referrals` (→ `/api/me/account`: header + streak),
  `/api/card/refer`, `/api/card/anr` + Brevo `ANR_CARD_IMAGE`, the refer graphics in share-cards.js
  and `design/refer/`, the homepage Top talent scouts board, the play page's "N credited" counter,
  and `referral_clicks` writes (`/r/<uid>` is a plain 302 to the form, no ref). **Kept:** every
  `referral`/`referral_round`/`scout` point already paid; `?ref=` attribution as history; scout.uid
  accepted on the push and stored, never paid. **The streak** (`sweepStreakBonuses`, run in the
  daily tally right after the completion sweep): a streak day = a public drop the A&R COMPLETED
  (an `async_complete` row); the 3rd drop in a row pays 1 extra completion bonus (that day's), the
  6th 2, the 9th 3…; a missed drop resets to 0; a day with no drop neither counts nor breaks it
  (**assumption, unconfirmed by Kelby**), nor does an unlisted drop or one too small to complete;
  history counts. Ledger `point_events` reason `streak_bonus`, `source_uid` `<drop>:<uid>`. Shown
  as a count on /daily's done screen and My results (`streakFor`); the paid amount shows per day on
  published days only (it is a multiple of the sealed completion bonus). The weekly report counts
  it with the completion bonus. `REFERRALS-NOTES.md` says what retired.
- **Stage, AI and the HOT 100 opt-out** (056, 2026-11-26, operator-approved form questions): the
  daily push (and `/api/ingest/submission`) carries `stage` (released|done|wip), `usesAi` (yes|no,
  also `uses_ai`) and `hot100` (boolean) per song → `rounds.song_stage` / `uses_ai` / `hot100`
  (defaults '' / '' / 1; a missing key = an older site = the same defaults; only an explicit
  false/0/"no" opts out). /daily shows the A&R "Done, not released yet · Uses AI" under the artist
  line (`stage_label` / `ai_label`, null = nothing shown); the hot100 value never reaches a player.
  `hot100 = 0` is ONE predicate, `HOT100_SQL`, on the two HOT 100 builders: `countdownCarouselData`
  (Daily Countdown, ranks close up) and `chartRecords` (every Charts record scope: month, range,
  series, all, Room #1s, CSV, caption, slides, chart notices). Votes, average, points, Track Report
  and the weekly report are untouched; the console marks the row "not on the HOT 100". The
  console's "Pull latest submission" form does not carry the three answers (hand-queued = on).

- **Daily results posts, automated on mim-dev** (no migration, 2026-12-02, operator-approved mockups
  `public/_mock-daily-results-posts.html`; branch `claude/arn-daily-countdown-automation-18ed17`, NOT
  merged when written). Three posts on @makinit4indies per drop: the **countdown is 6 slides** (cover ·
  #N–#4 on ONE grouped slide, at most 5 a group · #3 · #2 · #1 · the new **Submit Music** slide, kind `ad`;
  `countdownSlidePlan`), the **Top A&R post** replaces the Top 8 A&Rs carousel (one `topArPost` image,
  gold TOP / white A&R, 1200px photo, operator's ask "Got a good ear for music? Prove it. Apply for the
  A&R Team"; same `ar` set key and routes), and a **60s story video** rendered on mim-dev from
  `public/brand/daily-results/story.html` (`window.__STORY` + `__render(t)`) with the loudest 60s of the
  #1 record's MP3 (no MP3 → #2's …). Feed for the job: `GET /api/social/daily-results` (+ `/slide`),
  behind **`SOCIAL_FEED_TOKEN`** (503 unset; it carries ranks before the publish, never a public route);
  collabs @TheAnRTeam + top 3 artists, #4 down tagged on the grouped slide, each handle once. mim-dev:
  `~/socialbee/runner/jobs/anr-results.js` (handle check → story render → SocialBee: countdown 6:00,
  story 6:01, Top A&R 9:00 AM ET; category "A&R Daily Drop Results"); `ig-music.js` adds the carousel's
  song by phone on @makinit4indies (switches account and back). Secret `~/.secrets/anr-social-feed.env`.

- **Indie vs Industry + Add from Spotify** (057, 2026-12-08, operator; branch
  `claude/daily-drop-spotify-integration-22e6a4`, NOT merged when written). Mockups:
  `public/_mock-daily-spotify-add.html`, `public/brand/indie-industry/top8.html`.
  - **Two sides per drop:** `rounds.artist_side` = 'industry' (a known record, added on the console) or ''
    (independent: every submission). **Rated BLIND**: the side never rides the player payload.
    Each A&R's order ALTERNATES, industry first, the smaller side SPREAD EVENLY (`interleaveSides`, run
    after the per-A&R shuffle; a one-sided day keeps its pre-057 order exactly).
  - **Every record charts unless flagged:** the old reference-track flag (`is_reference`) is now the
    console's **"Leave off the charts"** checkbox, same exclusions as before (charts, Countdown, Top 8,
    artist report). Industry records CHART; they get no Track Report, heads-up, live call, Brevo row or
    sales lead (`ARTIST_REACHABLE_SQL`). A re-push keeps industry and off-charts records.
  - **Add from Spotify** (`spotify.js`, `POST /api/admin/spotify/lookup`): paste track links (one or up
    to 20), the official Web API (client credentials) fills title, artists (", "-joined), cover
    (`rounds.cover_url`, console only) and a clean play link; the Instagram handle comes from the last
    round with that artist. Fills the form / a checklist; nothing is added until Add. Spotify app
    **GoodEar** on the Makin' It developer account; needs `SPOTIFY_CLIENT_ID` + `SPOTIFY_CLIENT_SECRET`
    in Vercel (unset = the box says so, 503).
  - **Weekly Indie vs Industry Top 8** (`indieTop8` Satori element, `GET /api/admin/weekly/indie-top8
    ?week=&format=png|caption`): the weekly report's Top 8 as ONE 1080×1350 post, each record tagged,
    headline counts the sides, rank only, gold #1 only. Card on the Weekly screen (preview, download,
    caption). The /daily recap does not show the side yet (the post is the reveal).

## What's next (roadmap order)
1. **Public boards** (operator, 2026-11-22; mockup first): the filters (daily · weekly ·
   monthly · quarterly · yearly · lifetime · group · series), the weekly Top A&R chart
   (Mon → Sun) and the trailing-30-day front page, plus the Top A&R of the week recognition.
   Open: what "Group" means. (Tournaments are retired; their follow-ons are dropped.)
2. **Multi-tenant** (docs/multi-tenant-roadmap.md): invite-only hosts, email-only, the
   contact-list thesis. A program of work, not a single task — the next horizon after Wars.
3. **Digest senders** — both shipped: `digest_daily` (033; default ON and narrowed to recent players 2026-10-15) and `digest_weekly` (043,
   default ON for the non-engaged, sunsets after 4). Web push is a third channel on the same
   table, still gated behind the PWA shell.
4. **PWA install + iOS web push** — DEFERRED behind a branding / site facelift pass (which
   gates the install prompt work).
5. **Parked ideas:** host→series default (new rooms auto-tag into the host's active series);
   Versus matchup infographic + a Versus flavor of the Song Report.

## Open product decisions (operator/legal — not code)
- **Artist SMS consent (TCPA):** the review/submission form needs an explicit "you agree to
  a text when your song is played" line before artist texts go out at volume. The 10AM–10:30PM
  ET window is built; the consent basis is not. Attorney item. **Ask the attorney about the
  window itself too** — the TCPA safe harbor is 8AM–9PM in the *recipient's* local time, and a
  10:30PM ET close sends past 9PM to anyone in ET/CT (set 2026-08-01 at the operator's request).
- **VIP gating for the Song Report** (parked): later, only VIP submissions get the report;
  first-timers get it free once with a notice upselling VIP. NOT built — today every artist
  gets it free. See the `postshow-artist-workflow` memory.
- (Closed: the referral-points-on-a-cash-board and private-room-points-toward-the-$500
  questions ended with the prizes, 2026-10-23, and referral points themselves, 2026-11-21.)
- Song Report pricing / which submission tier bundles it.
- Copy-inventory spreadsheet: reconcile the Room/A&Rs terminology sweep against the operator's
  revised docs/copy-inventory.xlsx when returned.
- Before a celebrity-scale event: upgrade Revive's shared hosting (fine at current traffic).

## How a daily set is named (operator, confirmed 2026-10-23 — do not drift)
**A daily set is named and dated by its CALCULATED publish date: the drop day + 2.** A drop that
opens on the 23rd is the 25th's set ("Daily Drop - Oct 25, 2026"; 10.25.26 on the carousels). One
helper, `dailyPublishDay(drop_day)` (with `dailyDayLabel` / `dailyDropName` / `dailySetDate`), feeds
every place a reader sees the set's date: carousels, captions, Asana task names, the results and
open emails, the grade card, My results, the landing page and the daily console. It is CALCULATED
from `drop_day`, never read off `results_at` — a schedule change re-stamps `results_at`, which is how
the Oct 17 and Oct 18 drops both printed 10.20.26. `drop_day` stays the storage and query key (week
windows, the weekly report, sales-lead "Date played" are unchanged). This rule flipped three times
in October (close date → release date → drop day → publish date); check here before changing it.
**Plus a NUMBER (052, operator 2026-10-25):** "Daily Drop #47 · Oct 27, 2026" — the number leads,
the publish date is appended. `sessions.drop_no` is given when the drop OPENS (`assignDropNo` inside
`openAsyncDrop`'s claim: the next after the highest ever, unique index), never changed or reused; a
drop deleted after opening keeps its number and the count skips it; private (unlisted) drops get
none. A default name — ours ("Daily Drop - …") or the review site's ("A&R Daily — Oct 27") —
is rewritten to the numbered name at the open (`isDefaultDropName`); a typed name is left alone.
Deploy note: 052 ran on prod from the PR's PREVIEW build (2026-10-25), before the Oct 26 drop
opened, so #51 and all 51 names were set by hand on 2026-10-27. Counted from the first daily drop ever. `dailyDayLabel(day, dropNo)` / `dailyDropName(day,
dropNo)` / `withDropNo()` put it on every label; the carousel slides print "Drop #47 · 10.27.26"
beside a rank (`dropDateLabel`), the cover "#47 · 10.27.26". Scheduling lines ("post at 6:00 AM on
<date>") stay date-only (`rd.day`). The Track Report keeps the day RATED, unnumbered.

## Copy voice (operator, 2026-08-30)
**Plain and direct. No hip, cultural, or slangy phrasing** in any user-facing text — it reads
as an outsider imitating the culture and costs credibility with exactly the audience the
product needs. Say what the thing is and what the person should do. When the operator supplies
wording, use it **verbatim** rather than improving it. Prefer the literal noun ("songs",
"picks", "entry") over an invented one. Rejected examples, for calibration: "Got a good ear for
music?", "Call all 18 and the money's yours", "surest bet", "dark horses", "your card".

## Design system + assets (match these)
The design system is extracted to `docs/design-system/` (also synced to Claude Design):
`tokens.css` + `ui.css` are the shared source of truth, loaded by all three surfaces.
Match the real tokens: dark purple-black (#0d0b16), green signal (#4bb749), purple accent
(#6d5fe0), DM Sans body + Space Mono for data/labels. For NEW UI, build/approve a visual
mockup first (mockup-first rule above). The original planning docs + approved mockups
(roadmap, audit, series/profile/homepage mockups, binary-poll spec, pre-deploy checklist,
load-test plan) live with the project and remain the reference for anything not yet built —
chiefly the A&R Wars tooling.
