/**
 * Automatic Backfill Service for Liked Posts
 * Checks for missing liked posts and backfills them automatically in the background
 */

import { AtpAgent } from '@atproto/api';
import { storage } from '../storage';
import { db } from '../db';
import { sql } from 'drizzle-orm';
import { likes, posts, userSettings } from '@shared/schema';
import { EventProcessor } from './event-processor';
import { getErrorMessage, hasErrorStatus } from '../utils/error-utils';
import type { DIDDocument, ATCommitEvent } from '../types/atproto';

const BATCH_SIZE = 100;
const CONCURRENT_FETCHES = 10;
const PDS_HOST = process.env.PDS_HOST || 'https://bsky.network';
const MIN_MISSING_THRESHOLD = 10; // Only backfill if at least 10 posts are missing
const BACKFILL_COOLDOWN_HOURS = 1; // Cooldown before re-running automatic backfill

// Track ongoing backfills to prevent duplicates
const ongoingBackfills = new Set<string>();

export class AutoBackfillLikesService {
  /**
   * Check if a user needs liked posts backfilled and trigger it if needed
   * Called automatically on login or periodically
   */
  async checkAndBackfill(userDid: string): Promise<boolean> {
    // Skip if already backfilling for this user
    if (ongoingBackfills.has(userDid)) {
      console.log('[AUTO_BACKFILL_LIKES] Already backfilling for %s', userDid);
      return false;
    }

    try {
      // Check cooldown - don't backfill if we did it recently
      const settings = await db.query.userSettings.findFirst({
        where: (s, { eq }) => eq(s.userDid, userDid),
      });

      if (settings?.lastLikedPostsBackfill) {
        const hoursSinceLastBackfill =
          (Date.now() - settings.lastLikedPostsBackfill.getTime()) /
          (1000 * 60 * 60);

        if (hoursSinceLastBackfill < BACKFILL_COOLDOWN_HOURS) {
          console.log(
            `[AUTO_BACKFILL_LIKES] Skipping ${userDid} - backfilled ${Math.round(hoursSinceLastBackfill)}h ago`
          );
          return false;
        }
      }

      // Count missing liked posts
      const result = await db.execute(
        sql`
          SELECT COUNT(DISTINCT l.post_uri) as missing_count
          FROM ${likes} l
          LEFT JOIN ${posts} p ON l.post_uri = p.uri
          WHERE l.user_did = ${userDid} AND p.uri IS NULL
        `
      );

      const missingCount = parseInt(
        (result.rows[0] as { missing_count?: string })?.missing_count || '0'
      );

      if (missingCount < MIN_MISSING_THRESHOLD) {
        console.log(
          `[AUTO_BACKFILL_LIKES] User ${userDid} has ${missingCount} missing posts - below threshold`
        );
        return false;
      }

      console.log(
        `[AUTO_BACKFILL_LIKES] User ${userDid} has ${missingCount} missing liked posts - triggering backfill`
      );

      // Trigger backfill in background
      this.backfillInBackground(userDid, missingCount);

      return true;
    } catch (error) {
      console.error(
        '[AUTO_BACKFILL_LIKES] Error checking user %s:',
        userDid,
        error
      );
      return false;
    }
  }

  /**
   * Manually trigger backfill bypassing cooldown checks
   * Used for manual user-initiated backfills
   */
  async forceBackfill(userDid: string): Promise<boolean> {
    // Skip if already backfilling for this user
    if (ongoingBackfills.has(userDid)) {
      console.log(
        `[AUTO_BACKFILL_LIKES] Already backfilling for ${userDid} - skipping force trigger`
      );
      return false;
    }

    console.log(
      `[AUTO_BACKFILL_LIKES] Force backfill triggered for ${userDid} (bypassing cooldown)`
    );

    // Trigger backfill in background without cooldown check
    this.backfillInBackground(userDid, 0);
    return true;
  }

  /**
   * Run backfill in the background (non-blocking)
   */
  private backfillInBackground(userDid: string, estimatedCount: number): void {
    ongoingBackfills.add(userDid);

    (async () => {
      try {
        console.log(
          `[AUTO_BACKFILL_LIKES] Starting background backfill for ${userDid} (~${estimatedCount} posts)`
        );

        // Get missing post URIs
        const missingPosts = await db.execute(
          sql`
            SELECT DISTINCT l.post_uri
            FROM ${likes} l
            LEFT JOIN ${posts} p ON l.post_uri = p.uri
            WHERE l.user_did = ${userDid} AND p.uri IS NULL
            LIMIT 10000
          `
        );

        const missingPostUris = missingPosts.rows.map(
          (row) => (row as { post_uri: string }).post_uri
        );

        if (missingPostUris.length === 0) {
          console.log(
            '[AUTO_BACKFILL_LIKES] No posts to fetch for %s',
            userDid
          );
          return;
        }

        const _agent = new AtpAgent({ service: PDS_HOST });
        const eventProcessor = new EventProcessor({ storage });
        eventProcessor.setSkipPdsFetching(true);
        eventProcessor.setSkipDataCollectionCheck(true);

        let fetchedCount = 0;
        let failedCount = 0;
        let skippedCount = 0;

        // Process in batches
        for (let i = 0; i < missingPostUris.length; i += BATCH_SIZE) {
          const batch = missingPostUris.slice(i, i + BATCH_SIZE);

          // Fetch in parallel chunks
          const chunks = [];
          for (let j = 0; j < batch.length; j += CONCURRENT_FETCHES) {
            chunks.push(batch.slice(j, j + CONCURRENT_FETCHES));
          }

          for (const chunk of chunks) {
            await Promise.all(
              chunk.map(async (postUri: string) => {
                try {
                  const parts = postUri.split('/');
                  if (parts.length < 4) {
                    console.error(
                      `[AUTO_BACKFILL_LIKES] Invalid URI format: ${postUri}`
                    );
                    failedCount++;
                    return;
                  }

                  const repo = parts[2]; // DID
                  const rkey = parts[parts.length - 1]; // Record key

                  // Resolve DID to find PDS endpoint
                  const { didResolver } = await import('./did-resolver');
                  const didDoc = await didResolver.resolveDID(repo);

                  if (!didDoc) {
                    console.error(
                      `[AUTO_BACKFILL_LIKES] Could not resolve DID: ${repo}`
                    );
                    failedCount++;
                    return;
                  }

                  // Find PDS service endpoint
                  const services = (didDoc as DIDDocument).service || [];
                  const pdsService = services.find(
                    (s) =>
                      s.type === 'AtprotoPersonalDataServer' ||
                      s.id === '#atproto_pds'
                  );

                  if (!pdsService?.serviceEndpoint) {
                    console.error(
                      `[AUTO_BACKFILL_LIKES] No PDS endpoint for DID: ${repo}`
                    );
                    failedCount++;
                    return;
                  }

                  // Create agent for this specific PDS
                  const pdsAgent = new AtpAgent({
                    service: pdsService.serviceEndpoint,
                  });

                  // Fetch the record from the PDS
                  const response = await pdsAgent.com.atproto.repo.getRecord({
                    repo,
                    collection: 'app.bsky.feed.post',
                    rkey,
                  });

                  if (!response.data.value) {
                    skippedCount++;
                    return;
                  }

                  // Process the post
                  await eventProcessor.processCommit({
                    repo,
                    ops: [
                      {
                        action: 'create',
                        path: `app.bsky.feed.post/${rkey}`,
                        cid: response.data.cid,
                        record: response.data.value,
                      },
                    ],
                    time: new Date().toISOString(),
                    rev: '',
                  } as ATCommitEvent);

                  fetchedCount++;

                  if (fetchedCount % 500 === 0) {
                    console.log(
                      `[AUTO_BACKFILL_LIKES] Progress for ${userDid}: ${fetchedCount}/${missingPostUris.length} (${failedCount} failed, ${skippedCount} skipped)`
                    );
                  }
                } catch (error: unknown) {
                  const msg = getErrorMessage(error);
                  if (
                    hasErrorStatus(error, 404) ||
                    msg.includes('not found') ||
                    msg.includes('Could not locate record')
                  ) {
                    // Post was deleted, skip silently
                    skippedCount++;
                  } else {
                    console.error(
                      '[AUTO_BACKFILL_LIKES] Error fetching %s:',
                      postUri,
                      msg
                    );
                    failedCount++;
                  }
                }
              })
            );
          }
        }

        // Update last backfill timestamp
        await db
          .insert(userSettings)
          .values({
            userDid,
            lastLikedPostsBackfill: new Date(),
          })
          .onConflictDoUpdate({
            target: userSettings.userDid,
            set: {
              lastLikedPostsBackfill: new Date(),
            },
          });

        console.log(
          `[AUTO_BACKFILL_LIKES] Complete for ${userDid}! ${fetchedCount} fetched, ${failedCount} failed, ${skippedCount} not found`
        );
      } catch (error) {
        console.error(
          '[AUTO_BACKFILL_LIKES] Fatal error for %s:',
          userDid,
          error
        );
      } finally {
        ongoingBackfills.delete(userDid);
      }
    })();
  }
}

// Singleton instance
export const autoBackfillLikesService = new AutoBackfillLikesService();
