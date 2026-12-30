/**
 * Search Service
 * Handles search for posts (v1 & v2), actors, typeahead, and starter packs (v1 & v2)
 */

import type { Request, Response } from 'express';
import { z } from 'zod';
import { storage } from '../../../storage';
import { pool } from '../../../db';
import {
  searchService,
  InvalidSearchCursorError,
  tokenizeMultilingualQuery,
} from '../../search';
import { passThroughSearchService } from '../../pass-through-search';
import { labelService } from '../../label';
import { getAuthenticatedDid } from '../utils/auth-helpers';
import { handleError } from '../utils/error-handler';
import { maybeAvatar, serializePostsEnhanced } from '../utils/serializers';
import { getProfiles } from '../utils/profile-builder';
import {
  searchActorsSchema,
  searchActorsTypeaheadSchema,
} from '../schemas/actor-schemas';
import { searchPostsSchema } from '../schemas/search-schemas';
import { searchStarterPacksSchema } from '../schemas/starter-pack-schemas';
import type { PostView, UserModel } from '../types';

function sanitizeHandle(handle?: string | null): string {
  if (
    !handle ||
    typeof handle !== 'string' ||
    handle.trim() === '' ||
    handle.startsWith('did:')
  ) {
    return 'handle.invalid';
  }
  return handle;
}

function asArray(val: unknown): string[] | undefined {
  if (val === undefined) return undefined;
  if (Array.isArray(val)) return val.map(String).filter(Boolean);
  if (typeof val === 'string' && val.trim() !== '') return [val.trim()];
  return undefined;
}

async function resolveIdentifierToDid(id: string): Promise<string> {
  if (id.startsWith('did:')) return id;
  const user = await storage.getUserByHandle(id.toLowerCase());
  if (user) return user.did;
  const { didResolver } = await import('../../did-resolver');
  const resolved = await didResolver.resolveHandle(id.toLowerCase());
  return resolved || id;
}

async function serializePosts(
  posts: Array<{
    authorDid: string;
    uri: string;
    cid: string;
    text: string;
    embed?: unknown;
    createdAt: Date;
    indexedAt: Date;
    parentUri?: string | null;
    rootUri?: string | null;
  }>,
  viewerDid?: string,
  req?: Request
): Promise<PostView[]> {
  return serializePostsEnhanced(posts, viewerDid, req) as Promise<PostView[]>;
}

/**
 * Search for posts
 * GET /xrpc/app.bsky.feed.searchPosts
 */
export async function searchPosts(req: Request, res: Response): Promise<void> {
  try {
    const params = searchPostsSchema.parse(req.query);

    if (!params.q.trim()) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'query string cannot be empty',
      });
      return;
    }

    const viewerDid = await getAuthenticatedDid(req);

    const { posts: localPosts, cursor: localCursor } =
      await searchService.searchPosts(
        params.q,
        {
          limit: params.limit,
          cursor: params.cursor,
          sort: params.sort || 'top',
          since: params.since,
          until: params.until,
          mentions: params.mentions,
          author: params.author,
          lang: params.lang,
          domain: params.domain,
          url: params.url,
          tag: params.tag,
        },
        viewerDid || undefined
      );

    const { posts: mergedPosts, cursor: mergedCursor } =
      await passThroughSearchService.augmentPostSearch(
        localPosts,
        localCursor,
        params.q,
        {
          limit: params.limit,
          cursor: params.cursor,
          sort: params.sort || 'top',
          since: params.since,
          until: params.until,
          mentions: params.mentions,
          author: params.author,
          lang: params.lang,
          domain: params.domain,
          url: params.url,
          tag: params.tag,
        },
        viewerDid || undefined
      );

    const serialized = await serializePosts(
      mergedPosts,
      viewerDid || undefined,
      req
    );

    res.json({
      posts: serialized,
      ...(mergedCursor ? { cursor: mergedCursor } : {}),
    });
  } catch (error) {
    handleError(res, error, 'searchPosts');
  }
}

/**
 * Search for posts V2
 * GET /xrpc/app.bsky.feed.searchPostsV2
 */
const searchPostsV2Schema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  query: z.string().optional(),
  sort: z.enum(['recent', 'top']).optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  allTime: z.coerce.boolean().optional(),
  hasMedia: z.coerce.boolean().optional(),
  hasVideo: z.coerce.boolean().optional(),
  replyParentUri: z.string().optional(),
  threadRootUri: z.string().optional(),
  excludeReplies: z.coerce.boolean().optional(),
  repliesOnly: z.coerce.boolean().optional(),
  following: z.coerce.boolean().optional(),
  queryLanguage: z.enum(['ja', 'zh', 'ko', 'th', 'ar']).optional(),
});

export async function searchPostsV2(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = searchPostsV2Schema.parse(req.query);
    if (params.excludeReplies && params.repliesOnly) {
      res.status(400).json({
        error: 'BadQueryString',
        message: 'excludeReplies and repliesOnly are mutually exclusive',
      });
      return;
    }

    const authors = asArray(req.query.authors);
    const mentions = asArray(req.query.mentions);
    const domains = asArray(req.query.domains);
    const urls = asArray(req.query.urls);
    const embeddedAtUris = asArray(req.query.embeddedAtUris);
    const hashtags = asArray(req.query.hashtags);
    const excludeAuthors = asArray(req.query.excludeAuthors);
    const languages = asArray(req.query.languages);

    const hasAnyFilter = Boolean(
      (params.query && params.query.trim()) ||
      authors?.length ||
      mentions?.length ||
      domains?.length ||
      urls?.length ||
      embeddedAtUris?.length ||
      hashtags?.length ||
      excludeAuthors?.length ||
      languages?.length ||
      params.since ||
      params.until ||
      params.hasMedia ||
      params.hasVideo ||
      params.replyParentUri ||
      params.threadRootUri ||
      params.excludeReplies ||
      params.repliesOnly ||
      params.following
    );

    if (!hasAnyFilter) {
      res.status(400).json({
        error: 'BadQueryString',
        message: 'A query or at least one filter is required',
      });
      return;
    }

    const viewerDid = await getAuthenticatedDid(req);

    const conditions: string[] = ['1=1'];
    const sqlParams: unknown[] = [];
    let idx = 1;
    const trimmedQuery = params.query?.trim() || '';
    const { isNonLatin, tokens: mlTokens } = tokenizeMultilingualQuery(
      trimmedQuery,
      params.queryLanguage
    );
    const tsConfig = isNonLatin ? 'simple' : 'english';
    const vectorExpr = isNonLatin
      ? `to_tsvector('simple', COALESCE(text, ''))`
      : `COALESCE(search_vector, to_tsvector('english', COALESCE(text, '')))`;

    if (trimmedQuery) {
      const qIdx = idx;
      sqlParams.push(trimmedQuery);
      idx++;

      if (isNonLatin && mlTokens.length > 0) {
        const effectiveTokens =
          mlTokens.filter((t) => t !== trimmedQuery).length > 0
            ? mlTokens.filter((t) => t !== trimmedQuery)
            : mlTokens;
        const tokenChecks: string[] = [];
        for (const tok of effectiveTokens) {
          tokenChecks.push(`text ILIKE $${idx}`);
          sqlParams.push(`%${tok}%`);
          idx++;
        }
        const minRequired = Math.max(1, Math.ceil(tokenChecks.length * 0.5));
        const sumExpr = tokenChecks
          .map((chk) => `(CASE WHEN ${chk} THEN 1 ELSE 0 END)`)
          .join(' + ');
        conditions.push(
          `(${vectorExpr} @@ plainto_tsquery('${tsConfig}', $${qIdx}) OR text ILIKE '%' || $${qIdx} || '%' OR (${sumExpr}) >= ${minRequired})`
        );
      } else {
        conditions.push(
          `(${vectorExpr} @@ plainto_tsquery('${tsConfig}', $${qIdx}) OR text ILIKE '%' || $${qIdx} || '%')`
        );
      }
    }

    if (authors && authors.length > 0) {
      const resolved = await Promise.all(authors.map(resolveIdentifierToDid));
      const placeholders = resolved.map((_, i) => `$${idx + i}`).join(', ');
      conditions.push(`author_did IN (${placeholders})`);
      sqlParams.push(...resolved);
      idx += resolved.length;
    }

    if (excludeAuthors && excludeAuthors.length > 0) {
      const resolved = await Promise.all(
        excludeAuthors.map(resolveIdentifierToDid)
      );
      const placeholders = resolved.map((_, i) => `$${idx + i}`).join(', ');
      conditions.push(`author_did NOT IN (${placeholders})`);
      sqlParams.push(...resolved);
      idx += resolved.length;
    }

    if (mentions && mentions.length > 0) {
      const mentionChecks = mentions.map(
        (_, i) => `(text ILIKE $${idx + i} OR embed::text ILIKE $${idx + i})`
      );
      conditions.push(`(${mentionChecks.join(' OR ')})`);
      sqlParams.push(...mentions.map((m) => `%${m}%`));
      idx += mentions.length;
    }

    if (domains && domains.length > 0) {
      const checks = domains.map((_, i) => `embed::text ILIKE $${idx + i}`);
      conditions.push(`(${checks.join(' OR ')})`);
      sqlParams.push(...domains.map((d) => `%${d}%`));
      idx += domains.length;
    }

    if (urls && urls.length > 0) {
      const checks = urls.map((_, i) => `embed::text ILIKE $${idx + i}`);
      conditions.push(`(${checks.join(' OR ')})`);
      sqlParams.push(...urls.map((u) => `%${u}%`));
      idx += urls.length;
    }

    if (embeddedAtUris && embeddedAtUris.length > 0) {
      const checks = embeddedAtUris.map(
        (_, i) => `embed::text ILIKE $${idx + i}`
      );
      conditions.push(`(${checks.join(' OR ')})`);
      sqlParams.push(...embeddedAtUris.map((u) => `%${u}%`));
      idx += embeddedAtUris.length;
    }

    if (hashtags && hashtags.length > 0) {
      const checks = hashtags.map(
        (_, i) =>
          `(COALESCE(tags, '[]'::jsonb) @> to_jsonb($${idx + i}::text) OR text ILIKE '%#' || $${idx + i} || '%')`
      );
      conditions.push(`(${checks.join(' OR ')})`);
      sqlParams.push(...hashtags.map((h) => h.replace(/^#/, '')));
      idx += hashtags.length;
    }

    if (languages && languages.length > 0) {
      const checks = languages.map(
        (_, i) => `COALESCE(langs, '[]'::jsonb) @> to_jsonb($${idx + i}::text)`
      );
      conditions.push(`(${checks.join(' OR ')})`);
      sqlParams.push(...languages);
      idx += languages.length;
    }

    if (params.since) {
      const ts = Date.parse(params.since);
      if (Number.isNaN(ts)) {
        throw new InvalidSearchCursorError('Invalid since timestamp');
      }
      conditions.push(`indexed_at >= $${idx}`);
      sqlParams.push(new Date(ts));
      idx++;
    }

    if (params.until) {
      const ts = Date.parse(params.until);
      if (Number.isNaN(ts)) {
        throw new InvalidSearchCursorError('Invalid until timestamp');
      }
      conditions.push(`indexed_at < $${idx}`);
      sqlParams.push(new Date(ts));
      idx++;
    }

    if (params.hasMedia) {
      conditions.push(
        `embed IS NOT NULL AND embed->>'$type' IN ('app.bsky.embed.images', 'app.bsky.embed.video', 'app.bsky.embed.gallery', 'app.bsky.embed.recordWithMedia')`
      );
    }

    if (params.hasVideo) {
      conditions.push(
        `embed IS NOT NULL AND (embed->>'$type' = 'app.bsky.embed.video' OR (embed->>'$type' = 'app.bsky.embed.recordWithMedia' AND embed->'media'->>'$type' = 'app.bsky.embed.video'))`
      );
    }

    if (params.replyParentUri) {
      conditions.push(`parent_uri = $${idx}`);
      sqlParams.push(params.replyParentUri);
      idx++;
    }

    if (params.threadRootUri) {
      conditions.push(`(root_uri = $${idx} OR uri = $${idx})`);
      sqlParams.push(params.threadRootUri);
      idx++;
    }

    if (params.excludeReplies) {
      conditions.push(`parent_uri IS NULL`);
    } else if (params.repliesOnly) {
      conditions.push(`parent_uri IS NOT NULL`);
    }

    if (params.following && viewerDid) {
      conditions.push(
        `author_did IN (SELECT following_did FROM follows WHERE follower_did = $${idx})`
      );
      sqlParams.push(viewerDid);
      idx++;
    }

    if (params.cursor) {
      const ts = Date.parse(params.cursor);
      if (Number.isNaN(ts)) {
        throw new InvalidSearchCursorError('Malformed cursor');
      }
      conditions.push(`created_at < $${idx}`);
      sqlParams.push(new Date(ts));
      idx++;
    }

    const whereSql = conditions.join(' AND ');
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM posts WHERE ${whereSql}`,
      sqlParams
    );
    const hitsTotal = Number(
      (countRes.rows[0] as { cnt?: number } | undefined)?.cnt || 0
    );

    sqlParams.push(params.limit + 1);
    const rowsRes = await pool.query(
      `SELECT
        uri, cid, author_did as "authorDid", text, embed,
        parent_uri as "parentUri", root_uri as "rootUri",
        created_at as "createdAt", indexed_at as "indexedAt"
      FROM posts
      WHERE ${whereSql}
      ORDER BY created_at DESC, uri DESC
      LIMIT $${idx}`,
      sqlParams
    );

    const rawRows = (
      rowsRes.rows as Array<{
        uri: string;
        cid: string;
        authorDid: string;
        text: string;
        embed?: unknown;
        parentUri?: string | null;
        rootUri?: string | null;
        createdAt: Date | string;
        indexedAt: Date | string;
      }>
    ).map((r) => ({
      ...r,
      createdAt:
        r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt),
      indexedAt:
        r.indexedAt instanceof Date ? r.indexedAt : new Date(r.indexedAt),
    }));

    const hasMore = rawRows.length > params.limit;
    const pageRows = hasMore ? rawRows.slice(0, params.limit) : rawRows;
    const nextCursor =
      hasMore && pageRows.length > 0
        ? pageRows[pageRows.length - 1].createdAt.toISOString()
        : undefined;

    const serialized = await serializePosts(
      pageRows,
      viewerDid || undefined,
      req
    );

    res.json({
      posts: serialized,
      hitsTotal,
      ...(nextCursor ? { cursor: nextCursor } : {}),
    });
  } catch (error) {
    handleError(res, error, 'searchPostsV2');
  }
}

/**
 * Search for actors (users)
 * GET /xrpc/app.bsky.actor.searchActors
 */
export async function searchActors(req: Request, res: Response): Promise<void> {
  try {
    const params = searchActorsSchema.parse(req.query);
    const term = (params.q || params.term)!;

    if (!term.trim()) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'query string cannot be empty',
      });
      return;
    }

    const viewerDid = await getAuthenticatedDid(req);

    const { actors: localActors, cursor: localCursor } =
      await searchService.searchActors(term, params.limit, params.cursor);

    const { actors: mergedActors, cursor: mergedCursor } =
      await passThroughSearchService.augmentActorSearch(
        localActors,
        localCursor,
        term,
        {
          limit: params.limit,
          cursor: params.cursor,
        },
        viewerDid || undefined
      );

    type ActorSearchResult = { did: string };
    const actorResults = mergedActors as ActorSearchResult[];
    const dids = actorResults.map((a) => a.did);
    const users = (await storage.getUsers(dids)) as UserModel[];
    const userMap = new Map(users.map((u) => [u.did, u]));

    const relationships = viewerDid
      ? await storage.getRelationships(viewerDid, dids)
      : new Map();

    const results = actorResults
      .map((a) => {
        const u = userMap.get(a.did);
        if (u && (u as unknown as { active?: boolean }).active === false) {
          return null;
        }

        if (!u) {
          return {
            $type: 'app.bsky.actor.defs#profileView',
            did: a.did,
            handle: 'handle.invalid',
            viewer: {
              muted: false,
              blockedBy: false,
            },
          };
        }

        const handle = sanitizeHandle(u.handle);
        const viewerState = viewerDid ? relationships.get(u.did) : null;
        const viewer: {
          muted: boolean;
          blockedBy: boolean;
          blocking?: string;
          following?: string;
          followedBy?: string;
        } = {
          muted: viewerState ? !!viewerState.muting : false,
          blockedBy: viewerState?.blockedBy || false,
        };
        if (viewerState?.blocking) viewer.blocking = viewerState.blocking;
        if (viewerState?.following) viewer.following = viewerState.following;
        if (viewerState?.followedBy) viewer.followedBy = viewerState.followedBy;

        return {
          $type: 'app.bsky.actor.defs#profileView',
          did: u.did,
          handle,
          ...(u.displayName ? { displayName: u.displayName } : {}),
          ...(u.description ? { description: u.description } : {}),
          ...maybeAvatar(u.avatarUrl, u.did, req),
          ...(u.indexedAt ? { indexedAt: u.indexedAt.toISOString() } : {}),
          viewer,
        };
      })
      .filter(Boolean);

    res.json({
      actors: results,
      ...(mergedCursor ? { cursor: mergedCursor } : {}),
    });
  } catch (error) {
    handleError(res, error, 'searchActors');
  }
}

/**
 * Search actors with typeahead
 * GET /xrpc/app.bsky.actor.searchActorsTypeahead
 */
export async function searchActorsTypeahead(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = searchActorsTypeaheadSchema.parse(req.query);
    const term = (params.q || params.term)!;

    if (!term.trim()) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'query string cannot be empty',
      });
      return;
    }

    const viewerDid = await getAuthenticatedDid(req);

    const results = await searchService.searchActorsTypeahead(
      term,
      params.limit
    );

    const dids = results.map((r) => r.did);
    const relationships = viewerDid
      ? await storage.getRelationships(viewerDid, dids)
      : new Map();

    const actors = results.map((actor) => {
      const handle = sanitizeHandle(actor.handle);
      const viewerState = viewerDid ? relationships.get(actor.did) : null;
      const viewer: {
        muted: boolean;
        blockedBy: boolean;
        blocking?: string;
        following?: string;
        followedBy?: string;
      } = {
        muted: viewerState ? !!viewerState.muting : false,
        blockedBy: viewerState?.blockedBy || false,
      };
      if (viewerState?.blocking) viewer.blocking = viewerState.blocking;
      if (viewerState?.following) viewer.following = viewerState.following;
      if (viewerState?.followedBy) viewer.followedBy = viewerState.followedBy;

      return {
        $type: 'app.bsky.actor.defs#profileViewBasic',
        did: actor.did,
        handle,
        ...(actor.displayName ? { displayName: actor.displayName } : {}),
        ...maybeAvatar(actor.avatarUrl, actor.did, req),
        viewer,
      };
    });

    res.json({ actors });
  } catch (error) {
    handleError(res, error, 'searchActorsTypeahead');
  }
}

async function hydrateStarterPackSearchViews(
  mergedPacks: Array<{
    uri: string;
    cid: string;
    creatorDid: string;
    name: string | null;
    description?: string | null;
    listUri?: string | null;
    feeds?: unknown;
    createdAt: Date;
    indexedAt?: Date;
  }>,
  req: Request,
  includeFullListView: boolean
) {
  if (mergedPacks.length === 0) return [];

  const creatorDids = [...new Set(mergedPacks.map((sp) => sp.creatorDid))];
  const creatorProfiles = await getProfiles(creatorDids, req);
  const profileMap = new Map(creatorProfiles.map((p) => [p.did, p]));

  const packUris = mergedPacks.map((sp) => sp.uri);
  const acceptedSources = (
    req as Request & { acceptedLabelerDids?: Set<string> }
  ).acceptedLabelerDids;
  const activeLabelsMap = await labelService.getActiveLabelsForSubjects(
    packUris,
    acceptedSources
  );

  return Promise.all(
    mergedPacks.map(async (sp) => {
      const detailedCreator = profileMap.get(sp.creatorDid);
      const creatorBasic = detailedCreator
        ? {
            $type: 'app.bsky.actor.defs#profileViewBasic',
            did: detailedCreator.did,
            handle: sanitizeHandle(detailedCreator.handle),
            ...(detailedCreator.displayName
              ? { displayName: detailedCreator.displayName }
              : {}),
            ...(detailedCreator.avatar
              ? { avatar: detailedCreator.avatar }
              : {}),
            ...(detailedCreator.viewer
              ? { viewer: detailedCreator.viewer }
              : {}),
            ...(Array.isArray(detailedCreator.labels)
              ? { labels: detailedCreator.labels }
              : {}),
          }
        : {
            $type: 'app.bsky.actor.defs#profileViewBasic',
            did: sp.creatorDid,
            handle: 'handle.invalid',
          };

      const rawFeeds = Array.isArray(sp.feeds) ? sp.feeds : [];
      const formattedFeeds = rawFeeds
        .map((f) =>
          typeof f === 'string'
            ? { uri: f }
            : f && typeof f === 'object' && 'uri' in f
              ? { uri: String((f as { uri: unknown }).uri) }
              : null
        )
        .filter((f): f is { uri: string } => f !== null);

      const createdAtIso =
        sp.createdAt instanceof Date
          ? sp.createdAt.toISOString()
          : new Date(sp.createdAt).toISOString();
      const indexedAtIso =
        sp.indexedAt instanceof Date
          ? sp.indexedAt.toISOString()
          : sp.indexedAt
            ? new Date(sp.indexedAt).toISOString()
            : createdAtIso;

      const record: Record<string, unknown> = {
        $type: 'app.bsky.graph.starterpack',
        name: sp.name || 'Starter Pack',
        list: sp.listUri || `at://${sp.creatorDid}/app.bsky.graph.list/default`,
        createdAt: createdAtIso,
        ...(sp.description ? { description: sp.description } : {}),
        ...(formattedFeeds.length > 0 ? { feeds: formattedFeeds } : {}),
      };

      const labels = (activeLabelsMap.get(sp.uri) || []).map((l) =>
        labelService.formatLabelView(l)
      );

      let listViewBasic: Record<string, unknown> | undefined;
      let listItemCount: number | undefined;
      if (sp.listUri) {
        const [list, items] = await Promise.all([
          storage.getList(sp.listUri),
          storage.getListItems(sp.listUri, 10000),
        ]);
        listItemCount = items.length;
        if (includeFullListView && list) {
          listViewBasic = {
            $type: 'app.bsky.graph.defs#listViewBasic',
            uri: list.uri,
            cid: list.cid,
            name: list.name,
            purpose: list.purpose,
            listItemCount,
            indexedAt: list.indexedAt.toISOString(),
          };
        }
      }

      return {
        $type: includeFullListView
          ? 'app.bsky.graph.defs#starterPackView'
          : 'app.bsky.graph.defs#starterPackViewBasic',
        uri: sp.uri,
        cid: sp.cid,
        record,
        creator: creatorBasic,
        ...(listViewBasic ? { list: listViewBasic } : {}),
        ...(listItemCount !== undefined ? { listItemCount } : {}),
        ...(includeFullListView ? { feeds: [], listItemsSample: [] } : {}),
        ...(labels.length > 0 ? { labels } : {}),
        indexedAt: indexedAtIso,
      };
    })
  );
}

/**
 * Search for starter packs (returns starterPackViewBasic[])
 * GET /xrpc/app.bsky.graph.searchStarterPacks
 */
export async function searchStarterPacks(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = searchStarterPacksSchema.parse(req.query);
    const viewerDid = await getAuthenticatedDid(req);

    const { starterPacks: localPacks, cursor: localCursor } =
      await storage.searchStarterPacksByName(
        params.q,
        params.limit,
        params.cursor
      );

    const { starterPacks: mergedPacks, cursor: mergedCursor } =
      await passThroughSearchService.augmentStarterPackSearch(
        localPacks,
        localCursor,
        params.q,
        {
          limit: params.limit,
          cursor: params.cursor,
        },
        viewerDid || undefined
      );

    const views = await hydrateStarterPackSearchViews(mergedPacks, req, false);

    res.json({
      starterPacks: views,
      ...(mergedCursor ? { cursor: mergedCursor } : {}),
    });
  } catch (error) {
    handleError(res, error, 'searchStarterPacks');
  }
}

/**
 * Search for starter packs V2 (returns starterPackView[] + hitsTotal)
 * GET /xrpc/app.bsky.graph.searchStarterPacksV2
 */
export async function searchStarterPacksV2(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = searchStarterPacksSchema.parse(req.query);
    const viewerDid = await getAuthenticatedDid(req);

    const { starterPacks: localPacks, cursor: localCursor } =
      await storage.searchStarterPacksByName(
        params.q,
        params.limit,
        params.cursor
      );

    const { starterPacks: mergedPacks, cursor: mergedCursor } =
      await passThroughSearchService.augmentStarterPackSearch(
        localPacks,
        localCursor,
        params.q,
        {
          limit: params.limit,
          cursor: params.cursor,
        },
        viewerDid || undefined
      );

    const views = await hydrateStarterPackSearchViews(mergedPacks, req, true);

    res.json({
      starterPacks: views,
      hitsTotal: views.length,
      ...(mergedCursor ? { cursor: mergedCursor } : {}),
    });
  } catch (error) {
    handleError(res, error, 'searchStarterPacksV2');
  }
}
