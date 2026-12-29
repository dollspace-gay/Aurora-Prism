/**
 * Moderation Service
 * Handles moderation actions: blocks, mutes, reports, and labels
 */

import type { Request, Response } from 'express';
import { storage } from '../../../storage';
import { requireAuthDid } from '../utils/auth-helpers';
import { handleError } from '../utils/error-handler';
import { resolveActor } from '../utils/resolvers';
import {
  getBlocksSchema,
  getMutesSchema,
  muteActorSchema,
  muteActorListSchema,
  unmuteActorListSchema,
  muteThreadSchema,
  queryLabelsSchema,
  createReportSchema,
} from '../schemas';
import { getProfiles } from '../utils/profile-builder';
import { optimizedHydrator } from '../../hydration/index';

const SHORT_TO_FULL_REASON: Record<string, string> = {
  spam: 'com.atproto.moderation.defs#reasonSpam',
  violation: 'com.atproto.moderation.defs#reasonViolation',
  misleading: 'com.atproto.moderation.defs#reasonMisleading',
  sexual: 'com.atproto.moderation.defs#reasonSexual',
  rude: 'com.atproto.moderation.defs#reasonRude',
  other: 'com.atproto.moderation.defs#reasonOther',
  appeal: 'com.atproto.moderation.defs#reasonAppeal',
};

function toProfileView(
  profile: Record<string, unknown>,
  mutedOverride?: boolean
) {
  const viewer = {
    ...((profile.viewer as Record<string, unknown>) || {}),
    ...(mutedOverride !== undefined ? { muted: mutedOverride } : {}),
  };
  const out: Record<string, unknown> = {
    $type: 'app.bsky.actor.defs#profileView',
    did: profile.did,
    handle: profile.handle,
    ...(profile.displayName ? { displayName: profile.displayName } : {}),
    ...(profile.description ? { description: profile.description } : {}),
    ...(profile.avatar ? { avatar: profile.avatar } : {}),
    ...(profile.associated ? { associated: profile.associated } : {}),
    ...(profile.indexedAt ? { indexedAt: profile.indexedAt } : {}),
    ...(profile.createdAt ? { createdAt: profile.createdAt } : {}),
    viewer,
    ...(Array.isArray(profile.labels) ? { labels: profile.labels } : {}),
  };
  return out;
}

/**
 * Get blocked actors
 * GET /xrpc/app.bsky.graph.getBlocks
 */
export async function getBlocks(req: Request, res: Response): Promise<void> {
  try {
    const params = getBlocksSchema.parse(req.query);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const { blocks, cursor } = await storage.getBlocks(
      userDid,
      params.limit,
      params.cursor
    );

    if (blocks.length === 0) {
      res.json({
        ...(cursor ? { cursor } : {}),
        blocks: [],
      });
      return;
    }

    const blockedDids = blocks.map((b) => b.blockedDid);
    const profiles = await getProfiles(blockedDids, req);
    const profileMap = new Map(profiles.map((p) => [p.did, p]));

    const blocksWithProfiles = blocks
      .map((b) => {
        const profile = profileMap.get(b.blockedDid);
        if (!profile) return null;

        const pv = toProfileView(profile);
        pv.viewer = {
          ...(pv.viewer as Record<string, unknown>),
          blocking: b.uri,
        };
        return pv;
      })
      .filter(Boolean);

    res.json({
      ...(cursor ? { cursor } : {}),
      blocks: blocksWithProfiles,
    });
  } catch (error) {
    handleError(res, error, 'getBlocks');
  }
}

/**
 * Get muted actors
 * GET /xrpc/app.bsky.graph.getMutes
 */
export async function getMutes(req: Request, res: Response): Promise<void> {
  try {
    const params = getMutesSchema.parse(req.query);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const { mutes, cursor } = await storage.getMutes(
      userDid,
      params.limit,
      params.cursor
    );

    if (mutes.length === 0) {
      res.json({
        ...(cursor ? { cursor } : {}),
        mutes: [],
      });
      return;
    }

    const mutedDids = mutes.map((m) => m.mutedDid);
    const profiles = await getProfiles(mutedDids, req);
    const profileMap = new Map(profiles.map((p) => [p.did, p]));

    const mutedProfiles = mutes
      .map((m) => {
        const profile = profileMap.get(m.mutedDid);
        if (profile) {
          return toProfileView(profile, true);
        }
        return {
          $type: 'app.bsky.actor.defs#profileView',
          did: m.mutedDid,
          handle: 'handle.invalid',
          viewer: {
            muted: true,
            blockedBy: false,
          },
        };
      })
      .filter(Boolean);

    res.json({
      ...(cursor ? { cursor } : {}),
      mutes: mutedProfiles,
    });
  } catch (error) {
    handleError(res, error, 'getMutes');
  }
}

/**
 * Mute an actor
 * POST /xrpc/app.bsky.graph.muteActor
 */
export async function muteActor(req: Request, res: Response): Promise<void> {
  try {
    const params = muteActorSchema.parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const targetDid = params.actor.startsWith('did:')
      ? params.actor
      : await resolveActor(res, params.actor);
    if (!targetDid) return;

    if (targetDid === userDid) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Cannot mute yourself',
      });
      return;
    }

    // Ensure target user record exists locally if needed
    const existingTarget = await storage.getUser(targetDid);
    if (!existingTarget) {
      await storage.createUser({
        did: targetDid,
        handle: 'handle.invalid',
      });
    }

    const uri = `at://${userDid}/app.bsky.graph.mute/${targetDid.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    await storage.createMute({
      uri,
      muterDid: userDid,
      mutedDid: targetDid,
      createdAt: new Date(),
    });

    res.status(200).json({});
  } catch (error) {
    handleError(res, error, 'muteActor');
  }
}

/**
 * Unmute an actor
 * POST /xrpc/app.bsky.graph.unmuteActor
 */
export async function unmuteActor(req: Request, res: Response): Promise<void> {
  try {
    const params = muteActorSchema.parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const targetDid = params.actor.startsWith('did:')
      ? params.actor
      : await resolveActor(res, params.actor);
    if (!targetDid) return;

    await storage.deleteMuteByActors(userDid, targetDid);
    res.status(200).json({});
  } catch (error) {
    handleError(res, error, 'unmuteActor');
  }
}

/**
 * Mute a list
 * POST /xrpc/app.bsky.graph.muteActorList
 */
export async function muteActorList(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = muteActorListSchema.parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const uri = `at://${userDid}/app.bsky.graph.listmute/${Buffer.from(params.list).toString('base64url').slice(0, 64)}`;
    await storage.createListMute({
      uri,
      muterDid: userDid,
      listUri: params.list,
      createdAt: new Date(),
    });

    res.status(200).json({});
  } catch (error) {
    handleError(res, error, 'muteActorList');
  }
}

/**
 * Unmute a list
 * POST /xrpc/app.bsky.graph.unmuteActorList
 */
export async function unmuteActorList(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const params = unmuteActorListSchema.parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    await storage.deleteListMuteByUri(userDid, params.list);
    res.status(200).json({});
  } catch (error) {
    handleError(res, error, 'unmuteActorList');
  }
}

/**
 * Mute a thread
 * POST /xrpc/app.bsky.graph.muteThread
 */
export async function muteThread(req: Request, res: Response): Promise<void> {
  try {
    const params = muteThreadSchema.parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const uri = `at://${userDid}/app.bsky.graph.threadmute/${Buffer.from(params.root).toString('base64url').slice(0, 64)}`;
    await storage.createThreadMute({
      uri,
      muterDid: userDid,
      threadRootUri: params.root,
      createdAt: new Date(),
    });

    await storage.createPostViewerState({
      postUri: params.root,
      viewerDid: userDid,
      threadMuted: true,
    });
    await optimizedHydrator.invalidatePost(params.root, userDid);

    res.status(200).json({});
  } catch (error) {
    handleError(res, error, 'muteThread');
  }
}

/**
 * Unmute a thread
 * POST /xrpc/app.bsky.graph.unmuteThread
 */
export async function unmuteThread(req: Request, res: Response): Promise<void> {
  try {
    const params = muteThreadSchema.parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    await storage.deleteThreadMuteByRoot(userDid, params.root);
    await storage.updatePostViewerState(params.root, userDid, {
      threadMuted: false,
      updatedAt: new Date(),
    });
    await optimizedHydrator.invalidatePost(params.root, userDid);

    res.status(200).json({});
  } catch (error) {
    handleError(res, error, 'unmuteThread');
  }
}

/**
 * Query labels for subjects
 * GET /xrpc/com.atproto.label.queryLabels
 */
export async function queryLabels(req: Request, res: Response): Promise<void> {
  try {
    const params = queryLabelsSchema.parse(req.query);
    const subjects = params.uriPatterns ?? [];
    const sources = params.sources;

    const rows = await storage.queryLabels({
      subjects: subjects.length > 0 ? subjects : undefined,
      sources: sources && sources.length > 0 ? sources : undefined,
      limit: params.limit + 1,
      cursor: params.cursor,
    });

    const hasMore = rows.length > params.limit;
    const pageRows = hasMore ? rows.slice(0, params.limit) : rows;
    const nextCursor =
      hasMore && pageRows.length > 0
        ? pageRows[pageRows.length - 1].createdAt.toISOString()
        : undefined;

    const formattedLabels = pageRows.map((l) => ({
      ver: 1,
      src: l.src,
      uri: l.subject,
      val: l.val,
      ...(l.neg ? { neg: true } : {}),
      cts: l.createdAt.toISOString(),
    }));

    res.json({
      ...(nextCursor ? { cursor: nextCursor } : {}),
      labels: formattedLabels,
    });
  } catch (error) {
    handleError(res, error, 'queryLabels');
  }
}

/**
 * Create a moderation report
 * POST /xrpc/com.atproto.moderation.createReport
 */
export async function createReport(req: Request, res: Response): Promise<void> {
  try {
    const params = createReportSchema.parse(req.body);

    const reporterDid = await requireAuthDid(req, res);
    if (!reporterDid) return;

    let subject: string;
    let subjectType: 'post' | 'account' | 'message';
    let responseSubject: Record<string, unknown>;

    if (params.subject.uri) {
      if (!params.subject.cid) {
        res.status(400).json({
          error: 'InvalidRequest',
          message: 'strongRef subject must include cid',
        });
        return;
      }
      subject = params.subject.uri;
      if (params.subject.uri.includes('chat.bsky.convo.message')) {
        subjectType = 'message';
      } else {
        subjectType = 'post';
      }
      responseSubject = {
        $type: 'com.atproto.repo.strongRef',
        uri: params.subject.uri,
        cid: params.subject.cid,
      };
    } else if (params.subject.did) {
      subject = params.subject.did;
      subjectType = 'account';
      responseSubject = {
        $type: 'com.atproto.admin.defs#repoRef',
        did: params.subject.did,
      };
    } else {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'subject must contain either uri or did',
      });
      return;
    }

    const rawReasonType = params.reasonType;
    const match = rawReasonType.match(
      /^com\.atproto\.moderation\.defs#reason(.+)$/
    );
    const shortReportType = match
      ? match[1].toLowerCase()
      : rawReasonType.slice(0, 64);
    const canonicalReasonType =
      SHORT_TO_FULL_REASON[rawReasonType.toLowerCase()] || rawReasonType;

    const report = await storage.createModerationReport({
      reporterDid,
      reportType: shortReportType,
      reason: params.reason || null,
      subject,
      subjectType,
      status: 'pending',
    });

    res.json({
      id: report.id,
      reasonType: canonicalReasonType,
      ...(report.reason ? { reason: report.reason } : {}),
      subject: responseSubject,
      reportedBy: reporterDid,
      createdAt: report.createdAt.toISOString(),
    });
  } catch (error) {
    handleError(res, error, 'createReport');
  }
}
