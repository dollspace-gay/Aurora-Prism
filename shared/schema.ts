import { sql } from 'drizzle-orm';
import {
  pgTable,
  text,
  varchar,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
  serial,
  boolean,
  integer,
  bigint,
  customType,
} from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { createInsertSchema } from 'drizzle-zod';
import { z } from 'zod';

// Custom type for PostgreSQL tsvector (full-text search)
const tsvector = customType<{ data: string }>({
  dataType() {
    return 'tsvector';
  },
});

// Users table - stores AT Protocol user profiles
export const users = pgTable(
  'users',
  {
    did: varchar('did', { length: 255 }).primaryKey(),
    handle: varchar('handle', { length: 255 }).notNull(),
    displayName: varchar('display_name', { length: 255 }),
    avatarUrl: text('avatar_url'),
    bannerUrl: text('banner_url'),
    description: text('description'),
    profileRecord: jsonb('profile_record'),
    pinnedPost: jsonb('pinned_post'), // {uri: string, cid: string} for pinned post
    active: boolean('active').default(true).notNull(),
    status: varchar('status', { length: 32 }), // takendown, suspended, deactivated, deleted, throttled, desynchronized
    repoRev: varchar('repo_rev', { length: 64 }), // Monotonic Repo v3 TID revision watermark
    verifiedPhoneHash: varchar('verified_phone_hash', { length: 128 }), // SHA-256 hash of verified E.164 phone for contact sync
    searchVector: tsvector('search_vector'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    handleIdx: index('idx_users_handle').on(table.handle),
    createdAtIdx: index('idx_users_created_at').on(table.createdAt),
    searchVectorIdx: index('idx_users_search_vector').using(
      'gin',
      table.searchVector
    ),
  })
);

// Posts table - stores feed posts
export const posts = pgTable(
  'posts',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    cid: varchar('cid', { length: 255 }).notNull(),
    authorDid: varchar('author_did', { length: 255 }).notNull(), // No FK - can reference external users
    text: text('text').notNull(),
    langs: jsonb('langs'), // Language tags (can be array or single string)
    parentUri: varchar('parent_uri', { length: 512 }),
    parentCid: varchar('parent_cid', { length: 255 }), // CID of parent post in reply
    rootUri: varchar('root_uri', { length: 512 }),
    rootCid: varchar('root_cid', { length: 255 }), // CID of root post in reply thread
    embed: jsonb('embed'),
    facets: jsonb('facets'), // Rich text facets (links, mentions, hashtags)
    violatesThreadGate: boolean('violates_thread_gate')
      .default(false)
      .notNull(),
    violatesEmbeddingRules: boolean('violates_embedding_rules')
      .default(false)
      .notNull(),
    hasThreadGate: boolean('has_thread_gate').default(false).notNull(),
    hasPostGate: boolean('has_post_gate').default(false).notNull(),
    tags: jsonb('tags')
      .default(sql`'[]'::jsonb`)
      .notNull(),
    searchVector: tsvector('search_vector'),
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
    commitTime: timestamp('commit_time'), // Time from the firehose commit event
    commitSeq: varchar('commit_seq', { length: 32 }), // Sequence number from firehose
    commitRev: varchar('commit_rev', { length: 64 }), // Revision identifier
  },
  (table) => ({
    authorIdx: index('idx_posts_author_did').on(table.authorDid),
    indexedAtIdx: index('idx_posts_indexed_at').on(table.indexedAt),
    // Composite index for timeline queries (sort by createdAt DESC, filter by author)
    createdAtAuthorIdx: index('idx_posts_created_at_author').on(
      table.createdAt.desc(),
      table.authorDid
    ),
    parentIdx: index('idx_posts_parent_uri').on(table.parentUri),
    rootIdx: index('idx_posts_root_uri').on(table.rootUri),
    searchVectorIdx: index('idx_posts_search_vector').using(
      'gin',
      table.searchVector
    ),
    // Composite index for backfill operations processing posts sequentially
    commitSeqTimeIdx: index('idx_posts_commit_seq_time').on(
      table.commitSeq,
      table.commitTime
    ),
  })
);

// Feed items table - tracks different types of content in feeds (posts, reposts, replies)
export const feedItems = pgTable(
  'feed_items',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(), // URI of the feed item (post or repost)
    postUri: varchar('post_uri', { length: 512 }).notNull(), // URI of the original post
    originatorDid: varchar('originator_did', { length: 255 }).notNull(), // DID of the user who created this feed item
    type: varchar('type', { length: 32 }).notNull(), // 'post', 'repost', 'reply'
    sortAt: timestamp('sort_at').notNull(), // Timestamp for sorting (createdAt for posts, createdAt for reposts)
    cid: varchar('cid', { length: 255 }).notNull(), // CID of the record
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    originatorIdx: index('idx_feed_items_originator').on(table.originatorDid),
    postIdx: index('idx_feed_items_post').on(table.postUri),
    sortAtIdx: index('idx_feed_items_sort_at').on(table.sortAt),
    typeIdx: index('idx_feed_items_type').on(table.type),
    // Composite index for timeline queries - DESC order is critical for performance
    originatorSortIdx: index('idx_feed_items_originator_sort').on(
      table.originatorDid,
      table.sortAt.desc()
    ),
  })
);

// Post aggregations table - stores counts for posts
export const postAggregations = pgTable(
  'post_aggregations',
  {
    postUri: varchar('post_uri', { length: 512 }).primaryKey(),
    likeCount: integer('like_count').default(0).notNull(),
    repostCount: integer('repost_count').default(0).notNull(),
    replyCount: integer('reply_count').default(0).notNull(),
    bookmarkCount: integer('bookmark_count').default(0).notNull(),
    quoteCount: integer('quote_count').default(0).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    likeCountIdx: index('idx_post_aggregations_like_count').on(table.likeCount),
    repostCountIdx: index('idx_post_aggregations_repost_count').on(
      table.repostCount
    ),
    replyCountIdx: index('idx_post_aggregations_reply_count').on(
      table.replyCount
    ),
    bookmarkCountIdx: index('idx_post_aggregations_bookmark_count').on(
      table.bookmarkCount
    ),
    quoteCountIdx: index('idx_post_aggregations_quote_count').on(
      table.quoteCount
    ),
  })
);

// Post viewer states table - stores viewer-specific state for posts
export const postViewerStates = pgTable(
  'post_viewer_states',
  {
    postUri: varchar('post_uri', { length: 512 }).notNull(),
    viewerDid: varchar('viewer_did', { length: 255 }).notNull(),
    likeUri: varchar('like_uri', { length: 512 }),
    repostUri: varchar('repost_uri', { length: 512 }),
    bookmarked: boolean('bookmarked').default(false).notNull(),
    threadMuted: boolean('thread_muted').default(false).notNull(),
    replyDisabled: boolean('reply_disabled').default(false).notNull(),
    embeddingDisabled: boolean('embedding_disabled').default(false).notNull(),
    pinned: boolean('pinned').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    postViewerIdx: uniqueIndex('idx_post_viewer_states_post_viewer').on(
      table.postUri,
      table.viewerDid
    ),
    postIdx: index('idx_post_viewer_states_post').on(table.postUri),
    viewerIdx: index('idx_post_viewer_states_viewer').on(table.viewerDid),
  })
);

// Thread contexts table - stores thread-specific context
export const threadContexts = pgTable(
  'thread_contexts',
  {
    postUri: varchar('post_uri', { length: 512 }).primaryKey(),
    rootAuthorLikeUri: varchar('root_author_like_uri', { length: 512 }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    rootAuthorLikeIdx: index('idx_thread_contexts_root_author_like').on(
      table.rootAuthorLikeUri
    ),
  })
);

// Likes table
export const likes = pgTable(
  'likes',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    userDid: varchar('user_did', { length: 255 }).notNull(), // No FK - can reference external users
    postUri: varchar('post_uri', { length: 512 }).notNull(), // No FK - can reference external posts
    subjectCid: varchar('subject_cid', { length: 255 }), // CID of the liked post
    via: jsonb('via'), // Optional: {cid, uri} of item that led to this like (e.g., from a repost)
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
    commitTime: timestamp('commit_time'), // Time from the firehose commit event
    commitSeq: varchar('commit_seq', { length: 32 }), // Sequence number from firehose
    commitRev: varchar('commit_rev', { length: 64 }), // Revision identifier
  },
  (table) => ({
    userIdx: index('idx_likes_user_did').on(table.userDid),
    postIdx: index('idx_likes_post_uri').on(table.postUri),
    uniqueLike: uniqueIndex('unique_like_user_post').on(
      table.userDid,
      table.postUri
    ),
  })
);

// Reposts table
export const reposts = pgTable(
  'reposts',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    userDid: varchar('user_did', { length: 255 }).notNull(), // No FK - can reference external users
    postUri: varchar('post_uri', { length: 512 }).notNull(), // No FK - can reference external posts
    subjectCid: varchar('subject_cid', { length: 255 }), // CID of the reposted post
    via: jsonb('via'), // Optional: {cid, uri} of item that led to this repost
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
    commitTime: timestamp('commit_time'), // Time from the firehose commit event
    commitSeq: varchar('commit_seq', { length: 32 }), // Sequence number from firehose
    commitRev: varchar('commit_rev', { length: 64 }), // Revision identifier
  },
  (table) => ({
    userIdx: index('idx_reposts_user_did').on(table.userDid),
    postIdx: index('idx_reposts_post_uri').on(table.postUri),
    uniqueRepost: uniqueIndex('unique_repost_user_post').on(
      table.userDid,
      table.postUri
    ),
  })
);

// Bookmarks table (unspecced but widely used by clients)
export const bookmarks = pgTable(
  'bookmarks',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    userDid: varchar('user_did', { length: 255 }).notNull(), // No FK - can reference external users
    postUri: varchar('post_uri', { length: 512 }).notNull(), // No FK - can reference external posts
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    userIdx: index('idx_bookmarks_user_did').on(table.userDid),
    postIdx: index('idx_bookmarks_post_uri').on(table.postUri),
    uniqueBookmark: uniqueIndex('unique_bookmark_user_post').on(
      table.userDid,
      table.postUri
    ),
  })
);

// Quotes table - tracks quote posts
export const quotes = pgTable(
  'quotes',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    cid: varchar('cid', { length: 255 }).notNull(),
    postUri: varchar('post_uri', { length: 512 }).notNull(), // The quote post URI
    quotedUri: varchar('quoted_uri', { length: 512 }).notNull(), // The URI of the quoted post
    quotedCid: varchar('quoted_cid', { length: 255 }),
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    postIdx: index('idx_quotes_post').on(table.postUri),
    quotedIdx: index('idx_quotes_quoted').on(table.quotedUri),
    uniqueQuote: uniqueIndex('unique_quote_post_quoted').on(
      table.postUri,
      table.quotedUri
    ),
  })
);

// Follows table
export const follows = pgTable(
  'follows',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    followerDid: varchar('follower_did', { length: 255 }).notNull(), // No FK - can reference external users
    followingDid: varchar('following_did', { length: 255 }).notNull(), // No FK - can reference external users
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
    commitTime: timestamp('commit_time'), // Time from the firehose commit event
    commitSeq: varchar('commit_seq', { length: 32 }), // Sequence number from firehose
    commitRev: varchar('commit_rev', { length: 64 }), // Revision identifier
  },
  (table) => ({
    followerIdx: index('idx_follows_follower').on(table.followerDid),
    followingIdx: index('idx_follows_following').on(table.followingDid),
    uniqueFollow: uniqueIndex('unique_follow_follower_following').on(
      table.followerDid,
      table.followingDid
    ),
  })
);

// Blocks table
export const blocks = pgTable(
  'blocks',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    blockerDid: varchar('blocker_did', { length: 255 }).notNull(), // No FK - can reference external users
    blockedDid: varchar('blocked_did', { length: 255 }).notNull(), // No FK - can reference external users
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
    commitTime: timestamp('commit_time'), // Time from the firehose commit event
    commitSeq: varchar('commit_seq', { length: 32 }), // Sequence number from firehose
    commitRev: varchar('commit_rev', { length: 64 }), // Revision identifier
  },
  (table) => ({
    blockerIdx: index('idx_blocks_blocker').on(table.blockerDid),
    blockedIdx: index('idx_blocks_blocked').on(table.blockedDid),
    uniqueBlock: uniqueIndex('unique_block_blocker_blocked').on(
      table.blockerDid,
      table.blockedDid
    ),
  })
);

// Mutes table - user mutes (soft blocks)
export const mutes = pgTable(
  'mutes',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    muterDid: varchar('muter_did', { length: 255 }).notNull(), // No FK - can reference external users
    mutedDid: varchar('muted_did', { length: 255 }).notNull(), // No FK - can reference external users
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    muterIdx: index('idx_mutes_muter').on(table.muterDid),
    mutedIdx: index('idx_mutes_muted').on(table.mutedDid),
    uniqueMute: uniqueIndex('unique_mute_muter_muted').on(
      table.muterDid,
      table.mutedDid
    ),
  })
);

// List mutes table - muted lists
export const listMutes = pgTable(
  'list_mutes',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    muterDid: varchar('muter_did', { length: 255 }).notNull(), // No FK - can reference external users
    listUri: varchar('list_uri', { length: 512 }).notNull(), // No FK - can reference external lists
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    muterIdx: index('idx_list_mutes_muter').on(table.muterDid),
    listIdx: index('idx_list_mutes_list').on(table.listUri),
    uniqueListMute: uniqueIndex('unique_list_mute').on(
      table.muterDid,
      table.listUri
    ),
  })
);

// List blocks table - blocked lists
export const listBlocks = pgTable(
  'list_blocks',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    blockerDid: varchar('blocker_did', { length: 255 }).notNull(), // No FK - can reference external users
    listUri: varchar('list_uri', { length: 512 }).notNull(), // No FK - can reference external lists
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    blockerIdx: index('idx_list_blocks_blocker').on(table.blockerDid),
    listIdx: index('idx_list_blocks_list').on(table.listUri),
    uniqueListBlock: uniqueIndex('unique_list_block').on(
      table.blockerDid,
      table.listUri
    ),
  })
);

// Thread mutes table - muted threads
export const threadMutes = pgTable(
  'thread_mutes',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    muterDid: varchar('muter_did', { length: 255 }).notNull(), // No FK - can reference external users
    threadRootUri: varchar('thread_root_uri', { length: 512 }).notNull(), // No FK - can reference external posts
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    muterIdx: index('idx_thread_mutes_muter').on(table.muterDid),
    threadIdx: index('idx_thread_mutes_thread').on(table.threadRootUri),
    uniqueThreadMute: uniqueIndex('unique_thread_mute').on(
      table.muterDid,
      table.threadRootUri
    ),
  })
);

// User preferences table - AT Protocol preferences
export const userPreferences = pgTable('user_preferences', {
  userDid: varchar('user_did', { length: 255 })
    .primaryKey()
    .references(() => users.did, { onDelete: 'cascade' }),
  adultContent: boolean('adult_content').default(false).notNull(),
  contentLabels: jsonb('content_labels').default({}).notNull(), // {nsfw: 'hide', gore: 'warn', ...}
  feedViewPrefs: jsonb('feed_view_prefs').default({}).notNull(), // {hideReplies: false, hideReposts: false, ...}
  threadViewPrefs: jsonb('thread_view_prefs').default({}).notNull(),
  interests: jsonb('interests').default([]).notNull(), // Array of interest tags
  savedFeeds: jsonb('saved_feeds').default([]).notNull(), // savedFeedsPrefV2 items
  notificationPriority: boolean('notification_priority')
    .default(false)
    .notNull(), // Push notification priority (legacy)
  notificationPreferencesV2: jsonb('notification_preferences_v2')
    .default(
      sql`'{
      "chat": {"include": "accepted", "push": true},
      "follow": {"list": true, "push": true, "include": "all"},
      "like": {"list": true, "push": false, "include": "follows"},
      "mention": {"list": true, "push": true, "include": "all"},
      "reply": {"list": true, "push": true, "include": "all"},
      "repost": {"list": true, "push": false, "include": "follows"},
      "quote": {"list": true, "push": true, "include": "all"},
      "likeViaRepost": {"list": false, "push": false, "include": "all"},
      "repostViaRepost": {"list": false, "push": false, "include": "all"},
      "starterpackJoined": {"list": true, "push": false},
      "subscribedPost": {"list": true, "push": true},
      "unverified": {"list": true, "push": false},
      "verified": {"list": true, "push": true}
    }'::jsonb`
    )
    .notNull(), // ATProto v2 notification preferences
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Sessions table - for OAuth 2.0 authentication
export const sessions = pgTable(
  'sessions',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    userDid: varchar('user_did', { length: 255 })
      .notNull()
      .references(() => users.did, { onDelete: 'cascade' }),
    accessToken: text('access_token').notNull(),
    refreshToken: text('refresh_token'),
    pdsEndpoint: varchar('pds_endpoint', { length: 512 }).notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    userIdx: index('idx_sessions_user_did').on(table.userDid),
    expiresIdx: index('idx_sessions_expires_at').on(table.expiresAt),
  })
);

// OAuth states table - for persisting OAuth state parameters across restarts
export const oauthStates = pgTable(
  'oauth_states',
  {
    state: varchar('state', { length: 255 }).primaryKey(),
    stateData: jsonb('state_data').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    expiresAt: timestamp('expires_at').notNull(),
  },
  (table) => ({
    expiresAtIdx: index('idx_oauth_states_expires_at').on(table.expiresAt),
  })
);

// Authorized admins table - stores DIDs of users authorized to access admin panel
export const authorizedAdmins = pgTable(
  'authorized_admins',
  {
    did: varchar('did', { length: 255 }).primaryKey(),
    handle: varchar('handle', { length: 255 }).notNull(),
    addedAt: timestamp('added_at').defaultNow().notNull(),
  },
  (table) => ({
    handleIdx: index('idx_authorized_admins_handle').on(table.handle),
  })
);

// User settings table - for custom preferences and moderation
export const userSettings = pgTable('user_settings', {
  userDid: varchar('user_did', { length: 255 })
    .primaryKey()
    .references(() => users.did, { onDelete: 'cascade' }),
  blockedKeywords: jsonb('blocked_keywords').default([]).notNull(),
  mutedUsers: jsonb('muted_users').default([]).notNull(),
  customLists: jsonb('custom_lists').default([]).notNull(),
  feedPreferences: jsonb('feed_preferences').default({}).notNull(),
  dataCollectionForbidden: boolean('data_collection_forbidden')
    .default(false)
    .notNull(),
  lastBackfillAt: timestamp('last_backfill_at'),
  lastLikedPostsBackfill: timestamp('last_liked_posts_backfill'),
  lastFollowsBackfill: timestamp('last_follows_backfill'),
  lastFeedsBackfill: timestamp('last_feeds_backfill'),
  lastNotificationsBackfill: timestamp('last_notifications_backfill'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Labels table - AT Protocol content labels
export const labels = pgTable(
  'labels',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    src: varchar('src', { length: 255 }).notNull(), // DID of the labeler
    subject: varchar('subject', { length: 512 }).notNull(), // URI or DID being labeled
    val: varchar('val', { length: 128 }).notNull(), // Label value (spam, nsfw, etc)
    neg: boolean('neg').default(false).notNull(), // Negation flag
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    subjectIdx: index('idx_labels_subject').on(table.subject),
    srcIdx: index('idx_labels_src').on(table.src),
    valIdx: index('idx_labels_val').on(table.val),
    subjectValIdx: index('idx_labels_subject_val').on(table.subject, table.val),
  })
);

// Label definitions table - custom label type definitions
export const labelDefinitions = pgTable('label_definitions', {
  id: serial('id').primaryKey(),
  value: varchar('value', { length: 128 }).notNull().unique(),
  description: text('description'),
  severity: varchar('severity', { length: 32 }).default('warn').notNull(), // info, warn, alert, none
  localizedStrings: jsonb('localized_strings').default({}), // {en: {name, description}, ...}
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Label events table - for WebSocket subscriptions
export const labelEvents = pgTable(
  'label_events',
  {
    id: serial('id').primaryKey(),
    labelUri: varchar('label_uri', { length: 512 })
      .notNull()
      .references(() => labels.uri, { onDelete: 'cascade' }),
    action: varchar('action', { length: 32 }).notNull(), // created, deleted
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    createdAtIdx: index('idx_label_events_created_at').on(table.createdAt),
    labelUriIdx: index('idx_label_events_label_uri').on(table.labelUri),
  })
);

// Moderation reports table - user-submitted reports
export const moderationReports = pgTable(
  'moderation_reports',
  {
    id: serial('id').primaryKey(),
    subject: varchar('subject', { length: 512 }).notNull(), // URI or DID being reported
    subjectType: varchar('subject_type', { length: 32 }).notNull(), // post, account, message
    reportType: varchar('report_type', { length: 128 }).notNull(), // spam, violation, misleading, sexual, rude, other, or tools.ozone.report.defs#*
    reason: text('reason'), // Additional context from reporter
    reporterDid: varchar('reporter_did', { length: 255 }).notNull(), // DID of user submitting report
    status: varchar('status', { length: 32 }).default('pending').notNull(), // pending, under_review, resolved, dismissed
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    subjectIdx: index('idx_moderation_reports_subject').on(table.subject),
    reporterIdx: index('idx_moderation_reports_reporter').on(table.reporterDid),
    statusIdx: index('idx_moderation_reports_status').on(table.status),
    createdAtIdx: index('idx_moderation_reports_created_at').on(
      table.createdAt
    ),
  })
);

// Moderation actions table - actions taken on reports
export const moderationActions = pgTable(
  'moderation_actions',
  {
    id: serial('id').primaryKey(),
    reportId: integer('report_id')
      .notNull()
      .references(() => moderationReports.id, { onDelete: 'cascade' }),
    actionType: varchar('action_type', { length: 64 }).notNull(), // label_applied, content_removed, account_suspended, dismissed, escalated
    moderatorDid: varchar('moderator_did', { length: 255 }).notNull(), // DID of moderator
    resolutionNotes: text('resolution_notes'), // Moderator's notes
    labelUri: varchar('label_uri', { length: 512 }), // Optional: label applied as part of action
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    reportIdx: index('idx_moderation_actions_report').on(table.reportId),
    moderatorIdx: index('idx_moderation_actions_moderator').on(
      table.moderatorDid
    ),
    createdAtIdx: index('idx_moderation_actions_created_at').on(
      table.createdAt
    ),
  })
);

// Moderator assignments table - report queue assignments
export const moderatorAssignments = pgTable(
  'moderator_assignments',
  {
    id: serial('id').primaryKey(),
    reportId: integer('report_id')
      .notNull()
      .references(() => moderationReports.id, { onDelete: 'cascade' }),
    moderatorDid: varchar('moderator_did', { length: 255 }).notNull(), // DID of assigned moderator
    assignedAt: timestamp('assigned_at').defaultNow().notNull(),
    completedAt: timestamp('completed_at'), // Nullable until completed
  },
  (table) => ({
    reportIdx: index('idx_moderator_assignments_report').on(table.reportId),
    moderatorIdx: index('idx_moderator_assignments_moderator').on(
      table.moderatorDid
    ),
    uniqueAssignment: uniqueIndex('unique_assignment_report_moderator').on(
      table.reportId,
      table.moderatorDid
    ),
  })
);

// Notifications table - user notifications for interactions
export const notifications = pgTable(
  'notifications',
  {
    id: serial('id').primaryKey(),
    uri: varchar('uri', { length: 512 }).notNull().unique(),
    recipientDid: varchar('recipient_did', { length: 255 }).notNull(), // No FK - can reference external users
    authorDid: varchar('author_did', { length: 255 }).notNull(), // No FK - can reference external users
    reason: varchar('reason', { length: 64 }).notNull(), // like, repost, follow, reply, mention, quote
    reasonSubject: varchar('reason_subject', { length: 512 }), // URI of the post/subject
    cid: varchar('cid', { length: 255 }), // CID of the record that caused the notification
    isRead: boolean('is_read').default(false).notNull(),
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    recipientIdx: index('idx_notifications_recipient').on(table.recipientDid),
    recipientReadIdx: index('idx_notifications_recipient_read').on(
      table.recipientDid,
      table.isRead
    ),
    // Composite index for notification queries sorted by creation time
    recipientCreatedIdx: index('idx_notifications_recipient_created').on(
      table.recipientDid,
      table.createdAt.desc()
    ),
    createdAtIdx: index('idx_notifications_created_at').on(table.createdAt),
    indexedAtIdx: index('idx_notifications_indexed_at').on(table.indexedAt),
  })
);

// Activity subscriptions table - per-actor notification preferences
export const activitySubscriptions = pgTable(
  'activity_subscriptions',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    cid: varchar('cid', { length: 255 }).notNull(),
    subscriberDid: varchar('subscriber_did', { length: 255 }).notNull(), // No FK - user subscribing
    subjectDid: varchar('subject_did', { length: 255 }).notNull(), // No FK - user being subscribed to
    priority: boolean('priority').default(false).notNull(), // Priority notifications flag
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    subscriberIdx: index('idx_activity_subscriptions_subscriber').on(
      table.subscriberDid
    ),
    subjectIdx: index('idx_activity_subscriptions_subject').on(
      table.subjectDid
    ),
    uniqueSubscription: uniqueIndex('unique_activity_subscription').on(
      table.subscriberDid,
      table.subjectDid
    ),
  })
);

// Lists table - curated user lists
export const lists = pgTable(
  'lists',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    cid: varchar('cid', { length: 255 }).notNull(),
    creatorDid: varchar('creator_did', { length: 255 }).notNull(), // No FK - can reference external users
    name: varchar('name', { length: 255 }).notNull(),
    purpose: varchar('purpose', { length: 64 }).notNull(), // app.bsky.graph.defs#curatelist, app.bsky.graph.defs#modlist
    description: text('description'),
    avatarUrl: text('avatar_url'),
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    creatorIdx: index('idx_lists_creator').on(table.creatorDid),
    purposeIdx: index('idx_lists_purpose').on(table.purpose),
    indexedAtIdx: index('idx_lists_indexed_at').on(table.indexedAt),
  })
);

// List items table - members of lists
export const listItems = pgTable(
  'list_items',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    cid: varchar('cid', { length: 255 }).notNull(),
    listUri: varchar('list_uri', { length: 512 }).notNull(), // No FK - can reference external lists
    subjectDid: varchar('subject_did', { length: 255 }).notNull(), // No FK - can reference external users
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    listIdx: index('idx_list_items_list').on(table.listUri),
    subjectIdx: index('idx_list_items_subject').on(table.subjectDid),
    uniqueListItem: uniqueIndex('unique_list_item').on(
      table.listUri,
      table.subjectDid
    ),
  })
);

// Feed generators table - custom algorithmic feeds
export const feedGenerators = pgTable(
  'feed_generators',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    cid: varchar('cid', { length: 255 }).notNull(),
    creatorDid: varchar('creator_did', { length: 255 }).notNull(), // No FK - can reference external users
    did: varchar('did', { length: 255 }).notNull(), // Service DID that hosts the feed
    displayName: varchar('display_name', { length: 255 }).notNull(),
    description: text('description'),
    avatarUrl: text('avatar_url'),
    likeCount: integer('like_count').default(0).notNull(),
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    creatorIdx: index('idx_feed_generators_creator').on(table.creatorDid),
    didIdx: index('idx_feed_generators_did').on(table.did),
    likeCountIdx: index('idx_feed_generators_like_count').on(table.likeCount),
    indexedAtIdx: index('idx_feed_generators_indexed_at').on(table.indexedAt),
  })
);

// Starter packs table - curated onboarding packs
export const starterPacks = pgTable(
  'starter_packs',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    cid: varchar('cid', { length: 255 }).notNull(),
    creatorDid: varchar('creator_did', { length: 255 }).notNull(), // No FK - can reference external users
    name: varchar('name', { length: 255 }).notNull(),
    description: text('description'),
    listUri: varchar('list_uri', { length: 512 }), // No FK - can reference external lists
    feeds: jsonb('feeds')
      .default(sql`'[]'::jsonb`)
      .notNull(), // Array of feed generator URIs
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    creatorIdx: index('idx_starter_packs_creator').on(table.creatorDid),
    listIdx: index('idx_starter_packs_list').on(table.listUri),
    indexedAtIdx: index('idx_starter_packs_indexed_at').on(table.indexedAt),
  })
);

// Labeler services table - moderation labeler services
export const labelerServices = pgTable(
  'labeler_services',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    cid: varchar('cid', { length: 255 }).notNull(),
    creatorDid: varchar('creator_did', { length: 255 }).notNull(), // No FK - can reference external users
    policies: jsonb('policies').notNull(), // Label values and label value definitions
    likeCount: integer('like_count').default(0).notNull(),
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    creatorIdx: index('idx_labeler_services_creator').on(table.creatorDid),
    likeCountIdx: index('idx_labeler_services_like_count').on(table.likeCount),
    indexedAtIdx: index('idx_labeler_services_indexed_at').on(table.indexedAt),
  })
);

// Verifications table - handle verification records
export const verifications = pgTable(
  'verifications',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    cid: varchar('cid', { length: 255 }).notNull(),
    subjectDid: varchar('subject_did', { length: 255 }).notNull(), // No FK - can reference external users
    handle: varchar('handle', { length: 255 }).notNull(),
    verifiedAt: timestamp('verified_at').notNull(),
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    subjectIdx: index('idx_verifications_subject').on(table.subjectDid),
    handleIdx: index('idx_verifications_handle').on(table.handle),
    uniqueVerification: uniqueIndex('unique_verification_subject').on(
      table.subjectDid
    ),
  })
);

// Push subscriptions table - device push notification registrations
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: serial('id').primaryKey(),
    userDid: varchar('user_did', { length: 255 })
      .notNull()
      .references(() => users.did, { onDelete: 'cascade' }),
    platform: varchar('platform', { length: 32 }).notNull(), // ios, android, web
    token: text('token').notNull(), // FCM/APNs device token
    endpoint: text('endpoint'), // For web push
    keys: jsonb('keys'), // For web push (p256dh, auth)
    appId: varchar('app_id', { length: 255 }), // Optional app identifier
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    userIdx: index('idx_push_subscriptions_user').on(table.userDid),
    tokenIdx: uniqueIndex('idx_push_subscriptions_token').on(table.token),
    platformIdx: index('idx_push_subscriptions_platform').on(table.platform),
  })
);

// Video jobs table - video processing status
export const videoJobs = pgTable(
  'video_jobs',
  {
    id: serial('id').primaryKey(),
    jobId: varchar('job_id', { length: 255 }).notNull().unique(), // External job identifier
    userDid: varchar('user_did', { length: 255 })
      .notNull()
      .references(() => users.did, { onDelete: 'cascade' }),
    state: varchar('state', { length: 32 }).notNull(), // JOB_STATE_CREATED, JOB_STATE_PROCESSING, JOB_STATE_COMPLETED, JOB_STATE_FAILED
    progress: integer('progress').default(0).notNull(), // 0-100
    blobRef: jsonb('blob_ref'), // Reference to uploaded blob {cid, mimeType}
    error: text('error'), // Error message if failed
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    jobIdIdx: uniqueIndex('idx_video_jobs_job_id').on(table.jobId),
    userIdx: index('idx_video_jobs_user').on(table.userDid),
    stateIdx: index('idx_video_jobs_state').on(table.state),
    createdAtIdx: index('idx_video_jobs_created_at').on(table.createdAt),
  })
);

// Firehose cursor state table - tracks position in the firehose for restart recovery
export const firehoseCursor = pgTable(
  'firehose_cursor',
  {
    id: serial('id').primaryKey(),
    service: varchar('service', { length: 255 }).notNull().unique(), // "firehose" - allows multiple services in future
    cursor: text('cursor'), // Current cursor position in the firehose
    lastEventTime: timestamp('last_event_time'), // Timestamp of last processed event
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    serviceIdx: uniqueIndex('idx_firehose_cursor_service').on(table.service),
  })
);

// Generic records table - stores custom/unknown record types
export const genericRecords = pgTable(
  'generic_records',
  {
    uri: varchar('uri', { length: 512 }).primaryKey(),
    cid: varchar('cid', { length: 255 }).notNull(),
    authorDid: varchar('author_did', { length: 255 }).notNull(),
    recordType: varchar('record_type', { length: 255 }).notNull(), // Full record type (e.g., com.whtwnd.blog.entry)
    record: jsonb('record').notNull(), // The full record data
    createdAt: timestamp('created_at').notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    authorIdx: index('idx_generic_records_author').on(table.authorDid),
    recordTypeIdx: index('idx_generic_records_type').on(table.recordType),
    createdAtIdx: index('idx_generic_records_created_at').on(table.createdAt),
  })
);

// Thread gates - control who can reply to threads
export const threadGates = pgTable(
  'thread_gates',
  {
    postUri: varchar('post_uri', { length: 512 }).primaryKey(),
    ownerDid: varchar('owner_did', { length: 255 }).notNull(),
    allowMentions: boolean('allow_mentions').default(true).notNull(),
    allowFollowing: boolean('allow_following').default(true).notNull(),
    allowFollowers: boolean('allow_followers').default(false).notNull(),
    allowListMembers: boolean('allow_list_members').default(false).notNull(),
    allowListUris: jsonb('allow_list_uris')
      .$type<string[]>()
      .default([])
      .notNull(),
    hiddenReplies: jsonb('hidden_replies')
      .$type<string[]>()
      .default([])
      .notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    ownerIdx: index('idx_thread_gates_owner').on(table.ownerDid),
  })
);

// Post gates - control embedding rules for posts
export const postGates = pgTable(
  'post_gates',
  {
    postUri: varchar('post_uri', { length: 512 }).primaryKey(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    embeddingRules: jsonb('embedding_rules')
      .$type<{
        disableRule?: string;
        detachedEmbeddingUris?: string[];
      }>()
      .default({})
      .notNull(),
  },
  (table) => ({
    createdAtIdx: index('idx_post_gates_created_at').on(table.createdAt),
  })
);

// Private user drafts table (app.bsky.draft.*)
export const drafts = pgTable(
  'drafts',
  {
    id: varchar('id', { length: 64 }).notNull(),
    userDid: varchar('user_did', { length: 255 }).notNull(),
    draft: jsonb('draft').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    userDraftIdx: uniqueIndex('idx_drafts_user_id').on(table.userDid, table.id),
    userUpdatedIdx: index('idx_drafts_user_updated').on(
      table.userDid,
      table.updatedAt.desc()
    ),
  })
);

// Post revision history table (app.bsky.feed.getPostVersions)
export const postVersions = pgTable(
  'post_versions',
  {
    id: serial('id').primaryKey(),
    postUri: varchar('post_uri', { length: 512 }).notNull(),
    cid: varchar('cid', { length: 255 }).notNull(),
    record: jsonb('record').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    postCidIdx: uniqueIndex('idx_post_versions_uri_cid').on(
      table.postUri,
      table.cid
    ),
    postIndexedIdx: index('idx_post_versions_uri_indexed').on(
      table.postUri,
      table.indexedAt.desc()
    ),
  })
);

// Video uploads & transcode metadata table (app.bsky.video.*)
export const videoUploads = pgTable(
  'video_uploads',
  {
    jobId: varchar('job_id', { length: 255 }).primaryKey(),
    userDid: varchar('user_did', { length: 255 }).notNull(),
    mimeType: varchar('mime_type', { length: 128 }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    partSizeBytes: integer('part_size_bytes').notNull(),
    partCount: integer('part_count').notNull(),
    receivedParts: jsonb('received_parts')
      .$type<number[]>()
      .default([])
      .notNull(),
    state: varchar('state', { length: 64 }).notNull(),
    completedJobId: varchar('completed_job_id', { length: 255 }),
    failureReason: text('failure_reason'),
    outputCid: varchar('output_cid', { length: 255 }),
    outputPath: text('output_path'),
    thumbPath: text('thumb_path'),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    userIdx: index('idx_video_uploads_user').on(table.userDid),
    outputCidIdx: index('idx_video_uploads_output_cid').on(table.outputCid),
  })
);

// Contact phone verification sessions (app.bsky.contact.*)
export const contactVerifications = pgTable(
  'contact_verifications',
  {
    id: serial('id').primaryKey(),
    userDid: varchar('user_did', { length: 255 }).notNull(),
    phoneHash: varchar('phone_hash', { length: 128 }).notNull(),
    codeHash: varchar('code_hash', { length: 128 }).notNull(),
    importToken: varchar('import_token', { length: 255 }),
    verified: boolean('verified').default(false).notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    userIdx: index('idx_contact_verifications_user').on(table.userDid),
    tokenIdx: index('idx_contact_verifications_token').on(table.importToken),
  })
);

// Contact matches & dismissals (app.bsky.contact.*)
export const contactMatches = pgTable(
  'contact_matches',
  {
    id: serial('id').primaryKey(),
    userDid: varchar('user_did', { length: 255 }).notNull(),
    subjectDid: varchar('subject_did', { length: 255 }).notNull(),
    contactIndex: integer('contact_index').default(0).notNull(),
    dismissed: boolean('dismissed').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    userSubjectIdx: uniqueIndex('idx_contact_matches_user_subject').on(
      table.userDid,
      table.subjectDid
    ),
    userIdx: index('idx_contact_matches_user').on(table.userDid),
  })
);

// Age assurance persistent state (app.bsky.ageassurance.*)
export const ageAssuranceStates = pgTable(
  'age_assurance_states',
  {
    userDid: varchar('user_did', { length: 255 }).primaryKey(),
    status: varchar('status', { length: 32 }).default('unknown').notNull(),
    access: varchar('access', { length: 32 }).default('full').notNull(),
    countryCode: varchar('country_code', { length: 16 }),
    regionCode: varchar('region_code', { length: 32 }),
    attemptId: varchar('attempt_id', { length: 128 }),
    email: varchar('email', { length: 255 }),
    lastInitiatedAt: timestamp('last_initiated_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    attemptIdx: index('idx_age_assurance_attempt').on(table.attemptId),
  })
);

// Feed interaction feedback signals (app.bsky.feed.sendInteractions)
export const feedInteractions = pgTable(
  'feed_interactions',
  {
    id: serial('id').primaryKey(),
    userDid: varchar('user_did', { length: 255 }).notNull(),
    itemUri: varchar('item_uri', { length: 512 }).notNull(),
    event: varchar('event', { length: 128 }).notNull(),
    feedContext: text('feed_context'),
    reqId: varchar('req_id', { length: 128 }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    userCreatedIdx: index('idx_feed_interactions_user_created').on(
      table.userDid,
      table.createdAt.desc()
    ),
    itemIdx: index('idx_feed_interactions_item').on(table.itemUri),
  })
);

// ============================================================================
// Built-in chat.bsky.* DM & Group Chat Tables
// ============================================================================

export const chatConvos = pgTable(
  'chat_convos',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    rev: varchar('rev', { length: 64 }).notNull(),
    kind: varchar('kind', { length: 16 }).default('direct').notNull(), // 'direct' | 'group'
    name: varchar('name', { length: 255 }),
    description: text('description'),
    avatar: text('avatar'),
    creatorDid: varchar('creator_did', { length: 255 }).notNull(),
    locked: boolean('locked').default(false).notNull(),
    lockedPermanently: boolean('locked_permanently').default(false).notNull(),
    joinLinkCode: varchar('join_link_code', { length: 64 }),
    joinLinkEnabled: boolean('join_link_enabled').default(false).notNull(),
    joinLinkRequireApproval: boolean('join_link_require_approval')
      .default(false)
      .notNull(),
    joinLinkRule: varchar('join_link_rule', { length: 32 })
      .default('anyone')
      .notNull(),
    joinLinkCreatedAt: timestamp('join_link_created_at'),
    lastMessageId: varchar('last_message_id', { length: 64 }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    joinCodeIdx: index('idx_chat_convos_join_code').on(table.joinLinkCode),
    updatedIdx: index('idx_chat_convos_updated').on(table.updatedAt.desc()),
  })
);

export const chatMembers = pgTable(
  'chat_members',
  {
    id: serial('id').primaryKey(),
    convoId: varchar('convo_id', { length: 64 }).notNull(),
    memberDid: varchar('member_did', { length: 255 }).notNull(),
    status: varchar('status', { length: 24 }).default('accepted').notNull(), // 'accepted' | 'request' | 'left'
    role: varchar('role', { length: 24 }).default('standard').notNull(), // 'owner' | 'standard'
    addedByDid: varchar('added_by_did', { length: 255 }),
    muted: boolean('muted').default(false).notNull(),
    lastReadRev: varchar('last_read_rev', { length: 64 }),
    unreadCount: integer('unread_count').default(0).notNull(),
    joinedAt: timestamp('joined_at').defaultNow().notNull(),
  },
  (table) => ({
    convoMemberIdx: uniqueIndex('idx_chat_members_convo_member').on(
      table.convoId,
      table.memberDid
    ),
    memberIdx: index('idx_chat_members_member').on(table.memberDid),
  })
);

export const chatMessages = pgTable(
  'chat_messages',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    convoId: varchar('convo_id', { length: 64 }).notNull(),
    rev: varchar('rev', { length: 64 }).notNull(),
    senderDid: varchar('sender_did', { length: 255 }).notNull(),
    text: text('text').notNull(),
    facets: jsonb('facets'),
    embed: jsonb('embed'),
    replyToId: varchar('reply_to_id', { length: 64 }),
    systemData: jsonb('system_data'),
    deletedForDids: jsonb('deleted_for_dids')
      .$type<string[]>()
      .default([])
      .notNull(),
    deletedGlobal: boolean('deleted_global').default(false).notNull(),
    sentAt: timestamp('sent_at').defaultNow().notNull(),
  },
  (table) => ({
    convoSentIdx: index('idx_chat_messages_convo_sent').on(
      table.convoId,
      table.id.desc()
    ),
  })
);

export const chatReactions = pgTable(
  'chat_reactions',
  {
    id: serial('id').primaryKey(),
    convoId: varchar('convo_id', { length: 64 }).notNull(),
    messageId: varchar('message_id', { length: 64 }).notNull(),
    senderDid: varchar('sender_did', { length: 255 }).notNull(),
    value: varchar('value', { length: 64 }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    msgSenderValIdx: uniqueIndex('idx_chat_reactions_unique').on(
      table.messageId,
      table.senderDid,
      table.value
    ),
    msgIdx: index('idx_chat_reactions_msg').on(table.messageId),
  })
);

export const chatJoinRequests = pgTable(
  'chat_join_requests',
  {
    id: serial('id').primaryKey(),
    convoId: varchar('convo_id', { length: 64 }).notNull(),
    requesterDid: varchar('requester_did', { length: 255 }).notNull(),
    status: varchar('status', { length: 24 }).default('pending').notNull(), // 'pending' | 'approved' | 'rejected' | 'withdrawn'
    readByOwner: boolean('read_by_owner').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    convoReqIdx: uniqueIndex('idx_chat_join_req_unique').on(
      table.convoId,
      table.requesterDid
    ),
  })
);

export const chatEvents = pgTable(
  'chat_events',
  {
    id: serial('id').primaryKey(),
    rev: varchar('rev', { length: 64 }).notNull(),
    convoId: varchar('convo_id', { length: 64 }).notNull(),
    targetDid: varchar('target_did', { length: 255 }),
    eventType: varchar('event_type', { length: 64 }).notNull(),
    payload: jsonb('payload').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    revIdx: index('idx_chat_events_rev').on(table.rev),
    convoIdx: index('idx_chat_events_convo').on(table.convoId),
  })
);

export const chatActorState = pgTable('chat_actor_state', {
  did: varchar('did', { length: 255 }).primaryKey(),
  chatDisabled: boolean('chat_disabled').default(false).notNull(),
  notificationInclude: varchar('notification_include', { length: 32 })
    .default('all')
    .notNull(),
  notificationPush: boolean('notification_push').default(true).notNull(),
  requestInclude: varchar('request_include', { length: 32 })
    .default('all')
    .notNull(),
  requestPush: boolean('request_push').default(true).notNull(),
  deleted: boolean('deleted').default(false).notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ============================================================================
// Built-in tools.ozone.* Moderation Service Tables
// ============================================================================

export const ozoneEvents = pgTable(
  'ozone_events',
  {
    id: serial('id').primaryKey(),
    subjectUri: varchar('subject_uri', { length: 512 }),
    subjectDid: varchar('subject_did', { length: 255 }),
    subjectCid: varchar('subject_cid', { length: 255 }),
    createdBy: varchar('created_by', { length: 255 }).notNull(),
    eventType: varchar('event_type', { length: 128 }).notNull(),
    event: jsonb('event').notNull(),
    subject: jsonb('subject').notNull(),
    subjectBlobCids: jsonb('subject_blob_cids')
      .$type<string[]>()
      .default([])
      .notNull(),
    creatorHandle: varchar('creator_handle', { length: 255 }),
    subjectHandle: varchar('subject_handle', { length: 255 }),
    modTool: jsonb('mod_tool'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    subjectDidIdx: index('idx_ozone_events_subject_did').on(table.subjectDid),
    subjectUriIdx: index('idx_ozone_events_subject_uri').on(table.subjectUri),
    createdIdx: index('idx_ozone_events_created').on(table.createdAt.desc()),
  })
);

export const ozoneStatuses = pgTable(
  'ozone_statuses',
  {
    id: serial('id').primaryKey(),
    subjectKey: varchar('subject_key', { length: 512 }).notNull(),
    subjectDid: varchar('subject_did', { length: 255 }).notNull(),
    subjectUri: varchar('subject_uri', { length: 512 }),
    subjectCid: varchar('subject_cid', { length: 255 }),
    reviewState: varchar('review_state', { length: 128 })
      .default('tools.ozone.moderation.defs#reviewOpen')
      .notNull(),
    takendown: boolean('takendown').default(false).notNull(),
    appealed: boolean('appealed').default(false).notNull(),
    comment: text('comment'),
    tags: jsonb('tags').$type<string[]>().default([]).notNull(),
    muteUntil: timestamp('mute_until'),
    muteReportingUntil: timestamp('mute_reporting_until'),
    suspendUntil: timestamp('suspend_until'),
    priorityScore: integer('priority_score').default(0).notNull(),
    assignedTo: varchar('assigned_to', { length: 255 }),
    queueName: varchar('queue_name', { length: 128 }),
    lastReviewedBy: varchar('last_reviewed_by', { length: 255 }),
    lastReviewedAt: timestamp('last_reviewed_at'),
    lastReportedAt: timestamp('last_reported_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    subjectKeyIdx: uniqueIndex('idx_ozone_statuses_key').on(table.subjectKey),
    reviewIdx: index('idx_ozone_statuses_review').on(table.reviewState),
  })
);

export const ozoneTeamMembers = pgTable('ozone_team_members', {
  did: varchar('did', { length: 255 }).primaryKey(),
  role: varchar('role', { length: 128 })
    .default('tools.ozone.team.defs#roleModerator')
    .notNull(),
  disabled: boolean('disabled').default(false).notNull(),
  lastUpdatedBy: varchar('last_updated_by', { length: 255 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const ozoneSets = pgTable('ozone_sets', {
  name: varchar('name', { length: 255 }).primaryKey(),
  description: text('description'),
  values: jsonb('values').$type<string[]>().default([]).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const ozoneSettings = pgTable(
  'ozone_settings',
  {
    id: serial('id').primaryKey(),
    key: varchar('key', { length: 255 }).notNull(),
    scope: varchar('scope', { length: 32 }).notNull(), // 'instance' | 'personal'
    did: varchar('did', { length: 255 }).notNull(),
    value: jsonb('value').notNull(),
    description: text('description'),
    managerRole: varchar('manager_role', { length: 128 }),
    createdBy: varchar('created_by', { length: 255 }).notNull(),
    lastUpdatedBy: varchar('last_updated_by', { length: 255 }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    keyScopeDidIdx: uniqueIndex('idx_ozone_settings_unique').on(
      table.key,
      table.scope,
      table.did
    ),
  })
);

export const ozoneTemplates = pgTable('ozone_templates', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  contentMarkdown: text('content_markdown').notNull(),
  subject: text('subject'),
  lang: varchar('lang', { length: 16 }),
  disabled: boolean('disabled').default(false).notNull(),
  lastUpdatedBy: varchar('last_updated_by', { length: 255 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const ozoneSafelinks = pgTable(
  'ozone_safelinks',
  {
    id: serial('id').primaryKey(),
    url: text('url').notNull(),
    pattern: varchar('pattern', { length: 64 }).notNull(),
    action: varchar('action', { length: 64 }).notNull(),
    reason: varchar('reason', { length: 64 }).notNull(),
    comment: text('comment'),
    createdBy: varchar('created_by', { length: 255 }).notNull(),
    active: boolean('active').default(true).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    urlPatternIdx: uniqueIndex('idx_ozone_safelinks_url_pattern').on(
      table.url,
      table.pattern
    ),
  })
);

export const ozoneSafelinkEvents = pgTable('ozone_safelink_events', {
  id: serial('id').primaryKey(),
  eventType: varchar('event_type', { length: 64 }).notNull(),
  url: text('url').notNull(),
  pattern: varchar('pattern', { length: 64 }).notNull(),
  action: varchar('action', { length: 64 }).notNull(),
  reason: varchar('reason', { length: 64 }).notNull(),
  comment: text('comment'),
  createdBy: varchar('created_by', { length: 255 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const ozoneQueues = pgTable('ozone_queues', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 128 }).notNull(),
  description: text('description'),
  enabled: boolean('enabled').default(true).notNull(),
  createdBy: varchar('created_by', { length: 255 }).notNull(),
  moderators: jsonb('moderators').$type<string[]>().default([]).notNull(),
  routingRules: jsonb('routing_rules').default({}).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const ozoneScheduledActions = pgTable('ozone_scheduled_actions', {
  id: serial('id').primaryKey(),
  action: varchar('action', { length: 64 }).default('takedown').notNull(),
  did: varchar('did', { length: 255 }).notNull(),
  eventData: jsonb('event_data').default({}).notNull(),
  executeAt: timestamp('execute_at'),
  executeAfter: timestamp('execute_after'),
  executeUntil: timestamp('execute_until'),
  createdBy: varchar('created_by', { length: 255 }).notNull(),
  status: varchar('status', { length: 32 }).default('pending').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const ozoneReportActivities = pgTable('ozone_report_activities', {
  id: serial('id').primaryKey(),
  reportId: integer('report_id').notNull(),
  activity: jsonb('activity').notNull(),
  internalNote: text('internal_note'),
  publicNote: text('public_note'),
  meta: jsonb('meta'),
  isAutomated: boolean('is_automated').default(false).notNull(),
  createdBy: varchar('created_by', { length: 255 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const ozoneVerifications = pgTable('ozone_verifications', {
  uri: varchar('uri', { length: 512 }).primaryKey(),
  issuer: varchar('issuer', { length: 255 }).notNull(),
  subject: varchar('subject', { length: 255 }).notNull(),
  handle: varchar('handle', { length: 255 }).notNull(),
  displayName: varchar('display_name', { length: 255 }).notNull(),
  revokeReason: text('revoke_reason'),
  revokedAt: timestamp('revoked_at'),
  revokedBy: varchar('revoked_by', { length: 255 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ============================================================================
// OSINT Intelligence & Cryptographic Provenance Tables
// ============================================================================

export const osintCommitProofs = pgTable(
  'osint_commit_proofs',
  {
    id: serial('id').primaryKey(),
    repoDid: varchar('repo_did', { length: 255 }).notNull(),
    commitCid: varchar('commit_cid', { length: 255 }).notNull(),
    rev: varchar('rev', { length: 64 }).notNull(),
    sinceRev: varchar('since_rev', { length: 64 }),
    mstRootCid: varchar('mst_root_cid', { length: 255 }),
    prevDataCid: varchar('prev_data_cid', { length: 255 }),
    sigBase64: text('sig_base64'),
    signingDidKey: varchar('signing_did_key', { length: 255 }),
    signatureVerified: boolean('signature_verified').default(false).notNull(),
    seq: varchar('seq', { length: 64 }),
    opsSummary: jsonb('ops_summary')
      .$type<Array<{ action: string; path: string; cid?: string | null }>>()
      .default([])
      .notNull(),
    carSliceBase64: text('car_slice_base64'),
    relayTime: timestamp('relay_time'),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    repoCommitUniqueIdx: uniqueIndex('idx_osint_commit_proofs_repo_cid').on(
      table.repoDid,
      table.commitCid
    ),
    repoRevIdx: index('idx_osint_commit_proofs_repo_rev').on(
      table.repoDid,
      table.rev
    ),
  })
);

export const osintTombstones = pgTable(
  'osint_tombstones',
  {
    id: serial('id').primaryKey(),
    uri: varchar('uri', { length: 512 }).notNull(),
    repoDid: varchar('repo_did', { length: 255 }).notNull(),
    collection: varchar('collection', { length: 255 }).notNull(),
    rkey: varchar('rkey', { length: 255 }).notNull(),
    lastCid: varchar('last_cid', { length: 255 }),
    recordSnapshot: jsonb('record_snapshot'),
    originalCreatedAt: timestamp('original_created_at'),
    deletedInRev: varchar('deleted_in_rev', { length: 64 }),
    deleteCommitCid: varchar('delete_commit_cid', { length: 255 }),
    deleteSeq: varchar('delete_seq', { length: 64 }),
    deletedAt: timestamp('deleted_at').defaultNow().notNull(),
  },
  (table) => ({
    uriIdx: index('idx_osint_tombstones_uri').on(table.uri),
    repoIdx: index('idx_osint_tombstones_repo').on(table.repoDid),
    collectionIdx: index('idx_osint_tombstones_collection').on(
      table.collection
    ),
    deletedAtIdx: index('idx_osint_tombstones_deleted_at').on(table.deletedAt),
  })
);

export const osintIdentityEvents = pgTable(
  'osint_identity_events',
  {
    id: serial('id').primaryKey(),
    did: varchar('did', { length: 255 }).notNull(),
    eventType: varchar('event_type', { length: 64 }).notNull(),
    handle: varchar('handle', { length: 255 }),
    previousHandle: varchar('previous_handle', { length: 255 }),
    pdsEndpoint: text('pds_endpoint'),
    pdsHost: varchar('pds_host', { length: 255 }),
    signingKey: varchar('signing_key', { length: 255 }),
    rotationKeys: jsonb('rotation_keys')
      .$type<string[]>()
      .default([])
      .notNull(),
    alsoKnownAs: jsonb('also_known_as').$type<string[]>().default([]).notNull(),
    accountActive: boolean('account_active'),
    accountStatus: varchar('account_status', { length: 64 }),
    plcCid: varchar('plc_cid', { length: 255 }),
    rawOperation: jsonb('raw_operation'),
    observedAt: timestamp('observed_at').defaultNow().notNull(),
  },
  (table) => ({
    didIdx: index('idx_osint_identity_did').on(table.did),
    handleIdx: index('idx_osint_identity_handle').on(table.handle),
    pdsHostIdx: index('idx_osint_identity_pds_host').on(table.pdsHost),
    signingKeyIdx: index('idx_osint_identity_signing_key').on(table.signingKey),
    plcCidIdx: index('idx_osint_identity_plc_cid').on(table.did, table.plcCid),
  })
);

export const osintTimingSignals = pgTable(
  'osint_timing_signals',
  {
    id: serial('id').primaryKey(),
    uri: varchar('uri', { length: 512 }).notNull(),
    repoDid: varchar('repo_did', { length: 255 }).notNull(),
    collection: varchar('collection', { length: 255 }).notNull(),
    rkey: varchar('rkey', { length: 128 }).notNull(),
    tidTimestampMs: bigint('tid_timestamp_ms', { mode: 'number' }),
    tidClockId: integer('tid_clock_id'),
    recordCreatedAtMs: bigint('record_created_at_ms', { mode: 'number' }),
    relayTimeMs: bigint('relay_time_ms', { mode: 'number' }),
    clockSkewMs: bigint('clock_skew_ms', { mode: 'number' }),
    createdDriftMs: bigint('created_drift_ms', { mode: 'number' }),
    targetUri: varchar('target_uri', { length: 512 }),
    clientFingerprint: varchar('client_fingerprint', { length: 255 }),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    uriUniqueIdx: uniqueIndex('idx_osint_timing_uri').on(table.uri),
    repoIdx: index('idx_osint_timing_repo').on(table.repoDid),
    targetIdx: index('idx_osint_timing_target').on(table.targetUri),
    indexedAtIdx: index('idx_osint_timing_indexed_at').on(table.indexedAt),
  })
);

export const osintMediaForensics = pgTable(
  'osint_media_forensics',
  {
    id: serial('id').primaryKey(),
    did: varchar('did', { length: 255 }).notNull(),
    cid: varchar('cid', { length: 255 }).notNull(),
    sourceUri: varchar('source_uri', { length: 512 }),
    mimeType: varchar('mime_type', { length: 128 }),
    byteSize: integer('byte_size'),
    sha256Hex: varchar('sha256_hex', { length: 64 }).notNull(),
    dhashHex: varchar('dhash_hex', { length: 16 }),
    ahashHex: varchar('ahash_hex', { length: 16 }),
    width: integer('width'),
    height: integer('height'),
    format: varchar('format', { length: 32 }),
    hasExif: boolean('has_exif').default(false).notNull(),
    rawMetadata: jsonb('raw_metadata'),
    indexedAt: timestamp('indexed_at').defaultNow().notNull(),
  },
  (table) => ({
    didCidUniqueIdx: uniqueIndex('idx_osint_media_did_cid').on(
      table.did,
      table.cid
    ),
    dhashIdx: index('idx_osint_media_dhash').on(table.dhashHex),
    sha256Idx: index('idx_osint_media_sha256').on(table.sha256Hex),
  })
);

export const osintArtifacts = pgTable(
  'osint_artifacts',
  {
    id: serial('id').primaryKey(),
    sourceUri: varchar('source_uri', { length: 512 }).notNull(),
    repoDid: varchar('repo_did', { length: 255 }).notNull(),
    artifactType: varchar('artifact_type', { length: 64 }).notNull(),
    value: text('value').notNull(),
    rawValue: text('raw_value'),
    metadata: jsonb('metadata'),
    observedAt: timestamp('observed_at').defaultNow().notNull(),
  },
  (table) => ({
    typeValueIdx: index('idx_osint_artifacts_type_val').on(
      table.artifactType,
      table.value
    ),
    repoIdx: index('idx_osint_artifacts_repo').on(table.repoDid),
    sourceIdx: index('idx_osint_artifacts_source').on(table.sourceUri),
  })
);

export const osintWatchlists = pgTable(
  'osint_watchlists',
  {
    id: serial('id').primaryKey(),
    slug: varchar('slug', { length: 128 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    description: text('description'),
    createdBy: varchar('created_by', { length: 255 }).notNull(),
    enabled: boolean('enabled').default(true).notNull(),
    rules: jsonb('rules').notNull(),
    feedUri: varchar('feed_uri', { length: 512 }),
    matchCount: integer('match_count').default(0).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    slugUniqueIdx: uniqueIndex('idx_osint_watchlists_slug').on(table.slug),
    feedUriIdx: index('idx_osint_watchlists_feed_uri').on(table.feedUri),
  })
);

export const osintWatchlistMatches = pgTable(
  'osint_watchlist_matches',
  {
    id: serial('id').primaryKey(),
    watchlistId: integer('watchlist_id').notNull(),
    uri: varchar('uri', { length: 512 }).notNull(),
    repoDid: varchar('repo_did', { length: 255 }).notNull(),
    collection: varchar('collection', { length: 255 }).notNull(),
    matchedReasons: jsonb('matched_reasons')
      .$type<string[]>()
      .default([])
      .notNull(),
    recordPreview: text('record_preview'),
    matchedAt: timestamp('matched_at').defaultNow().notNull(),
  },
  (table) => ({
    watchlistUriUniqueIdx: uniqueIndex('idx_osint_wl_matches_unique').on(
      table.watchlistId,
      table.uri
    ),
    watchlistTimeIdx: index('idx_osint_wl_matches_time').on(
      table.watchlistId,
      table.matchedAt
    ),
  })
);

// Relations
export const usersRelations = relations(users, ({ many }) => ({
  posts: many(posts),
  likes: many(likes),
  reposts: many(reposts),
  following: many(follows, { relationName: 'follower' }),
  followers: many(follows, { relationName: 'following' }),
  blocking: many(blocks, { relationName: 'blocker' }),
  blockedBy: many(blocks, { relationName: 'blocked' }),
}));

export const postsRelations = relations(posts, ({ one, many }) => ({
  author: one(users, { fields: [posts.authorDid], references: [users.did] }),
  likes: many(likes),
  reposts: many(reposts),
  feedItems: many(feedItems),
}));

export const feedItemsRelations = relations(feedItems, ({ one }) => ({
  post: one(posts, { fields: [feedItems.postUri], references: [posts.uri] }),
  originator: one(users, {
    fields: [feedItems.originatorDid],
    references: [users.did],
  }),
}));

export const likesRelations = relations(likes, ({ one }) => ({
  user: one(users, { fields: [likes.userDid], references: [users.did] }),
  post: one(posts, { fields: [likes.postUri], references: [posts.uri] }),
}));

export const repostsRelations = relations(reposts, ({ one }) => ({
  user: one(users, { fields: [reposts.userDid], references: [users.did] }),
  post: one(posts, { fields: [reposts.postUri], references: [posts.uri] }),
}));

export const followsRelations = relations(follows, ({ one }) => ({
  follower: one(users, {
    fields: [follows.followerDid],
    references: [users.did],
    relationName: 'follower',
  }),
  following: one(users, {
    fields: [follows.followingDid],
    references: [users.did],
    relationName: 'following',
  }),
}));

export const blocksRelations = relations(blocks, ({ one }) => ({
  blocker: one(users, {
    fields: [blocks.blockerDid],
    references: [users.did],
    relationName: 'blocker',
  }),
  blocked: one(users, {
    fields: [blocks.blockedDid],
    references: [users.did],
    relationName: 'blocked',
  }),
}));

export const mutesRelations = relations(mutes, ({ one }) => ({
  muter: one(users, {
    fields: [mutes.muterDid],
    references: [users.did],
    relationName: 'muter',
  }),
  muted: one(users, {
    fields: [mutes.mutedDid],
    references: [users.did],
    relationName: 'muted',
  }),
}));

export const listMutesRelations = relations(listMutes, ({ one }) => ({
  muter: one(users, { fields: [listMutes.muterDid], references: [users.did] }),
  list: one(lists, { fields: [listMutes.listUri], references: [lists.uri] }),
}));

export const listBlocksRelations = relations(listBlocks, ({ one }) => ({
  blocker: one(users, {
    fields: [listBlocks.blockerDid],
    references: [users.did],
  }),
  list: one(lists, { fields: [listBlocks.listUri], references: [lists.uri] }),
}));

export const userPreferencesRelations = relations(
  userPreferences,
  ({ one }) => ({
    user: one(users, {
      fields: [userPreferences.userDid],
      references: [users.did],
    }),
  })
);

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userDid], references: [users.did] }),
}));

export const userSettingsRelations = relations(userSettings, ({ one }) => ({
  user: one(users, { fields: [userSettings.userDid], references: [users.did] }),
}));

export const labelsRelations = relations(labels, ({ many }) => ({
  events: many(labelEvents),
}));

export const labelEventsRelations = relations(labelEvents, ({ one }) => ({
  label: one(labels, {
    fields: [labelEvents.labelUri],
    references: [labels.uri],
  }),
}));

export const moderationReportsRelations = relations(
  moderationReports,
  ({ many }) => ({
    actions: many(moderationActions),
    assignments: many(moderatorAssignments),
  })
);

export const moderationActionsRelations = relations(
  moderationActions,
  ({ one }) => ({
    report: one(moderationReports, {
      fields: [moderationActions.reportId],
      references: [moderationReports.id],
    }),
  })
);

export const moderatorAssignmentsRelations = relations(
  moderatorAssignments,
  ({ one }) => ({
    report: one(moderationReports, {
      fields: [moderatorAssignments.reportId],
      references: [moderationReports.id],
    }),
  })
);

export const notificationsRelations = relations(notifications, ({ one }) => ({
  recipient: one(users, {
    fields: [notifications.recipientDid],
    references: [users.did],
    relationName: 'notificationsReceived',
  }),
  author: one(users, {
    fields: [notifications.authorDid],
    references: [users.did],
    relationName: 'notificationsSent',
  }),
}));

export const listsRelations = relations(lists, ({ one, many }) => ({
  creator: one(users, { fields: [lists.creatorDid], references: [users.did] }),
  items: many(listItems),
}));

export const listItemsRelations = relations(listItems, ({ one }) => ({
  list: one(lists, { fields: [listItems.listUri], references: [lists.uri] }),
  subject: one(users, {
    fields: [listItems.subjectDid],
    references: [users.did],
  }),
}));

export const feedGeneratorsRelations = relations(feedGenerators, ({ one }) => ({
  creator: one(users, {
    fields: [feedGenerators.creatorDid],
    references: [users.did],
  }),
}));

export const starterPacksRelations = relations(starterPacks, ({ one }) => ({
  creator: one(users, {
    fields: [starterPacks.creatorDid],
    references: [users.did],
  }),
  list: one(lists, { fields: [starterPacks.listUri], references: [lists.uri] }),
}));

export const labelerServicesRelations = relations(
  labelerServices,
  ({ one }) => ({
    creator: one(users, {
      fields: [labelerServices.creatorDid],
      references: [users.did],
    }),
  })
);

// Insert schemas
export const insertUserSchema = createInsertSchema(users).omit({
  createdAt: true,
  indexedAt: true,
});
export const insertPostSchema = createInsertSchema(posts).omit({
  indexedAt: true,
});
export const insertFeedItemSchema = createInsertSchema(feedItems).omit({
  indexedAt: true,
});
export const insertLikeSchema = createInsertSchema(likes).omit({
  indexedAt: true,
});
export const insertRepostSchema = createInsertSchema(reposts).omit({
  indexedAt: true,
});
export const insertFollowSchema = createInsertSchema(follows).omit({
  indexedAt: true,
});
export const insertBlockSchema = createInsertSchema(blocks).omit({
  indexedAt: true,
});
export const insertMuteSchema = createInsertSchema(mutes).omit({
  indexedAt: true,
});
export const insertListMuteSchema = createInsertSchema(listMutes).omit({
  indexedAt: true,
});
export const insertListBlockSchema = createInsertSchema(listBlocks).omit({
  indexedAt: true,
});
export const insertThreadMuteSchema = createInsertSchema(threadMutes).omit({
  indexedAt: true,
});
export const insertUserPreferencesSchema = createInsertSchema(
  userPreferences
).omit({ createdAt: true, updatedAt: true });
export const insertSessionSchema = createInsertSchema(sessions).omit({
  createdAt: true,
  updatedAt: true,
});
export const insertAuthorizedAdminSchema = createInsertSchema(
  authorizedAdmins
).omit({ addedAt: true });
export const insertUserSettingsSchema = createInsertSchema(userSettings).omit({
  createdAt: true,
  updatedAt: true,
});
export const insertLabelSchema = createInsertSchema(labels).omit({
  indexedAt: true,
});
export const insertLabelDefinitionSchema = createInsertSchema(
  labelDefinitions
).omit({ id: true, createdAt: true, updatedAt: true });
export const insertLabelEventSchema = createInsertSchema(labelEvents).omit({
  id: true,
  createdAt: true,
});
export const insertModerationReportSchema = createInsertSchema(
  moderationReports
).omit({ id: true, createdAt: true, updatedAt: true });
export const insertModerationActionSchema = createInsertSchema(
  moderationActions
).omit({ id: true, createdAt: true });
export const insertModeratorAssignmentSchema = createInsertSchema(
  moderatorAssignments
).omit({ id: true, assignedAt: true });
export const insertNotificationSchema = createInsertSchema(notifications).omit({
  id: true,
  indexedAt: true,
});
export const insertListSchema = createInsertSchema(lists).omit({
  indexedAt: true,
});
export const insertListItemSchema = createInsertSchema(listItems).omit({
  indexedAt: true,
});
export const insertFeedGeneratorSchema = createInsertSchema(
  feedGenerators
).omit({ indexedAt: true, likeCount: true });
export const insertStarterPackSchema = createInsertSchema(starterPacks).omit({
  indexedAt: true,
});
export const insertLabelerServiceSchema = createInsertSchema(
  labelerServices
).omit({ indexedAt: true, likeCount: true });
export const insertPushSubscriptionSchema = createInsertSchema(
  pushSubscriptions
).omit({ id: true, createdAt: true, updatedAt: true });
export const insertVideoJobSchema = createInsertSchema(videoJobs).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
// Bookmark insert schema/types
export const insertBookmarkSchema = createInsertSchema(bookmarks).omit({
  indexedAt: true,
});
export const insertQuoteSchema = createInsertSchema(quotes).omit({
  indexedAt: true,
});
export const insertVerificationSchema = createInsertSchema(verifications).omit({
  indexedAt: true,
});
export const insertActivitySubscriptionSchema = createInsertSchema(
  activitySubscriptions
).omit({ indexedAt: true });
export const insertFirehoseCursorSchema = createInsertSchema(
  firehoseCursor
).omit({ id: true, updatedAt: true });
export const insertGenericRecordSchema = createInsertSchema(
  genericRecords
).omit({ indexedAt: true });

// Types
export type User = typeof users.$inferSelect;
export type InsertUser = z.infer<typeof insertUserSchema>;
export type Post = typeof posts.$inferSelect;
export type InsertPost = z.infer<typeof insertPostSchema>;
export type FeedItem = typeof feedItems.$inferSelect;
export type InsertFeedItem = z.infer<typeof insertFeedItemSchema>;
export type Like = typeof likes.$inferSelect;
export type InsertLike = z.infer<typeof insertLikeSchema>;
export type Repost = typeof reposts.$inferSelect;
export type InsertRepost = z.infer<typeof insertRepostSchema>;
export type Follow = typeof follows.$inferSelect;
export type InsertFollow = z.infer<typeof insertFollowSchema>;
export type Block = typeof blocks.$inferSelect;
export type InsertBlock = z.infer<typeof insertBlockSchema>;
export type Mute = typeof mutes.$inferSelect;
export type InsertMute = z.infer<typeof insertMuteSchema>;
export type ListMute = typeof listMutes.$inferSelect;
export type InsertListMute = z.infer<typeof insertListMuteSchema>;
export type ListBlock = typeof listBlocks.$inferSelect;
export type InsertListBlock = z.infer<typeof insertListBlockSchema>;
export type ThreadMute = typeof threadMutes.$inferSelect;
export type InsertThreadMute = z.infer<typeof insertThreadMuteSchema>;
export type UserPreferences = typeof userPreferences.$inferSelect;
export type InsertUserPreferences = z.infer<typeof insertUserPreferencesSchema>;
export type Session = typeof sessions.$inferSelect;
export type InsertSession = z.infer<typeof insertSessionSchema>;
export type AuthorizedAdmin = typeof authorizedAdmins.$inferSelect;
export type InsertAuthorizedAdmin = z.infer<typeof insertAuthorizedAdminSchema>;
export type UserSettings = typeof userSettings.$inferSelect;
export type InsertUserSettings = z.infer<typeof insertUserSettingsSchema>;
export type Label = typeof labels.$inferSelect;
export type InsertLabel = z.infer<typeof insertLabelSchema>;
export type LabelDefinition = typeof labelDefinitions.$inferSelect;
export type InsertLabelDefinition = z.infer<typeof insertLabelDefinitionSchema>;
export type LabelEvent = typeof labelEvents.$inferSelect;
export type InsertLabelEvent = z.infer<typeof insertLabelEventSchema>;
export type ModerationReport = typeof moderationReports.$inferSelect;
export type InsertModerationReport = z.infer<
  typeof insertModerationReportSchema
>;
export type ModerationAction = typeof moderationActions.$inferSelect;
export type InsertModerationAction = z.infer<
  typeof insertModerationActionSchema
>;
export type ModeratorAssignment = typeof moderatorAssignments.$inferSelect;
export type InsertModeratorAssignment = z.infer<
  typeof insertModeratorAssignmentSchema
>;
export type Notification = typeof notifications.$inferSelect;
export type InsertNotification = z.infer<typeof insertNotificationSchema>;
export type List = typeof lists.$inferSelect;
export type InsertList = z.infer<typeof insertListSchema>;
export type ListItem = typeof listItems.$inferSelect;
export type InsertListItem = z.infer<typeof insertListItemSchema>;
export type FeedGenerator = typeof feedGenerators.$inferSelect;
export type InsertFeedGenerator = z.infer<typeof insertFeedGeneratorSchema>;
export type StarterPack = typeof starterPacks.$inferSelect;
export type InsertStarterPack = z.infer<typeof insertStarterPackSchema>;
export type LabelerService = typeof labelerServices.$inferSelect;
export type InsertLabelerService = z.infer<typeof insertLabelerServiceSchema>;
export type PushSubscription = typeof pushSubscriptions.$inferSelect;
export type InsertPushSubscription = z.infer<
  typeof insertPushSubscriptionSchema
>;
export type VideoJob = typeof videoJobs.$inferSelect;
export type Bookmark = typeof bookmarks.$inferSelect;
export type InsertVideoJob = z.infer<typeof insertVideoJobSchema>;
export type InsertBookmark = z.infer<typeof insertBookmarkSchema>;
export type Quote = typeof quotes.$inferSelect;
export type InsertQuote = z.infer<typeof insertQuoteSchema>;
export type Verification = typeof verifications.$inferSelect;
export type InsertVerification = z.infer<typeof insertVerificationSchema>;
export type ActivitySubscription = typeof activitySubscriptions.$inferSelect;
export type InsertActivitySubscription = z.infer<
  typeof insertActivitySubscriptionSchema
>;
export type FirehoseCursor = typeof firehoseCursor.$inferSelect;
export type InsertFirehoseCursor = z.infer<typeof insertFirehoseCursorSchema>;
export type GenericRecord = typeof genericRecords.$inferSelect;
export type InsertGenericRecord = z.infer<typeof insertGenericRecordSchema>;
export type PostAggregation = typeof postAggregations.$inferSelect;
export type InsertPostAggregation = typeof postAggregations.$inferInsert;
export type PostViewerState = typeof postViewerStates.$inferSelect;
export type InsertPostViewerState = typeof postViewerStates.$inferInsert;
export type ThreadContext = typeof threadContexts.$inferSelect;
export type InsertThreadContext = typeof threadContexts.$inferInsert;
export type ThreadGate = typeof threadGates.$inferSelect;
export type InsertThreadGate = typeof threadGates.$inferInsert;
export type PostGate = typeof postGates.$inferSelect;
export type InsertPostGate = typeof postGates.$inferInsert;
export type DraftRecord = typeof drafts.$inferSelect;
export type InsertDraftRecord = typeof drafts.$inferInsert;
export type PostVersion = typeof postVersions.$inferSelect;
export type InsertPostVersion = typeof postVersions.$inferInsert;
export type VideoUpload = typeof videoUploads.$inferSelect;
export type InsertVideoUpload = typeof videoUploads.$inferInsert;
export type AgeAssuranceStateRow = typeof ageAssuranceStates.$inferSelect;
export type FeedInteraction = typeof feedInteractions.$inferSelect;
export type OsintCommitProof = typeof osintCommitProofs.$inferSelect;
export type InsertOsintCommitProof = typeof osintCommitProofs.$inferInsert;
export type OsintTombstone = typeof osintTombstones.$inferSelect;
export type InsertOsintTombstone = typeof osintTombstones.$inferInsert;
export type OsintIdentityEvent = typeof osintIdentityEvents.$inferSelect;
export type InsertOsintIdentityEvent = typeof osintIdentityEvents.$inferInsert;
export type OsintTimingSignal = typeof osintTimingSignals.$inferSelect;
export type InsertOsintTimingSignal = typeof osintTimingSignals.$inferInsert;
export type OsintMediaForensic = typeof osintMediaForensics.$inferSelect;
export type InsertOsintMediaForensic = typeof osintMediaForensics.$inferInsert;
export type OsintArtifact = typeof osintArtifacts.$inferSelect;
export type InsertOsintArtifact = typeof osintArtifacts.$inferInsert;
export type OsintWatchlist = typeof osintWatchlists.$inferSelect;
export type InsertOsintWatchlist = typeof osintWatchlists.$inferInsert;
export type OsintWatchlistMatch = typeof osintWatchlistMatches.$inferSelect;
export type InsertOsintWatchlistMatch =
  typeof osintWatchlistMatches.$inferInsert;
