/**
 * OSINT Intelligence XRPC (`tools.aurora.osint.*`) & REST (`/api/osint/*`) Service
 *
 * Exposes Aurora-Prism's 5-pillar OSINT capabilities over both standard XRPC NSIDs
 * and browser dashboard REST/SSE routes:
 * - tools.aurora.osint.getOverview
 * - tools.aurora.osint.getActorDossier
 * - tools.aurora.osint.syncPlcAudit
 * - tools.aurora.osint.pivotInfrastructure
 * - tools.aurora.osint.getTombstones
 * - tools.aurora.osint.getRecordProvenance
 * - tools.aurora.osint.verifyProof
 * - tools.aurora.osint.getCoordinatedActivity
 * - tools.aurora.osint.analyzeMedia
 * - tools.aurora.osint.searchSimilarMedia
 * - tools.aurora.osint.searchArtifacts
 * - tools.aurora.osint.searchNarratives
 * - tools.aurora.osint.listWatchlists
 * - tools.aurora.osint.putWatchlist
 * - tools.aurora.osint.deleteWatchlist
 * - tools.aurora.osint.getWatchlistMatches
 * - tools.aurora.osint.purgeSubject
 * - tools.aurora.osint.detectDogpiles
 * - tools.aurora.osint.detectCoordinationNetworks
 * - tools.aurora.osint.detectHarassmentPatterns
 * - tools.aurora.osint.exportEvidencePackage
 */

import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { and, desc, eq, ilike, lt, sql } from 'drizzle-orm';
import { db } from '../../../db';
import {
  feedGenerators,
  osintArtifacts,
  osintTombstones,
  osintWatchlistMatches,
  osintWatchlists,
} from '@shared/schema';
import {
  osintAlertsEmitter,
  osintIntelligence,
  type WatchlistRules,
} from '../../osint-intelligence';
import { osintThreatDetectors } from '../../osint-threat-detectors';
import {
  buildTrustAndSafetyEvidenceZip,
  type EvidencePackageParams,
} from '../../osint-evidence-packager';
import { imageProcessor } from '../../image-processor';
import { resolveActor } from '../utils/resolvers';
import { getAuthenticatedDid, requireAuthDid } from '../utils/auth-helpers';
import { handleError } from '../utils/error-handler';
import { adminAuthService } from '../../admin-authorization';

const watchlistRulesSchema = z.object({
  keywords: z.array(z.string()).optional(),
  excludedKeywords: z.array(z.string()).optional(),
  dids: z.array(z.string()).optional(),
  domains: z.array(z.string()).optional(),
  artifactValues: z.array(z.string()).optional(),
  pdsHosts: z.array(z.string()).optional(),
  collections: z.array(z.string()).optional(),
  dhashHex: z
    .string()
    .regex(/^[0-9a-fA-F]{16}$/)
    .optional(),
  maxHammingDistance: z.number().int().min(0).max(32).optional(),
  minClockSkewMs: z.number().int().min(0).optional(),
});

async function readRawImageBody(
  req: Request,
  maxBytes = 15 * 1024 * 1024
): Promise<Buffer> {
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) throw new Error('PayloadTooLarge');
    return req.body;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) throw new Error('PayloadTooLarge');
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

async function handleGetOverview(_req: Request, res: Response): Promise<void> {
  try {
    const overview = await osintIntelligence.getOverview();
    res.json(overview);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.getOverview');
  }
}

async function handleGetActorDossier(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const { actor } = z
      .object({ actor: z.string().min(1).max(2048) })
      .parse(req.query);
    let did = actor.trim();
    if (!did.startsWith('did:')) {
      const resolved = await resolveActor(res, did);
      if (!resolved) return;
      did = resolved;
    }
    const dossier = await osintIntelligence.getActorDossier(did);
    res.json(dossier);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.getActorDossier');
  }
}

async function handleSyncPlcAudit(req: Request, res: Response): Promise<void> {
  try {
    const { did } = z
      .object({ did: z.string().min(8).max(2048) })
      .parse(req.body);
    const result = await osintIntelligence.syncPlcAuditLog(did.trim());
    res.json(result);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.syncPlcAudit');
  }
}

async function handlePivotInfrastructure(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        pdsHost: z.string().optional(),
        key: z.string().optional(),
        handle: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      })
      .parse(req.query);

    if (!params.pdsHost && !params.key && !params.handle) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'At least one of pdsHost, key, or handle is required',
      });
      return;
    }

    const result = await osintIntelligence.pivotInfrastructure(params);
    res.json(result);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.pivotInfrastructure');
  }
}

async function handleGetTombstones(req: Request, res: Response): Promise<void> {
  try {
    const params = z
      .object({
        actor: z.string().optional(),
        collection: z.string().optional(),
        q: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
        cursor: z.coerce.number().int().min(1).optional(),
      })
      .parse(req.query);

    const conditions = [];
    if (params.actor) {
      let did = params.actor.trim();
      if (!did.startsWith('did:')) {
        const resolved = await resolveActor(res, did);
        if (!resolved) return;
        did = resolved;
      }
      conditions.push(eq(osintTombstones.repoDid, did));
    }
    if (params.collection) {
      conditions.push(eq(osintTombstones.collection, params.collection));
    }
    if (params.q && params.q.trim()) {
      conditions.push(
        ilike(
          sql`${osintTombstones.recordSnapshot}::text`,
          `%${params.q.trim()}%`
        )
      );
    }
    if (params.cursor) {
      conditions.push(lt(osintTombstones.id, params.cursor));
    }

    const rows = await db
      .select()
      .from(osintTombstones)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(osintTombstones.id))
      .limit(params.limit);

    const nextCursor =
      rows.length >= params.limit
        ? String(rows[rows.length - 1].id)
        : undefined;

    res.json({
      tombstones: rows,
      ...(nextCursor ? { cursor: nextCursor } : {}),
    });
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.getTombstones');
  }
}

async function handleGetRecordProvenance(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const { uri } = z
      .object({ uri: z.string().startsWith('at://') })
      .parse(req.query);
    const provenance = await osintIntelligence.getRecordProvenance(uri);
    res.json(provenance);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.getRecordProvenance');
  }
}

async function handleVerifyProof(req: Request, res: Response): Promise<void> {
  try {
    const params = z
      .object({
        commitCid: z.string().min(10),
        repoDid: z.string().optional(),
      })
      .parse(req.body);
    const verified = await osintIntelligence.verifyStoredProof(params);
    if (!verified) {
      res.status(404).json({
        error: 'ProofNotFound',
        message: `No archived commit proof found for ${params.commitCid}`,
      });
      return;
    }
    res.json(verified);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.verifyProof');
  }
}

async function handleGetCoordinatedActivity(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        windowSeconds: z.coerce.number().int().min(1).max(86400).default(60),
        minActors: z.coerce.number().int().min(2).max(500).default(2),
        targetUri: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      })
      .parse(req.query);
    const result = await osintIntelligence.detectCoordinatedActivity(params);
    res.json(result);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.getCoordinatedActivity');
  }
}

async function handleAnalyzeMedia(req: Request, res: Response): Promise<void> {
  try {
    const ct = (req.headers['content-type'] || '').toLowerCase();
    let did = typeof req.query.did === 'string' ? req.query.did : '';
    let cid = typeof req.query.cid === 'string' ? req.query.cid : '';
    let sourceUri =
      typeof req.query.sourceUri === 'string' ? req.query.sourceUri : undefined;
    let buffer: Buffer | null = null;
    let mimeType = ct.split(';')[0] || 'application/octet-stream';

    if (
      ct.includes('application/json') &&
      req.body &&
      typeof req.body === 'object'
    ) {
      const parsed = z
        .object({
          did: z.string().min(4),
          cid: z.string().min(4).optional(),
          sourceUri: z.string().optional(),
          base64Data: z.string().optional(),
          mimeType: z.string().optional(),
        })
        .parse(req.body);
      did = parsed.did;
      sourceUri = parsed.sourceUri;
      if (parsed.mimeType) mimeType = parsed.mimeType;

      if (parsed.base64Data) {
        buffer = Buffer.from(parsed.base64Data, 'base64');
        cid =
          parsed.cid ||
          `bafkrei${crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 52)}`;
      } else if (parsed.cid) {
        cid = parsed.cid;
        const local = await imageProcessor.getLocalBlob(did, cid);
        if (!local) {
          res.status(404).json({
            error: 'BlobNotFound',
            message: `Local blob not found for ${did}/${cid}`,
          });
          return;
        }
        buffer = local.buffer;
        mimeType = local.mimeType;
      }
    } else {
      buffer = await readRawImageBody(req);
      if (!did) {
        did = (await getAuthenticatedDid(req)) || 'did:web:osint.local';
      }
      if (!cid) {
        cid = `bafkrei${crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 52)}`;
      }
    }

    if (!buffer || buffer.length === 0) {
      res.status(400).json({
        error: 'InvalidRequest',
        message:
          'Provide raw image bytes, base64Data, or an existing local did+cid',
      });
      return;
    }

    const analysis = await osintIntelligence.analyzeAndIndexMedia({
      did,
      cid,
      data: buffer,
      mimeType,
      sourceUri,
      persist: true,
    });
    res.json(analysis);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.analyzeMedia');
  }
}

async function handleSearchSimilarMedia(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        dhash: z
          .string()
          .regex(/^[0-9a-fA-F]{16}$/)
          .optional(),
        cid: z.string().optional(),
        maxDistance: z.coerce.number().int().min(0).max(32).default(10),
        limit: z.coerce.number().int().min(1).max(100).default(25),
      })
      .parse(req.query);

    if (!params.dhash && !params.cid) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Either dhash (16-char hex) or cid is required',
      });
      return;
    }

    const result = await osintIntelligence.searchSimilarMedia({
      dhashHex: params.dhash,
      cid: params.cid,
      maxDistance: params.maxDistance,
      limit: params.limit,
    });
    res.json(result);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.searchSimilarMedia');
  }
}

async function handleSearchArtifacts(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        type: z.string().optional(),
        value: z.string().optional(),
        domain: z.string().optional(),
        actor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      })
      .parse(req.query);

    const conditions = [];
    if (params.type) {
      conditions.push(eq(osintArtifacts.artifactType, params.type));
    }
    if (params.domain) {
      conditions.push(
        and(
          eq(osintArtifacts.artifactType, 'domain'),
          ilike(osintArtifacts.value, `%${params.domain.toLowerCase()}%`)
        )
      );
    } else if (params.value) {
      conditions.push(ilike(osintArtifacts.value, `%${params.value.trim()}%`));
    }
    if (params.actor) {
      let did = params.actor.trim();
      if (!did.startsWith('did:')) {
        const resolved = await resolveActor(res, did);
        if (!resolved) return;
        did = resolved;
      }
      conditions.push(eq(osintArtifacts.repoDid, did));
    }

    const artifacts = await db
      .select()
      .from(osintArtifacts)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(osintArtifacts.observedAt))
      .limit(params.limit);

    const distinctActors = Array.from(new Set(artifacts.map((a) => a.repoDid)));
    res.json({
      artifacts,
      actorCount: distinctActors.length,
      actors: distinctActors,
    });
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.searchArtifacts');
  }
}

async function handleSearchNarratives(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        text: z.string().min(2).max(2000),
        minSimilarity: z.coerce.number().min(0.05).max(1).default(0.2),
        includeTombstones: z
          .enum(['true', 'false'])
          .optional()
          .transform((v) => v !== 'false'),
        limit: z.coerce.number().int().min(1).max(100).default(25),
      })
      .parse(req.query);

    const matches = await osintIntelligence.searchNarratives({
      text: params.text,
      minSimilarity: params.minSimilarity,
      includeTombstones: params.includeTombstones,
      limit: params.limit,
    });
    res.json({ matches });
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.searchNarratives');
  }
}

async function handleListWatchlists(
  _req: Request,
  res: Response
): Promise<void> {
  try {
    const watchlists = await db
      .select()
      .from(osintWatchlists)
      .orderBy(desc(osintWatchlists.updatedAt));
    res.json({ watchlists });
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.listWatchlists');
  }
}

async function handlePutWatchlist(req: Request, res: Response): Promise<void> {
  try {
    const callerDid =
      (await getAuthenticatedDid(req)) ||
      process.env.APPVIEW_DID ||
      'did:web:aurora-prism.local';

    const body = z
      .object({
        slug: z.string().min(1).max(96),
        name: z.string().min(1).max(240),
        description: z.string().max(1000).optional(),
        enabled: z.boolean().optional(),
        rules: watchlistRulesSchema,
        retroactiveScan: z.boolean().optional(),
      })
      .parse(req.body);

    const result = await osintIntelligence.upsertWatchlist({
      slug: body.slug,
      name: body.name,
      description: body.description,
      createdBy: callerDid,
      enabled: body.enabled,
      rules: body.rules as WatchlistRules,
      retroactiveScan: body.retroactiveScan,
    });
    res.json(result);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.putWatchlist');
  }
}

async function handleDeleteWatchlist(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const slug =
      (typeof req.params.slug === 'string' && req.params.slug) ||
      z.object({ slug: z.string().min(1) }).parse(req.body).slug;

    const [existing] = await db
      .select()
      .from(osintWatchlists)
      .where(eq(osintWatchlists.slug, slug))
      .limit(1);

    if (!existing) {
      res.status(404).json({
        error: 'WatchlistNotFound',
        message: `Watchlist not found: ${slug}`,
      });
      return;
    }

    await db
      .delete(osintWatchlistMatches)
      .where(eq(osintWatchlistMatches.watchlistId, existing.id));
    await db.delete(osintWatchlists).where(eq(osintWatchlists.id, existing.id));
    if (existing.feedUri) {
      await db
        .delete(feedGenerators)
        .where(eq(feedGenerators.uri, existing.feedUri));
    }
    osintIntelligence.invalidateWatchlistCache();
    res.json({ deleted: true, slug });
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.deleteWatchlist');
  }
}

async function handleGetWatchlistMatches(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const slug =
      (typeof req.params.slug === 'string' && req.params.slug) ||
      (typeof req.query.slug === 'string' ? req.query.slug : '');
    const limit = Math.min(
      200,
      Math.max(1, Number(req.query.limit || 50) || 50)
    );

    if (!slug) {
      const matches = await db
        .select()
        .from(osintWatchlistMatches)
        .orderBy(desc(osintWatchlistMatches.matchedAt))
        .limit(limit);
      res.json({ matches });
      return;
    }

    const [wl] = await db
      .select()
      .from(osintWatchlists)
      .where(eq(osintWatchlists.slug, slug))
      .limit(1);
    if (!wl) {
      res.status(404).json({
        error: 'WatchlistNotFound',
        message: `Watchlist not found: ${slug}`,
      });
      return;
    }

    const matches = await db
      .select()
      .from(osintWatchlistMatches)
      .where(eq(osintWatchlistMatches.watchlistId, wl.id))
      .orderBy(desc(osintWatchlistMatches.matchedAt))
      .limit(limit);

    res.json({ watchlist: wl, matches });
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.getWatchlistMatches');
  }
}

async function handlePurgeSubject(req: Request, res: Response): Promise<void> {
  try {
    const callerDid = await requireAuthDid(req, res);
    if (!callerDid) return;

    const { subject } = z
      .object({ subject: z.string().min(6).max(2048) })
      .parse(req.body);

    const configuredAdminDids = (process.env.ADMIN_DIDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const isAdmin =
      configuredAdminDids.includes(callerDid) ||
      (await adminAuthService.isAdmin(callerDid));
    const isSelf =
      subject === callerDid || subject.startsWith(`at://${callerDid}/`);

    if (!isAdmin && !isSelf) {
      res.status(403).json({
        error: 'Forbidden',
        message:
          'Only administrators or the subject owner may purge OSINT retention records',
      });
      return;
    }

    const result = await osintIntelligence.purgeSubject(subject);
    res.json(result);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.purgeSubject');
  }
}

async function handleDetectDogpiles(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        targetUri: z.string().optional(),
        targetDid: z.string().optional(),
        actor: z.string().optional(),
        minInteractions: z.coerce.number().int().min(1).max(500).default(3),
        limit: z.coerce.number().int().min(1).max(50).default(15),
      })
      .parse(req.query);

    let resolvedDid = params.targetDid?.trim() || params.actor?.trim();
    if (resolvedDid && !resolvedDid.startsWith('did:')) {
      const resolved = await resolveActor(res, resolvedDid);
      if (!resolved) return;
      resolvedDid = resolved;
    }

    const result = await osintThreatDetectors.detectDogpilesAndRaids({
      targetUri: params.targetUri?.trim() || undefined,
      targetDid: resolvedDid || undefined,
      minInteractions: params.minInteractions,
      limit: params.limit,
    });
    res.json(result);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.detectDogpiles');
  }
}

async function handleDetectCoordinationNetworks(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        windowSeconds: z.coerce.number().int().min(1).max(86400).optional(),
        adaptiveWindow: z
          .enum(['true', 'false'])
          .optional()
          .transform((v) => (v === undefined ? undefined : v === 'true')),
        minCoActions: z.coerce.number().int().min(1).max(100).default(2),
        minClusterSize: z.coerce.number().int().min(2).max(200).default(2),
        actorDid: z.string().optional(),
        actor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(50).default(20),
      })
      .parse(req.query);

    let resolvedDid = params.actorDid?.trim() || params.actor?.trim();
    if (resolvedDid && !resolvedDid.startsWith('did:')) {
      const resolved = await resolveActor(res, resolvedDid);
      if (!resolved) return;
      resolvedDid = resolved;
    }

    const result = await osintThreatDetectors.detectCoordinationNetworks({
      windowSeconds: params.windowSeconds,
      adaptiveWindow:
        params.adaptiveWindow ?? params.windowSeconds === undefined,
      minCoActions: params.minCoActions,
      minClusterSize: params.minClusterSize,
      actorDid: resolvedDid || undefined,
      limit: params.limit,
    });
    res.json(result);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.detectCoordinationNetworks');
  }
}

async function handleDetectHarassmentPatterns(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        targetDid: z.string().optional(),
        actor: z.string().optional(),
        evasionWindowHours: z.coerce.number().int().min(1).max(720).default(72),
        limit: z.coerce.number().int().min(1).max(100).default(25),
      })
      .parse(req.query);

    let resolvedDid = params.targetDid?.trim() || params.actor?.trim();
    if (resolvedDid && !resolvedDid.startsWith('did:')) {
      const resolved = await resolveActor(res, resolvedDid);
      if (!resolved) return;
      resolvedDid = resolved;
    }

    const result = await osintThreatDetectors.detectHarassmentPatterns({
      targetDid: resolvedDid || undefined,
      evasionWindowHours: params.evasionWindowHours,
      limit: params.limit,
    });
    res.json(result);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.detectHarassmentPatterns');
  }
}

const evidencePhenomenonSchema = z.enum([
  'cyber_mobbing_dogpile',
  'coordinated_inauthentic_behavior',
  'block_evasion_harassment',
  'weaponized_lists',
  'deleted_content_provenance',
  'comprehensive_incident',
]);

async function handleExportEvidencePackage(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const source =
      req.method === 'POST' && req.body && typeof req.body === 'object'
        ? req.body
        : req.query;

    const parsed = z
      .object({
        caseTitle: z.string().max(240).optional(),
        phenomenon: evidencePhenomenonSchema.optional(),
        notes: z.string().max(4000).optional(),
        targetUri: z.string().max(2048).optional(),
        targetDid: z.string().max(2048).optional(),
        suspectDids: z
          .union([z.array(z.string()), z.string()])
          .optional()
          .transform((val) => {
            if (!val) return undefined;
            if (Array.isArray(val)) {
              return val.map((s) => s.trim()).filter(Boolean);
            }
            return val
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
          }),
        windowSeconds: z.coerce.number().int().min(1).max(86400).optional(),
        minCoActions: z.coerce.number().int().min(1).max(100).optional(),
      })
      .parse(source);

    let resolvedTargetDid = parsed.targetDid?.trim();
    if (resolvedTargetDid && !resolvedTargetDid.startsWith('did:')) {
      const resolved = await resolveActor(res, resolvedTargetDid);
      if (!resolved) return;
      resolvedTargetDid = resolved;
    }

    const pkgParams: EvidencePackageParams = {
      caseTitle: parsed.caseTitle?.trim() || undefined,
      phenomenon: parsed.phenomenon,
      notes: parsed.notes?.trim() || undefined,
      targetUri: parsed.targetUri?.trim() || undefined,
      targetDid: resolvedTargetDid || undefined,
      suspectDids: parsed.suspectDids,
      windowSeconds: parsed.windowSeconds,
      minCoActions: parsed.minCoActions,
    };

    const pkg = await buildTrustAndSafetyEvidenceZip(pkgParams);

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${pkg.filename}"`
    );
    res.setHeader('Content-Length', String(pkg.zipBuffer.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Aurora-Case-Id', pkg.caseId);
    res.setHeader('X-Aurora-Evidence-Summary', JSON.stringify(pkg.summary));
    res.status(200).end(pkg.zipBuffer);
  } catch (error) {
    handleError(res, error, 'tools.aurora.osint.exportEvidencePackage');
  }
}

export function registerOsintRoutes(app: Express): void {
  // XRPC endpoints (/xrpc/tools.aurora.osint.*)
  app.get('/xrpc/tools.aurora.osint.getOverview', handleGetOverview);
  app.get('/xrpc/tools.aurora.osint.getActorDossier', handleGetActorDossier);
  app.post('/xrpc/tools.aurora.osint.syncPlcAudit', handleSyncPlcAudit);
  app.get(
    '/xrpc/tools.aurora.osint.pivotInfrastructure',
    handlePivotInfrastructure
  );
  app.get('/xrpc/tools.aurora.osint.getTombstones', handleGetTombstones);
  app.get(
    '/xrpc/tools.aurora.osint.getRecordProvenance',
    handleGetRecordProvenance
  );
  app.post('/xrpc/tools.aurora.osint.verifyProof', handleVerifyProof);
  app.get(
    '/xrpc/tools.aurora.osint.getCoordinatedActivity',
    handleGetCoordinatedActivity
  );
  app.post('/xrpc/tools.aurora.osint.analyzeMedia', handleAnalyzeMedia);
  app.get(
    '/xrpc/tools.aurora.osint.searchSimilarMedia',
    handleSearchSimilarMedia
  );
  app.get('/xrpc/tools.aurora.osint.searchArtifacts', handleSearchArtifacts);
  app.get('/xrpc/tools.aurora.osint.searchNarratives', handleSearchNarratives);
  app.get('/xrpc/tools.aurora.osint.listWatchlists', handleListWatchlists);
  app.post('/xrpc/tools.aurora.osint.putWatchlist', handlePutWatchlist);
  app.post('/xrpc/tools.aurora.osint.deleteWatchlist', handleDeleteWatchlist);
  app.get(
    '/xrpc/tools.aurora.osint.getWatchlistMatches',
    handleGetWatchlistMatches
  );
  app.post('/xrpc/tools.aurora.osint.purgeSubject', handlePurgeSubject);
  app.get('/xrpc/tools.aurora.osint.detectDogpiles', handleDetectDogpiles);
  app.get(
    '/xrpc/tools.aurora.osint.detectCoordinationNetworks',
    handleDetectCoordinationNetworks
  );
  app.get(
    '/xrpc/tools.aurora.osint.detectHarassmentPatterns',
    handleDetectHarassmentPatterns
  );
  app.get(
    '/xrpc/tools.aurora.osint.exportEvidencePackage',
    handleExportEvidencePackage
  );
  app.post(
    '/xrpc/tools.aurora.osint.exportEvidencePackage',
    handleExportEvidencePackage
  );

  // Dashboard REST & real-time SSE mirrors (/api/osint/*)
  app.get('/api/osint/overview', handleGetOverview);
  app.get('/api/osint/actor', handleGetActorDossier);
  app.post('/api/osint/plc-sync', handleSyncPlcAudit);
  app.get('/api/osint/pivot', handlePivotInfrastructure);
  app.get('/api/osint/tombstones', handleGetTombstones);
  app.get('/api/osint/provenance', handleGetRecordProvenance);
  app.post('/api/osint/verify-proof', handleVerifyProof);
  app.get('/api/osint/cib', handleGetCoordinatedActivity);
  app.post('/api/osint/media/analyze', handleAnalyzeMedia);
  app.get('/api/osint/media/similar', handleSearchSimilarMedia);
  app.get('/api/osint/artifacts', handleSearchArtifacts);
  app.get('/api/osint/narratives', handleSearchNarratives);
  app.get('/api/osint/watchlists', handleListWatchlists);
  app.post('/api/osint/watchlists', handlePutWatchlist);
  app.delete('/api/osint/watchlists/:slug', handleDeleteWatchlist);
  app.get('/api/osint/watchlists/:slug/matches', handleGetWatchlistMatches);
  app.post('/api/osint/purge', handlePurgeSubject);
  app.get('/api/osint/threats/dogpiles', handleDetectDogpiles);
  app.get('/api/osint/threats/coordination', handleDetectCoordinationNetworks);
  app.get('/api/osint/threats/harassment', handleDetectHarassmentPatterns);
  app.get('/api/osint/evidence/export', handleExportEvidencePackage);
  app.post('/api/osint/evidence/export', handleExportEvidencePackage);

  // Real-time Server-Sent Events stream for live watchlist hits
  app.get('/api/osint/alerts/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    res.write(
      `event: connected\ndata: ${JSON.stringify({ ok: true, timestamp: new Date().toISOString() })}\n\n`
    );

    const onMatch = (payload: unknown) => {
      res.write(`event: match\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    osintAlertsEmitter.on('match', onMatch);

    const keepAlive = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 20_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      osintAlertsEmitter.off('match', onMatch);
    });
  });
}
