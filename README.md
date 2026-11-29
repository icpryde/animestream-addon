# AniList Reading Steiner

A Stremio / Nuvio addon that shows your AniList lists as catalogs and writes
the episodes you watch back to AniList.

It is a personal fork of [AnimeStream](https://github.com/Zen0-99/animestream-addon)
by Zen0-99, which supplies the anime catalogs and search. Everything about
AniList is new here.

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

## Running your own

1. Create the two KV namespaces and the D1 database named in
   `cloudflare-worker/wrangler.toml`, and put their ids there.
2. Create an AniList API client (AniList → Settings → Developer) with the
   redirect URL `https://<your addon address>/configure`. Put its id in
   `ANILIST_CLIENT_ID`, and your AniList user id in `ALLOWED_ANILIST_USERS`.
3. `npx wrangler secret put SYNC_SECRET` (any long random value), then
   `npx wrangler deploy` from `cloudflare-worker/`, then
   `node cloudflare-worker/upload-to-kv.js filters index titles`.
4. Give the sync job the same two values, as repository secrets `ADDON_URL`
   and `SYNC_SECRET` for GitHub Actions, or in `agent/.env` to run it yourself.
   To let the addon start the GitHub run itself, set `GITHUB_REPO` in
   `wrangler.toml` and store a fine-grained GitHub token that has
   "Actions: Read and write" on that one repository with
   `npx wrangler secret put GITHUB_DISPATCH_TOKEN`. Without it the timer
   alone drives the job.
5. Open `/configure` on the addon, log in with AniList, and install.

## Checks

```bash
node cloudflare-worker/tests/test-tracker.mjs   # offline, the whole tracking pipeline
node cloudflare-worker/tests/check-mapping.mjs  # live and slow: season matching against AniList
node agent/sync.mjs --probe                     # does AniList answer from this machine?
```

---

*The original AnimeStream README follows.*

# AnimeStream Addon

A Stremio addon that provides custom anime catalogs with ratings and metadata from MyAnimeList.

## Features

- 📚 **Pre-bundled Database**: Instant catalog loading with 10,000+ anime series
- ⭐ **MyAnimeList Ratings**: Accurate ratings from the largest anime database
- 📺 **Multiple Catalogs**: Top Rated, Popular, Currently Airing, Seasonal, and more
- 🎭 **Genre Filtering**: Browse by genre, year, or studio
- 🔍 **Search**: Find any anime in the database
- 🚀 **Fast**: Database-first architecture for instant responses

## Installation

### From URL
Add this addon to Stremio using the manifest URL:
```
https://your-deployment-url.com/manifest.json
```

### Local Development
```bash
# Install dependencies
npm install

# Build the database (first time only, takes ~30-60 min due to API rate limits)
npm run build-db:test  # Test mode (100 items, ~5 min)
npm run build-db       # Full build (10,000+ items, ~60 min)

# Start the server
npm start
```

## Catalogs

| Catalog | Description |
|---------|-------------|
| Top Rated | Highest rated anime on MyAnimeList |
| Popular | Most popular anime by member count |
| Currently Airing | Anime currently being broadcast |
| This Season | Anime from the current season |
| Upcoming | Announced upcoming anime |
| New Releases | Recently released anime |

## Filtering

- **By Genre**: Action, Adventure, Comedy, Drama, Fantasy, Romance, Sci-Fi, etc.
- **By Year**: 2024, 2023, 2022, etc.
- **By Season**: Winter, Spring, Summer, Fall

## Streams

AnimeStream is primarily a **catalog addon**. For streams, we recommend also installing:

- **Torrentio** - Torrent streams with debrid support
- **Comet** - Debrid-focused torrent streams

These addons will automatically provide streams for the anime in our catalog.

## API

This addon uses the [Jikan API](https://jikan.moe/), an unofficial MyAnimeList API.

**Rate Limits:**
- 3 requests per second
- 60 requests per minute

## Development

```bash
# Run in development mode (auto-restart on changes)
npm run dev

# Build test database (100 items)
npm run build-db:test

# Build full database
npm run build-db

# Update database with new content
npm run update-db
```

## License

MIT
