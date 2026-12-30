import { Router } from 'express';
import { db } from '../../../server/db';
import { storage } from '../../../server/storage';
import { posts, postAggregations, users } from '../../../shared/schema';
import { eq, inArray } from 'drizzle-orm';
import type {
  GetAuthorFeedRequest,
  GetTimelineRequest,
  GetPostThreadRequest,
  GetPostRequest,
  GetPostsRequest,
  FeedItemRecord,
  PostRecord,
  PaginatedResponse,
} from '../types';

const router = Router();

function toPostRecord(
  p: typeof posts.$inferSelect,
  agg?: typeof postAggregations.$inferSelect | null
): PostRecord {
  return {
    uri: p.uri,
    cid: p.cid,
    authorDid: p.authorDid,
    text: p.text,
    parentUri: p.parentUri || undefined,
    rootUri: p.rootUri || undefined,
    embed: (p.embed as Record<string, unknown> | null) || undefined,
    facets: (p.facets as Array<Record<string, unknown>> | null) || undefined,
    likeCount: agg?.likeCount ?? 0,
    repostCount: agg?.repostCount ?? 0,
    replyCount: agg?.replyCount ?? 0,
    quoteCount: agg?.quoteCount ?? 0,
    indexedAt: p.indexedAt.toISOString(),
    createdAt: p.createdAt.toISOString(),
  };
}

/**
 * Get author's feed (posts and reposts)
 */
router.post('/getAuthorFeed', async (req, res) => {
  try {
    const {
      actor,
      filter = 'posts_with_replies',
      limit = 50,
      cursor,
    } = req.body as GetAuthorFeedRequest;

    if (!actor) {
      return res.status(400).json({ error: 'actor is required' });
    }

    const actualLimit = Math.min(limit, 100);

    // Resolve actor to DID
    const isDID = actor.startsWith('did:');
    const user = isDID
      ? await db.query.users.findFirst({ where: eq(users.did, actor) })
      : await db.query.users.findFirst({ where: eq(users.handle, actor) });

    if (!user) {
      return res.status(404).json({ error: 'Actor not found' });
    }

    const feedResult = await storage.getAuthorFeed(
      user.did,
      actualLimit,
      cursor,
      filter
    );

    const postUris = feedResult.items.map((item) => item.postUri);
    const postsData =
      postUris.length > 0
        ? await db
            .select()
            .from(posts)
            .leftJoin(postAggregations, eq(posts.uri, postAggregations.postUri))
            .where(inArray(posts.uri, postUris))
        : [];

    const postsMap = new Map(
      postsData.map((p) => [
        p.posts.uri,
        toPostRecord(p.posts, p.post_aggregations),
      ])
    );

    const feedItemRecords: FeedItemRecord[] = feedResult.items
      .filter((item) => postsMap.has(item.postUri))
      .map((item) => ({
        uri: item.uri,
        postUri: item.postUri,
        originatorDid: item.originatorDid,
        type: (item.type === 'repost' ? 'repost' : 'post') as 'post' | 'repost',
        sortAt: item.sortAt.toISOString(),
        post: postsMap.get(item.postUri)!,
        repostUri: item.type === 'repost' ? item.uri : undefined,
      }));

    const response: PaginatedResponse<FeedItemRecord> = {
      items: feedItemRecords,
      cursor: feedResult.cursor,
    };

    res.json(response);
  } catch (error) {
    console.error('[DATA_PLANE] Error in getAuthorFeed:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Get timeline (following feed + viewer's own posts, respecting blocks/mutes/takedowns)
 */
router.post('/getTimeline', async (req, res) => {
  try {
    const { actor, limit = 50, cursor } = req.body as GetTimelineRequest;

    if (!actor) {
      return res.status(400).json({ error: 'actor is required' });
    }

    const actualLimit = Math.min(limit, 100);

    // Resolve actor to DID
    const isDID = actor.startsWith('did:');
    const user = isDID
      ? await db.query.users.findFirst({ where: eq(users.did, actor) })
      : await db.query.users.findFirst({ where: eq(users.handle, actor) });

    if (!user) {
      return res.status(404).json({ error: 'Actor not found' });
    }

    const timelinePosts = await storage.getTimeline(
      user.did,
      actualLimit,
      cursor
    );

    const postUris = timelinePosts.map((p) => p.uri);
    const aggs =
      postUris.length > 0
        ? await db
            .select()
            .from(postAggregations)
            .where(inArray(postAggregations.postUri, postUris))
        : [];
    const aggMap = new Map(aggs.map((a) => [a.postUri, a]));

    const feedItemRecords: FeedItemRecord[] = timelinePosts.map((p) => ({
      uri: p.uri,
      postUri: p.uri,
      originatorDid: p.authorDid,
      type: 'post',
      sortAt: p.createdAt.toISOString(),
      post: toPostRecord(p, aggMap.get(p.uri)),
    }));

    const oldest =
      timelinePosts.length >= actualLimit && timelinePosts.length > 0
        ? timelinePosts[timelinePosts.length - 1]
        : null;

    const response: PaginatedResponse<FeedItemRecord> = {
      items: feedItemRecords,
      cursor: oldest
        ? `${oldest.createdAt.toISOString()}::${oldest.uri}`
        : undefined,
    };

    res.json(response);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'CursorValidationError' ||
        error.message.includes('Malformed cursor'))
    ) {
      return res.status(400).json({ error: error.message });
    }
    console.error('[DATA_PLANE] Error in getTimeline:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Get post thread
 */
router.post('/getPostThread', async (req, res) => {
  try {
    const {
      uri,
      depth = 6,
      parentHeight = 80,
      viewerDid,
    } = req.body as GetPostThreadRequest;

    if (!uri) {
      return res.status(400).json({ error: 'uri is required' });
    }

    // Use thread assembler to build the full thread tree
    const { threadAssembler } = await import('../services/thread-assembler');

    const thread = await threadAssembler.assembleThread({
      uri,
      depth,
      parentHeight,
      viewerDid,
    });

    if (!thread) {
      return res.status(404).json({ error: 'Thread not found' });
    }

    res.json(thread);
  } catch (error) {
    console.error('[DATA_PLANE] Error in getPostThread:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Get single post
 */
router.post('/getPost', async (req, res) => {
  try {
    const { uri } = req.body as GetPostRequest;

    if (!uri) {
      return res.status(400).json({ error: 'uri is required' });
    }

    const result = await db
      .select()
      .from(posts)
      .leftJoin(postAggregations, eq(posts.uri, postAggregations.postUri))
      .where(eq(posts.uri, uri))
      .limit(1);

    if (result.length === 0) {
      return res.status(404).json({ error: 'Post not found' });
    }

    const p = result[0];
    res.json(toPostRecord(p.posts, p.post_aggregations));
  } catch (error) {
    console.error('[DATA_PLANE] Error in getPost:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Get multiple posts in batch
 */
router.post('/getPosts', async (req, res) => {
  try {
    const { uris } = req.body as GetPostsRequest;

    if (!uris || !Array.isArray(uris) || uris.length === 0) {
      return res.status(400).json({ error: 'uris array is required' });
    }

    const result = await db
      .select()
      .from(posts)
      .leftJoin(postAggregations, eq(posts.uri, postAggregations.postUri))
      .where(inArray(posts.uri, uris));

    const postRecords: PostRecord[] = result.map((p) =>
      toPostRecord(p.posts, p.post_aggregations)
    );

    res.json({ posts: postRecords });
  } catch (error) {
    console.error('[DATA_PLANE] Error in getPosts:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export { router as feedRoutes };
