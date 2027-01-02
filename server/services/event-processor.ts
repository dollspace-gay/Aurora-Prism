/**
 * Event Processor for AT Protocol firehose events
 *
 * This file processes events from the Bluesky firehose relay which have dynamic
 * structures. The `any` type is used in several places where:
 * - Record content comes from the relay with varying schemas per collection type
 * - Embed structures vary based on type (images, external links, quotes, etc.)
 * - Reply/parent references may have different shapes
 *
 * Proper typing would require extensive runtime type guards for each record type.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- Firehose events have dynamic structure from relay */

import { storage as globalStorage, type IStorage } from '../storage';
import { getErrorMessage, hasErrorCode } from '../utils/error-utils';
import { db } from '../db';
import { labelService as globalLabelService, type LabelService } from './label';
import { didResolver as globalDidResolver } from './did-resolver';
import { pdsDataFetcher as globalPdsDataFetcher } from './pds-data-fetcher';
import { smartConsole } from './console-wrapper';
import { sanitizeObject } from '../utils/sanitize';
import { cacheService as globalCacheService } from '../../data-plane/server/services/cache';
import { recordValidation } from './record-validation';
import { isValidDID, isValidCID } from '../utils/security';
import { lexiconValidator } from './lexicon-validator';
import { osintIntelligence } from './osint-intelligence';

// Type for DID resolver (until it's refactored for DI)
type DidResolverType = typeof globalDidResolver;
// Type for PDS data fetcher (until it's refactored for DI)
type PdsDataFetcherType = typeof globalPdsDataFetcher;
// Type for cache service (until it's refactored for DI)
type CacheServiceType = typeof globalCacheService;
import type {
  InsertPost,
  InsertLike,
  InsertRepost,
  InsertFollow,
  InsertBlock,
  InsertList,
  InsertListItem,
  InsertFeedGenerator,
  InsertStarterPack,
  InsertLabelerService,
  InsertFeedItem,
  InsertVerification,
} from '@shared/schema';
import {
  threadGates,
  postGates,
  posts,
  postVersions,
  postAggregations,
  likes,
  postViewerStates,
  reposts,
  feedItems,
  follows,
  listItems,
  users,
} from '@shared/schema';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { withTransaction } from '../transaction-utils';
import { optimizedHydrator } from './hydration/index';
import { commitVerifier } from './commit-verifier';

import { BoundedArrayMap, BoundedMap } from '../bounded-map';
import { Semaphore } from '../semaphore';
import type { BlobRef, ATEmbed } from '../types/atproto';

function sanitizeText(text: string | undefined | null): string | undefined {
  if (!text) return undefined;
  return text.replace(/\u0000/g, '');
}

function sanitizeRequiredText(text: string | undefined | null): string {
  if (!text) return '';
  return text.replace(/\u0000/g, '');
}

/**
 * Extract CID from various blob reference formats used in AT Protocol
 * Handles:
 * - {ref: {$link: 'cid'}} (JSON format from API)
 * - {ref: {code, version, multihash}} (Binary CID object from CAR files)
 * - {cid: 'cid'} (Direct CID field)
 * - Direct CID string
 */
function extractBlobCid(
  blob: BlobRef | string | null | undefined
): string | null {
  if (!blob) return null;

  // Handle direct string
  if (typeof blob === 'string') {
    return blob === 'undefined' ? null : blob;
  }

  // Handle blob.ref field
  if (blob.ref) {
    // String CID: {ref: {$link: 'cid'}} or {ref: 'cid'}
    if (typeof blob.ref === 'string') {
      return blob.ref !== 'undefined' ? blob.ref : null;
    }

    if (blob.ref.$link) {
      return blob.ref.$link !== 'undefined' ? blob.ref.$link : null;
    }

    // Binary CID object from CAR files: {ref: {code, version, multihash}}
    if (blob.ref.code !== undefined && blob.ref.multihash) {
      try {
        // If it's already a CID object with toString method, use it
        if (
          typeof blob.ref.toString === 'function' &&
          blob.ref.toString !== Object.prototype.toString
        ) {
          const cidString = blob.ref.toString();
          return cidString !== 'undefined' ? cidString : null;
        }

        // Otherwise, construct CID from the binary parts
        const mh = blob.ref.multihash;
        const digest = mh.digest;

        // Convert digest to Uint8Array if it's an object with numeric keys
        let digestBytes: Uint8Array;
        if (
          digest &&
          typeof digest === 'object' &&
          !ArrayBuffer.isView(digest)
        ) {
          const size = mh.size || Object.keys(digest).length;
          digestBytes = new Uint8Array(size);
          for (let i = 0; i < size; i++) {
            digestBytes[i] = digest[i];
          }
        } else if (ArrayBuffer.isView(digest)) {
          digestBytes = new Uint8Array(
            digest.buffer,
            digest.byteOffset,
            digest.byteLength
          );
        } else {
          return null;
        }

        // Create a proper Multihash Digest
        const multihashDigest = Digest.create(mh.code, digestBytes);

        // Create CID from parts: version, codec, and multihash
        const version = (blob.ref.version || 1) as 0 | 1;
        const cidObj = CID.create(version, blob.ref.code, multihashDigest);

        return cidObj.toString();
      } catch (error) {
        console.error('[EXTRACT_CID] Error converting binary CID:', error);
        return null;
      }
    }
  }

  // Handle blob.cid field
  if (blob.cid) {
    return blob.cid !== 'undefined' ? blob.cid : null;
  }

  return null;
}

/**
 * Normalize embed data to ensure all blob references are valid
 * Removes invalid/empty thumb and image references that would cause validation errors
 */
function normalizeEmbed(
  embed: ATEmbed | null | undefined
): ATEmbed | null | undefined {
  if (!embed || typeof embed !== 'object') return embed;

  const normalized = { ...embed };

  // Handle external embeds with thumbnails
  if (normalized.$type === 'app.bsky.embed.external' && normalized.external) {
    normalized.external = { ...normalized.external };

    // Remove thumb if it has no valid CID
    if (normalized.external.thumb) {
      const thumbCid = extractBlobCid(normalized.external.thumb);
      if (!thumbCid) {
        delete normalized.external.thumb;
      }
    }
  }

  // Handle image embeds
  if (
    normalized.$type === 'app.bsky.embed.images' &&
    Array.isArray(normalized.images)
  ) {
    const validImages = normalized.images
      .map((img) => {
        if (!img?.image) return null;
        const imageCid = extractBlobCid(img.image);
        if (!imageCid) return null;
        return img;
      })
      .filter((img): img is NonNullable<typeof img> => img !== null);
    normalized.images = validImages;

    // If all images were invalid, remove the embed entirely
    if (validImages.length === 0) {
      return null;
    }
  }

  // Handle recordWithMedia (quote with media)
  if (
    normalized.$type === 'app.bsky.embed.recordWithMedia' &&
    normalized.media
  ) {
    const normalizedMedia = normalizeEmbed(normalized.media);
    normalized.media = normalizedMedia ?? undefined;
    // If media normalization removed all content, convert to plain record embed
    if (!normalized.media) {
      return {
        $type: 'app.bsky.embed.record',
        record: normalized.record,
      };
    }
  }

  // Handle video embeds with thumbnails
  if (normalized.$type === 'app.bsky.embed.video') {
    if (normalized.thumbnail) {
      const thumbCid = extractBlobCid(normalized.thumbnail);
      if (!thumbCid) {
        delete normalized.thumbnail;
      }
    }
  }

  return normalized;
}

interface PendingOp {
  type: 'like' | 'repost';
  payload: InsertLike | InsertRepost;
  enqueuedAt: number;
}

interface PendingUserOp {
  type: 'follow' | 'block';
  payload: InsertFollow | InsertBlock;
  enqueuedAt: number;
}

interface PendingListItem {
  payload: InsertListItem;
  enqueuedAt: number;
}

interface PendingUserCreationOp {
  repo: string;
  op: any;
  enqueuedAt: number;
}

export interface EventProcessorDependencies {
  storage?: IStorage;
  labelService?: LabelService;
  didResolver?: DidResolverType;
  pdsDataFetcher?: PdsDataFetcherType;
  cacheService?: CacheServiceType;
}

export class EventProcessor {
  private storage: IStorage;
  private labelService: LabelService;
  private didResolver: DidResolverType;
  private pdsDataFetcher: PdsDataFetcherType;
  private cacheService: CacheServiceType;
  private pendingOps = new BoundedArrayMap<string, PendingOp>(10000, 100);
  private pendingOpIndex = new BoundedMap<string, string>(5000); // opUri -> postUri
  private pendingUserOps = new BoundedArrayMap<string, PendingUserOp>(
    5000,
    100
  ); // userDid -> pending ops
  private pendingUserOpIndex = new BoundedMap<string, string>(5000); // opUri -> userDid
  private pendingListItems = new BoundedArrayMap<string, PendingListItem>(
    5000,
    100
  ); // listUri -> pending list items
  private pendingListItemIndex = new BoundedMap<string, string>(5000); // itemUri -> listUri
  private pendingUserCreationOps = new BoundedArrayMap<
    string,
    PendingUserCreationOp
  >(5000, 100); // did -> ops
  private readonly TTL_MS = 24 * 60 * 60 * 1000; // 24 hour TTL for cleanup
  private totalPendingCount = 0; // Running counter for performance
  private totalPendingUserOps = 0; // Counter for pending user ops
  private totalPendingListItems = 0; // Counter for pending list items
  private totalPendingUserCreationOps = 0;
  private userCreationCount = 0; // Counter for batch logging
  private readonly USER_BATCH_LOG_SIZE = 5000; // Log every 5000 user creations
  private skipPdsFetching = false; // Flag to disable PDS fetching during bulk operations
  private skipDataCollectionCheck = false; // Flag to skip data collection checks during user-initiated imports
  private metrics = {
    pendingQueued: 0,
    pendingFlushed: 0,
    pendingExpired: 0,
    pendingDropped: 0,
    pendingUserOpsQueued: 0,
    pendingUserOpsFlushed: 0,
    pendingUserOpsExpired: 0,
    pendingUserOpsDropped: 0,
    pendingListItemsQueued: 0,
    pendingListItemsFlushed: 0,
    pendingListItemsExpired: 0,
    pendingListItemsDropped: 0,
    pendingUserCreationOpsQueued: 0,
    pendingUserCreationOpsFlushed: 0,
    pendingUserCreationOpsExpired: 0,
  };
  private dataCollectionCache = new Map<string, boolean>(); // DID -> dataCollectionForbidden

  // Concurrent user creation limiting to prevent connection pool exhaustion
  private pendingUserCreations = new Map<string, Promise<boolean>>(); // did -> pending promise
  private userCreationSemaphore: Semaphore;
  // Limit concurrent user creations to avoid overwhelming DB pool
  // Set to 2x pool size to allow some queuing while preventing timeout
  private readonly MAX_CONCURRENT_USER_CREATIONS = parseInt(
    process.env.MAX_CONCURRENT_USER_CREATIONS || '10'
  );

  /**
   * Create an EventProcessor instance
   * @param deps - Dependencies (all optional, defaults to global singletons)
   */
  constructor(deps: EventProcessorDependencies = {}) {
    this.userCreationSemaphore = new Semaphore(
      this.MAX_CONCURRENT_USER_CREATIONS
    );
    this.storage = deps.storage ?? globalStorage;
    this.labelService = deps.labelService ?? globalLabelService;
    this.didResolver = deps.didResolver ?? globalDidResolver;
    this.pdsDataFetcher = deps.pdsDataFetcher ?? globalPdsDataFetcher;
    this.cacheService = deps.cacheService ?? globalCacheService;
    this.startTTLSweeper();
    // Clear cache periodically to respect setting updates
    setInterval(() => this.dataCollectionCache.clear(), 5 * 60 * 1000); // Clear every 5 minutes
  }

  /**
   * Enable/disable PDS fetching for incomplete data
   * Should be disabled during bulk CAR file imports
   */
  setSkipPdsFetching(skip: boolean) {
    this.skipPdsFetching = skip;
  }

  /**
   * Enable/disable data collection forbidden checks
   * Should be disabled when users are importing their own CAR files
   * (the check is meant to prevent collecting data about other users, not to block self-imports)
   */
  setSkipDataCollectionCheck(skip: boolean) {
    this.skipDataCollectionCheck = skip;
  }

  /**
   * Check if data collection is forbidden for a user
   * Returns true if collection is forbidden, false otherwise
   * Caches results to avoid repeated database queries
   */
  private async isDataCollectionForbidden(did: string): Promise<boolean> {
    // Check cache first
    if (this.dataCollectionCache.has(did)) {
      return this.dataCollectionCache.get(did)!;
    }

    // Query database
    const settings = await this.storage.getUserSettings(did);
    const forbidden = settings?.dataCollectionForbidden || false;

    // Cache the result
    this.dataCollectionCache.set(did, forbidden);

    return forbidden;
  }

  /**
   * Invalidate the data collection cache for a specific user
   * Called when user settings change to ensure immediate effect
   */
  invalidateDataCollectionCache(did: string) {
    this.dataCollectionCache.delete(did);
  }

  private startTTLSweeper() {
    setInterval(() => {
      this.sweepExpiredOps();
    }, 60000); // Run every minute
  }

  private sweepExpiredOps() {
    const now = Date.now();
    let expired = 0;
    let expiredListItems = 0;
    let expiredUserOps = 0;

    // Sweep pending likes/reposts
    for (const [postUri, ops] of Array.from(this.pendingOps.entries())) {
      const validOps = ops.filter((op: PendingOp) => {
        if (now - op.enqueuedAt > this.TTL_MS) {
          expired++;
          // Remove from index
          const opUri = op.payload.uri;
          this.pendingOpIndex.delete(opUri);
          return false;
        }
        return true;
      });

      if (validOps.length === 0) {
        this.pendingOps.delete(postUri);
      } else if (validOps.length < ops.length) {
        this.pendingOps.set(postUri, validOps);
      }
    }

    // Sweep pending user ops
    for (const [userDid, ops] of Array.from(this.pendingUserOps.entries())) {
      const validOps = ops.filter((op: PendingUserOp) => {
        if (now - op.enqueuedAt > this.TTL_MS) {
          expiredUserOps++;
          // Remove from index
          const opUri = op.payload.uri;
          this.pendingUserOpIndex.delete(opUri);
          return false;
        }
        return true;
      });

      if (validOps.length === 0) {
        this.pendingUserOps.delete(userDid);
      } else if (validOps.length < ops.length) {
        this.pendingUserOps.set(userDid, validOps);
      }
    }

    // Sweep pending list items
    for (const [listUri, items] of Array.from(
      this.pendingListItems.entries()
    )) {
      const validItems = items.filter((item: PendingListItem) => {
        if (now - item.enqueuedAt > this.TTL_MS) {
          expiredListItems++;
          // Remove from index
          this.pendingListItemIndex.delete(item.payload.uri);
          return false;
        }
        return true;
      });

      if (validItems.length === 0) {
        this.pendingListItems.delete(listUri);
      } else if (validItems.length < items.length) {
        this.pendingListItems.set(listUri, validItems);
      }
    }

    if (expired > 0) {
      this.totalPendingCount -= expired;
      this.metrics.pendingExpired += expired;
      smartConsole.log(
        `[EVENT_PROCESSOR] Expired ${expired} pending operations (TTL exceeded)`
      );
    }

    if (expiredUserOps > 0) {
      this.totalPendingUserOps -= expiredUserOps;
      this.metrics.pendingUserOpsExpired += expiredUserOps;
      smartConsole.log(
        `[EVENT_PROCESSOR] Expired ${expiredUserOps} pending user operations (TTL exceeded)`
      );
    }

    if (expiredListItems > 0) {
      this.totalPendingListItems -= expiredListItems;
      this.metrics.pendingListItemsExpired += expiredListItems;
      smartConsole.log(
        `[EVENT_PROCESSOR] Expired ${expiredListItems} pending list items (TTL exceeded)`
      );
    }

    let expiredUserCreationOps = 0;
    for (const [did, ops] of Array.from(
      this.pendingUserCreationOps.entries()
    )) {
      const validOps = ops.filter((op: PendingUserCreationOp) => {
        if (now - op.enqueuedAt > this.TTL_MS) {
          expiredUserCreationOps++;
          return false;
        }
        return true;
      });

      if (validOps.length === 0) {
        this.pendingUserCreationOps.delete(did);
      } else if (validOps.length < ops.length) {
        this.pendingUserCreationOps.set(did, validOps);
      }
    }

    if (expiredUserCreationOps > 0) {
      this.totalPendingUserCreationOps -= expiredUserCreationOps;
      this.metrics.pendingUserCreationOpsExpired += expiredUserCreationOps;
      smartConsole.log(
        `[EVENT_PROCESSOR] Expired ${expiredUserCreationOps} pending user creation operations (TTL exceeded)`
      );
    }
  }

  private enqueuePendingUserCreationOp(did: string, repo: string, op: any) {
    const pendingOp: PendingUserCreationOp = {
      repo,
      op,
      enqueuedAt: Date.now(),
    };
    this.pendingUserCreationOps.add(did, pendingOp);

    this.totalPendingUserCreationOps++;
    this.metrics.pendingUserCreationOpsQueued++;
    smartConsole.log(`[EVENT_PROCESSOR] Queued op for user creation: ${did}`);
  }

  private enqueuePending(postUri: string, op: PendingOp) {
    const opUri = op.payload.uri;

    // Check for duplicates
    if (this.pendingOpIndex.has(opUri)) {
      return; // Already pending, skip
    }

    // Get or create queue for this post (no limits)
    this.pendingOps.add(postUri, op);

    // Add to index
    this.pendingOpIndex.set(opUri, postUri);

    this.totalPendingCount++;
    this.metrics.pendingQueued++;
  }

  private async flushPending(postUri: string) {
    // Atomically remove queue before processing to avoid race conditions
    const ops = this.pendingOps.get(postUri);
    if (!ops || ops.length === 0) {
      return;
    }

    // Delete immediately to prevent new ops from being lost
    this.pendingOps.delete(postUri);

    smartConsole.log(
      `[EVENT_PROCESSOR] Flushing ${ops.length} pending operations for ${postUri}`
    );

    for (const op of ops) {
      try {
        if (op.type === 'like') {
          await this.storage.createLike(op.payload as InsertLike);
          this.metrics.pendingFlushed++;
        } else if (op.type === 'repost') {
          await this.storage.createRepost(op.payload as InsertRepost);
          this.metrics.pendingFlushed++;
        }

        // Remove from index
        const opUri = op.payload.uri;
        this.pendingOpIndex.delete(opUri);
        this.totalPendingCount--;
      } catch (error: unknown) {
        // If still failing, skip it
        smartConsole.error(
          `[EVENT_PROCESSOR] Error flushing pending ${op.type}:`,
          getErrorMessage(error)
        );
        // Still remove from index and count
        const opUri = op.payload.uri;
        this.pendingOpIndex.delete(opUri);
        this.totalPendingCount--;
      }
    }
  }

  private cancelPendingOp(opUri: string) {
    // Find and remove pending op from queue
    const postUri = this.pendingOpIndex.get(opUri);
    if (!postUri) {
      return; // Not pending
    }

    const queue = this.pendingOps.get(postUri);
    if (!queue) {
      return;
    }

    // Filter out the op and count removed
    const filteredQueue = queue.filter((op) => op.payload.uri !== opUri);
    const removed = queue.length - filteredQueue.length;

    if (filteredQueue.length === 0) {
      this.pendingOps.delete(postUri);
    } else if (removed > 0) {
      this.pendingOps.set(postUri, filteredQueue);
    }

    // Update count and index
    if (removed > 0) {
      this.totalPendingCount -= removed;
      this.pendingOpIndex.delete(opUri);
    }
  }

  private enqueuePendingUserOp(userDid: string, op: PendingUserOp) {
    const opUri = op.payload.uri;

    if (this.pendingUserOpIndex.has(opUri)) {
      return;
    }

    const queue = this.pendingUserOps.get(userDid) || [];
    queue.push(op);
    this.pendingUserOps.set(userDid, queue);
    this.pendingUserOpIndex.set(opUri, userDid);
    this.totalPendingUserOps++;
    this.metrics.pendingUserOpsQueued++;
  }

  async flushPendingUserOps(userDid: string) {
    const ops = this.pendingUserOps.get(userDid);
    if (!ops || ops.length === 0) {
      return;
    }

    this.pendingUserOps.delete(userDid);

    for (const op of ops) {
      try {
        if (op.type === 'follow') {
          await this.storage.createFollow(op.payload as InsertFollow);
        } else if (op.type === 'block') {
          await this.storage.createBlock(op.payload as InsertBlock);
        }
        this.metrics.pendingUserOpsFlushed++;
        this.pendingUserOpIndex.delete(op.payload.uri);
        this.totalPendingUserOps--;
      } catch {
        // Skip on error
      }
    }
  }

  private cancelPendingUserOp(opUri: string) {
    const userDid = this.pendingUserOpIndex.get(opUri);
    if (!userDid) return;

    const queue = this.pendingUserOps.get(userDid);
    if (!queue) return;

    const filteredQueue = queue.filter((op) => op.payload.uri !== opUri);
    const removed = queue.length - filteredQueue.length;

    if (filteredQueue.length === 0) {
      this.pendingUserOps.delete(userDid);
    } else if (removed > 0) {
      this.pendingUserOps.set(userDid, filteredQueue);
    }

    if (removed > 0) {
      this.totalPendingUserOps -= removed;
      this.pendingUserOpIndex.delete(opUri);
    }
  }

  private enqueuePendingListItem(listUri: string, item: PendingListItem) {
    const itemUri = item.payload.uri;

    // Check for duplicates
    if (this.pendingListItemIndex.has(itemUri)) {
      return; // Already pending, skip
    }

    // Get or create queue for this list (no limits)
    const queue = this.pendingListItems.get(listUri) || [];

    queue.push(item);
    this.pendingListItems.set(listUri, queue);

    // Add to index
    this.pendingListItemIndex.set(itemUri, listUri);

    this.totalPendingListItems++;
    this.metrics.pendingListItemsQueued++;
  }

  private async flushPendingListItems(listUri: string) {
    // Atomically remove queue before processing to avoid race conditions
    const items = this.pendingListItems.get(listUri);
    if (!items || items.length === 0) {
      return;
    }

    // Delete immediately to prevent new items from being lost
    this.pendingListItems.delete(listUri);

    smartConsole.log(
      `[EVENT_PROCESSOR] Flushing ${items.length} pending list items for ${listUri}`
    );

    for (const item of items) {
      try {
        await this.storage.createListItem(item.payload);
        this.metrics.pendingListItemsFlushed++;

        // Remove from index
        this.pendingListItemIndex.delete(item.payload.uri);
        this.totalPendingListItems--;
      } catch (error: unknown) {
        // If still failing, skip it
        smartConsole.error(
          `[EVENT_PROCESSOR] Error flushing pending list item:`,
          getErrorMessage(error)
        );
        // Still remove from index and count
        this.pendingListItemIndex.delete(item.payload.uri);
        this.totalPendingListItems--;
      }
    }
  }

  async flushPendingUserCreationOps(did: string) {
    const ops = this.pendingUserCreationOps.get(did);
    if (!ops || ops.length === 0) {
      return;
    }

    this.pendingUserCreationOps.delete(did);

    smartConsole.log(
      `[EVENT_PROCESSOR] Flushing ${ops.length} pending user creation operations for ${did}`
    );

    for (const pendingOp of ops) {
      // Reprocess the original commit operation
      await this.processCommit({ repo: pendingOp.repo, ops: [pendingOp.op] });
      this.totalPendingUserCreationOps--;
      this.metrics.pendingUserCreationOpsFlushed++;
    }
  }

  getMetrics() {
    return {
      ...this.metrics,
      pendingCount: this.totalPendingCount,
      pendingUserOpsCount: this.totalPendingUserOps,
      pendingListItemsCount: this.totalPendingListItems,
      pendingUserCreationOpsCount: this.totalPendingUserCreationOps,
      activeUserCreations: this.userCreationSemaphore.getActive(),
      pendingUserCreationDeduplication: this.pendingUserCreations.size,
    };
  }

  /**
   * Retry processing pending operations for users that might now have their data available
   */
  async retryPendingOperations() {
    smartConsole.log(`[EVENT_PROCESSOR] Retrying pending operations...`);

    let retriedCount = 0;

    // Retry pending user creation operations
    for (const [did, ops] of Array.from(
      this.pendingUserCreationOps.entries()
    )) {
      try {
        // Check if user now exists
        const user = await this.storage.getUser(did);
        if (user) {
          // User exists, flush the operations
          await this.flushPendingUserCreationOps(did);
          retriedCount += ops.length;
        }
      } catch (error) {
        smartConsole.error(
          `[EVENT_PROCESSOR] Error retrying user creation ops for ${did}:`,
          error
        );
      }
    }

    // Retry pending user operations
    for (const [userDid, ops] of Array.from(this.pendingUserOps.entries())) {
      try {
        // Check if user now exists
        const user = await this.storage.getUser(userDid);
        if (user) {
          // User exists, flush the operations
          await this.flushPendingUserOps(userDid);
          retriedCount += ops.length;
        }
      } catch (error) {
        smartConsole.error(
          `[EVENT_PROCESSOR] Error retrying user ops for ${userDid}:`,
          error
        );
      }
    }

    // Retry pending list items
    for (const [listUri, items] of Array.from(
      this.pendingListItems.entries()
    )) {
      try {
        // Check if list now exists
        const list = await this.storage.getList(listUri);
        if (list) {
          // List exists, flush the items
          await this.flushPendingListItems(listUri);
          retriedCount += items.length;
        }
      } catch (error) {
        smartConsole.error(
          `[EVENT_PROCESSOR] Error retrying list items for ${listUri}:`,
          error
        );
      }
    }

    // Retry pending likes/reposts
    for (const [postUri, ops] of Array.from(this.pendingOps.entries())) {
      try {
        // Check if post now exists
        const post = await this.storage.getPost(postUri);
        if (post) {
          // Post exists, flush the operations
          await this.flushPending(postUri);
          retriedCount += ops.length;
        }
      } catch (error) {
        smartConsole.error(
          `[EVENT_PROCESSOR] Error retrying pending ops for ${postUri}:`,
          error
        );
      }
    }

    if (retriedCount > 0) {
      smartConsole.log(
        `[EVENT_PROCESSOR] Successfully retried ${retriedCount} pending operations`
      );
    }

    return retriedCount;
  }

  private async ensureUser(did: string): Promise<boolean> {
    // Check if there's already a pending creation for this user
    // This prevents duplicate concurrent operations for the same user
    const existingCreation = this.pendingUserCreations.get(did);
    if (existingCreation) {
      return existingCreation;
    }

    // Create the promise and store it
    const creationPromise = this.ensureUserInternal(did);
    this.pendingUserCreations.set(did, creationPromise);

    // Clean up after completion
    creationPromise.finally(() => {
      this.pendingUserCreations.delete(did);
    });

    return creationPromise;
  }

  private async ensureUserInternal(did: string): Promise<boolean> {
    try {
      // First check if user exists - quick DB query
      const user = await this.storage.getUser(did);

      if (!user) {
        // Wait if we're at the concurrent creation limit
        // This prevents overwhelming the database with too many concurrent user creations

        await this.userCreationSemaphore.acquire();

        try {
          // User doesn't exist - we need to create them
          // CRITICAL: We skip DID resolution during initial creation to avoid holding DB connections
          // for extended periods, which would exhaust the connection pool
          // The user will be marked for profile fetching to get the proper handle later

          // Use 'handle.invalid' as a temporary fallback (matches Bluesky's approach)
          // This will be updated when the profile is fetched with the actual handle
          const INVALID_HANDLE = 'handle.invalid';

          // Create user with fallback handle - will be updated when profile is fetched
          // This keeps the DB operation fast
          try {
            await this.storage.createUser({
              did,
              handle: INVALID_HANDLE, // Use standard fallback handle
            });

            // Mark user for profile fetching to get proper handle and avatar/banner data
            // Skip during bulk operations to avoid overwhelming the system
            if (!this.skipPdsFetching) {
              this.pdsDataFetcher.markIncomplete('user', did);
            }

            // Batch logging: only log every 5000 user creations
            this.userCreationCount++;
            if (this.userCreationCount % this.USER_BATCH_LOG_SIZE === 0) {
              smartConsole.log(
                `[EVENT_PROCESSOR] Created ${this.USER_BATCH_LOG_SIZE} users (total: ${this.userCreationCount})`
              );
            }
          } catch (createError: any) {
            // If createUser resulted in a unique constraint violation, it means the user was created
            // by a parallel process. This is fine - we can continue.
            if (createError.code !== '23505') {
              throw createError;
            }
          }
        } finally {
          this.userCreationSemaphore.release();
        }
      } else if (!user.avatarUrl && !user.displayName) {
        // User exists but has no profile data - mark for fetching
        // Skip during bulk operations to avoid overwhelming the system
        if (!this.skipPdsFetching) {
          this.pdsDataFetcher.markIncomplete('user', did);
        }
      }

      // If we reach here, the user *should* exist, either from before or from creation.
      // Now, flush all pending operations for this user.
      await this.flushPendingUserOps(did);
      await this.flushPendingUserCreationOps(did);
      return true;
    } catch (error: unknown) {
      // If createUser resulted in a unique constraint violation, it means the user was created
      // by a parallel process. We can treat this as a success and flush the queues.
      if (hasErrorCode(error, '23505')) {
        await this.flushPendingUserOps(did);
        await this.flushPendingUserCreationOps(did);
        return true;
      }
      smartConsole.error(
        `[EVENT_PROCESSOR] Error ensuring user ${did}:`,
        error
      );
      return false;
    }
  }

  /**
   * Mark an entry as incomplete for PDS data fetching
   */
  private markIncompleteForFetch(
    action: string,
    uri: string,
    constraint?: string
  ) {
    try {
      // Extract DID from URI
      const uriParts = uri.split('/');
      if (uriParts.length < 3) return;

      const did = uriParts[2]; // URI format: at://did/collection/rkey

      // Determine the type based on the action and constraint
      let type:
        | 'user'
        | 'post'
        | 'like'
        | 'repost'
        | 'follow'
        | 'list'
        | 'listitem'
        | 'feedgen'
        | 'starterpack'
        | 'labeler'
        | 'record' = 'user';

      if (action === 'create' || action === 'update') {
        if (uri.includes('/app.bsky.feed.post/')) {
          type = 'post';
        } else if (uri.includes('/app.bsky.feed.like/')) {
          type = 'like';
        } else if (uri.includes('/app.bsky.feed.repost/')) {
          type = 'repost';
        } else if (uri.includes('/app.bsky.graph.follow/')) {
          type = 'follow';
        } else if (uri.includes('/app.bsky.graph.listitem/')) {
          type = 'listitem';
        } else if (uri.includes('/app.bsky.graph.list/')) {
          type = 'list';
        } else if (uri.includes('/app.bsky.feed.generator/')) {
          type = 'feedgen';
        } else if (uri.includes('/app.bsky.graph.starterpack/')) {
          type = 'starterpack';
        } else if (uri.includes('/app.bsky.labeler.service/')) {
          type = 'labeler';
        } else {
          type = 'record';
        }
      }

      this.pdsDataFetcher.markIncomplete(type, did, uri, {
        action,
        constraint,
      });
    } catch (error) {
      smartConsole.error(
        `[EVENT_PROCESSOR] Error marking incomplete entry:`,
        error
      );
    }
  }

  /**
   * Process a record (used by PDS data fetcher)
   */
  async processRecord(
    uri: string,
    cid: string,
    authorDid: string,
    record: any
  ) {
    try {
      // Validate DID and CID format before processing
      if (!isValidDID(authorDid)) {
        smartConsole.warn(
          '[EVENT_PROCESSOR] Invalid DID format: %s for record %s',
          authorDid,
          uri
        );
        return;
      }
      if (cid && !isValidCID(cid)) {
        smartConsole.warn(
          '[EVENT_PROCESSOR] Invalid CID format: %s for record %s',
          cid,
          uri
        );
        return;
      }

      // Defense-in-depth: validate record structure and limits
      const validation = recordValidation.validateRecord(record);
      if (!validation.valid) {
        smartConsole.warn(
          '[EVENT_PROCESSOR] Record validation failed for %s: %s',
          uri,
          validation.errors.join(', ')
        );
        // Block invalid records to prevent JSON bombs, stack overflow, and rendering errors
        return;
      }
      if (validation.warnings.length > 0) {
        smartConsole.log(
          '[EVENT_PROCESSOR] Record validation warnings for %s: %s',
          uri,
          validation.warnings.join(', ')
        );
      }

      const recordType = record.$type;

      switch (recordType) {
        case 'app.bsky.feed.post':
          await this.processPost(uri, cid, authorDid, record);
          break;
        case 'app.bsky.feed.like':
          await this.processLike(authorDid, { uri, cid, record });
          break;
        case 'app.bsky.feed.repost':
          await this.processRepost(uri, authorDid, record);
          break;
        case 'app.bsky.graph.follow':
          await this.processFollow(authorDid, {
            path: uri.split('at://')[1].split(authorDid + '/')[1],
            record,
          });
          break;
        case 'app.bsky.graph.block':
          await this.processBlock(uri, authorDid, record);
          break;
        case 'app.bsky.graph.list':
          await this.processList(uri, cid, authorDid, record);
          break;
        case 'app.bsky.graph.listitem':
          await this.processListItem(uri, cid, authorDid, record);
          break;
        case 'app.bsky.feed.generator':
          await this.processFeedGenerator(uri, cid, authorDid, record);
          break;
        case 'app.bsky.graph.starterpack':
          await this.processStarterPack(authorDid, {
            path: uri.split('at://')[1].split(authorDid + '/')[1],
            cid,
            record,
          });
          break;
        case 'app.bsky.labeler.service':
          await this.processLabelerService(uri, cid, authorDid, record);
          break;
        default:
          smartConsole.log(
            `[EVENT_PROCESSOR] Unknown record type: ${recordType}`
          );
      }
    } catch (error: unknown) {
      // Handle duplicate key errors gracefully (common during firehose reconnections)
      // Silently skip duplicates as they don't matter
      if (hasErrorCode(error, '23505')) {
        // Silently skip duplicates
        return;
      }
      smartConsole.error(
        `[EVENT_PROCESSOR] Error processing record ${uri}:`,
        error
      );
    }
  }

  async processCommit(event: any) {
    const { repo, ops, rev, seq, time } = event;

    // Validate repo DID format before processing any operations
    if (!isValidDID(repo)) {
      smartConsole.warn('[EVENT_PROCESSOR] Invalid repo DID format: %s', repo);
      return;
    }

    // Enforce per-repo Repo v3 TID revision monotonicity when rev is provided
    if (typeof rev === 'string' && rev.length > 0) {
      const existingRepoUser = await this.storage.getUser(repo);
      const prevRev = (
        existingRepoUser as { repoRev?: string | null } | undefined
      )?.repoRev;
      if (prevRev && !commitVerifier.isMonotonicRev(prevRev, rev, true)) {
        smartConsole.warn(
          '[EVENT_PROCESSOR] Rejecting stale/replayed commit for %s: incoming rev %s < stored rev %s',
          repo,
          rev,
          prevRev
        );
        return;
      }
      if (existingRepoUser && prevRev !== rev) {
        await db.update(users).set({ repoRev: rev }).where(eq(users.did, repo));
      }
    }

    const commitMetadata = {
      rev: typeof rev === 'string' ? rev : undefined,
      seq:
        typeof seq === 'string' || typeof seq === 'number'
          ? String(seq)
          : undefined,
      time: typeof time === 'string' ? this.safeDate(time) : undefined,
    };

    await osintIntelligence.recordCommitProof({
      repoDid: repo,
      rev: commitMetadata.rev,
      since: typeof event.since === 'string' ? event.since : null,
      seq: commitMetadata.seq,
      time: commitMetadata.time,
      commitCid:
        typeof event.commitCid === 'string' ? event.commitCid : undefined,
      proof: event.proof,
      ops: Array.isArray(ops)
        ? ops.map((o: any) => ({
            action: String(o.action || ''),
            path: String(o.path || ''),
            cid: typeof o.cid === 'string' ? o.cid : null,
          }))
        : [],
    });

    for (const op of ops) {
      const { action, path, cid } = op;
      const collection = path.split('/')[0];
      const uri = `at://${repo}/${path}`;

      // Validate CID format if present
      if (cid && !isValidCID(cid)) {
        smartConsole.warn(
          '[EVENT_PROCESSOR] Invalid CID format: %s for %s',
          cid,
          uri
        );
        continue;
      }

      try {
        if (action === 'create' || action === 'update') {
          const record = op.record;
          const recordType = record.$type;

          // Validate record structure before processing
          if (!lexiconValidator.validate(recordType, record)) {
            smartConsole.log(
              `[VALIDATOR] Invalid record: ${recordType} at ${uri}`
            );
            continue;
          }

          switch (recordType) {
            case 'app.bsky.feed.post':
              await this.processPost(
                uri,
                cid,
                repo,
                record,
                action,
                commitMetadata
              );
              break;
            case 'app.bsky.feed.like':
              await this.processLike(repo, op);
              break;
            case 'app.bsky.feed.repost':
              await this.processRepost(uri, repo, record, cid);
              break;
            case 'app.bsky.bookmark':
              await this.processBookmark(uri, repo, record, cid);
              break;
            case 'app.bsky.actor.profile':
              await this.processProfile(repo, record);
              break;
            case 'app.bsky.actor.status':
              await this.processActorStatus(repo, record, uri, cid);
              break;
            case 'app.bsky.graph.follow':
              await this.processFollow(repo, op);
              break;
            case 'app.bsky.graph.block':
              await this.processBlock(uri, repo, record);
              break;
            case 'app.bsky.graph.list':
              await this.processList(uri, cid, repo, record);
              break;
            case 'app.bsky.graph.listitem':
              await this.processListItem(uri, cid, repo, record);
              break;
            case 'app.bsky.feed.generator':
              await this.processFeedGenerator(uri, cid, repo, record);
              break;
            case 'app.bsky.graph.starterpack':
              await this.processStarterPack(repo, op);
              break;
            case 'app.bsky.labeler.service':
              await this.processLabelerService(uri, cid, repo, record);
              break;
            case 'com.atproto.label.label':
            case 'com.atproto.label.record':
              await this.processLabel(uri, repo, record);
              break;
            case 'app.bsky.graph.verification':
              await this.processVerification(uri, cid, repo, record);
              break;
            case 'app.bsky.feed.postgate':
              await this.processPostGate(uri, cid, repo, record);
              break;
            case 'app.bsky.feed.threadgate':
              await this.processThreadGate(uri, cid, repo, record);
              break;
            case 'app.bsky.graph.listblock':
              await this.processListBlock(uri, cid, repo, record);
              break;
            case 'app.bsky.notification.declaration':
              await this.processNotificationDeclaration(uri, cid, repo, record);
              break;
            case 'chat.bsky.actor.declaration':
            case 'app.bsky.actor.contentVisibilityDeclaration':
            case 'app.bsky.actor.link':
            case 'app.bsky.graph.referencelistoptout':
            case 'com.atproto.lexicon.schema':
            case 'com.atproto.memberspace.member':
            case 'com.atproto.space.policy':
            case 'com.germnetwork.declaration':
              await this.processGenericRecord(uri, cid, repo, record);
              break;
            default:
              // Handle unknown/custom record types
              await this.processGenericRecord(uri, cid, repo, record);
              break;
          }

          const rkey = path.split('/').slice(1).join('/');
          await osintIntelligence.processRecordIntelligence({
            uri,
            cid,
            repoDid: repo,
            collection,
            rkey,
            record:
              record && typeof record === 'object'
                ? (record as Record<string, unknown>)
                : {},
            relayTime: commitMetadata.time,
          });
        } else if (action === 'delete') {
          const rkey = path.split('/').slice(1).join('/');
          await osintIntelligence.captureDeleteTombstone({
            uri,
            repoDid: repo,
            collection,
            rkey,
            rev: commitMetadata.rev,
            commitCid:
              event.proof?.commitCid ||
              (typeof event.commitCid === 'string'
                ? event.commitCid
                : undefined),
            seq: commitMetadata.seq,
          });
          await this.processDelete(uri, collection);
        }
      } catch (error: unknown) {
        // Handle duplicate key errors gracefully (common during firehose reconnections)
        if (hasErrorCode(error, '23505')) {
          // Silently skip duplicates
        }
        // Handle foreign key constraint violations (record references missing data)
        else if (hasErrorCode(error, '23503')) {
          const constraint =
            (error as { constraint?: string }).constraint ||
            'unknown constraint';
          smartConsole.log(
            `[EVENT_PROCESSOR] Skipped ${action} ${uri} - referenced record not yet indexed (${constraint})`
          );

          // Mark as incomplete for PDS data fetching
          this.markIncompleteForFetch(action, uri, constraint);
        } else {
          smartConsole.error(
            `[EVENT_PROCESSOR] Error processing ${action} ${uri}:`,
            error
          );
        }
      }
    }
  }

  async processIdentity(event: any) {
    const { did } = event;
    let handle: string | undefined =
      typeof event.handle === 'string' && !event.handle.startsWith('did:')
        ? event.handle.trim()
        : undefined;

    try {
      const existingBefore = await this.storage.getUser(did);
      const previousHandle =
        existingBefore?.handle &&
        existingBefore.handle !== 'handle.invalid' &&
        !existingBefore.handle.startsWith('did:')
          ? existingBefore.handle
          : null;

      if (!handle) {
        const resolved = await this.didResolver.resolveDIDToHandle(did);
        if (resolved && !resolved.startsWith('did:')) {
          handle = resolved;
        }
      }

      if (!handle) {
        if (previousHandle) {
          handle = previousHandle;
        } else {
          handle = 'handle.invalid';
        }
      }

      await this.storage.upsertUserHandle(did, handle);
      if (handle !== 'handle.invalid' && handle !== previousHandle) {
        await osintIntelligence.recordIdentityTransition({
          did,
          eventType: 'handle_change',
          handle,
          previousHandle,
        });
      }
      smartConsole.log(`[IDENTITY] Upserted handle for ${did} to ${handle}`);
    } catch (error) {
      smartConsole.error(
        `[EVENT_PROCESSOR] Error processing identity for ${did}:`,
        error
      );
    }
  }

  async processAccount(event: any) {
    const { did, active, status } = event;
    if (!did) return;

    const isActive = active !== false;
    const normalizedStatus = isActive
      ? null
      : typeof status === 'string' && status.trim() !== ''
        ? status.trim()
        : 'deactivated';

    try {
      const existing = await this.storage.getUser(did);
      if (existing) {
        await this.storage.updateUser(did, {
          active: isActive,
          status: normalizedStatus,
        });
      } else {
        await this.storage.createUser({
          did,
          handle: 'handle.invalid',
          active: isActive,
          status: normalizedStatus,
        });
      }
      await osintIntelligence.recordIdentityTransition({
        did,
        eventType: 'account_status',
        accountActive: isActive,
        accountStatus: normalizedStatus || 'active',
      });
      smartConsole.log(
        `[ACCOUNT] Account status updated: ${did} - active: ${isActive}, status: ${normalizedStatus || 'active'}`
      );
    } catch (error) {
      smartConsole.error(
        `[EVENT_PROCESSOR] Error processing account status for ${did}:`,
        error
      );
    }
  }

  async processSync(event: any) {
    const { did, rev, seq } = event || {};
    if (!did) return;
    await this.ensureUser(did);
    if (typeof rev === 'string' && rev.length > 0) {
      const existing = await this.storage.getUser(did);
      const prevRev = (existing as { repoRev?: string | null } | undefined)
        ?.repoRev;
      if (!prevRev || commitVerifier.isMonotonicRev(prevRev, rev, true)) {
        await db.update(users).set({ repoRev: rev }).where(eq(users.did, did));
      }
    }
    smartConsole.log(
      `[SYNC] Processed Sync v1.1 state frame for ${did} (rev: ${rev || 'unknown'}, seq: ${seq || 'n/a'})`
    );
  }

  /**
   * Evaluate whether a reply author violates the root post's threadgate rules.
   */
  private async evaluateThreadGateViolation(
    rootUri: string | undefined,
    replyAuthorDid: string,
    replyUri?: string
  ): Promise<boolean> {
    if (!rootUri) return false;

    const [gate] = await db
      .select()
      .from(threadGates)
      .where(eq(threadGates.postUri, rootUri))
      .limit(1);

    if (!gate) return false;
    if (
      replyUri &&
      Array.isArray(gate.hiddenReplies) &&
      gate.hiddenReplies.includes(replyUri)
    ) {
      return true;
    }
    if (replyAuthorDid === gate.ownerDid) return false;

    if (gate.allowFollowing) {
      const [followRow] = await db
        .select({ uri: follows.uri })
        .from(follows)
        .where(
          and(
            eq(follows.followerDid, gate.ownerDid),
            eq(follows.followingDid, replyAuthorDid)
          )
        )
        .limit(1);
      if (followRow) return false;
    }

    if (gate.allowFollowers) {
      const [followerRow] = await db
        .select({ uri: follows.uri })
        .from(follows)
        .where(
          and(
            eq(follows.followerDid, replyAuthorDid),
            eq(follows.followingDid, gate.ownerDid)
          )
        )
        .limit(1);
      if (followerRow) return false;
    }

    if (gate.allowMentions) {
      const rootPost = await this.storage.getPost(rootUri);
      if (rootPost) {
        const rawFacets = Array.isArray(rootPost.facets) ? rootPost.facets : [];
        const facetMentioned = rawFacets.some(
          (facet: any) =>
            Array.isArray(facet?.features) &&
            facet.features.some(
              (f: any) =>
                f?.$type === 'app.bsky.richtext.facet#mention' &&
                f?.did === replyAuthorDid
            )
        );
        if (facetMentioned) return false;

        const replyAuthor = await this.storage.getUser(replyAuthorDid);
        if (
          replyAuthor?.handle &&
          replyAuthor.handle !== 'handle.invalid' &&
          rootPost.text
            .toLowerCase()
            .includes(`@${replyAuthor.handle.toLowerCase()}`)
        ) {
          return false;
        }
      }
    }

    if (
      gate.allowListMembers &&
      Array.isArray(gate.allowListUris) &&
      gate.allowListUris.length > 0
    ) {
      const [memberRow] = await db
        .select({ uri: listItems.uri })
        .from(listItems)
        .where(
          and(
            inArray(listItems.listUri, gate.allowListUris),
            eq(listItems.subjectDid, replyAuthorDid)
          )
        )
        .limit(1);
      if (memberRow) return false;
    }

    return true;
  }

  private async processPost(
    uri: string,
    cid: string,
    authorDid: string,
    record: any,
    action: string = 'create',
    commitMetadata?: { rev?: string; seq?: string; time?: Date }
  ) {
    const authorReady = await this.ensureUser(authorDid);
    if (!authorReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping post ${uri} - author not ready`
      );
      return;
    }

    // Check if data collection is forbidden for this user
    if (
      !this.skipDataCollectionCheck &&
      (await this.isDataCollectionForbidden(authorDid))
    ) {
      return;
    }

    const existingPost =
      action === 'update' ? await this.storage.getPost(uri) : undefined;
    const isUpdate = Boolean(existingPost);

    // Normalize embed to remove invalid blob references
    const normalizedEmbed = record.embed
      ? normalizeEmbed(record.embed)
      : undefined;

    const post: InsertPost = {
      uri,
      cid,
      authorDid,
      text: sanitizeRequiredText(record.text),
      langs: Array.isArray(record.langs) ? record.langs : undefined,
      tags: Array.isArray(record.tags) ? record.tags : [],
      parentUri: record.reply?.parent.uri,
      parentCid: record.reply?.parent.cid,
      rootUri: record.reply?.root.uri,
      rootCid: record.reply?.root.cid,
      embed: normalizedEmbed,
      facets: record.facets,
      violatesThreadGate: record.reply
        ? await this.evaluateThreadGateViolation(
            record.reply.root?.uri || record.reply.parent?.uri,
            authorDid,
            uri
          )
        : false,
      commitRev: commitMetadata?.rev,
      commitSeq: commitMetadata?.seq,
      commitTime: commitMetadata?.time,
      createdAt: this.safeDate(record.createdAt),
    };

    // Create or update post, archive post version, and ensure aggregation row exists atomically
    await withTransaction(db, async (tx) => {
      if (action === 'update') {
        await tx
          .insert(posts)
          .values(post)
          .onConflictDoUpdate({
            target: posts.uri,
            set: {
              cid: post.cid,
              text: post.text,
              langs: post.langs ?? null,
              tags: post.tags ?? [],
              parentUri: post.parentUri ?? null,
              parentCid: post.parentCid ?? null,
              rootUri: post.rootUri ?? null,
              rootCid: post.rootCid ?? null,
              embed: post.embed ?? null,
              facets: post.facets ?? null,
              violatesThreadGate: post.violatesThreadGate ?? false,
              commitRev: post.commitRev ?? null,
              commitSeq: post.commitSeq ?? null,
              commitTime: post.commitTime ?? null,
              indexedAt: new Date(),
            },
          });
      } else {
        await tx.insert(posts).values(post);
      }

      // Archive version snapshot for app.bsky.feed.getPostVersions
      await tx
        .insert(postVersions)
        .values({
          postUri: uri,
          cid: post.cid,
          record: {
            $type: 'app.bsky.feed.post',
            text: post.text,
            createdAt: post.createdAt.toISOString(),
            ...(post.langs ? { langs: post.langs } : {}),
            ...(post.tags && Array.isArray(post.tags) && post.tags.length > 0
              ? { tags: post.tags }
              : {}),
            ...(record.reply ? { reply: record.reply } : {}),
            ...(post.embed ? { embed: post.embed } : {}),
            ...(post.facets ? { facets: post.facets } : {}),
          },
          createdAt: post.createdAt,
          indexedAt: new Date(),
        })
        .onConflictDoNothing();

      // Create post aggregation record only if not already created by out-of-order likes/reposts/replies
      await tx
        .insert(postAggregations)
        .values({
          postUri: uri,
          likeCount: 0,
          repostCount: 0,
          replyCount: 0,
          bookmarkCount: 0,
          quoteCount: 0,
        })
        .onConflictDoNothing();
    });

    // If this is a newly created reply, increment the parent post's reply count and create thread context
    if (!isUpdate && record.reply?.parent.uri) {
      await this.storage.incrementPostAggregation(
        record.reply.parent.uri,
        'replyCount',
        1
      );

      const rootUri = record.reply.root?.uri || record.reply.parent.uri;
      const rootPost = await this.storage.getPost(rootUri);
      if (rootPost) {
        const rootAuthorLikeUri = await this.storage.getLikeUri(
          rootPost.authorDid,
          uri
        );

        try {
          await this.storage.createThreadContext({
            postUri: uri,
            rootAuthorLikeUri: rootAuthorLikeUri || undefined,
          });
        } catch (err) {
          if (!hasErrorCode(err, '23505')) {
            throw err;
          }
        }
      }
    }

    // Create or update feed item for the post
    const feedItem: InsertFeedItem = {
      uri: uri,
      postUri: uri,
      originatorDid: authorDid,
      type: 'post',
      sortAt: this.safeDate(record.createdAt),
      cid: cid,
      createdAt: this.safeDate(record.createdAt),
    };
    await this.storage.createFeedItem(feedItem);

    // Create notification for reply (only on new post)
    if (!isUpdate && record.reply?.parent.uri) {
      try {
        const parentPost = await this.storage.getPost(record.reply.parent.uri);
        if (parentPost && parentPost.authorDid !== authorDid) {
          await this.storage.createNotification({
            uri: `at://${uri.replace('at://', '')}#notification/reply`,
            recipientDid: parentPost.authorDid,
            authorDid,
            reason: 'reply',
            reasonSubject: uri,
            cid: cid,
            isRead: false,
            createdAt: this.safeDate(record.createdAt),
          });
        }
      } catch (error) {
        smartConsole.error(
          `[NOTIFICATION] Error creating reply notification:`,
          error
        );
      }
    }

    // Check for mentions in text (only on new post)
    if (!isUpdate) {
      try {
        const mentions = record.text?.match(/@([a-zA-Z0-9.-]+)/g) || [];
        const processedMentions = new Set<string>();

        for (const mention of mentions) {
          const handle = mention.substring(1);
          if (processedMentions.has(handle)) {
            continue;
          }

          const mentionedUser = await this.storage.getUserByHandle(handle);
          if (mentionedUser && mentionedUser.did !== authorDid) {
            await this.storage.createNotification({
              uri: `at://${uri.replace('at://', '')}#notification/mention/${mentionedUser.did}`,
              recipientDid: mentionedUser.did,
              authorDid,
              reason: 'mention',
              reasonSubject: uri,
              cid: cid,
              isRead: false,
              createdAt: this.safeDate(record.createdAt),
            });
            processedMentions.add(handle);
          }
        }
      } catch (error) {
        smartConsole.error(
          `[NOTIFICATION] Error creating mention notifications:`,
          error
        );
      }
    }

    // Handle quote posts (embed.record or embed.recordWithMedia)
    if (!isUpdate) {
      try {
        let quotedUri: string | null = null;
        let quotedCid: string | null = null;

        if (record.embed?.$type === 'app.bsky.embed.record') {
          quotedUri = record.embed.record?.uri;
          quotedCid = record.embed.record?.cid;
        } else if (record.embed?.$type === 'app.bsky.embed.recordWithMedia') {
          quotedUri = record.embed.record?.record?.uri;
          quotedCid = record.embed.record?.record?.cid;
        }

        if (quotedUri) {
          await this.storage.createQuote({
            uri: `${uri}#quote`,
            cid,
            postUri: uri,
            quotedUri,
            quotedCid: quotedCid || undefined,
            createdAt: this.safeDate(record.createdAt),
          });

          // Increment quoted post's quote count (works even if quotedPost arrives later!)
          await this.storage.incrementPostAggregation(
            quotedUri,
            'quoteCount',
            1
          );

          const quotedPost = await this.storage.getPost(quotedUri);
          if (quotedPost && quotedPost.authorDid !== authorDid) {
            await this.storage.createNotification({
              uri: `at://${uri.replace('at://', '')}#notification/quote`,
              recipientDid: quotedPost.authorDid,
              authorDid,
              reason: 'quote',
              reasonSubject: uri,
              cid: cid,
              isRead: false,
              createdAt: this.safeDate(record.createdAt),
            });
          }
        }
      } catch (error) {
        smartConsole.error(`[QUOTE] Error processing quote:`, error);
      }
    }

    // Flush any pending operations for this post
    await this.flushPending(uri);

    // Invalidate caches for this post and affected threads
    await this.cacheService.invalidatePost(uri);
    await optimizedHydrator.invalidatePost(uri);
    await this.cacheService.invalidateThread(uri);
    if (record.reply?.parent.uri) {
      await this.cacheService.invalidateThread(record.reply.parent.uri);
      await optimizedHydrator.invalidatePost(record.reply.parent.uri);
    }
    if (
      record.reply?.root.uri &&
      record.reply.root.uri !== record.reply.parent.uri
    ) {
      await this.cacheService.invalidateThread(record.reply.root.uri);
      await optimizedHydrator.invalidatePost(record.reply.root.uri);
    }
  }

  private async processLike(repo: string, op: any) {
    const { path, record, cid } = op;
    const uri = `at://${repo}/${path}`;
    const userDid = repo;

    const userReady = await this.ensureUser(userDid);
    if (!userReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping like ${uri} - user not ready, enqueuing`
      );
      this.enqueuePendingUserCreationOp(userDid, repo, op);
      return;
    }

    // Check if data collection is forbidden for this user
    if (
      !this.skipDataCollectionCheck &&
      (await this.isDataCollectionForbidden(userDid))
    ) {
      return;
    }

    const postUri = record.subject.uri;
    const like: InsertLike = {
      uri,
      userDid,
      postUri,
      createdAt: this.safeDate(record.createdAt),
    };

    // Insert like, atomically upsert post_aggregations (supports out-of-order arrival),
    // and upsert post_viewer_states (supports coexisting like + repost + bookmark)
    try {
      await withTransaction(db, async (tx) => {
        await tx.insert(likes).values(like);

        await tx
          .insert(postAggregations)
          .values({
            postUri,
            likeCount: 1,
            repostCount: 0,
            replyCount: 0,
            bookmarkCount: 0,
            quoteCount: 0,
          })
          .onConflictDoUpdate({
            target: postAggregations.postUri,
            set: {
              likeCount: sql`${postAggregations.likeCount} + 1`,
              updatedAt: new Date(),
            },
          });

        await tx
          .insert(postViewerStates)
          .values({
            postUri,
            viewerDid: userDid,
            likeUri: uri,
            bookmarked: false,
            threadMuted: false,
            replyDisabled: false,
            embeddingDisabled: false,
            pinned: false,
          })
          .onConflictDoUpdate({
            target: [postViewerStates.postUri, postViewerStates.viewerDid],
            set: {
              likeUri: uri,
              updatedAt: new Date(),
            },
          });
      });

      await this.cacheService.invalidatePost(postUri);
      await optimizedHydrator.invalidatePost(postUri, userDid);

      // Try to create notification if post exists locally (outside transaction)
      const post = await this.storage.getPost(postUri);
      if (post && post.authorDid !== userDid) {
        try {
          await this.storage.createNotification({
            uri: `at://${uri.replace('at://', '')}#notification`,
            recipientDid: post.authorDid,
            authorDid: userDid,
            reason: 'like',
            reasonSubject: postUri,
            cid: cid,
            isRead: false,
            createdAt: this.safeDate(record.createdAt),
          });
        } catch (error) {
          smartConsole.error(
            `[NOTIFICATION] Error creating like notification:`,
            error
          );
        }
      }
    } catch (error: unknown) {
      // Ignore duplicate key errors (23505)
      if (hasErrorCode(error, '23505')) {
        return;
      }
      throw error;
    }
  }

  private async processRepost(
    uri: string,
    userDid: string,
    record: any,
    cid?: string
  ) {
    const userReady = await this.ensureUser(userDid);
    if (!userReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping repost ${uri} - user not ready`
      );
      return;
    }

    // Check if data collection is forbidden for this user
    if (
      !this.skipDataCollectionCheck &&
      (await this.isDataCollectionForbidden(userDid))
    ) {
      return;
    }

    const postUri = record.subject.uri;
    const repost: InsertRepost = {
      uri,
      userDid,
      postUri,
      createdAt: this.safeDate(record.createdAt),
    };

    // Insert repost, atomically upsert post_aggregations, upsert post_viewer_states,
    // and insert feed item atomically
    try {
      await withTransaction(db, async (tx) => {
        await tx.insert(reposts).values(repost);

        await tx
          .insert(postAggregations)
          .values({
            postUri,
            likeCount: 0,
            repostCount: 1,
            replyCount: 0,
            bookmarkCount: 0,
            quoteCount: 0,
          })
          .onConflictDoUpdate({
            target: postAggregations.postUri,
            set: {
              repostCount: sql`${postAggregations.repostCount} + 1`,
              updatedAt: new Date(),
            },
          });

        await tx
          .insert(postViewerStates)
          .values({
            postUri,
            viewerDid: userDid,
            repostUri: uri,
            bookmarked: false,
            threadMuted: false,
            replyDisabled: false,
            embeddingDisabled: false,
            pinned: false,
          })
          .onConflictDoUpdate({
            target: [postViewerStates.postUri, postViewerStates.viewerDid],
            set: {
              repostUri: uri,
              updatedAt: new Date(),
            },
          });

        // Create feed item for the repost
        const feedItem: InsertFeedItem = {
          uri: uri,
          postUri: postUri,
          originatorDid: userDid,
          type: 'repost',
          sortAt: this.safeDate(record.createdAt),
          cid: cid || uri,
          createdAt: this.safeDate(record.createdAt),
        };
        await tx
          .insert(feedItems)
          .values(feedItem)
          .onConflictDoUpdate({
            target: feedItems.uri,
            set: {
              cid: feedItem.cid,
              sortAt: feedItem.sortAt,
            },
          });
      });

      await this.cacheService.invalidatePost(postUri);
      await optimizedHydrator.invalidatePost(postUri, userDid);

      // Try to create notification if post exists locally (outside transaction)
      const post = await this.storage.getPost(postUri);
      if (post && post.authorDid !== userDid) {
        try {
          await this.storage.createNotification({
            uri: `at://${uri.replace('at://', '')}#notification`,
            recipientDid: post.authorDid,
            authorDid: userDid,
            reason: 'repost',
            reasonSubject: postUri,
            cid: cid,
            isRead: false,
            createdAt: this.safeDate(record.createdAt),
          });
        } catch (error) {
          smartConsole.error(
            `[NOTIFICATION] Error creating repost notification:`,
            error
          );
        }
      }
    } catch (error: unknown) {
      // Ignore duplicate key errors (23505)
      if (hasErrorCode(error, '23505')) {
        return;
      }
      throw error;
    }
  }

  private async processBookmark(
    uri: string,
    userDid: string,
    record: any,
    _cid?: string
  ) {
    const userReady = await this.ensureUser(userDid);
    if (!userReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping bookmark ${uri} - user not ready`
      );
      return;
    }

    // Check if data collection is forbidden for this user
    if (
      !this.skipDataCollectionCheck &&
      (await this.isDataCollectionForbidden(userDid))
    ) {
      return;
    }

    const postUri = record.subject.uri;
    const bookmark = {
      uri,
      userDid,
      postUri,
      createdAt: this.safeDate(record.createdAt),
    };

    // Insert bookmark directly - foreign key constraints removed for federated data
    try {
      const created = await this.storage.createBookmark(bookmark);
      if (created) {
        await this.storage.incrementPostAggregation(
          postUri,
          'bookmarkCount',
          1
        );
      }

      // Update ONLY bookmarked flag without overwriting likeUri / repostUri / threadMuted
      await this.storage.createPostViewerState({
        postUri,
        viewerDid: userDid,
        bookmarked: true,
      });
      await optimizedHydrator.invalidatePost(postUri, userDid);
    } catch (error: unknown) {
      // Ignore duplicate key errors (23505)
      if (hasErrorCode(error, '23505')) {
        return;
      }
      throw error;
    }
  }

  /**
   * Process actor status record (app.bsky.actor.status)
   * Stores live/custom status in generic_records so profile hydration can surface statusView.
   */
  private async processActorStatus(
    did: string,
    record: any,
    uri?: string,
    cid?: string
  ) {
    try {
      await this.ensureUser(did);
      const recordUri = uri || `at://${did}/app.bsky.actor.status/self`;
      const recordCid =
        cid || 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
      await this.storage.createGenericRecord({
        uri: recordUri,
        cid: recordCid,
        authorDid: did,
        recordType: 'app.bsky.actor.status',
        record: sanitizeObject(record),
        createdAt: this.safeDate(record.createdAt),
      });
      smartConsole.log(`[ACTOR_STATUS] Stored status for ${did}: ${recordUri}`);
    } catch (error) {
      smartConsole.error(
        `[EVENT_PROCESSOR] Error processing actor status for ${did}:`,
        error
      );
    }
  }

  private async processProfile(did: string, record: any) {
    // Resolve DID to get handle from DID document
    const resolvedHandle = await this.didResolver.resolveDIDToHandle(did);
    const existingUser = await this.storage.getUser(did);

    // Preserve an existing verified handle when network DID resolution misses or times out
    const preservedHandle =
      existingUser?.handle &&
      existingUser.handle !== 'handle.invalid' &&
      !existingUser.handle.startsWith('did:')
        ? existingUser.handle
        : undefined;

    const effectiveHandle =
      resolvedHandle || preservedHandle || 'handle.invalid';

    const profileData = {
      handle: effectiveHandle,
      displayName: sanitizeText(record.displayName),
      description: sanitizeText(record.description),
      avatarUrl: extractBlobCid(record.avatar),
      bannerUrl: extractBlobCid(record.banner),
      pinnedPost: record.pinnedPost || null,
      profileRecord: record,
    };

    if (existingUser) {
      await this.storage.updateUser(did, profileData);
      if (resolvedHandle) {
        smartConsole.log(
          `[EVENT_PROCESSOR] Updated user ${did} with handle ${resolvedHandle}`
        );
      }
    } else {
      await this.storage.createUser({ did, ...profileData });
      if (resolvedHandle) {
        this.userCreationCount++;
        if (this.userCreationCount % this.USER_BATCH_LOG_SIZE === 0) {
          smartConsole.log(
            `[EVENT_PROCESSOR] Created ${this.USER_BATCH_LOG_SIZE} users (total: ${this.userCreationCount})`
          );
        }
      } else {
        smartConsole.warn(
          `[EVENT_PROCESSOR] Created user ${did} without handle (DID resolution failed)`
        );
      }
    }
  }

  private async processFollow(repo: string, op: any) {
    const { path, record, cid } = op;
    const uri = `at://${repo}/${path}`;
    const followerDid = repo;

    // Ensure the user performing the action exists
    const followerReady = await this.ensureUser(followerDid);
    if (!followerReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping follow ${uri} - follower not ready, enqueuing`
      );
      this.enqueuePendingUserCreationOp(followerDid, repo, op);
      return;
    }

    // Check if data collection is forbidden for this user
    if (
      !this.skipDataCollectionCheck &&
      (await this.isDataCollectionForbidden(followerDid))
    ) {
      return;
    }

    const followingDid = record.subject;

    // CRITICAL FIX: Ensure the user being followed also exists
    // This is especially important for CAR file imports where users may be created
    // out of order. Without this, follows won't show up in knownFollowers queries
    // because the INNER JOIN on users table will exclude follows where the
    // following user doesn't exist.
    const followingReady = await this.ensureUser(followingDid);
    if (!followingReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping follow ${uri} - following user not ready, enqueuing`
      );
      this.enqueuePendingUserCreationOp(followingDid, repo, op);
      return;
    }

    const follow: InsertFollow = {
      uri,
      followerDid,
      followingDid,
      createdAt: this.safeDate(record.createdAt),
    };

    // Insert follow directly - foreign key constraints removed for federated data
    try {
      await this.storage.createFollow(follow);

      // Invalidate following list cache for the follower
      await this.cacheService.invalidateUserFollowing(followerDid);

      // Trigger backfill of the followed user's posts (async, non-blocking)
      // Only backfill for users who have logged in (have sessions)
      this.triggerNewFollowBackfill(followerDid, followingDid);

      // Try to create notification if target user exists locally
      const followingUser = await this.storage.getUser(followingDid);
      if (followingUser) {
        try {
          await this.storage.createNotification({
            uri: `at://${uri.replace('at://', '')}#notification`,
            recipientDid: followingDid,
            authorDid: followerDid,
            reason: 'follow',
            reasonSubject: undefined,
            cid: cid,
            isRead: false,
            createdAt: this.safeDate(record.createdAt),
          });
        } catch (error) {
          smartConsole.error(
            `[NOTIFICATION] Error creating follow notification:`,
            error
          );
        }
      }
    } catch (error: unknown) {
      // Ignore duplicate key errors (23505)
      if (hasErrorCode(error, '23505')) {
        return;
      }
      smartConsole.error(
        `[EVENT_PROCESSOR] Error creating follow ${uri}:`,
        error
      );
    }
  }

  private async processBlock(uri: string, blockerDid: string, record: any) {
    // Ensure the user performing the action exists
    const blockerReady = await this.ensureUser(blockerDid);
    if (!blockerReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping block ${uri} - blocker not ready`
      );
      return;
    }

    // Check if data collection is forbidden for this user
    if (
      !this.skipDataCollectionCheck &&
      (await this.isDataCollectionForbidden(blockerDid))
    ) {
      return;
    }

    const blockedDid = record.subject;

    // CRITICAL FIX: Ensure the user being blocked also exists
    // This is especially important for CAR file imports where users may be created
    // out of order. Without this, blocks may reference non-existent users.
    const blockedReady = await this.ensureUser(blockedDid);
    if (!blockedReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping block ${uri} - blocked user not ready`
      );
      return;
    }

    const block: InsertBlock = {
      uri,
      blockerDid,
      blockedDid,
      createdAt: this.safeDate(record.createdAt),
    };

    // Insert block directly - foreign key constraints removed for federated data
    try {
      await this.storage.createBlock(block);

      // Invalidate viewer relationships cache for the blocker
      await this.cacheService.invalidateViewerRelationships(blockerDid);
    } catch (error: unknown) {
      // Ignore duplicate key errors (23505)
      if (hasErrorCode(error, '23505')) {
        return;
      }
      smartConsole.error(
        `[EVENT_PROCESSOR] Error creating block ${uri}:`,
        error
      );
    }
  }

  private async processList(
    uri: string,
    cid: string,
    creatorDid: string,
    record: any
  ) {
    const creatorReady = await this.ensureUser(creatorDid);
    if (!creatorReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping list ${uri} - creator not ready`
      );
      return;
    }

    // Check if data collection is forbidden for this user
    if (
      !this.skipDataCollectionCheck &&
      (await this.isDataCollectionForbidden(creatorDid))
    ) {
      return;
    }

    const list: InsertList = {
      uri,
      cid,
      creatorDid,
      name: sanitizeRequiredText(record.name),
      purpose: record.purpose,
      description: sanitizeText(record.description),
      avatarUrl: extractBlobCid(record.avatar),
      createdAt: this.safeDate(record.createdAt),
    };

    await this.storage.createList(list);

    // Flush any pending list items that were waiting for this list
    await this.flushPendingListItems(uri);
  }

  private async processListItem(
    uri: string,
    cid: string,
    creatorDid: string,
    record: any
  ) {
    const creatorReady = await this.ensureUser(creatorDid);
    const subjectReady = await this.ensureUser(record.subject);

    if (!creatorReady || !subjectReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping list item ${uri} - users not ready`
      );
      return;
    }

    // Check if data collection is forbidden for this user
    if (
      !this.skipDataCollectionCheck &&
      (await this.isDataCollectionForbidden(creatorDid))
    ) {
      return;
    }

    const listItem: InsertListItem = {
      uri,
      cid,
      listUri: record.list,
      subjectDid: record.subject,
      createdAt: this.safeDate(record.createdAt),
    };

    // Check if parent list exists before attempting insert (prevents FK errors in logs)
    const parentList = await this.storage.getList(record.list);
    if (!parentList) {
      // Queue the list item to be processed when the list arrives
      this.enqueuePendingListItem(record.list, {
        payload: listItem,
        enqueuedAt: Date.now(),
      });
      return;
    }

    try {
      await this.storage.createListItem(listItem);

      // Invalidate list members cache for this list
      await this.cacheService.invalidateListMembers(record.list);
    } catch (error: unknown) {
      // Fallback: if FK error still happens (race condition), queue it
      if (hasErrorCode(error, '23503')) {
        this.enqueuePendingListItem(record.list, {
          payload: listItem,
          enqueuedAt: Date.now(),
        });
      } else {
        throw error;
      }
    }
  }

  private async processLabel(uri: string, src: string, record: any) {
    try {
      await this.labelService.applyLabel({
        src,
        subject: record.uri || record.did,
        val: record.val,
        neg: record.neg || false,
        createdAt: new Date(record.cid ? record.createdAt : Date.now()),
      });
      smartConsole.log(
        `[LABEL] Applied label ${record.val} to ${record.uri || record.did} from ${src}`
      );
    } catch (error: unknown) {
      if (hasErrorCode(error, '23505')) {
        smartConsole.log(
          `[EVENT_PROCESSOR] Skipped duplicate label ${record.val} for ${record.uri || record.did}`
        );
      } else {
        smartConsole.error(`[EVENT_PROCESSOR] Error processing label:`, error);
      }
    }
  }

  private async processFeedGenerator(
    uri: string,
    cid: string,
    creatorDid: string,
    record: any
  ) {
    const creatorReady = await this.ensureUser(creatorDid);
    if (!creatorReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping feed generator ${uri} - creator not ready`
      );
      return;
    }

    // Check if data collection is forbidden for this user
    if (
      !this.skipDataCollectionCheck &&
      (await this.isDataCollectionForbidden(creatorDid))
    ) {
      return;
    }

    // If displayName is missing, try to fetch it from the creator's PDS
    let displayName = sanitizeRequiredText(record.displayName);
    const description = sanitizeText(record.description);
    const avatarUrl = extractBlobCid(record.avatar);

    if (!displayName || displayName.trim() === '') {
      smartConsole.log(
        `[EVENT_PROCESSOR] Feed generator ${uri} has no displayName, attempting to fetch from PDS...`
      );

      // Fetch complete metadata from PDS in the background
      this.fetchAndUpdateFeedGeneratorMetadata(
        uri,
        cid,
        creatorDid,
        record.did
      );

      // Use a temporary name while we fetch the real one
      displayName = 'Loading...';
    }

    const feedGenerator: InsertFeedGenerator = {
      uri,
      cid,
      creatorDid,
      did: record.did,
      displayName,
      description,
      avatarUrl,
      createdAt: this.safeDate(record.createdAt),
    };

    await this.storage.createFeedGenerator(feedGenerator);

    // Auto-discover all other feed generators from this creator
    // This runs in the background and won't block the firehose
    this.autoDiscoverCreatorFeeds(creatorDid);
  }

  /**
   * Auto-discover all feed generators from a creator when we encounter one
   * Runs asynchronously without blocking the firehose
   */
  private autoDiscoverCreatorFeeds(creatorDid: string): void {
    // Import and trigger discovery asynchronously
    // Don't await - let it run in the background
    import('./feed-generator-discovery')
      .then(({ feedGeneratorDiscovery }) => {
        feedGeneratorDiscovery
          .autoDiscoverFromCreator(creatorDid)
          .catch((error) => {
            smartConsole.error(
              `[EVENT_PROCESSOR] Failed to auto-discover feeds from ${creatorDid}:`,
              error
            );
          });
      })
      .catch((error) => {
        smartConsole.error(
          `[EVENT_PROCESSOR] Failed to import feed generator discovery:`,
          error
        );
      });
  }

  /**
   * Trigger backfill of posts from a newly followed user
   * Only backfills if the follower has ever logged in (has sessions)
   */
  private triggerNewFollowBackfill(
    followerDid: string,
    followingDid: string
  ): void {
    // Check if follower has ever logged in (async, non-blocking)
    import('../../shared/schema')
      .then(({ sessions: _sessions }) => {
        import('../db')
          .then(({ db }) => {
            db.query.sessions
              .findFirst({
                where: (s: any, { eq }: any) => eq(s.userDid, followerDid),
              })
              .then((session: any) => {
                if (session) {
                  // User has logged in, backfill the followed user's posts
                  smartConsole.log(
                    `[EVENT_PROCESSOR] Triggering post backfill for new follow: ${followerDid} -> ${followingDid}`
                  );

                  import('./auto-backfill-follows')
                    .then(({ autoBackfillFollowsService }) => {
                      autoBackfillFollowsService.backfillNewFollowPosts(
                        followingDid
                      );
                    })
                    .catch((error) => {
                      smartConsole.error(
                        `[EVENT_PROCESSOR] Failed to trigger follow backfill:`,
                        error
                      );
                    });
                }
              })
              .catch((error: any) => {
                smartConsole.error(
                  `[EVENT_PROCESSOR] Error checking session for follow backfill:`,
                  error
                );
              });
          })
          .catch((error) => {
            smartConsole.error(
              `[EVENT_PROCESSOR] Failed to import db for follow backfill:`,
              error
            );
          });
      })
      .catch((error) => {
        smartConsole.error(
          `[EVENT_PROCESSOR] Failed to import schema for follow backfill:`,
          error
        );
      });
  }

  /**
   * Fetch complete feed generator metadata from PDS and update database
   * Runs asynchronously without blocking the firehose
   */
  private fetchAndUpdateFeedGeneratorMetadata(
    uri: string,
    cid: string,
    creatorDid: string,
    feedDid: string
  ): void {
    // Import and trigger fetch asynchronously
    // Don't await - let it run in the background
    import('./feed-generator-discovery')
      .then(({ feedGeneratorDiscovery }) => {
        feedGeneratorDiscovery
          .fetchFeedGeneratorByUri(uri)
          .then(async (feedGen) => {
            if (feedGen && feedGen.displayName && feedGen.displayName.trim()) {
              // Update the feed generator with the fetched metadata
              const updatedFeedGen: InsertFeedGenerator = {
                uri,
                cid,
                creatorDid,
                did: feedDid,
                displayName: sanitizeRequiredText(feedGen.displayName),
                description: sanitizeText(feedGen.description),
                avatarUrl: extractBlobCid(feedGen.avatar),
                createdAt: this.safeDate(feedGen.createdAt),
              };

              await this.storage.updateFeedGenerator(uri, updatedFeedGen);

              smartConsole.log(
                `[EVENT_PROCESSOR] Updated feed generator ${uri} with displayName: ${feedGen.displayName}`
              );
            } else {
              smartConsole.warn(
                `[EVENT_PROCESSOR] Failed to fetch metadata for feed generator ${uri} from PDS`
              );
            }
          })
          .catch((error) => {
            smartConsole.error(
              `[EVENT_PROCESSOR] Failed to fetch feed generator metadata for ${uri}:`,
              error
            );
          });
      })
      .catch((error) => {
        smartConsole.error(
          `[EVENT_PROCESSOR] Failed to import feed generator discovery:`,
          error
        );
      });
  }

  private async processStarterPack(repo: string, op: any) {
    const { path, cid, record } = op;
    const uri = `at://${repo}/${path}`;
    const creatorDid = repo;

    const creatorReady = await this.ensureUser(creatorDid);
    if (!creatorReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping starter pack ${uri} - creator not ready, enqueuing`
      );
      this.enqueuePendingUserCreationOp(creatorDid, repo, op);
      return;
    }

    // Check if data collection is forbidden for this user
    if (
      !this.skipDataCollectionCheck &&
      (await this.isDataCollectionForbidden(creatorDid))
    ) {
      return;
    }

    const starterPack: InsertStarterPack = {
      uri,
      cid,
      creatorDid,
      name: sanitizeRequiredText(record.name),
      description: sanitizeText(record.description),
      listUri: record.list,
      feeds: record.feeds?.map((f: any) => f.uri) || [],
      createdAt: this.safeDate(record.createdAt),
    };

    await this.storage.createStarterPack(starterPack);
  }

  private async processLabelerService(
    uri: string,
    cid: string,
    creatorDid: string,
    record: any
  ) {
    const creatorReady = await this.ensureUser(creatorDid);
    if (!creatorReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping labeler service ${uri} - creator not ready`
      );
      return;
    }

    // Check if data collection is forbidden for this user
    if (
      !this.skipDataCollectionCheck &&
      (await this.isDataCollectionForbidden(creatorDid))
    ) {
      return;
    }

    const labelerService: InsertLabelerService = {
      uri,
      cid,
      creatorDid,
      policies: record.policies || {
        labelValues: [],
        labelValueDefinitions: [],
      },
      createdAt: this.safeDate(record.createdAt),
    };

    await this.storage.createLabelerService(labelerService);
    smartConsole.log(
      `[LABELER_SERVICE] Processed labeler service ${uri} for ${creatorDid}`
    );
  }

  private async processVerification(
    uri: string,
    cid: string,
    creatorDid: string,
    record: any
  ) {
    const creatorReady = await this.ensureUser(creatorDid);
    if (!creatorReady) {
      smartConsole.warn(
        `[EVENT_PROCESSOR] Skipping verification ${uri} - creator not ready`
      );
      return;
    }

    // Check if data collection is forbidden for this user
    if (
      !this.skipDataCollectionCheck &&
      (await this.isDataCollectionForbidden(creatorDid))
    ) {
      return;
    }

    const verification: InsertVerification = {
      uri,
      cid,
      subjectDid: record.subject || creatorDid,
      handle: record.handle || '',
      verifiedAt: this.safeDate(record.verifiedAt),
      createdAt: this.safeDate(record.createdAt),
    };

    await this.storage.createVerification(verification);
    smartConsole.log(
      `[VERIFICATION] Processed verification ${uri} for ${verification.subjectDid}`
    );
  }

  // Guard against invalid or missing dates in upstream records
  // Also prevents future-dated posts from appearing at the top of timelines
  private safeDate(value: string | Date | undefined): Date {
    if (!value) return new Date();
    const d = value instanceof Date ? value : new Date(value);

    // If date is invalid, return current time
    if (isNaN(d.getTime())) return new Date();

    const now = new Date();

    // If date is in the future (with 5 minute grace period for clock skew),
    // clamp it to current time to prevent timeline manipulation
    const gracePeriod = 5 * 60 * 1000; // 5 minutes in milliseconds
    if (d.getTime() > now.getTime() + gracePeriod) {
      console.warn(
        `[EVENT_PROCESSOR] Future-dated record detected (${d.toISOString()}), clamping to current time`
      );
      return now;
    }

    return d;
  }

  private async processDelete(uri: string, collection: string) {
    // Cancel pending op if it's a like/repost being deleted
    if (
      collection === 'app.bsky.feed.like' ||
      collection === 'app.bsky.feed.repost'
    ) {
      this.cancelPendingOp(uri);
    } else if (
      collection === 'app.bsky.graph.follow' ||
      collection === 'app.bsky.graph.block'
    ) {
      this.cancelPendingUserOp(uri);
    }

    // If it's a post being deleted, clear all pending likes/reposts for it
    if (collection === 'app.bsky.feed.post') {
      const ops = this.pendingOps.get(uri);
      if (ops && ops.length > 0) {
        // Remove from index and update count
        for (const op of ops) {
          this.pendingOpIndex.delete(op.payload.uri);
          this.totalPendingCount--;
        }
        this.pendingOps.delete(uri);
        smartConsole.log(
          `[EVENT_PROCESSOR] Cleared ${ops.length} pending operations for deleted post ${uri}`
        );
      }
    }

    switch (collection) {
      case 'app.bsky.feed.post':
        await this.storage.deletePost(uri);
        await this.storage.deleteFeedItem(uri);

        await this.cacheService.invalidatePost(uri);
        await optimizedHydrator.invalidatePost(uri);
        await this.cacheService.invalidateThread(uri);
        break;
      case 'app.bsky.feed.like': {
        const like = await this.storage.getLike(uri);
        if (like) {
          await this.storage.deleteLike(uri, like.userDid);
          await this.storage.incrementPostAggregation(
            like.postUri,
            'likeCount',
            -1
          );
          await this.storage.updatePostViewerState(like.postUri, like.userDid, {
            likeUri: null,
            updatedAt: new Date(),
          });
          await this.cacheService.invalidatePost(like.postUri);
          await optimizedHydrator.invalidatePost(like.postUri, like.userDid);
        }
        break;
      }
      case 'app.bsky.feed.repost': {
        const repost = await this.storage.getRepost(uri);
        if (repost) {
          await this.storage.deleteRepost(uri);
          await this.storage.deleteFeedItem(uri);
          await this.storage.incrementPostAggregation(
            repost.postUri,
            'repostCount',
            -1
          );
          await this.storage.updatePostViewerState(
            repost.postUri,
            repost.userDid,
            {
              repostUri: null,
              updatedAt: new Date(),
            }
          );
          await this.cacheService.invalidatePost(repost.postUri);
          await optimizedHydrator.invalidatePost(
            repost.postUri,
            repost.userDid
          );
        }
        break;
      }
      case 'app.bsky.bookmark': {
        const bookmark = await this.storage.getBookmark(uri);
        if (bookmark) {
          await this.storage.deleteBookmark(uri);
          await this.storage.incrementPostAggregation(
            bookmark.postUri,
            'bookmarkCount',
            -1
          );
          await this.storage.updatePostViewerState(
            bookmark.postUri,
            bookmark.userDid,
            {
              bookmarked: false,
              updatedAt: new Date(),
            }
          );
          await this.cacheService.invalidatePost(bookmark.postUri);
          await optimizedHydrator.invalidatePost(
            bookmark.postUri,
            bookmark.userDid
          );
        }
        break;
      }
      case 'app.bsky.graph.follow':
        try {
          const follow = await this.storage.getFollow(uri);
          if (follow) {
            await this.storage.deleteFollow(uri, follow.followerDid);

            // Invalidate following list cache for the follower
            await this.cacheService.invalidateUserFollowing(follow.followerDid);
          }
        } catch {
          // Fallback: extract followerDid from URI (at://did/collection/rkey)
          const uriParts = uri.replace('at://', '').split('/');
          if (uriParts.length >= 1) {
            const followerDid = uriParts[0];
            try {
              await this.storage.deleteFollow(uri, followerDid);

              // Invalidate following list cache for the follower
              await this.cacheService.invalidateUserFollowing(followerDid);
            } catch (deleteError: any) {
              smartConsole.error(
                `[EVENT_PROCESSOR] Error deleting follow ${uri}:`,
                deleteError
              );
            }
          }
        }
        break;
      case 'app.bsky.graph.block': {
        // Extract blockerDid from URI (at://did/collection/rkey)
        const uriParts = uri.replace('at://', '').split('/');
        const blockerDid = uriParts.length >= 1 ? uriParts[0] : null;

        await this.storage.deleteBlock(uri);

        // Invalidate viewer relationships cache for the blocker
        if (blockerDid) {
          await this.cacheService.invalidateViewerRelationships(blockerDid);
        }
        break;
      }
      case 'app.bsky.graph.list':
        await this.storage.deleteList(uri);
        break;
      case 'app.bsky.graph.listitem':
        // Note: Cache invalidation for the parent list will happen on next list access
        await this.storage.deleteListItem(uri);
        break;
      case 'app.bsky.feed.generator':
        await this.storage.deleteFeedGenerator(uri);
        break;
      case 'app.bsky.graph.starterpack':
        await this.storage.deleteStarterPack(uri);
        break;
      case 'app.bsky.labeler.service':
        await this.storage.deleteLabelerService(uri);
        break;
      case 'com.atproto.label.label':
      case 'com.atproto.label.record':
        await this.labelService.removeLabel(uri);
        break;
      case 'app.bsky.feed.postgate': {
        const postUri = uri.replace(
          '/app.bsky.feed.postgate/',
          '/app.bsky.feed.post/'
        );
        await db.delete(postGates).where(eq(postGates.postUri, postUri));
        await db
          .update(posts)
          .set({ hasPostGate: false })
          .where(eq(posts.uri, postUri));
        await this.cacheService.invalidatePost(postUri);
        await optimizedHydrator.invalidatePost(postUri);
        break;
      }
      case 'app.bsky.feed.threadgate': {
        const postUri = uri.replace(
          '/app.bsky.feed.threadgate/',
          '/app.bsky.feed.post/'
        );

        await db.delete(threadGates).where(eq(threadGates.postUri, postUri));
        await db
          .update(posts)
          .set({ hasThreadGate: false })
          .where(eq(posts.uri, postUri));
        await db
          .update(posts)
          .set({ violatesThreadGate: false })
          .where(eq(posts.rootUri, postUri));

        await this.cacheService.invalidateThreadGate(postUri);
        await optimizedHydrator.invalidatePost(postUri);

        smartConsole.log(
          `[EVENT_PROCESSOR] Thread gate deleted for ${uri} (post: ${postUri})`
        );
        break;
      }
      case 'app.bsky.graph.listblock':
        await this.storage.deleteListBlock(uri);
        break;
      case 'app.bsky.notification.declaration':
        smartConsole.log(
          `[EVENT_PROCESSOR] Notification declaration deletion (no-op): ${uri}`
        );
        break;
      default:
        // Handle actor.status, chat.bsky.actor.declaration, and generic record types
        await this.storage.deleteGenericRecord(uri);
        break;
    }
  }

  /**
   * Process post gate record (app.bsky.feed.postgate)
   */
  private async processPostGate(
    uri: string,
    _cid: string,
    repo: string,
    record: any
  ) {
    try {
      await this.ensureUser(repo);
      const postUri: string =
        typeof record.post === 'string' && record.post.startsWith('at://')
          ? record.post
          : uri.replace('/app.bsky.feed.postgate/', '/app.bsky.feed.post/');

      const hasDisableRule = Boolean(
        Array.isArray(record.embeddingRules) &&
        record.embeddingRules.some(
          (r: any) => r?.$type === 'app.bsky.feed.postgate#disableRule'
        )
      );
      const detachedEmbeddingUris: string[] = Array.isArray(
        record.detachedEmbeddingUris
      )
        ? record.detachedEmbeddingUris.filter(
            (u: unknown): u is string => typeof u === 'string'
          )
        : [];

      const rulesPayload: {
        disableRule?: string;
        detachedEmbeddingUris?: string[];
      } = {};
      if (hasDisableRule) {
        rulesPayload.disableRule = 'app.bsky.feed.postgate#disableRule';
      }
      if (detachedEmbeddingUris.length > 0) {
        rulesPayload.detachedEmbeddingUris = detachedEmbeddingUris;
      }

      await db
        .insert(postGates)
        .values({
          postUri,
          createdAt: this.safeDate(record.createdAt),
          embeddingRules: rulesPayload,
        })
        .onConflictDoUpdate({
          target: postGates.postUri,
          set: {
            createdAt: this.safeDate(record.createdAt),
            embeddingRules: rulesPayload,
          },
        });

      await db
        .update(posts)
        .set({ hasPostGate: true })
        .where(and(eq(posts.uri, postUri), eq(posts.authorDid, repo)));

      await this.cacheService.invalidatePost(postUri);
      await optimizedHydrator.invalidatePost(postUri);

      smartConsole.log(
        `[EVENT_PROCESSOR] Post gate processed: ${uri} for post ${postUri}`
      );
    } catch (error) {
      smartConsole.error(
        `[EVENT_PROCESSOR] Error processing post gate ${uri}:`,
        error
      );
    }
  }

  /**
   * Process thread gate record (app.bsky.feed.threadgate)
   */
  private async processThreadGate(
    uri: string,
    _cid: string,
    repo: string,
    record: any
  ) {
    try {
      const postUri =
        typeof record.post === 'string' && record.post.startsWith('at://')
          ? record.post
          : uri.replace('/app.bsky.feed.threadgate/', '/app.bsky.feed.post/');

      const allowMentions =
        record.allow?.some(
          (rule: any) => rule.$type === 'app.bsky.feed.threadgate#mentionRule'
        ) || false;
      const allowFollowing =
        record.allow?.some(
          (rule: any) => rule.$type === 'app.bsky.feed.threadgate#followingRule'
        ) || false;
      const allowFollowers =
        record.allow?.some(
          (rule: any) => rule.$type === 'app.bsky.feed.threadgate#followerRule'
        ) || false;
      const listRules =
        record.allow?.filter(
          (rule: any) => rule.$type === 'app.bsky.feed.threadgate#listRule'
        ) || [];
      const allowListMembers = listRules.length > 0;
      const allowListUris = listRules
        .map((rule: any) => rule.list)
        .filter(Boolean);
      const hiddenReplies: string[] = Array.isArray(record.hiddenReplies)
        ? record.hiddenReplies.filter(
            (u: unknown): u is string => typeof u === 'string'
          )
        : [];

      await db
        .insert(threadGates)
        .values({
          postUri,
          ownerDid: repo,
          allowMentions,
          allowFollowing,
          allowFollowers,
          allowListMembers,
          allowListUris: allowListUris.length > 0 ? allowListUris : [],
          hiddenReplies,
          createdAt: this.safeDate(record.createdAt),
        })
        .onConflictDoUpdate({
          target: threadGates.postUri,
          set: {
            allowMentions,
            allowFollowing,
            allowFollowers,
            allowListMembers,
            allowListUris: allowListUris.length > 0 ? allowListUris : [],
            hiddenReplies,
            createdAt: this.safeDate(record.createdAt),
            updatedAt: new Date(),
          },
        });

      await db
        .update(posts)
        .set({ hasThreadGate: true })
        .where(eq(posts.uri, postUri));

      // Re-evaluate existing replies in this thread against the new/updated threadgate
      const existingReplies = await db
        .select({
          uri: posts.uri,
          authorDid: posts.authorDid,
        })
        .from(posts)
        .where(eq(posts.rootUri, postUri));

      for (const reply of existingReplies) {
        const violates = await this.evaluateThreadGateViolation(
          postUri,
          reply.authorDid,
          reply.uri
        );
        await db
          .update(posts)
          .set({ violatesThreadGate: violates })
          .where(eq(posts.uri, reply.uri));
        await optimizedHydrator.invalidatePost(reply.uri);
      }

      await this.cacheService.invalidateThreadGate(postUri);
      await optimizedHydrator.invalidatePost(postUri);

      smartConsole.log(
        `[EVENT_PROCESSOR] Thread gate processed: ${uri} for post ${postUri}`
      );
    } catch (error) {
      smartConsole.error(
        `[EVENT_PROCESSOR] Error processing thread gate ${uri}:`,
        error
      );
    }
  }

  /**
   * Process list block record (app.bsky.graph.listblock)
   */
  private async processListBlock(
    uri: string,
    _cid: string,
    repo: string,
    record: any
  ) {
    try {
      const blockerReady = await this.ensureUser(repo);
      if (!blockerReady) {
        return;
      }
      if (!record?.subject || typeof record.subject !== 'string') {
        return;
      }
      await this.storage.createListBlock({
        uri,
        blockerDid: repo,
        listUri: record.subject,
        createdAt: this.safeDate(record.createdAt),
      });
      await this.cacheService.invalidateViewerRelationships(repo);
      smartConsole.log(
        `[EVENT_PROCESSOR] List block processed: ${uri} -> ${record.subject}`
      );
    } catch (error) {
      if (!hasErrorCode(error, '23505')) {
        smartConsole.error(
          `[EVENT_PROCESSOR] Error processing list block ${uri}:`,
          error
        );
      }
    }
  }

  /**
   * Process notification declaration record
   */
  private async processNotificationDeclaration(
    uri: string,
    _cid: string,
    _repo: string,
    _record: any
  ) {
    // Notification declarations are typically stored as user preferences
    // For now, we'll just log them as they're not critical for basic functionality
    smartConsole.log(
      `[EVENT_PROCESSOR] Notification declaration processed: ${uri}`
    );
  }

  /**
   * Process generic/unknown record types
   */
  private async processGenericRecord(
    uri: string,
    cid: string,
    repo: string,
    record: any
  ) {
    try {
      const recordType = record.$type || 'unknown';
      const createdAt = record.createdAt
        ? new Date(record.createdAt)
        : new Date();

      await this.storage.createGenericRecord({
        uri,
        cid,
        authorDid: repo,
        recordType,
        record: sanitizeObject(record),
        createdAt,
      });

      smartConsole.log(
        `[EVENT_PROCESSOR] Generic record processed: ${recordType} - ${uri}`
      );
    } catch (error: unknown) {
      if (hasErrorCode(error, '23505')) {
        // Duplicate key - skip silently
        return;
      }
      console.error(
        '[EVENT_PROCESSOR] Error processing generic record %s:',
        uri,
        error
      );
    }
  }
}

/**
 * Global singleton instance (for backwards compatibility)
 * @deprecated Prefer using createEventProcessor() with DI
 */
export const eventProcessor = new EventProcessor();

/**
 * Factory function for creating EventProcessor with dependency injection
 * @param deps - Dependencies to inject
 */
export function createEventProcessor(
  deps: EventProcessorDependencies
): EventProcessor {
  return new EventProcessor(deps);
}
