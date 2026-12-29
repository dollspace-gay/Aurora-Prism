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

import type { Request, Response } from 'express';
import { z } from 'zod';
import { cborEncode } from '@atproto/lex-cbor';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { db } from '../../../db';
import { genericRecords } from '@shared/schema';
import { and, eq, sql } from 'drizzle-orm';
import { storage } from '../../../storage';
import { didResolver } from '../../did-resolver';
import { resolveBuiltInLexiconSchema } from '../../lexicon-validator';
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

export async function getEmbedExternalView(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = getEmbedExternalViewSchema.parse(req.query);
    const targetUri =
      params.canonicalUri || params.uris?.find((u) => u.startsWith('at://'));

    if (!targetUri) {
      res.json({});
      return;
    }

    const generic = await storage.getGenericRecord(targetUri);
    if (!generic) {
      res.json({});
      return;
    }

    const rec = generic.record as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title : '';
    const description =
      typeof rec.description === 'string' ? rec.description : '';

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

export async function getContactSyncStatus(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;
    res.json({});
  } catch (error) {
    handleError(res, error, 'getContactSyncStatus');
  }
}

export async function getContactMatches(
  req: Request,
  res: Response
): Promise<void> {
  try {
    z.object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      cursor: z.string().optional(),
    }).parse(req.query);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    res.json({ matches: [] });
  } catch (error) {
    handleError(res, error, 'getContactMatches');
  }
}

export async function importContacts(
  req: Request,
  res: Response
): Promise<void> {
  try {
    z.object({
      token: z.string().min(1),
      contacts: z.array(z.string()).min(1).max(1000),
    }).parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    res.json({ matchesAndContactIndexes: [] });
  } catch (error) {
    handleError(res, error, 'importContacts');
  }
}

export async function dismissContactMatch(
  req: Request,
  res: Response
): Promise<void> {
  try {
    z.object({ subject: z.string().startsWith('did:') }).parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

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
    z.object({
      from: z.string().startsWith('did:'),
      to: z.string().startsWith('did:'),
    }).parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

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

    if (!/^\+[1-9]\d{6,14}$/.test(body.phone)) {
      res.status(400).json({
        error: 'InvalidPhone',
        message: 'Phone number must be in E.164 format',
      });
      return;
    }

    res.json({});
  } catch (error) {
    handleError(res, error, 'startPhoneVerification');
  }
}

export async function verifyPhone(req: Request, res: Response): Promise<void> {
  try {
    z.object({
      phone: z.string().min(4),
      code: z.string().min(1),
    }).parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    res.status(400).json({
      error: 'InvalidCode',
      message: 'Verification code is invalid or expired',
    });
  } catch (error) {
    handleError(res, error, 'verifyPhone');
  }
}
