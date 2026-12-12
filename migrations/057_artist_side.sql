-- 057_artist_side.sql
-- Indie vs Industry (operator, 2026-12-08). Every daily record is one of two sides:
--
--   rounds.artist_side  'industry' = a known record from an established artist, added from a
--                       Spotify link on the console; '' = independent (every submission, and
--                       every row from before this column existed).
--   rounds.cover_url    the record's cover art from Spotify, shown on the console only.
--
-- Industry records are rated BLIND: the side never reaches a player while the drop is open
-- (the A&R would rate the label, not the record). They chart like any other record: what keeps
-- a record OFF the charts is the existing is_reference flag, now labelled "Leave off the
-- charts" on the console. An industry record gets no Track Report and no artist message (it
-- has no artist contact, and the artist did not submit). Each A&R's order alternates the two
-- sides, industry first, the smaller side spread evenly (asyncQueueOrder).
--
-- Additive with constant defaults; zero backfill; nothing scales with row count; boot-safe.
ALTER TABLE rounds ADD COLUMN IF NOT EXISTS artist_side TEXT NOT NULL DEFAULT ''
--->
ALTER TABLE rounds ADD COLUMN IF NOT EXISTS cover_url TEXT
