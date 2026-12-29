/**
 * Bookmark Service
 * Implements official Bluesky AppView private bookmark endpoints:
 * - POST /xrpc/app.bsky.bookmark.createBookmark
 * - POST /xrpc/app.bsky.bookmark.deleteBookmark
 * - GET  /xrpc/app.bsky.bookmark.getBookmarks
 */

import type { Request, Response } from 'express';
import { z } from 'zod';
import { storage } from '../../../storage';
import { requireAuthDid } from '../utils/auth-helpers';
import { handleError } from '../utils/error-handler';
import { serializePosts } from '../utils/serializers';
import { optimizedHydrator } from '../../hydration/index';

const FALLBACK_CID =
  'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

const createBookmarkSchema = z.object({
  uri: z.string().regex(/^at:\/\//, 'Must be a valid AT-URI'),
  cid: z.string().min(1),
});

const deleteBookmarkSchema = z.object({
  uri: z.string().regex(/^at:\/\//, 'Must be a valid AT-URI'),
});

const getBookmarksSchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(50),
  cursor: z.string().optional(),
});

function isSupportedPostUri(uri: string): boolean {
  const parts = uri.replace(/^at:\/\//, '').split('/');
  return parts.length >= 3 && parts[1] === 'app.bsky.feed.post';
}

/**
 * Create a private bookmark
 * POST /xrpc/app.bsky.bookmark.createBookmark
 */
export async function createBookmark(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = createBookmarkSchema.parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    if (!isSupportedPostUri(params.uri)) {
      res.status(400).json({
        error: 'UnsupportedCollection',
        message: 'Only app.bsky.feed.post records can be bookmarked',
      });
      return;
    }

    const rkey = Buffer.from(params.uri).toString('base64url').slice(0, 64);
    const bookmarkUri = `at://${userDid}/app.bsky.bookmark/${rkey}`;

    const created = await storage.createBookmark({
      uri: bookmarkUri,
      userDid,
      postUri: params.uri,
      createdAt: new Date(),
    });

    if (created) {
      await storage.incrementPostAggregation(params.uri, 'bookmarkCount', 1);
    }

    await storage.createPostViewerState({
      postUri: params.uri,
      viewerDid: userDid,
      bookmarked: true,
    });
    await optimizedHydrator.invalidatePost(params.uri, userDid);

    res.status(200).json({});
  } catch (error) {
    handleError(res, error, 'createBookmark');
  }
}

/**
 * Delete a private bookmark
 * POST /xrpc/app.bsky.bookmark.deleteBookmark
 */
export async function deleteBookmark(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = deleteBookmarkSchema.parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    if (!isSupportedPostUri(params.uri)) {
      res.status(400).json({
        error: 'UnsupportedCollection',
        message: 'Only app.bsky.feed.post records can be bookmarked',
      });
      return;
    }

    const deleted = await storage.deleteBookmarkByPost(userDid, params.uri);
    if (deleted) {
      await storage.incrementPostAggregation(params.uri, 'bookmarkCount', -1);
    }

    await storage.updatePostViewerState(params.uri, userDid, {
      bookmarked: false,
      updatedAt: new Date(),
    });
    await optimizedHydrator.invalidatePost(params.uri, userDid);

    res.status(200).json({});
  } catch (error) {
    handleError(res, error, 'deleteBookmark');
  }
}

/**
 * Get user's bookmarks
 * GET /xrpc/app.bsky.bookmark.getBookmarks
 */
export async function getBookmarks(req: Request, res: Response): Promise<void> {
  try {
    const params = getBookmarksSchema.parse(req.query);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const { bookmarks, cursor } = await storage.getBookmarks(
      userDid,
      params.limit,
      params.cursor
    );

    if (bookmarks.length === 0) {
      res.json({
        ...(cursor ? { cursor } : {}),
        bookmarks: [],
      });
      return;
    }

    const postUris = bookmarks.map((b) => b.postUri);
    const posts = await storage.getPosts(postUris);
    const rawPostByUri = new Map(posts.map((p) => [p.uri, p]));

    const serialized = (await serializePosts(posts, userDid, req)) as Array<
      Record<string, unknown>
    >;
    const serializedByUri = new Map(
      serialized.map((p) => [p.uri as string, p])
    );

    const bookmarkViews = bookmarks.map((bm) => {
      const rawPost = rawPostByUri.get(bm.postUri);
      const hydrated = serializedByUri.get(bm.postUri);

      return {
        $type: 'app.bsky.bookmark.defs#bookmarkView',
        subject: {
          uri: bm.postUri,
          cid: rawPost?.cid || FALLBACK_CID,
        },
        createdAt: bm.createdAt.toISOString(),
        item: hydrated
          ? {
              $type: 'app.bsky.feed.defs#postView',
              ...hydrated,
            }
          : {
              $type: 'app.bsky.feed.defs#notFoundPost',
              uri: bm.postUri,
              notFound: true,
            },
      };
    });

    res.json({
      ...(cursor ? { cursor } : {}),
      bookmarks: bookmarkViews,
    });
  } catch (error) {
    handleError(res, error, 'getBookmarks');
  }
}
