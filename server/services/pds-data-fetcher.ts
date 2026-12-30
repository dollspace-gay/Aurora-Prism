/**
 * PDS Data Fetcher Service
 *
 * Fetches missing data from source PDS when Redis entries are incomplete
 * due to missing referenced users or posts.
 */

import { didResolver } from './did-resolver';
import { storage } from '../storage';
import { eventProcessor } from './event-processor';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';
import { isUrlSafeToFetch } from '../utils/security';

interface PDSDataFetchResult {
  success: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- PDS responses have dynamic structure
  data?: any;
  error?: string;
}

interface IncompleteEntry {
  type:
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
    | 'record'; // generic record fetch by URI
  did: string;
  uri?: string;
  missingData?: Record<string, unknown>;
  retryCount: number;
  lastAttempt: number;
}

export class PDSDataFetcher {
  private readonly MAX_RETRY_ATTEMPTS = 3;
  private readonly RETRY_DELAY_MS = 30000; // 30 seconds
  private readonly FETCH_TIMEOUT_MS = 10000; // 10 seconds
  private readonly BATCH_LOG_SIZE = 5000; // Log every 5000 operations
  private incompleteEntries = new Map<string, IncompleteEntry>();
  private isProcessing = false;
  private fetchCount = 0;
  private updateCount = 0;
  private successCount = 0;
  private postCount = 0;

  /**
   * Transform blob CID to CDN URL
   */
  private transformBlobToCdnUrl(
    blobCid: string,
    userDid: string,
    format: 'avatar' | 'banner' = 'avatar'
  ): string | undefined {
    if (!blobCid || blobCid === 'undefined') return undefined;

    // Use local image proxy to fetch from Bluesky CDN
    const sizeStr =
      format === 'avatar' || format === 'banner' ? 'plain' : 'fullsize';
    return `/img/${format}/${sizeStr}/${userDid}/${blobCid}@jpeg`;
  }

  constructor() {
    // Start periodic processing of incomplete entries
    this.startPeriodicProcessing();
  }

  /**
   * Sanitize and validate DID format
   */
  private sanitizeDID(did: string): string {
    if (!did) return '';

    const original = did;

    // Remove all whitespace and collapse duplicate colons linearly (O(N), no ReDoS)
    let compact = '';
    let prevWasColon = false;
    for (let i = 0; i < did.length; i++) {
      const ch = did[i];
      if (
        ch === ' ' ||
        ch === '\t' ||
        ch === '\n' ||
        ch === '\r' ||
        ch === '\f' ||
        ch === '\v'
      ) {
        continue;
      }
      if (ch === ':') {
        if (prevWasColon) continue;
        prevWasColon = true;
      } else {
        prevWasColon = false;
      }
      compact += ch;
    }

    // Trim leading punctuation [:;,._-] and trailing non-ASCII-alphanumeric chars linearly
    const leadingTrimChars = ':;,._-';
    let start = 0;
    while (
      start < compact.length &&
      leadingTrimChars.includes(compact[start])
    ) {
      start++;
    }

    let end = compact.length;
    while (end > start) {
      const code = compact.charCodeAt(end - 1);
      const isAlnum =
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122);
      if (isAlnum) break;
      end--;
    }

    const cleaned = compact.slice(start, end);

    // If cleaning changed the DID, log a bounded preview with character codes for debugging
    if (cleaned !== original) {
      const previewOrig =
        original.length > 128
          ? `${original.slice(0, 128)}...(${original.length} chars)`
          : original;
      const previewClean =
        cleaned.length > 128
          ? `${cleaned.slice(0, 128)}...(${cleaned.length} chars)`
          : cleaned;
      const originalBytes = Array.from(original.slice(0, 128))
        .map((c) => c.charCodeAt(0))
        .join(',');
      const cleanedBytes = Array.from(cleaned.slice(0, 128))
        .map((c) => c.charCodeAt(0))
        .join(',');
      console.warn(
        `[PDS_FETCHER] Cleaned malformed DID: "${previewOrig}" → "${previewClean}"`
      );
      console.warn(
        `[PDS_FETCHER] Character codes - Original: [${originalBytes}] Cleaned: [${cleanedBytes}]`
      );
    }

    // Ensure it starts with 'did:' and follows valid format
    if (!cleaned.startsWith('did:')) {
      console.warn(
        `[PDS_FETCHER] Invalid DID format (doesn't start with 'did:'): "${cleaned}"`
      );
    }

    // Validate the DID matches expected pattern: did:method:identifier
    // For did:plc: the identifier should be base32 lowercase (a-z, 2-7)
    // For did:web: the identifier should be a domain
    const didPattern = /^did:[a-z]+:[a-z0-9._:-]+$/i;
    if (!didPattern.test(cleaned)) {
      console.warn(
        `[PDS_FETCHER] DID doesn't match expected pattern: "${cleaned}"`
      );
    }

    return cleaned;
  }

  /**
   * Fetch a user's profile from their PDS
   * This queues the user for background fetching and returns immediately
   */
  async fetchUser(did: string): Promise<void> {
    this.markIncomplete('user', did);
    // Trigger immediate processing for this user
    try {
      const pdsEndpoint = await didResolver.resolveDIDToPDS(did);
      if (pdsEndpoint) {
        await this.fetchUserData(did, pdsEndpoint);
      }
    } catch (error) {
      console.error('[PDS_FETCHER] Failed to fetch user %s:', did, error);
    }
  }

  /**
   * Mark an entry as incomplete and needing data fetch
   */
  markIncomplete(
    type:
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
      | 'record',
    did: string,
    uri?: string,
    missingData?: Record<string, unknown>
  ) {
    // Sanitize DID before storing
    const cleanDid = this.sanitizeDID(did);
    // Build key without trailing colons when uri is empty
    const key = uri ? `${type}:${cleanDid}:${uri}` : `${type}:${cleanDid}`;
    const existing = this.incompleteEntries.get(key);

    if (existing) {
      existing.retryCount++;
      existing.lastAttempt = Date.now();
      existing.missingData = missingData || existing.missingData;
    } else {
      this.incompleteEntries.set(key, {
        type,
        did: cleanDid,
        uri,
        missingData,
        retryCount: 0,
        lastAttempt: Date.now(),
      });
    }

    // Queue size tracking removed to reduce log spam
  }

  /**
   * Start periodic processing of incomplete entries
   */
  private startPeriodicProcessing() {
    // Process every 30 seconds
    setInterval(async () => {
      if (this.isProcessing) return;

      try {
        await this.processIncompleteEntries();
      } catch (error) {
        console.error(
          '[PDS_FETCHER] Error processing incomplete entries:',
          error
        );
      }
    }, 30000);
  }

  /**
   * Process all incomplete entries
   */
  private async processIncompleteEntries() {
    if (this.incompleteEntries.size === 0) return;

    this.isProcessing = true;
    console.log(
      `[PDS_FETCHER] Processing ${this.incompleteEntries.size} incomplete entries...`
    );

    const entries = Array.from(this.incompleteEntries.entries());
    let processed = 0;
    let success = 0;

    for (const [key, entry] of entries) {
      try {
        // Skip if too many retries
        if (entry.retryCount >= this.MAX_RETRY_ATTEMPTS) {
          const identifier = entry.uri || this.sanitizeDID(entry.did);
          console.warn(
            `[PDS_FETCHER] Max retries exceeded for ${entry.type} ${identifier} - creating minimal record`
          );

          // For users, create a minimal record so they exist in the database
          if (entry.type === 'user') {
            try {
              const cleanDid = this.sanitizeDID(entry.did);
              const handle = await didResolver.resolveDIDToHandle(cleanDid);

              // Only update handle if we have one - preserve any existing profile data
              if (handle) {
                await storage.updateUser(cleanDid, {
                  handle: handle,
                });
              }

              console.log(
                `[PDS_FETCHER] Updated handle for ${cleanDid} after max retries (preserved existing profile data)`
              );

              // Flush any pending operations for this user
              await eventProcessor.flushPendingUserOps(cleanDid);
              await eventProcessor.flushPendingUserCreationOps(cleanDid);
            } catch (error) {
              console.error(
                '[PDS_FETCHER] Failed to create minimal user record for %s:',
                entry.did,
                error
              );
            }
          }

          this.incompleteEntries.delete(key);
          continue;
        }

        // Skip if recently attempted
        const timeSinceLastAttempt = Date.now() - entry.lastAttempt;
        if (timeSinceLastAttempt < this.RETRY_DELAY_MS) {
          continue;
        }

        const result = await this.fetchMissingData(entry);
        if (result.success) {
          success++;
          this.incompleteEntries.delete(key);
          // Batch logging: only log every 5000 successful fetches
          this.successCount++;
          if (this.successCount % this.BATCH_LOG_SIZE === 0) {
            console.log(
              `[PDS_FETCHER] ${this.BATCH_LOG_SIZE} successful fetches (total: ${this.successCount})`
            );
          }
        } else {
          // Show cleaner error message with just the DID/URI
          const identifier = entry.uri || this.sanitizeDID(entry.did);
          console.warn(
            `[PDS_FETCHER] Failed to fetch ${entry.type} ${identifier}: ${result.error}`
          );
        }

        processed++;
      } catch (error) {
        const identifier = entry.uri || this.sanitizeDID(entry.did);
        console.error(
          '[PDS_FETCHER] Error processing %s %s:',
          entry.type,
          identifier,
          error
        );
      }
    }

    console.log(
      `[PDS_FETCHER] Processed ${processed} entries, ${success} successful, ${this.incompleteEntries.size} remaining`
    );
    this.isProcessing = false;
  }

  /**
   * Fetch missing data from PDS
   */
  private async fetchMissingData(
    entry: IncompleteEntry
  ): Promise<PDSDataFetchResult> {
    try {
      // Sanitize the DID before using it
      const cleanDid = this.sanitizeDID(entry.did);

      // Validate DID format
      if (
        !cleanDid.startsWith('did:plc:') &&
        !cleanDid.startsWith('did:web:')
      ) {
        return {
          success: false,
          error: `Invalid DID format: ${cleanDid}`,
        };
      }

      // Resolve DID to PDS endpoint
      const pdsEndpoint = await didResolver.resolveDIDToPDS(cleanDid);
      if (!pdsEndpoint) {
        return {
          success: false,
          error: `Could not resolve PDS endpoint for DID: ${cleanDid}`,
        };
      }

      // Batch logging: only log every 5000 fetches
      this.fetchCount++;
      if (this.fetchCount % this.BATCH_LOG_SIZE === 0) {
        console.log(
          `[PDS_FETCHER] Fetched data for ${this.BATCH_LOG_SIZE} entries (total: ${this.fetchCount})`
        );
      }

      switch (entry.type) {
        case 'user':
          return await this.fetchUserData(cleanDid, pdsEndpoint);
        case 'post':
          return await this.fetchPostData(cleanDid, entry.uri!, pdsEndpoint);
        case 'list':
        case 'listitem':
        case 'feedgen':
        case 'starterpack':
        case 'labeler':
        case 'record':
          return await this.fetchRecordByUri(entry.uri!, pdsEndpoint);
        case 'like':
        case 'repost':
        case 'follow':
          // Ensure the actor exists first; referenced subject fetch is handled via 'post'/'record' marks
          return await this.fetchUserData(cleanDid, pdsEndpoint);
        default:
          return {
            success: false,
            error: `Unknown entry type: ${entry.type}`,
          };
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Fetch user data from PDS
   */
  private async fetchUserData(
    did: string,
    pdsEndpoint: string
  ): Promise<PDSDataFetchResult> {
    try {
      const encodedDid = encodeURIComponent(did);
      const url = `${pdsEndpoint}/xrpc/com.atproto.repo.getRecord?repo=${encodedDid}&collection=app.bsky.actor.profile&rkey=self`;

      // SSRF protection: validate PDS endpoint
      if (!isUrlSafeToFetch(url)) {
        return {
          success: false,
          error: 'SSRF protection: blocked unsafe PDS URL',
        };
      }

      const profileResponse = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(this.FETCH_TIMEOUT_MS),
      });

      if (!profileResponse.ok) {
        let errorDetails = '';
        let isRecordNotFound = false;
        try {
          const errorBody = await profileResponse.text();
          errorDetails = errorBody.substring(0, 200);
          isRecordNotFound = errorBody.includes('RecordNotFound');
        } catch {
          // Ignore
        }

        // If RecordNotFound, the account exists but has no profile record
        // This is valid - just create a minimal user record and move on
        if (profileResponse.status === 400 && isRecordNotFound) {
          const handle = await didResolver.resolveDIDToHandle(did);

          // Only update handle if we resolved one - don't overwrite existing profile data
          if (handle) {
            await storage.updateUser(did, {
              handle: handle,
            });
          }

          console.warn(
            `[PDS_FETCHER] No profile record at PDS for ${did} - preserved existing data`
          );

          await eventProcessor.flushPendingUserOps(did);
          await eventProcessor.flushPendingUserCreationOps(did);

          return {
            success: true, // Treat as success to stop retrying
            data: { did, handle: handle || did, profile: null },
          };
        }

        const errorMsg = `Profile fetch failed: ${profileResponse.status}${errorDetails ? ` - ${errorDetails}` : ''}`;
        console.warn(
          '[PDS_FETCHER] %s for %s at %s',
          errorMsg,
          did,
          pdsEndpoint
        );

        return {
          success: false,
          error: errorMsg,
        };
      }

      const response = await profileResponse.json();
      const profile = response.value;

      if (profile) {
        // Resolve handle from DID
        const handle = await didResolver.resolveDIDToHandle(did);

        // Extract avatar and banner CIDs from blob references (same logic as event processor)
        const extractBlobCid = (blob: unknown): string | null => {
          if (!blob) return null;

          if (typeof blob === 'string') {
            return blob === 'undefined' ? null : blob;
          }

          // Cast to record for property access after primitive checks
          const blobObj = blob as Record<string, unknown>;

          if (blobObj.ref) {
            const ref = blobObj.ref;
            if (typeof ref === 'string') {
              return ref !== 'undefined' ? ref : null;
            }

            const refObj = ref as Record<string, unknown>;
            if (refObj.$link) {
              const link = refObj.$link as string;
              return link !== 'undefined' ? link : null;
            }

            // Binary CID object from PDS
            if (refObj.code !== undefined && refObj.multihash) {
              try {
                if (
                  typeof refObj.toString === 'function' &&
                  refObj.toString !== Object.prototype.toString
                ) {
                  const cidString = (
                    refObj as { toString: () => string }
                  ).toString();
                  return cidString !== 'undefined' ? cidString : null;
                }

                const mh = refObj.multihash as Record<string, unknown>;
                const digest = mh.digest;

                let digestBytes: Uint8Array;
                if (
                  digest &&
                  typeof digest === 'object' &&
                  !ArrayBuffer.isView(digest)
                ) {
                  const digestObj = digest as Record<number, number>;
                  const size =
                    (mh.size as number) || Object.keys(digestObj).length;
                  digestBytes = new Uint8Array(size);
                  for (let i = 0; i < size; i++) {
                    digestBytes[i] = digestObj[i];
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

                const multihashDigest = Digest.create(
                  mh.code as number,
                  digestBytes
                );
                const cidObj = CID.create(
                  ((refObj.version as number) || 1) as 0 | 1,
                  refObj.code as number,
                  multihashDigest
                );
                return cidObj.toString();
              } catch (error) {
                console.error(
                  '[PDS_FETCHER] Error converting binary CID:',
                  error
                );
                return null;
              }
            }
          }

          if (blobObj.cid) {
            const cid = blobObj.cid as string;
            return cid !== 'undefined' ? cid : null;
          }

          return null;
        };

        const avatarCid = extractBlobCid(profile.avatar);
        const bannerCid = extractBlobCid(profile.banner);

        // Get existing user data to merge with PDS data
        const existingUser = await storage.getUser(did);

        // Build update object that only includes fields with values
        // This preserves data from CAR imports and only fills in missing fields
        const updateData: Record<string, unknown> = {};

        // Always update handle if we have one
        if (handle) {
          updateData.handle = handle;
        }

        // Only update profile fields if they have values OR if existing field is empty
        // This way we enrich missing data without overwriting imported data
        if (profile.displayName) {
          updateData.displayName = profile.displayName;
        } else if (!existingUser?.displayName) {
          // Only set to null if we don't already have a value
          updateData.displayName = null;
        }

        if (profile.description) {
          updateData.description = profile.description;
        } else if (!existingUser?.description) {
          updateData.description = null;
        }

        if (avatarCid) {
          updateData.avatarUrl = avatarCid;
        } else if (!existingUser?.avatarUrl) {
          updateData.avatarUrl = null;
        }

        if (bannerCid) {
          updateData.bannerUrl = bannerCid;
        } else if (!existingUser?.bannerUrl) {
          updateData.bannerUrl = null;
        }

        // Update user with enriched profile data (only non-null or empty fields)
        if (Object.keys(updateData).length > 0) {
          await storage.updateUser(did, updateData);
        }

        // Batch logging: only log every 5000 updates
        this.updateCount++;
        if (this.updateCount % this.BATCH_LOG_SIZE === 0) {
          console.log(
            `[PDS_FETCHER] Updated ${this.BATCH_LOG_SIZE} users (total: ${this.updateCount})`
          );
        }

        // Flush any pending operations for this user
        await eventProcessor.flushPendingUserOps(did);
        await eventProcessor.flushPendingUserCreationOps(did);

        return {
          success: true,
          data: { did, handle: handle || did, profile },
        };
      } else {
        return {
          success: false,
          error: 'No profile record found',
        };
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Fetch post data from PDS
   */
  private async fetchPostData(
    authorDid: string,
    postUri: string,
    pdsEndpoint: string
  ): Promise<PDSDataFetchResult> {
    try {
      // Extract the record key from the URI
      const uriParts = postUri.split('/');
      const collection = uriParts[uriParts.length - 2];
      const rkey = uriParts[uriParts.length - 1];

      // URL encode parameters
      const encodedDid = encodeURIComponent(authorDid);
      const encodedCollection = encodeURIComponent(collection);
      const encodedRkey = encodeURIComponent(rkey);

      const recordUrl = `${pdsEndpoint}/xrpc/com.atproto.repo.getRecord?repo=${encodedDid}&collection=${encodedCollection}&rkey=${encodedRkey}`;

      // SSRF protection: validate PDS endpoint
      if (!isUrlSafeToFetch(recordUrl)) {
        return {
          success: false,
          error: 'SSRF protection: blocked unsafe PDS URL',
        };
      }

      // Fetch the post record
      const recordResponse = await fetch(recordUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(this.FETCH_TIMEOUT_MS),
      });

      if (!recordResponse.ok) {
        let errorDetails = '';
        let isRecordNotFound = false;
        try {
          const errorBody = await recordResponse.text();
          errorDetails = errorBody.substring(0, 200);
          isRecordNotFound = errorBody.includes('RecordNotFound');
        } catch {
          // Ignore
        }

        // If record not found, stop retrying - the post was deleted
        if (
          (recordResponse.status === 400 || recordResponse.status === 404) &&
          isRecordNotFound
        ) {
          console.warn('[PDS_FETCHER] Post not found (deleted): %s', postUri);
          return {
            success: true, // Treat as success to stop retrying
            data: null,
          };
        }

        const errorMsg = `Record fetch failed: ${recordResponse.status}${errorDetails ? ` - ${errorDetails}` : ''}`;
        console.warn('[PDS_FETCHER] %s for %s', errorMsg, postUri);

        return {
          success: false,
          error: errorMsg,
        };
      }

      const recordData = await recordResponse.json();

      if (recordData.uri && recordData.cid && recordData.value) {
        // Process the post record
        await eventProcessor.processRecord(
          recordData.uri,
          recordData.cid,
          authorDid,
          recordData.value
        );

        // Batch logging: only log every 5000 posts
        this.postCount++;
        if (this.postCount % this.BATCH_LOG_SIZE === 0) {
          console.log(
            `[PDS_FETCHER] Fetched and processed ${this.BATCH_LOG_SIZE} posts (total: ${this.postCount})`
          );
        }

        return {
          success: true,
          data: {
            uri: recordData.uri,
            cid: recordData.cid,
            record: recordData.value,
          },
        };
      } else {
        return {
          success: false,
          error: 'Record response missing required fields',
        };
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Fetch any record by its AT URI and process it through the event processor
   */
  private async fetchRecordByUri(
    uri: string,
    pdsEndpoint: string
  ): Promise<PDSDataFetchResult> {
    try {
      const { repo, collection, rkey } = this.parseAtUri(uri);

      // URL encode parameters
      const encodedRepo = encodeURIComponent(repo);
      const encodedCollection = encodeURIComponent(collection);
      const encodedRkey = encodeURIComponent(rkey);

      const recordUrl = `${pdsEndpoint}/xrpc/com.atproto.repo.getRecord?repo=${encodedRepo}&collection=${encodedCollection}&rkey=${encodedRkey}`;

      // SSRF protection: validate PDS endpoint
      if (!isUrlSafeToFetch(recordUrl)) {
        return {
          success: false,
          error: 'SSRF protection: blocked unsafe PDS URL',
        };
      }

      const recordResponse = await fetch(recordUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(this.FETCH_TIMEOUT_MS),
      });

      if (!recordResponse.ok) {
        let errorDetails = '';
        let isRecordNotFound = false;
        try {
          const errorBody = await recordResponse.text();
          errorDetails = errorBody.substring(0, 200);
          isRecordNotFound = errorBody.includes('RecordNotFound');
        } catch {
          // Ignore
        }

        // If record not found, stop retrying - the record was deleted
        if (
          (recordResponse.status === 400 || recordResponse.status === 404) &&
          isRecordNotFound
        ) {
          console.warn('[PDS_FETCHER] Record not found (deleted): %s', uri);
          return {
            success: true, // Treat as success to stop retrying
            data: null,
          };
        }

        const errorMsg = `Record fetch failed: ${recordResponse.status}${errorDetails ? ` - ${errorDetails}` : ''}`;
        console.warn('[PDS_FETCHER] %s for %s', errorMsg, uri);

        return { success: false, error: errorMsg };
      }

      const recordData = await recordResponse.json();

      if (recordData.uri && recordData.cid && recordData.value) {
        await eventProcessor.processRecord(
          recordData.uri,
          recordData.cid,
          repo,
          recordData.value
        );
        return { success: true, data: recordData };
      }

      return {
        success: false,
        error: 'Record response missing required fields',
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Parse AT URI of the form at://did:.../collection/rkey
   */
  private parseAtUri(uri: string): {
    repo: string;
    collection: string;
    rkey: string;
  } {
    const parts = uri.split('/');
    if (parts.length < 5) {
      throw new Error(`Invalid AT URI: ${uri}`);
    }
    // parts: ['at:', '', 'did:plc:...', 'app.bsky.collection', 'rkey']
    const repo = parts[2];
    const collection = parts[3];
    const rkey = parts[4];
    return { repo, collection, rkey };
  }

  /**
   * Get statistics about incomplete entries
   */
  getStats() {
    const stats = {
      total: this.incompleteEntries.size,
      byType: {} as Record<string, number>,
      byRetryCount: {} as Record<string, number>,
      oldestEntry: 0,
    };

    let oldestTime = Date.now();

    for (const entry of this.incompleteEntries.values()) {
      // Count by type
      stats.byType[entry.type] = (stats.byType[entry.type] || 0) + 1;

      // Count by retry count
      stats.byRetryCount[entry.retryCount] =
        (stats.byRetryCount[entry.retryCount] || 0) + 1;

      // Find oldest entry
      if (entry.lastAttempt < oldestTime) {
        oldestTime = entry.lastAttempt;
      }
    }

    stats.oldestEntry = Date.now() - oldestTime;

    return stats;
  }

  /**
   * Clear all incomplete entries (for testing or manual reset)
   */
  clearAll() {
    const count = this.incompleteEntries.size;
    this.incompleteEntries.clear();
    console.log('[PDS_FETCHER] Cleared %d incomplete entries', count);
  }
}

export const pdsDataFetcher = new PDSDataFetcher();
