/**
 * Unspecced & Age Assurance Service
 * Handles experimental, discovery, Atmosphere, and age assurance endpoints
 */

import { randomUUID } from 'crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { desc, eq } from 'drizzle-orm';
import { db, pool } from '../../../db';
import { ageAssuranceStates, feedInteractions } from '@shared/schema';
import { storage } from '../../../storage';
import { searchService } from '../../search';
import { handleError } from '../utils/error-handler';
import { getAuthenticatedDid, requireAuthDid } from '../utils/auth-helpers';
import { getTrendsSchema, unspeccedNoParamsSchema } from '../schemas';
import { getProfiles } from '../utils/profile-builder';

function toProfileView(profile: Record<string, unknown>) {
  return {
    $type: 'app.bsky.actor.defs#profileView',
    did: profile.did,
    handle: profile.handle,
    ...(profile.displayName ? { displayName: profile.displayName } : {}),
    ...(profile.description ? { description: profile.description } : {}),
    ...(profile.avatar ? { avatar: profile.avatar } : {}),
    ...(profile.associated ? { associated: profile.associated } : {}),
    ...(profile.indexedAt ? { indexedAt: profile.indexedAt } : {}),
    ...(profile.createdAt ? { createdAt: profile.createdAt } : {}),
    ...(profile.viewer ? { viewer: profile.viewer } : {}),
    ...(Array.isArray(profile.labels) ? { labels: profile.labels } : {}),
  };
}

function toProfileViewBasic(profile: Record<string, unknown>) {
  return {
    $type: 'app.bsky.actor.defs#profileViewBasic',
    did: profile.did,
    handle: profile.handle,
    ...(profile.displayName ? { displayName: profile.displayName } : {}),
    ...(profile.pronouns ? { pronouns: profile.pronouns } : {}),
    ...(profile.avatar ? { avatar: profile.avatar } : {}),
    ...(profile.associated ? { associated: profile.associated } : {}),
    ...(profile.viewer ? { viewer: profile.viewer } : {}),
    ...(Array.isArray(profile.labels) ? { labels: profile.labels } : {}),
    ...(profile.createdAt ? { createdAt: profile.createdAt } : {}),
  };
}

/**
 * Get tagged suggestions (unspecced)
 * GET /xrpc/app.bsky.unspecced.getTaggedSuggestions
 */
export async function getTaggedSuggestions(
  req: Request,
  res: Response
): Promise<void> {
  try {
    unspeccedNoParamsSchema.parse(req.query);

    const suggestions: Array<{
      tag: string;
      subjectType: 'actor' | 'feed';
      subject: string;
    }> = [];

    const { users } = await storage.getSuggestedUsers(undefined, 10);
    for (const user of users as { did: string }[]) {
      suggestions.push({
        tag: 'suggested-users',
        subjectType: 'actor',
        subject: user.did,
      });
    }

    const { generators } = (await storage.getSuggestedFeeds(10)) as {
      generators: { uri: string }[];
    };
    for (const generator of generators) {
      suggestions.push({
        tag: 'suggested-feeds',
        subjectType: 'feed',
        subject: generator.uri,
      });
    }

    res.json({ suggestions });
  } catch (error) {
    handleError(res, error, 'getTaggedSuggestions');
  }
}

const getTrendingTopicsSchema = z.object({
  viewer: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(25).default(10),
});

interface ComputedTrendCluster {
  topic: string;
  displayName: string;
  link: string;
  startedAt: string;
  postCount: number;
  dids: string[];
  status?: 'hot';
  category: string;
}

function categorizeTrendTag(tag: string): string {
  const lower = tag.toLowerCase();
  if (
    /(ai|tech|atproto|bluesky|code|dev|rust|typescript|python|linux|open|web|crypto)/.test(
      lower
    )
  ) {
    return 'technology';
  }
  if (/(art|draw|photo|illustration|design|anime|manga)/.test(lower)) {
    return 'art';
  }
  if (/(game|gaming|nintendo|steam|indiegame|rpg)/.test(lower)) {
    return 'gaming';
  }
  if (/(news|breaking|world|politics|policy)/.test(lower)) {
    return 'news';
  }
  if (/(music|song|album|concert|jazz)/.test(lower)) {
    return 'music';
  }
  if (/(science|space|climate|math|physics|bio)/.test(lower)) {
    return 'science';
  }
  return 'social';
}

async function computeNetworkTrends(
  limit: number
): Promise<ComputedTrendCluster[]> {
  try {
    const res = await pool.query(
      `
      WITH extracted_tags AS (
        SELECT
          LOWER(TRIM(BOTH '#' FROM tag_val)) AS norm_tag,
          author_did,
          created_at
        FROM posts
        CROSS JOIN LATERAL (
          SELECT jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(tags) = 'array' THEN tags ELSE '[]'::jsonb END
          ) AS tag_val
          UNION
          SELECT (regexp_matches(COALESCE(text, ''), '#([[:alnum:]_\u0080-\uffff]{2,64})', 'g'))[1] AS tag_val
        ) t
        WHERE COALESCE(violates_thread_gate, false) = false
      )
      SELECT
        norm_tag,
        COUNT(*)::int AS post_count,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '6 hours')::int AS recent_count,
        COUNT(*) FILTER (
          WHERE created_at < NOW() - INTERVAL '6 hours'
            AND created_at >= NOW() - INTERVAL '24 hours'
        )::int AS prior_count,
        MIN(created_at) AS started_at,
        (ARRAY_AGG(DISTINCT author_did))[1:5] AS author_dids,
        (
          COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '6 hours') * 3.0 +
          COUNT(*) * 1.0 +
          COUNT(DISTINCT author_did) * 1.5
        ) AS velocity_score
      FROM extracted_tags
      WHERE LENGTH(norm_tag) >= 2
      GROUP BY norm_tag
      ORDER BY velocity_score DESC, post_count DESC, norm_tag ASC
      LIMIT $1
      `,
      [limit]
    );

    if (res.rows.length > 0) {
      const typedRows = res.rows as Array<{
        norm_tag: string;
        post_count: number;
        recent_count: number;
        prior_count: number;
        started_at: Date | string;
        author_dids: string[] | null;
      }>;
      return typedRows.map((row) => {
        const topic = `#${row.norm_tag}`;
        const displayName =
          row.norm_tag.charAt(0).toUpperCase() + row.norm_tag.slice(1);
        const startedAt =
          row.started_at instanceof Date
            ? row.started_at.toISOString()
            : new Date(row.started_at || Date.now()).toISOString();
        const isHot =
          (row.recent_count >= 2 && row.recent_count > row.prior_count) ||
          row.post_count >= 3;
        return {
          topic,
          displayName,
          link: `/search?q=${encodeURIComponent(topic)}`,
          startedAt,
          postCount: Number(row.post_count) || 1,
          dids: Array.isArray(row.author_dids) ? row.author_dids : [],
          ...(isHot ? { status: 'hot' as const } : {}),
          category: categorizeTrendTag(row.norm_tag),
        };
      });
    }
  } catch (err) {
    console.warn('[TRENDS] Falling back to seeded trends:', err);
  }

  // Fallback when no hashtag posts exist yet
  const { users } = await storage.getSuggestedUsers(undefined, 3);
  const fallbackDids = (users as { did: string }[]).map((u) => u.did);
  const stats = await storage.getStats();
  if (stats.totalPosts === 0) {
    return [];
  }
  const nowIso = new Date(Date.now() - 3600000).toISOString();
  return [
    {
      topic: '#bluesky',
      displayName: 'Bluesky',
      link: '/search?q=%23bluesky',
      startedAt: nowIso,
      postCount: stats.totalPosts,
      dids: fallbackDids,
      category: 'social',
    },
    {
      topic: '#atproto',
      displayName: 'AT Protocol',
      link: '/search?q=%23atproto',
      startedAt: nowIso,
      postCount: Math.max(1, Math.floor(stats.totalPosts / 2)),
      dids: fallbackDids,
      category: 'technology',
    },
  ].slice(0, limit);
}

/**
 * Get trending topics (unspecced)
 * GET /xrpc/app.bsky.unspecced.getTrendingTopics
 */
export async function getTrendingTopics(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = getTrendingTopicsSchema.parse(req.query);
    const clusters = await computeNetworkTrends(params.limit);

    const defaultSuggested = [
      {
        topic: 'Bluesky',
        displayName: 'Bluesky',
        description: 'AT Protocol social conversations',
        link: '/search?q=%23bluesky',
      },
      {
        topic: 'ATProto',
        displayName: 'AT Protocol',
        description: 'Federated social networking protocol',
        link: '/search?q=%23atproto',
      },
    ];

    const topics = clusters.map((c) => ({
      topic: c.topic,
      displayName: c.displayName,
      description: `${c.postCount} ${c.postCount === 1 ? 'post' : 'posts'} in ${c.category}`,
      link: c.link,
    }));

    res.json({
      topics,
      suggested:
        topics.length > 0
          ? topics.slice(0, params.limit)
          : defaultSuggested.slice(0, params.limit),
    });
  } catch (error) {
    handleError(res, error, 'getTrendingTopics');
  }
}

/**
 * Get trends (unspecced)
 * GET /xrpc/app.bsky.unspecced.getTrends
 */
export async function getTrends(req: Request, res: Response): Promise<void> {
  try {
    const params = getTrendsSchema.parse(req.query);
    const clusters = await computeNetworkTrends(params.limit);
    const allDids = [...new Set(clusters.flatMap((c) => c.dids))];
    const profiles = allDids.length > 0 ? await getProfiles(allDids, req) : [];
    const profileByDid = new Map(
      profiles.map((p: Record<string, unknown>) => [
        String(p.did),
        toProfileViewBasic(p),
      ])
    );

    const trends = clusters.map((cluster) => ({
      topic: cluster.topic,
      displayName: cluster.displayName,
      link: cluster.link,
      startedAt: cluster.startedAt,
      postCount: cluster.postCount,
      actors: cluster.dids
        .map((did) => profileByDid.get(did))
        .filter((p): p is ReturnType<typeof toProfileViewBasic> => Boolean(p)),
      ...(cluster.status ? { status: cluster.status } : {}),
      category: cluster.category,
    }));

    res.json({
      trends,
      recIdStr: String(Date.now()),
    });
  } catch (error) {
    handleError(res, error, 'getTrends');
  }
}

/**
 * Get unspecced config
 * GET /xrpc/app.bsky.unspecced.getConfig
 */
export async function getUnspeccedConfig(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const countryCode =
      req.headers['cf-ipcountry'] ||
      req.headers['x-country-code'] ||
      process.env.DEFAULT_COUNTRY_CODE ||
      'US';

    const regionCode =
      req.headers['cf-region-code'] ||
      req.headers['x-region-code'] ||
      process.env.DEFAULT_REGION_CODE ||
      '';

    const isAgeBlockedGeo =
      process.env.AGE_BLOCKED_GEOS?.split(',')?.includes(
        countryCode.toString()
      ) || false;
    const isAgeRestrictedGeo =
      process.env.AGE_RESTRICTED_GEOS?.split(',')?.includes(
        countryCode.toString()
      ) || false;

    res.json({
      checkEmailConfirmed: true,
      liveNow: [],
      countryCode: countryCode.toString().substring(0, 2),
      ...(regionCode ? { regionCode: regionCode.toString() } : {}),
      isAgeBlockedGeo,
      isAgeRestrictedGeo,
    });
  } catch (error) {
    handleError(res, error, 'getUnspeccedConfig');
  }
}

const DEFAULT_AGE_ASSURANCE_REGIONS = [
  {
    countryCode: 'GB',
    minAccessAge: 18,
    additionalVerificationMethods: ['device'],
    rules: [
      {
        $type: 'app.bsky.ageassurance.defs#configRegionRuleIfAssuredOverAge',
        age: 18,
        access: 'full',
      },
      {
        $type: 'app.bsky.ageassurance.defs#configRegionRuleDefault',
        access: 'safe',
      },
    ],
  },
  {
    countryCode: 'AU',
    minAccessAge: 16,
    additionalVerificationMethods: ['device'],
    rules: [
      {
        $type: 'app.bsky.ageassurance.defs#configRegionRuleIfAssuredOverAge',
        age: 16,
        access: 'full',
      },
      {
        $type: 'app.bsky.ageassurance.defs#configRegionRuleDefault',
        access: 'safe',
      },
    ],
  },
  {
    countryCode: 'US',
    regionCode: 'UT',
    minAccessAge: 18,
    rules: [
      {
        $type: 'app.bsky.ageassurance.defs#configRegionRuleIfAssuredOverAge',
        age: 18,
        access: 'full',
      },
      {
        $type: 'app.bsky.ageassurance.defs#configRegionRuleDefault',
        access: 'safe',
      },
    ],
  },
];

function getConfiguredAgeRegions(): Array<{
  countryCode: string;
  regionCode?: string;
  minAccessAge: number;
  additionalVerificationMethods?: string[];
  rules: Array<{ $type: string; age?: number; access: string }>;
}> {
  if (process.env.AGE_ASSURANCE_REGIONS_JSON) {
    try {
      const parsed = JSON.parse(process.env.AGE_ASSURANCE_REGIONS_JSON);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // ignore invalid JSON override
    }
  }
  return DEFAULT_AGE_ASSURANCE_REGIONS;
}

function computeDefaultRegionAccess(
  countryCode: string,
  regionCode?: string
): { status: string; access: string } {
  const cc = countryCode.toUpperCase();
  const rc = regionCode ? regionCode.toUpperCase() : undefined;
  const regions = getConfiguredAgeRegions();
  const matched =
    regions.find(
      (r) => r.countryCode === cc && r.regionCode && r.regionCode === rc
    ) || regions.find((r) => r.countryCode === cc && !r.regionCode);

  if (!matched) {
    return { status: 'assured', access: 'full' };
  }

  const defaultRule = matched.rules.find(
    (r) => r.$type === 'app.bsky.ageassurance.defs#configRegionRuleDefault'
  );
  return {
    status: 'unknown',
    access: defaultRule?.access || 'safe',
  };
}

/**
 * Legacy unspecced age assurance endpoints
 */
export async function getAgeAssuranceState(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await getAuthenticatedDid(req);
    if (viewerDid) {
      const [row] = await db
        .select()
        .from(ageAssuranceStates)
        .where(eq(ageAssuranceStates.userDid, viewerDid))
        .orderBy(desc(ageAssuranceStates.updatedAt))
        .limit(1);
      if (row) {
        res.json({
          status: row.status,
          ...(row.lastInitiatedAt
            ? { lastInitiatedAt: row.lastInitiatedAt.toISOString() }
            : {}),
        });
        return;
      }
    }
    res.json({
      status: 'assured',
    });
  } catch (error) {
    handleError(res, error, 'getAgeAssuranceState');
  }
}

export async function initAgeAssurance(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const body = z
      .object({
        email: z.string().min(1),
        language: z.string().min(1),
        countryCode: z.string().min(2),
      })
      .parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const now = new Date();
    const status = process.env.AGE_ASSURANCE_WEBHOOK_URL
      ? 'pending'
      : 'assured';
    const access = status === 'assured' ? 'full' : 'safe';
    const attemptId = randomUUID();

    await db
      .insert(ageAssuranceStates)
      .values({
        userDid,
        status,
        access,
        countryCode: body.countryCode.toUpperCase(),
        attemptId,
        email: body.email,
        lastInitiatedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: ageAssuranceStates.userDid,
        set: {
          status,
          access,
          countryCode: body.countryCode.toUpperCase(),
          attemptId,
          email: body.email,
          lastInitiatedAt: now,
          updatedAt: now,
        },
      });

    res.json({
      status,
      lastInitiatedAt: now.toISOString(),
    });
  } catch (error) {
    handleError(res, error, 'initAgeAssurance');
  }
}

/**
 * Graduated Age Assurance endpoints (app.bsky.ageassurance.*)
 */
export async function getAgeAssuranceConfig(
  _req: Request,
  res: Response
): Promise<void> {
  try {
    res.json({ regions: getConfiguredAgeRegions() });
  } catch (error) {
    handleError(res, error, 'getAgeAssuranceConfig');
  }
}

const ageAssuranceGetStateSchema = z.object({
  countryCode: z.string().min(2),
  regionCode: z.string().optional(),
});

export async function getAgeAssuranceStateV2(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = ageAssuranceGetStateSchema.parse(req.query);
    const viewerDid = await getAuthenticatedDid(req);
    const user = viewerDid ? await storage.getUser(viewerDid) : undefined;

    if (viewerDid) {
      const [stored] = await db
        .select()
        .from(ageAssuranceStates)
        .where(eq(ageAssuranceStates.userDid, viewerDid))
        .limit(1);

      if (stored) {
        res.json({
          state: {
            status: stored.status,
            access: stored.access,
            ...(stored.lastInitiatedAt
              ? { lastInitiatedAt: stored.lastInitiatedAt.toISOString() }
              : {}),
          },
          metadata: {
            ...(user?.createdAt
              ? { accountCreatedAt: user.createdAt.toISOString() }
              : {}),
          },
        });
        return;
      }
    }

    const computed = computeDefaultRegionAccess(
      params.countryCode,
      params.regionCode
    );

    res.json({
      state: computed,
      metadata: {
        ...(user?.createdAt
          ? { accountCreatedAt: user.createdAt.toISOString() }
          : {}),
      },
    });
  } catch (error) {
    handleError(res, error, 'getAgeAssuranceStateV2');
  }
}

const ageAssuranceBeginSchema = z.object({
  email: z.string().min(1),
  language: z.string().min(1),
  countryCode: z.string().min(2),
  regionCode: z.string().optional(),
});

export async function beginAgeAssurance(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const body = ageAssuranceBeginSchema.parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    if (!body.email.includes('@')) {
      res.status(400).json({
        error: 'InvalidEmail',
        message: 'A valid email address is required',
      });
      return;
    }

    const now = new Date();
    const attemptId = randomUUID();
    const hasProviderWebhook = Boolean(process.env.AGE_ASSURANCE_WEBHOOK_URL);
    const status = hasProviderWebhook ? 'pending' : 'assured';
    const access = hasProviderWebhook ? 'safe' : 'full';

    await db
      .insert(ageAssuranceStates)
      .values({
        userDid,
        status,
        access,
        countryCode: body.countryCode.toUpperCase(),
        regionCode: body.regionCode?.toUpperCase(),
        attemptId,
        email: body.email,
        lastInitiatedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: ageAssuranceStates.userDid,
        set: {
          status,
          access,
          countryCode: body.countryCode.toUpperCase(),
          regionCode: body.regionCode?.toUpperCase() || null,
          attemptId,
          email: body.email,
          lastInitiatedAt: now,
          updatedAt: now,
        },
      });

    if (process.env.AGE_ASSURANCE_WEBHOOK_URL) {
      await fetch(process.env.AGE_ASSURANCE_WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.AGE_ASSURANCE_WEBHOOK_SECRET
            ? {
                Authorization: `Bearer ${process.env.AGE_ASSURANCE_WEBHOOK_SECRET}`,
              }
            : {}),
        },
        body: JSON.stringify({
          attemptId,
          did: userDid,
          email: body.email,
          language: body.language,
          countryCode: body.countryCode.toUpperCase(),
          regionCode: body.regionCode?.toUpperCase(),
        }),
        signal: AbortSignal.timeout(8000),
      });
    }

    res.json({
      status,
      access,
      lastInitiatedAt: now.toISOString(),
    });
  } catch (error) {
    handleError(res, error, 'beginAgeAssurance');
  }
}

export async function handleAgeAssuranceWebhook(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const expectedSecret = process.env.AGE_ASSURANCE_WEBHOOK_SECRET;
    if (expectedSecret) {
      const auth = req.headers.authorization || '';
      const altSecret = req.headers['x-ageassurance-secret'];
      if (auth !== `Bearer ${expectedSecret}` && altSecret !== expectedSecret) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
    }

    const body = z
      .object({
        attemptId: z.string().optional(),
        did: z.string().startsWith('did:').optional(),
        status: z.enum(['unknown', 'pending', 'assured', 'blocked']),
        access: z.enum(['unknown', 'none', 'safe', 'full']),
      })
      .parse(req.body);

    if (!body.did && !body.attemptId) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Either did or attemptId is required',
      });
      return;
    }

    const whereClause = body.did
      ? eq(ageAssuranceStates.userDid, body.did)
      : eq(ageAssuranceStates.attemptId, body.attemptId!);

    const updated = await db
      .update(ageAssuranceStates)
      .set({
        status: body.status,
        access: body.access,
        updatedAt: new Date(),
      })
      .where(whereClause)
      .returning();

    if (updated.length === 0) {
      res.status(404).json({ error: 'NotFound', message: 'Attempt not found' });
      return;
    }

    res.json({ ok: true, state: updated[0] });
  } catch (error) {
    handleError(res, error, 'handleAgeAssuranceWebhook');
  }
}

/**
 * Atmosphere & Discovery Unspecced Endpoints
 */
export async function getAtmosphereApps(
  req: Request,
  res: Response
): Promise<void> {
  try {
    z.object({ category: z.string().max(100).optional() }).parse(req.query);
    res.json({ apps: [] });
  } catch (error) {
    handleError(res, error, 'getAtmosphereApps');
  }
}

export async function getAtmosphereExploreTab(
  _req: Request,
  res: Response
): Promise<void> {
  try {
    res.json({
      articles: { items: [] },
      publications: { items: [] },
      photos: { items: [] },
      livestreams: { items: [] },
      apps: [],
    });
  } catch (error) {
    handleError(res, error, 'getAtmosphereExploreTab');
  }
}

export async function getAtmosphereExploreArticleRecommendations(
  req: Request,
  res: Response
): Promise<void> {
  try {
    z.object({
      viewer: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
    }).parse(req.query);

    res.json({
      articles: [],
      recIdStr: String(Date.now()),
    });
  } catch (error) {
    handleError(res, error, 'getAtmosphereExploreArticleRecommendations');
  }
}

export async function getAtmosphereTimelineV2(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    res.json({
      feed: [],
      relatedViews: [],
    });
  } catch (error) {
    handleError(res, error, 'getAtmosphereTimelineV2');
  }
}

const suggestedUsersQuerySchema = z.object({
  category: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(25),
});

async function respondSuggestedUsers(
  req: Request,
  res: Response,
  includeLegacyRecId = false
): Promise<void> {
  const params = suggestedUsersQuerySchema.parse(req.query);
  const viewerDid = await getAuthenticatedDid(req);
  const { users } = await storage.getSuggestedUsers(
    viewerDid || undefined,
    params.limit
  );
  const dids = users.map((u) => u.did);
  const profiles = dids.length > 0 ? await getProfiles(dids, req) : [];
  const recIdStr = String(Date.now());

  res.json({
    actors: profiles.map(toProfileView),
    recIdStr,
    ...(includeLegacyRecId ? { recId: recIdStr } : {}),
  });
}

export async function getSuggestedOnboardingUsers(
  req: Request,
  res: Response
): Promise<void> {
  try {
    await respondSuggestedUsers(req, res, true);
  } catch (error) {
    handleError(res, error, 'getSuggestedOnboardingUsers');
  }
}

export async function getSuggestedUsersForDiscover(
  req: Request,
  res: Response
): Promise<void> {
  try {
    await respondSuggestedUsers(req, res, false);
  } catch (error) {
    handleError(res, error, 'getSuggestedUsersForDiscover');
  }
}

export async function getSuggestedUsersForExplore(
  req: Request,
  res: Response
): Promise<void> {
  try {
    await respondSuggestedUsers(req, res, false);
  } catch (error) {
    handleError(res, error, 'getSuggestedUsersForExplore');
  }
}

export async function getSuggestedUsersForSeeMore(
  req: Request,
  res: Response
): Promise<void> {
  try {
    await respondSuggestedUsers(req, res, false);
  } catch (error) {
    handleError(res, error, 'getSuggestedUsersForSeeMore');
  }
}

export async function getSuggestedStarterPacks(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        limit: z.coerce.number().int().min(1).max(25).default(10),
      })
      .parse(req.query);

    const { starterPacks } = await storage.listStarterPacks(params.limit);
    if (starterPacks.length === 0) {
      res.json({
        starterPacks: [],
        recIdStr: String(Date.now()),
      });
      return;
    }

    const creatorDids = [...new Set(starterPacks.map((p) => p.creatorDid))];
    const creatorProfiles = await getProfiles(creatorDids, req);
    const profileMap = new Map(creatorProfiles.map((p) => [p.did, p]));

    const views = starterPacks
      .map((pack) => {
        const creator = profileMap.get(pack.creatorDid);
        if (!creator) return null;
        return {
          $type: 'app.bsky.graph.defs#starterPackView',
          uri: pack.uri,
          cid: pack.cid,
          record: {
            $type: 'app.bsky.graph.starterpack',
            name: pack.name,
            list:
              pack.listUri ||
              `at://${pack.creatorDid}/app.bsky.graph.list/default`,
            createdAt: pack.createdAt.toISOString(),
            ...(pack.description ? { description: pack.description } : {}),
          },
          creator: toProfileViewBasic(creator),
          feeds: [],
          listItemsSample: [],
          indexedAt: pack.indexedAt.toISOString(),
        };
      })
      .filter(Boolean);

    res.json({
      starterPacks: views,
      recIdStr: String(Date.now()),
    });
  } catch (error) {
    handleError(res, error, 'getSuggestedStarterPacks');
  }
}

// ============================================================================
// Unspecced Skeleton Endpoints (13 endpoints for Split Discovery / Search Services)
// ============================================================================

async function rankSkeletonCandidateDids(
  viewerDid: string | undefined,
  candidateUsers: Array<{
    did: string;
    handle?: string;
    displayName?: string | null;
    description?: string | null;
  }>,
  category?: string
): Promise<string[]> {
  let filtered = candidateUsers;
  if (category && category.trim()) {
    const kw = category.trim().toLowerCase();
    const matches = candidateUsers.filter((u) =>
      `${u.handle || ''} ${u.displayName || ''} ${u.description || ''}`
        .toLowerCase()
        .includes(kw)
    );
    if (matches.length > 0) {
      filtered = matches;
    }
  }

  const dids = filtered.map((u) => u.did);
  if (!viewerDid || dids.length <= 1) {
    return dids;
  }

  try {
    const rows = await db
      .select()
      .from(feedInteractions)
      .where(eq(feedInteractions.userDid, viewerDid))
      .limit(200);
    if (rows.length === 0) return dids;

    const uris = rows
      .map((r) => r.itemUri)
      .filter((u): u is string => Boolean(u && u.startsWith('at://')));
    if (uris.length === 0) return dids;

    const interactedPosts = await storage.getPosts(uris);
    const authorByUri = new Map(
      interactedPosts.map((p) => [p.uri, p.authorDid])
    );
    const scoreByDid = new Map<string, number>();

    for (const row of rows) {
      const authorDid = row.itemUri ? authorByUri.get(row.itemUri) : undefined;
      if (!authorDid) continue;
      const ev = row.event || '';
      let delta = 0;
      if (
        ev.includes('interactionLike') ||
        ev.includes('interactionRepost') ||
        ev.includes('interactionQuote') ||
        ev.includes('interactionReply') ||
        ev.includes('requestMore')
      ) {
        delta = 3;
      } else if (
        ev.includes('interactionClickthrough') ||
        ev.includes('videoView')
      ) {
        delta = 1;
      } else if (ev.includes('requestLess')) {
        delta = -5;
      }
      if (delta !== 0) {
        scoreByDid.set(authorDid, (scoreByDid.get(authorDid) || 0) + delta);
      }
    }

    return [...dids].sort(
      (a, b) => (scoreByDid.get(b) || 0) - (scoreByDid.get(a) || 0)
    );
  } catch {
    return dids;
  }
}

/**
 * GET /xrpc/app.bsky.unspecced.searchPostsSkeleton
 */
export async function searchPostsSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const schema = z.object({
      q: z.string(),
      sort: z.enum(['top', 'latest']).optional(),
      since: z.string().optional(),
      until: z.string().optional(),
      mentions: z.string().optional(),
      author: z.string().optional(),
      lang: z.string().optional(),
      domain: z.string().optional(),
      url: z.string().optional(),
      viewer: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      cursor: z.string().optional(),
    });
    const params = schema.parse(req.query);
    if (!params.q.trim()) {
      res.status(400).json({
        error: 'BadQueryString',
        message: 'Query string q must not be empty',
      });
      return;
    }

    const rawTag = req.query.tag;
    const tags = Array.isArray(rawTag)
      ? rawTag.map(String)
      : typeof rawTag === 'string' && rawTag.trim()
        ? [rawTag.trim()]
        : undefined;

    const viewerDid =
      params.viewer || (await getAuthenticatedDid(req)) || undefined;
    let resolvedAuthor = params.author;
    if (resolvedAuthor && !resolvedAuthor.startsWith('did:')) {
      if (resolvedAuthor === 'me' && viewerDid) {
        resolvedAuthor = viewerDid;
      } else {
        const u = await storage.getUserByHandle(resolvedAuthor.toLowerCase());
        if (u) resolvedAuthor = u.did;
      }
    }

    const { posts, cursor } = await searchService.searchPosts(
      params.q,
      {
        limit: params.limit,
        cursor: params.cursor,
        sort: params.sort || 'top',
        since: params.since,
        until: params.until,
        mentions: params.mentions,
        author: resolvedAuthor,
        lang: params.lang,
        domain: params.domain,
        url: params.url,
        tag: tags,
      },
      viewerDid
    );

    res.json({
      posts: posts.map((p) => ({ uri: p.uri })),
      hitsTotal: posts.length,
      ...(cursor ? { cursor } : {}),
    });
  } catch (error) {
    handleError(res, error, 'searchPostsSkeleton');
  }
}

/**
 * GET /xrpc/app.bsky.unspecced.searchActorsSkeleton
 */
export async function searchActorsSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const schema = z.object({
      q: z.string(),
      viewer: z.string().optional(),
      typeahead: z
        .union([z.boolean(), z.enum(['true', 'false'])])
        .transform((v) => v === true || v === 'true')
        .optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      cursor: z.string().optional(),
    });
    const params = schema.parse(req.query);
    if (!params.q.trim()) {
      res.status(400).json({
        error: 'BadQueryString',
        message: 'Query string q must not be empty',
      });
      return;
    }

    if (params.typeahead) {
      const actors = await searchService.searchActorsTypeahead(
        params.q,
        params.limit
      );
      res.json({
        actors: actors.map((a) => ({ did: a.did })),
        hitsTotal: actors.length,
      });
      return;
    }

    const { actors, cursor } = await searchService.searchActors(
      params.q,
      params.limit,
      params.cursor
    );
    res.json({
      actors: actors.map((a) => ({ did: a.did })),
      hitsTotal: actors.length,
      ...(cursor ? { cursor } : {}),
    });
  } catch (error) {
    handleError(res, error, 'searchActorsSkeleton');
  }
}

/**
 * GET /xrpc/app.bsky.unspecced.searchStarterPacksSkeleton
 */
export async function searchStarterPacksSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const schema = z.object({
      q: z.string(),
      viewer: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      cursor: z.string().optional(),
    });
    const params = schema.parse(req.query);
    const q = params.q.trim();
    if (!q) {
      res.status(400).json({
        error: 'BadQueryString',
        message: 'Query string q must not be empty',
      });
      return;
    }

    const offset = params.cursor
      ? Math.max(0, parseInt(params.cursor, 10) || 0)
      : 0;
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM starter_packs WHERE name ILIKE $1 OR COALESCE(description, '') ILIKE $1`,
      [`%${q}%`]
    );
    const hitsTotal = Number(
      (countRes.rows[0] as { cnt?: number } | undefined)?.cnt || 0
    );

    const rowsRes = await pool.query(
      `SELECT uri FROM starter_packs WHERE name ILIKE $1 OR COALESCE(description, '') ILIKE $1 ORDER BY indexed_at DESC LIMIT $2 OFFSET $3`,
      [`%${q}%`, params.limit + 1, offset]
    );
    const hasMore = rowsRes.rows.length > params.limit;
    const pageRows = hasMore
      ? rowsRes.rows.slice(0, params.limit)
      : rowsRes.rows;

    const typedPageRows = pageRows as Array<{ uri: string }>;
    res.json({
      starterPacks: typedPageRows.map((r) => ({ uri: r.uri })),
      hitsTotal,
      ...(hasMore ? { cursor: String(offset + params.limit) } : {}),
    });
  } catch (error) {
    handleError(res, error, 'searchStarterPacksSkeleton');
  }
}

/**
 * GET /xrpc/app.bsky.unspecced.getSuggestionsSkeleton
 */
export async function getSuggestionsSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const schema = z.object({
      viewer: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      cursor: z.string().optional(),
      relativeToDid: z.string().optional(),
    });
    const params = schema.parse(req.query);
    const viewerDid =
      params.viewer || (await getAuthenticatedDid(req)) || undefined;
    const anchorDid = params.relativeToDid || viewerDid;

    const { users, cursor } = await storage.getSuggestedUsers(
      anchorDid,
      params.limit,
      params.cursor
    );
    const rankedDids = await rankSkeletonCandidateDids(
      viewerDid,
      users as Array<{
        did: string;
        handle?: string;
        displayName?: string | null;
        description?: string | null;
      }>
    );
    const recId = Math.floor(Date.now() / 1000);
    const recIdStr = String(Date.now());

    res.json({
      actors: rankedDids.map((did) => ({ did })),
      ...(cursor ? { cursor } : {}),
      ...(params.relativeToDid ? { relativeToDid: params.relativeToDid } : {}),
      recId,
      recIdStr,
    });
  } catch (error) {
    handleError(res, error, 'getSuggestionsSkeleton');
  }
}

async function respondSuggestedUsersSkeletonCommon(
  req: Request,
  res: Response,
  includeLegacyRecId: boolean
): Promise<void> {
  const schema = z.object({
    viewer: z.string().optional(),
    category: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
  });
  const params = schema.parse(req.query);
  const viewerDid =
    params.viewer || (await getAuthenticatedDid(req)) || undefined;
  const { users } = await storage.getSuggestedUsers(
    viewerDid,
    Math.min(params.limit * 2, 100)
  );
  const rankedDids = (
    await rankSkeletonCandidateDids(
      viewerDid,
      users as Array<{
        did: string;
        handle?: string;
        displayName?: string | null;
        description?: string | null;
      }>,
      params.category
    )
  ).slice(0, params.limit);
  const recIdStr = String(Date.now());

  res.json({
    dids: rankedDids,
    recIdStr,
    ...(includeLegacyRecId ? { recId: recIdStr } : {}),
  });
}

/**
 * GET /xrpc/app.bsky.unspecced.getSuggestedUsersSkeleton
 */
export async function getSuggestedUsersSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    await respondSuggestedUsersSkeletonCommon(req, res, true);
  } catch (error) {
    handleError(res, error, 'getSuggestedUsersSkeleton');
  }
}

/**
 * GET /xrpc/app.bsky.unspecced.getOnboardingSuggestedUsersSkeleton
 */
export async function getOnboardingSuggestedUsersSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    await respondSuggestedUsersSkeletonCommon(req, res, true);
  } catch (error) {
    handleError(res, error, 'getOnboardingSuggestedUsersSkeleton');
  }
}

/**
 * GET /xrpc/app.bsky.unspecced.getSuggestedUsersForDiscoverSkeleton
 */
export async function getSuggestedUsersForDiscoverSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    await respondSuggestedUsersSkeletonCommon(req, res, false);
  } catch (error) {
    handleError(res, error, 'getSuggestedUsersForDiscoverSkeleton');
  }
}

/**
 * GET /xrpc/app.bsky.unspecced.getSuggestedUsersForExploreSkeleton
 */
export async function getSuggestedUsersForExploreSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    await respondSuggestedUsersSkeletonCommon(req, res, false);
  } catch (error) {
    handleError(res, error, 'getSuggestedUsersForExploreSkeleton');
  }
}

/**
 * GET /xrpc/app.bsky.unspecced.getSuggestedUsersForSeeMoreSkeleton
 */
export async function getSuggestedUsersForSeeMoreSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    await respondSuggestedUsersSkeletonCommon(req, res, false);
  } catch (error) {
    handleError(res, error, 'getSuggestedUsersForSeeMoreSkeleton');
  }
}

/**
 * GET /xrpc/app.bsky.unspecced.getSuggestedFeedsSkeleton
 */
export async function getSuggestedFeedsSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        viewer: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(25).default(10),
      })
      .parse(req.query);

    const { generators } = (await storage.getSuggestedFeeds(params.limit)) as {
      generators: Array<{ uri: string }>;
    };

    res.json({
      feeds: generators.map((g) => g.uri),
      recIdStr: String(Date.now()),
    });
  } catch (error) {
    handleError(res, error, 'getSuggestedFeedsSkeleton');
  }
}

/**
 * GET /xrpc/app.bsky.unspecced.getSuggestedStarterPacksSkeleton
 */
export async function getSuggestedStarterPacksSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        viewer: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(25).default(10),
      })
      .parse(req.query);

    const { starterPacks } = await storage.listStarterPacks(params.limit);
    res.json({
      starterPacks: starterPacks.map((sp) => sp.uri),
      recIdStr: String(Date.now()),
    });
  } catch (error) {
    handleError(res, error, 'getSuggestedStarterPacksSkeleton');
  }
}

/**
 * GET /xrpc/app.bsky.unspecced.getOnboardingSuggestedStarterPacksSkeleton
 */
export async function getOnboardingSuggestedStarterPacksSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        viewer: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(25).default(10),
      })
      .parse(req.query);

    const { starterPacks } = await storage.listStarterPacks(params.limit);
    res.json({
      starterPacks: starterPacks.map((sp) => sp.uri),
      recIdStr: String(Date.now()),
    });
  } catch (error) {
    handleError(res, error, 'getOnboardingSuggestedStarterPacksSkeleton');
  }
}

/**
 * GET /xrpc/app.bsky.unspecced.getTrendsSkeleton
 */
export async function getTrendsSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = z
      .object({
        viewer: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(25).default(10),
      })
      .parse(req.query);

    const clusters = await computeNetworkTrends(params.limit);
    res.json({
      trends: clusters.map((c) => ({
        topic: c.topic,
        displayName: c.displayName,
        link: c.link,
        startedAt: c.startedAt,
        postCount: c.postCount,
        dids: c.dids,
        ...(c.status ? { status: c.status } : {}),
        category: c.category,
      })),
      recIdStr: String(Date.now()),
    });
  } catch (error) {
    handleError(res, error, 'getTrendsSkeleton');
  }
}
