/**
 * Preferences Service
 *
 * Handles app.bsky.actor.getPreferences and app.bsky.actor.putPreferences:
 * 1. If authenticated via a local AppView session (HS256), swaps the local token
 *    for the user's stored PDS OAuth/access token via validateAndRefreshSession
 * 2. Proxies to the user's external PDS when reachable with valid PDS credentials
 * 3. Persists and serves full ATProto preference arrays locally in PostgreSQL
 *    when operating standalone or when the user session has no external PDS token
 */

import type { Request, Response } from 'express';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db } from '../../../db';
import { genericRecords, users } from '@shared/schema';
import { authService, validateAndRefreshSession } from '../../auth';
import { requireAuthDid } from '../utils/auth-helpers';
import { handleError } from '../utils/error-handler';
import { getUserPdsEndpoint } from '../utils/resolvers';
import { pdsClient } from '../../pds-client';
import { isUrlSafeToFetch } from '../../../utils/security';

const LOCAL_PREFS_COLLECTION = 'app.bsky.actor.preferences';

function localPrefsUri(did: string): string {
  return `at://${did}/${LOCAL_PREFS_COLLECTION}/self`;
}

async function resolvePdsCredentials(
  req: Request,
  userDid: string
): Promise<{ pdsEndpoint: string; pdsToken: string } | null> {
  const rawToken = authService.extractToken(req);
  if (!rawToken) return null;

  const sessionPayload = authService.verifySessionToken(rawToken);
  if (sessionPayload?.sessionId) {
    const validated = await validateAndRefreshSession(sessionPayload.sessionId);
    if (
      validated &&
      validated.accessToken &&
      validated.accessToken !== 'tok' &&
      validated.pdsEndpoint &&
      isUrlSafeToFetch(validated.pdsEndpoint)
    ) {
      return {
        pdsEndpoint: validated.pdsEndpoint,
        pdsToken: validated.accessToken,
      };
    }
    return null;
  }

  // Third-party ATProto token passed directly
  const pdsEndpoint = await getUserPdsEndpoint(userDid);
  if (pdsEndpoint && isUrlSafeToFetch(pdsEndpoint)) {
    return { pdsEndpoint, pdsToken: rawToken };
  }
  return null;
}

async function getLocalPreferencesArray(userDid: string): Promise<unknown[]> {
  const [row] = await db
    .select()
    .from(genericRecords)
    .where(eq(genericRecords.uri, localPrefsUri(userDid)))
    .limit(1);

  if (row && row.record && typeof row.record === 'object') {
    const prefs = (row.record as { preferences?: unknown[] }).preferences;
    if (Array.isArray(prefs)) return prefs;
  }
  return [];
}

async function saveLocalPreferencesArray(
  userDid: string,
  preferences: unknown[]
): Promise<void> {
  await db
    .insert(users)
    .values({ did: userDid, handle: 'handle.invalid' })
    .onConflictDoNothing();

  const uri = localPrefsUri(userDid);
  const recordObj = {
    $type: LOCAL_PREFS_COLLECTION,
    preferences,
  };

  await db
    .insert(genericRecords)
    .values({
      uri,
      cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku',
      authorDid: userDid,
      recordType: LOCAL_PREFS_COLLECTION,
      record: recordObj,
      createdAt: new Date(),
    })
    .onConflictDoUpdate({
      target: genericRecords.uri,
      set: {
        record: recordObj,
        indexedAt: new Date(),
      },
    });
}

/**
 * Get user preferences
 * GET /xrpc/app.bsky.actor.getPreferences
 */
export async function getPreferences(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const creds = await resolvePdsCredentials(req, userDid);
    if (creds) {
      try {
        const pdsResponse = await pdsClient.proxyXRPC(
          creds.pdsEndpoint,
          'GET',
          '/xrpc/app.bsky.actor.getPreferences',
          req.query,
          creds.pdsToken,
          undefined,
          req.headers
        );
        if (pdsResponse.status >= 200 && pdsResponse.status < 300) {
          res.status(pdsResponse.status).json(pdsResponse.body);
          return;
        }
      } catch (proxyErr) {
        console.warn(
          '[PREFERENCES] PDS proxy unavailable for %s, falling back to local store:',
          userDid,
          proxyErr instanceof Error ? proxyErr.message : proxyErr
        );
      }
    }

    const preferences = await getLocalPreferencesArray(userDid);
    res.json({ preferences });
  } catch (error) {
    handleError(res, error, 'getPreferences');
  }
}

/**
 * Update user preferences
 * POST/PUT /xrpc/app.bsky.actor.putPreferences
 */
export async function putPreferences(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const body = z
      .object({
        preferences: z.array(z.record(z.string(), z.unknown())),
      })
      .parse(req.body);

    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    // Always persist locally so AppView moderation/feed preferences stay consistent
    await saveLocalPreferencesArray(userDid, body.preferences);

    const creds = await resolvePdsCredentials(req, userDid);
    if (creds) {
      try {
        const pdsResponse = await pdsClient.proxyXRPC(
          creds.pdsEndpoint,
          req.method,
          '/xrpc/app.bsky.actor.putPreferences',
          req.query,
          creds.pdsToken,
          body,
          req.headers
        );
        if (pdsResponse.status >= 200 && pdsResponse.status < 300) {
          res.status(pdsResponse.status).json(pdsResponse.body || {});
          return;
        }
      } catch (proxyErr) {
        console.warn(
          '[PREFERENCES] PDS proxy unavailable for %s, saved locally:',
          userDid,
          proxyErr instanceof Error ? proxyErr.message : proxyErr
        );
      }
    }

    res.status(200).json({});
  } catch (error) {
    handleError(res, error, 'putPreferences');
  }
}
