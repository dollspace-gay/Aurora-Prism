/**
 * Actor/Profile Service
 * Handles actor profile queries and suggestions
 */

import type { Request, Response } from 'express';
import { desc, eq } from 'drizzle-orm';
import { db } from '../../../db';
import { feedInteractions } from '@shared/schema';
import { storage } from '../../../storage';
import { requireAuthDid } from '../utils/auth-helpers';
import { handleError } from '../utils/error-handler';
import { resolveActor } from '../utils/resolvers';
import {
  getProfileSchema,
  getProfilesSchema,
  getSuggestionsSchema,
  getSuggestedFollowsByActorSchema,
  suggestedUsersUnspeccedSchema,
} from '../schemas';
import { getProfiles as buildProfiles } from '../utils/profile-builder';
import { onDemandBackfill } from '../../on-demand-backfill';

/**
 * Get a single actor profile
 * GET /xrpc/app.bsky.actor.getProfile
 */
export async function getProfile(req: Request, res: Response): Promise<void> {
  try {
    const params = getProfileSchema.parse(req.query);
    const actor = params.actor.trim();

    let isValidActorId = false;
    if (actor.length > 0 && actor.length <= 2048) {
      if (actor.startsWith('did:')) {
        isValidActorId =
          /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/i.test(actor) &&
          !actor.endsWith(':') &&
          !actor.endsWith('%');
      } else if (actor.length <= 253) {
        const labels = actor.split('.');
        isValidActorId =
          labels.length >= 2 &&
          /^[a-zA-Z]{2,63}$/.test(labels[labels.length - 1]) &&
          labels.every(
            (lbl) =>
              lbl.length >= 1 &&
              lbl.length <= 63 &&
              !lbl.startsWith('-') &&
              !lbl.endsWith('-') &&
              /^[a-zA-Z0-9-]+$/.test(lbl)
          );
      }
    }

    if (!isValidActorId) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Invalid actor identifier format',
      });
      return;
    }

    // Check if account exists locally and is inactive/takendown before building view
    const localUser = actor.startsWith('did:')
      ? await storage.getUser(actor)
      : await storage.getUserByHandle(actor.toLowerCase());

    if (localUser && (localUser as { active?: boolean }).active === false) {
      const status = (localUser as { status?: string | null }).status;
      const isTakedown = status === 'takendown' || status === 'suspended';
      res.status(400).json({
        error: isTakedown ? 'AccountTakedown' : 'AccountDeactivated',
        message: isTakedown
          ? 'Account has been suspended or taken down'
          : 'Account is deactivated',
      });
      return;
    }

    const profiles = await buildProfiles([params.actor], req);

    if (profiles.length === 0) {
      // Profile not found - trigger on-demand backfill from their PDS
      const actor = params.actor;

      // Check if it's a DID (not a handle)
      if (actor.startsWith('did:')) {
        console.log(
          `[ON_DEMAND] Profile ${actor} not found, triggering backfill...`
        );

        // Trigger backfill (non-blocking - don't wait for it)
        onDemandBackfill.backfillUser(actor).catch((error) => {
          console.error('[ON_DEMAND] Backfill failed for %s:', actor, error);
        });

        // Return 404 with a helpful message
        res.status(404).json({
          error: 'ProfileNotFound',
          message:
            'Profile not found. Attempting to fetch from their PDS - try again in a few seconds.',
        });
        return;
      }

      // For handles, we'd need to resolve to DID first
      res.status(404).json({ error: 'Profile not found' });
      return;
    }

    res.json(profiles[0]);
  } catch (error) {
    handleError(res, error, 'getProfile');
  }
}

/**
 * Get multiple actor profiles
 * GET /xrpc/app.bsky.actor.getProfiles
 */
export async function getProfiles(req: Request, res: Response): Promise<void> {
  try {
    // Handle the case where clients send 'actors[]' instead of 'actors'
    if (req.query['actors[]'] && !req.query.actors) {
      req.query.actors = req.query['actors[]'];
    }

    const params = getProfilesSchema.parse(req.query);

    // Use legacy API's _getProfiles helper for complex profile serialization
    const profiles = await buildProfiles(params.actors, req);

    res.json({ profiles });
  } catch (error) {
    handleError(res, error, 'getProfiles');
  }
}

async function rankCandidateDidsByInteractions(
  viewerDid: string,
  candidateDids: string[]
): Promise<string[]> {
  if (candidateDids.length <= 1) return candidateDids;

  const recent = await db
    .select({
      itemUri: feedInteractions.itemUri,
      event: feedInteractions.event,
    })
    .from(feedInteractions)
    .where(eq(feedInteractions.userDid, viewerDid))
    .orderBy(desc(feedInteractions.createdAt))
    .limit(200);

  if (recent.length === 0) return candidateDids;

  const authorScore = new Map<string, number>();
  for (const row of recent) {
    if (!row.itemUri.startsWith('at://')) continue;
    const authorDid = row.itemUri.slice(5).split('/')[0];
    if (!authorDid) continue;
    const prev = authorScore.get(authorDid) || 0;
    const ev = row.event;
    let delta = 0;
    if (ev.endsWith('#requestLess')) {
      delta = -10;
    } else if (
      ev.endsWith('#requestMore') ||
      ev.endsWith('#interactionLike') ||
      ev.endsWith('#interactionRepost') ||
      ev.endsWith('#interactionFollow') ||
      ev.endsWith('#clickthroughAuthor')
    ) {
      delta = 4;
    } else if (
      ev.endsWith('#clickthroughItem') ||
      ev.endsWith('#interactionQuote') ||
      ev.endsWith('#interactionReply')
    ) {
      delta = 2;
    }
    authorScore.set(authorDid, prev + delta);
  }

  return [...candidateDids].sort((a, b) => {
    const sa = authorScore.get(a) || 0;
    const sb = authorScore.get(b) || 0;
    return sb - sa;
  });
}

/**
 * Get suggested actors to follow
 * GET /xrpc/app.bsky.actor.getSuggestions
 */
export async function getSuggestions(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = getSuggestionsSchema.parse(req.query);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    // Get suggested users with pagination support
    const { users, cursor } = await storage.getSuggestedUsers(
      userDid,
      params.limit,
      params.cursor
    );

    // Re-rank candidate DIDs using viewer's sendInteractions feedback signals
    const userDids = await rankCandidateDidsByInteractions(
      userDid,
      users.map((u) => u.did)
    );

    // Use the full _getProfiles helper to build complete profileView objects
    const actors = await buildProfiles(userDids, req);

    // Build response with optional cursor and recId
    const response: {
      actors: Awaited<ReturnType<typeof buildProfiles>>;
      cursor?: string;
      recId?: number;
    } = {
      actors,
    };

    if (cursor) {
      response.cursor = cursor;
    }

    // Generate recId for recommendation tracking (snowflake-like ID)
    // Using timestamp + random component for uniqueness
    response.recId = Date.now() * 1000 + Math.floor(Math.random() * 1000);

    res.json(response);
  } catch (error) {
    handleError(res, error, 'getSuggestions');
  }
}

/**
 * Get suggested follows for a specific actor
 * GET /xrpc/app.bsky.graph.getSuggestedFollowsByActor
 */
export async function getSuggestedFollowsByActor(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = getSuggestedFollowsByActorSchema.parse(req.query);
    const actorDid = await resolveActor(res, params.actor);
    if (!actorDid) return;

    const suggestions = await storage.getSuggestedFollowsByActor(
      actorDid,
      params.limit
    );

    // Check if we have suggestions (not fallback)
    if (suggestions.length === 0) {
      res.json({
        suggestions: [],
        isFallback: true,
      });
      return;
    }

    // Build full profileView objects using _getProfiles helper
    const suggestionDids = suggestions.map((u) => u.did);
    const profiles = await buildProfiles(suggestionDids, req);

    // Generate recId for recommendation tracking (snowflake-like ID)
    // Using timestamp + random component for uniqueness
    const recId = Date.now() * 1000 + Math.floor(Math.random() * 1000);

    res.json({
      suggestions: profiles,
      isFallback: false,
      recId,
    });
  } catch (error) {
    handleError(res, error, 'getSuggestedFollowsByActor');
  }
}

/**
 * Get suggested users (unspecced)
 * GET /xrpc/app.bsky.unspecced.getSuggestedUsers
 *
 * IMPORTANT: This endpoint is experimental and marked as "unspecced" in the ATProto specification.
 * Returns a list of suggested users with complete profileView objects.
 */
export async function getSuggestedUsersUnspecced(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = suggestedUsersUnspeccedSchema.parse(req.query);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const { users } = await storage.getSuggestedUsers(
      userDid,
      params.limit * 2
    );

    const categoryLower = params.category?.trim().toLowerCase();
    const filteredUsers = categoryLower
      ? users.filter((u) =>
          `${u.displayName || ''} ${u.description || ''} ${u.handle || ''}`
            .toLowerCase()
            .includes(categoryLower)
        )
      : users;

    const rankedDids = await rankCandidateDidsByInteractions(
      userDid,
      (filteredUsers.length > 0 ? filteredUsers : users)
        .slice(0, params.limit)
        .map((u) => u.did)
    );

    const actors = await buildProfiles(rankedDids, req);

    res.json({ actors });
  } catch (error) {
    handleError(res, error, 'getSuggestedUsersUnspecced');
  }
}
