import { pool, db } from '../db';
import { users } from '../../shared/schema';
import { ilike, sql } from 'drizzle-orm';
import { storage } from '../storage';
import { contentFilter } from './content-filter';

export class InvalidSearchCursorError extends Error {
  constructor(message = 'Malformed pagination cursor') {
    super(message);
    this.name = 'InvalidSearchCursorError';
  }
}

export interface PostSearchResult {
  uri: string;
  cid: string;
  authorDid: string;
  text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Post embeds have dynamic structure from AT Protocol
  embed: any;
  parentUri: string | null;
  rootUri: string | null;
  createdAt: Date;
  indexedAt: Date;
  searchVector: string | null;
  rank: number;
}

export interface ActorSearchResult {
  did: string;
  handle: string;
  displayName: string | null;
  avatarUrl: string | null;
  description: string | null;
  rank: number;
}

function parseValidDate(value: string, label: string): Date {
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) {
    throw new InvalidSearchCursorError(`Invalid ${label} timestamp`);
  }
  return new Date(ts);
}

function parseValidNumberCursor(cursor: string): number {
  const num = Number(cursor);
  if (!Number.isFinite(num)) {
    throw new InvalidSearchCursorError('Malformed pagination cursor');
  }
  return num;
}

class SearchService {
  private pgTrgmSupported: boolean | null = null;

  /**
   * Search for posts using full-text search with PostgreSQL
   */
  async searchPosts(
    query: string,
    options: {
      limit?: number;
      cursor?: string;
      sort?: 'top' | 'latest';
      since?: string;
      until?: string;
      mentions?: string;
      author?: string;
      lang?: string;
      domain?: string;
      url?: string;
      tag?: string[];
    },
    userDid?: string
  ): Promise<{ posts: PostSearchResult[]; cursor?: string }> {
    const trimmedQuery = query.trim();
    const {
      limit = 25,
      cursor,
      sort = 'top',
      since,
      until,
      mentions,
      author,
      lang,
      domain,
      url,
      tag,
    } = options;

    if (!trimmedQuery) {
      return { posts: [] };
    }

    const vectorExpr = `COALESCE(search_vector, to_tsvector('english', COALESCE(text, '')))`;

    // Build WHERE conditions
    const conditions: string[] = [
      `(${vectorExpr} @@ plainto_tsquery('english', $1) OR text ILIKE '%' || $1 || '%')`,
    ];
    const params: (string | Date | number)[] = [trimmedQuery];
    let paramIndex = 2;

    if (since) {
      conditions.push(`created_at >= $${paramIndex}`);
      params.push(parseValidDate(since, 'since'));
      paramIndex++;
    }
    if (until) {
      conditions.push(`created_at <= $${paramIndex}`);
      params.push(parseValidDate(until, 'until'));
      paramIndex++;
    }

    if (author) {
      conditions.push(`author_did = $${paramIndex}`);
      params.push(author);
      paramIndex++;
    }

    if (mentions) {
      conditions.push(
        `(text ILIKE $${paramIndex} OR embed::text ILIKE $${paramIndex})`
      );
      params.push(`%${mentions}%`);
      paramIndex++;
    }

    // langs is stored as jsonb in shared/schema.ts
    if (lang) {
      conditions.push(
        `COALESCE(langs, '[]'::jsonb) @> to_jsonb($${paramIndex}::text)`
      );
      params.push(lang);
      paramIndex++;
    }

    if (domain) {
      conditions.push(`embed::text ILIKE $${paramIndex}`);
      params.push(`%${domain}%`);
      paramIndex++;
    }

    if (url) {
      conditions.push(`embed::text ILIKE $${paramIndex}`);
      params.push(`%${url}%`);
      paramIndex++;
    }

    // tags is stored as jsonb array in shared/schema.ts
    if (tag && tag.length > 0) {
      const tagChecks = tag.map(
        (_, i) =>
          `COALESCE(tags, '[]'::jsonb) @> to_jsonb($${paramIndex + i}::text)`
      );
      conditions.push(`(${tagChecks.join(' OR ')})`);
      params.push(...tag);
      paramIndex += tag.length;
    }

    let orderBy: string;
    let cursorCondition: string | null = null;
    const rankExpr = `GREATEST(ts_rank(${vectorExpr}, plainto_tsquery('english', $1)), 0.0001)`;

    if (sort === 'latest') {
      orderBy = 'ORDER BY created_at DESC, uri DESC';
      if (cursor) {
        cursorCondition = `created_at < $${paramIndex}`;
        params.push(parseValidDate(cursor, 'cursor'));
        paramIndex++;
      }
    } else {
      orderBy = `ORDER BY ${rankExpr} DESC, created_at DESC`;
      if (cursor) {
        cursorCondition = `${rankExpr} < $${paramIndex}`;
        params.push(parseValidNumberCursor(cursor));
        paramIndex++;
      }
    }

    if (cursorCondition) {
      conditions.push(cursorCondition);
    }

    const sqlQuery = `
      SELECT
        uri,
        cid,
        author_did as "authorDid",
        text,
        embed,
        parent_uri as "parentUri",
        root_uri as "rootUri",
        created_at as "createdAt",
        indexed_at as "indexedAt",
        ${sort === 'top' ? `${rankExpr} as rank` : `EXTRACT(EPOCH FROM created_at) as rank`}
      FROM posts
      WHERE ${conditions.join(' AND ')}
      ${orderBy}
      LIMIT $${paramIndex}
    `;
    params.push(limit + 1);

    const queryResult = await pool.query(sqlQuery, params);
    const rows = (
      queryResult.rows as (PostSearchResult & { rank: number })[]
    ).map((row) => ({
      ...row,
      createdAt:
        row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
      indexedAt:
        row.indexedAt instanceof Date ? row.indexedAt : new Date(row.indexedAt),
    }));

    let filteredResults = rows;
    if (userDid) {
      const settings = await storage.getUserSettings(userDid);
      if (settings) {
        filteredResults = rows.filter((post) => {
          const filterResult = contentFilter.wouldFilter(
            post as unknown as Parameters<typeof contentFilter.wouldFilter>[0],
            settings
          );
          return !filterResult.filtered;
        });
      }
    }

    const hasMore = filteredResults.length > limit;
    const postsToReturn = filteredResults.slice(0, limit);
    const nextCursor =
      hasMore && postsToReturn.length > 0
        ? sort === 'latest'
          ? postsToReturn[postsToReturn.length - 1].createdAt.toISOString()
          : postsToReturn[postsToReturn.length - 1].rank.toString()
        : undefined;

    return {
      posts: postsToReturn,
      cursor: nextCursor,
    };
  }

  /**
   * Search for actors (users) using pg_trgm + full-text search, with automatic fallback when pg_trgm is unavailable
   */
  async searchActors(
    query: string,
    limit = 25,
    cursor?: string
  ): Promise<{ actors: ActorSearchResult[]; cursor?: string }> {
    const trimmedQuery = query.trim();

    if (!trimmedQuery) {
      return { actors: [] };
    }

    const numericCursor =
      cursor !== undefined ? parseValidNumberCursor(cursor) : undefined;

    if (this.pgTrgmSupported !== false) {
      try {
        const cursorCondition =
          numericCursor !== undefined
            ? sql`AND (
                GREATEST(
                  similarity(handle, ${trimmedQuery}),
                  ts_rank(
                    COALESCE(search_vector, to_tsvector('simple', COALESCE(handle, '') || ' ' || COALESCE(display_name, '') || ' ' || COALESCE(description, ''))),
                    plainto_tsquery('simple', ${trimmedQuery})
                  )
                ) < ${numericCursor}
              )`
            : sql``;

        const results = await db.execute(sql`
          SELECT
            did,
            handle,
            display_name as "displayName",
            avatar_url as "avatarUrl",
            description,
            GREATEST(
              similarity(handle, ${trimmedQuery}),
              ts_rank(
                COALESCE(search_vector, to_tsvector('simple', COALESCE(handle, '') || ' ' || COALESCE(display_name, '') || ' ' || COALESCE(description, ''))),
                plainto_tsquery('simple', ${trimmedQuery})
              )
            ) as rank
          FROM users
          WHERE
            handle % ${trimmedQuery}
            OR handle ILIKE ${'%' + trimmedQuery + '%'}
            OR display_name ILIKE ${'%' + trimmedQuery + '%'}
            OR COALESCE(search_vector, to_tsvector('simple', COALESCE(handle, '') || ' ' || COALESCE(display_name, '') || ' ' || COALESCE(description, ''))) @@ plainto_tsquery('simple', ${trimmedQuery})
            ${cursorCondition}
          ORDER BY rank DESC, did ASC
          LIMIT ${limit + 1}
        `);

        this.pgTrgmSupported = true;
        const rows = results.rows as unknown as (ActorSearchResult & {
          rank: number;
        })[];
        const hasMore = rows.length > limit;
        const actorsToReturn = rows.slice(0, limit);
        const nextCursor =
          hasMore && actorsToReturn.length > 0
            ? actorsToReturn[actorsToReturn.length - 1].rank.toString()
            : undefined;

        return {
          actors: actorsToReturn,
          cursor: nextCursor,
        };
      } catch (err) {
        const code = (err as { code?: string })?.code;
        const msg = err instanceof Error ? err.message : String(err);
        if (
          code === '42883' ||
          msg.includes('similarity') ||
          msg.includes('operator does not exist')
        ) {
          this.pgTrgmSupported = false;
        } else {
          throw err;
        }
      }
    }

    // Fallback search without pg_trgm
    const escapedLike =
      '%' + trimmedQuery.toLowerCase().replace(/[%_\\]/g, '\\$&') + '%';
    const prefixLike =
      trimmedQuery.toLowerCase().replace(/[%_\\]/g, '\\$&') + '%';
    const rankSql = sql`GREATEST(
      CASE
        WHEN LOWER(handle) = LOWER(${trimmedQuery}) THEN 1.0
        WHEN LOWER(handle) LIKE ${prefixLike} THEN 0.85
        WHEN LOWER(COALESCE(display_name, '')) LIKE ${prefixLike} THEN 0.75
        WHEN LOWER(handle) LIKE ${escapedLike} THEN 0.6
        WHEN LOWER(COALESCE(display_name, '')) LIKE ${escapedLike} THEN 0.5
        ELSE 0.1
      END,
      ts_rank(
        COALESCE(search_vector, to_tsvector('simple', COALESCE(handle, '') || ' ' || COALESCE(display_name, '') || ' ' || COALESCE(description, ''))),
        plainto_tsquery('simple', ${trimmedQuery})
      )
    )`;

    const fallbackCursorCond =
      numericCursor !== undefined
        ? sql`AND (${rankSql}) < ${numericCursor}`
        : sql``;

    const results = await db.execute(sql`
      SELECT
        did,
        handle,
        display_name as "displayName",
        avatar_url as "avatarUrl",
        description,
        ${rankSql} as rank
      FROM users
      WHERE (
        LOWER(handle) LIKE ${escapedLike}
        OR LOWER(COALESCE(display_name, '')) LIKE ${escapedLike}
        OR LOWER(COALESCE(description, '')) LIKE ${escapedLike}
        OR COALESCE(search_vector, to_tsvector('simple', COALESCE(handle, '') || ' ' || COALESCE(display_name, '') || ' ' || COALESCE(description, ''))) @@ plainto_tsquery('simple', ${trimmedQuery})
      )
      ${fallbackCursorCond}
      ORDER BY rank DESC, did ASC
      LIMIT ${limit + 1}
    `);

    const rows = results.rows as unknown as (ActorSearchResult & {
      rank: number;
    })[];
    const hasMore = rows.length > limit;
    const actorsToReturn = rows.slice(0, limit);
    const nextCursor =
      hasMore && actorsToReturn.length > 0
        ? actorsToReturn[actorsToReturn.length - 1].rank.toString()
        : undefined;

    return {
      actors: actorsToReturn,
      cursor: nextCursor,
    };
  }

  /**
   * Typeahead search for actors (prefix matching on handle)
   */
  async searchActorsTypeahead(
    query: string,
    limit = 10
  ): Promise<ActorSearchResult[]> {
    const sanitizedQuery = query
      .trim()
      .toLowerCase()
      .replace(/[%_\\]/g, '\\$&');

    if (!sanitizedQuery) {
      return [];
    }

    const results = await db
      .select({
        did: users.did,
        handle: users.handle,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        description: users.description,
        rank: sql<number>`1.0`,
      })
      .from(users)
      .where(
        sql`(${ilike(users.handle, `${sanitizedQuery}%`)} OR ${ilike(users.displayName, `${sanitizedQuery}%`)})`
      )
      .orderBy(users.handle)
      .limit(limit);

    return results;
  }
}

export const searchService = new SearchService();
