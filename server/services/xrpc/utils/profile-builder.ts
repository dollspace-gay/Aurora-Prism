/**
 * Profile Builder Utility
 *
 * Handles fetching and building complete profile views with viewer context,
 * active non-negated labels, actor status, and chat declarations.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- Profile data has dynamic AT Protocol structures */

import type { Request } from 'express';
import { storage } from '../../../storage';
import { labelService } from '../../label';
import { getAuthenticatedDid } from './auth-helpers';
import { transformBlobToCdnUrl } from './serializers';

const handleResolutionCache = new Map<
  string,
  { did: string; timestamp: number }
>();
const HANDLE_RESOLUTION_CACHE_TTL = 10 * 60 * 1000; // 10 minutes

setInterval(() => {
  const now = Date.now();
  for (const [handle, cached] of handleResolutionCache.entries()) {
    if (now - cached.timestamp > HANDLE_RESOLUTION_CACHE_TTL) {
      handleResolutionCache.delete(handle);
    }
  }
}, 60 * 1000);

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

function maybeAvatar(
  avatarUrl: string | null,
  did: string,
  req?: Request
): { avatar?: string } {
  if (!avatarUrl) return {};
  if (avatarUrl.startsWith('http://') || avatarUrl.startsWith('https://')) {
    return { avatar: avatarUrl };
  }
  const avatarUri = transformBlobToCdnUrl(avatarUrl, did, 'avatar', req);
  if (avatarUri && typeof avatarUri === 'string' && avatarUri.trim() !== '') {
    return { avatar: avatarUri };
  }
  return {};
}

function maybeBanner(
  bannerUrl: string | null,
  did: string,
  req?: Request
): { banner?: string } {
  if (!bannerUrl) return {};
  if (bannerUrl.startsWith('http://') || bannerUrl.startsWith('https://')) {
    return { banner: bannerUrl };
  }
  const bannerUri = transformBlobToCdnUrl(bannerUrl, did, 'banner', req);
  if (bannerUri && typeof bannerUri === 'string' && bannerUri.trim() !== '') {
    return { banner: bannerUri };
  }
  return {};
}

function directCidToCdnUrl(
  cid: string,
  did: string,
  type: 'avatar' | 'banner',
  req?: Request
): string {
  return transformBlobToCdnUrl(cid, did, type, req) as string;
}

/**
 * Build complete profile views for multiple actors
 */
export async function getProfiles(
  actors: string[],
  req: Request
): Promise<any[]> {
  const viewerDid = await getAuthenticatedDid(req);
  const acceptedSources = (
    req as Request & { acceptedLabelerDids?: Set<string> }
  ).acceptedLabelerDids;

  // Resolve all handles to DIDs
  const dids = await Promise.all(
    actors.map(async (actor) => {
      if (actor.startsWith('did:')) {
        if (
          actor.length > 2048 ||
          !/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/i.test(actor) ||
          actor.endsWith(':') ||
          actor.endsWith('%')
        ) {
          return undefined;
        }
        return actor;
      }

      const handle = actor.toLowerCase();
      const cached = handleResolutionCache.get(handle);
      if (
        cached &&
        Date.now() - cached.timestamp < HANDLE_RESOLUTION_CACHE_TTL
      ) {
        return cached.did;
      }

      const user = await storage.getUserByHandle(handle);
      if (user) {
        handleResolutionCache.set(handle, {
          did: user.did,
          timestamp: Date.now(),
        });
        return user.did;
      }

      const { didResolver } = await import('../../did-resolver');
      const did = await didResolver.resolveHandle(handle);
      if (did) {
        handleResolutionCache.set(handle, {
          did,
          timestamp: Date.now(),
        });
        return did;
      }

      return undefined;
    })
  );

  const uniqueDids = Array.from(new Set(dids.filter(Boolean))) as string[];
  if (uniqueDids.length === 0) {
    return [];
  }

  const existingUsers = await storage.getUsers(uniqueDids);
  const existingDids = new Set(existingUsers.map((u) => u.did));
  const missingDids = uniqueDids.filter((did) => !existingDids.has(did));

  if (missingDids.length > 0 && process.env.SKIP_PDS_FETCHING !== 'true') {
    await Promise.all(
      missingDids.map(async (did) => {
        try {
          const { pdsDataFetcher } = await import('../../pds-data-fetcher');
          await pdsDataFetcher.fetchUser(did);
        } catch (error) {
          console.error(
            '[PROFILE_BUILDER] Failed to fetch user %s from PDS:',
            did,
            error
          );
        }
      })
    );
  }

  const statusUris = uniqueDids.map(
    (did) => `at://${did}/app.bsky.actor.status/self`
  );
  const chatUris = uniqueDids.map(
    (did) => `at://${did}/chat.bsky.actor.declaration/self`
  );

  const [
    users,
    followersCounts,
    followingCounts,
    postsCounts,
    listCounts,
    feedgenCounts,
    activeLabelsMap,
    relationships,
    mutingLists,
    knownFollowersResults,
    genericMetaRecords,
  ] = await Promise.all([
    storage.getUsers(uniqueDids),
    storage.getUsersFollowerCounts(uniqueDids),
    storage.getUsersFollowingCounts(uniqueDids),
    storage.getUsersPostCounts(uniqueDids),
    storage.getUsersListCounts(uniqueDids),
    storage.getUsersFeedGeneratorCounts(uniqueDids),
    labelService.getActiveLabelsForSubjects(uniqueDids, acceptedSources),
    viewerDid
      ? storage.getRelationships(viewerDid, uniqueDids)
      : Promise.resolve(new Map()),
    viewerDid
      ? storage.findMutingListsForUsers(viewerDid, uniqueDids)
      : Promise.resolve(new Map()),
    viewerDid
      ? Promise.all(
          uniqueDids.map((did) => storage.getKnownFollowers(did, viewerDid, 5))
        )
      : Promise.resolve(uniqueDids.map(() => ({ followers: [], count: 0 }))),
    storage.getGenericRecordsByUris([...statusUris, ...chatUris]),
  ]);

  const statusRecordByDid = new Map<string, any>();
  const chatRecordByDid = new Map<string, any>();
  for (const rec of genericMetaRecords) {
    if (rec.recordType === 'app.bsky.actor.status') {
      statusRecordByDid.set(rec.authorDid, rec);
    } else if (rec.recordType === 'chat.bsky.actor.declaration') {
      chatRecordByDid.set(rec.authorDid, rec);
    }
  }

  const starterPackCounts = new Map<string, number>();
  const labelerStatuses = new Map<string, boolean>();

  await Promise.all(
    uniqueDids.map(async (did) => {
      const [starterPacks, labelerServices] = await Promise.all([
        storage.getStarterPacksByCreator(did),
        storage.getLabelerServicesByCreator(did),
      ]);

      starterPackCounts.set(did, starterPacks.starterPacks.length);
      labelerStatuses.set(did, labelerServices.length > 0);
    })
  );

  const userMap = new Map(users.map((u) => [u.did, u]));

  const pinnedPostUris = users
    .map(
      (u) =>
        (u.pinnedPost as any)?.uri || (u.profileRecord as any)?.pinnedPost?.uri
    )
    .filter(Boolean);
  const pinnedPosts = await storage.getPosts(pinnedPostUris);
  const pinnedPostCidByUri = new Map<string, string>(
    pinnedPosts.map((p) => [p.uri, p.cid])
  );

  const profiles = uniqueDids
    .map((did, i) => {
      const user = userMap.get(did);
      if (!user) return null;
      // Withhold inactive/takendown accounts from multi-profile responses
      if ((user as { active?: boolean }).active === false) {
        return null;
      }

      const handle = sanitizeHandle(user.handle);
      const profileRecord = user.profileRecord as any;
      const pinnedPostUri =
        (user.pinnedPost as any)?.uri || profileRecord?.pinnedPost?.uri;
      const pinnedPostCid = pinnedPostUri
        ? pinnedPostCidByUri.get(pinnedPostUri) ||
          (user.pinnedPost as any)?.cid ||
          profileRecord?.pinnedPost?.cid
        : undefined;

      const viewerState = viewerDid ? relationships.get(did) : null;
      const mutingList = viewerDid ? mutingLists.get(did) : null;
      const knownFollowersResult = viewerDid
        ? knownFollowersResults[i]
        : { followers: [], count: 0 };

      const viewer: any = {
        muted: false,
        blockedBy: false,
        knownFollowers: {
          count: knownFollowersResult.count,
          followers: knownFollowersResult.followers
            .filter((f) => f.handle && (f as any).active !== false)
            .map((f) => {
              const fHandle = sanitizeHandle(f.handle);
              const follower: any = {
                did: f.did,
                handle: fHandle,
              };
              if (f.displayName) follower.displayName = f.displayName;
              if (f.avatarUrl) {
                const avatarUri = f.avatarUrl.startsWith('http')
                  ? f.avatarUrl
                  : directCidToCdnUrl(f.avatarUrl, f.did, 'avatar', req);
                if (
                  avatarUri &&
                  typeof avatarUri === 'string' &&
                  avatarUri.trim() !== ''
                ) {
                  follower.avatar = avatarUri;
                }
              }
              return follower;
            }),
        },
      };

      if (viewerState) {
        viewer.muted = !!viewerState.muting || !!mutingList;
        if (mutingList) {
          viewer.mutedByList = {
            $type: 'app.bsky.graph.defs#listViewBasic',
            uri: mutingList.uri,
            cid: mutingList.cid,
            name: mutingList.name,
            purpose: mutingList.purpose,
          };
        }
        viewer.blockedBy = Boolean(viewerState.blockedBy);
        if (viewerState.blocking) viewer.blocking = viewerState.blocking;
        if (viewerState.following) viewer.following = viewerState.following;
        if (viewerState.followedBy) viewer.followedBy = viewerState.followedBy;
      }

      const chatRec = chatRecordByDid.get(did)?.record as
        { allowIncoming?: string; allowGroupInvites?: string } | undefined;
      const associated: Record<string, unknown> = {
        $type: 'app.bsky.actor.defs#profileAssociated',
        lists: listCounts.get(did) || 0,
        feedgens: feedgenCounts.get(did) || 0,
        starterPacks: starterPackCounts.get(did) || 0,
        labeler: labelerStatuses.get(did) || false,
      };
      if (chatRec?.allowIncoming) {
        associated.chat = {
          $type: 'app.bsky.actor.defs#profileAssociatedChat',
          allowIncoming: chatRec.allowIncoming,
          ...(chatRec.allowGroupInvites
            ? { allowGroupInvites: chatRec.allowGroupInvites }
            : {}),
        };
      }

      const activeLabels = (activeLabelsMap.get(did) || []).map((l) =>
        labelService.formatLabelView(l)
      );

      const profileView: any = {
        $type: 'app.bsky.actor.defs#profileViewDetailed',
        did: user.did,
        handle,
        displayName: user.displayName || handle,
        ...(profileRecord?.pronouns
          ? { pronouns: profileRecord.pronouns }
          : {}),
        ...(user.description ? { description: user.description } : {}),
        ...maybeAvatar(user.avatarUrl, user.did, req),
        ...maybeBanner(user.bannerUrl, user.did, req),
        followersCount: followersCounts.get(did) || 0,
        followsCount: followingCounts.get(did) || 0,
        postsCount: postsCounts.get(did) || 0,
        indexedAt: user.indexedAt.toISOString(),
        createdAt: user.createdAt.toISOString(),
        viewer,
        labels: activeLabels,
        associated,
      };

      const statusEntry = statusRecordByDid.get(did);
      if (statusEntry && statusEntry.record?.status) {
        const sRec = statusEntry.record;
        const createdMs = new Date(
          sRec.createdAt || statusEntry.createdAt
        ).getTime();
        const durationMin =
          typeof sRec.durationMinutes === 'number'
            ? sRec.durationMinutes
            : undefined;
        const expiresAt =
          durationMin && !Number.isNaN(createdMs)
            ? new Date(createdMs + durationMin * 60_000).toISOString()
            : undefined;
        const isActive = expiresAt
          ? Date.now() < new Date(expiresAt).getTime()
          : undefined;

        profileView.status = {
          $type: 'app.bsky.actor.defs#statusView',
          uri: statusEntry.uri,
          cid: statusEntry.cid,
          status: sRec.status,
          record: sRec,
          ...(expiresAt ? { expiresAt, isActive } : {}),
        };
      }

      if (pinnedPostUri && pinnedPostCid) {
        profileView.pinnedPost = { uri: pinnedPostUri, cid: pinnedPostCid };
      }

      return profileView;
    })
    .filter(Boolean);

  return profiles;
}

export { getAuthenticatedDid };
