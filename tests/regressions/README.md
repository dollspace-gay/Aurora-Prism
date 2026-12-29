# Real-Testing AT Protocol Regression Reproducers

Saved real-interface failure reproducers discovered via the `real-testing` workflow against live PostgreSQL, Redis Streams, and the compiled `dist/index.js` Aurora-Prism AppView server, validated against official `@atproto/api@0.34.3` lexicons and AT Protocol specifications.

## Prerequisites

1. Build the production bundle:
   ```bash
   npm run build
   ```
2. Start PostgreSQL (schema pushed via `npm run db:push`), Redis, and `dist/index.js` with `TYPESCRIPT_WORKERS_ENABLED=true`.

## Replay Command

```bash
APPVIEW_URL=http://127.0.0.1:15000 \
DATABASE_URL=postgresql://postgres@127.0.0.1:15432/atproto \
REDIS_URL=redis://127.0.0.1:16379/0 \
SESSION_SECRET="9X2kP7mQ4vL8nR1zW5yB3cF6hJ0tD8uA4gE2wK9pM3xZ" \
node tests/regressions/real-testing-atproto-reproducers.js
```

## Covered Reproducers

- **R01**: `GET /ready` fails permanently with `503` (`pool.query is not a function` due to `db as unknown as LegacyPool` in `server/db.ts`).
- **R02**: `GET /.well-known/did.json` fallback omits `verificationMethod` (`#atproto` Multikey) even when `APPVIEW_PRIVATE_KEY_PATH` is configured.
- **R03**: `processProfile` overwrites an already-verified handle in `users.handle` with `handle.invalid` whenever PLC DID lookup misses or times out.
- **R04**: Liking and reposting the same post throws a `23505` unique violation on `post_viewer_states`, rolling back the second interaction silently.
- **R05**: Authenticated `app.bsky.actor.getProfile` fails to populate `viewer.following` / `viewer.followedBy` because `profile-builder.ts` defines a stub `getAuthenticatedDid(req)` that ignores `Authorization` headers.
- **R06**: `app.bsky.feed.getTimeline` omits the authenticated user's own posts (`storage.getTimeline` only queries `followingDids`).
- **R07**: `app.bsky.feed.searchPosts` (`pool.query is not a function`) and `app.bsky.actor.searchActors` (unconditional `pg_trgm` `similarity()` without fallback) crash with HTTP 500.
- **R08**: Non-timestamp `cursor` query parameters crash XRPC pagination endpoints with HTTP 500 (`DateTimeParseError`) instead of HTTP 400.
- **R09**: Out-of-order likes arriving before the target post leave `likeCount = 0` permanently after the post arrives.
- **R10**: Commit `action: "update"` on mutable records (`list`, `feed.generator`, `post`, `starterpack`) silently fails to update due to plain `INSERT` + swallowed `23505`.
- **R11 & R12**: Two `WebSocketServer({ server: httpServer, path })` instances on `httpServer` collide on `upgrade`, causing HTTP 400 on `/xrpc/com.atproto.label.subscribeLabels` (which also sends JSON text instead of binary DAG-CBOR) and `WS_ERR_UNEXPECTED_RSV_1` stream corruption on `/ws`.
- **R13**: `@atproto/api@0.34.3` Lexicon output schema violations on `app.bsky.notification.getPreferences`, `app.bsky.labeler.getServices`, `app.bsky.graph.searchStarterPacks`, `app.bsky.unspecced.getPostThreadV2`, and `app.bsky.unspecced.getTrendingTopics`.
- **R14**: AppView returns `501 NotImplemented` for `app.bsky.graph.mute*` and `app.bsky.bookmark.*`, and misroutes `com.atproto.moderation.createReport` under non-existent `app.bsky.moderation.createReport`.
- **R15**: Express `'extended'` query parser (`qs` default `arrayLimit: 20`) coerces valid 21–25 item XRPC query arrays (`app.bsky.feed.getPosts?uris=...`, `app.bsky.actor.getProfiles?actors=...`) into plain numeric-keyed objects, causing `HTTP 400 InvalidRequest` on spec-valid batch requests.
