/**
 * Unspecced & Age Assurance Service
 * Handles experimental, discovery, Atmosphere, and age assurance endpoints
 */

import type { Request, Response } from 'express';
import { z } from 'zod';
import { storage } from '../../../storage';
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
    const stats = await storage.getStats();

    const defaultTopics = [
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

    const topics =
      stats.totalPosts > 0 ? defaultTopics.slice(0, params.limit) : [];
    const suggested = defaultTopics.slice(0, params.limit);

    res.json({
      topics,
      suggested,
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

    const placeholderTrends = [
      {
        topic: '#bluesky',
        displayName: 'Bluesky',
        category: 'social-media',
      },
      {
        topic: '#atproto',
        displayName: 'AT Protocol',
        category: 'technology',
      },
    ];

    const trends = await Promise.all(
      placeholderTrends.slice(0, params.limit).map(async (trend) => {
        const { users } = await storage.getSuggestedUsers(undefined, 3);
        const userDids = (users as { did: string }[]).map((u) => u.did);
        const detailedActors =
          userDids.length > 0 ? await getProfiles(userDids, req) : [];
        const actors = detailedActors.slice(0, 3).map(toProfileViewBasic);

        return {
          topic: trend.topic,
          displayName: trend.displayName,
          link: `https://bsky.app/search?q=${encodeURIComponent(trend.topic)}`,
          startedAt: new Date(Date.now() - 3600000).toISOString(),
          postCount: 100,
          actors,
          status: 'hot',
          category: trend.category,
        };
      })
    );

    res.json({ trends });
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

/**
 * Legacy unspecced age assurance endpoints
 */
export async function getAgeAssuranceState(
  req: Request,
  res: Response
): Promise<void> {
  try {
    res.json({
      lastInitiatedAt: undefined,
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
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;
    res.json({
      status: 'assured',
      lastInitiatedAt: new Date().toISOString(),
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
    res.json({ regions: [] });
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
    ageAssuranceGetStateSchema.parse(req.query);
    const viewerDid = await getAuthenticatedDid(req);
    const user = viewerDid ? await storage.getUser(viewerDid) : undefined;

    res.json({
      state: {
        status: 'assured',
        access: 'full',
      },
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

    res.json({
      status: 'assured',
      access: 'full',
      lastInitiatedAt: new Date().toISOString(),
    });
  } catch (error) {
    handleError(res, error, 'beginAgeAssurance');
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
