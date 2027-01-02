/**
 * ATProto Resolution, Drafts, Embed External View & Contacts Service
 *
 * Implements @atproto/api@0.34.3 endpoints:
 * - com.atproto.identity.{resolveHandle,resolveDid,resolveIdentity}
 * - com.atproto.lexicon.resolveLexicon
 * - app.bsky.embed.getEmbedExternalView
 * - app.bsky.draft.{getDrafts,createDraft,updateDraft,deleteDraft}
 * - app.bsky.contact.{getSyncStatus,getMatches,importContacts,dismissMatch,removeData,sendNotification,startPhoneVerification,verifyPhone}
 */

import crypto from 'crypto';
import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { cborEncode } from '@atproto/lex-cbor';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { db } from '../../../db';
import {
  blocks,
  contactMatches,
  contactVerifications,
  follows,
  genericRecords,
  users,
} from '@shared/schema';
import { and, asc, desc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { storage } from '../../../storage';
import { didResolver } from '../../did-resolver';
import { resolveBuiltInLexiconSchema } from '../../lexicon-validator';
import { isUrlSafeToFetch, safeFetch } from '../../../utils/security';
import {
  buildUntaintedLoopbackUrl,
  isLoopbackHost,
} from '../../../utils/atproto-keys';
import { getProfiles } from '../utils/profile-builder';
import { requireAuthDid } from '../utils/auth-helpers';
import { handleError } from '../utils/error-handler';

const TID_ALPHABET = '234567abcdefghijklmnopqrstuvwxyz';
let lastTidMicros = 0n;

function generateTid(): string {
  let micros = BigInt(Date.now()) * 1000n;
  if (micros <= lastTidMicros) {
    micros = lastTidMicros + 1n;
  }
  lastTidMicros = micros;
  const clockId = BigInt(Math.floor(Math.random() * 1024));
  let val = ((micros & ((1n << 53n) - 1n)) << 10n) | (clockId & 0x3ffn);
  const chars = new Array<string>(13);
  for (let i = 12; i >= 0; i--) {
    chars[i] = TID_ALPHABET[Number(val & 31n)];
    val >>= 5n;
  }
  return chars.join('');
}

// ============================================================================
// com.atproto.identity.*
// ============================================================================

const resolveHandleSchema = z.object({
  handle: z.string().min(1),
});

export async function resolveHandle(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const { handle } = resolveHandleSchema.parse(req.query);
    const normalized = handle.trim().toLowerCase();

    const localUser = await storage.getUserByHandle(normalized);
    if (localUser && localUser.did) {
      res.json({ did: localUser.did });
      return;
    }

    const resolved = await didResolver.resolveHandle(normalized);
    if (!resolved) {
      res.status(400).json({
        error: 'HandleNotFound',
        message: `Unable to resolve handle: ${normalized}`,
      });
      return;
    }

    res.json({ did: resolved });
  } catch (error) {
    handleError(res, error, 'resolveHandle');
  }
}

const resolveDidSchema = z.object({
  did: z.string().startsWith('did:'),
});

export async function resolveDid(req: Request, res: Response): Promise<void> {
  try {
    const { did } = resolveDidSchema.parse(req.query);
    const didDoc = await didResolver.resolveDID(did);
    if (!didDoc) {
      res.status(404).json({
        error: 'DidNotFound',
        message: `DID document not found for ${did}`,
      });
      return;
    }

    res.json({ didDoc });
  } catch (error) {
    handleError(res, error, 'resolveDid');
  }
}

const resolveIdentitySchema = z.object({
  identifier: z.string().min(1),
});

export async function resolveIdentity(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const { identifier } = resolveIdentitySchema.parse(req.query);
    const trimmed = identifier.trim();

    let did: string | null = null;
    if (trimmed.startsWith('did:')) {
      did = trimmed;
    } else {
      const localUser = await storage.getUserByHandle(trimmed.toLowerCase());
      did =
        localUser?.did ||
        (await didResolver.resolveHandle(trimmed.toLowerCase()));
      if (!did) {
        res.status(404).json({
          error: 'HandleNotFound',
          message: `Could not resolve handle: ${trimmed}`,
        });
        return;
      }
    }

    const didDoc = await didResolver.resolveDID(did);
    if (!didDoc) {
      res.status(404).json({
        error: 'DidNotFound',
        message: `Could not resolve DID document: ${did}`,
      });
      return;
    }

    // Bidirectional handle verification per ATProto Identity spec
    let verifiedHandle = 'handle.invalid';
    const candidate = didResolver.getHandleFromDIDDocument(didDoc);
    if (candidate) {
      const forwardDid = await didResolver.resolveHandle(candidate);
      if (forwardDid === did) {
        verifiedHandle = candidate;
      }
    }

    res.json({
      did,
      handle: verifiedHandle,
      didDoc,
    });
  } catch (error) {
    handleError(res, error, 'resolveIdentity');
  }
}

// ============================================================================
// com.atproto.lexicon.resolveLexicon
// ============================================================================

const resolveLexiconSchema = z.object({
  nsid: z.string().regex(/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+){2,}$/),
});

export async function resolveLexicon(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const { nsid } = resolveLexiconSchema.parse(req.query);

    // 1. Check indexed com.atproto.lexicon.schema records in generic_records
    const [indexed] = await db
      .select()
      .from(genericRecords)
      .where(
        and(
          eq(genericRecords.recordType, 'com.atproto.lexicon.schema'),
          sql`${genericRecords.uri} LIKE ${`%/com.atproto.lexicon.schema/${nsid}`}`
        )
      )
      .limit(1);

    if (indexed) {
      const rec = indexed.record as Record<string, unknown>;
      res.json({
        uri: indexed.uri,
        cid: indexed.cid,
        schema: {
          $type: 'com.atproto.lexicon.schema',
          lexicon: typeof rec.lexicon === 'number' ? rec.lexicon : 1,
          ...rec,
        },
      });
      return;
    }

    // 2. Fallback to official @atproto/api@0.34.3 lexicon definitions
    const builtIn = resolveBuiltInLexiconSchema(nsid);
    if (!builtIn) {
      res.status(404).json({
        error: 'LexiconNotFound',
        message: `No lexicon schema found for ${nsid}`,
      });
      return;
    }

    const schemaRecord = {
      $type: 'com.atproto.lexicon.schema',
      ...builtIn,
      lexicon: typeof builtIn.lexicon === 'number' ? builtIn.lexicon : 1,
    };

    const cborBytes = cborEncode(
      schemaRecord as unknown as Parameters<typeof cborEncode>[0]
    );
    const digest = await sha256.digest(cborBytes);
    // 0x71 = dag-cbor multicodec
    const cid = CID.createV1(0x71, digest).toString();
    const appviewDid = process.env.APPVIEW_DID || 'did:web:bsky.social';

    res.json({
      uri: `at://${appviewDid}/com.atproto.lexicon.schema/${nsid}`,
      cid,
      schema: schemaRecord,
    });
  } catch (error) {
    handleError(res, error, 'resolveLexicon');
  }
}

// ============================================================================
// app.bsky.embed.getEmbedExternalView
// ============================================================================

const getEmbedExternalViewSchema = z.object({
  url: z.string().min(1),
  canonicalUri: z.string().optional(),
  uris: z
    .union([z.string(), z.array(z.string())])
    .transform((v) => (typeof v === 'string' ? [v] : v))
    .optional(),
});

const embedScrapeCache = new Map<
  string,
  {
    title: string;
    description: string;
    discoveredAtUri?: string;
    expiresAt: number;
  }
>();

const HTML_ENTITY_MAP: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
};

function decodeHtmlEntities(input: string): string {
  return input
    .replace(
      /&(?:amp|lt|gt|quot|apos|#39|#(\d{1,7}));/g,
      (full, dec: string | undefined) => {
        if (dec !== undefined) {
          const cp = Number(dec);
          return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
        }
        return HTML_ENTITY_MAP[full] ?? full;
      }
    )
    .trim();
}

function parseTagAttributes(attrSlice: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const n = attrSlice.length;
  while (i < n) {
    while (i < n && (attrSlice.charCodeAt(i) <= 32 || attrSlice[i] === '/')) {
      i++;
    }
    if (i >= n) break;
    const nameStart = i;
    while (
      i < n &&
      attrSlice.charCodeAt(i) > 32 &&
      attrSlice[i] !== '=' &&
      attrSlice[i] !== '/'
    ) {
      i++;
    }
    const name = attrSlice.slice(nameStart, i).toLowerCase();
    while (i < n && attrSlice.charCodeAt(i) <= 32) i++;
    if (!name || i >= n || attrSlice[i] !== '=') {
      if (name) attrs[name] = '';
      continue;
    }
    i++; // skip '='
    while (i < n && attrSlice.charCodeAt(i) <= 32) i++;
    if (i >= n) break;
    const quote = attrSlice[i];
    let val = '';
    if (quote === '"' || quote === "'") {
      i++;
      const valStart = i;
      const closeQuote = attrSlice.indexOf(quote, i);
      if (closeQuote === -1) {
        val = attrSlice.slice(valStart);
        i = n;
      } else {
        val = attrSlice.slice(valStart, closeQuote);
        i = closeQuote + 1;
      }
    } else {
      const valStart = i;
      while (i < n && attrSlice.charCodeAt(i) > 32) i++;
      val = attrSlice.slice(valStart, i);
    }
    attrs[name] = val;
  }
  return attrs;
}

/**
 * Linear O(N) HTML metadata scanner without regex backtracking on untrusted HTML.
 */
function parseHtmlHeadMetadata(html: string): {
  metaMap: Map<string, string>;
  titleText: string;
  discoveredAtUri?: string;
} {
  const metaMap = new Map<string, string>();
  let titleText = '';
  let discoveredAtUri: string | undefined;
  const lower = html.toLowerCase();
  let pos = 0;
  const len = html.length;
  let scannedTags = 0;

  while (pos < len && scannedTags < 500) {
    const lt = html.indexOf('<', pos);
    if (lt === -1 || lt + 1 >= len) break;

    // Skip HTML comments linearly
    if (lower.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      if (endComment === -1) break;
      pos = endComment + 3;
      continue;
    }

    // Stop scanning once <body> starts (metadata lives in <head>)
    if (
      lower.startsWith('<body', lt) &&
      (lt + 5 >= len ||
        html.charCodeAt(lt + 5) <= 32 ||
        html[lt + 5] === '>' ||
        html[lt + 5] === '/')
    ) {
      break;
    }

    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) break;

    // Guard against pathologically huge single tags
    if (gt - lt <= 4096) {
      scannedTags++;
      const inner = html.slice(lt + 1, gt).trim();
      let nameEnd = 0;
      while (
        nameEnd < inner.length &&
        inner.charCodeAt(nameEnd) > 32 &&
        inner[nameEnd] !== '/'
      ) {
        nameEnd++;
      }
      const tagName = inner.slice(0, nameEnd).toLowerCase();
      const attrPart = inner.slice(nameEnd);

      if (tagName === 'meta') {
        const attrs = parseTagAttributes(attrPart);
        const key = (attrs.property || attrs.name || '').toLowerCase();
        const content = attrs.content;
        if (key && typeof content === 'string') {
          if (!metaMap.has(key)) {
            metaMap.set(key, decodeHtmlEntities(content));
          }
          if (
            !discoveredAtUri &&
            key === 'atproto:record' &&
            content.startsWith('at://')
          ) {
            discoveredAtUri = content;
          }
        }
      } else if (tagName === 'link') {
        const attrs = parseTagAttributes(attrPart);
        const rel = (attrs.rel || '').toLowerCase();
        const href = attrs.href || '';
        if (
          !discoveredAtUri &&
          (rel === 'alternate' || rel === 'site.standard.document') &&
          href.startsWith('at://')
        ) {
          discoveredAtUri = href;
        }
      } else if (tagName === 'title' && !titleText) {
        const closeTitle = lower.indexOf('</title', gt + 1);
        if (closeTitle !== -1 && closeTitle - (gt + 1) <= 4096) {
          const rawTitle = html
            .slice(gt + 1, closeTitle)
            .split(/\s+/)
            .join(' ');
          titleText = decodeHtmlEntities(rawTitle);
        }
      }
    }

    pos = gt + 1;
  }

  return { metaMap, titleText, discoveredAtUri };
}

async function scrapeExternalWebpage(urlStr: string): Promise<{
  title: string;
  description: string;
  discoveredAtUri?: string;
} | null> {
  const now = Date.now();
  const cached = embedScrapeCache.get(urlStr);
  if (cached && cached.expiresAt > now) {
    return cached;
  }

  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const allowLoopback =
    process.env.ALLOW_LOOPBACK_EMBED_SCRAPE === 'true' &&
    isLoopbackHost(parsed.hostname);

  if (!allowLoopback && !isUrlSafeToFetch(urlStr)) {
    return null;
  }

  const loopbackScrapeUrl = allowLoopback
    ? buildUntaintedLoopbackUrl(parsed)
    : null;
  if (allowLoopback && !loopbackScrapeUrl) {
    return null;
  }

  try {
    const res = loopbackScrapeUrl
      ? await fetch(loopbackScrapeUrl, {
          headers: {
            Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
            'User-Agent': 'AuroraPrism-LinkCardBot/1.0 (+https://atproto.com)',
          },
          signal: AbortSignal.timeout(5000),
        })
      : await safeFetch(urlStr, {
          headers: {
            Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
            'User-Agent': 'AuroraPrism-LinkCardBot/1.0 (+https://atproto.com)',
          },
        });

    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct && !ct.includes('text/html') && !ct.includes('application/xhtml')) {
      return null;
    }

    const rawBytes = Buffer.from(await res.arrayBuffer()).subarray(
      0,
      256 * 1024
    );
    const html = rawBytes.toString('utf8');

    const { metaMap, titleText, discoveredAtUri } = parseHtmlHeadMetadata(html);
    const ogTitle =
      metaMap.get('og:title') || metaMap.get('twitter:title') || '';
    const title = ogTitle || titleText;
    const description =
      metaMap.get('og:description') ||
      metaMap.get('twitter:description') ||
      metaMap.get('description') ||
      '';

    if (!title && !discoveredAtUri) {
      return null;
    }

    const entry = {
      title: title || parsed.hostname,
      description: description || '',
      discoveredAtUri,
      expiresAt: now + 15 * 60 * 1000,
    };
    if (embedScrapeCache.size > 500) {
      const oldest = embedScrapeCache.keys().next().value;
      if (oldest) embedScrapeCache.delete(oldest);
    }
    embedScrapeCache.set(urlStr, entry);
    return entry;
  } catch {
    return null;
  }
}

export async function getEmbedExternalView(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = getEmbedExternalViewSchema.parse(req.query);
    let targetUri =
      params.canonicalUri || params.uris?.find((u) => u.startsWith('at://'));

    const scraped = !targetUri ? await scrapeExternalWebpage(params.url) : null;
    if (!targetUri && scraped?.discoveredAtUri) {
      targetUri = scraped.discoveredAtUri;
    }

    if (targetUri) {
      const generic = await storage.getGenericRecord(targetUri);
      if (generic) {
        const rec = generic.record as Record<string, unknown>;
        const title =
          (typeof rec.title === 'string' && rec.title) || scraped?.title || '';
        const description =
          (typeof rec.description === 'string' && rec.description) ||
          scraped?.description ||
          '';

        if (title) {
          res.json({
            view: {
              $type: 'app.bsky.embed.external#view',
              external: {
                uri: params.url,
                title,
                description,
              },
            },
            associatedRefs: [{ uri: generic.uri, cid: generic.cid }],
            associatedRecords: [rec],
          });
          return;
        }
      }
    }

    if (scraped && scraped.title) {
      res.json({
        view: {
          $type: 'app.bsky.embed.external#view',
          external: {
            uri: params.url,
            title: scraped.title,
            description: scraped.description,
          },
        },
      });
      return;
    }

    res.json({});
  } catch (error) {
    handleError(res, error, 'getEmbedExternalView');
  }
}

// ============================================================================
// app.bsky.draft.*
// ============================================================================

const getDraftsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
});

const draftPostSchema = z
  .object({
    text: z.string().max(10000),
  })
  .passthrough();

const draftObjectSchema = z
  .object({
    deviceId: z.string().max(100).optional(),
    deviceName: z.string().max(100).optional(),
    posts: z.array(draftPostSchema).min(1).max(100),
    langs: z.array(z.string()).max(3).optional(),
    postgateEmbeddingRules: z.array(z.any()).max(5).optional(),
    threadgateAllow: z.array(z.any()).max(5).optional(),
  })
  .passthrough();

export async function getDrafts(req: Request, res: Response): Promise<void> {
  try {
    const params = getDraftsSchema.parse(req.query);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const { drafts, cursor } = await storage.getDrafts(
      userDid,
      params.limit,
      params.cursor
    );

    res.json({
      drafts: drafts.map((d) => ({
        $type: 'app.bsky.draft.defs#draftView',
        id: d.id,
        draft: d.draft,
        createdAt: d.createdAt.toISOString(),
        updatedAt: d.updatedAt.toISOString(),
      })),
      ...(cursor ? { cursor } : {}),
    });
  } catch (error) {
    handleError(res, error, 'getDrafts');
  }
}

export async function createDraft(req: Request, res: Response): Promise<void> {
  try {
    const body = z.object({ draft: draftObjectSchema }).parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const id = generateTid();
    await storage.createDraft({
      id,
      userDid,
      draft: body.draft,
    });

    res.json({ id });
  } catch (error) {
    handleError(res, error, 'createDraft');
  }
}

export async function updateDraft(req: Request, res: Response): Promise<void> {
  try {
    const body = z
      .object({
        draft: z.object({
          id: z.string().min(1),
          draft: draftObjectSchema,
        }),
      })
      .parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    await storage.updateDraft(userDid, body.draft.id, body.draft.draft);
    res.status(200).json({});
  } catch (error) {
    handleError(res, error, 'updateDraft');
  }
}

export async function deleteDraft(req: Request, res: Response): Promise<void> {
  try {
    const body = z.object({ id: z.string().min(1) }).parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    await storage.deleteDraft(userDid, body.id);
    res.status(200).json({});
  } catch (error) {
    handleError(res, error, 'deleteDraft');
  }
}

// ============================================================================
// app.bsky.contact.*
// ============================================================================

function normalizeE164Phone(raw: string): string | null {
  const cleaned = raw.replace(/[\s().-]/g, '');
  if (!/^\+[1-9]\d{6,14}$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function hashPhoneE164(phoneE164: string): string {
  const pepper =
    process.env.CONTACT_HASH_PEPPER ||
    process.env.SESSION_SECRET ||
    'aurora-prism-contact-pepper';
  return crypto
    .createHmac('sha256', pepper)
    .update(`atproto-contact:${phoneE164}`)
    .digest('hex');
}

function hashOtpCode(phoneHash: string, code: string): string {
  return crypto
    .createHash('sha256')
    .update(`${phoneHash}:${code.trim()}`)
    .digest('hex');
}

function getContactJwtSecret(): string {
  return (
    process.env.CONTACT_IMPORT_JWT_SECRET ||
    process.env.SESSION_SECRET ||
    'aurora-prism-contact-jwt'
  );
}

export async function getContactSyncStatus(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const [latestVerification] = await db
      .select()
      .from(contactVerifications)
      .where(
        and(
          eq(contactVerifications.userDid, userDid),
          eq(contactVerifications.verified, true)
        )
      )
      .orderBy(desc(contactVerifications.createdAt))
      .limit(1);

    const userMatches = await db
      .select()
      .from(contactMatches)
      .where(
        and(
          eq(contactMatches.userDid, userDid),
          eq(contactMatches.dismissed, false)
        )
      );

    if (!latestVerification && userMatches.length === 0) {
      res.json({});
      return;
    }

    let unfollowedCount = 0;
    if (userMatches.length > 0) {
      const subjectDids = userMatches.map((m) => m.subjectDid);
      const existingFollows = await db
        .select({ followingDid: follows.followingDid })
        .from(follows)
        .where(
          and(
            eq(follows.followerDid, userDid),
            inArray(follows.followingDid, subjectDids)
          )
        );
      const followedSet = new Set(existingFollows.map((f) => f.followingDid));
      unfollowedCount = userMatches.filter(
        (m) => !followedSet.has(m.subjectDid)
      ).length;
    }

    const syncedAt = (
      userMatches[0]?.createdAt ||
      latestVerification?.createdAt ||
      new Date()
    ).toISOString();

    res.json({
      syncStatus: {
        $type: 'app.bsky.contact.defs#syncStatus',
        syncedAt,
        matchesCount: unfollowedCount,
      },
    });
  } catch (error) {
    handleError(res, error, 'getContactSyncStatus');
  }
}

export async function getContactMatches(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        limit: z.coerce.number().int().min(1).max(100).default(50),
        cursor: z.string().optional(),
      })
      .parse(req.query);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    let cursorId = 0;
    if (params.cursor) {
      cursorId = Number(params.cursor);
      if (!Number.isInteger(cursorId) || cursorId < 0) {
        res.status(400).json({
          error: 'InvalidCursor',
          message: 'Invalid contact matches cursor',
        });
        return;
      }
    }

    const rows = await db
      .select()
      .from(contactMatches)
      .where(
        and(
          eq(contactMatches.userDid, userDid),
          eq(contactMatches.dismissed, false),
          gt(contactMatches.id, cursorId)
        )
      )
      .orderBy(asc(contactMatches.id))
      .limit(params.limit + 1);

    const hasMore = rows.length > params.limit;
    const pageRows = hasMore ? rows.slice(0, params.limit) : rows;
    const subjectDids = pageRows.map((r) => r.subjectDid);

    const detailedProfiles =
      subjectDids.length > 0 ? await getProfiles(subjectDids, req) : [];

    const matches = detailedProfiles.map((p: Record<string, unknown>) => ({
      $type: 'app.bsky.actor.defs#profileView',
      did: p.did,
      handle: p.handle,
      ...(p.displayName ? { displayName: p.displayName } : {}),
      ...(p.description ? { description: p.description } : {}),
      ...(p.avatar ? { avatar: p.avatar } : {}),
      ...(p.associated ? { associated: p.associated } : {}),
      ...(p.indexedAt ? { indexedAt: p.indexedAt } : {}),
      ...(p.createdAt ? { createdAt: p.createdAt } : {}),
      ...(p.viewer ? { viewer: p.viewer } : {}),
      ...(Array.isArray(p.labels) ? { labels: p.labels } : {}),
    }));

    const nextCursor =
      hasMore && pageRows.length > 0
        ? String(pageRows[pageRows.length - 1].id)
        : undefined;

    res.json({
      matches,
      ...(nextCursor ? { cursor: nextCursor } : {}),
    });
  } catch (error) {
    handleError(res, error, 'getContactMatches');
  }
}

export async function importContacts(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const body = z
      .object({
        token: z.string().min(1),
        contacts: z.array(z.string()).min(1).max(1000),
      })
      .parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    let tokenPayload: { sub?: string; jti?: string; purpose?: string };
    try {
      tokenPayload = jwt.verify(body.token, getContactJwtSecret()) as {
        sub?: string;
        jti?: string;
        purpose?: string;
      };
    } catch {
      res.status(400).json({
        error: 'InvalidToken',
        message: 'Import token is invalid or expired',
      });
      return;
    }

    if (
      tokenPayload.purpose !== 'contact-import' ||
      tokenPayload.sub !== userDid ||
      !tokenPayload.jti
    ) {
      res.status(400).json({
        error: 'InvalidToken',
        message: 'Import token subject mismatch',
      });
      return;
    }

    const consumed = await db
      .update(contactVerifications)
      .set({ importToken: null })
      .where(
        and(
          eq(contactVerifications.userDid, userDid),
          eq(contactVerifications.importToken, tokenPayload.jti),
          eq(contactVerifications.verified, true)
        )
      )
      .returning({ id: contactVerifications.id });

    if (consumed.length === 0) {
      res.status(400).json({
        error: 'InvalidToken',
        message: 'Import token has already been used or revoked',
      });
      return;
    }

    const hashToIndex = new Map<string, number>();
    body.contacts.forEach((rawPhone, index) => {
      const normalized = normalizeE164Phone(rawPhone);
      if (normalized) {
        const h = hashPhoneE164(normalized);
        if (!hashToIndex.has(h)) {
          hashToIndex.set(h, index);
        }
      }
    });

    if (hashToIndex.size === 0) {
      res.json({ matchesAndContactIndexes: [] });
      return;
    }

    const candidateUsers = await db
      .select({
        did: users.did,
        verifiedPhoneHash: users.verifiedPhoneHash,
      })
      .from(users)
      .where(
        and(
          inArray(users.verifiedPhoneHash, Array.from(hashToIndex.keys())),
          ne(users.did, userDid),
          eq(users.active, true)
        )
      );

    if (candidateUsers.length === 0) {
      res.json({ matchesAndContactIndexes: [] });
      return;
    }

    const candidateDids = candidateUsers.map((u) => u.did);

    const [blockRows, dismissedRows] = await Promise.all([
      db
        .select()
        .from(blocks)
        .where(
          sql`(${blocks.blockerDid} = ${userDid} AND ${blocks.blockedDid} IN (${sql.join(
            candidateDids.map((d) => sql`${d}`),
            sql`, `
          )})) OR (${blocks.blockedDid} = ${userDid} AND ${blocks.blockerDid} IN (${sql.join(
            candidateDids.map((d) => sql`${d}`),
            sql`, `
          )}))`
        ),
      db
        .select({ subjectDid: contactMatches.subjectDid })
        .from(contactMatches)
        .where(
          and(
            eq(contactMatches.userDid, userDid),
            eq(contactMatches.dismissed, true)
          )
        ),
    ]);

    const excludedDids = new Set<string>(
      dismissedRows.map((r) => r.subjectDid)
    );
    for (const b of blockRows) {
      excludedDids.add(b.blockerDid === userDid ? b.blockedDid : b.blockerDid);
    }

    const matchedUsers = candidateUsers.filter((u) => !excludedDids.has(u.did));
    if (matchedUsers.length === 0) {
      res.json({ matchesAndContactIndexes: [] });
      return;
    }

    for (const matched of matchedUsers) {
      const contactIndex = matched.verifiedPhoneHash
        ? (hashToIndex.get(matched.verifiedPhoneHash) ?? 0)
        : 0;
      await db
        .insert(contactMatches)
        .values({
          userDid,
          subjectDid: matched.did,
          contactIndex,
          dismissed: false,
        })
        .onConflictDoUpdate({
          target: [contactMatches.userDid, contactMatches.subjectDid],
          set: { contactIndex },
        });
    }

    const detailed = await getProfiles(
      matchedUsers.map((u) => u.did),
      req
    );
    const profileByDid = new Map(
      detailed.map((p: Record<string, unknown>) => [String(p.did), p])
    );

    const matchesAndContactIndexes = matchedUsers
      .map((matched) => {
        const p = profileByDid.get(matched.did);
        if (!p) return null;
        const contactIndex =
          (matched.verifiedPhoneHash &&
            hashToIndex.get(matched.verifiedPhoneHash)) ??
          0;
        return {
          $type: 'app.bsky.contact.defs#matchAndContactIndex',
          contactIndex,
          match: {
            $type: 'app.bsky.actor.defs#profileView',
            did: p.did,
            handle: p.handle,
            ...(p.displayName ? { displayName: p.displayName } : {}),
            ...(p.description ? { description: p.description } : {}),
            ...(p.avatar ? { avatar: p.avatar } : {}),
            ...(p.associated ? { associated: p.associated } : {}),
            ...(p.indexedAt ? { indexedAt: p.indexedAt } : {}),
            ...(p.createdAt ? { createdAt: p.createdAt } : {}),
            ...(p.viewer ? { viewer: p.viewer } : {}),
            ...(Array.isArray(p.labels) ? { labels: p.labels } : {}),
          },
        };
      })
      .filter(Boolean);

    res.json({ matchesAndContactIndexes });
  } catch (error) {
    handleError(res, error, 'importContacts');
  }
}

export async function dismissContactMatch(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const body = z
      .object({ subject: z.string().startsWith('did:') })
      .parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    await db
      .insert(contactMatches)
      .values({
        userDid,
        subjectDid: body.subject,
        contactIndex: 0,
        dismissed: true,
      })
      .onConflictDoUpdate({
        target: [contactMatches.userDid, contactMatches.subjectDid],
        set: { dismissed: true },
      });

    res.json({});
  } catch (error) {
    handleError(res, error, 'dismissContactMatch');
  }
}

export async function removeContactData(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    await Promise.all([
      db
        .update(users)
        .set({ verifiedPhoneHash: null })
        .where(eq(users.did, userDid)),
      db.delete(contactMatches).where(eq(contactMatches.userDid, userDid)),
      db
        .delete(contactVerifications)
        .where(eq(contactVerifications.userDid, userDid)),
    ]);

    res.json({});
  } catch (error) {
    handleError(res, error, 'removeContactData');
  }
}

export async function sendContactNotification(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const body = z
      .object({
        from: z.string().startsWith('did:'),
        to: z.string().startsWith('did:'),
      })
      .parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    if (body.from !== body.to) {
      await storage.createNotification({
        uri: `at://${body.from}/app.bsky.actor.profile/self#contact/${body.to}`,
        recipientDid: body.to,
        authorDid: body.from,
        reason: 'contact-match',
        isRead: false,
        createdAt: new Date(),
      });
    }

    res.json({});
  } catch (error) {
    handleError(res, error, 'sendContactNotification');
  }
}

export async function startPhoneVerification(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const body = z.object({ phone: z.string().min(4) }).parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const normalized = normalizeE164Phone(body.phone);
    if (!normalized) {
      res.status(400).json({
        error: 'InvalidPhone',
        message: 'Phone number must be in E.164 format',
      });
      return;
    }

    const phoneHash = hashPhoneE164(normalized);
    const otpCode = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashOtpCode(phoneHash, otpCode);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await db.insert(contactVerifications).values({
      userDid,
      phoneHash,
      codeHash,
      verified: false,
      expiresAt,
    });

    if (process.env.SMS_WEBHOOK_URL) {
      await fetch(process.env.SMS_WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.SMS_WEBHOOK_SECRET
            ? { Authorization: `Bearer ${process.env.SMS_WEBHOOK_SECRET}` }
            : {}),
        },
        body: JSON.stringify({
          did: userDid,
          phone: normalized,
          code: otpCode,
          expiresAt: expiresAt.toISOString(),
        }),
        signal: AbortSignal.timeout(8000),
      });
    }

    res.json({});
  } catch (error) {
    handleError(res, error, 'startPhoneVerification');
  }
}

export async function verifyPhone(req: Request, res: Response): Promise<void> {
  try {
    const body = z
      .object({
        phone: z.string().min(4),
        code: z.string().min(1),
      })
      .parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const normalized = normalizeE164Phone(body.phone);
    if (!normalized) {
      res.status(400).json({
        error: 'InvalidPhone',
        message: 'Phone number must be in E.164 format',
      });
      return;
    }

    const phoneHash = hashPhoneE164(normalized);
    const codeHash = hashOtpCode(phoneHash, body.code);

    const [verification] = await db
      .select()
      .from(contactVerifications)
      .where(
        and(
          eq(contactVerifications.userDid, userDid),
          eq(contactVerifications.phoneHash, phoneHash),
          eq(contactVerifications.codeHash, codeHash),
          eq(contactVerifications.verified, false)
        )
      )
      .orderBy(desc(contactVerifications.createdAt))
      .limit(1);

    if (!verification || verification.expiresAt.getTime() < Date.now()) {
      res.status(400).json({
        error: 'InvalidCode',
        message: 'Verification code is invalid or expired',
      });
      return;
    }

    const jti = crypto.randomUUID();
    await db
      .update(contactVerifications)
      .set({ verified: true, importToken: jti })
      .where(eq(contactVerifications.id, verification.id));

    await db
      .insert(users)
      .values({
        did: userDid,
        handle: 'handle.invalid',
        verifiedPhoneHash: phoneHash,
      })
      .onConflictDoUpdate({
        target: users.did,
        set: { verifiedPhoneHash: phoneHash },
      });

    const token = jwt.sign(
      {
        sub: userDid,
        purpose: 'contact-import',
        jti,
      },
      getContactJwtSecret(),
      { expiresIn: '15m' }
    );

    res.json({ token });
  } catch (error) {
    handleError(res, error, 'verifyPhone');
  }
}
