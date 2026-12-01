# AniList Reading Steiner

A Stremio / Nuvio addon that shows your AniList lists as catalogs and writes
the episodes you watch back to AniList.

It began as a fork of [AnimeStream](https://github.com/Zen0-99/animestream-addon)
by Zen0-99. The search index of about 7,800 titles is still that project's;
the rest was rewritten or added here.

## What it adds

- **AniList lists as rows**: Watching, Planning, Completed, and any custom
  list. Each row says where you are ("Watched 8/13 · Next: S1 E9").
- **Episode tracking**: starting an episode in Stremio or Nuvio updates your
  AniList progress. A play is kept in a queue until AniList has accepted it,
  with retries for up to three days.
- **Season matching**: the app's "season 4 episode 13" is matched to the right
  AniList entry and episode (cours, split seasons, absolute numbering, sequels).
- **Pages for everything**: entries without an IMDb id (OVAs, specials, some
  films) still open, built from Kitsu.
- **Rows from AniList, refreshed daily**: Trending Now, Most Popular, Top
  Rated, Season Releases, Currently Airing, and four film rows (New, Popular,
  Top Rated, Upcoming).
- **Search by any title**: English, romaji, Japanese and common short names.
- **Counts set by hand**: + and − on the settings page, for what the apps
  cannot report.

Tracking goes one way, from the app to AniList. The apps do not let an addon
set their own "watched" marks.

## How it is put together

AniList turns away every request that comes from Cloudflare, so the work is
split in two:

- **The addon** (`cloudflare-worker/`) runs on a Cloudflare Worker. It serves
  the catalogs and pages, receives the "episode started" signal, and keeps a
  queue. It never talks to AniList.
- **The sync job** (`agent/sync.mjs`) runs anywhere that is not Cloudflare.
  Each pass asks the addon what needs doing, does it against AniList, and
  reports back. Here it runs on GitHub Actions
  (`.github/workflows/anilist-sync.yml`): the addon starts a run the moment
  an episode begins, and a timer every fifteen minutes catches anything
  missed. `node agent/sync.mjs --loop 60` runs it on a Mac or a server
  instead.
- **Two refresh jobs** keep the data current: `daily-rows.yml` rebuilds the
  rows from AniList every day, and `weekly-update.yml` refreshes the search
  index and the season matching table, runs the tests, and redeploys.
- **Posters with titles** are a switch on the settings page. The rows use
  AniList's cover art; with the switch on, a card whose IMDb id has a poster
  with the title on it uses that instead. The rows build checks daily which
  ids do. The choice is saved with the login (`POST /api/prefs`), not in the
  addon's address, so it applies everywhere without reinstalling.
- **Title logos too dark to read** get a lighter copy. A card carries its
  title as artwork (a logo) for the highlighted card, and some logos are
  black lettering made for a white poster. `scripts/build-logos.mjs` checks
  each logo once (weekly, for new ones), and where it is too dark saves a
  lighter copy in `data/logos/`; those cards and pages use the copy. The
  rules are in `scripts/logo-light.mjs` and lean towards leaving a logo
  alone. An app only shows it where it takes the card's art from this addon:
  in Nuvio that means this addon sits above Cinemeta in the addon list, or
  "Prefer meta from external addon" is off.
- **Films open by IMDb id** wherever one exists, because that is what makes
  Stremio and Nuvio show their full page (cast, trailers, more like this).
  The id table the addon starts from knows about two films in three;
  `scripts/find-film-ids.mjs` looks up the rest each week (by AniList id,
  then by title, year and running time) and keeps them in
  `data/film-ids.json`. A wrong match can be corrected there under `fixed`.

## Running your own

1. Create the two KV namespaces and the D1 database named in
   `cloudflare-worker/wrangler.toml`, and put their ids there.
2. Create an AniList API client (AniList → Settings → Developer) with the
   redirect URL `https://<your addon address>/configure`. Put its id in
   `ANILIST_CLIENT_ID`, and your AniList user id in `ALLOWED_ANILIST_USERS`.
3. `npx wrangler secret put SYNC_SECRET` (any long random value), then
   `npx wrangler deploy` from `cloudflare-worker/`, then
   `node scripts/build-rows.mjs` and
   `node cloudflare-worker/upload-to-kv.js rows filters index titles`.
4. Give the sync job the same two values, as repository secrets `ADDON_URL`
   and `SYNC_SECRET` for GitHub Actions, or in `agent/.env` to run it yourself.
   To let the addon start the GitHub run itself, set `GITHUB_REPO` in
   `wrangler.toml` and store a fine-grained GitHub token that has
   "Actions: Read and write" on that one repository with
   `npx wrangler secret put GITHUB_DISPATCH_TOKEN`. Without it the timer
   alone drives the job. The refresh jobs need repository secrets
   `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
5. Open `/configure` on the addon, log in with AniList, and install.

## Checks

```bash
node cloudflare-worker/tests/test-tracker.mjs   # offline, the whole tracking pipeline
node cloudflare-worker/tests/check-mapping.mjs  # live and slow: season matching against AniList
node agent/sync.mjs --probe                     # does AniList answer from this machine?
```
