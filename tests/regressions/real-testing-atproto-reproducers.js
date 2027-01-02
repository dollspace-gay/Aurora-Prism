#!/usr/bin/env node
/**
 * Real-Testing Reproducible Failure & ATProto Spec Regression Suite
 *
 * Drives a real running Aurora-Prism AppView HTTP/WebSocket instance, real PostgreSQL,
 * real Redis Streams, and (optionally) a real ATProto binary CBOR firehose relay.
 *
 * Usage:
 *   APPVIEW_URL=http://127.0.0.1:15000 \
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:15432/atproto \
 *   REDIS_URL=redis://127.0.0.1:16379/0 \
 *   SESSION_SECRET="<32+ char high-entropy secret without weak substrings>" \
 *   node tests/regressions/real-testing-atproto-reproducers.mjs
 *
 * Exit code:
 *   0 when all regressions are resolved; 1 while any confirmed failure reproduces.
 */

import zlib from 'zlib';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import Redis from 'ioredis';
import WebSocket from 'ws';
import { cborDecodeAll } from '@atproto/lex-cbor';
import {
  Repo,
  MemoryBlockstore,
  WriteOpAction,
  blocksToCarFile,
} from '@atproto/repo';
import { Secp256k1Keypair } from '@atproto/crypto';
import { lexicons } from '../../node_modules/@atproto/api/dist/client/lexicons.js';

const APPVIEW_URL = process.env.APPVIEW_URL || 'http://127.0.0.1:15000';
const APPVIEW_WS = APPVIEW_URL.replace(/^http/, 'ws');
const DATABASE_URL =
  process.env.DATABASE_URL || 'postgresql://postgres@127.0.0.1:15432/atproto';
const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:16379/0';
const SESSION_SECRET = process.env.SESSION_SECRET || '';

if (!SESSION_SECRET) {
  console.error(
    'ERROR: SESSION_SECRET env var is required to mint test sessions.'
  );
  process.exit(2);
}

const db = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
const redis = new Redis(REDIS_URL);

const ALICE = {
  did: 'did:plc:regalice234567234567234a',
  handle: 'reg-alice.aurora.test',
};
const BOB = {
  did: 'did:plc:regbob23456723456723456b',
  handle: 'reg-bob.aurora.test',
};
const ADMIN = {
  did: 'did:plc:regadmin234567234567234c',
  handle: 'reg-admin.aurora.test',
};
const SAMPLE_CID =
  'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

const failures = [];

function check(id, title, passed, expected, observed) {
  if (passed) {
    console.log(`[PASS] ${id}: ${title}`);
  } else {
    console.log(`[FAIL] ${id}: ${title}`);
    console.log(`       expected: ${expected}`);
    console.log(`       observed: ${observed}`);
    failures.push({ id, title, expected, observed });
  }
}

async function pushRedisEvent(type, data, seq = String(Date.now())) {
  await redis.xadd(
    'firehose:events',
    '*',
    'type',
    type,
    'data',
    JSON.stringify(data),
    'seq',
    seq
  );
}

async function waitDrain(ms = 6000) {
  await new Promise((r) => setTimeout(r, 150));
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      const p = await redis.xpending('firehose:events', 'firehose-processors');
      if (Number(p[0]) === 0) {
        await new Promise((r) => setTimeout(r, 120));
        const p2 = await redis.xpending(
          'firehose:events',
          'firehose-processors'
        );
        if (Number(p2[0]) === 0) return;
      }
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 80));
  }
}

async function mintSession(did, handle) {
  const sessionId = `reg-sess-${did}-${Date.now()}`;
  const expiresAt = new Date(Date.now() + 3600 * 1000);
  await db.query(
    `INSERT INTO users (did, handle) VALUES ($1, $2) ON CONFLICT (did) DO UPDATE SET handle = EXCLUDED.handle`,
    [did, handle]
  );
  await db.query(
    `INSERT INTO sessions (id, user_did, access_token, refresh_token, pds_endpoint, expires_at)
     VALUES ($1, $2, 'tok', 'ref', 'https://bsky.social', $3)`,
    [sessionId, did, expiresAt]
  );
  return jwt.sign({ did, sessionId }, SESSION_SECRET, {
    algorithm: 'HS256',
    expiresIn: '1h',
  });
}

async function cleanFixtures() {
  for (const did of [ALICE.did, BOB.did, ADMIN.did]) {
    await db.query(`DELETE FROM likes WHERE user_did = $1`, [did]);
    await db.query(`DELETE FROM reposts WHERE user_did = $1`, [did]);
    await db.query(`DELETE FROM post_viewer_states WHERE viewer_did = $1`, [
      did,
    ]);
    await db.query(
      `DELETE FROM follows WHERE follower_did = $1 OR following_did = $1`,
      [did]
    );
    await db.query(`DELETE FROM list_blocks WHERE blocker_did = $1`, [did]);
    await db.query(`DELETE FROM lists WHERE creator_did = $1`, [did]);
    await db.query(`DELETE FROM starter_packs WHERE creator_did = $1`, [did]);
    await db.query(`DELETE FROM labeler_services WHERE creator_did = $1`, [
      did,
    ]);
    await db.query(`DELETE FROM labels WHERE subject LIKE $1`, [`%${did}%`]);
    await db.query(`DELETE FROM post_aggregations WHERE post_uri LIKE $1`, [
      `at://${did}/%`,
    ]);
    await db.query(`DELETE FROM post_versions WHERE post_uri LIKE $1`, [
      `at://${did}/%`,
    ]);
    await db.query(`DELETE FROM feed_interactions WHERE user_did = $1`, [did]);
    await db.query(`DELETE FROM feed_items WHERE originator_did = $1`, [did]);
    await db.query(`DELETE FROM osint_commit_proofs WHERE repo_did = $1`, [
      did,
    ]);
    await db.query(`DELETE FROM osint_tombstones WHERE repo_did = $1`, [did]);
    await db.query(`DELETE FROM posts WHERE author_did = $1`, [did]);
    await db.query(`DELETE FROM sessions WHERE user_did = $1`, [did]);
    await db.query(`DELETE FROM users WHERE did = $1`, [did]);
  }
  await db.query(
    `INSERT INTO authorized_admins (did, handle) VALUES ($1, $2) ON CONFLICT (did) DO NOTHING`,
    [ADMIN.did, ADMIN.handle]
  );
  const cacheKeys = await redis.keys('*regbob23456723456723456b*');
  const aliceKeys = await redis.keys('*regalice234567234567234a*');
  const allKeys = [...cacheKeys, ...aliceKeys];
  if (allKeys.length > 0) {
    await redis.del(...allKeys);
  }
  await fetch(`${APPVIEW_URL}/api/cache/clear-hydration`, {
    method: 'POST',
  }).catch(() => {});
}

async function req(path, { method = 'GET', token, headers = {}, body } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(`${APPVIEW_URL}${path}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    text,
    json,
  };
}

async function run() {
  await cleanFixtures();
  const aliceToken = await mintSession(ALICE.did, ALICE.handle);
  const bobToken = await mintSession(BOB.did, BOB.handle);
  const adminToken = await mintSession(ADMIN.did, ADMIN.handle);

  // R01: GET /ready pool.query bug
  const ready = await req('/ready');
  check(
    'R01',
    'GET /ready checks PostgreSQL pool without TypeError (pool.query is not a function)',
    ready.json?.checks?.database === 'healthy',
    'checks.database === "healthy"',
    `HTTP ${ready.status} checks=${JSON.stringify(ready.json?.checks)}`
  );

  // R02: /.well-known/did.json verificationMethod public key
  const didDoc = await req('/.well-known/did.json');
  check(
    'R02',
    'GET /.well-known/did.json includes #atproto verificationMethod public key',
    Array.isArray(didDoc.json?.verificationMethod) &&
      didDoc.json.verificationMethod.length > 0,
    'verificationMethod array with #atproto Multikey',
    JSON.stringify(didDoc.json)
  );

  // R03: Profile update overwrites valid handle with handle.invalid when PLC lookup misses
  await pushRedisEvent('identity', { did: BOB.did, handle: BOB.handle });
  await waitDrain();
  await pushRedisEvent('commit', {
    repo: BOB.did,
    ops: [
      {
        action: 'create',
        path: 'app.bsky.actor.profile/self',
        cid: SAMPLE_CID,
        record: {
          $type: 'app.bsky.actor.profile',
          displayName: 'Bob Reg',
          createdAt: '2026-12-28T20:00:00.000Z',
        },
      },
    ],
  });
  await waitDrain();
  const bobRow = await db.query(`SELECT handle FROM users WHERE did = $1`, [
    BOB.did,
  ]);
  check(
    'R03',
    'processProfile preserves existing valid handle when PLC DID resolution returns null',
    bobRow.rows[0]?.handle === BOB.handle,
    `users.handle === "${BOB.handle}"`,
    `users.handle === "${bobRow.rows[0]?.handle}"`
  );

  // R04: User cannot both like AND repost the same post (23505 on post_viewer_states rolls back repost)
  const postUri = `at://${BOB.did}/app.bsky.feed.post/3lregpost0001`;
  await pushRedisEvent('commit', {
    repo: BOB.did,
    ops: [
      {
        action: 'create',
        path: 'app.bsky.feed.post/3lregpost0001',
        cid: SAMPLE_CID,
        record: {
          $type: 'app.bsky.feed.post',
          text: 'Regression post for like + repost + search',
          createdAt: '2026-12-28T20:01:00.000Z',
        },
      },
    ],
  });
  await waitDrain();
  await pushRedisEvent('commit', {
    repo: ALICE.did,
    ops: [
      {
        action: 'create',
        path: 'app.bsky.feed.like/3lreglike0001',
        cid: SAMPLE_CID,
        record: {
          $type: 'app.bsky.feed.like',
          subject: { uri: postUri, cid: SAMPLE_CID },
          createdAt: '2026-12-28T20:01:05.000Z',
        },
      },
      {
        action: 'create',
        path: 'app.bsky.feed.repost/3lregrepost01',
        cid: SAMPLE_CID,
        record: {
          $type: 'app.bsky.feed.repost',
          subject: { uri: postUri, cid: SAMPLE_CID },
          createdAt: '2026-12-28T20:01:06.000Z',
        },
      },
    ],
  });
  await waitDrain();
  const repostCountRes = await db.query(
    `SELECT COUNT(*)::int AS cnt FROM reposts WHERE post_uri = $1 AND user_did = $2`,
    [postUri, ALICE.did]
  );
  check(
    'R04',
    'Liking and reposting the same post persists both like and repost (no post_viewer_states 23505 rollback)',
    repostCountRes.rows[0].cnt === 1,
    'reposts count === 1 alongside existing like',
    `reposts count === ${repostCountRes.rows[0].cnt}`
  );

  // R05: Authenticated getProfile hydrates viewer.following
  const followUri = `at://${ALICE.did}/app.bsky.graph.follow/3lregfollow01`;
  await pushRedisEvent('commit', {
    repo: ALICE.did,
    ops: [
      {
        action: 'create',
        path: 'app.bsky.graph.follow/3lregfollow01',
        cid: SAMPLE_CID,
        record: {
          $type: 'app.bsky.graph.follow',
          subject: BOB.did,
          createdAt: '2026-12-28T20:02:00.000Z',
        },
      },
    ],
  });
  await waitDrain();
  const bobProfile = await req(
    `/xrpc/app.bsky.actor.getProfile?actor=${BOB.did}`,
    {
      token: aliceToken,
    }
  );
  check(
    'R05',
    'Authenticated app.bsky.actor.getProfile populates viewer.following',
    bobProfile.json?.viewer?.following === followUri,
    `viewer.following === "${followUri}"`,
    `viewer=${JSON.stringify(bobProfile.json?.viewer)}`
  );

  // R06: getTimeline includes the authenticated user's own posts
  const ownPostUri = `at://${ALICE.did}/app.bsky.feed.post/3lregaliceown`;
  await pushRedisEvent('commit', {
    repo: ALICE.did,
    ops: [
      {
        action: 'create',
        path: 'app.bsky.feed.post/3lregaliceown',
        cid: SAMPLE_CID,
        record: {
          $type: 'app.bsky.feed.post',
          text: 'Alice own post should appear in Alice getTimeline',
          createdAt: '2026-12-28T20:03:00.000Z',
        },
      },
    ],
  });
  await waitDrain();
  const aliceTimeline = await req('/xrpc/app.bsky.feed.getTimeline?limit=20', {
    token: aliceToken,
  });
  const hasOwnPost = (aliceTimeline.json?.feed || []).some(
    (f) => f.post?.uri === ownPostUri
  );
  check(
    'R06',
    'app.bsky.feed.getTimeline includes authenticated user own posts',
    hasOwnPost,
    `Timeline contains "${ownPostUri}"`,
    `Timeline URIs=${JSON.stringify((aliceTimeline.json?.feed || []).map((f) => f.post?.uri))}`
  );

  // R07: searchPosts & searchActors do not crash with HTTP 500
  const sp = await req('/xrpc/app.bsky.feed.searchPosts?q=Regression', {
    token: aliceToken,
  });
  const sa = await req('/xrpc/app.bsky.actor.searchActors?q=Bob', {
    token: aliceToken,
  });
  check(
    'R07',
    'searchPosts and searchActors return HTTP 200 without pool.query / pg_trgm HTTP 500 crashes',
    sp.status === 200 && sa.status === 200,
    'searchPosts=200 and searchActors=200',
    `searchPosts=${sp.status}, searchActors=${sa.status}`
  );

  // R08: Malformed pagination cursor returns 400 InvalidRequest, not 500 DateTimeParseError
  const badCursor = await req(
    '/xrpc/app.bsky.feed.getTimeline?cursor=not-a-timestamp',
    {
      token: aliceToken,
    }
  );
  check(
    'R08',
    'Malformed pagination cursor returns HTTP 400 instead of unhandled HTTP 500',
    badCursor.status === 400,
    'HTTP 400',
    `HTTP ${badCursor.status} ${badCursor.text.slice(0, 120)}`
  );

  // R09: Out-of-order like arriving before post updates likeCount when post arrives
  const oooPostUri = `at://${BOB.did}/app.bsky.feed.post/3lregooopost1`;
  await pushRedisEvent('commit', {
    repo: ALICE.did,
    ops: [
      {
        action: 'create',
        path: 'app.bsky.feed.like/3lregooolike1',
        cid: SAMPLE_CID,
        record: {
          $type: 'app.bsky.feed.like',
          subject: { uri: oooPostUri, cid: SAMPLE_CID },
          createdAt: '2026-12-28T20:04:05.000Z',
        },
      },
    ],
  });
  await waitDrain();
  await pushRedisEvent('commit', {
    repo: BOB.did,
    ops: [
      {
        action: 'create',
        path: 'app.bsky.feed.post/3lregooopost1',
        cid: SAMPLE_CID,
        record: {
          $type: 'app.bsky.feed.post',
          text: 'Target post arriving after like',
          createdAt: '2026-12-28T20:04:00.000Z',
        },
      },
    ],
  });
  await waitDrain();
  await fetch(`${APPVIEW_URL}/api/cache/clear-hydration`, { method: 'POST' });
  const oooRead = await req(
    `/xrpc/app.bsky.feed.getPosts?uris=${encodeURIComponent(oooPostUri)}`,
    {
      token: aliceToken,
    }
  );
  check(
    'R09',
    'Out-of-order like before post results in likeCount === 1 once post arrives',
    oooRead.json?.posts?.[0]?.likeCount === 1,
    'likeCount === 1',
    `likeCount === ${oooRead.json?.posts?.[0]?.likeCount}, viewer.like=${oooRead.json?.posts?.[0]?.viewer?.like}`
  );

  // R10: Commit action="update" updates mutable records (lists, feed generators, posts)
  const listUri = `at://${ALICE.did}/app.bsky.graph.list/3lreglist0001`;
  await pushRedisEvent('commit', {
    repo: ALICE.did,
    ops: [
      {
        action: 'create',
        path: 'app.bsky.graph.list/3lreglist0001',
        cid: SAMPLE_CID,
        record: {
          $type: 'app.bsky.graph.list',
          purpose: 'app.bsky.graph.defs#curatelist',
          name: 'Original Name',
          createdAt: '2026-12-28T20:05:00.000Z',
        },
      },
    ],
  });
  await waitDrain();
  await pushRedisEvent('commit', {
    repo: ALICE.did,
    ops: [
      {
        action: 'update',
        path: 'app.bsky.graph.list/3lreglist0001',
        cid: SAMPLE_CID,
        record: {
          $type: 'app.bsky.graph.list',
          purpose: 'app.bsky.graph.defs#curatelist',
          name: 'Updated Name',
          createdAt: '2026-12-28T20:05:00.000Z',
        },
      },
    ],
  });
  await waitDrain();
  const listRes = await req(
    `/xrpc/app.bsky.graph.getList?list=${encodeURIComponent(listUri)}`
  );
  check(
    'R10',
    'Commit action="update" updates existing record fields instead of silently skipping on 23505',
    listRes.json?.list?.name === 'Updated Name',
    'list.name === "Updated Name"',
    `list.name === "${listRes.json?.list?.name}"`
  );

  // R11: WebSocket dual-WebSocketServer upgrade collision (/xrpc/com.atproto.label.subscribeLabels & /ws)
  const labelWs = await new Promise((resolve) => {
    const ws = new WebSocket(
      `${APPVIEW_WS}/xrpc/com.atproto.label.subscribeLabels`
    );
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
      resolve({ timeout: true });
    }, 1500);
    ws.on('error', (err) => {
      clearTimeout(timer);
      resolve({ err: err.message });
    });
    ws.on('message', (data, isBinary) => {
      clearTimeout(timer);
      ws.close();
      let cborOk = false;
      if (isBinary) {
        try {
          const parts = Array.from(cborDecodeAll(new Uint8Array(data)));
          cborOk = parts.length === 2 && parts[0]?.t === '#labels';
        } catch {
          // ignore malformed cbor
        }
      }
      resolve({ isBinary, cborOk });
    });
  });
  check(
    'R11',
    'com.atproto.label.subscribeLabels accepts WebSocket upgrade and streams binary DAG-CBOR frames',
    Boolean(labelWs.isBinary && labelWs.cborOk),
    'WebSocket 101 upgrade + binary DAG-CBOR #labels frame',
    JSON.stringify(labelWs)
  );

  const adminWs = await new Promise((resolve) => {
    const ws = new WebSocket(
      `${APPVIEW_WS}/ws?token=${encodeURIComponent(adminToken)}`
    );
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
      resolve({ timeout: true });
    }, 1500);
    ws.on('error', (err) => {
      clearTimeout(timer);
      resolve({ err: err.message });
    });
    ws.on('message', (data) => {
      clearTimeout(timer);
      ws.close();
      resolve({ msg: data.toString().slice(0, 80) });
    });
  });
  check(
    'R12',
    'Dashboard /ws WebSocket upgrades without RSV1 stream corruption from second WebSocketServer',
    Boolean(adminWs.msg && !adminWs.err),
    'Valid JSON welcome frame without WS_ERR_UNEXPECTED_RSV_1',
    JSON.stringify(adminWs)
  );

  // R13: Lexicon output conformance on getPreferences, getServices, searchStarterPacks, getPostThreadV2, getTrendingTopics
  await pushRedisEvent('commit', {
    repo: ALICE.did,
    ops: [
      {
        action: 'create',
        path: 'app.bsky.labeler.service/self',
        cid: SAMPLE_CID,
        record: {
          $type: 'app.bsky.labeler.service',
          policies: { labelValues: ['spam'] },
          createdAt: '2026-12-28T20:06:00.000Z',
        },
      },
      {
        action: 'create',
        path: 'app.bsky.graph.starterpack/3lregpack0001',
        cid: SAMPLE_CID,
        record: {
          $type: 'app.bsky.graph.starterpack',
          name: 'Reg Pack',
          list: listUri,
          createdAt: '2026-12-28T20:06:01.000Z',
        },
      },
    ],
  });
  await waitDrain();

  const lexiconTargets = [
    [
      'app.bsky.notification.getPreferences',
      `/xrpc/app.bsky.notification.getPreferences`,
      bobToken,
    ],
    [
      'app.bsky.labeler.getServices',
      `/xrpc/app.bsky.labeler.getServices?dids=${ALICE.did}`,
      aliceToken,
    ],
    [
      'app.bsky.graph.searchStarterPacks',
      `/xrpc/app.bsky.graph.searchStarterPacks?q=Reg`,
      aliceToken,
    ],
    [
      'app.bsky.unspecced.getPostThreadV2',
      `/xrpc/app.bsky.unspecced.getPostThreadV2?anchor=${encodeURIComponent(postUri)}`,
      aliceToken,
    ],
    [
      'app.bsky.unspecced.getTrendingTopics',
      `/xrpc/app.bsky.unspecced.getTrendingTopics`,
      aliceToken,
    ],
  ];
  const lexErrors = [];
  for (const [nsid, path, tok] of lexiconTargets) {
    const r = await req(path, { token: tok });
    try {
      lexicons.assertValidXrpcOutput(nsid, r.json);
    } catch (e) {
      lexErrors.push(`${nsid}: ${e.message}`);
    }
  }
  check(
    'R13',
    'All XRPC outputs pass @atproto/api@0.34.3 lexicons.assertValidXrpcOutput',
    lexErrors.length === 0,
    '0 lexicon validation errors',
    lexErrors.join(' | ')
  );

  // R14: AppView private-state endpoints & official createReport NSID
  const muteRes = await req('/xrpc/app.bsky.graph.muteActor', {
    method: 'POST',
    token: aliceToken,
    body: { actor: BOB.did },
  });
  const bmRes = await req('/xrpc/app.bsky.bookmark.getBookmarks', {
    token: aliceToken,
  });
  const reportToken = await mintSession(BOB.did, BOB.handle);
  const reportRes = await req('/xrpc/com.atproto.moderation.createReport', {
    method: 'POST',
    token: reportToken,
    body: {
      reasonType: 'com.atproto.moderation.defs#reasonSpam',
      subject: {
        $type: 'com.atproto.repo.strongRef',
        uri: postUri,
        cid: SAMPLE_CID,
      },
    },
  });
  check(
    'R14',
    'AppView handles muteActor, getBookmarks, and official com.atproto.moderation.createReport',
    muteRes.status === 200 && bmRes.status === 200 && reportRes.status === 200,
    'muteActor=200, getBookmarks=200, com.atproto.moderation.createReport=200',
    `muteActor=${muteRes.status}, getBookmarks=${bmRes.status}, com.atproto.moderation.createReport=${reportRes.status}`
  );

  // R15: ATProto XRPC array query parameters with 21-25 items (qs default arrayLimit=20 bug discovered via seeded exploration)
  const twentyFiveUris = Array.from(
    { length: 25 },
    (_, i) =>
      `uris=${encodeURIComponent(`at://${BOB.did}/app.bsky.feed.post/3lregbatch${String(i).padStart(2, '0')}`)}`
  ).join('&');
  const batchPostsRes = await req(
    `/xrpc/app.bsky.feed.getPosts?${twentyFiveUris}`,
    {
      token: aliceToken,
    }
  );
  check(
    'R15',
    'XRPC array query parameters with 25 items parse as arrays instead of failing with HTTP 400 (qs arrayLimit=20 coercion)',
    batchPostsRes.status === 200 && Array.isArray(batchPostsRes.json?.posts),
    'HTTP 200 with posts array',
    `HTTP ${batchPostsRes.status} body=${batchPostsRes.text.slice(0, 120)}`
  );

  // R16: Data-Plane /getPosts and /getTimeline preserve 0-interaction posts (leftJoin post_aggregations)
  const zeroAggUri = `at://${ALICE.did}/app.bsky.feed.post/3lregzeroagg1`;
  await db.query(
    `INSERT INTO posts (uri, cid, author_did, text, created_at)
     VALUES ($1, $2, $3, 'Post with no post_aggregations row yet', NOW())
     ON CONFLICT (uri) DO NOTHING`,
    [zeroAggUri, SAMPLE_CID, ALICE.did]
  );
  const zeroAggRes = await req(
    `/xrpc/app.bsky.feed.getPosts?uris=${encodeURIComponent(zeroAggUri)}`,
    { token: aliceToken }
  );
  check(
    'R16',
    'getPosts returns newly indexed posts even when no post_aggregations row exists yet (Data-Plane leftJoin regression)',
    zeroAggRes.status === 200 &&
      zeroAggRes.json?.posts?.[0]?.uri === zeroAggUri,
    `HTTP 200 containing ${zeroAggUri}`,
    `HTTP ${zeroAggRes.status} posts=${JSON.stringify((zeroAggRes.json?.posts || []).map((p) => p.uri))}`
  );

  // R17: app.bsky.feed.sendInteractions accepts full ATProto NSID interaction event tokens (app.bsky.feed.defs#*)
  const sendIntRes = await req('/xrpc/app.bsky.feed.sendInteractions', {
    method: 'POST',
    token: aliceToken,
    body: {
      interactions: [
        {
          item: zeroAggUri,
          event: 'app.bsky.feed.defs#interactionLike',
          feedContext: 'reg-test',
        },
        {
          item: zeroAggUri,
          event: 'app.bsky.feed.defs#requestMore',
        },
      ],
    },
  });
  check(
    'R17',
    'app.bsky.feed.sendInteractions accepts canonical app.bsky.feed.defs#* interaction event tokens',
    sendIntRes.status === 200,
    'HTTP 200 {}',
    `HTTP ${sendIntRes.status} ${sendIntRes.text.slice(0, 120)}`
  );

  // R18: app.bsky.actor.getProfile rejects malformed DID at-identifiers immediately (HTTP 400 <200ms)
  // Previously, "did:plc:abc,,,,!" bypassed schema validation, triggered PDSDataFetcher.sanitizeDID
  // (CodeQL #43 ReDoS) and stalled ~7.4s awaiting outbound PLC Directory lookup on invalid DID syntax.
  const r18Start = Date.now();
  const malformedActorRes = await req(
    `/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(
      `did:plc:regalice234567234567234a${','.repeat(4000)}!`
    )}`
  );
  const r18Elapsed = Date.now() - r18Start;
  check(
    'R18',
    'app.bsky.actor.getProfile rejects malformed DID at-identifier with HTTP 400 in <200ms without outbound PLC stall',
    malformedActorRes.status === 400 &&
      malformedActorRes.json?.error === 'InvalidRequest' &&
      r18Elapsed < 200,
    'HTTP 400 InvalidRequest in <200ms',
    `HTTP ${malformedActorRes.status} (${r18Elapsed}ms) ${malformedActorRes.text.slice(0, 120)}`
  );

  // R19: tools.aurora.osint.exportEvidencePackage decodes deleted CBOR record payloads from signed Repo v3 CAR blocks
  // Previously, `mstCid instanceof CID` in osint-evidence-packager.ts evaluated to false across @atproto/repo's
  // internal multiformats CID class vs top-level multiformats/cid, leaving verified_deleted_records_from_car.json
  // without create/update record entries (recoveredCarRecordCount === 0 for created records).
  const r19Store = new MemoryBlockstore();
  const r19Key = await Secp256k1Keypair.create();
  const r19Repo = await Repo.create(r19Store, ALICE.did, r19Key);
  const r19Rkey = '3kr19carproof01';
  const r19Path = `app.bsky.feed.post/${r19Rkey}`;
  const r19Uri = `at://${ALICE.did}/${r19Path}`;
  const r19Commit = await r19Repo.formatCommit(
    [
      {
        action: WriteOpAction.Create,
        collection: 'app.bsky.feed.post',
        rkey: r19Rkey,
        record: {
          $type: 'app.bsky.feed.post',
          text: 'R19 signed deleted record proof',
          createdAt: new Date().toISOString(),
        },
      },
    ],
    r19Key
  );
  const [r19RootObj] = cborDecodeAll(
    r19Commit.relevantBlocks.get(r19Commit.cid)
  );
  const r19CarBytes = await blocksToCarFile(
    r19Commit.cid,
    r19Commit.relevantBlocks
  );
  await db.query(
    `INSERT INTO osint_commit_proofs (repo_did, commit_cid, rev, mst_root_cid, sig_base64, signing_did_key, signature_verified, ops_summary, car_slice_base64)
     VALUES ($1, $2, $3, $4, $5, $6, true, $7::jsonb, $8)
     ON CONFLICT DO NOTHING`,
    [
      ALICE.did,
      r19Commit.cid.toString(),
      r19Commit.rev,
      r19RootObj.data.toString(),
      Buffer.from(r19RootObj.sig).toString('base64'),
      r19Key.did(),
      JSON.stringify([{ action: 'create', path: r19Path, cid: null }]),
      Buffer.from(r19CarBytes).toString('base64'),
    ]
  );
  await db.query(
    `INSERT INTO osint_tombstones (uri, repo_did, collection, rkey, record_snapshot)
     VALUES ($1, $2, 'app.bsky.feed.post', $3, $4::jsonb)`,
    [
      r19Uri,
      ALICE.did,
      r19Rkey,
      JSON.stringify({ text: 'R19 signed deleted record proof' }),
    ]
  );

  const r19ZipRes = await fetch(
    `${APPVIEW_URL}/xrpc/tools.aurora.osint.exportEvidencePackage`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phenomenon: 'deleted_content_provenance',
        targetDid: ALICE.did,
      }),
    }
  );
  const r19Buf = Buffer.from(await r19ZipRes.arrayBuffer());
  // Parse PKZIP Local File Headers to read proofs/verified_deleted_records_from_car.json
  let r19DecodedJson = [];
  let zipOffset = 0;
  while (zipOffset + 30 <= r19Buf.length) {
    const sig = r19Buf.readUInt32LE(zipOffset);
    if (sig !== 0x04034b50) break;
    const method = r19Buf.readUInt16LE(zipOffset + 8);
    const compSize = r19Buf.readUInt32LE(zipOffset + 18);
    const nameLen = r19Buf.readUInt16LE(zipOffset + 26);
    const extraLen = r19Buf.readUInt16LE(zipOffset + 28);
    const entryName = r19Buf
      .subarray(zipOffset + 30, zipOffset + 30 + nameLen)
      .toString('utf8');
    const dataStart = zipOffset + 30 + nameLen + extraLen;
    const compSlice = r19Buf.subarray(dataStart, dataStart + compSize);
    if (entryName === 'proofs/verified_deleted_records_from_car.json') {
      const rawBytes =
        method === 8 ? zlib.inflateRawSync(compSlice) : compSlice;
      r19DecodedJson = JSON.parse(rawBytes.toString('utf8'));
      break;
    }
    zipOffset = dataStart + compSize;
  }
  const r19Entry = r19DecodedJson.find(
    (e) => e.uri === r19Uri && e.action === 'create'
  );
  check(
    'R19',
    'tools.aurora.osint.exportEvidencePackage recovers deleted CBOR record payload directly from signed Repo v3 CAR block',
    r19ZipRes.status === 200 &&
      Boolean(r19Entry) &&
      r19Entry.currentlyDeleted === true &&
      r19Entry.ecdsaSignatureVerified === true &&
      r19Entry.mstInclusionVerified === true &&
      r19Entry.decodedRecordFromSignedCar?.text ===
        'R19 signed deleted record proof',
    'HTTP 200 PKZIP with verified_deleted_records_from_car entry matching R19 signed deleted record proof',
    `HTTP ${r19ZipRes.status} entry=${JSON.stringify(r19Entry || null).slice(0, 220)}`
  );

  await cleanFixtures();
  await redis.quit();
  await db.end();

  const totalChecks = 19;
  console.log(
    `\nCompleted ${totalChecks} regression checks: ${totalChecks - failures.length} PASS, ${failures.length} FAIL`
  );
  process.exit(failures.length === 0 ? 0 : 1);
}

run().catch(async (err) => {
  console.error('Regression runner fatal error:', err);
  await redis.quit().catch(() => {});
  await db.end().catch(() => {});
  process.exit(2);
});
