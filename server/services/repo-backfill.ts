/**
 * Repo Backfill Service - Fetches complete repository CAR files from PDSs
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- AT Protocol repo records have dynamic structures */

import { AtpAgent } from '@atproto/api';
import { IdResolver } from '@atproto/identity';
import { readCar, MemoryBlockstore, Repo } from '@atproto/repo';
import { EventProcessor } from './event-processor';
import { storage } from '../storage';
import { pdsDataFetcher } from './pds-data-fetcher';
import { logCollector } from './log-collector';
import { sanitizeObject } from '../utils/sanitize';
import { createHash } from 'crypto';
import {
  getErrorMessage,
  hasErrorCode,
  getErrorStatus,
} from '../utils/error-utils';

// Use the main application storage instead of creating a separate connection
// This ensures backfilled records are stored in the same database as the web view

// Create dedicated event processor for repo backfill using main storage
const repoEventProcessor = new EventProcessor({ storage });

// Create DID resolver for finding PDS endpoints
const didResolver = new IdResolver();

/**
 * Generate a synthetic CID for backfilled records
 * Creates a deterministic CID based on the record content using proper base32 encoding
 */
function generateSyntheticCid(record: any, did: string, path: string): string {
  // Create a deterministic hash from the record content
  const recordString = JSON.stringify({ record, did, path });
  const hashBuffer = createHash('sha256').update(recordString).digest();

  // Convert to proper base32 encoding (RFC4648) for CID
  // Base32 alphabet: ABCDEFGHIJKLMNOPQRSTUVWXYZ234567
  const base32Encode = (buffer: Buffer): string => {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
    let result = '';
    let bits = 0;
    let value = 0;

    for (let i = 0; i < buffer.length; i++) {
      value = (value << 8) | buffer[i];
      bits += 8;

      while (bits >= 5) {
        result += alphabet[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }

    if (bits > 0) {
      result += alphabet[(value << (5 - bits)) & 31];
    }

    return result;
  };

  // CIDv1 (0x01) + dag-cbor (0x71) + sha2-256 (0x12) + 32-byte length (0x20)
  const cidBytes = Buffer.concat([
    Buffer.from([0x01, 0x71, 0x12, 0x20]),
    hashBuffer,
  ]);
  const base32Hash = base32Encode(cidBytes);
  return `b${base32Hash}`;
}

export interface RepoBackfillProgress {
  lastProcessedDid: string | null;
  totalReposProcessed: number;
  totalRecordsProcessed: number;
  totalRecordsSkipped: number;
  startTime: Date;
  lastUpdateTime: Date;
  isRunning: boolean;
}

export class RepoBackfillService {
  private agent: AtpAgent;
  private isRunning = false;
  private progress: RepoBackfillProgress = {
    lastProcessedDid: null,
    totalReposProcessed: 0,
    totalRecordsProcessed: 0,
    totalRecordsSkipped: 0,
    startTime: new Date(),
    lastUpdateTime: new Date(),
    isRunning: false,
  };

  private readonly CONCURRENT_FETCHES = 50; // Parallel repo fetches (increased for powerful production machines)
  private readonly backfillDays: number;
  private cutoffDate: Date | null = null;
  private readonly pdsHost: string;

  constructor(pdsHost: string = 'https://bsky.network') {
    this.pdsHost = pdsHost;
    this.agent = new AtpAgent({ service: pdsHost });

    // Use same backfill days config as firehose backfill
    const backfillDaysRaw = parseInt(process.env.BACKFILL_DAYS || '0');
    this.backfillDays =
      !isNaN(backfillDaysRaw) && backfillDaysRaw >= -1 ? backfillDaysRaw : 0;
  }

  async backfillSingleRepo(did: string, days?: number): Promise<void> {
    // If 'days' is provided, use it. Otherwise, fall back to the instance-level setting.
    const backfillDuration = days !== undefined ? days : this.backfillDays;

    // Set cutoff date if needed
    // days === 0 means "all time" (no date filter)
    // days > 0 means "last N days"
    if (backfillDuration > 0) {
      this.cutoffDate = new Date();
      this.cutoffDate.setDate(this.cutoffDate.getDate() - backfillDuration);
      console.log(
        `[REPO_BACKFILL] Cutoff date for ${did}: ${this.cutoffDate.toISOString()} (${backfillDuration} days)`
      );
    } else {
      this.cutoffDate = null;
      console.log(
        `[REPO_BACKFILL] No cutoff date for ${did} (importing all records)`
      );
    }

    console.log('[REPO_BACKFILL] Fetching complete repository for %s...', did);

    try {
      await this.fetchAndProcessRepo(did);
      console.log('[REPO_BACKFILL] ✓ Successfully processed %s', did);
    } catch (error: unknown) {
      console.error(
        '[REPO_BACKFILL] Error processing %s:',
        did,
        getErrorMessage(error)
      );
      throw error;
    }
  }

  /**
   * List repositories containing records in a specific collection (ATProto Sync v1.1)
   */
  async listReposByCollection(
    collection: string,
    limit: number = 500,
    cursor?: string
  ): Promise<{ cursor?: string; repos: Array<{ did: string }> }> {
    const response = await this.agent.com.atproto.sync.listReposByCollection({
      collection,
      limit,
      cursor,
    });
    return {
      cursor: response.data.cursor,
      repos: response.data.repos.map((repo) => ({ did: repo.did })),
    };
  }

  /**
   * Targeted backfill of repositories containing a specific lexicon collection
   */
  async backfillCollection(
    collection: string,
    maxRepos?: number
  ): Promise<{ collection: string; reposProcessed: number }> {
    let cursor: string | undefined;
    let reposProcessed = 0;

    do {
      const remaining =
        maxRepos !== undefined
          ? Math.max(0, maxRepos - reposProcessed)
          : undefined;
      if (remaining === 0) break;

      const pageLimit =
        remaining !== undefined ? Math.min(500, remaining) : 500;
      const page = await this.listReposByCollection(
        collection,
        pageLimit,
        cursor
      );
      const dids = page.repos.map((r) => r.did);

      for (let i = 0; i < dids.length; i += this.CONCURRENT_FETCHES) {
        const batch = dids.slice(i, i + this.CONCURRENT_FETCHES);
        await Promise.allSettled(
          batch.map((did) => this.fetchAndProcessRepo(did))
        );
        reposProcessed += batch.length;
      }

      cursor = page.cursor;
    } while (cursor);

    return { collection, reposProcessed };
  }

  async start(): Promise<void> {
    if (this.isRunning) {
      throw new Error('Repo backfill is already running');
    }

    if (this.backfillDays === 0) {
      console.log('[REPO_BACKFILL] Backfill is disabled (BACKFILL_DAYS=0)');
      return;
    }

    // Configure backfill mode
    let backfillMode: string;
    if (this.backfillDays === -1) {
      backfillMode = 'TOTAL (entire network history)';
      this.cutoffDate = null;
    } else {
      backfillMode = `${this.backfillDays} days`;
      this.cutoffDate = new Date();
      this.cutoffDate.setDate(this.cutoffDate.getDate() - this.backfillDays);
    }

    console.log(
      `[REPO_BACKFILL] Starting ${backfillMode} repository-based historical backfill...`
    );
    if (this.cutoffDate) {
      console.log(
        `[REPO_BACKFILL] Cutoff date: ${this.cutoffDate.toISOString()}`
      );
    }

    this.isRunning = true;
    this.progress = {
      lastProcessedDid: null,
      totalReposProcessed: 0,
      totalRecordsProcessed: 0,
      totalRecordsSkipped: 0,
      startTime: new Date(),
      lastUpdateTime: new Date(),
      isRunning: true,
    };

    try {
      await this.runRepoBackfill();
      console.log('[REPO_BACKFILL] Backfill completed successfully');
    } catch (error) {
      console.error('[REPO_BACKFILL] Error during backfill:', error);
      logCollector.error('Repo backfill error', { error });
      this.isRunning = false;
      this.progress.isRunning = false;
      throw error;
    }
  }

  private async runRepoBackfill(): Promise<void> {
    try {
      // Fetch ALL repos from the network at once (no batching)
      console.log('[REPO_BACKFILL] Fetching all repos from the network...');
      const response = await this.agent.com.atproto.sync.listRepos({
        limit: 10000, // Large limit to get all repos at once
      });

      const repos = response.data.repos;
      console.log(
        `[REPO_BACKFILL] Fetched ${repos.length} repos, processing all at once...`
      );

      // Process all repos in parallel batches
      const batches: string[][] = [];
      for (let i = 0; i < repos.length; i += this.CONCURRENT_FETCHES) {
        batches.push(
          repos.slice(i, i + this.CONCURRENT_FETCHES).map((r) => r.did)
        );
      }

      console.log(
        `[REPO_BACKFILL] Processing ${batches.length} batches with ${this.CONCURRENT_FETCHES} concurrent fetches per batch...`
      );

      for (const batch of batches) {
        await Promise.allSettled(
          batch.map((did) => this.fetchAndProcessRepo(did))
        );

        // Log progress after each batch
        const elapsed = Date.now() - this.progress.startTime.getTime();
        const rate = this.progress.totalRecordsProcessed / (elapsed / 1000);
        console.log(
          `[REPO_BACKFILL] Progress: ${this.progress.totalReposProcessed} repos, ` +
            `${this.progress.totalRecordsProcessed} records processed, ` +
            `${this.progress.totalRecordsSkipped} skipped (${rate.toFixed(0)} rec/s)`
        );
      }
    } catch (error: unknown) {
      console.error('[REPO_BACKFILL] Error listing repos:', error);
      logCollector.error('Repo backfill list error', { error });
    }

    this.isRunning = false;
    this.progress.isRunning = false;
  }

  private async fetchAndProcessRepo(did: string): Promise<void> {
    try {
      // Resolve DID to find the PDS endpoint
      console.log('[REPO_BACKFILL] Resolving DID %s...', did);
      const didDoc = await didResolver.did.resolve(did);

      if (!didDoc || !didDoc.service) {
        console.warn(
          `[REPO_BACKFILL] Could not resolve DID document for ${did}`
        );
        return;
      }

      // Find the PDS service endpoint
      const pdsService = didDoc.service.find(
        (s: any) =>
          s.id === '#atproto_pds' || s.type === 'AtprotoPersonalDataServer'
      );

      if (!pdsService || !pdsService.serviceEndpoint) {
        console.warn('[REPO_BACKFILL] No PDS endpoint found for %s', did);
        return;
      }

      const pdsUrl = pdsService.serviceEndpoint;
      if (typeof pdsUrl !== 'string') {
        console.warn(
          '[REPO_BACKFILL] Invalid PDS endpoint found for %s:',
          did,
          pdsUrl
        );
        return;
      }
      console.log('[REPO_BACKFILL] Resolved %s to PDS: %s', did, pdsUrl);

      // Create agent for the user's PDS
      const pdsAgent = new AtpAgent({ service: pdsUrl });

      // Fetch complete repository as CAR file from the PDS
      const response = await pdsAgent.com.atproto.sync.getRepo({ did });

      const isUint8Array = (data: unknown): data is Uint8Array => {
        return data instanceof Uint8Array;
      };

      let dataLength = 'unknown';
      if (isUint8Array(response.data)) {
        dataLength = response.data.length.toString();
      }

      console.log('[REPO_BACKFILL] Response for %s:', did, {
        success: response.success,
        hasData: !!response.data,
        dataType: response.data ? typeof response.data : 'none',
        dataConstructor: response.data?.constructor?.name,
        dataLength: dataLength,
      });

      if (!response.success || !isUint8Array(response.data)) {
        console.warn(
          `[REPO_BACKFILL] Failed to fetch repo or received invalid data for ${did}`
        );
        return;
      }

      // Parse CAR file
      const carBytes = response.data;
      const { roots, blocks } = await readCar(carBytes);

      console.log(
        `[REPO_BACKFILL] Parsing repo ${did} (${blocks.size} blocks, ${roots.length} roots)...`
      );

      if (roots.length === 0) {
        console.warn('[REPO_BACKFILL] No root CID found in repo for %s', did);
        return;
      }

      // Create a blockstore and load the repo
      const blockstore = new MemoryBlockstore(blocks);
      const repo = await Repo.load(blockstore, roots[0]);

      // PHASE 1: Extract all unique DIDs that will be referenced
      console.log(
        `[REPO_BACKFILL] Phase 1: Extracting all referenced users...`
      );
      const referencedDids = new Set<string>();
      referencedDids.add(did); // Add the repo owner

      // First pass: collect all DIDs without processing records
      for await (const {
        collection,
        record: rawRecord,
      } of repo.walkRecords()) {
        try {
          // Cast to any since the ATProto repo library doesn't provide specific types
          const record = rawRecord as any;

          // Check cutoff date if configured
          if (this.cutoffDate && record.createdAt) {
            const recordDate = new Date(record.createdAt);
            if (recordDate < this.cutoffDate) {
              continue;
            }
          }

          // Extract DIDs based on record type
          if (
            collection === 'app.bsky.feed.like' ||
            collection === 'app.bsky.feed.repost' ||
            collection === 'app.bsky.feed.post' ||
            collection === 'app.bsky.bookmark' ||
            collection === 'community.lexicon.bookmarks.bookmark'
          ) {
            // Extract subject URI DIDs
            if (record.subject?.uri) {
              const subjectDid = this.extractDidFromUri(record.subject.uri);
              if (subjectDid) referencedDids.add(subjectDid);
            }
            // Extract parent/root DIDs from replies
            if (record.reply?.parent?.uri) {
              const parentDid = this.extractDidFromUri(record.reply.parent.uri);
              if (parentDid) referencedDids.add(parentDid);
            }
            if (record.reply?.root?.uri) {
              const rootDid = this.extractDidFromUri(record.reply.root.uri);
              if (rootDid) referencedDids.add(rootDid);
            }
          } else if (
            collection === 'app.bsky.graph.follow' ||
            collection === 'app.bsky.graph.block'
          ) {
            // Extract subject DID
            if (record.subject) {
              referencedDids.add(record.subject);
            }
          } else if (collection === 'app.bsky.graph.listitem') {
            // Extract subject DID
            if (record.subject) {
              referencedDids.add(record.subject);
            }
          }
        } catch {
          // Ignore errors during DID extraction
        }
      }

      console.log(
        `[REPO_BACKFILL] Found ${referencedDids.size} unique users to pre-create`
      );

      // PHASE 2: Batch create all users upfront
      console.log(`[REPO_BACKFILL] Phase 2: Pre-creating users in batches...`);
      await this.batchCreateUsers(Array.from(referencedDids));

      // PHASE 3: Process all records (users already exist)
      console.log(`[REPO_BACKFILL] Phase 3: Processing records...`);

      // Disable PDS fetching during bulk import to prevent connection overload
      repoEventProcessor.setSkipPdsFetching(true);

      // CRITICAL: Disable data collection forbidden checks during user's own CAR import
      // This allows users to import their own data even if they have dataCollectionForbidden set
      // The setting is meant to prevent collecting data ABOUT the user from external sources,
      // not to prevent the user from importing their own data
      repoEventProcessor.setSkipDataCollectionCheck(true);

      let recordsProcessed = 0;
      let recordsSkipped = 0;
      const collectionsFound = new Set<string>();
      const collectionCounts = new Map<string, number>();

      try {
        // Second pass: process records
        for await (const {
          collection,
          rkey,
          cid,
          record,
        } of repo.walkRecords()) {
          try {
            collectionsFound.add(collection);
            collectionCounts.set(
              collection,
              (collectionCounts.get(collection) || 0) + 1
            );

            // Check cutoff date if configured
            if (this.cutoffDate && (record as any).createdAt) {
              const recordDate = new Date((record as any).createdAt);
              if (recordDate < this.cutoffDate) {
                recordsSkipped++;
                continue;
              }
            }

            // Process the record with its actual CID from the MST
            const path = `${collection}/${rkey}`;
            await this.processRecord(did, path, record, cid);
            recordsProcessed++;

            // Log progress every 100 records
            if (recordsProcessed % 100 === 0) {
              console.log(
                `[REPO_BACKFILL] Progress: ${recordsProcessed} records processed...`
              );
            }
          } catch (error: unknown) {
            // Skip unparseable records but provide better visibility
            if (hasErrorCode(error, '23505')) {
              // Silently ignore duplicates (common during reconnections)
              recordsSkipped++;
            } else {
              // Log other errors for debugging
              console.error(
                '[REPO_BACKFILL] Error processing %s/%s:',
                collection,
                rkey,
                getErrorMessage(error)
              );
              recordsSkipped++;
            }
          }
        }

        console.log(
          `[REPO_BACKFILL] Extracted ${collectionsFound.size} collections from repo`
        );
        for (const [collection, count] of Array.from(
          collectionCounts.entries()
        )) {
          console.log('[REPO_BACKFILL]   - %s: %d records', collection, count);
        }
      } finally {
        // Always re-enable PDS fetching and data collection checks, even if there was an error
        repoEventProcessor.setSkipPdsFetching(false);
        repoEventProcessor.setSkipDataCollectionCheck(false);
      }

      // Update progress
      this.progress.totalReposProcessed++;
      this.progress.totalRecordsProcessed += recordsProcessed;
      this.progress.totalRecordsSkipped += recordsSkipped;
      this.progress.lastProcessedDid = did;
      this.progress.lastUpdateTime = new Date();

      console.log(
        `[REPO_BACKFILL] ✓ Processed ${did}: ${recordsProcessed} records, ${recordsSkipped} skipped`
      );

      // After processing, queue all referenced users with handle.invalid for PDS fetching
      // This ensures handles are resolved after bulk import completes
      await this.queueUsersForHandleResolution(Array.from(referencedDids));
    } catch (error: unknown) {
      const status = getErrorStatus(error);
      const errObj = error as {
        statusText?: string;
        stack?: string;
        constructor?: { name?: string };
      } | null;
      console.error('[REPO_BACKFILL] Error fetching %s:', did, {
        message: getErrorMessage(error),
        status,
        statusText: errObj?.statusText,
        errorType: errObj?.constructor?.name,
        stack: errObj?.stack?.split('\n').slice(0, 3).join('\n'),
      });

      if (status === 404 || status === 400) {
        console.debug(`[REPO_BACKFILL] Repo not found or invalid: ${did}`);
      }
    }
  }

  /**
   * Extract DID from an AT-URI (at://did:plc:xxx/...)
   */
  private extractDidFromUri(uri: string): string | null {
    if (!uri || !uri.startsWith('at://')) return null;
    const parts = uri.slice(5).split('/'); // Remove 'at://' and split
    return parts[0] || null;
  }

  /**
   * Batch create users to avoid overwhelming the system
   */
  private async batchCreateUsers(dids: string[]): Promise<void> {
    const BATCH_SIZE = 50; // Process 50 users at a time
    let created = 0;
    let existing = 0;

    for (let i = 0; i < dids.length; i += BATCH_SIZE) {
      const batch = dids.slice(i, i + BATCH_SIZE);

      // Process batch in parallel
      await Promise.allSettled(
        batch.map(async (userDid) => {
          try {
            // Check if user already exists
            const user = await storage.getUser(userDid);
            if (user) {
              existing++;
              return;
            }

            // Create minimal user record with standard fallback handle
            // Use 'handle.invalid' as fallback (matches Bluesky's approach)
            await storage.createUser({
              did: userDid,
              handle: 'handle.invalid', // Standard fallback, will be updated by PDS fetcher
            });
            created++;
          } catch (error: unknown) {
            // Ignore duplicate key errors (user was created by another process)
            if (!hasErrorCode(error, '23505')) {
              console.error(
                '[REPO_BACKFILL] Error creating user %s:',
                userDid,
                getErrorMessage(error)
              );
            }
          }
        })
      );

      // Log progress every few batches
      if ((i / BATCH_SIZE) % 10 === 0) {
        console.log(
          `[REPO_BACKFILL] Pre-created users: ${created} created, ${existing} existing (${i + batch.length}/${dids.length})`
        );
      }
    }

    console.log(
      `[REPO_BACKFILL] User pre-creation complete: ${created} created, ${existing} already existed`
    );
  }

  private async processRecord(
    did: string,
    path: string,
    record: any,
    cid: any
  ): Promise<void> {
    if (!path) return;

    // Sanitize record before processing
    const sanitized = sanitizeObject(record);

    // Determine collection type from path
    const pathParts = path.split('/');
    const collection = pathParts[0];
    const rkey = pathParts[1];

    if (!collection || !rkey) return;

    // Use real CID from MST, or generate synthetic CID as fallback
    const finalCid =
      cid?.toString() || generateSyntheticCid(sanitized, did, path);

    // Create commit event structure with CID
    const commitEvent = {
      repo: did,
      ops: [
        {
          action: 'create' as const,
          path: `${collection}/${rkey}`,
          cid: finalCid,
          record: sanitized,
        },
      ],
    };

    // Process through event processor
    await repoEventProcessor.processCommit(commitEvent);
  }

  async stop(): Promise<void> {
    console.log('[REPO_BACKFILL] Stopping repo backfill...');
    this.isRunning = false;
    this.progress.isRunning = false;
    console.log('[REPO_BACKFILL] Repo backfill stopped');
  }

  getProgress(): RepoBackfillProgress {
    return { ...this.progress };
  }

  /**
   * Queue users with handle.invalid for PDS fetching to resolve their handles
   */
  private async queueUsersForHandleResolution(dids: string[]): Promise<void> {
    console.log(
      `[REPO_BACKFILL] Checking ${dids.length} users for handle resolution...`
    );

    const BATCH_SIZE = 100;
    let queued = 0;

    for (let i = 0; i < dids.length; i += BATCH_SIZE) {
      const batch = dids.slice(i, i + BATCH_SIZE);

      // Check each user in parallel
      await Promise.allSettled(
        batch.map(async (did) => {
          try {
            const user = await storage.getUser(did);
            // Queue for PDS fetching if handle is invalid
            if (user && user.handle === 'handle.invalid') {
              pdsDataFetcher.markIncomplete('user', did);
              queued++;
            }
          } catch (error: unknown) {
            console.error(
              '[REPO_BACKFILL] Error checking user %s:',
              did,
              getErrorMessage(error)
            );
          }
        })
      );
    }

    if (queued > 0) {
      console.log(
        `[REPO_BACKFILL] Queued ${queued} users with handle.invalid for PDS fetching`
      );
    }
  }
}

export const repoBackfillService = new RepoBackfillService();
