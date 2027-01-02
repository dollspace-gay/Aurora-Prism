/**
 * Timeline Service
 * Handles timeline feeds, author feeds, post threads, and feed generator consumption
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- XRPC responses have dynamic AT Protocol structures */

import type { Request, Response } from 'express';
import { storage } from '../../../storage';
import { db } from '../../../db';
import { posts, threadGates } from '../../../../shared/schema';
import { eq } from 'drizzle-orm';
import { requireAuthDid, getAuthenticatedDid } from '../utils/auth-helpers';
import { handleError } from '../utils/error-handler';
import { resolveActor } from '../utils/resolvers';
import { maybeAvatar, serializePosts } from '../utils/serializers';
import {
  getTimelineSchema,
  getAuthorFeedSchema,
  getPostThreadSchema,
  getPostThreadV2Schema,
  getPostThreadOtherV2Schema,
} from '../schemas/timeline-schemas';
import { getFeedSchema } from '../schemas/feed-generator-schemas';
import { contentFilter } from '../../content-filter';
import { feedAlgorithm } from '../../feed-algorithm';
import { feedGeneratorClient } from '../../feed-generator-client';
import { dataPlaneClient } from '../../../../data-plane/client';
import { osintIntelligence } from '../../osint-intelligence';

/**
 * Get authenticated user's timeline
 * GET /xrpc/app.bsky.feed.getTimeline
 */
export async function getTimeline(req: Request, res: Response): Promise<void> {
  try {
    const params = getTimelineSchema.parse(req.query);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    // Debug: Check user's follow count and their posts
    const [followCount, userPostCount] = await Promise.all([
      storage.getUserFollowingCount(userDid),
      storage.getUserPostCount(userDid),
    ]);

    console.log(
      `[TIMELINE_DEBUG] User ${userDid} is following ${followCount} accounts, has ${userPostCount} posts`
    );

    let timelinePosts;
    if (dataPlaneClient.isEnabled()) {
      try {
        const dpTimeline = await dataPlaneClient.getTimeline(userDid, {
          limit: params.limit,
          cursor: params.cursor,
        });
        if (Array.isArray(dpTimeline?.items)) {
          res.setHeader('x-aurora-data-plane', 'hit');
          const uris = dpTimeline.items.map((i) => i.postUri);
          const fetched = uris.length > 0 ? await storage.getPosts(uris) : [];
          const byUri = new Map(fetched.map((p) => [p.uri, p]));
          timelinePosts = uris
            .map((u) => byUri.get(u))
            .filter((p): p is NonNullable<typeof p> => Boolean(p));
        }
      } catch (dpErr) {
        console.warn(
          '[getTimeline] Data-Plane fallback to direct storage:',
          dpErr instanceof Error ? dpErr.message : dpErr
        );
      }
    }
    let posts =
      timelinePosts ??
      (await storage.getTimeline(userDid, params.limit, params.cursor));

    console.log(
      `[TIMELINE_DEBUG] Retrieved ${posts.length} posts for timeline`
    );

    const settings = await storage.getUserSettings(userDid);
    if (settings) {
      posts = contentFilter.filterPosts(posts, settings);
    }

    let algorithmParam = params.algorithm;
    if (!algorithmParam && settings?.feedPreferences) {
      const prefs = settings.feedPreferences as { algorithm?: string };
      algorithmParam = prefs.algorithm;
    }
    const algorithm = feedAlgorithm.parseAlgorithm(algorithmParam);
    const rankedPosts = await feedAlgorithm.applyAlgorithm(posts, algorithm);

    const oldestPost =
      posts.length > 0
        ? posts.reduce((oldest, post) =>
            post.createdAt < oldest.createdAt ? post : oldest
          )
        : null;

    // Serialize posts using the extracted utility function
    const serializedPosts = await serializePosts(rankedPosts, userDid, req);

    // Filter out any null entries (defensive - shouldn't happen with handle.invalid fallback)
    const validPosts = serializedPosts.filter((post: any) => post !== null);

    const nextCursor =
      oldestPost && posts.length >= params.limit
        ? `${oldestPost.createdAt.toISOString()}::${oldestPost.uri}`
        : undefined;

    // Ensure we always return a valid response structure
    const response = {
      ...(nextCursor ? { cursor: nextCursor } : {}),
      feed: validPosts.map((post: any) => ({ post })),
    };

    // Log the response structure for debugging
    console.log(
      `[TIMELINE_DEBUG] Sending response with ${response.feed.length} posts`
    );

    res.json(response);
  } catch (error) {
    handleError(res, error, 'getTimeline');
  }
}

/**
 * Get posts by a specific author
 * GET /xrpc/app.bsky.feed.getAuthorFeed
 */
export async function getAuthorFeed(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = getAuthorFeedSchema.parse(req.query);
    const authorDid = await resolveActor(res, params.actor);
    if (!authorDid) return;

    const viewerDid = await getAuthenticatedDid(req);

    // Profile and posts should be available from firehose events
    // Get the author's profile to check for pinned posts
    const author = await storage.getUser(authorDid);
    if (!author) {
      res.status(404).json({ error: 'Profile not found' });
      return;
    }

    if ((author as { active?: boolean }).active === false) {
      const status = (author as { status?: string | null }).status;
      const isTakedown = status === 'takendown' || status === 'suspended';
      res.status(400).json({
        error: isTakedown ? 'AccountTakedown' : 'AccountDeactivated',
        message: isTakedown
          ? 'Account has been suspended or taken down'
          : 'Account is deactivated',
      });
      return;
    }

    // Check for blocking relationships
    if (viewerDid) {
      const blocks = await storage.getBlocksBetweenUsers(viewerDid, [
        authorDid,
      ]);
      if (blocks.length > 0) {
        res.status(400).json({
          error: `Requester has blocked actor: ${authorDid}`,
          name: 'BlockedActor',
        });
        return;
      }

      const blockedBy = await storage.getBlocksBetweenUsers(authorDid, [
        viewerDid,
      ]);
      if (blockedBy.length > 0) {
        res.status(400).json({
          error: `Requester is blocked by actor: ${authorDid}`,
          name: 'BlockedByActor',
        });
        return;
      }
    }

    // Get feed items using Data-Plane when enabled, falling back to storage
    let dpFeedResult: {
      items: Array<{
        uri: string;
        postUri: string;
        cid: string;
        type: string;
      }>;
      cursor?: string;
    } | null = null;

    if (dataPlaneClient.isEnabled()) {
      try {
        const dpFilter =
          params.filter === 'posts_no_replies' ||
          params.filter === 'posts_with_media' ||
          params.filter === 'posts_with_replies'
            ? params.filter
            : 'posts_with_replies';
        const dpFeed = await dataPlaneClient.getAuthorFeed(authorDid, {
          filter: dpFilter,
          limit: params.limit,
          cursor: params.cursor,
        });
        if (Array.isArray(dpFeed?.items)) {
          res.setHeader('x-aurora-data-plane', 'hit');
          dpFeedResult = {
            items: dpFeed.items.map((item) => ({
              uri: item.uri,
              postUri: item.postUri,
              cid: item.post?.cid || '',
              type: item.type,
            })),
            cursor: dpFeed.cursor,
          };
        }
      } catch (dpErr) {
        console.warn(
          '[getAuthorFeed] Data-Plane fallback to direct storage:',
          dpErr instanceof Error ? dpErr.message : dpErr
        );
      }
    }

    const feedResult =
      dpFeedResult ??
      (await storage.getAuthorFeed(
        authorDid,
        params.limit,
        params.cursor,
        params.filter
      ));

    // Transform FeedItem[] to a workable structure
    interface TimelineItem {
      post: { uri: string; cid: string };
      repost?: { uri: string };
      authorPinned?: boolean;
    }

    let items: TimelineItem[] = feedResult.items.map((feedItem) => ({
      post: { uri: feedItem.postUri, cid: feedItem.cid },
      repost: feedItem.type === 'repost' ? { uri: feedItem.uri } : undefined,
    }));

    // Handle pinned posts
    if (params.includePins && author.pinnedPost && !params.cursor) {
      const pinnedPost = author.pinnedPost as { uri: string; cid: string };
      const pinnedItem: TimelineItem = {
        post: {
          uri: pinnedPost.uri,
          cid: pinnedPost.cid,
        },
        authorPinned: true,
      };

      // Remove any existing pinned post from the feed and add it to the top
      items = items.filter((item) => item.post.uri !== pinnedItem.post.uri);
      items.unshift(pinnedItem);
    }

    // Extract post URIs for hydration
    const postUris = items.map((item) => item.post.uri);

    // Fetch posts from storage for serialization
    const fetchedPosts = await storage.getPosts(postUris);

    // Fetch reposts and reposter profiles for reason construction
    const repostUris = items
      .filter((item) => item.repost)
      .map((item) => item.repost!.uri);

    const repostRecords = await Promise.all(
      repostUris.map((uri) => storage.getRepost(uri))
    );
    const repostsByUri = new Map(
      repostRecords.filter(Boolean).map((r) => [r!.uri, r!])
    );

    // Get all reposter DIDs for profile fetching
    const reposterDids = Array.from(repostsByUri.values()).map(
      (r) => r.userDid
    );
    const reposters = await Promise.all(
      reposterDids.map((did) => storage.getUser(did))
    );
    const repostersByDid = new Map(
      reposters.filter(Boolean).map((u) => [u!.did, u!])
    );

    // Apply content filtering if viewer is authenticated
    let filteredPosts = fetchedPosts;
    if (viewerDid) {
      const settings = await storage.getUserSettings(viewerDid);
      if (settings) {
        filteredPosts = contentFilter.filterPosts(fetchedPosts, settings);
      }
    }

    // Serialize posts using the extracted utility function
    const serializedPosts = await serializePosts(
      filteredPosts,
      viewerDid ?? undefined,
      req
    );
    const postsByUri = new Map(serializedPosts.map((p: any) => [p.uri, p]));

    // Build feed with reposts and pinned posts
    const feed = items
      .map((item) => {
        const post = postsByUri.get(item.post.uri);
        if (!post) return null;

        let reason: any = undefined;

        // Handle pinned post reason
        if (item.authorPinned) {
          reason = {
            $type: 'app.bsky.feed.defs#reasonPin',
          };
        }
        // Handle repost reason
        else if (item.repost) {
          const repost = repostsByUri.get(item.repost.uri);
          const reposter = repost ? repostersByDid.get(repost.userDid) : null;

          if (repost && reposter) {
            reason = {
              $type: 'app.bsky.feed.defs#reasonRepost',
              by: {
                $type: 'app.bsky.actor.defs#profileViewBasic',
                did: reposter.did,
                handle: reposter.handle,
                displayName: reposter.displayName || reposter.handle,
                ...maybeAvatar(reposter.avatarUrl, reposter.did, req),
              },
              indexedAt: repost.indexedAt.toISOString(),
            };
          }
        }

        return {
          post,
          ...(reason && { reason }),
        };
      })
      .filter(Boolean);

    res.json({
      cursor: feedResult.cursor,
      feed,
    });
  } catch (error) {
    handleError(res, error, 'getAuthorFeed');
  }
}

/**
 * Get a post thread
 * GET /xrpc/app.bsky.feed.getPostThread
 */
export async function getPostThread(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = getPostThreadSchema.parse(req.query);

    // Trigger thread context backfill in background (non-blocking)
    const { threadContextBackfillService } =
      await import('../../thread-context-backfill');
    threadContextBackfillService
      .backfillPostContext(params.uri)
      .catch((err) => {
        console.error('[THREAD_CONTEXT] Error backfilling context:', err);
      });

    // Trigger quote posts backfill in background (non-blocking)
    const { quotePostsBackfillService } =
      await import('../../quote-posts-backfill');
    quotePostsBackfillService.fetchQuotesForPost(params.uri).catch((err) => {
      console.error('[QUOTE_POSTS] Error backfilling quotes:', err);
    });

    const allThreadPosts = await storage.getPostThread(params.uri);

    if (allThreadPosts.length === 0) {
      res.status(404).json({ error: 'Post not found' });
      return;
    }

    const viewerDid = await getAuthenticatedDid(req);

    const rootPost = allThreadPosts[0];
    const rootUri = rootPost.rootUri || rootPost.uri;
    const [rootGate] = await db
      .select()
      .from(threadGates)
      .where(eq(threadGates.postUri, rootUri))
      .limit(1);
    const hiddenReplySet = new Set<string>(
      Array.isArray(rootGate?.hiddenReplies) ? rootGate.hiddenReplies : []
    );

    let replies = allThreadPosts
      .slice(1)
      .filter((r) => !r.violatesThreadGate && !hiddenReplySet.has(r.uri));

    if (viewerDid) {
      const settings = await storage.getUserSettings(viewerDid);
      if (settings) {
        replies = contentFilter.filterPosts(replies, settings);
      }
    }

    const postsToSerialize = [rootPost, ...replies];
    const serializedPosts = await serializePosts(
      postsToSerialize,
      viewerDid || undefined,
      req
    );
    const serializedPostsByUri = new Map(
      serializedPosts.map((p: any) => [p.uri, p])
    );

    const threadPost = serializedPostsByUri.get(rootPost.uri);
    if (!threadPost) {
      res
        .status(500)
        .json({ error: 'Failed to serialize root post of thread' });
      return;
    }

    const threadReplies = replies
      .map((reply) => serializedPostsByUri.get(reply.uri))
      .filter(Boolean) as any[];

    const threadView: any = {
      $type: 'app.bsky.feed.defs#threadViewPost',
      post: threadPost,
      replies: threadReplies.map((reply) => ({
        $type: 'app.bsky.feed.defs#threadViewPost',
        post: reply,
      })),
    };

    res.json({
      thread: threadView,
    });
  } catch (error) {
    handleError(res, error, 'getPostThread');
  }
}

/**
 * Get posts from a feed generator
 * GET /xrpc/app.bsky.feed.getFeed
 */
export async function getFeed(req: Request, res: Response): Promise<void> {
  try {
    const params = getFeedSchema.parse(req.query);

    // Get feed generator info
    let feedGen = await storage.getFeedGenerator(params.feed);
    if (!feedGen) {
      // Try to discover the feed from PDS
      console.log(
        `[XRPC] Feed generator not found in database, attempting discovery: ${params.feed}`
      );
      const { feedGeneratorDiscovery } =
        await import('../../feed-generator-discovery');
      const discovered = await feedGeneratorDiscovery.fetchFeedGeneratorByUri(
        params.feed
      );

      if (discovered) {
        // Index the discovered feed generator
        console.log(
          `[XRPC] Feed discovered, indexing: ${discovered.displayName}`
        );

        // Parse the URI to get the creator DID
        const parts = params.feed.split('/');
        const creatorDid = parts[2];

        // Ensure the creator user exists first
        const creator = await storage.getUser(creatorDid);
        if (!creator) {
          console.log(
            `[XRPC] Creator ${creatorDid} not found, creating placeholder`
          );
          await storage.createUser({
            did: creatorDid,
            handle: 'handle.invalid', // Will be updated by PDS fetcher
          });
        }

        // Process through event processor to index it
        const { eventProcessor } = await import('../../event-processor');
        await eventProcessor.processRecord(
          params.feed,
          discovered.cid,
          creatorDid,
          {
            $type: 'app.bsky.feed.generator',
            did: discovered.did,
            displayName: discovered.displayName,
            description: discovered.description,
            avatar: discovered.avatar,
            createdAt: discovered.createdAt,
          }
        );

        // Try fetching again after indexing
        feedGen = await storage.getFeedGenerator(params.feed);
      }

      if (!feedGen) {
        res.status(404).json({
          error: 'UnknownFeed',
          message: 'Feed generator not found',
        });
        return;
      }
    }

    console.log(
      `[XRPC] Getting feed from generator: ${feedGen.displayName} (${feedGen.did})`
    );

    // Get viewer DID for block filtering and proper serialization
    const viewerDid = await getAuthenticatedDid(req);

    // Built-in OSINT Watchlist FeedGenerator short-circuit (`osint-<slug>`)
    const osintSkeleton = await osintIntelligence.getWatchlistFeedSkeleton(
      params.feed,
      params.limit,
      params.cursor
    );
    if (osintSkeleton) {
      if (osintSkeleton.feed.length === 0) {
        res.json({
          feed: [],
          ...(osintSkeleton.cursor ? { cursor: osintSkeleton.cursor } : {}),
        });
        return;
      }
      const wlPostUris = osintSkeleton.feed.map((item) => item.post);
      const wlPosts = await storage.getPosts(wlPostUris);
      const wlSerialized = await serializePosts(
        wlPosts,
        viewerDid || undefined,
        req
      );
      const wlByUri = new Map(wlSerialized.map((p: any) => [p.uri, p]));
      const wlFeed = osintSkeleton.feed
        .map((item) => {
          const hydrated = wlByUri.get(item.post);
          return hydrated ? { post: hydrated } : null;
        })
        .filter(Boolean);
      res.json({
        feed: wlFeed,
        ...(osintSkeleton.cursor ? { cursor: osintSkeleton.cursor } : {}),
      });
      return;
    }

    // Call external feed generator service to get skeleton
    // Don't forward viewer's Authorization - it was issued for THIS AppView, not external services
    // Instead, let the client create a proper service token with feedGeneratorDid
    const { feed: hydratedFeed, cursor } = await feedGeneratorClient.getFeed(
      feedGen.did,
      {
        feed: params.feed,
        limit: params.limit,
        cursor: params.cursor,
        feedGeneratorDid: feedGen.did, // Pass DID for service token creation
      },
      {
        viewerDid: viewerDid || undefined,
      }
    );

    console.log(
      `[XRPC] Hydrated ${hydratedFeed.length} posts from feed generator`
    );

    if (hydratedFeed.length === 0) {
      res.json({ feed: [], cursor });
      return;
    }

    // Extract post URIs for batch fetching
    const postUris = hydratedFeed.map(({ post }) => post.uri);
    const posts = await storage.getPosts(postUris);

    // Use serializePosts utility for complete post objects
    const serializedPosts = await serializePosts(
      posts,
      viewerDid || undefined,
      req
    );

    // Create map for quick lookup
    const postsByUri = new Map(serializedPosts.map((p: any) => [p.uri, p]));

    // Build feed with reasons and optional feedContext/reqId
    const feed = hydratedFeed
      .map((item) => {
        const { post, reason } = item;
        // feedContext and reqId are optional extensions not in base type
        const feedContext = (item as any).feedContext;
        const reqId = (item as any).reqId;

        const serializedPost = postsByUri.get(post.uri);
        if (!serializedPost) return null;

        const feedView: any = { post: serializedPost };
        if (reason) feedView.reason = reason;
        if (feedContext) feedView.feedContext = feedContext;
        if (reqId) feedView.reqId = reqId;

        return feedView;
      })
      .filter(Boolean);

    res.json({ feed, cursor });
  } catch (error) {
    handleError(res, error, 'getFeed');
  }
}

/**
 * Get post thread (V2 - unspecced)
 * GET /xrpc/app.bsky.unspecced.getPostThreadV2
 *
 * IMPORTANT: This endpoint is experimental and marked as "unspecced" in the ATProto specification.
 * Per the official lexicon: "this endpoint is under development and WILL change without notice."
 *
 * Returns a flat array of thread items with depth indicators for building threaded UIs.
 * - depth 0: anchor post
 * - depth < 0: parent posts (ancestors)
 * - depth > 0: reply posts (descendants)
 */
export async function getPostThreadV2(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = getPostThreadV2Schema.parse(req.query);
    const viewerDid = await getAuthenticatedDid(req);

    // Get the anchor post
    const anchorPost = await storage.getPost(params.anchor);
    if (!anchorPost) {
      res.status(404).json({ error: 'Post not found' });
      return;
    }

    const threadItems: Array<{ post: any; depth: number }> = [];
    const depthLimit = Math.min(params.below || 6, 20);
    const includeAbove = params.above !== false;
    const branchingFactor = Math.min(params.branchingFactor || 10, 100);
    const sort = params.sort || 'oldest';

    // 1. Collect parent chain if above=true (depth will be negative)
    if (includeAbove && anchorPost.parentUri) {
      let currentUri: string | null = anchorPost.parentUri;
      let depth = -1;
      const parentChain: Array<{ post: any; depth: number }> = [];

      while (currentUri && depth >= -20) {
        const parent = await storage.getPost(currentUri);
        if (!parent) break;

        parentChain.unshift({ post: parent, depth });
        currentUri = parent.parentUri ?? null;
        depth--;
      }

      threadItems.push(...parentChain);
    }

    // 2. Add anchor post at depth 0
    threadItems.push({ post: anchorPost, depth: 0 });

    let hasOtherReplies = false;

    // 3. Collect replies below anchor (depth will be positive)
    const rootUri = anchorPost.rootUri || anchorPost.uri;
    const [rootGate] = await db
      .select()
      .from(threadGates)
      .where(eq(threadGates.postUri, rootUri))
      .limit(1);
    const hiddenReplySet = new Set<string>(
      Array.isArray(rootGate?.hiddenReplies) ? rootGate.hiddenReplies : []
    );

    if (depthLimit > 0) {
      // Get all posts in the thread
      const allThreadPosts = await db
        .select()
        .from(posts)
        .where(eq(posts.rootUri, rootUri));

      // Build parent-to-children map, excluding threadgate-violating or hidden replies
      const replyMap = new Map<string, any[]>();
      for (const post of allThreadPosts) {
        if (post.violatesThreadGate || hiddenReplySet.has(post.uri)) {
          hasOtherReplies = true;
          continue;
        }
        if (post.parentUri) {
          const siblings = replyMap.get(post.parentUri) || [];
          siblings.push(post);
          replyMap.set(post.parentUri, siblings);
        }
      }

      // Apply sorting to reply arrays
      const sortReplies = (replies: any[]) => {
        if (sort === 'newest') {
          return replies.sort(
            (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
          );
        }
        return replies.sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime()
        );
      };

      // Traverse reply tree with depth limits
      const collectReplies = (postUri: string, currentDepth: number) => {
        if (currentDepth >= depthLimit) return;

        const children = replyMap.get(postUri) || [];
        const sortedChildren = sortReplies([...children]);
        if (sortedChildren.length > branchingFactor) {
          hasOtherReplies = true;
        }
        const limitedChildren = sortedChildren.slice(0, branchingFactor);

        for (const child of limitedChildren) {
          threadItems.push({ post: child, depth: currentDepth + 1 });
          collectReplies(child.uri, currentDepth + 1);
        }
      };

      collectReplies(anchorPost.uri, 0);
    }

    // 4. Serialize all posts
    const allPosts = threadItems.map((item) => item.post);
    const serialized = await serializePosts(
      allPosts,
      viewerDid || undefined,
      req
    );

    const postsByUri = new Map(serialized.map((p: any) => [p.uri, p]));

    // 5. Build response thread items matching app.bsky.unspecced.getPostThreadV2#threadItem
    const thread = threadItems
      .map((item) => {
        const serializedPost = postsByUri.get(item.post.uri);
        if (!serializedPost) return null;

        return {
          uri: item.post.uri,
          depth: item.depth,
          value: {
            $type: 'app.bsky.unspecced.defs#threadItemPost',
            post: serializedPost,
            moreParents: false,
            moreReplies: 0,
            opThread: item.post.authorDid === anchorPost.authorDid,
            hiddenByThreadgate: false,
            mutedByViewer: false,
          },
        };
      })
      .filter(Boolean);

    res.json({
      thread,
      hasOtherReplies,
    });
  } catch (error) {
    handleError(res, error, 'getPostThreadV2');
  }
}

/**
 * Get other thread replies (V2 - unspecced)
 * GET /xrpc/app.bsky.unspecced.getPostThreadOtherV2
 */
export async function getPostThreadOtherV2(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = getPostThreadOtherV2Schema.parse(req.query);
    const viewerDid = await getAuthenticatedDid(req);

    const anchorPost = await storage.getPost(params.anchor);
    if (!anchorPost) {
      res.json({ thread: [] });
      return;
    }

    const rootUri = anchorPost.rootUri || anchorPost.uri;
    const [rootGate] = await db
      .select()
      .from(threadGates)
      .where(eq(threadGates.postUri, rootUri))
      .limit(1);
    const hiddenReplySet = new Set<string>(
      Array.isArray(rootGate?.hiddenReplies) ? rootGate.hiddenReplies : []
    );

    const allThreadPosts = await db
      .select()
      .from(posts)
      .where(eq(posts.rootUri, rootUri));

    const hiddenPosts = allThreadPosts.filter(
      (p) =>
        p.parentUri === anchorPost.uri &&
        (p.violatesThreadGate || hiddenReplySet.has(p.uri))
    );

    if (hiddenPosts.length === 0) {
      res.json({ thread: [] });
      return;
    }

    const serialized = await serializePosts(
      hiddenPosts,
      viewerDid || undefined,
      req
    );
    const postsByUri = new Map(serialized.map((p: any) => [p.uri, p]));

    const thread = hiddenPosts
      .map((item) => {
        const serializedPost = postsByUri.get(item.uri);
        if (!serializedPost) return null;
        return {
          uri: item.uri,
          depth: 1,
          value: {
            $type: 'app.bsky.unspecced.defs#threadItemPost',
            post: serializedPost,
            moreParents: false,
            moreReplies: 0,
            opThread: item.authorDid === anchorPost.authorDid,
            hiddenByThreadgate: true,
            mutedByViewer: false,
          },
        };
      })
      .filter(Boolean);

    res.json({ thread });
  } catch (error) {
    handleError(res, error, 'getPostThreadOtherV2');
  }
}

/**
 * Get feed skeleton
 * GET /xrpc/app.bsky.feed.getFeedSkeleton
 */
export async function getFeedSkeleton(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = getFeedSchema.parse(req.query);
    const viewerDid = await getAuthenticatedDid(req);

    const osintSkeleton = await osintIntelligence.getWatchlistFeedSkeleton(
      params.feed,
      params.limit,
      params.cursor
    );
    if (osintSkeleton) {
      res.json(osintSkeleton);
      return;
    }

    const feedGen = await storage.getFeedGenerator(params.feed);
    if (!feedGen) {
      res.status(404).json({
        error: 'UnknownFeed',
        message: 'Feed generator not found',
      });
      return;
    }

    const postsList = viewerDid
      ? await storage.getTimeline(viewerDid, params.limit, params.cursor)
      : await storage.getAuthorPosts(
          feedGen.creatorDid,
          params.limit,
          params.cursor
        );

    const oldest =
      postsList.length >= params.limit
        ? postsList[postsList.length - 1]
        : undefined;

    res.json({
      feed: postsList.map((p) => ({ post: p.uri })),
      ...(oldest
        ? { cursor: `${oldest.createdAt.toISOString()}::${oldest.uri}` }
        : {}),
    });
  } catch (error) {
    handleError(res, error, 'getFeedSkeleton');
  }
}
