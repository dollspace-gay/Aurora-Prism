/**
 * Aurora-Prism OSINT Intelligence, Cryptographic Provenance & Forensics Engine
 *
 * Implements the 5 core OSINT pillars:
 * 1. Tombstone retention & Repo v3 cryptographic commit chain-of-custody
 * 2. DID/handle/key/PDS infrastructure lineage & PLC audit log ingestion
 * 3. TID microsecond clock-skew analysis, CIB burst detection & sharp perceptual hashing (dHash/aHash)
 * 4. Normalized URL/UTM/cross-platform selector graph & cross-script narrative similarity
 * 5. Real-time Boolean/selector/pHash watchlists exposed as live alerts & native ATProto FeedGenerators
 */

import crypto from 'crypto';
import { EventEmitter } from 'events';
import sharp from 'sharp';
import { and, desc, eq, gte, ilike, inArray, or, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  blocks,
  feedGenerators,
  follows,
  genericRecords,
  likes,
  listItems,
  lists,
  osintArtifacts,
  osintCommitProofs,
  osintIdentityEvents,
  osintMediaForensics,
  osintTimingSignals,
  osintTombstones,
  osintWatchlistMatches,
  osintWatchlists,
  postAggregations,
  posts,
  postVersions,
  reposts,
  starterPacks,
  users,
  type OsintWatchlist,
} from '@shared/schema';
import { commitVerifier, type CommitProofMetadata } from './commit-verifier';
import { isUrlSafeToFetch, safeFetch } from '../utils/security';
import {
  buildUntaintedLoopbackUrl,
  isLoopbackHost,
} from '../utils/atproto-keys';

export const osintAlertsEmitter = new EventEmitter();
osintAlertsEmitter.setMaxListeners(100);

const TID_ALPHABET = '234567abcdefghijklmnopqrstuvwxyz';
const TID_CHAR_MAP = new Map<string, bigint>(
  Array.from(TID_ALPHABET).map((ch, idx) => [ch, BigInt(idx)])
);

export interface WatchlistRules {
  keywords?: string[];
  excludedKeywords?: string[];
  dids?: string[];
  domains?: string[];
  artifactValues?: string[];
  pdsHosts?: string[];
  collections?: string[];
  dhashHex?: string;
  maxHammingDistance?: number;
  minClockSkewMs?: number;
}

export interface DecodedTid {
  timestampMicros: number;
  timestampMs: number;
  clockId: number;
}

export function isOsintRetentionEnabled(): boolean {
  if (process.env.OSINT_RETENTION_ENABLED === 'true') return true;
  if (process.env.OSINT_RETENTION_ENABLED === 'false') return false;
  return process.env.NODE_ENV !== 'test';
}

/**
 * Decode an AT Protocol 13-character base32-sortable TID into its 53-bit
 * microsecond UNIX timestamp and 10-bit clock identifier.
 */
export function decodeAtprotoTid(rkey: string): DecodedTid | null {
  if (!rkey || rkey.length !== 13) return null;
  // First char top bit must be 0 in valid 64-bit ATProto TIDs ('2'..'j')
  let acc = 0n;
  for (let i = 0; i < 13; i++) {
    const val = TID_CHAR_MAP.get(rkey[i]);
    if (val === undefined) return null;
    acc = (acc << 5n) | val;
  }
  // Ensure top bit 63 is 0
  if (acc >> 63n !== 0n) return null;
  const micros = acc >> 10n;
  const clockId = Number(acc & 0x3ffn);
  const tsMicros = Number(micros);
  const tsMs = Math.floor(tsMicros / 1000);
  // Sanity range: 2020-01-01 .. 2100-01-01
  if (tsMs < 1577836800000 || tsMs > 4102444800000) {
    return null;
  }
  return {
    timestampMicros: tsMicros,
    timestampMs: tsMs,
    clockId,
  };
}

const DCT_COS_TABLE: number[][] = Array.from({ length: 8 }, (_, u) =>
  Array.from({ length: 32 }, (_, x) =>
    Math.cos(((2 * x + 1) * u * Math.PI) / 64)
  )
);

/**
 * Compute 64-bit 2D-DCT Perceptual Hash (pHash) over a 32x32 1-channel grayscale buffer.
 * Resilient across JPEG/WebP/PNG transcoding, resizing, EXIF stripping, and RGBA alpha channels.
 */
function computeDctPhash32(pixels32: Buffer): string {
  const coeffs: number[] = [];
  for (let v = 0; v < 8; v++) {
    for (let u = 0; u < 8; u++) {
      if (u === 0 && v === 0) continue; // exclude DC component
      let sum = 0;
      for (let y = 0; y < 32; y++) {
        const cv = DCT_COS_TABLE[v][y];
        const rowOff = y * 32;
        for (let x = 0; x < 32; x++) {
          sum += pixels32[rowOff + x] * DCT_COS_TABLE[u][x] * cv;
        }
      }
      coeffs.push(sum);
    }
  }
  const sorted = [...coeffs].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  let bits = 0n;
  for (let i = 0; i < 64; i++) {
    const val = i < coeffs.length ? coeffs[i] : 0;
    bits = (bits << 1n) | (val > median ? 1n : 0n);
  }
  return bits.toString(16).padStart(16, '0');
}

/**
 * Compute exact bit-level Hamming distance between two 64-bit hex perceptual hashes.
 */
export function computeHexHammingDistance(hexA: string, hexB: string): number {
  if (!hexA || !hexB || hexA.length !== 16 || hexB.length !== 16) {
    return 64;
  }
  try {
    let xor = BigInt(`0x${hexA}`) ^ BigInt(`0x${hexB}`);
    let dist = 0;
    while (xor > 0n) {
      dist += Number(xor & 1n);
      xor >>= 1n;
    }
    return dist;
  } catch {
    return 64;
  }
}

function extractSafeHostname(urlStr: string | null | undefined): string | null {
  if (!urlStr || typeof urlStr !== 'string') return null;
  try {
    return new URL(urlStr).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Extract printable ASCII strings (4..64 chars) from raw EXIF/XMP buffers safely
 * without invoking unsafe native binary EXIF parsers.
 */
function extractPrintableMetadataStrings(buf: Buffer | undefined): string[] {
  if (!buf || buf.length === 0) return [];
  const cap = Math.min(buf.length, 16384);
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < cap; i++) {
    const b = buf[i];
    if (b >= 32 && b <= 126) {
      cur += String.fromCharCode(b);
    } else {
      const trimmed = cur.trim();
      if (
        trimmed.length >= 4 &&
        trimmed.length <= 80 &&
        /[a-zA-Z]/.test(trimmed)
      ) {
        out.push(trimmed);
        if (out.length >= 25) break;
      }
      cur = '';
    }
  }
  if (cur.trim().length >= 4 && out.length < 25 && /[a-zA-Z]/.test(cur)) {
    out.push(cur.trim());
  }
  return Array.from(new Set(out));
}

/**
 * Build a sparse normalized feature map of character 3-grams and word tokens
 * across Latin, Cyrillic, Arabic, and CJK scripts for cosine similarity search.
 */
const UNICODE_ALNUM_CHAR = /[\p{L}\p{N}]/u;

function trimUnicodeToken(tok: string): string {
  let s = 0;
  while (s < tok.length && tok[s] !== '#' && !UNICODE_ALNUM_CHAR.test(tok[s])) {
    s++;
  }
  let e = tok.length;
  while (e > s && !UNICODE_ALNUM_CHAR.test(tok[e - 1])) {
    e--;
  }
  return tok.slice(s, e);
}

function isAsciiAlnumCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function trimAsciiSelectorToken(tok: string): string {
  let s = 0;
  while (
    s < tok.length &&
    tok[s] !== '#' &&
    !isAsciiAlnumCode(tok.charCodeAt(s))
  ) {
    s++;
  }
  let e = tok.length;
  while (e > s && !isAsciiAlnumCode(tok.charCodeAt(e - 1))) {
    e--;
  }
  return tok.slice(s, e);
}

export function buildTextShingleVector(text: string): Map<string, number> {
  const normalized = (text || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500);

  const counts = new Map<string, number>();
  if (!normalized) return counts;

  // Word/token features
  for (const tok of normalized.split(' ')) {
    const clean = trimUnicodeToken(tok);
    if (clean.length >= 2) {
      const k = `w:${clean}`;
      counts.set(k, (counts.get(k) || 0) + 2);
    }
  }

  // Character 3-gram features (captures CJK, Cyrillic, Arabic, and morphology)
  const chars = Array.from(normalized);
  for (let i = 0; i + 3 <= chars.length; i++) {
    const gram = chars.slice(i, i + 3).join('');
    if (gram.trim().length >= 2) {
      const k = `c:${gram}`;
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }

  let normSq = 0;
  for (const v of counts.values()) normSq += v * v;
  const norm = Math.sqrt(normSq) || 1;
  for (const [k, v] of counts.entries()) {
    counts.set(k, v / norm);
  }
  return counts;
}

export function cosineSimilarity(
  vecA: Map<string, number>,
  vecB: Map<string, number>
): number {
  if (vecA.size === 0 || vecB.size === 0) return 0;
  const [smaller, larger] =
    vecA.size <= vecB.size ? [vecA, vecB] : [vecB, vecA];
  let dot = 0;
  for (const [k, v] of smaller.entries()) {
    const other = larger.get(k);
    if (other !== undefined) dot += v * other;
  }
  return dot;
}

/**
 * Linear URL & selector extractor (no backtracking regexes).
 */
export function extractArtifactsFromRecord(
  record: Record<string, unknown>
): Array<{
  artifactType: string;
  value: string;
  rawValue: string;
  metadata?: Record<string, unknown>;
}> {
  const results: Array<{
    artifactType: string;
    value: string;
    rawValue: string;
    metadata?: Record<string, unknown>;
  }> = [];
  const seen = new Set<string>();

  const pushUnique = (
    artifactType: string,
    value: string,
    rawValue: string,
    metadata?: Record<string, unknown>
  ) => {
    const cleanVal = value.trim();
    if (!cleanVal || cleanVal.length > 1024) return;
    const key = `${artifactType}::${cleanVal}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ artifactType, value: cleanVal, rawValue, metadata });
  };

  const processUrlCandidate = (rawUrl: string) => {
    let candidate = rawUrl.trim();
    while (
      candidate.length > 0 &&
      ').,;:!?\'">]'.includes(candidate[candidate.length - 1])
    ) {
      candidate = candidate.slice(0, -1);
    }
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;

    const host = parsed.hostname.toLowerCase();
    const utmTags: Record<string, string> = {};
    parsed.searchParams.forEach((v, k) => {
      const lk = k.toLowerCase();
      if (lk.startsWith('utm_') && v) {
        utmTags[lk] = v;
        pushUnique('utm_tag', `${lk}=${v.toLowerCase()}`, `${k}=${v}`, {
          domain: host,
          param: lk,
        });
      }
    });

    const canonical = `${parsed.protocol}//${host}${parsed.pathname}${parsed.search}`;
    pushUnique('url', canonical, candidate, {
      domain: host,
      pathname: parsed.pathname,
      ...(Object.keys(utmTags).length > 0 ? { utm: utmTags } : {}),
    });
    pushUnique('domain', host, host);

    if (host === 't.me' || host === 'telegram.me') {
      const channel = parsed.pathname.split('/').filter(Boolean)[0];
      if (channel) {
        pushUnique('telegram', `t.me/${channel.toLowerCase()}`, candidate);
      }
    } else if (host === 'github.com' || host.endsWith('.github.com')) {
      const segs = parsed.pathname.split('/').filter(Boolean).slice(0, 2);
      if (segs.length > 0) {
        pushUnique(
          'github',
          `github.com/${segs.join('/').toLowerCase()}`,
          candidate
        );
      }
    } else if (host.endsWith('.onion')) {
      pushUnique('onion', host, candidate);
    }
  };

  // 1. Rich-text facets (links, mentions, tags)
  if (Array.isArray(record.facets)) {
    for (const facet of record.facets) {
      if (!facet || typeof facet !== 'object') continue;
      const features = (facet as { features?: unknown[] }).features;
      if (!Array.isArray(features)) continue;
      for (const feat of features) {
        if (!feat || typeof feat !== 'object') continue;
        const f = feat as Record<string, unknown>;
        if (typeof f.uri === 'string') {
          if (f.uri.startsWith('at://')) {
            pushUnique('at_uri', f.uri, f.uri);
          } else {
            processUrlCandidate(f.uri);
          }
        }
        if (typeof f.did === 'string' && f.did.startsWith('did:')) {
          pushUnique('mention_did', f.did, f.did);
        }
        if (typeof f.tag === 'string' && f.tag.trim()) {
          pushUnique('hashtag', f.tag.trim().toLowerCase(), f.tag.trim());
        }
      }
    }
  }

  // 2. Record tags array
  if (Array.isArray(record.tags)) {
    for (const t of record.tags) {
      if (typeof t === 'string' && t.trim()) {
        pushUnique('hashtag', t.trim().toLowerCase(), t.trim());
      }
    }
  }

  // 3. External & record embeds
  const inspectEmbed = (emb: unknown) => {
    if (!emb || typeof emb !== 'object') return;
    const e = emb as Record<string, unknown>;
    if (e.external && typeof e.external === 'object') {
      const ext = e.external as Record<string, unknown>;
      if (typeof ext.uri === 'string') processUrlCandidate(ext.uri);
    }
    if (e.record && typeof e.record === 'object') {
      const rec = e.record as Record<string, unknown>;
      if (typeof rec.uri === 'string' && rec.uri.startsWith('at://')) {
        pushUnique('at_uri', rec.uri, rec.uri);
      }
      if (rec.record && typeof rec.record === 'object') {
        const inner = rec.record as Record<string, unknown>;
        if (typeof inner.uri === 'string' && inner.uri.startsWith('at://')) {
          pushUnique('at_uri', inner.uri, inner.uri);
        }
      }
    }
    if (e.media && typeof e.media === 'object') {
      inspectEmbed(e.media);
    }
  };
  inspectEmbed(record.embed);

  // 4. Linear token scan across text / description / href / url fields
  const textFields: string[] = [];
  for (const field of ['text', 'description', 'uri', 'url', 'href', 'link']) {
    const val = record[field];
    if (typeof val === 'string' && val.length > 0) {
      textFields.push(val.slice(0, 10000));
    }
  }

  for (const block of textFields) {
    const tokens = block.split(/\s+/);
    for (const rawTok of tokens) {
      if (!rawTok) continue;
      if (rawTok.startsWith('http://') || rawTok.startsWith('https://')) {
        processUrlCandidate(rawTok);
        continue;
      }
      if (rawTok.startsWith('at://') && rawTok.length > 10) {
        pushUnique('at_uri', rawTok, rawTok);
        continue;
      }
      const stripped = trimAsciiSelectorToken(rawTok);
      if (
        rawTok.startsWith('#') &&
        stripped.length >= 2 &&
        stripped.length <= 64
      ) {
        const tag = stripped.startsWith('#') ? stripped.slice(1) : stripped;
        if (tag) pushUnique('hashtag', tag.toLowerCase(), `#${tag}`);
      }
      // Ethereum 0x + 40 hex chars
      if (
        stripped.length === 42 &&
        stripped.startsWith('0x') &&
        /^0x[0-9a-fA-F]{40}$/.test(stripped)
      ) {
        pushUnique('crypto_eth', stripped.toLowerCase(), stripped);
      }
      // Bitcoin Bech32 bc1...
      if (
        stripped.startsWith('bc1') &&
        stripped.length >= 26 &&
        stripped.length <= 62 &&
        /^bc1[a-z0-9]+$/.test(stripped)
      ) {
        pushUnique('crypto_btc', stripped, stripped);
      }
    }
  }

  return results;
}

class OsintIntelligenceService {
  private watchlistCache: {
    items: OsintWatchlist[];
    expiresAt: number;
  } | null = null;

  invalidateWatchlistCache(): void {
    this.watchlistCache = null;
  }

  private async getActiveWatchlists(): Promise<OsintWatchlist[]> {
    const now = Date.now();
    if (this.watchlistCache && this.watchlistCache.expiresAt > now) {
      return this.watchlistCache.items;
    }
    const items = await db
      .select()
      .from(osintWatchlists)
      .where(eq(osintWatchlists.enabled, true));
    this.watchlistCache = { items, expiresAt: now + 5000 };
    return items;
  }

  /**
   * 1A. Persist Repo v3 cryptographic commit proof
   */
  async recordCommitProof(params: {
    repoDid: string;
    rev?: string;
    since?: string | null;
    seq?: string;
    time?: Date;
    commitCid?: string;
    proof?: CommitProofMetadata;
    ops: Array<{ action: string; path: string; cid?: string | null }>;
  }): Promise<void> {
    if (!isOsintRetentionEnabled()) return;
    const commitCid = params.proof?.commitCid || params.commitCid;
    const rev = params.proof?.rev || params.rev;
    if (!commitCid || !rev) return;

    try {
      await db
        .insert(osintCommitProofs)
        .values({
          repoDid: params.repoDid,
          commitCid,
          rev,
          sinceRev: params.since || null,
          mstRootCid: params.proof?.mstRootCid || null,
          prevDataCid: params.proof?.prevDataCid || null,
          sigBase64: params.proof?.sigBase64 || null,
          signingDidKey: params.proof?.signingDidKey || null,
          signatureVerified: Boolean(params.proof?.signatureVerified),
          seq: params.seq || null,
          opsSummary: params.ops.map((o) => ({
            action: o.action,
            path: o.path,
            cid: o.cid || null,
          })),
          carSliceBase64: params.proof?.carSliceBase64 || null,
          relayTime: params.time || null,
        })
        .onConflictDoUpdate({
          target: [osintCommitProofs.repoDid, osintCommitProofs.commitCid],
          set: {
            signatureVerified: Boolean(params.proof?.signatureVerified),
            signingDidKey:
              params.proof?.signingDidKey ||
              sql`osint_commit_proofs.signing_did_key`,
            carSliceBase64:
              params.proof?.carSliceBase64 ||
              sql`osint_commit_proofs.car_slice_base64`,
          },
        });
    } catch (error) {
      console.error(
        '[OSINT] Failed to record commit proof for %s:',
        params.repoDid,
        error
      );
    }
  }

  /**
   * 1B. Snapshot live record before firehose deletion into osint_tombstones
   */
  async captureDeleteTombstone(params: {
    uri: string;
    repoDid: string;
    collection: string;
    rkey: string;
    rev?: string;
    commitCid?: string;
    seq?: string;
  }): Promise<void> {
    if (!isOsintRetentionEnabled()) return;

    try {
      let lastCid: string | null = null;
      let originalCreatedAt: Date | null = null;
      let snapshot: Record<string, unknown> | null = null;

      if (params.collection === 'app.bsky.feed.post') {
        const [postRow] = await db
          .select()
          .from(posts)
          .where(eq(posts.uri, params.uri))
          .limit(1);
        if (postRow) {
          const [agg] = await db
            .select()
            .from(postAggregations)
            .where(eq(postAggregations.postUri, params.uri))
            .limit(1);
          lastCid = postRow.cid;
          originalCreatedAt = postRow.createdAt;
          snapshot = {
            $type: 'app.bsky.feed.post',
            text: postRow.text,
            langs: postRow.langs,
            facets: postRow.facets,
            embed: postRow.embed,
            tags: postRow.tags,
            parentUri: postRow.parentUri,
            rootUri: postRow.rootUri,
            createdAt: postRow.createdAt.toISOString(),
            metricsAtDeletion: agg
              ? {
                  likeCount: agg.likeCount,
                  repostCount: agg.repostCount,
                  replyCount: agg.replyCount,
                  quoteCount: agg.quoteCount,
                  bookmarkCount: agg.bookmarkCount,
                }
              : undefined,
          };
        }
      } else if (params.collection === 'app.bsky.graph.follow') {
        const [row] = await db
          .select()
          .from(follows)
          .where(eq(follows.uri, params.uri))
          .limit(1);
        if (row) {
          originalCreatedAt = row.createdAt;
          snapshot = {
            $type: 'app.bsky.graph.follow',
            subject: row.followingDid,
            followerDid: row.followerDid,
            createdAt: row.createdAt.toISOString(),
          };
        }
      } else if (params.collection === 'app.bsky.graph.block') {
        const [row] = await db
          .select()
          .from(blocks)
          .where(eq(blocks.uri, params.uri))
          .limit(1);
        if (row) {
          originalCreatedAt = row.createdAt;
          snapshot = {
            $type: 'app.bsky.graph.block',
            subject: row.blockedDid,
            blockerDid: row.blockerDid,
            createdAt: row.createdAt.toISOString(),
          };
        }
      } else if (params.collection === 'app.bsky.feed.like') {
        const [row] = await db
          .select()
          .from(likes)
          .where(eq(likes.uri, params.uri))
          .limit(1);
        if (row) {
          lastCid = row.subjectCid;
          originalCreatedAt = row.createdAt;
          snapshot = {
            $type: 'app.bsky.feed.like',
            subjectUri: row.postUri,
            userDid: row.userDid,
            createdAt: row.createdAt.toISOString(),
          };
        }
      } else if (params.collection === 'app.bsky.feed.repost') {
        const [row] = await db
          .select()
          .from(reposts)
          .where(eq(reposts.uri, params.uri))
          .limit(1);
        if (row) {
          lastCid = row.subjectCid;
          originalCreatedAt = row.createdAt;
          snapshot = {
            $type: 'app.bsky.feed.repost',
            subjectUri: row.postUri,
            userDid: row.userDid,
            createdAt: row.createdAt.toISOString(),
          };
        }
      } else if (params.collection === 'app.bsky.graph.list') {
        const [row] = await db
          .select()
          .from(lists)
          .where(eq(lists.uri, params.uri))
          .limit(1);
        if (row) {
          lastCid = row.cid;
          originalCreatedAt = row.createdAt;
          snapshot = {
            $type: 'app.bsky.graph.list',
            name: row.name,
            purpose: row.purpose,
            description: row.description,
            createdAt: row.createdAt.toISOString(),
          };
        }
      } else if (params.collection === 'app.bsky.graph.listitem') {
        const [row] = await db
          .select()
          .from(listItems)
          .where(eq(listItems.uri, params.uri))
          .limit(1);
        if (row) {
          lastCid = row.cid;
          originalCreatedAt = row.createdAt;
          snapshot = {
            $type: 'app.bsky.graph.listitem',
            list: row.listUri,
            subject: row.subjectDid,
            createdAt: row.createdAt.toISOString(),
          };
        }
      } else if (params.collection === 'app.bsky.feed.generator') {
        const [row] = await db
          .select()
          .from(feedGenerators)
          .where(eq(feedGenerators.uri, params.uri))
          .limit(1);
        if (row) {
          lastCid = row.cid;
          originalCreatedAt = row.createdAt;
          snapshot = {
            $type: 'app.bsky.feed.generator',
            did: row.did,
            displayName: row.displayName,
            description: row.description,
            createdAt: row.createdAt.toISOString(),
          };
        }
      } else if (params.collection === 'app.bsky.graph.starterpack') {
        const [row] = await db
          .select()
          .from(starterPacks)
          .where(eq(starterPacks.uri, params.uri))
          .limit(1);
        if (row) {
          lastCid = row.cid;
          originalCreatedAt = row.createdAt;
          snapshot = {
            $type: 'app.bsky.graph.starterpack',
            name: row.name,
            description: row.description,
            listUri: row.listUri,
            createdAt: row.createdAt.toISOString(),
          };
        }
      } else {
        const [row] = await db
          .select()
          .from(genericRecords)
          .where(eq(genericRecords.uri, params.uri))
          .limit(1);
        if (row) {
          lastCid = row.cid;
          originalCreatedAt = row.createdAt;
          snapshot = (row.record as Record<string, unknown>) || {
            $type: row.recordType,
          };
        }
      }

      await db.insert(osintTombstones).values({
        uri: params.uri,
        repoDid: params.repoDid,
        collection: params.collection,
        rkey: params.rkey,
        lastCid,
        recordSnapshot: snapshot,
        originalCreatedAt,
        deletedInRev: params.rev || null,
        deleteCommitCid: params.commitCid || null,
        deleteSeq: params.seq || null,
      });
    } catch (error) {
      console.error(
        '[OSINT] Failed to capture tombstone for %s:',
        params.uri,
        error
      );
    }
  }

  /**
   * 2A. Record DID handle / account / DID document infrastructure transitions
   */
  async recordIdentityTransition(params: {
    did: string;
    eventType:
      | 'handle_change'
      | 'account_status'
      | 'pds_migration'
      | 'key_rotation'
      | 'did_snapshot'
      | 'plc_operation';
    handle?: string | null;
    previousHandle?: string | null;
    pdsEndpoint?: string | null;
    signingKey?: string | null;
    rotationKeys?: string[];
    alsoKnownAs?: string[];
    accountActive?: boolean;
    accountStatus?: string | null;
    plcCid?: string | null;
    rawOperation?: unknown;
    observedAt?: Date;
  }): Promise<void> {
    if (!isOsintRetentionEnabled()) return;
    try {
      if (params.plcCid) {
        const existing = await db
          .select({ id: osintIdentityEvents.id })
          .from(osintIdentityEvents)
          .where(
            and(
              eq(osintIdentityEvents.did, params.did),
              eq(osintIdentityEvents.plcCid, params.plcCid)
            )
          )
          .limit(1);
        if (existing.length > 0) return;
      }

      const pdsHost = extractSafeHostname(params.pdsEndpoint);
      await db.insert(osintIdentityEvents).values({
        did: params.did,
        eventType: params.eventType,
        handle: params.handle || null,
        previousHandle: params.previousHandle || null,
        pdsEndpoint: params.pdsEndpoint || null,
        pdsHost,
        signingKey: params.signingKey || null,
        rotationKeys: params.rotationKeys || [],
        alsoKnownAs: params.alsoKnownAs || [],
        accountActive:
          typeof params.accountActive === 'boolean'
            ? params.accountActive
            : null,
        accountStatus: params.accountStatus || null,
        plcCid: params.plcCid || null,
        rawOperation: params.rawOperation ?? null,
        ...(params.observedAt ? { observedAt: params.observedAt } : {}),
      });
    } catch (error) {
      console.error(
        '[OSINT] Failed to record identity transition for %s:',
        params.did,
        error
      );
    }
  }

  /**
   * Compare a resolved DID Document against the last recorded snapshot for that DID
   * and log pds_migration / key_rotation / initial did_snapshot events automatically.
   */
  async observeResolvedDidDocument(
    did: string,
    doc: {
      alsoKnownAs?: string[];
      verificationMethod?: Array<{ id?: string; publicKeyMultibase?: string }>;
      service?: Array<{
        id?: string;
        type?: string;
        serviceEndpoint?: unknown;
      }>;
    }
  ): Promise<void> {
    if (!isOsintRetentionEnabled() || !doc) return;
    try {
      const pdsSvc = (doc.service || []).find(
        (s) =>
          s.id === '#atproto_pds' ||
          s.id === `${did}#atproto_pds` ||
          s.type === 'AtprotoPersonalDataServer'
      );
      const pdsEndpoint =
        typeof pdsSvc?.serviceEndpoint === 'string'
          ? pdsSvc.serviceEndpoint
          : null;
      const vm =
        (doc.verificationMethod || []).find(
          (m) => m.id === `${did}#atproto` || m.id?.endsWith('#atproto')
        ) || (doc.verificationMethod || [])[0];
      const signingKey = vm?.publicKeyMultibase
        ? `did:key:${vm.publicKeyMultibase}`
        : null;
      const aka = Array.isArray(doc.alsoKnownAs) ? doc.alsoKnownAs : [];
      const handleFromAka = aka
        .find((a) => typeof a === 'string' && a.startsWith('at://'))
        ?.slice(5);

      const [latest] = await db
        .select()
        .from(osintIdentityEvents)
        .where(
          and(
            eq(osintIdentityEvents.did, did),
            inArray(osintIdentityEvents.eventType, [
              'did_snapshot',
              'pds_migration',
              'key_rotation',
            ])
          )
        )
        .orderBy(
          desc(osintIdentityEvents.observedAt),
          desc(osintIdentityEvents.id)
        )
        .limit(1);

      if (!latest) {
        await this.recordIdentityTransition({
          did,
          eventType: 'did_snapshot',
          handle: handleFromAka || null,
          pdsEndpoint,
          signingKey,
          alsoKnownAs: aka,
        });
        return;
      }

      if (
        pdsEndpoint &&
        latest.pdsEndpoint &&
        pdsEndpoint !== latest.pdsEndpoint
      ) {
        await this.recordIdentityTransition({
          did,
          eventType: 'pds_migration',
          handle: handleFromAka || latest.handle,
          pdsEndpoint,
          signingKey: signingKey || latest.signingKey,
          alsoKnownAs: aka,
          rawOperation: {
            previousPdsEndpoint: latest.pdsEndpoint,
            newPdsEndpoint: pdsEndpoint,
          },
        });
      }
      if (signingKey && latest.signingKey && signingKey !== latest.signingKey) {
        await this.recordIdentityTransition({
          did,
          eventType: 'key_rotation',
          handle: handleFromAka || latest.handle,
          pdsEndpoint: pdsEndpoint || latest.pdsEndpoint,
          signingKey,
          alsoKnownAs: aka,
          rawOperation: {
            previousSigningKey: latest.signingKey,
            newSigningKey: signingKey,
          },
        });
      }
    } catch {
      // non-fatal observer
    }
  }

  /**
   * 2B. Pull and index PLC Directory audit log (`/<did>/log/audit`) for complete
   * historical rotationKeys, handle aliases, key rotations, and PDS host migrations.
   */
  async syncPlcAuditLog(did: string): Promise<{
    did: string;
    imported: number;
    events: Array<typeof osintIdentityEvents.$inferSelect>;
  }> {
    if (
      !did.startsWith('did:plc:') ||
      !/^did:plc:[a-z0-9]{20,32}$/i.test(did)
    ) {
      const existing = await db
        .select()
        .from(osintIdentityEvents)
        .where(eq(osintIdentityEvents.did, did))
        .orderBy(desc(osintIdentityEvents.observedAt));
      return { did, imported: 0, events: existing };
    }

    const plcBase = process.env.PLC_DIRECTORY_URL || 'https://plc.directory';
    let baseParsed: URL;
    try {
      baseParsed = new URL(plcBase);
    } catch {
      throw new Error('Invalid PLC_DIRECTORY_URL configuration');
    }

    const target = new URL(baseParsed.origin);
    target.pathname = `${baseParsed.pathname.replace(/\/$/, '')}/${encodeURIComponent(did)}/log/audit`;

    const allowLoopback =
      process.env.ALLOW_LOOPBACK_PLC_AUDIT === 'true' &&
      isLoopbackHost(target.hostname);

    const loopbackUrl = allowLoopback
      ? buildUntaintedLoopbackUrl(target)
      : null;
    if (!allowLoopback && !isUrlSafeToFetch(target.toString())) {
      throw new Error('PLC directory URL failed SSRF safety check');
    }

    const res = loopbackUrl
      ? await fetch(loopbackUrl, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(8000),
        })
      : await safeFetch(target.toString(), {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(8000),
        });

    if (!res.ok) {
      throw new Error(`PLC audit log returned HTTP ${res.status}`);
    }

    const auditEntries = (await res.json()) as Array<{
      did?: string;
      cid?: string;
      nullified?: boolean;
      createdAt?: string;
      operation?: {
        type?: string;
        prev?: string | null;
        rotationKeys?: string[];
        verificationMethods?: Record<string, string>;
        alsoKnownAs?: string[];
        services?: Record<string, { type?: string; endpoint?: string }>;
        handle?: string;
        service?: string;
      };
    }>;

    let imported = 0;
    let prevHandle: string | null = null;
    if (Array.isArray(auditEntries)) {
      for (const entry of auditEntries) {
        if (!entry || typeof entry !== 'object') continue;
        const op = entry.operation || {};
        const aka = Array.isArray(op.alsoKnownAs) ? op.alsoKnownAs : [];
        const handle =
          aka
            .find((a) => typeof a === 'string' && a.startsWith('at://'))
            ?.slice(5) || (typeof op.handle === 'string' ? op.handle : null);
        const pdsEndpoint =
          op.services?.atproto_pds?.endpoint ||
          (typeof op.service === 'string' ? op.service : null);
        const signingKey = op.verificationMethods?.atproto || null;
        const rotationKeys = Array.isArray(op.rotationKeys)
          ? op.rotationKeys
          : [];
        const observedAt = entry.createdAt
          ? new Date(entry.createdAt)
          : new Date();

        const beforeCount = entry.cid
          ? (
              await db
                .select({ id: osintIdentityEvents.id })
                .from(osintIdentityEvents)
                .where(
                  and(
                    eq(osintIdentityEvents.did, did),
                    eq(osintIdentityEvents.plcCid, entry.cid)
                  )
                )
                .limit(1)
            ).length
          : 0;

        if (beforeCount === 0) {
          await this.recordIdentityTransition({
            did,
            eventType: 'plc_operation',
            handle,
            previousHandle:
              prevHandle && handle && prevHandle !== handle ? prevHandle : null,
            pdsEndpoint,
            signingKey,
            rotationKeys,
            alsoKnownAs: aka,
            plcCid: entry.cid || null,
            rawOperation: entry,
            observedAt,
          });
          imported++;
        }
        if (handle) prevHandle = handle;
      }
    }

    const events = await db
      .select()
      .from(osintIdentityEvents)
      .where(eq(osintIdentityEvents.did, did))
      .orderBy(
        desc(osintIdentityEvents.observedAt),
        desc(osintIdentityEvents.id)
      );

    return { did, imported, events };
  }

  /**
   * 3A. Record TID clock-skew, client fingerprint & co-amplification target signal
   */
  async recordTimingSignal(params: {
    uri: string;
    repoDid: string;
    collection: string;
    rkey: string;
    record: Record<string, unknown>;
    relayTime?: Date;
  }): Promise<{ clockSkewMs: number | null }> {
    if (!isOsintRetentionEnabled()) return { clockSkewMs: null };
    try {
      const decoded = decodeAtprotoTid(params.rkey);
      const relayTimeMs = params.relayTime ? params.relayTime.getTime() : null;
      let recordCreatedAtMs: number | null = null;
      if (typeof params.record.createdAt === 'string') {
        const parsedTs = Date.parse(params.record.createdAt);
        if (!Number.isNaN(parsedTs)) recordCreatedAtMs = parsedTs;
      }

      const tidTimestampMs = decoded ? decoded.timestampMs : null;
      const tidClockId = decoded ? decoded.clockId : null;
      const clockSkewMs =
        tidTimestampMs !== null && relayTimeMs !== null
          ? tidTimestampMs - relayTimeMs
          : null;
      const createdDriftMs =
        recordCreatedAtMs !== null && tidTimestampMs !== null
          ? recordCreatedAtMs - tidTimestampMs
          : null;

      let targetUri: string | null = null;
      const subj = params.record.subject;
      if (typeof subj === 'string') {
        targetUri = subj;
      } else if (subj && typeof subj === 'object') {
        const u = (subj as { uri?: unknown }).uri;
        if (typeof u === 'string') targetUri = u;
      }
      if (
        !targetUri &&
        params.record.reply &&
        typeof params.record.reply === 'object'
      ) {
        const rep = params.record.reply as {
          root?: { uri?: unknown };
          parent?: { uri?: unknown };
        };
        if (typeof rep.root?.uri === 'string') targetUri = rep.root.uri;
        else if (typeof rep.parent?.uri === 'string')
          targetUri = rep.parent.uri;
      }
      if (
        !targetUri &&
        params.record.embed &&
        typeof params.record.embed === 'object'
      ) {
        const emb = params.record.embed as {
          record?: { uri?: unknown; record?: { uri?: unknown } };
        };
        if (typeof emb.record?.uri === 'string') targetUri = emb.record.uri;
        else if (typeof emb.record?.record?.uri === 'string') {
          targetUri = emb.record.record.uri;
        }
      }

      const via =
        typeof params.record.via === 'string'
          ? params.record.via
          : typeof params.record.$client === 'string'
            ? params.record.$client
            : null;
      const langs = Array.isArray(params.record.langs)
        ? params.record.langs.join(',')
        : '';
      const extraKeys = Object.keys(params.record)
        .filter(
          (k) =>
            ![
              '$type',
              'text',
              'createdAt',
              'langs',
              'facets',
              'reply',
              'embed',
              'labels',
              'tags',
              'subject',
            ].includes(k)
        )
        .sort()
        .join(',');
      const clientFingerprint =
        [
          via ? `via:${via}` : null,
          langs ? `lang:${langs}` : null,
          extraKeys ? `ext:${extraKeys}` : null,
        ]
          .filter(Boolean)
          .join('|') || null;

      await db
        .insert(osintTimingSignals)
        .values({
          uri: params.uri,
          repoDid: params.repoDid,
          collection: params.collection,
          rkey: params.rkey,
          tidTimestampMs,
          tidClockId,
          recordCreatedAtMs,
          relayTimeMs,
          clockSkewMs,
          createdDriftMs,
          targetUri,
          clientFingerprint,
        })
        .onConflictDoNothing();

      return { clockSkewMs };
    } catch (error) {
      console.error(
        '[OSINT] Failed to record timing signal for %s:',
        params.uri,
        error
      );
      return { clockSkewMs: null };
    }
  }

  /**
   * 3B. Media Forensics & 64-bit Perceptual Hashing (dHash + aHash via sharp)
   */
  async analyzeAndIndexMedia(params: {
    did: string;
    cid: string;
    data: Buffer;
    mimeType?: string;
    sourceUri?: string;
    persist?: boolean;
  }): Promise<{
    did: string;
    cid: string;
    sha256Hex: string;
    dhashHex: string | null;
    ahashHex: string | null;
    width: number | null;
    height: number | null;
    format: string | null;
    hasExif: boolean;
    rawMetadata: Record<string, unknown>;
  }> {
    const sha256Hex = crypto
      .createHash('sha256')
      .update(params.data)
      .digest('hex');

    let dhashHex: string | null = null;
    let ahashHex: string | null = null;
    let width: number | null = null;
    let height: number | null = null;
    let format: string | null = null;
    let hasExif = false;
    const rawMetadata: Record<string, unknown> = {};

    try {
      const meta = await sharp(params.data, {
        failOn: 'none',
        limitInputPixels: 100_000_000,
      }).metadata();

      width = meta.width ?? null;
      height = meta.height ?? null;
      format = meta.format ?? null;
      hasExif = Boolean(meta.exif && meta.exif.length > 0);

      rawMetadata.space = meta.space;
      rawMetadata.channels = meta.channels;
      rawMetadata.depth = meta.depth;
      rawMetadata.density = meta.density;
      rawMetadata.chromaSubsampling = meta.chromaSubsampling;
      rawMetadata.orientation = meta.orientation;
      rawMetadata.hasProfile = meta.hasProfile;
      rawMetadata.hasAlpha = meta.hasAlpha;
      rawMetadata.exifBytes = meta.exif ? meta.exif.length : 0;
      rawMetadata.iccBytes = meta.icc ? meta.icc.length : 0;
      rawMetadata.iptcBytes = meta.iptc ? meta.iptc.length : 0;
      rawMetadata.xmpBytes = meta.xmp ? meta.xmp.length : 0;

      if (meta.exif && meta.exif.length > 0) {
        const exifStrings = extractPrintableMetadataStrings(meta.exif);
        rawMetadata.exifPrintableTags = exifStrings;
        rawMetadata.containsGpsTag = meta.exif.includes(Buffer.from('GPS'));
      }
      if (meta.xmp && meta.xmp.length > 0) {
        rawMetadata.xmpPrintableTags = extractPrintableMetadataStrings(
          meta.xmp
        );
      }

      // Compute 64-bit 2D-DCT perceptual hash (pHash): 32x32 single-channel grayscale
      const phashPixels = await sharp(params.data, {
        failOn: 'none',
        limitInputPixels: 100_000_000,
      })
        .rotate()
        .removeAlpha()
        .grayscale()
        .resize(32, 32, { fit: 'fill', kernel: 'lanczos3' })
        .raw()
        .toBuffer();

      if (phashPixels.length >= 1024) {
        dhashHex = computeDctPhash32(phashPixels);
      }

      // Compute 64-bit average hash (aHash): 8x8 single-channel grayscale
      const ahashPixels = await sharp(params.data, {
        failOn: 'none',
        limitInputPixels: 100_000_000,
      })
        .rotate()
        .removeAlpha()
        .grayscale()
        .resize(8, 8, { fit: 'fill', kernel: 'lanczos3' })
        .raw()
        .toBuffer();

      if (ahashPixels.length >= 64) {
        let sum = 0;
        for (let i = 0; i < 64; i++) sum += ahashPixels[i];
        const mean = sum / 64;
        let aBits = 0n;
        for (let i = 0; i < 64; i++) {
          aBits = (aBits << 1n) | (ahashPixels[i] >= mean ? 1n : 0n);
        }
        ahashHex = aBits.toString(16).padStart(16, '0');
      }
    } catch {
      // Non-image binary blob; still record SHA-256 & byte size
    }

    if (params.persist !== false && isOsintRetentionEnabled()) {
      try {
        await db
          .insert(osintMediaForensics)
          .values({
            did: params.did,
            cid: params.cid,
            sourceUri: params.sourceUri || null,
            mimeType: params.mimeType || null,
            byteSize: params.data.length,
            sha256Hex,
            dhashHex,
            ahashHex,
            width,
            height,
            format,
            hasExif,
            rawMetadata,
          })
          .onConflictDoUpdate({
            target: [osintMediaForensics.did, osintMediaForensics.cid],
            set: {
              sourceUri:
                params.sourceUri || sql`osint_media_forensics.source_uri`,
              dhashHex: dhashHex || sql`osint_media_forensics.dhash_hex`,
              ahashHex: ahashHex || sql`osint_media_forensics.ahash_hex`,
              rawMetadata,
            },
          });
      } catch (error) {
        console.error(
          '[OSINT] Failed to persist media forensics for %s/%s:',
          params.did,
          params.cid,
          error
        );
      }
    }

    return {
      did: params.did,
      cid: params.cid,
      sha256Hex,
      dhashHex,
      ahashHex,
      width,
      height,
      format,
      hasExif,
      rawMetadata,
    };
  }

  /**
   * 4 & 5. Extract artifacts/selectors and evaluate active OSINT watchlists
   * on every created/updated record.
   */
  async processRecordIntelligence(params: {
    uri: string;
    cid?: string;
    repoDid: string;
    collection: string;
    rkey: string;
    record: Record<string, unknown>;
    relayTime?: Date;
  }): Promise<void> {
    if (!isOsintRetentionEnabled()) return;

    const { clockSkewMs } = await this.recordTimingSignal({
      uri: params.uri,
      repoDid: params.repoDid,
      collection: params.collection,
      rkey: params.rkey,
      record: params.record,
      relayTime: params.relayTime,
    });

    const artifacts = extractArtifactsFromRecord(params.record);
    if (artifacts.length > 0) {
      try {
        await db.insert(osintArtifacts).values(
          artifacts.map((a) => ({
            sourceUri: params.uri,
            repoDid: params.repoDid,
            artifactType: a.artifactType,
            value: a.value,
            rawValue: a.rawValue,
            metadata: a.metadata ?? null,
          }))
        );
      } catch (error) {
        console.error(
          '[OSINT] Failed to persist artifacts for %s:',
          params.uri,
          error
        );
      }
    }

    // Link any embedded blob CIDs on this post/profile to sourceUri in osint_media_forensics
    const blobCids = this.extractBlobCidsFromRecord(params.record);
    if (blobCids.length > 0) {
      try {
        await db
          .update(osintMediaForensics)
          .set({ sourceUri: params.uri })
          .where(
            and(
              eq(osintMediaForensics.did, params.repoDid),
              inArray(osintMediaForensics.cid, blobCids)
            )
          );
      } catch {
        // non-fatal
      }
    }

    await this.evaluateWatchlists({
      uri: params.uri,
      repoDid: params.repoDid,
      collection: params.collection,
      record: params.record,
      artifacts,
      blobCids,
      clockSkewMs,
    });
  }

  private extractBlobCidsFromRecord(record: Record<string, unknown>): string[] {
    const cids: string[] = [];
    const extractOne = (blob: unknown) => {
      if (!blob || typeof blob !== 'object') return;
      const b = blob as Record<string, unknown>;
      if (typeof b.cid === 'string') cids.push(b.cid);
      if (b.ref && typeof b.ref === 'object') {
        const link = (b.ref as { $link?: unknown }).$link;
        if (typeof link === 'string') cids.push(link);
      }
    };

    if (record.avatar) extractOne(record.avatar);
    if (record.banner) extractOne(record.banner);
    if (record.embed && typeof record.embed === 'object') {
      const emb = record.embed as Record<string, unknown>;
      if (Array.isArray(emb.images)) {
        for (const img of emb.images) {
          if (img && typeof img === 'object') {
            extractOne((img as Record<string, unknown>).image);
          }
        }
      }
      if (emb.video) extractOne(emb.video);
      if (emb.external && typeof emb.external === 'object') {
        extractOne((emb.external as Record<string, unknown>).thumb);
      }
    }
    return Array.from(new Set(cids));
  }

  async evaluateWatchlists(params: {
    uri: string;
    repoDid: string;
    collection: string;
    record: Record<string, unknown>;
    artifacts: Array<{ artifactType: string; value: string }>;
    blobCids?: string[];
    clockSkewMs?: number | null;
  }): Promise<number> {
    const watchlists = await this.getActiveWatchlists();
    if (watchlists.length === 0) return 0;

    const textCombined = [
      typeof params.record.text === 'string' ? params.record.text : '',
      typeof params.record.description === 'string'
        ? params.record.description
        : '',
      typeof params.record.name === 'string' ? params.record.name : '',
    ]
      .join(' ')
      .toLowerCase();

    const domains = new Set(
      params.artifacts
        .filter((a) => a.artifactType === 'domain')
        .map((a) => a.value.toLowerCase())
    );
    const artifactVals = new Set(
      params.artifacts.map((a) => a.value.toLowerCase())
    );

    let actorPdsHost: string | null | undefined;
    let mediaRows: Array<{ cid: string; dhashHex: string | null }> | undefined;
    let totalMatched = 0;

    for (const wl of watchlists) {
      const rules = (wl.rules || {}) as WatchlistRules;
      if (
        Array.isArray(rules.collections) &&
        rules.collections.length > 0 &&
        !rules.collections.includes(params.collection)
      ) {
        continue;
      }

      if (
        Array.isArray(rules.excludedKeywords) &&
        rules.excludedKeywords.some(
          (kw) => kw && textCombined.includes(kw.toLowerCase())
        )
      ) {
        continue;
      }

      const reasons: string[] = [];

      if (Array.isArray(rules.dids) && rules.dids.includes(params.repoDid)) {
        reasons.push(`did:${params.repoDid}`);
      }

      if (Array.isArray(rules.keywords)) {
        for (const kw of rules.keywords) {
          if (kw && textCombined.includes(kw.toLowerCase())) {
            reasons.push(`keyword:${kw}`);
          }
        }
      }

      if (Array.isArray(rules.domains)) {
        for (const dom of rules.domains) {
          const d = dom.toLowerCase();
          if (
            domains.has(d) ||
            Array.from(domains).some((seenDom) => seenDom.endsWith(`.${d}`))
          ) {
            reasons.push(`domain:${d}`);
          }
        }
      }

      if (Array.isArray(rules.artifactValues)) {
        for (const av of rules.artifactValues) {
          if (av && artifactVals.has(av.toLowerCase())) {
            reasons.push(`artifact:${av}`);
          }
        }
      }

      if (Array.isArray(rules.pdsHosts) && rules.pdsHosts.length > 0) {
        if (actorPdsHost === undefined) {
          const [idEv] = await db
            .select({ pdsHost: osintIdentityEvents.pdsHost })
            .from(osintIdentityEvents)
            .where(eq(osintIdentityEvents.did, params.repoDid))
            .orderBy(desc(osintIdentityEvents.observedAt))
            .limit(1);
          actorPdsHost = idEv?.pdsHost || null;
        }
        if (
          actorPdsHost &&
          rules.pdsHosts.some((h) => h.toLowerCase() === actorPdsHost)
        ) {
          reasons.push(`pdsHost:${actorPdsHost}`);
        }
      }

      if (
        typeof rules.minClockSkewMs === 'number' &&
        typeof params.clockSkewMs === 'number' &&
        Math.abs(params.clockSkewMs) >= rules.minClockSkewMs
      ) {
        reasons.push(`clockSkewMs:${params.clockSkewMs}`);
      }

      if (rules.dhashHex && params.blobCids && params.blobCids.length > 0) {
        if (mediaRows === undefined) {
          mediaRows = await db
            .select({
              cid: osintMediaForensics.cid,
              dhashHex: osintMediaForensics.dhashHex,
            })
            .from(osintMediaForensics)
            .where(
              and(
                eq(osintMediaForensics.did, params.repoDid),
                inArray(osintMediaForensics.cid, params.blobCids)
              )
            );
        }
        const maxDist = rules.maxHammingDistance ?? 10;
        for (const mr of mediaRows) {
          if (!mr.dhashHex) continue;
          const dist = computeHexHammingDistance(rules.dhashHex, mr.dhashHex);
          if (dist <= maxDist) {
            reasons.push(`dhash:${mr.cid}(dist=${dist})`);
          }
        }
      }

      if (reasons.length === 0) continue;

      const preview = textCombined.slice(0, 280) || params.uri;
      const inserted = await db
        .insert(osintWatchlistMatches)
        .values({
          watchlistId: wl.id,
          uri: params.uri,
          repoDid: params.repoDid,
          collection: params.collection,
          matchedReasons: reasons,
          recordPreview: preview,
        })
        .onConflictDoNothing()
        .returning({ id: osintWatchlistMatches.id });

      if (inserted.length > 0) {
        totalMatched++;
        await db
          .update(osintWatchlists)
          .set({
            matchCount: sql`${osintWatchlists.matchCount} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(osintWatchlists.id, wl.id));

        osintAlertsEmitter.emit('match', {
          watchlistId: wl.id,
          slug: wl.slug,
          watchlistName: wl.name,
          uri: params.uri,
          repoDid: params.repoDid,
          collection: params.collection,
          matchedReasons: reasons,
          recordPreview: preview,
          matchedAt: new Date().toISOString(),
        });
      }
    }

    return totalMatched;
  }

  /**
   * Create or update a Watchlist AND register it as a native ATProto FeedGenerator
   * (`at://<appviewDid>/app.bsky.feed.generator/osint-<slug>`)
   */
  async upsertWatchlist(params: {
    slug: string;
    name: string;
    description?: string;
    createdBy: string;
    enabled?: boolean;
    rules: WatchlistRules;
    retroactiveScan?: boolean;
  }): Promise<{
    watchlist: OsintWatchlist;
    feedUri: string;
    retroactiveMatches: number;
  }> {
    const cleanSlug = params.slug
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .slice(0, 96);
    if (!cleanSlug) {
      throw new Error('Invalid watchlist slug');
    }

    const appviewDid = process.env.APPVIEW_DID || 'did:web:aurora-prism.local';
    const feedUri = `at://${appviewDid}/app.bsky.feed.generator/osint-${cleanSlug}`;
    const syntheticCid = `bafyreiosintwl${crypto
      .createHash('sha256')
      .update(feedUri)
      .digest('hex')
      .slice(0, 44)}`;

    // Ensure creator & appview users exist so feed_generators FK is satisfied
    await db
      .insert(users)
      .values({ did: appviewDid, handle: 'osint.aurora.local' })
      .onConflictDoNothing();
    await db
      .insert(users)
      .values({ did: params.createdBy, handle: 'handle.invalid' })
      .onConflictDoNothing();

    await db
      .insert(feedGenerators)
      .values({
        uri: feedUri,
        cid: syntheticCid,
        creatorDid: appviewDid,
        did: appviewDid,
        displayName: `[OSINT] ${params.name}`.slice(0, 240),
        description:
          params.description ||
          `Aurora-Prism live OSINT watchlist feed (${cleanSlug})`,
        createdAt: new Date(),
      })
      .onConflictDoUpdate({
        target: feedGenerators.uri,
        set: {
          displayName: `[OSINT] ${params.name}`.slice(0, 240),
          description:
            params.description ||
            `Aurora-Prism live OSINT watchlist feed (${cleanSlug})`,
        },
      });

    const [watchlist] = await db
      .insert(osintWatchlists)
      .values({
        slug: cleanSlug,
        name: params.name,
        description: params.description || null,
        createdBy: params.createdBy,
        enabled: params.enabled !== false,
        rules: params.rules,
        feedUri,
      })
      .onConflictDoUpdate({
        target: osintWatchlists.slug,
        set: {
          name: params.name,
          description: params.description || null,
          enabled: params.enabled !== false,
          rules: params.rules,
          feedUri,
          updatedAt: new Date(),
        },
      })
      .returning();

    this.invalidateWatchlistCache();

    let retroactiveMatches = 0;
    if (params.retroactiveScan !== false) {
      const recentPosts = await db
        .select()
        .from(posts)
        .orderBy(desc(posts.createdAt))
        .limit(500);
      for (const p of recentPosts) {
        const postRecord: Record<string, unknown> = {
          $type: 'app.bsky.feed.post',
          text: p.text,
          langs: p.langs,
          facets: p.facets,
          embed: p.embed,
          tags: p.tags,
          createdAt: p.createdAt.toISOString(),
        };
        const arts = extractArtifactsFromRecord(postRecord);
        const cids = this.extractBlobCidsFromRecord(postRecord);
        retroactiveMatches += await this.evaluateWatchlists({
          uri: p.uri,
          repoDid: p.authorDid,
          collection: 'app.bsky.feed.post',
          record: postRecord,
          artifacts: arts,
          blobCids: cids,
        });
      }
    }

    const [refreshed] = await db
      .select()
      .from(osintWatchlists)
      .where(eq(osintWatchlists.id, watchlist.id));

    return {
      watchlist: refreshed || watchlist,
      feedUri,
      retroactiveMatches,
    };
  }

  /**
   * Resolve an OSINT watchlist feed skeleton (`at://.../app.bsky.feed.generator/osint-<slug>`)
   */
  async getWatchlistFeedSkeleton(
    feedUri: string,
    limit: number = 50,
    cursor?: string
  ): Promise<{ feed: Array<{ post: string }>; cursor?: string } | null> {
    const rkey = feedUri.split('/').pop() || '';
    let [wl] = await db
      .select()
      .from(osintWatchlists)
      .where(eq(osintWatchlists.feedUri, feedUri))
      .limit(1);

    if (!wl && rkey.startsWith('osint-')) {
      const slug = rkey.slice('osint-'.length);
      [wl] = await db
        .select()
        .from(osintWatchlists)
        .where(eq(osintWatchlists.slug, slug))
        .limit(1);
    }

    if (!wl) return null;

    const maxId = cursor ? Number.parseInt(cursor, 10) : null;
    const conditions = [
      eq(osintWatchlistMatches.watchlistId, wl.id),
      eq(osintWatchlistMatches.collection, 'app.bsky.feed.post'),
    ];
    if (maxId && Number.isInteger(maxId)) {
      conditions.push(sql`${osintWatchlistMatches.id} < ${maxId}`);
    }

    const matches = await db
      .select()
      .from(osintWatchlistMatches)
      .where(and(...conditions))
      .orderBy(desc(osintWatchlistMatches.id))
      .limit(limit);

    // Filter to currently live posts so standard Bluesky getFeed hydration succeeds cleanly
    const uris = matches.map((m) => m.uri);
    const livePosts =
      uris.length > 0
        ? await db
            .select({ uri: posts.uri })
            .from(posts)
            .where(inArray(posts.uri, uris))
        : [];
    const liveSet = new Set(livePosts.map((p) => p.uri));
    const orderedLive = matches.filter((m) => liveSet.has(m.uri));
    const last = matches.length >= limit ? matches[matches.length - 1] : null;

    return {
      feed: orderedLive.map((m) => ({ post: m.uri })),
      ...(last ? { cursor: String(last.id) } : {}),
    };
  }

  /**
   * Detect Coordinated Inauthentic Behavior (CIB) co-amplification bursts,
   * forged/backdated timestamps, and shared TID clockIds / client fingerprints.
   */
  async detectCoordinatedActivity(params: {
    windowSeconds?: number;
    minActors?: number;
    targetUri?: string;
    limit?: number;
  }) {
    const windowMs = Math.max(1, params.windowSeconds ?? 60) * 1000;
    const minActors = Math.max(2, params.minActors ?? 2);
    const limit = Math.min(200, Math.max(1, params.limit ?? 50));

    const whereTarget = params.targetUri
      ? eq(osintTimingSignals.targetUri, params.targetUri)
      : sql`${osintTimingSignals.targetUri} IS NOT NULL`;

    const signals = await db
      .select()
      .from(osintTimingSignals)
      .where(whereTarget)
      .orderBy(desc(osintTimingSignals.indexedAt))
      .limit(2000);

    // Group signals by targetUri and find sliding-window bursts of >= minActors distinct DIDs
    const byTarget = new Map<string, typeof signals>();
    for (const s of signals) {
      if (!s.targetUri) continue;
      const list = byTarget.get(s.targetUri) || [];
      list.push(s);
      byTarget.set(s.targetUri, list);
    }

    const coAmplificationBursts: Array<{
      targetUri: string;
      actorCount: number;
      eventCount: number;
      spanMs: number;
      sharedClockIds: number[];
      actors: string[];
      collections: string[];
      windowStartIso: string;
      windowEndIso: string;
    }> = [];

    for (const [targetUri, items] of byTarget.entries()) {
      const sorted = [...items].sort((a, b) => {
        const ta = a.tidTimestampMs ?? a.indexedAt.getTime();
        const tb = b.tidTimestampMs ?? b.indexedAt.getTime();
        return ta - tb;
      });

      let bestActors: string[] = [];
      let bestSlice: typeof sorted = [];
      let left = 0;
      for (let right = 0; right < sorted.length; right++) {
        const tRight =
          sorted[right].tidTimestampMs ?? sorted[right].indexedAt.getTime();
        while (
          left < right &&
          tRight -
            (sorted[left].tidTimestampMs ?? sorted[left].indexedAt.getTime()) >
            windowMs
        ) {
          left++;
        }
        const slice = sorted.slice(left, right + 1);
        const distinctActors = Array.from(new Set(slice.map((x) => x.repoDid)));
        if (
          distinctActors.length >= minActors &&
          distinctActors.length > bestActors.length
        ) {
          bestActors = distinctActors;
          bestSlice = slice;
        }
      }

      if (bestActors.length >= minActors && bestSlice.length > 0) {
        const t0 =
          bestSlice[0].tidTimestampMs ?? bestSlice[0].indexedAt.getTime();
        const t1 =
          bestSlice[bestSlice.length - 1].tidTimestampMs ??
          bestSlice[bestSlice.length - 1].indexedAt.getTime();
        const clockCounts = new Map<number, Set<string>>();
        for (const item of bestSlice) {
          if (typeof item.tidClockId === 'number') {
            const set = clockCounts.get(item.tidClockId) || new Set<string>();
            set.add(item.repoDid);
            clockCounts.set(item.tidClockId, set);
          }
        }
        const sharedClockIds = Array.from(clockCounts.entries())
          .filter(([, dids]) => dids.size >= 2)
          .map(([cid]) => cid);

        coAmplificationBursts.push({
          targetUri,
          actorCount: bestActors.length,
          eventCount: bestSlice.length,
          spanMs: Math.max(0, t1 - t0),
          sharedClockIds,
          actors: bestActors,
          collections: Array.from(new Set(bestSlice.map((x) => x.collection))),
          windowStartIso: new Date(t0).toISOString(),
          windowEndIso: new Date(t1).toISOString(),
        });
      }
    }

    coAmplificationBursts.sort(
      (a, b) => b.actorCount - a.actorCount || a.spanMs - b.spanMs
    );

    // Temporal / timestamp forgery anomalies (|createdDriftMs| >= 60s or |clockSkewMs| >= 60s)
    const temporalAnomalies = await db
      .select()
      .from(osintTimingSignals)
      .where(
        or(
          gte(sql`ABS(${osintTimingSignals.createdDriftMs})`, 60_000),
          gte(sql`ABS(${osintTimingSignals.clockSkewMs})`, 60_000)
        )
      )
      .orderBy(desc(osintTimingSignals.indexedAt))
      .limit(limit);

    return {
      coAmplificationBursts: coAmplificationBursts.slice(0, limit),
      temporalAnomalies,
    };
  }

  /**
   * Search visually similar media across all indexed DIDs using 64-bit dHash Hamming distance.
   */
  async searchSimilarMedia(params: {
    dhashHex?: string;
    cid?: string;
    maxDistance?: number;
    limit?: number;
  }) {
    let targetHash = params.dhashHex?.toLowerCase() || null;
    if (!targetHash && params.cid) {
      const [ref] = await db
        .select()
        .from(osintMediaForensics)
        .where(eq(osintMediaForensics.cid, params.cid))
        .limit(1);
      targetHash = ref?.dhashHex || null;
    }

    if (!targetHash || targetHash.length !== 16) {
      return { referenceDhash: targetHash, matches: [] };
    }

    const maxDist = Math.min(32, Math.max(0, params.maxDistance ?? 10));
    const limit = Math.min(100, Math.max(1, params.limit ?? 25));

    const candidates = await db
      .select()
      .from(osintMediaForensics)
      .where(sql`${osintMediaForensics.dhashHex} IS NOT NULL`)
      .orderBy(desc(osintMediaForensics.indexedAt))
      .limit(2000);

    const matches = candidates
      .map((row) => ({
        ...row,
        hammingDistance: computeHexHammingDistance(
          targetHash!,
          row.dhashHex || ''
        ),
      }))
      .filter((row) => row.hammingDistance <= maxDist)
      .sort((a, b) => a.hammingDistance - b.hammingDistance)
      .slice(0, limit);

    return {
      referenceDhash: targetHash,
      matches,
    };
  }

  /**
   * Cross-script shingle vector narrative similarity search across indexed posts & tombstones.
   */
  async searchNarratives(params: {
    text: string;
    minSimilarity?: number;
    includeTombstones?: boolean;
    limit?: number;
  }) {
    const queryVec = buildTextShingleVector(params.text);
    const minSim = params.minSimilarity ?? 0.2;
    const limit = Math.min(100, Math.max(1, params.limit ?? 25));

    const liveRows = await db
      .select({
        uri: posts.uri,
        authorDid: posts.authorDid,
        text: posts.text,
        langs: posts.langs,
        createdAt: posts.createdAt,
      })
      .from(posts)
      .orderBy(desc(posts.createdAt))
      .limit(1000);

    const scored: Array<{
      uri: string;
      authorDid: string;
      text: string;
      langs: unknown;
      createdAt: string;
      deleted: boolean;
      similarity: number;
    }> = [];

    for (const r of liveRows) {
      const sim = cosineSimilarity(queryVec, buildTextShingleVector(r.text));
      if (sim >= minSim) {
        scored.push({
          uri: r.uri,
          authorDid: r.authorDid,
          text: r.text,
          langs: r.langs,
          createdAt: r.createdAt.toISOString(),
          deleted: false,
          similarity: Number(sim.toFixed(4)),
        });
      }
    }

    if (params.includeTombstones !== false) {
      const tombRows = await db
        .select()
        .from(osintTombstones)
        .where(eq(osintTombstones.collection, 'app.bsky.feed.post'))
        .orderBy(desc(osintTombstones.deletedAt))
        .limit(500);

      for (const t of tombRows) {
        const snap = (t.recordSnapshot || {}) as {
          text?: string;
          langs?: unknown;
        };
        if (typeof snap.text !== 'string') continue;
        const sim = cosineSimilarity(
          queryVec,
          buildTextShingleVector(snap.text)
        );
        if (sim >= minSim) {
          scored.push({
            uri: t.uri,
            authorDid: t.repoDid,
            text: snap.text,
            langs: snap.langs ?? null,
            createdAt: (t.originalCreatedAt || t.deletedAt).toISOString(),
            deleted: true,
            similarity: Number(sim.toFixed(4)),
          });
        }
      }
    }

    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, limit);
  }

  /**
   * Pivot across infrastructure: PDS hostname, PLC rotation/signing key, or historical handle.
   */
  async pivotInfrastructure(params: {
    pdsHost?: string;
    key?: string;
    handle?: string;
    limit?: number;
  }) {
    const limit = Math.min(200, Math.max(1, params.limit ?? 50));
    const conditions = [];

    if (params.pdsHost) {
      conditions.push(
        eq(osintIdentityEvents.pdsHost, params.pdsHost.toLowerCase())
      );
    }
    if (params.key) {
      const k = params.key.trim();
      conditions.push(
        or(
          eq(osintIdentityEvents.signingKey, k),
          sql`${osintIdentityEvents.rotationKeys} @> ${JSON.stringify([k])}::jsonb`
        )
      );
    }
    if (params.handle) {
      const h = params.handle.toLowerCase().trim();
      conditions.push(
        or(
          ilike(osintIdentityEvents.handle, h),
          ilike(osintIdentityEvents.previousHandle, h),
          sql`${osintIdentityEvents.alsoKnownAs} @> ${JSON.stringify([`at://${h}`])}::jsonb`
        )
      );
    }

    if (conditions.length === 0) {
      return { dids: [], events: [] };
    }

    const events = await db
      .select()
      .from(osintIdentityEvents)
      .where(and(...conditions))
      .orderBy(desc(osintIdentityEvents.observedAt))
      .limit(limit);

    const dids = Array.from(new Set(events.map((e) => e.did)));
    return { dids, events };
  }

  /**
   * Complete chain-of-custody provenance for a live or deleted AT-URI.
   */
  async getRecordProvenance(uri: string) {
    if (!uri.startsWith('at://')) {
      throw new Error('URI must start with at://');
    }
    const parts = uri.slice(5).split('/');
    const repoDid = parts[0] || '';
    const collection = parts[1] || '';
    const rkey = parts.slice(2).join('/');
    const relPath = `${collection}/${rkey}`;

    const [livePost] =
      collection === 'app.bsky.feed.post'
        ? await db.select().from(posts).where(eq(posts.uri, uri)).limit(1)
        : [undefined];

    const [liveGeneric] =
      collection !== 'app.bsky.feed.post'
        ? await db
            .select()
            .from(genericRecords)
            .where(eq(genericRecords.uri, uri))
            .limit(1)
        : [undefined];

    const edits =
      collection === 'app.bsky.feed.post'
        ? await db
            .select()
            .from(postVersions)
            .where(eq(postVersions.postUri, uri))
            .orderBy(desc(postVersions.id))
        : [];

    const tombstones = await db
      .select()
      .from(osintTombstones)
      .where(eq(osintTombstones.uri, uri))
      .orderBy(desc(osintTombstones.deletedAt));

    const repoProofs = await db
      .select()
      .from(osintCommitProofs)
      .where(eq(osintCommitProofs.repoDid, repoDid))
      .orderBy(desc(osintCommitProofs.indexedAt))
      .limit(200);

    const matchingProofs = repoProofs.filter(
      (p) =>
        Array.isArray(p.opsSummary) &&
        p.opsSummary.some((op) => op.path === relPath)
    );

    const [timing] = await db
      .select()
      .from(osintTimingSignals)
      .where(eq(osintTimingSignals.uri, uri))
      .limit(1);

    return {
      uri,
      repoDid,
      collection,
      rkey,
      status:
        livePost || liveGeneric
          ? 'live'
          : tombstones.length > 0
            ? 'deleted_tombstoned'
            : 'unknown',
      liveRecord: livePost || liveGeneric || null,
      editVersions: edits,
      tombstones,
      commitProofs: matchingProofs.map((p) => ({
        id: p.id,
        commitCid: p.commitCid,
        rev: p.rev,
        mstRootCid: p.mstRootCid,
        prevDataCid: p.prevDataCid,
        signingDidKey: p.signingDidKey,
        signatureVerified: p.signatureVerified,
        hasArchivedCarSlice: Boolean(p.carSliceBase64),
        opsSummary: p.opsSummary,
        relayTime: p.relayTime,
        indexedAt: p.indexedAt,
      })),
      timingSignal: timing || null,
    };
  }

  /**
   * Re-verify an archived cryptographic commit proof on demand.
   */
  async verifyStoredProof(params: { commitCid: string; repoDid?: string }) {
    const conditions = [eq(osintCommitProofs.commitCid, params.commitCid)];
    if (params.repoDid) {
      conditions.push(eq(osintCommitProofs.repoDid, params.repoDid));
    }
    const [proof] = await db
      .select()
      .from(osintCommitProofs)
      .where(and(...conditions))
      .limit(1);

    if (!proof) {
      return null;
    }
    if (!proof.carSliceBase64) {
      return {
        found: true,
        commitCid: proof.commitCid,
        repoDid: proof.repoDid,
        rev: proof.rev,
        valid: proof.signatureVerified,
        signatureVerified: proof.signatureVerified,
        mstVerified: false,
        reason: 'CAR slice exceeded inline archive limit; metadata-only proof',
      };
    }

    const reverified = await commitVerifier.reverifyArchivedCarProof({
      repoDid: proof.repoDid,
      carSliceBase64: proof.carSliceBase64,
      signingDidKey: proof.signingDidKey,
      ops: proof.opsSummary,
    });

    return {
      found: true,
      proofId: proof.id,
      repoDid: proof.repoDid,
      ...reverified,
    };
  }

  /**
   * Comprehensive Actor OSINT Dossier
   */
  async getActorDossier(did: string) {
    const [
      userRows,
      identityHistory,
      tombstones,
      proofs,
      timingRows,
      artifactRows,
      mediaRows,
      customLexicons,
    ] = await Promise.all([
      db.select().from(users).where(eq(users.did, did)).limit(1),
      db
        .select()
        .from(osintIdentityEvents)
        .where(eq(osintIdentityEvents.did, did))
        .orderBy(
          desc(osintIdentityEvents.observedAt),
          desc(osintIdentityEvents.id)
        )
        .limit(100),
      db
        .select()
        .from(osintTombstones)
        .where(eq(osintTombstones.repoDid, did))
        .orderBy(desc(osintTombstones.deletedAt))
        .limit(50),
      db
        .select({
          commitCid: osintCommitProofs.commitCid,
          rev: osintCommitProofs.rev,
          signingDidKey: osintCommitProofs.signingDidKey,
          signatureVerified: osintCommitProofs.signatureVerified,
          indexedAt: osintCommitProofs.indexedAt,
        })
        .from(osintCommitProofs)
        .where(eq(osintCommitProofs.repoDid, did))
        .orderBy(desc(osintCommitProofs.indexedAt))
        .limit(50),
      db
        .select()
        .from(osintTimingSignals)
        .where(eq(osintTimingSignals.repoDid, did))
        .orderBy(desc(osintTimingSignals.indexedAt))
        .limit(200),
      db
        .select()
        .from(osintArtifacts)
        .where(eq(osintArtifacts.repoDid, did))
        .orderBy(desc(osintArtifacts.observedAt))
        .limit(200),
      db
        .select()
        .from(osintMediaForensics)
        .where(eq(osintMediaForensics.did, did))
        .orderBy(desc(osintMediaForensics.indexedAt))
        .limit(50),
      db
        .select({
          recordType: genericRecords.recordType,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(genericRecords)
        .where(eq(genericRecords.authorDid, did))
        .groupBy(genericRecords.recordType),
    ]);

    const clockIds = Array.from(
      new Set(
        timingRows
          .map((t) => t.tidClockId)
          .filter((c): c is number => typeof c === 'number')
      )
    );
    const skews = timingRows
      .map((t) => t.clockSkewMs)
      .filter((s): s is number => typeof s === 'number');
    const meanClockSkewMs =
      skews.length > 0
        ? Math.round(skews.reduce((a, b) => a + b, 0) / skews.length)
        : null;

    const domainCounts = new Map<string, number>();
    for (const a of artifactRows) {
      if (a.artifactType === 'domain') {
        domainCounts.set(a.value, (domainCounts.get(a.value) || 0) + 1);
      }
    }
    const topDomains = Array.from(domainCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([domain, count]) => ({ domain, count }));

    return {
      did,
      user: userRows[0] || null,
      identityHistory,
      tombstones,
      recentCommitProofs: proofs,
      timingProfile: {
        sampledOperations: timingRows.length,
        distinctTidClockIds: clockIds,
        meanClockSkewMs,
        clientFingerprints: Array.from(
          new Set(
            timingRows
              .map((t) => t.clientFingerprint)
              .filter((f): f is string => Boolean(f))
          )
        ),
      },
      topDomains,
      recentArtifacts: artifactRows.slice(0, 50),
      mediaForensics: mediaRows,
      customLexiconFootprint: customLexicons,
    };
  }

  /**
   * High-level OSINT Overview telemetry
   */
  async getOverview() {
    const [
      [proofCounts],
      [tombCount],
      [idCount],
      [timingCount],
      [mediaCount],
      [artifactCount],
      watchlists,
      recentMatches,
      recentTombstones,
    ] = await Promise.all([
      db
        .select({
          total: sql<number>`COUNT(*)::int`,
          verified: sql<number>`COUNT(*) FILTER (WHERE ${osintCommitProofs.signatureVerified} = true)::int`,
        })
        .from(osintCommitProofs),
      db.select({ total: sql<number>`COUNT(*)::int` }).from(osintTombstones),
      db
        .select({ total: sql<number>`COUNT(*)::int` })
        .from(osintIdentityEvents),
      db.select({ total: sql<number>`COUNT(*)::int` }).from(osintTimingSignals),
      db
        .select({ total: sql<number>`COUNT(*)::int` })
        .from(osintMediaForensics),
      db.select({ total: sql<number>`COUNT(*)::int` }).from(osintArtifacts),
      db
        .select()
        .from(osintWatchlists)
        .orderBy(desc(osintWatchlists.updatedAt)),
      db
        .select()
        .from(osintWatchlistMatches)
        .orderBy(desc(osintWatchlistMatches.matchedAt))
        .limit(20),
      db
        .select()
        .from(osintTombstones)
        .orderBy(desc(osintTombstones.deletedAt))
        .limit(15),
    ]);

    return {
      retentionEnabled: isOsintRetentionEnabled(),
      counts: {
        commitProofs: proofCounts?.total ?? 0,
        verifiedSignatures: proofCounts?.verified ?? 0,
        tombstones: tombCount?.total ?? 0,
        identityEvents: idCount?.total ?? 0,
        timingSignals: timingCount?.total ?? 0,
        mediaForensics: mediaCount?.total ?? 0,
        artifacts: artifactCount?.total ?? 0,
        watchlists: watchlists.length,
      },
      watchlists,
      recentMatches,
      recentTombstones,
    };
  }

  /**
   * Compliance / legal erasure purge of a DID or URI across all osint_* tables
   */
  async purgeSubject(
    subject: string
  ): Promise<{ purged: boolean; subject: string }> {
    if (subject.startsWith('did:')) {
      await Promise.all([
        db
          .delete(osintCommitProofs)
          .where(eq(osintCommitProofs.repoDid, subject)),
        db.delete(osintTombstones).where(eq(osintTombstones.repoDid, subject)),
        db
          .delete(osintIdentityEvents)
          .where(eq(osintIdentityEvents.did, subject)),
        db
          .delete(osintTimingSignals)
          .where(eq(osintTimingSignals.repoDid, subject)),
        db
          .delete(osintMediaForensics)
          .where(eq(osintMediaForensics.did, subject)),
        db.delete(osintArtifacts).where(eq(osintArtifacts.repoDid, subject)),
        db
          .delete(osintWatchlistMatches)
          .where(eq(osintWatchlistMatches.repoDid, subject)),
      ]);
      return { purged: true, subject };
    }
    if (subject.startsWith('at://')) {
      await Promise.all([
        db.delete(osintTombstones).where(eq(osintTombstones.uri, subject)),
        db
          .delete(osintTimingSignals)
          .where(eq(osintTimingSignals.uri, subject)),
        db.delete(osintArtifacts).where(eq(osintArtifacts.sourceUri, subject)),
        db
          .delete(osintWatchlistMatches)
          .where(eq(osintWatchlistMatches.uri, subject)),
      ]);
      return { purged: true, subject };
    }
    throw new Error('Subject must be a did:* or at://* identifier');
  }
}

export const osintIntelligence = new OsintIntelligenceService();
