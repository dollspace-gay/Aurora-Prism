#!/usr/bin/env python3
"""
Python Redis Consumer Worker

Replaces 32 TypeScript workers with a single Python process that:
1. Consumes events from Redis streams (XREADGROUP)
2. Serializes concurrent pipeline operations per repo/record key to prevent create/delete/update races
3. Processes all AT Protocol & Bluesky record types to PostgreSQL with full parity to event-processor.ts
4. Invalidates Redis hydration caches on mutations

Architecture:
- Python Firehose Reader → Redis Stream → This Worker → PostgreSQL
"""

import asyncio
import json
import logging
import os
import re
import signal
import sys
import time
from typing import Optional, Any, Dict, List, Set
from datetime import datetime, timezone
from contextlib import asynccontextmanager

import asyncpg
import redis.asyncio as redis


# Configure logging
log_level = os.getenv("LOG_LEVEL", "INFO").upper()
logging.basicConfig(
    level=getattr(logging, log_level),
    format='[%(asctime)s] [%(levelname)s] %(message)s',
    datefmt='%Y-%m-%d %H:%M:%S'
)
logger = logging.getLogger(__name__)


def sanitize_str(val: Optional[str]) -> Optional[str]:
    if val is None:
        return None
    return str(val).replace('\x00', '')


class DatabasePool:
    """PostgreSQL connection pool manager"""

    def __init__(self, database_url: str, pool_size: int = 20):
        self.database_url = database_url
        self.pool_size = pool_size
        self.pool: Optional[asyncpg.Pool] = None

    async def connect(self):
        """Initialize database connection pool with retry logic for schema initialization"""
        logger.info(f"Creating database pool with {self.pool_size} connections...")

        max_retries = 30
        retry_delay = 2  # seconds
        min_connections = min(10, max(1, self.pool_size))

        for attempt in range(max_retries):
            try:
                self.pool = await asyncpg.create_pool(
                    self.database_url,
                    min_size=min_connections,
                    max_size=self.pool_size,
                    command_timeout=60,
                    max_queries=50000,
                    max_inactive_connection_lifetime=300,
                )

                # Verify schema exists by checking for users table
                async with self.pool.acquire() as conn:
                    await conn.fetchval("SELECT COUNT(*) FROM users LIMIT 1")

                logger.info("Database pool created successfully and schema verified")
                return

            except asyncpg.exceptions.UndefinedTableError:
                logger.warning(
                    f"Database schema not ready (attempt {attempt + 1}/{max_retries}). Waiting for schema creation..."
                )
                if self.pool:
                    await self.pool.close()
                    self.pool = None
                if attempt < max_retries - 1:
                    await asyncio.sleep(retry_delay)
                else:
                    logger.error(
                        "Database schema not created after maximum retries. Ensure the 'app' service has completed migrations."
                    )
                    raise
            except Exception as e:
                logger.error(f"Error creating database pool (attempt {attempt + 1}/{max_retries}): {e}")
                if self.pool:
                    await self.pool.close()
                    self.pool = None
                if attempt < max_retries - 1:
                    await asyncio.sleep(retry_delay)
                else:
                    raise

    async def close(self):
        """Close database connection pool"""
        if self.pool:
            await self.pool.close()
            logger.info("Database pool closed")

    @asynccontextmanager
    async def acquire(self):
        """Acquire a database connection from the pool"""
        if not self.pool:
            raise RuntimeError("Database pool not initialized")

        async with self.pool.acquire() as conn:
            yield conn


class EventProcessor:
    """Process AT Protocol events from Redis and write to PostgreSQL with full event-processor.ts parity"""

    def __init__(self, db_pool: DatabasePool, redis_client: Optional[redis.Redis] = None):
        self.db = db_pool
        self.redis_client = redis_client
        self.event_count = 0
        self.start_time = time.time()

    @staticmethod
    def extract_did_from_uri(uri: Optional[str]) -> Optional[str]:
        if not uri or not isinstance(uri, str) or not uri.startswith("at://"):
            return None
        parts = uri[5:].split("/")
        return parts[0] if parts and parts[0].startswith("did:") else None

    @staticmethod
    def extract_blob_cid(blob: Any) -> Optional[str]:
        if not blob:
            return None
        if isinstance(blob, str):
            return blob if blob != "undefined" else None
        if isinstance(blob, dict):
            ref = blob.get("ref")
            if isinstance(ref, dict):
                link = ref.get("$link")
                if link and link != "undefined":
                    return str(link)
            elif ref and ref != "undefined":
                return str(ref)
            cid = blob.get("cid")
            if cid and cid != "undefined":
                return str(cid)
        return None

    @staticmethod
    def extract_quoted_ref(embed: Any) -> Optional[Dict[str, Optional[str]]]:
        if not isinstance(embed, dict):
            return None
        embed_type = embed.get("$type", "")
        if embed_type == "app.bsky.embed.record":
            rec = embed.get("record")
            if isinstance(rec, dict) and isinstance(rec.get("uri"), str):
                return {"uri": rec["uri"], "cid": rec.get("cid")}
        elif embed_type == "app.bsky.embed.recordWithMedia":
            rec_wrap = embed.get("record")
            if isinstance(rec_wrap, dict):
                inner = rec_wrap.get("record")
                if isinstance(inner, dict) and isinstance(inner.get("uri"), str):
                    return {"uri": inner["uri"], "cid": inner.get("cid")}
                if isinstance(rec_wrap.get("uri"), str):
                    return {"uri": rec_wrap["uri"], "cid": rec_wrap.get("cid")}
        return None

    async def invalidate_post_hydration_cache(self, post_uri: str, viewer_did: Optional[str] = None):
        """Invalidate OptimizedHydrator & CacheService Redis keys for mutated post"""
        if not self.redis_client or not post_uri:
            return
        try:
            keys_to_delete = [
                f"hydration:post:{post_uri}:public",
                f"atproto:cache:post:{post_uri}",
            ]
            if viewer_did:
                keys_to_delete.append(f"hydration:post:{post_uri}:viewer:{viewer_did}")
            await self.redis_client.delete(*keys_to_delete)
        except Exception as e:
            logger.debug(f"Cache invalidation skipped for {post_uri}: {e}")

    async def ensure_user(self, conn: asyncpg.Connection, did: str) -> bool:
        """Ensure user exists in database, create if needed without overwriting valid handle"""
        if not did or not isinstance(did, str):
            return False
        try:
            await conn.execute(
                """
                INSERT INTO users (did, handle, created_at)
                VALUES ($1, 'handle.invalid', NOW())
                ON CONFLICT (did) DO NOTHING
                """,
                did,
            )
            return True
        except Exception as e:
            logger.error(f"Error ensuring user {did}: {e}")
            return False

    def safe_date(self, value: Optional[str]) -> datetime:
        """Parse date safely into naive UTC datetime matching PostgreSQL timestamp columns"""
        if not value or not isinstance(value, str):
            return datetime.now(timezone.utc).replace(tzinfo=None)
        try:
            dt = datetime.fromisoformat(value.replace('Z', '+00:00'))
            return dt.replace(tzinfo=None) if dt.tzinfo else dt
        except Exception:
            return datetime.now(timezone.utc).replace(tzinfo=None)

    async def create_notification(
        self,
        conn: asyncpg.Connection,
        uri: str,
        recipient_did: Optional[str],
        author_did: str,
        reason: str,
        reason_subject: Optional[str],
        cid: Optional[str],
        created_at: datetime,
    ):
        """Create notification record if recipient differs from author"""
        if not recipient_did or recipient_did == author_did:
            return
        await self.ensure_user(conn, recipient_did)
        try:
            await conn.execute(
                """
                INSERT INTO notifications (uri, recipient_did, author_did, reason, reason_subject, cid, is_read, created_at)
                VALUES ($1, $2, $3, $4, $5, $6, false, $7)
                ON CONFLICT (uri) DO NOTHING
                """,
                uri,
                recipient_did,
                author_did,
                reason,
                reason_subject,
                cid,
                created_at,
            )
        except Exception as e:
            logger.debug(f"Error creating notification {uri}: {e}")

    @staticmethod
    def is_monotonic_rev(prev_rev: Optional[str], next_rev: Optional[str], allow_equal: bool = True) -> bool:
        if not prev_rev or not next_rev:
            return True
        tid_re = re.compile(r"^[234567abcdefghijklmnopqrstuvwxyz]{13}$")
        if not tid_re.match(prev_rev) or not tid_re.match(next_rev):
            return True
        return next_rev >= prev_rev if allow_equal else next_rev > prev_rev

    async def evaluate_thread_gate_violation(
        self,
        conn: asyncpg.Connection,
        root_uri: Optional[str],
        reply_author_did: str,
        reply_uri: Optional[str] = None,
    ) -> bool:
        if not root_uri:
            return False
        gate = await conn.fetchrow(
            """
            SELECT owner_did, allow_mentions, allow_following, allow_followers,
                   allow_list_members, allow_list_uris, hidden_replies
            FROM thread_gates
            WHERE post_uri = $1
            """,
            root_uri,
        )
        if not gate:
            return False
        hidden_raw = gate["hidden_replies"]
        hidden_list = json.loads(hidden_raw) if isinstance(hidden_raw, str) else (hidden_raw or [])
        if reply_uri and isinstance(hidden_list, list) and reply_uri in hidden_list:
            return True
        if reply_author_did == gate["owner_did"]:
            return False
        if gate["allow_following"]:
            ok = await conn.fetchval(
                "SELECT EXISTS(SELECT 1 FROM follows WHERE follower_did = $1 AND following_did = $2)",
                gate["owner_did"],
                reply_author_did,
            )
            if ok:
                return False
        if gate["allow_followers"]:
            ok = await conn.fetchval(
                "SELECT EXISTS(SELECT 1 FROM follows WHERE follower_did = $1 AND following_did = $2)",
                reply_author_did,
                gate["owner_did"],
            )
            if ok:
                return False
        if gate["allow_mentions"]:
            root_post = await conn.fetchrow(
                "SELECT text, facets FROM posts WHERE uri = $1",
                root_uri,
            )
            if root_post:
                facets_val = root_post["facets"]
                facets_list = json.loads(facets_val) if isinstance(facets_val, str) else (facets_val or [])
                if isinstance(facets_list, list):
                    for facet in facets_list:
                        for feat in (facet.get("features") or []) if isinstance(facet, dict) else []:
                            if isinstance(feat, dict) and feat.get("$type") == "app.bsky.richtext.facet#mention" and feat.get("did") == reply_author_did:
                                return False
                author_handle = await conn.fetchval("SELECT handle FROM users WHERE did = $1", reply_author_did)
                if author_handle and author_handle != "handle.invalid" and f"@{author_handle.lower()}" in (root_post["text"] or "").lower():
                    return False
        if gate["allow_list_members"]:
            uris_raw = gate["allow_list_uris"]
            list_uris = json.loads(uris_raw) if isinstance(uris_raw, str) else (uris_raw or [])
            if isinstance(list_uris, list) and list_uris:
                ok = await conn.fetchval(
                    "SELECT EXISTS(SELECT 1 FROM list_items WHERE list_uri = ANY($1::varchar[]) AND subject_did = $2)",
                    list_uris,
                    reply_author_did,
                )
                if ok:
                    return False
        return True

    async def process_post(
        self,
        conn: asyncpg.Connection,
        uri: str,
        cid: str,
        author_did: str,
        record: Dict[str, Any],
        is_update: bool = False,
    ):
        """Process post creation or update with aggregations, quotes, thread contexts & notifications"""
        await self.ensure_user(conn, author_did)

        text = sanitize_str(record.get('text', '')) or ''
        reply = record.get('reply')
        embed = record.get('embed')
        facets = record.get('facets')
        langs = record.get('langs')
        raw_tags = record.get('tags') if isinstance(record.get('tags'), list) else []
        created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))

        # Merge record.tags and hashtag facets
        tag_set: List[str] = []
        for t in raw_tags:
            if isinstance(t, str) and t.strip() and t.strip() not in tag_set:
                tag_set.append(t.strip())
        if isinstance(facets, list):
            for facet in facets:
                if not isinstance(facet, dict):
                    continue
                for feat in facet.get('features', []) or []:
                    if isinstance(feat, dict) and feat.get('$type') == 'app.bsky.richtext.facet#tag':
                        tag_val = feat.get('tag')
                        if isinstance(tag_val, str) and tag_val.strip() and tag_val.strip() not in tag_set:
                            tag_set.append(tag_val.strip())

        embed_json = json.dumps(embed) if embed is not None else None
        facets_json = json.dumps(facets) if facets is not None else None
        langs_json = json.dumps(langs) if langs is not None else None
        tags_json = json.dumps(tag_set)

        parent_uri = None
        parent_cid = None
        root_uri = None
        root_cid = None
        if isinstance(reply, dict):
            parent = reply.get('parent') or {}
            root = reply.get('root') or {}
            if isinstance(parent, dict):
                parent_uri = parent.get('uri')
                parent_cid = parent.get('cid')
            if isinstance(root, dict):
                root_uri = root.get('uri')
                root_cid = root.get('cid')

        violates_gate = (
            await self.evaluate_thread_gate_violation(
                conn, root_uri or parent_uri, author_did, uri
            )
            if (root_uri or parent_uri)
            else False
        )

        try:
            if is_update:
                row = await conn.fetchrow(
                    """
                    INSERT INTO posts (
                        uri, cid, author_did, text, langs, parent_uri, parent_cid,
                        root_uri, root_cid, embed, facets, violates_thread_gate, tags, search_vector, created_at
                    )
                    VALUES (
                        $1, $2, $3, $4, $5::jsonb, $6, $7,
                        $8, $9, $10::jsonb, $11::jsonb, $12, $13::jsonb,
                        to_tsvector('english', COALESCE($4, '')), $14
                    )
                    ON CONFLICT (uri) DO UPDATE SET
                        cid = EXCLUDED.cid,
                        text = EXCLUDED.text,
                        langs = EXCLUDED.langs,
                        embed = EXCLUDED.embed,
                        facets = EXCLUDED.facets,
                        violates_thread_gate = EXCLUDED.violates_thread_gate,
                        tags = EXCLUDED.tags,
                        search_vector = EXCLUDED.search_vector,
                        indexed_at = NOW()
                    RETURNING (xmax = 0) AS inserted
                    """,
                    uri,
                    cid,
                    author_did,
                    text,
                    langs_json,
                    parent_uri,
                    parent_cid,
                    root_uri,
                    root_cid,
                    embed_json,
                    facets_json,
                    violates_gate,
                    tags_json,
                    created_at,
                )
                was_inserted = bool(row and row['inserted'])
            else:
                inserted_uri = await conn.fetchval(
                    """
                    INSERT INTO posts (
                        uri, cid, author_did, text, langs, parent_uri, parent_cid,
                        root_uri, root_cid, embed, facets, violates_thread_gate, tags, search_vector, created_at
                    )
                    VALUES (
                        $1, $2, $3, $4, $5::jsonb, $6, $7,
                        $8, $9, $10::jsonb, $11::jsonb, $12, $13::jsonb,
                        to_tsvector('english', COALESCE($4, '')), $14
                    )
                    ON CONFLICT (uri) DO NOTHING
                    RETURNING uri
                    """,
                    uri,
                    cid,
                    author_did,
                    text,
                    langs_json,
                    parent_uri,
                    parent_cid,
                    root_uri,
                    root_cid,
                    embed_json,
                    facets_json,
                    violates_gate,
                    tags_json,
                    created_at,
                )
                was_inserted = inserted_uri is not None

            # Archive version snapshot for app.bsky.feed.getPostVersions
            version_record: Dict[str, Any] = {
                "$type": "app.bsky.feed.post",
                "text": text,
                "createdAt": created_at.isoformat() + "Z",
            }
            if langs is not None:
                version_record["langs"] = langs
            if tag_set:
                version_record["tags"] = tag_set
            if reply is not None:
                version_record["reply"] = reply
            if embed is not None:
                version_record["embed"] = embed
            if facets is not None:
                version_record["facets"] = facets

            await conn.execute(
                """
                INSERT INTO post_versions (post_uri, cid, record, created_at, indexed_at)
                VALUES ($1, $2, $3::jsonb, $4, NOW())
                ON CONFLICT (post_uri, cid) DO NOTHING
                """,
                uri,
                cid,
                json.dumps(version_record),
                created_at,
            )

            # Ensure post_aggregations row exists without resetting counts accumulated out-of-order
            await conn.execute(
                """
                INSERT INTO post_aggregations (post_uri, like_count, repost_count, reply_count, bookmark_count, quote_count)
                VALUES ($1, 0, 0, 0, 0, 0)
                ON CONFLICT (post_uri) DO NOTHING
                """,
                uri,
            )

            feed_type = 'reply' if parent_uri else 'post'
            await conn.execute(
                """
                INSERT INTO feed_items (uri, post_uri, originator_did, type, sort_at, cid, created_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
                ON CONFLICT (uri) DO UPDATE SET
                    cid = EXCLUDED.cid,
                    indexed_at = NOW()
                """,
                uri,
                uri,
                author_did,
                feed_type,
                created_at,
                cid,
                created_at,
            )

            if was_inserted:
                # Thread context for root or reply posts
                await conn.execute(
                    """
                    INSERT INTO thread_contexts (post_uri)
                    VALUES ($1)
                    ON CONFLICT (post_uri) DO NOTHING
                    """,
                    uri,
                )

                # Reply count + notification
                if parent_uri:
                    await conn.execute(
                        """
                        INSERT INTO post_aggregations (post_uri, like_count, repost_count, reply_count, bookmark_count, quote_count)
                        VALUES ($1, 0, 0, 1, 0, 0)
                        ON CONFLICT (post_uri) DO UPDATE SET
                            reply_count = post_aggregations.reply_count + 1,
                            updated_at = NOW()
                        """,
                        parent_uri,
                    )
                    parent_author_did = self.extract_did_from_uri(parent_uri)
                    await self.create_notification(
                        conn,
                        f"{uri}#notification/reply",
                        parent_author_did,
                        author_did,
                        "reply",
                        uri,
                        cid,
                        created_at,
                    )
                    await self.invalidate_post_hydration_cache(parent_uri)

                # Quote record + quote_count + notification
                quoted_ref = self.extract_quoted_ref(embed)
                if quoted_ref and quoted_ref.get("uri"):
                    quoted_uri = quoted_ref["uri"]
                    quoted_cid = quoted_ref.get("cid")
                    quote_inserted = await conn.fetchval(
                        """
                        INSERT INTO quotes (uri, cid, post_uri, quoted_uri, quoted_cid, created_at)
                        VALUES ($1, $2, $3, $4, $5, $6)
                        ON CONFLICT DO NOTHING
                        RETURNING uri
                        """,
                        f"{uri}#quote",
                        cid,
                        uri,
                        quoted_uri,
                        quoted_cid,
                        created_at,
                    )
                    if quote_inserted:
                        await conn.execute(
                            """
                            INSERT INTO post_aggregations (post_uri, like_count, repost_count, reply_count, bookmark_count, quote_count)
                            VALUES ($1, 0, 0, 0, 0, 1)
                            ON CONFLICT (post_uri) DO UPDATE SET
                                quote_count = post_aggregations.quote_count + 1,
                                updated_at = NOW()
                            """,
                            quoted_uri,
                        )
                        quoted_author_did = self.extract_did_from_uri(quoted_uri)
                        await self.create_notification(
                            conn,
                            f"{uri}#notification/quote",
                            quoted_author_did,
                            author_did,
                            "quote",
                            uri,
                            cid,
                            created_at,
                        )
                        await self.invalidate_post_hydration_cache(quoted_uri)

                # Mention notifications from richtext facets and @handle text mentions
                mentioned_dids: Set[str] = set()
                if isinstance(facets, list):
                    for facet in facets:
                        if not isinstance(facet, dict):
                            continue
                        for feat in facet.get("features", []) or []:
                            if isinstance(feat, dict) and feat.get("$type") == "app.bsky.richtext.facet#mention":
                                m_did = feat.get("did")
                                if isinstance(m_did, str) and m_did.startswith("did:"):
                                    mentioned_dids.add(m_did)

                for handle_match in re.findall(r"@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})", text):
                    resolved_did = await conn.fetchval(
                        "SELECT did FROM users WHERE LOWER(handle) = LOWER($1) LIMIT 1",
                        handle_match,
                    )
                    if resolved_did:
                        mentioned_dids.add(resolved_did)

                for m_did in mentioned_dids:
                    await self.create_notification(
                        conn,
                        f"{uri}#notification/mention/{m_did}",
                        m_did,
                        author_did,
                        "mention",
                        uri,
                        cid,
                        created_at,
                    )

            await self.invalidate_post_hydration_cache(uri, author_did)
            logger.debug(f"{'Updated' if is_update else 'Created'} post: {uri}")
        except Exception as e:
            logger.error(f"Error processing post {uri}: {e}")

    async def process_like(
        self,
        conn: asyncpg.Connection,
        uri: str,
        user_did: str,
        post_uri: str,
        created_at: datetime,
        cid: Optional[str] = None,
        subject_cid: Optional[str] = None,
        via: Optional[Dict[str, Any]] = None,
    ):
        """Process like creation with atomic aggregation, viewer state & notification"""
        await self.ensure_user(conn, user_did)
        via_json = json.dumps(via) if isinstance(via, dict) else None

        try:
            inserted = await conn.fetchval(
                """
                INSERT INTO likes (uri, user_did, post_uri, subject_cid, via, created_at)
                VALUES ($1, $2, $3, $4, $5::jsonb, $6)
                ON CONFLICT (uri) DO NOTHING
                RETURNING uri
                """,
                uri,
                user_did,
                post_uri,
                subject_cid,
                via_json,
                created_at,
            )
            if not inserted:
                return

            await conn.execute(
                """
                INSERT INTO post_aggregations (post_uri, like_count, repost_count, reply_count, bookmark_count, quote_count)
                VALUES ($1, 1, 0, 0, 0, 0)
                ON CONFLICT (post_uri) DO UPDATE SET
                    like_count = post_aggregations.like_count + 1,
                    updated_at = NOW()
                """,
                post_uri,
            )

            await conn.execute(
                """
                INSERT INTO post_viewer_states (
                    post_uri, viewer_did, like_uri, bookmarked, thread_muted,
                    reply_disabled, embedding_disabled, pinned
                )
                VALUES ($1, $2, $3, false, false, false, false, false)
                ON CONFLICT (post_uri, viewer_did) DO UPDATE SET
                    like_uri = EXCLUDED.like_uri,
                    updated_at = NOW()
                """,
                post_uri,
                user_did,
                uri,
            )

            post_author_did = self.extract_did_from_uri(post_uri)
            await self.create_notification(
                conn,
                uri,
                post_author_did,
                user_did,
                "like",
                post_uri,
                cid,
                created_at,
            )

            await self.invalidate_post_hydration_cache(post_uri, user_did)
            logger.debug(f"Created like: {uri}")
        except Exception as e:
            logger.error(f"Error creating like {uri}: {e}")

    async def process_repost(
        self,
        conn: asyncpg.Connection,
        uri: str,
        user_did: str,
        post_uri: str,
        cid: str,
        created_at: datetime,
        subject_cid: Optional[str] = None,
        via: Optional[Dict[str, Any]] = None,
    ):
        """Process repost creation with atomic aggregation, viewer state, feed item & notification"""
        await self.ensure_user(conn, user_did)
        via_json = json.dumps(via) if isinstance(via, dict) else None

        try:
            inserted = await conn.fetchval(
                """
                INSERT INTO reposts (uri, user_did, post_uri, subject_cid, via, created_at)
                VALUES ($1, $2, $3, $4, $5::jsonb, $6)
                ON CONFLICT (uri) DO NOTHING
                RETURNING uri
                """,
                uri,
                user_did,
                post_uri,
                subject_cid,
                via_json,
                created_at,
            )
            if not inserted:
                return

            await conn.execute(
                """
                INSERT INTO post_aggregations (post_uri, like_count, repost_count, reply_count, bookmark_count, quote_count)
                VALUES ($1, 0, 1, 0, 0, 0)
                ON CONFLICT (post_uri) DO UPDATE SET
                    repost_count = post_aggregations.repost_count + 1,
                    updated_at = NOW()
                """,
                post_uri,
            )

            await conn.execute(
                """
                INSERT INTO post_viewer_states (
                    post_uri, viewer_did, repost_uri, bookmarked, thread_muted,
                    reply_disabled, embedding_disabled, pinned
                )
                VALUES ($1, $2, $3, false, false, false, false, false)
                ON CONFLICT (post_uri, viewer_did) DO UPDATE SET
                    repost_uri = EXCLUDED.repost_uri,
                    updated_at = NOW()
                """,
                post_uri,
                user_did,
                uri,
            )

            await conn.execute(
                """
                INSERT INTO feed_items (uri, post_uri, originator_did, type, sort_at, cid, created_at)
                VALUES ($1, $2, $3, 'repost', $4, $5, $6)
                ON CONFLICT (uri) DO UPDATE SET
                    cid = EXCLUDED.cid,
                    indexed_at = NOW()
                """,
                uri,
                post_uri,
                user_did,
                created_at,
                cid or uri,
                created_at,
            )

            post_author_did = self.extract_did_from_uri(post_uri)
            await self.create_notification(
                conn,
                uri,
                post_author_did,
                user_did,
                "repost",
                post_uri,
                cid,
                created_at,
            )

            await self.invalidate_post_hydration_cache(post_uri, user_did)
            logger.debug(f"Created repost: {uri}")
        except Exception as e:
            logger.error(f"Error creating repost {uri}: {e}")

    async def process_follow(
        self,
        conn: asyncpg.Connection,
        uri: str,
        follower_did: str,
        following_did: str,
        created_at: datetime,
        cid: Optional[str] = None,
    ):
        """Process follow creation and create follow notification"""
        await self.ensure_user(conn, follower_did)
        await self.ensure_user(conn, following_did)

        try:
            inserted = await conn.fetchval(
                """
                INSERT INTO follows (uri, follower_did, following_did, created_at)
                VALUES ($1, $2, $3, $4)
                ON CONFLICT (uri) DO NOTHING
                RETURNING uri
                """,
                uri,
                follower_did,
                following_did,
                created_at,
            )
            if inserted:
                await self.create_notification(
                    conn,
                    uri,
                    following_did,
                    follower_did,
                    "follow",
                    None,
                    cid,
                    created_at,
                )
            logger.debug(f"Created follow: {uri}")
        except Exception as e:
            logger.error(f"Error creating follow {uri}: {e}")

    async def process_block(
        self,
        conn: asyncpg.Connection,
        uri: str,
        blocker_did: str,
        blocked_did: str,
        created_at: datetime,
    ):
        """Process block creation"""
        await self.ensure_user(conn, blocker_did)
        await self.ensure_user(conn, blocked_did)

        try:
            await conn.execute(
                """
                INSERT INTO blocks (uri, blocker_did, blocked_did, created_at)
                VALUES ($1, $2, $3, $4)
                ON CONFLICT (uri) DO NOTHING
                """,
                uri,
                blocker_did,
                blocked_did,
                created_at,
            )
            logger.debug(f"Created block: {uri}")
        except Exception as e:
            logger.error(f"Error creating block {uri}: {e}")

    async def process_list_block(
        self,
        conn: asyncpg.Connection,
        uri: str,
        blocker_did: str,
        list_uri: str,
        created_at: datetime,
    ):
        """Process app.bsky.graph.listblock creation"""
        await self.ensure_user(conn, blocker_did)
        try:
            await conn.execute(
                """
                INSERT INTO list_blocks (uri, blocker_did, list_uri, created_at)
                VALUES ($1, $2, $3, $4)
                ON CONFLICT (uri) DO UPDATE SET
                    list_uri = EXCLUDED.list_uri,
                    indexed_at = NOW()
                """,
                uri,
                blocker_did,
                list_uri,
                created_at,
            )
        except Exception as e:
            logger.error(f"Error creating list_block {uri}: {e}")

    async def process_bookmark(
        self,
        conn: asyncpg.Connection,
        uri: str,
        user_did: str,
        post_uri: str,
        created_at: datetime,
    ):
        """Process bookmark creation with atomic aggregation & viewer state"""
        await self.ensure_user(conn, user_did)

        try:
            inserted = await conn.fetchval(
                """
                INSERT INTO bookmarks (uri, user_did, post_uri, created_at)
                VALUES ($1, $2, $3, $4)
                ON CONFLICT (uri) DO NOTHING
                RETURNING uri
                """,
                uri,
                user_did,
                post_uri,
                created_at,
            )
            if not inserted:
                return

            await conn.execute(
                """
                INSERT INTO post_aggregations (post_uri, like_count, repost_count, reply_count, bookmark_count, quote_count)
                VALUES ($1, 0, 0, 0, 1, 0)
                ON CONFLICT (post_uri) DO UPDATE SET
                    bookmark_count = post_aggregations.bookmark_count + 1,
                    updated_at = NOW()
                """,
                post_uri,
            )

            await conn.execute(
                """
                INSERT INTO post_viewer_states (
                    post_uri, viewer_did, bookmarked, thread_muted,
                    reply_disabled, embedding_disabled, pinned
                )
                VALUES ($1, $2, true, false, false, false, false)
                ON CONFLICT (post_uri, viewer_did) DO UPDATE SET
                    bookmarked = true,
                    updated_at = NOW()
                """,
                post_uri,
                user_did,
            )

            await self.invalidate_post_hydration_cache(post_uri, user_did)
            logger.debug(f"Created bookmark: {uri}")
        except Exception as e:
            logger.error(f"Error creating bookmark {uri}: {e}")

    async def process_post_gate(
        self,
        conn: asyncpg.Connection,
        uri: str,
        repo: str,
        record: Dict[str, Any],
    ):
        """Process app.bsky.feed.postgate creation/update"""
        await self.ensure_user(conn, repo)
        post_uri = record.get("post")
        if not isinstance(post_uri, str) or not post_uri.startswith("at://"):
            post_uri = uri.replace("/app.bsky.feed.postgate/", "/app.bsky.feed.post/")

        raw_rules = record.get("embeddingRules") or record.get("embedding_rules") or []
        has_disable = any(
            isinstance(r, dict) and r.get("$type") == "app.bsky.feed.postgate#disableRule"
            for r in (raw_rules if isinstance(raw_rules, list) else [])
        )
        detached_raw = record.get("detachedEmbeddingUris") or record.get("detached_embedding_uris") or []
        detached = [u for u in detached_raw if isinstance(u, str)] if isinstance(detached_raw, list) else []

        rules_payload: Dict[str, Any] = {}
        if has_disable:
            rules_payload["disableRule"] = "app.bsky.feed.postgate#disableRule"
        if detached:
            rules_payload["detachedEmbeddingUris"] = detached

        created_at = self.safe_date(record.get("createdAt") or record.get("created_at"))

        try:
            await conn.execute(
                """
                INSERT INTO post_gates (post_uri, created_at, embedding_rules)
                VALUES ($1, $2, $3::jsonb)
                ON CONFLICT (post_uri) DO UPDATE SET
                    embedding_rules = EXCLUDED.embedding_rules
                """,
                post_uri,
                created_at,
                json.dumps(rules_payload),
            )
            await conn.execute(
                "UPDATE posts SET has_post_gate = true WHERE uri = $1",
                post_uri,
            )
            await self.invalidate_post_hydration_cache(post_uri)
            for detached_uri in detached:
                await self.invalidate_post_hydration_cache(detached_uri)
        except Exception as e:
            logger.error(f"Error processing postgate {uri}: {e}")

    async def process_thread_gate(
        self,
        conn: asyncpg.Connection,
        uri: str,
        repo: str,
        record: Dict[str, Any],
    ):
        """Process app.bsky.feed.threadgate creation/update"""
        await self.ensure_user(conn, repo)
        post_uri = record.get("post")
        if not isinstance(post_uri, str) or not post_uri.startswith("at://"):
            post_uri = uri.replace("/app.bsky.feed.threadgate/", "/app.bsky.feed.post/")

        allow_rules = record.get("allow")
        allow_list = allow_rules if isinstance(allow_rules, list) else []
        allow_mentions = any(
            isinstance(r, dict) and r.get("$type") == "app.bsky.feed.threadgate#mentionRule"
            for r in allow_list
        )
        allow_following = any(
            isinstance(r, dict) and r.get("$type") == "app.bsky.feed.threadgate#followingRule"
            for r in allow_list
        )
        allow_followers = any(
            isinstance(r, dict) and r.get("$type") == "app.bsky.feed.threadgate#followerRule"
            for r in allow_list
        )
        list_uris = [
            r.get("list")
            for r in allow_list
            if isinstance(r, dict)
            and r.get("$type") == "app.bsky.feed.threadgate#listRule"
            and isinstance(r.get("list"), str)
        ]
        allow_list_members = len(list_uris) > 0

        hidden_raw = record.get("hiddenReplies") or record.get("hidden_replies") or []
        hidden_replies = [u for u in hidden_raw if isinstance(u, str)] if isinstance(hidden_raw, list) else []
        created_at = self.safe_date(record.get("createdAt") or record.get("created_at"))

        try:
            await conn.execute(
                """
                INSERT INTO thread_gates (
                    post_uri, owner_did, allow_mentions, allow_following, allow_followers,
                    allow_list_members, allow_list_uris, hidden_replies, created_at, updated_at
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, NOW())
                ON CONFLICT (post_uri) DO UPDATE SET
                    allow_mentions = EXCLUDED.allow_mentions,
                    allow_following = EXCLUDED.allow_following,
                    allow_followers = EXCLUDED.allow_followers,
                    allow_list_members = EXCLUDED.allow_list_members,
                    allow_list_uris = EXCLUDED.allow_list_uris,
                    hidden_replies = EXCLUDED.hidden_replies,
                    updated_at = NOW()
                """,
                post_uri,
                repo,
                allow_mentions,
                allow_following,
                allow_followers,
                allow_list_members,
                json.dumps(list_uris),
                json.dumps(hidden_replies),
                created_at,
            )
            await conn.execute(
                "UPDATE posts SET has_thread_gate = true WHERE uri = $1",
                post_uri,
            )
            existing_replies = await conn.fetch(
                "SELECT uri, author_did FROM posts WHERE root_uri = $1",
                post_uri,
            )
            for rep in existing_replies:
                v = await self.evaluate_thread_gate_violation(
                    conn, post_uri, rep["author_did"], rep["uri"]
                )
                await conn.execute(
                    "UPDATE posts SET violates_thread_gate = $1 WHERE uri = $2",
                    v,
                    rep["uri"],
                )
                await self.invalidate_post_hydration_cache(rep["uri"])
            await self.invalidate_post_hydration_cache(post_uri)
        except Exception as e:
            logger.error(f"Error processing threadgate {uri}: {e}")

    async def process_profile(
        self,
        conn: asyncpg.Connection,
        did: str,
        record: Dict[str, Any],
    ):
        """Process profile update while preserving existing valid users.handle"""
        display_name = sanitize_str(record.get('displayName') or record.get('display_name'))
        description = sanitize_str(record.get('description'))
        avatar_url = self.extract_blob_cid(record.get('avatar'))
        banner_url = self.extract_blob_cid(record.get('banner'))
        pinned_post = record.get('pinnedPost') or record.get('pinned_post')
        pinned_json = json.dumps(pinned_post) if isinstance(pinned_post, dict) else None
        profile_json = json.dumps(record)

        try:
            await conn.execute(
                """
                INSERT INTO users (
                    did, handle, display_name, description,
                    avatar_url, banner_url, pinned_post, profile_record,
                    search_vector, created_at, indexed_at
                )
                VALUES (
                    $1, 'handle.invalid', $2::varchar, $3::text,
                    $4, $5, $6::jsonb, $7::jsonb,
                    to_tsvector('simple', COALESCE($2::varchar, '')::text || ' ' || COALESCE($3::text, '')),
                    NOW(), NOW()
                )
                ON CONFLICT (did) DO UPDATE SET
                    display_name = EXCLUDED.display_name,
                    description = EXCLUDED.description,
                    avatar_url = EXCLUDED.avatar_url,
                    banner_url = EXCLUDED.banner_url,
                    pinned_post = EXCLUDED.pinned_post,
                    profile_record = EXCLUDED.profile_record,
                    search_vector = to_tsvector(
                        'simple',
                        COALESCE(users.handle, '')::text || ' ' || COALESCE(EXCLUDED.display_name, '')::text || ' ' || COALESCE(EXCLUDED.description, '')
                    ),
                    indexed_at = NOW()
                """,
                did,
                display_name,
                description,
                avatar_url,
                banner_url,
                pinned_json,
                profile_json,
            )
            if self.redis_client:
                try:
                    async for key in self.redis_client.scan_iter(match=f"hydration:post:at://{did}/*"):
                        await self.redis_client.delete(key)
                except Exception:
                    pass
            logger.debug(f"Updated profile: {did}")
        except Exception as e:
            logger.error(f"Error updating profile {did}: {e}")

    async def process_list(
        self,
        conn: asyncpg.Connection,
        uri: str,
        cid: str,
        creator_did: str,
        record: Dict[str, Any],
    ):
        """Process list creation or update"""
        await self.ensure_user(conn, creator_did)

        name = sanitize_str(record.get('name', '')) or ''
        purpose = sanitize_str(record.get('purpose', '')) or ''
        description = sanitize_str(record.get('description'))
        avatar_url = self.extract_blob_cid(record.get('avatar'))
        created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))

        try:
            await conn.execute(
                """
                INSERT INTO lists (uri, cid, creator_did, name, purpose, description, avatar_url, created_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                ON CONFLICT (uri) DO UPDATE SET
                    cid = EXCLUDED.cid,
                    name = EXCLUDED.name,
                    purpose = EXCLUDED.purpose,
                    description = EXCLUDED.description,
                    avatar_url = EXCLUDED.avatar_url,
                    indexed_at = NOW()
                """,
                uri,
                cid,
                creator_did,
                name,
                purpose,
                description,
                avatar_url,
                created_at,
            )
            logger.debug(f"Upserted list: {uri}")
        except Exception as e:
            logger.error(f"Error upserting list {uri}: {e}")

    async def process_list_item(
        self,
        conn: asyncpg.Connection,
        uri: str,
        cid: str,
        list_uri: str,
        subject_did: str,
        created_at: datetime,
    ):
        """Process list item creation or update"""
        await self.ensure_user(conn, subject_did)

        try:
            await conn.execute(
                """
                INSERT INTO list_items (uri, cid, list_uri, subject_did, created_at)
                VALUES ($1, $2, $3, $4, $5)
                ON CONFLICT (uri) DO UPDATE SET
                    cid = EXCLUDED.cid,
                    subject_did = EXCLUDED.subject_did,
                    indexed_at = NOW()
                """,
                uri,
                cid,
                list_uri,
                subject_did,
                created_at,
            )
            logger.debug(f"Upserted list item: {uri}")
        except Exception as e:
            logger.error(f"Error upserting list item {uri}: {e}")

    async def process_feed_generator(
        self,
        conn: asyncpg.Connection,
        uri: str,
        cid: str,
        creator_did: str,
        record: Dict[str, Any],
    ):
        """Process feed generator creation or update"""
        await self.ensure_user(conn, creator_did)

        did = sanitize_str(record.get('did', '')) or ''
        display_name = sanitize_str(record.get('displayName') or record.get('display_name') or '') or ''
        description = sanitize_str(record.get('description'))
        avatar_url = self.extract_blob_cid(record.get('avatar'))
        created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))

        try:
            await conn.execute(
                """
                INSERT INTO feed_generators (uri, cid, creator_did, did, display_name, description, avatar_url, created_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                ON CONFLICT (uri) DO UPDATE SET
                    cid = EXCLUDED.cid,
                    did = EXCLUDED.did,
                    display_name = EXCLUDED.display_name,
                    description = EXCLUDED.description,
                    avatar_url = EXCLUDED.avatar_url,
                    indexed_at = NOW()
                """,
                uri,
                cid,
                creator_did,
                did,
                display_name,
                description,
                avatar_url,
                created_at,
            )
            logger.debug(f"Upserted feed generator: {uri}")
        except Exception as e:
            logger.error(f"Error upserting feed generator {uri}: {e}")

    async def process_starter_pack(
        self,
        conn: asyncpg.Connection,
        uri: str,
        cid: str,
        creator_did: str,
        record: Dict[str, Any],
    ):
        """Process starter pack creation or update"""
        await self.ensure_user(conn, creator_did)

        name = sanitize_str(record.get('name', '')) or ''
        description = sanitize_str(record.get('description'))
        list_uri = sanitize_str(record.get('list'))
        feeds = [
            f.get('uri') if isinstance(f, dict) else f
            for f in (record.get('feeds') or [])
            if (isinstance(f, dict) and isinstance(f.get('uri'), str)) or isinstance(f, str)
        ]
        feeds_json = json.dumps(feeds) if feeds else None
        created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))

        try:
            await conn.execute(
                """
                INSERT INTO starter_packs (uri, cid, creator_did, name, description, list_uri, feeds, created_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
                ON CONFLICT (uri) DO UPDATE SET
                    cid = EXCLUDED.cid,
                    name = EXCLUDED.name,
                    description = EXCLUDED.description,
                    list_uri = EXCLUDED.list_uri,
                    feeds = EXCLUDED.feeds,
                    indexed_at = NOW()
                """,
                uri,
                cid,
                creator_did,
                name,
                description,
                list_uri,
                feeds_json,
                created_at,
            )
            logger.debug(f"Upserted starter pack: {uri}")
        except Exception as e:
            logger.error(f"Error upserting starter pack {uri}: {e}")

    async def process_labeler_service(
        self,
        conn: asyncpg.Connection,
        uri: str,
        cid: str,
        creator_did: str,
        record: Dict[str, Any],
    ):
        """Process labeler service creation or update"""
        await self.ensure_user(conn, creator_did)

        policies = record.get('policies', {'labelValues': [], 'labelValueDefinitions': []})
        policies_json = json.dumps(policies)
        created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))

        try:
            await conn.execute(
                """
                INSERT INTO labeler_services (uri, cid, creator_did, policies, created_at)
                VALUES ($1, $2, $3, $4::jsonb, $5)
                ON CONFLICT (uri) DO UPDATE SET
                    cid = EXCLUDED.cid,
                    policies = EXCLUDED.policies,
                    indexed_at = NOW()
                """,
                uri,
                cid,
                creator_did,
                policies_json,
                created_at,
            )
            logger.info(f"Upserted labeler service: {uri}")
        except Exception as e:
            logger.error(f"Error upserting labeler service {uri}: {e}")

    async def process_label(
        self,
        conn: asyncpg.Connection,
        uri: str,
        src: str,
        record: Dict[str, Any],
    ):
        """Process label creation or negation and record label_events for subscribeLabels"""
        subject = record.get('uri') or record.get('did') or record.get('subject')
        val = record.get('val', '')
        neg = bool(record.get('neg', False))
        created_at = self.safe_date(
            record.get('cts') or record.get('createdAt') or record.get('created_at')
        )

        if not subject or not val:
            return

        try:
            inserted_uri = await conn.fetchval(
                """
                INSERT INTO labels (uri, src, subject, val, neg, created_at)
                VALUES ($1, $2, $3, $4, $5, $6)
                ON CONFLICT (uri) DO NOTHING
                RETURNING uri
                """,
                uri,
                src,
                subject,
                val,
                neg,
                created_at,
            )
            if inserted_uri:
                await conn.execute(
                    """
                    INSERT INTO label_events (label_uri, action, created_at)
                    VALUES ($1, $2, NOW())
                    """,
                    inserted_uri,
                    'deleted' if neg else 'created',
                )
            logger.info(f"Applied label {val} (neg={neg}) to {subject} from {src}")
        except Exception as e:
            logger.error(f"Error applying label {uri}: {e}")

    async def process_verification(
        self,
        conn: asyncpg.Connection,
        uri: str,
        cid: str,
        creator_did: str,
        record: Dict[str, Any],
    ):
        """Process verification creation or update"""
        await self.ensure_user(conn, creator_did)

        subject_did = record.get('subject', creator_did)
        handle = sanitize_str(record.get('handle', '')) or ''
        verified_at = self.safe_date(
            record.get('verifiedAt') or record.get('verified_at') or record.get('createdAt')
        )
        created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))

        try:
            await conn.execute(
                """
                INSERT INTO verifications (uri, cid, subject_did, handle, verified_at, created_at)
                VALUES ($1, $2, $3, $4, $5, $6)
                ON CONFLICT (uri) DO UPDATE SET
                    cid = EXCLUDED.cid,
                    subject_did = EXCLUDED.subject_did,
                    handle = EXCLUDED.handle,
                    verified_at = EXCLUDED.verified_at,
                    indexed_at = NOW()
                """,
                uri,
                cid,
                subject_did,
                handle,
                verified_at,
                created_at,
            )
            logger.info(f"Upserted verification: {uri} for {subject_did}")
        except Exception as e:
            logger.error(f"Error upserting verification {uri}: {e}")

    async def process_generic_record(
        self,
        conn: asyncpg.Connection,
        uri: str,
        cid: str,
        author_did: str,
        record: Dict[str, Any],
    ):
        """Process actor.status, chat.bsky.actor.declaration, and custom/generic record types"""
        await self.ensure_user(conn, author_did)
        record_type = record.get('$type', 'unknown')
        created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))
        record_json = json.dumps(record)

        try:
            await conn.execute(
                """
                INSERT INTO generic_records (uri, cid, author_did, record_type, record, created_at)
                VALUES ($1, $2, $3, $4, $5::jsonb, $6)
                ON CONFLICT (uri) DO UPDATE SET
                    cid = EXCLUDED.cid,
                    record_type = EXCLUDED.record_type,
                    record = EXCLUDED.record,
                    indexed_at = NOW()
                """,
                uri,
                cid or uri,
                author_did,
                record_type,
                record_json,
                created_at,
            )
            logger.debug(f"Upserted generic record: {record_type} - {uri}")
        except Exception as e:
            logger.error(f"Error upserting generic record {uri}: {e}")

    async def capture_osint_tombstone(
        self,
        conn: asyncpg.Connection,
        uri: str,
        repo: str,
        collection: str,
        rkey: str,
        rev: Optional[str] = None,
        commit_cid: Optional[str] = None,
        seq: Optional[str] = None,
    ):
        """Archive deleted record snapshot into osint_tombstones when OSINT retention is enabled"""
        if os.getenv("OSINT_RETENTION_ENABLED", "true").lower() == "false":
            return
        try:
            last_cid: Optional[str] = None
            orig_created: Optional[datetime] = None
            snapshot: Optional[Dict[str, Any]] = None

            if collection == "app.bsky.feed.post":
                row = await conn.fetchrow(
                    "SELECT cid, text, langs, facets, embed, tags, parent_uri, root_uri, created_at FROM posts WHERE uri = $1",
                    uri,
                )
                if row:
                    last_cid = row["cid"]
                    orig_created = row["created_at"]
                    snapshot = {
                        "$type": "app.bsky.feed.post",
                        "text": row["text"],
                        "langs": row["langs"],
                        "parentUri": row["parent_uri"],
                        "rootUri": row["root_uri"],
                        "createdAt": row["created_at"].isoformat() if row["created_at"] else None,
                    }
            elif collection == "app.bsky.graph.follow":
                row = await conn.fetchrow(
                    "SELECT follower_did, following_did, created_at FROM follows WHERE uri = $1",
                    uri,
                )
                if row:
                    orig_created = row["created_at"]
                    snapshot = {
                        "$type": "app.bsky.graph.follow",
                        "followerDid": row["follower_did"],
                        "subject": row["following_did"],
                    }
            else:
                row = await conn.fetchrow(
                    "SELECT cid, record_type, record, created_at FROM generic_records WHERE uri = $1",
                    uri,
                )
                if row:
                    last_cid = row["cid"]
                    orig_created = row["created_at"]
                    rec_val = row["record"]
                    snapshot = json.loads(rec_val) if isinstance(rec_val, str) else rec_val

            await conn.execute(
                """
                INSERT INTO osint_tombstones (
                    uri, repo_did, collection, rkey, last_cid, record_snapshot,
                    original_created_at, deleted_in_rev, delete_commit_cid, delete_seq
                )
                VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
                """,
                uri,
                repo,
                collection,
                rkey,
                last_cid,
                json.dumps(snapshot) if snapshot is not None else None,
                orig_created,
                rev,
                commit_cid,
                str(seq) if seq is not None else None,
            )
        except Exception as e:
            logger.debug(f"OSINT tombstone capture skipped for {uri}: {e}")

    async def record_osint_commit_proof(
        self,
        conn: asyncpg.Connection,
        event_data: Dict[str, Any],
    ):
        """Archive verified commit proof metadata into osint_commit_proofs"""
        if os.getenv("OSINT_RETENTION_ENABLED", "true").lower() == "false":
            return
        repo = event_data.get("repo")
        proof = event_data.get("proof") if isinstance(event_data.get("proof"), dict) else {}
        commit_cid = proof.get("commitCid") or event_data.get("commitCid")
        rev = proof.get("rev") or event_data.get("rev")
        if not repo or not commit_cid or not rev:
            return
        try:
            ops_summary = [
                {
                    "action": str(o.get("action") or ""),
                    "path": str(o.get("path") or ""),
                    "cid": o.get("cid"),
                }
                for o in event_data.get("ops", [])
                if isinstance(o, dict)
            ]
            relay_time = (
                self.safe_date(event_data.get("time"))
                if isinstance(event_data.get("time"), str)
                else None
            )
            await conn.execute(
                """
                INSERT INTO osint_commit_proofs (
                    repo_did, commit_cid, rev, since_rev, mst_root_cid, prev_data_cid,
                    sig_base64, signing_did_key, signature_verified, seq, ops_summary,
                    car_slice_base64, relay_time
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
                ON CONFLICT (repo_did, commit_cid) DO NOTHING
                """,
                repo,
                commit_cid,
                rev,
                event_data.get("since"),
                proof.get("mstRootCid"),
                proof.get("prevDataCid"),
                proof.get("sigBase64"),
                proof.get("signingDidKey"),
                bool(proof.get("signatureVerified", False)),
                str(event_data["seq"]) if event_data.get("seq") is not None else None,
                json.dumps(ops_summary),
                proof.get("carSliceBase64"),
                relay_time,
            )
        except Exception as e:
            logger.debug(f"OSINT commit proof archive skipped for {repo}: {e}")

    async def process_delete(
        self,
        conn: asyncpg.Connection,
        uri: str,
        collection: str,
    ):
        """Process record deletion while preserving remaining viewer state fields and counts"""
        try:
            if collection == "app.bsky.feed.post":
                post_row = await conn.fetchrow(
                    "SELECT author_did, parent_uri FROM posts WHERE uri = $1",
                    uri,
                )
                quote_rows = await conn.fetch(
                    "SELECT quoted_uri FROM quotes WHERE post_uri = $1",
                    uri,
                )
                await conn.execute("DELETE FROM quotes WHERE post_uri = $1", uri)
                await conn.execute("DELETE FROM posts WHERE uri = $1", uri)
                await conn.execute("DELETE FROM feed_items WHERE uri = $1", uri)

                if post_row and post_row["parent_uri"]:
                    await conn.execute(
                        "UPDATE post_aggregations SET reply_count = GREATEST(reply_count - 1, 0), updated_at = NOW() WHERE post_uri = $1",
                        post_row["parent_uri"],
                    )
                    await self.invalidate_post_hydration_cache(post_row["parent_uri"])

                for q_row in quote_rows:
                    if q_row["quoted_uri"]:
                        await conn.execute(
                            "UPDATE post_aggregations SET quote_count = GREATEST(quote_count - 1, 0), updated_at = NOW() WHERE post_uri = $1",
                            q_row["quoted_uri"],
                        )
                        await self.invalidate_post_hydration_cache(q_row["quoted_uri"])

                await self.invalidate_post_hydration_cache(
                    uri, post_row["author_did"] if post_row else None
                )

            elif collection == "app.bsky.feed.like":
                like = await conn.fetchrow(
                    "SELECT user_did, post_uri FROM likes WHERE uri = $1",
                    uri,
                )
                if like:
                    await conn.execute("DELETE FROM likes WHERE uri = $1", uri)
                    await conn.execute(
                        "UPDATE post_aggregations SET like_count = GREATEST(like_count - 1, 0), updated_at = NOW() WHERE post_uri = $1",
                        like["post_uri"],
                    )
                    await conn.execute(
                        "UPDATE post_viewer_states SET like_uri = NULL, updated_at = NOW() WHERE post_uri = $1 AND viewer_did = $2",
                        like["post_uri"],
                        like["user_did"],
                    )
                    await self.invalidate_post_hydration_cache(like["post_uri"], like["user_did"])

            elif collection == "app.bsky.feed.repost":
                repost = await conn.fetchrow(
                    "SELECT user_did, post_uri FROM reposts WHERE uri = $1",
                    uri,
                )
                if repost:
                    await conn.execute("DELETE FROM reposts WHERE uri = $1", uri)
                    await conn.execute("DELETE FROM feed_items WHERE uri = $1", uri)
                    await conn.execute(
                        "UPDATE post_aggregations SET repost_count = GREATEST(repost_count - 1, 0), updated_at = NOW() WHERE post_uri = $1",
                        repost["post_uri"],
                    )
                    await conn.execute(
                        "UPDATE post_viewer_states SET repost_uri = NULL, updated_at = NOW() WHERE post_uri = $1 AND viewer_did = $2",
                        repost["post_uri"],
                        repost["user_did"],
                    )
                    await self.invalidate_post_hydration_cache(repost["post_uri"], repost["user_did"])

            elif collection in ("app.bsky.bookmark", "community.lexicon.bookmarks.bookmark"):
                bookmark = await conn.fetchrow(
                    "SELECT user_did, post_uri FROM bookmarks WHERE uri = $1",
                    uri,
                )
                if bookmark:
                    await conn.execute("DELETE FROM bookmarks WHERE uri = $1", uri)
                    await conn.execute(
                        "UPDATE post_aggregations SET bookmark_count = GREATEST(bookmark_count - 1, 0), updated_at = NOW() WHERE post_uri = $1",
                        bookmark["post_uri"],
                    )
                    await conn.execute(
                        "UPDATE post_viewer_states SET bookmarked = false, updated_at = NOW() WHERE post_uri = $1 AND viewer_did = $2",
                        bookmark["post_uri"],
                        bookmark["user_did"],
                    )
                    await self.invalidate_post_hydration_cache(
                        bookmark["post_uri"], bookmark["user_did"]
                    )

            elif collection == "app.bsky.graph.follow":
                await conn.execute("DELETE FROM follows WHERE uri = $1", uri)

            elif collection == "app.bsky.graph.block":
                await conn.execute("DELETE FROM blocks WHERE uri = $1", uri)

            elif collection == "app.bsky.graph.list":
                await conn.execute("DELETE FROM lists WHERE uri = $1", uri)

            elif collection == "app.bsky.graph.listitem":
                await conn.execute("DELETE FROM list_items WHERE uri = $1", uri)

            elif collection == "app.bsky.feed.generator":
                await conn.execute("DELETE FROM feed_generators WHERE uri = $1", uri)

            elif collection == "app.bsky.graph.starterpack":
                await conn.execute("DELETE FROM starter_packs WHERE uri = $1", uri)

            elif collection == "app.bsky.labeler.service":
                await conn.execute("DELETE FROM labeler_services WHERE uri = $1", uri)

            elif collection in ("com.atproto.label.label", "com.atproto.label.record"):
                await conn.execute("DELETE FROM labels WHERE uri = $1", uri)

            elif collection == "app.bsky.graph.verification":
                await conn.execute("DELETE FROM verifications WHERE uri = $1", uri)

            elif collection == "app.bsky.feed.postgate":
                target_post_uri = uri.replace("/app.bsky.feed.postgate/", "/app.bsky.feed.post/")
                await conn.execute("DELETE FROM post_gates WHERE post_uri = $1", target_post_uri)
                await conn.execute("UPDATE posts SET has_post_gate = false WHERE uri = $1", target_post_uri)
                await self.invalidate_post_hydration_cache(target_post_uri)

            elif collection == "app.bsky.feed.threadgate":
                target_post_uri = uri.replace("/app.bsky.feed.threadgate/", "/app.bsky.feed.post/")
                await conn.execute("DELETE FROM thread_gates WHERE post_uri = $1", target_post_uri)
                await conn.execute("UPDATE posts SET has_thread_gate = false WHERE uri = $1", target_post_uri)
                await conn.execute("UPDATE posts SET violates_thread_gate = false WHERE root_uri = $1", target_post_uri)
                await self.invalidate_post_hydration_cache(target_post_uri)

            elif collection == "app.bsky.graph.listblock":
                await conn.execute("DELETE FROM list_blocks WHERE uri = $1", uri)

            elif collection == "app.bsky.actor.profile":
                author_did = self.extract_did_from_uri(uri)
                if author_did:
                    await conn.execute(
                        """
                        UPDATE users
                        SET display_name = NULL, description = NULL, avatar_url = NULL,
                            banner_url = NULL, pinned_post = NULL, profile_record = NULL, indexed_at = NOW()
                        WHERE did = $1
                        """,
                        author_did,
                    )

            else:
                await conn.execute("DELETE FROM generic_records WHERE uri = $1", uri)

            logger.debug(f"Deleted {collection}: {uri}")
        except Exception as e:
            logger.error(f"Error deleting {uri}: {e}")

    async def process_commit(self, event_data: Dict[str, Any]):
        """Process a commit event from Redis"""
        repo = event_data.get('repo')
        ops = event_data.get('ops', [])
        rev = event_data.get('rev')

        if not repo or not ops:
            return

        async with self.db.acquire() as conn:
            await self.record_osint_commit_proof(conn, event_data)
            if isinstance(rev, str) and rev:
                prev_rev = await conn.fetchval(
                    "SELECT repo_rev FROM users WHERE did = $1",
                    repo,
                )
                if prev_rev and not self.is_monotonic_rev(prev_rev, rev, allow_equal=True):
                    logger.warning(
                        f"Skipping stale commit for {repo}: incoming rev {rev} < stored rev {prev_rev}"
                    )
                    return
                await self.ensure_user(conn, repo)
                await conn.execute(
                    "UPDATE users SET repo_rev = $1 WHERE did = $2",
                    rev,
                    repo,
                )
            for op in ops:
                action = op.get('action')
                path = op.get('path')
                record = op.get('record')
                cid = op.get('cid')

                if not path:
                    continue

                collection = path.split("/")[0]
                uri = f"at://{repo}/{path}"
                is_update = action == "update"

                try:
                    async with conn.transaction():
                        if action in ["create", "update"] and isinstance(record, dict):
                            record_type = record.get('$type') or collection
                            if '$type' not in record:
                                record = {**record, '$type': record_type}

                            if record_type == "app.bsky.feed.post":
                                await self.process_post(conn, uri, cid or uri, repo, record, is_update=is_update)

                            elif record_type == "app.bsky.feed.like":
                                subject = record.get('subject') or {}
                                post_uri = subject.get('uri') if isinstance(subject, dict) else None
                                subject_cid = subject.get('cid') if isinstance(subject, dict) else None
                                via = record.get('via') if isinstance(record.get('via'), dict) else None
                                if post_uri:
                                    created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))
                                    await self.process_like(conn, uri, repo, post_uri, created_at, cid, subject_cid, via)

                            elif record_type == "app.bsky.feed.repost":
                                subject = record.get('subject') or {}
                                post_uri = subject.get('uri') if isinstance(subject, dict) else None
                                subject_cid = subject.get('cid') if isinstance(subject, dict) else None
                                via = record.get('via') if isinstance(record.get('via'), dict) else None
                                if post_uri:
                                    created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))
                                    await self.process_repost(
                                        conn, uri, repo, post_uri, cid or uri, created_at, subject_cid, via
                                    )

                            elif record_type in ("app.bsky.bookmark", "community.lexicon.bookmarks.bookmark"):
                                subject = record.get('subject')
                                post_uri = (
                                    subject.get('uri')
                                    if isinstance(subject, dict)
                                    else (subject if isinstance(subject, str) else None)
                                )
                                if post_uri:
                                    created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))
                                    await self.process_bookmark(conn, uri, repo, post_uri, created_at)

                            elif record_type == "app.bsky.graph.follow":
                                following_did = record.get('subject')
                                if isinstance(following_did, str) and following_did:
                                    created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))
                                    await self.process_follow(conn, uri, repo, following_did, created_at, cid)

                            elif record_type == "app.bsky.graph.block":
                                blocked_did = record.get('subject')
                                if isinstance(blocked_did, str) and blocked_did:
                                    created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))
                                    await self.process_block(conn, uri, repo, blocked_did, created_at)

                            elif record_type == "app.bsky.graph.listblock":
                                list_uri = record.get('subject')
                                if isinstance(list_uri, str) and list_uri:
                                    created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))
                                    await self.process_list_block(conn, uri, repo, list_uri, created_at)

                            elif record_type == "app.bsky.actor.profile":
                                await self.process_profile(conn, repo, record)

                            elif record_type == "app.bsky.graph.list":
                                await self.process_list(conn, uri, cid or uri, repo, record)

                            elif record_type == "app.bsky.graph.listitem":
                                list_uri = record.get('list')
                                subject_did = record.get('subject')
                                if list_uri and subject_did:
                                    created_at = self.safe_date(record.get('createdAt') or record.get('created_at'))
                                    await self.process_list_item(conn, uri, cid or uri, list_uri, subject_did, created_at)

                            elif record_type == "app.bsky.feed.generator":
                                await self.process_feed_generator(conn, uri, cid or uri, repo, record)

                            elif record_type == "app.bsky.graph.starterpack":
                                await self.process_starter_pack(conn, uri, cid or uri, repo, record)

                            elif record_type == "app.bsky.labeler.service":
                                await self.process_labeler_service(conn, uri, cid or uri, repo, record)

                            elif record_type in ("com.atproto.label.label", "com.atproto.label.record"):
                                await self.process_label(conn, uri, repo, record)

                            elif record_type == "app.bsky.graph.verification":
                                await self.process_verification(conn, uri, cid or uri, repo, record)

                            elif record_type == "app.bsky.feed.postgate":
                                await self.process_post_gate(conn, uri, repo, record)

                            elif record_type == "app.bsky.feed.threadgate":
                                await self.process_thread_gate(conn, uri, repo, record)

                            else:
                                # Stores app.bsky.actor.status, chat.bsky.actor.declaration,
                                # app.bsky.notification.declaration, and all new/custom lexicons
                                await self.process_generic_record(conn, uri, cid or uri, repo, record)

                        elif action == "delete":
                            rkey_part = "/".join(path.split("/")[1:])
                            proof_obj = event_data.get("proof") if isinstance(event_data.get("proof"), dict) else {}
                            await self.capture_osint_tombstone(
                                conn,
                                uri,
                                repo,
                                collection,
                                rkey_part,
                                rev=rev if isinstance(rev, str) else None,
                                commit_cid=proof_obj.get("commitCid") or event_data.get("commitCid"),
                                seq=event_data.get("seq"),
                            )
                            await self.process_delete(conn, uri, collection)

                except Exception as e:
                    logger.error(f"Error processing {action} {uri}: {e}")
                    continue

        self.event_count += 1
        if self.event_count % 1000 == 0:
            elapsed = time.time() - self.start_time
            rate = self.event_count / elapsed if elapsed > 0 else 0
            logger.info(
                f"Processed {self.event_count:,} events "
                f"(~{rate:.0f} events/sec)"
            )

    async def process_identity(self, event_data: Dict[str, Any]):
        """Process identity event without overwriting valid handles with missing/did: values"""
        did = event_data.get('did')
        raw_handle = event_data.get('handle')
        handle = (
            raw_handle.strip()
            if isinstance(raw_handle, str)
            and raw_handle.strip()
            and not raw_handle.strip().startswith('did:')
            and raw_handle.strip() != 'handle.invalid'
            else None
        )

        if not did:
            return

        async with self.db.acquire() as conn:
            try:
                if handle:
                    prev_handle = await conn.fetchval("SELECT handle FROM users WHERE did = $1", did)
                    await conn.execute(
                        """
                        INSERT INTO users (
                            did, handle, search_vector, created_at, indexed_at
                        )
                        VALUES ($1, $2::varchar, to_tsvector('simple', ($2::varchar)::text), NOW(), NOW())
                        ON CONFLICT (did) DO UPDATE SET
                            handle = EXCLUDED.handle,
                            search_vector = to_tsvector(
                                'simple',
                                COALESCE(EXCLUDED.handle, '')::text || ' ' || COALESCE(users.display_name, '')::text || ' ' || COALESCE(users.description, '')
                            ),
                            indexed_at = NOW()
                        """,
                        did,
                        handle,
                    )
                    if (
                        os.getenv("OSINT_RETENTION_ENABLED", "true").lower() != "false"
                        and handle != prev_handle
                    ):
                        clean_prev = (
                            prev_handle
                            if prev_handle and prev_handle != "handle.invalid"
                            else None
                        )
                        await conn.execute(
                            """
                            INSERT INTO osint_identity_events (did, event_type, handle, previous_handle)
                            VALUES ($1, 'handle_change', $2, $3)
                            """,
                            did,
                            handle,
                            clean_prev,
                        )
                    if self.redis_client:
                        try:
                            async for key in self.redis_client.scan_iter(match=f"hydration:post:at://{did}/*"):
                                await self.redis_client.delete(key)
                        except Exception:
                            pass
                    logger.debug(f"Updated handle: {did} -> {handle}")
                else:
                    await self.ensure_user(conn, did)
            except Exception as e:
                logger.error(f"Error updating identity {did}: {e}")

    async def process_account(self, event_data: Dict[str, Any]):
        """Process account status event (active / takedown / deactivated / suspended)"""
        did = event_data.get('did')
        if not did:
            return
        active = bool(event_data.get('active', True))
        raw_status = event_data.get('status')
        status = None if active else (raw_status if isinstance(raw_status, str) and raw_status else 'deactivated')

        async with self.db.acquire() as conn:
            try:
                await conn.execute(
                    """
                    INSERT INTO users (did, handle, active, status, created_at, indexed_at)
                    VALUES ($1, 'handle.invalid', $2, $3, NOW(), NOW())
                    ON CONFLICT (did) DO UPDATE SET
                        active = EXCLUDED.active,
                        status = EXCLUDED.status,
                        indexed_at = NOW()
                    """,
                    did,
                    active,
                    status,
                )
                logger.debug(f"Account event processed: {did} - active={active}, status={status}")
            except Exception as e:
                logger.error(f"Error updating account status {did}: {e}")

    async def process_sync(self, event_data: Dict[str, Any]):
        """Process ATProto Sync v1.1 #sync event"""
        did = event_data.get('did')
        rev = event_data.get('rev')
        if not did:
            return
        async with self.db.acquire() as conn:
            await self.ensure_user(conn, did)
            if isinstance(rev, str) and rev:
                prev_rev = await conn.fetchval("SELECT repo_rev FROM users WHERE did = $1", did)
                if not prev_rev or self.is_monotonic_rev(prev_rev, rev, allow_equal=True):
                    await conn.execute("UPDATE users SET repo_rev = $1 WHERE did = $2", rev, did)


class RedisConsumerWorker:
    """Worker that consumes from Redis streams and processes to PostgreSQL"""

    def __init__(
        self,
        redis_url: str,
        database_url: str,
        stream_key: str = "firehose:events",
        consumer_group: str = "firehose-processors",
        consumer_id: str = "python-worker",
        db_pool_size: int = 20,
        batch_size: int = 10,
        parallel_consumers: int = 5,
    ):
        self.redis_url = redis_url
        self.database_url = database_url
        self.stream_key = stream_key
        self.consumer_group = consumer_group
        self.consumer_id = consumer_id
        self.db_pool_size = db_pool_size
        self.batch_size = batch_size
        self.parallel_consumers = parallel_consumers

        self.redis_client: Optional[redis.Redis] = None
        self.db_pool: Optional[DatabasePool] = None
        self.event_processor: Optional[EventProcessor] = None
        self.running = False

        # Per-repo / per-record locks to preserve event ordering across parallel pipelines
        self._key_locks: Dict[str, asyncio.Lock] = {}

        # Cluster metrics tracking (matches TypeScript "cluster:metrics" key)
        self.metrics_key = "cluster:metrics"
        self.metrics_buffer = {
            "#commit": 0,
            "#identity": 0,
            "#account": 0,
            "#sync": 0,
            "totalEvents": 0,
            "errors": 0,
        }
        self.last_metrics_flush = time.time()
        self.metrics_flush_interval = 0.5  # Flush every 500ms

    @staticmethod
    def extract_ordering_keys(event_type: Optional[str], event_data: Dict[str, Any]) -> List[str]:
        """Extract sorted unique lock keys so concurrent pipelines serialize conflicting ops"""
        keys: Set[str] = set()
        if event_type == "commit":
            repo = event_data.get("repo")
            if isinstance(repo, str) and repo:
                keys.add(repo)
            for op in event_data.get("ops", []) or []:
                if not isinstance(op, dict):
                    continue
                path = op.get("path")
                if isinstance(repo, str) and isinstance(path, str) and path:
                    keys.add(f"at://{repo}/{path}")
                rec = op.get("record")
                if isinstance(rec, dict):
                    subj = rec.get("subject")
                    if isinstance(subj, str) and subj:
                        keys.add(subj)
                    elif isinstance(subj, dict) and isinstance(subj.get("uri"), str):
                        keys.add(subj["uri"])
                    for field in ("post", "list"):
                        val = rec.get(field)
                        if isinstance(val, str) and val:
                            keys.add(val)
                    reply = rec.get("reply")
                    if isinstance(reply, dict):
                        for branch in ("parent", "root"):
                            b_obj = reply.get(branch)
                            if isinstance(b_obj, dict) and isinstance(b_obj.get("uri"), str):
                                keys.add(b_obj["uri"])
                    quoted = EventProcessor.extract_quoted_ref(rec.get("embed"))
                    if quoted and quoted.get("uri"):
                        keys.add(quoted["uri"])
        else:
            did = event_data.get("did")
            if isinstance(did, str) and did:
                keys.add(did)
        return sorted(keys)

    @asynccontextmanager
    async def ordered_key_locks(self, keys: List[str]):
        """Acquire per-key asyncio.Locks in deterministic sorted order to avoid deadlocks and races"""
        locks: List[asyncio.Lock] = []
        for k in keys:
            lock = self._key_locks.get(k)
            if lock is None:
                lock = asyncio.Lock()
                self._key_locks[k] = lock
            locks.append(lock)

        for lock in locks:
            await lock.acquire()
        try:
            yield
        finally:
            for lock in reversed(locks):
                lock.release()
            # Opportunistically prune idle lock map if large
            if len(self._key_locks) > 20000:
                idle_keys = [k for k, lk in list(self._key_locks.items())[:5000] if not lk.locked()]
                for ik in idle_keys:
                    self._key_locks.pop(ik, None)

    async def initialize(self):
        """Initialize connections"""
        logger.info("Initializing Redis consumer worker...")

        logger.info(f"Connecting to Redis at {self.redis_url}...")
        self.redis_client = redis.from_url(
            self.redis_url,
            decode_responses=True,
            socket_keepalive=True,
        )
        await self.redis_client.ping()
        logger.info("Connected to Redis")

        try:
            await self.redis_client.xgroup_create(
                self.stream_key,
                self.consumer_group,
                id="0",
                mkstream=True,
            )
            logger.info(f"Created consumer group: {self.consumer_group}")
        except redis.ResponseError as e:
            if "BUSYGROUP" in str(e):
                logger.info(f"Consumer group {self.consumer_group} already exists")
            else:
                raise

        self.db_pool = DatabasePool(self.database_url, self.db_pool_size)
        await self.db_pool.connect()

        self.event_processor = EventProcessor(self.db_pool, self.redis_client)

        asyncio.create_task(self.flush_metrics_periodically())
        logger.info("Worker initialized successfully")

    async def flush_metrics_periodically(self):
        """Periodically flush metrics buffer to Redis"""
        while self.running:
            try:
                await asyncio.sleep(self.metrics_flush_interval)
                await self.flush_metrics()
            except Exception as e:
                logger.error(f"Error in metrics flush task: {e}")

    async def flush_metrics(self):
        """Flush buffered metrics to Redis cluster-wide metrics"""
        if not self.redis_client:
            return
        if self.metrics_buffer["totalEvents"] == 0 and self.metrics_buffer["errors"] == 0:
            return

        try:
            pipeline = self.redis_client.pipeline()
            for key in ("totalEvents", "#commit", "#identity", "#account", "#sync", "errors"):
                if self.metrics_buffer[key] > 0:
                    pipeline.hincrby(self.metrics_key, key, self.metrics_buffer[key])

            await pipeline.execute()

            for key in self.metrics_buffer:
                self.metrics_buffer[key] = 0
        except Exception as e:
            logger.error(f"Error flushing metrics to Redis: {e}")

    def increment_cluster_metric(self, event_type: str):
        metric_type = f"#{event_type}"
        if metric_type in self.metrics_buffer:
            self.metrics_buffer[metric_type] += 1
            self.metrics_buffer["totalEvents"] += 1

    def increment_cluster_error(self):
        self.metrics_buffer["errors"] += 1

    async def consume_events(self, pipeline_id: int):
        """Consumer pipeline - runs in parallel with per-key ordering serialization"""
        consumer_name = f"{self.consumer_id}-{pipeline_id}"
        logger.info(f"Starting consumer pipeline {pipeline_id}: {consumer_name}")

        while self.running:
            try:
                results = await self.redis_client.xreadgroup(
                    groupname=self.consumer_group,
                    consumername=consumer_name,
                    streams={self.stream_key: ">"},
                    count=self.batch_size,
                    block=100,
                )

                if not results:
                    continue

                for _stream_name, messages in results:
                    for message_id, fields in messages:
                        success = False
                        try:
                            event_type = fields.get('type')
                            event_data = json.loads(fields.get('data', '{}'))
                            lock_keys = self.extract_ordering_keys(event_type, event_data)

                            async with self.ordered_key_locks(lock_keys):
                                if event_type == "commit":
                                    await self.event_processor.process_commit(event_data)
                                    success = True
                                elif event_type == "identity":
                                    await self.event_processor.process_identity(event_data)
                                    success = True
                                elif event_type == "account":
                                    await self.event_processor.process_account(event_data)
                                    success = True
                                elif event_type == "sync":
                                    await self.event_processor.process_sync(event_data)
                                    success = True

                            if success and event_type:
                                self.increment_cluster_metric(event_type)

                            await self.redis_client.xack(
                                self.stream_key,
                                self.consumer_group,
                                message_id,
                            )

                        except Exception as e:
                            logger.error(f"Error processing message {message_id}: {e}")
                            self.increment_cluster_error()
                            await self.redis_client.xack(
                                self.stream_key,
                                self.consumer_group,
                                message_id,
                            )

            except redis.ResponseError as e:
                if "NOGROUP" in str(e):
                    logger.warning("Consumer group missing, recreating...")
                    await asyncio.sleep(1)
                    await self.initialize()
                else:
                    logger.error(f"Redis error in pipeline {pipeline_id}: {e}")
                    await asyncio.sleep(1)

            except Exception as e:
                logger.error(f"Error in consumer pipeline {pipeline_id}: {e}")
                await asyncio.sleep(1)

    async def run(self):
        """Run the worker with multiple parallel consumer pipelines"""
        self.running = True
        logger.info(f"Starting {self.parallel_consumers} parallel consumer pipelines...")

        tasks = [
            asyncio.create_task(self.consume_events(i))
            for i in range(self.parallel_consumers)
        ]

        try:
            await asyncio.gather(*tasks)
        except asyncio.CancelledError:
            logger.info("Consumer tasks cancelled")

    async def stop(self):
        """Gracefully stop the worker"""
        logger.info("Stopping Redis consumer worker...")
        self.running = False

        await self.flush_metrics()

        if self.redis_client:
            await self.redis_client.close()

        if self.db_pool:
            await self.db_pool.close()

        logger.info("Worker stopped")


async def main():
    """Main entry point"""
    redis_url = os.getenv("REDIS_URL", "redis://localhost:6379")
    database_url = os.getenv("DATABASE_URL", "postgresql://postgres:password@localhost:5432/atproto")
    stream_key = os.getenv("REDIS_STREAM_KEY", "firehose:events")
    consumer_group = os.getenv("REDIS_CONSUMER_GROUP", "firehose-processors")
    consumer_id = os.getenv("CONSUMER_ID", "python-worker")
    db_pool_size = int(os.getenv("DB_POOL_SIZE", "20"))
    batch_size = int(os.getenv("BATCH_SIZE", "10"))
    parallel_consumers = int(os.getenv("PARALLEL_CONSUMERS", "5"))

    logger.info("=" * 60)
    logger.info("Python Redis Consumer Worker")
    logger.info("Replaces 32 TypeScript workers with single process")
    logger.info("=" * 60)
    logger.info(f"Redis URL:            {redis_url}")
    logger.info(f"Stream Key:           {stream_key}")
    logger.info(f"Consumer Group:       {consumer_group}")
    logger.info(f"Consumer ID:          {consumer_id}")
    logger.info(f"Database Pool:        {db_pool_size} connections")
    logger.info(f"Parallel Consumers:   {parallel_consumers}")
    logger.info(f"Batch Size:           {batch_size}")
    logger.info("=" * 60)

    worker = RedisConsumerWorker(
        redis_url=redis_url,
        database_url=database_url,
        stream_key=stream_key,
        consumer_group=consumer_group,
        consumer_id=consumer_id,
        db_pool_size=db_pool_size,
        batch_size=batch_size,
        parallel_consumers=parallel_consumers,
    )

    await worker.initialize()

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()

    def signal_handler():
        logger.info("Received shutdown signal")
        worker.running = False
        stop_event.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, signal_handler)
        except NotImplementedError:
            pass

    run_task = asyncio.create_task(worker.run())
    stop_task = asyncio.create_task(stop_event.wait())
    try:
        done, pending = await asyncio.wait(
            [run_task, stop_task],
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in pending:
            task.cancel()
    except KeyboardInterrupt:
        logger.info("Keyboard interrupt received")
    finally:
        await worker.stop()


if __name__ == "__main__":
    asyncio.run(main())
