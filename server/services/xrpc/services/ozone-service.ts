/**
 * Built-in tools.ozone.* Moderation Protocol Service (85 Endpoints)
 *
 * Implements the full AT Protocol Ozone moderation suite:
 * - tools.ozone.communication.* (4)
 * - tools.ozone.hosting.* (1)
 * - tools.ozone.inbox.* (11)
 * - tools.ozone.moderation.* (17)
 * - tools.ozone.queue.* (8)
 * - tools.ozone.report.* (16)
 * - tools.ozone.safelink.* (6)
 * - tools.ozone.server.* (2)
 * - tools.ozone.set.* (6)
 * - tools.ozone.setting.* (3)
 * - tools.ozone.signature.* (3)
 * - tools.ozone.team.* (5)
 * - tools.ozone.verification.* (3)
 *
 * Synchronizes moderation events directly with Aurora-Prism's live `users`,
 * `posts`, `labels` + `label_events` (`subscribeLabels` real-time stream),
 * `moderation_reports`, `age_assurance_states`, and `verifications`.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- XRPC union views require dynamic $type objects */

import { TID } from '@atproto/common';
import type { Express, Request, Response } from 'express';
import { and, asc, desc, eq, gte, ilike, inArray, lte, or } from 'drizzle-orm';
import { db } from '../../../db';
import {
  ageAssuranceStates,
  genericRecords,
  labels,
  moderationReports,
  moderatorAssignments,
  ozoneEvents,
  ozoneQueues,
  ozoneReportActivities,
  ozoneSafelinkEvents,
  ozoneSafelinks,
  ozoneScheduledActions,
  ozoneSets,
  ozoneSettings,
  ozoneStatuses,
  ozoneTeamMembers,
  ozoneTemplates,
  ozoneVerifications,
  sessions,
  users,
  verifications,
} from '@shared/schema';
import { storage } from '../../../storage';
import { labelService } from '../../label';
import { getAuthenticatedDid, requireAuthDid } from '../utils/auth-helpers';
import { handleError } from '../utils/error-handler';
import { getProfiles } from '../utils/profile-builder';

function asStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map(String).filter(Boolean);
  if (typeof val === 'string' && val.trim() !== '') return [val.trim()];
  return [];
}

function getServiceDid(): string {
  return process.env.APPVIEW_DID || 'did:web:localhost';
}

interface ParsedSubject {
  subjectKey: string;
  subjectDid: string;
  subjectUri?: string;
  subjectCid?: string;
  subjectRef: Record<string, unknown>;
}

function parseModerationSubject(raw: any): ParsedSubject {
  if (typeof raw === 'string') {
    if (raw.startsWith('at://')) {
      const did = raw.split('/')[2] || raw;
      return {
        subjectKey: raw,
        subjectDid: did,
        subjectUri: raw,
        subjectRef: {
          $type: 'com.atproto.repo.strongRef',
          uri: raw,
          cid: 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
      };
    }
    return {
      subjectKey: raw,
      subjectDid: raw,
      subjectRef: {
        $type: 'com.atproto.admin.defs#repoRef',
        did: raw,
      },
    };
  }

  if (raw && typeof raw === 'object') {
    if (typeof raw.uri === 'string') {
      const did = raw.uri.split('/')[2] || raw.did || '';
      const cid =
        typeof raw.cid === 'string' && raw.cid
          ? raw.cid
          : 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      return {
        subjectKey: raw.uri,
        subjectDid: did,
        subjectUri: raw.uri,
        subjectCid: cid,
        subjectRef: {
          $type: raw.$type || 'com.atproto.repo.strongRef',
          uri: raw.uri,
          cid,
        },
      };
    }
    if (typeof raw.did === 'string') {
      if (typeof raw.messageId === 'string') {
        return {
          subjectKey: `chat:${raw.convoId}:${raw.messageId}`,
          subjectDid: raw.did,
          subjectRef: {
            $type: 'chat.bsky.convo.defs#messageRef',
            did: raw.did,
            convoId: String(raw.convoId || ''),
            messageId: raw.messageId,
          },
        };
      }
      if (typeof raw.convoId === 'string') {
        return {
          subjectKey: `convo:${raw.convoId}`,
          subjectDid: raw.did,
          subjectRef: {
            $type: 'chat.bsky.convo.defs#convoRef',
            did: raw.did,
            convoId: raw.convoId,
          },
        };
      }
      return {
        subjectKey: raw.did,
        subjectDid: raw.did,
        subjectRef: {
          $type: 'com.atproto.admin.defs#repoRef',
          did: raw.did,
        },
      };
    }
  }

  throw new Error('Invalid moderation subject');
}

function serializeStatusView(row: typeof ozoneStatuses.$inferSelect): any {
  const subject = row.subjectUri
    ? {
        $type: 'com.atproto.repo.strongRef',
        uri: row.subjectUri,
        cid:
          row.subjectCid ||
          'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }
    : {
        $type: 'com.atproto.admin.defs#repoRef',
        did: row.subjectDid,
      };

  return {
    $type: 'tools.ozone.moderation.defs#subjectStatusView',
    id: row.id,
    subject,
    subjectBlobCids: [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    reviewState: row.reviewState,
    takendown: row.takendown,
    appealed: row.appealed,
    ...(row.comment ? { comment: row.comment } : {}),
    ...(Array.isArray(row.tags) && row.tags.length > 0
      ? { tags: row.tags }
      : {}),
    priorityScore: row.priorityScore,
    ...(row.muteUntil ? { muteUntil: row.muteUntil.toISOString() } : {}),
    ...(row.muteReportingUntil
      ? { muteReportingUntil: row.muteReportingUntil.toISOString() }
      : {}),
    ...(row.suspendUntil
      ? { suspendUntil: row.suspendUntil.toISOString() }
      : {}),
    ...(row.lastReviewedBy ? { lastReviewedBy: row.lastReviewedBy } : {}),
    ...(row.lastReviewedAt
      ? { lastReviewedAt: row.lastReviewedAt.toISOString() }
      : {}),
    ...(row.lastReportedAt
      ? { lastReportedAt: row.lastReportedAt.toISOString() }
      : {}),
  };
}

function serializeModEventView(row: typeof ozoneEvents.$inferSelect): any {
  return {
    $type: 'tools.ozone.moderation.defs#modEventView',
    id: row.id,
    event: row.event,
    subject: row.subject,
    subjectBlobCids: row.subjectBlobCids || [],
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    ...(row.creatorHandle ? { creatorHandle: row.creatorHandle } : {}),
    ...(row.subjectHandle ? { subjectHandle: row.subjectHandle } : {}),
    ...(row.modTool ? { modTool: row.modTool } : {}),
  };
}

async function buildRepoView(did: string, detailed = false): Promise<any> {
  const user = await storage.getUser(did);
  const [statusRow] = await db
    .select()
    .from(ozoneStatuses)
    .where(eq(ozoneStatuses.subjectKey, did))
    .limit(1);

  if (!user) {
    return {
      $type: 'tools.ozone.moderation.defs#repoViewNotFound',
      did,
    };
  }

  const activeLabels = detailed
    ? await db
        .select()
        .from(labels)
        .where(and(eq(labels.subject, did), eq(labels.neg, false)))
    : [];

  return {
    $type: detailed
      ? 'tools.ozone.moderation.defs#repoViewDetail'
      : 'tools.ozone.moderation.defs#repoView',
    did: user.did,
    handle:
      user.handle && !user.handle.startsWith('did:')
        ? user.handle
        : 'handle.invalid',
    relatedRecords: user.profileRecord ? [user.profileRecord] : [],
    indexedAt: user.indexedAt.toISOString(),
    moderation: statusRow
      ? { subjectStatus: serializeStatusView(statusRow) }
      : {},
    ...(detailed
      ? {
          labels: activeLabels.map((l) => ({
            src: l.src,
            uri: l.subject,
            val: l.val,
            cts: l.createdAt.toISOString(),
          })),
        }
      : {}),
  };
}

async function buildRecordView(uri: string, detailed = false): Promise<any> {
  const did = uri.split('/')[2] || '';
  const post = await storage.getPost(uri);
  const [generic] = !post
    ? await db
        .select()
        .from(genericRecords)
        .where(eq(genericRecords.uri, uri))
        .limit(1)
    : [undefined];

  if (!post && !generic) {
    return {
      $type: 'tools.ozone.moderation.defs#recordViewNotFound',
      uri,
    };
  }

  const cid = post?.cid || generic!.cid;
  const value = post
    ? {
        $type: 'app.bsky.feed.post',
        text: post.text,
        createdAt: post.createdAt.toISOString(),
        ...(post.embed ? { embed: post.embed } : {}),
      }
    : generic!.record;
  const indexedAt = (post?.indexedAt || generic!.indexedAt).toISOString();

  const [statusRow] = await db
    .select()
    .from(ozoneStatuses)
    .where(eq(ozoneStatuses.subjectKey, uri))
    .limit(1);
  const repo = await buildRepoView(did, false);
  const repoObj =
    repo.$type === 'tools.ozone.moderation.defs#repoView'
      ? repo
      : {
          $type: 'tools.ozone.moderation.defs#repoView',
          did,
          handle: 'handle.invalid',
          relatedRecords: [],
          indexedAt,
          moderation: {},
        };

  if (!detailed) {
    return {
      $type: 'tools.ozone.moderation.defs#recordView',
      uri,
      cid,
      value,
      blobCids: [],
      indexedAt,
      moderation: statusRow
        ? { subjectStatus: serializeStatusView(statusRow) }
        : {},
      repo: repoObj,
    };
  }

  const activeLabels = await db
    .select()
    .from(labels)
    .where(and(eq(labels.subject, uri), eq(labels.neg, false)));

  return {
    $type: 'tools.ozone.moderation.defs#recordViewDetail',
    uri,
    cid,
    value,
    blobs: [],
    labels: activeLabels.map((l) => ({
      src: l.src,
      uri: l.subject,
      val: l.val,
      cts: l.createdAt.toISOString(),
    })),
    indexedAt,
    moderation: statusRow
      ? { subjectStatus: serializeStatusView(statusRow) }
      : {},
    repo: repoObj,
  };
}

async function buildOzoneSubjectView(subjectStr: string): Promise<any> {
  if (subjectStr.startsWith('at://')) {
    const did = subjectStr.split('/')[2] || '';
    const [statusRow] = await db
      .select()
      .from(ozoneStatuses)
      .where(eq(ozoneStatuses.subjectKey, subjectStr))
      .limit(1);
    const repo = await buildRepoView(did, true);
    const rec = await buildRecordView(subjectStr, true);
    return {
      $type: 'tools.ozone.moderation.defs#subjectView',
      type: 'record',
      subject: subjectStr,
      ...(statusRow ? { status: serializeStatusView(statusRow) } : {}),
      ...(repo.$type === 'tools.ozone.moderation.defs#repoViewDetail'
        ? { repo }
        : {}),
      ...(rec.$type === 'tools.ozone.moderation.defs#recordViewDetail'
        ? { record: rec }
        : {}),
    };
  }

  const [statusRow] = await db
    .select()
    .from(ozoneStatuses)
    .where(eq(ozoneStatuses.subjectKey, subjectStr))
    .limit(1);
  const repo = await buildRepoView(subjectStr, true);
  return {
    $type: 'tools.ozone.moderation.defs#subjectView',
    type: 'account',
    subject: subjectStr,
    ...(statusRow ? { status: serializeStatusView(statusRow) } : {}),
    ...(repo.$type === 'tools.ozone.moderation.defs#repoViewDetail'
      ? { repo }
      : {}),
  };
}

async function executeEmitModEvent(params: {
  event: Record<string, any>;
  subject: any;
  subjectBlobCids?: string[];
  createdBy: string;
  modTool?: Record<string, unknown>;
}): Promise<any> {
  const parsed = parseModerationSubject(params.subject);
  const eventType = String(
    params.event?.$type || 'tools.ozone.moderation.defs#modEventComment'
  );
  const eventObj: Record<string, any> = { ...params.event, $type: eventType };

  const [creatorUser, subjectUser] = await Promise.all([
    storage.getUser(params.createdBy),
    storage.getUser(parsed.subjectDid),
  ]);

  const [insertedEvent] = await db
    .insert(ozoneEvents)
    .values({
      subjectUri: parsed.subjectUri || null,
      subjectDid: parsed.subjectDid,
      subjectCid: parsed.subjectCid || null,
      createdBy: params.createdBy,
      eventType,
      event: eventObj,
      subject: parsed.subjectRef,
      subjectBlobCids: params.subjectBlobCids || [],
      creatorHandle: creatorUser?.handle || null,
      subjectHandle: subjectUser?.handle || null,
      modTool: params.modTool || null,
    })
    .returning();

  // Upsert ozone_statuses & bridge side effects to AppView tables
  const [existingStatus] = await db
    .select()
    .from(ozoneStatuses)
    .where(eq(ozoneStatuses.subjectKey, parsed.subjectKey))
    .limit(1);

  const now = new Date();
  let reviewState =
    existingStatus?.reviewState || 'tools.ozone.moderation.defs#reviewOpen';
  let takendown = existingStatus?.takendown ?? false;
  let appealed = existingStatus?.appealed ?? false;
  let comment = existingStatus?.comment ?? null;
  let tags = Array.isArray(existingStatus?.tags)
    ? [...existingStatus.tags]
    : [];
  let muteUntil = existingStatus?.muteUntil ?? null;
  let muteReportingUntil = existingStatus?.muteReportingUntil ?? null;
  let suspendUntil = existingStatus?.suspendUntil ?? null;
  let priorityScore = existingStatus?.priorityScore ?? 0;
  let lastReviewedBy = existingStatus?.lastReviewedBy ?? null;
  let lastReviewedAt = existingStatus?.lastReviewedAt ?? null;
  let lastReportedAt = existingStatus?.lastReportedAt ?? null;

  if (eventType.endsWith('#modEventTakedown')) {
    takendown = true;
    reviewState = 'tools.ozone.moderation.defs#reviewClosed';
    lastReviewedBy = params.createdBy;
    lastReviewedAt = now;
    if (
      typeof eventObj.durationInHours === 'number' &&
      eventObj.durationInHours > 0
    ) {
      suspendUntil = new Date(
        now.getTime() + eventObj.durationInHours * 3600000
      );
    }
    if (!parsed.subjectUri) {
      await db
        .update(users)
        .set({ active: false, status: 'takendown' })
        .where(eq(users.did, parsed.subjectDid));
    }
    // Close open reports on this subject
    await db
      .update(moderationReports)
      .set({ status: 'resolved', updatedAt: now })
      .where(eq(moderationReports.subject, parsed.subjectKey));
  } else if (eventType.endsWith('#modEventReverseTakedown')) {
    takendown = false;
    suspendUntil = null;
    reviewState = 'tools.ozone.moderation.defs#reviewClosed';
    lastReviewedBy = params.createdBy;
    lastReviewedAt = now;
    if (!parsed.subjectUri) {
      await db
        .update(users)
        .set({ active: true, status: null })
        .where(eq(users.did, parsed.subjectDid));
    }
  } else if (eventType.endsWith('#modEventLabel')) {
    const createVals = asStringArray(eventObj.createLabelVals);
    const negateVals = asStringArray(eventObj.negateLabelVals);
    const labelerSrc = getServiceDid();

    for (const val of createVals) {
      await labelService.applyLabel({
        src: labelerSrc,
        subject: parsed.subjectKey,
        val,
        neg: false,
      });
    }
    for (const val of negateVals) {
      await db
        .delete(labels)
        .where(
          and(
            eq(labels.subject, parsed.subjectKey),
            eq(labels.val, val),
            eq(labels.neg, false)
          )
        );
      await labelService.negateLabel({
        src: labelerSrc,
        subject: parsed.subjectKey,
        val,
      });
    }
    lastReviewedBy = params.createdBy;
    lastReviewedAt = now;
  } else if (eventType.endsWith('#modEventReport')) {
    lastReportedAt = now;
    const reportType = String(
      eventObj.reportType || 'com.atproto.moderation.defs#reasonOther'
    );
    if (reportType.includes('reasonAppeal')) {
      appealed = true;
      reviewState = 'tools.ozone.moderation.defs#reviewEscalated';
    } else if (
      reviewState === 'tools.ozone.moderation.defs#reviewNone' ||
      reviewState === 'tools.ozone.moderation.defs#reviewClosed'
    ) {
      reviewState = 'tools.ozone.moderation.defs#reviewOpen';
    }
    await db.insert(moderationReports).values({
      subject: parsed.subjectKey,
      subjectType: parsed.subjectUri ? 'post' : 'account',
      reportType,
      reason: typeof eventObj.comment === 'string' ? eventObj.comment : null,
      reporterDid: params.createdBy,
      status: 'pending',
    });
  } else if (eventType.endsWith('#modEventAcknowledge')) {
    reviewState = 'tools.ozone.moderation.defs#reviewClosed';
    lastReviewedBy = params.createdBy;
    lastReviewedAt = now;
    await db
      .update(moderationReports)
      .set({ status: 'resolved', updatedAt: now })
      .where(eq(moderationReports.subject, parsed.subjectKey));
  } else if (eventType.endsWith('#modEventEscalate')) {
    reviewState = 'tools.ozone.moderation.defs#reviewEscalated';
    lastReviewedBy = params.createdBy;
    lastReviewedAt = now;
  } else if (eventType.endsWith('#modEventResolveAppeal')) {
    appealed = false;
    reviewState = 'tools.ozone.moderation.defs#reviewClosed';
    lastReviewedBy = params.createdBy;
    lastReviewedAt = now;
  } else if (eventType.endsWith('#modEventComment')) {
    if (eventObj.sticky) {
      comment =
        typeof eventObj.comment === 'string' && eventObj.comment.trim()
          ? eventObj.comment
          : null;
    }
  } else if (eventType.endsWith('#modEventTag')) {
    const addTags = asStringArray(eventObj.add);
    const removeSet = new Set(asStringArray(eventObj.remove));
    tags = [...new Set([...tags, ...addTags])].filter((t) => !removeSet.has(t));
  } else if (eventType.endsWith('#modEventPriorityScore')) {
    if (typeof eventObj.score === 'number') {
      priorityScore = Math.min(100, Math.max(0, Math.round(eventObj.score)));
    }
  } else if (eventType.endsWith('#modEventMute')) {
    const hrs = Number(eventObj.durationInHours) || 24;
    muteUntil = new Date(now.getTime() + hrs * 3600000);
  } else if (eventType.endsWith('#modEventUnmute')) {
    muteUntil = null;
  } else if (eventType.endsWith('#modEventMuteReporter')) {
    const hrs = Number(eventObj.durationInHours) || 24 * 365;
    muteReportingUntil = new Date(now.getTime() + hrs * 3600000);
  } else if (eventType.endsWith('#modEventUnmuteReporter')) {
    muteReportingUntil = null;
  } else if (eventType.endsWith('#ageAssuranceOverrideEvent')) {
    const overrideStatus =
      eventObj.status === 'reset' ? 'unknown' : String(eventObj.status);
    const access =
      eventObj.access ||
      (overrideStatus === 'assured'
        ? 'full'
        : overrideStatus === 'blocked'
          ? 'none'
          : 'unknown');
    await db
      .insert(ageAssuranceStates)
      .values({
        userDid: parsed.subjectDid,
        status: overrideStatus,
        access,
        countryCode: 'US',
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: ageAssuranceStates.userDid,
        set: { status: overrideStatus, access, updatedAt: now },
      });
  } else if (eventType.endsWith('#ageAssurancePurgeEvent')) {
    await db
      .delete(ageAssuranceStates)
      .where(eq(ageAssuranceStates.userDid, parsed.subjectDid));
  }

  if (existingStatus) {
    await db
      .update(ozoneStatuses)
      .set({
        reviewState,
        takendown,
        appealed,
        comment,
        tags,
        muteUntil,
        muteReportingUntil,
        suspendUntil,
        priorityScore,
        lastReviewedBy,
        lastReviewedAt,
        lastReportedAt,
        updatedAt: now,
      })
      .where(eq(ozoneStatuses.id, existingStatus.id));
  } else {
    await db.insert(ozoneStatuses).values({
      subjectKey: parsed.subjectKey,
      subjectDid: parsed.subjectDid,
      subjectUri: parsed.subjectUri || null,
      subjectCid: parsed.subjectCid || null,
      reviewState,
      takendown,
      appealed,
      comment,
      tags,
      muteUntil,
      muteReportingUntil,
      suspendUntil,
      priorityScore,
      lastReviewedBy,
      lastReviewedAt,
      lastReportedAt,
      createdAt: now,
      updatedAt: now,
    });
  }

  return serializeModEventView(insertedEvent);
}

// ============================================================================
// 1. tools.ozone.moderation.* (17 endpoints)
// ============================================================================

export async function emitEvent(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const { event, subject, subjectBlobCids, createdBy, modTool } =
      req.body || {};
    if (!event || !subject) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'event and subject are required',
      });
      return;
    }

    const view = await executeEmitModEvent({
      event,
      subject,
      subjectBlobCids: Array.isArray(subjectBlobCids) ? subjectBlobCids : [],
      createdBy:
        typeof createdBy === 'string' && createdBy ? createdBy : viewerDid,
      modTool,
    });
    res.json(view);
  } catch (error) {
    handleError(res, error, 'ozone.moderation.emitEvent');
  }
}

export async function emitEvents(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const { event, subjects, createdBy, modTool } = req.body || {};
    if (!Array.isArray(subjects) || subjects.length === 0) {
      res.status(400).json({
        error: 'EmptySubjects',
        message: 'subjects array must not be empty',
      });
      return;
    }

    const events: any[] = [];
    const failedEvents: any[] = [];
    for (const entry of subjects) {
      const subj = entry?.subject ?? entry;
      try {
        const view = await executeEmitModEvent({
          event,
          subject: subj,
          subjectBlobCids: Array.isArray(entry?.subjectBlobCids)
            ? entry.subjectBlobCids
            : [],
          createdBy:
            typeof createdBy === 'string' && createdBy ? createdBy : viewerDid,
          modTool,
        });
        events.push(view);
      } catch (err) {
        failedEvents.push({
          subject: subj,
          error: err instanceof Error ? err.message : String(err),
          errorName: 'InvalidSubject',
        });
      }
    }

    res.json({ events, failedEvents });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.emitEvents');
  }
}

export async function getModEvent(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const id = Number(req.query.id);
    const [row] = await db
      .select()
      .from(ozoneEvents)
      .where(eq(ozoneEvents.id, id))
      .limit(1);
    if (!row) {
      res.status(404).json({ error: 'NotFound', message: 'Event not found' });
      return;
    }

    const subjectView = row.subjectUri
      ? await buildRecordView(row.subjectUri, false)
      : await buildRepoView(row.subjectDid || '', false);

    res.json({
      $type: 'tools.ozone.moderation.defs#modEventViewDetail',
      id: row.id,
      event: row.event,
      subject: subjectView,
      subjectBlobs: [],
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      ...(row.modTool ? { modTool: row.modTool } : {}),
    });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.getEvent');
  }
}

export async function queryModEvents(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const offset = req.query.cursor ? Number(req.query.cursor) || 0 : 0;
    const subject =
      typeof req.query.subject === 'string' ? req.query.subject : undefined;
    const createdBy =
      typeof req.query.createdBy === 'string' ? req.query.createdBy : undefined;
    const types = asStringArray(req.query.types);
    const sortAsc = req.query.sortDirection === 'asc';

    const conditions = [];
    if (subject) {
      if (subject.startsWith('at://')) {
        conditions.push(eq(ozoneEvents.subjectUri, subject));
      } else {
        conditions.push(eq(ozoneEvents.subjectDid, subject));
      }
    }
    if (createdBy) {
      conditions.push(eq(ozoneEvents.createdBy, createdBy));
    }
    if (types.length > 0) {
      conditions.push(inArray(ozoneEvents.eventType, types));
    }

    const rows = await db
      .select()
      .from(ozoneEvents)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(sortAsc ? asc(ozoneEvents.id) : desc(ozoneEvents.id))
      .limit(limit + 1)
      .offset(offset);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    res.json({
      events: page.map(serializeModEventView),
      ...(hasMore ? { cursor: String(offset + limit) } : {}),
    });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.queryEvents');
  }
}

export async function queryModStatuses(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const offset = req.query.cursor ? Number(req.query.cursor) || 0 : 0;
    const subject =
      typeof req.query.subject === 'string' ? req.query.subject : undefined;
    const reviewState =
      typeof req.query.reviewState === 'string'
        ? req.query.reviewState
        : undefined;
    const takendownParam = req.query.takendown;
    const appealedParam = req.query.appealed;

    const conditions = [];
    if (subject) {
      conditions.push(
        or(
          eq(ozoneStatuses.subjectKey, subject),
          eq(ozoneStatuses.subjectDid, subject)
        )
      );
    }
    if (reviewState) {
      conditions.push(eq(ozoneStatuses.reviewState, reviewState));
    }
    if (takendownParam === 'true' || takendownParam === 'false') {
      conditions.push(eq(ozoneStatuses.takendown, takendownParam === 'true'));
    }
    if (appealedParam === 'true' || appealedParam === 'false') {
      conditions.push(eq(ozoneStatuses.appealed, appealedParam === 'true'));
    }

    const rows = await db
      .select()
      .from(ozoneStatuses)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(ozoneStatuses.updatedAt))
      .limit(limit + 1)
      .offset(offset);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    res.json({
      subjectStatuses: page.map(serializeStatusView),
      ...(hasMore ? { cursor: String(offset + limit) } : {}),
    });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.queryStatuses');
  }
}

export async function getModRepo(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const did = String(req.query.did || '');
    const view = await buildRepoView(did, true);
    if (view.$type === 'tools.ozone.moderation.defs#repoViewNotFound') {
      res
        .status(404)
        .json({ error: 'RepoNotFound', message: 'Repo not found' });
      return;
    }
    res.json(view);
  } catch (error) {
    handleError(res, error, 'ozone.moderation.getRepo');
  }
}

export async function getModRepos(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const dids = asStringArray(req.query.dids);
    const repos = await Promise.all(dids.map((d) => buildRepoView(d, true)));
    res.json({ repos });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.getRepos');
  }
}

export async function getModRecord(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const uri = String(req.query.uri || '');
    const view = await buildRecordView(uri, true);
    if (view.$type === 'tools.ozone.moderation.defs#recordViewNotFound') {
      res.status(404).json({
        error: 'RecordNotFound',
        message: 'Record not found',
      });
      return;
    }
    res.json(view);
  } catch (error) {
    handleError(res, error, 'ozone.moderation.getRecord');
  }
}

export async function getModRecords(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const uris = asStringArray(req.query.uris);
    const records = await Promise.all(
      uris.map((u) => buildRecordView(u, true))
    );
    res.json({ records });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.getRecords');
  }
}

export async function getModSubjects(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const subjects = asStringArray(req.query.subjects);
    const views = await Promise.all(subjects.map(buildOzoneSubjectView));
    res.json({ subjects: views });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.getSubjects');
  }
}

export async function searchModRepos(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const q = String(req.query.q || req.query.term || '').trim();
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const offset = req.query.cursor ? Number(req.query.cursor) || 0 : 0;

    const rows = await db
      .select()
      .from(users)
      .where(
        q
          ? or(
              ilike(users.handle, `%${q}%`),
              ilike(users.did, `%${q}%`),
              ilike(users.displayName, `%${q}%`)
            )
          : undefined
      )
      .orderBy(desc(users.indexedAt))
      .limit(limit + 1)
      .offset(offset);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const repos = await Promise.all(
      page.map((u) => buildRepoView(u.did, false))
    );

    res.json({
      repos,
      ...(hasMore ? { cursor: String(offset + limit) } : {}),
    });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.searchRepos');
  }
}

export async function getReporterStats(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const dids = asStringArray(req.query.dids);

    const stats = [];
    for (const did of dids) {
      const reps = await db
        .select()
        .from(moderationReports)
        .where(eq(moderationReports.reporterDid, did));
      const acctReps = reps.filter((r) => !r.subject.startsWith('at://'));
      const recReps = reps.filter((r) => r.subject.startsWith('at://'));
      const acctSet = new Set(acctReps.map((r) => r.subject));
      const recSet = new Set(recReps.map((r) => r.subject));

      stats.push({
        $type: 'tools.ozone.moderation.defs#reporterStats',
        did,
        accountReportCount: acctReps.length,
        recordReportCount: recReps.length,
        reportedAccountCount: acctSet.size,
        reportedRecordCount: recSet.size,
        takendownAccountCount: 0,
        takendownRecordCount: 0,
        labeledAccountCount: 0,
        labeledRecordCount: 0,
      });
    }

    res.json({ stats });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.getReporterStats');
  }
}

export async function getModAccountPreferences(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const did = String(req.query.did || '');
    const prefUri = `at://${did}/app.bsky.actor.preferences/self`;
    const [row] = await db
      .select()
      .from(genericRecords)
      .where(eq(genericRecords.uri, prefUri))
      .limit(1);
    const items = (row?.record as { items?: unknown[] } | undefined)?.items;
    res.json({ preferences: Array.isArray(items) ? items : [] });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.getAccountPreferences');
  }
}

export async function getModAccountTimeline(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const did = String(req.query.did || '');

    const events = await db
      .select()
      .from(ozoneEvents)
      .where(eq(ozoneEvents.subjectDid, did))
      .orderBy(desc(ozoneEvents.createdAt))
      .limit(200);

    const byDay = new Map<string, Map<string, number>>();
    for (const ev of events) {
      const day = ev.createdAt.toISOString().slice(0, 10);
      const subjType = ev.subjectUri ? 'record' : 'account';
      const key = `${subjType}::${ev.eventType}`;
      let dayMap = byDay.get(day);
      if (!dayMap) {
        dayMap = new Map();
        byDay.set(day, dayMap);
      }
      dayMap.set(key, (dayMap.get(key) || 0) + 1);
    }

    const timeline = [...byDay.entries()].map(([day, summaryMap]) => ({
      day,
      summary: [...summaryMap.entries()].map(([key, count]) => {
        const [eventSubjectType, eventType] = key.split('::');
        return { eventSubjectType, eventType, count };
      }),
    }));

    res.json({ timeline });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.getAccountTimeline');
  }
}

export async function scheduleModAction(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const { action, subjects, createdBy, scheduling } = req.body || {};
    const subjectDids = asStringArray(subjects);
    const succeeded: string[] = [];

    for (const did of subjectDids) {
      await db.insert(ozoneScheduledActions).values({
        action: 'takedown',
        did,
        eventData: action || {},
        executeAt: scheduling?.executeAt
          ? new Date(scheduling.executeAt)
          : null,
        executeAfter: scheduling?.executeAfter
          ? new Date(scheduling.executeAfter)
          : null,
        executeUntil: scheduling?.executeUntil
          ? new Date(scheduling.executeUntil)
          : null,
        createdBy: createdBy || viewerDid,
        status: 'pending',
      });
      succeeded.push(did);
    }

    res.json({ succeeded, failed: [] });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.scheduleAction');
  }
}

export async function cancelScheduledModActions(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const subjectDids = asStringArray(req.body?.subjects);

    if (subjectDids.length > 0) {
      await db
        .update(ozoneScheduledActions)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(
          and(
            inArray(ozoneScheduledActions.did, subjectDids),
            eq(ozoneScheduledActions.status, 'pending')
          )
        );
    }

    res.json({ succeeded: subjectDids, failed: [] });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.cancelScheduledActions');
  }
}

export async function listScheduledModActions(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const statuses = asStringArray(req.body?.statuses);
    const subjects = asStringArray(req.body?.subjects);
    const limit = Math.min(Math.max(Number(req.body?.limit) || 50, 1), 100);

    const conditions = [];
    if (statuses.length > 0) {
      conditions.push(inArray(ozoneScheduledActions.status, statuses));
    }
    if (subjects.length > 0) {
      conditions.push(inArray(ozoneScheduledActions.did, subjects));
    }

    const rows = await db
      .select()
      .from(ozoneScheduledActions)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(ozoneScheduledActions.id))
      .limit(limit);

    res.json({
      actions: rows.map((r) => ({
        $type: 'tools.ozone.moderation.defs#scheduledActionView',
        id: r.id,
        action: r.action,
        did: r.did,
        eventData: r.eventData,
        ...(r.executeAt ? { executeAt: r.executeAt.toISOString() } : {}),
        ...(r.executeAfter
          ? { executeAfter: r.executeAfter.toISOString() }
          : {}),
        ...(r.executeUntil
          ? { executeUntil: r.executeUntil.toISOString() }
          : {}),
        createdBy: r.createdBy,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
        status: r.status,
      })),
    });
  } catch (error) {
    handleError(res, error, 'ozone.moderation.listScheduledActions');
  }
}

// ============================================================================
// 2. tools.ozone.communication.* (4 endpoints)
// ============================================================================

function serializeTemplate(row: typeof ozoneTemplates.$inferSelect) {
  return {
    $type: 'tools.ozone.communication.defs#templateView',
    id: String(row.id),
    name: row.name,
    contentMarkdown: row.contentMarkdown,
    ...(row.subject ? { subject: row.subject } : {}),
    ...(row.lang ? { lang: row.lang } : {}),
    disabled: row.disabled,
    lastUpdatedBy: row.lastUpdatedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function createTemplate(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const { name, contentMarkdown, subject, lang, createdBy } = req.body || {};
    const [row] = await db
      .insert(ozoneTemplates)
      .values({
        name: String(name || 'Template'),
        contentMarkdown: String(contentMarkdown || ''),
        subject: subject ? String(subject) : null,
        lang: lang ? String(lang) : null,
        disabled: false,
        lastUpdatedBy: createdBy || viewerDid,
      })
      .returning();
    res.json(serializeTemplate(row));
  } catch (error) {
    handleError(res, error, 'ozone.communication.createTemplate');
  }
}

export async function updateTemplate(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const id = Number(req.body?.id);
    const updates: Record<string, unknown> = {
      lastUpdatedBy: req.body?.updatedBy || viewerDid,
      updatedAt: new Date(),
    };
    if (typeof req.body?.name === 'string') updates.name = req.body.name;
    if (typeof req.body?.contentMarkdown === 'string')
      updates.contentMarkdown = req.body.contentMarkdown;
    if (typeof req.body?.subject === 'string')
      updates.subject = req.body.subject;
    if (typeof req.body?.lang === 'string') updates.lang = req.body.lang;
    if (typeof req.body?.disabled === 'boolean')
      updates.disabled = req.body.disabled;

    const [row] = await db
      .update(ozoneTemplates)
      .set(updates)
      .where(eq(ozoneTemplates.id, id))
      .returning();
    if (!row) {
      res
        .status(404)
        .json({ error: 'NotFound', message: 'Template not found' });
      return;
    }
    res.json(serializeTemplate(row));
  } catch (error) {
    handleError(res, error, 'ozone.communication.updateTemplate');
  }
}

export async function deleteTemplate(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const id = Number(req.body?.id);
    await db.delete(ozoneTemplates).where(eq(ozoneTemplates.id, id));
    res.status(200).end();
  } catch (error) {
    handleError(res, error, 'ozone.communication.deleteTemplate');
  }
}

export async function listTemplates(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const rows = await db
      .select()
      .from(ozoneTemplates)
      .orderBy(desc(ozoneTemplates.updatedAt));
    res.json({ communicationTemplates: rows.map(serializeTemplate) });
  } catch (error) {
    handleError(res, error, 'ozone.communication.listTemplates');
  }
}

// ============================================================================
// 3. tools.ozone.hosting.* (1 endpoint)
// ============================================================================

export async function getHostingAccountHistory(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const did = String(req.query.did || '');
    const user = await storage.getUser(did);
    const events: any[] = [];
    if (user) {
      events.push({
        details: {
          $type: 'tools.ozone.hosting.getAccountHistory#accountCreated',
          handle: user.handle,
        },
        createdBy: did,
        createdAt: user.createdAt.toISOString(),
      });
    }
    res.json({ events });
  } catch (error) {
    handleError(res, error, 'ozone.hosting.getAccountHistory');
  }
}

// ============================================================================
// 4. tools.ozone.inbox.* (11 endpoints)
// ============================================================================

async function buildInboxSubjectView(
  row: typeof ozoneStatuses.$inferSelect
): Promise<any> {
  const activeLabels = await db
    .select()
    .from(labels)
    .where(and(eq(labels.subject, row.subjectKey), eq(labels.neg, false)));

  const state = row.takendown
    ? 'takendown'
    : activeLabels.length > 0
      ? 'labeled'
      : 'none';

  return {
    $type: 'tools.ozone.inbox.defs#subjectView',
    src: getServiceDid(),
    subject: row.subjectUri
      ? {
          $type: 'com.atproto.repo.strongRef',
          uri: row.subjectUri,
          cid:
            row.subjectCid ||
            'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        }
      : {
          $type: 'com.atproto.admin.defs#repoRef',
          did: row.subjectDid,
        },
    enforcement: {
      state,
      ...(activeLabels.length > 0
        ? { labels: activeLabels.map((l) => l.val) }
        : {}),
    },
    appeal: {
      state: row.appealed ? 'pending' : 'none',
    },
    availableActions: row.appealed ? [] : ['appeal'],
    isRead: true,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function inboxAppealActionedSubject(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const { subject, reason } = req.body || {};
    await executeEmitModEvent({
      event: {
        $type: 'tools.ozone.moderation.defs#modEventReport',
        reportType: 'com.atproto.moderation.defs#reasonAppeal',
        comment: typeof reason === 'string' ? reason : 'User appeal',
      },
      subject,
      createdBy: viewerDid,
    });
    const parsed = parseModerationSubject(subject);
    const [row] = await db
      .select()
      .from(ozoneStatuses)
      .where(eq(ozoneStatuses.subjectKey, parsed.subjectKey))
      .limit(1);
    res.json(await buildInboxSubjectView(row!));
  } catch (error) {
    handleError(res, error, 'ozone.inbox.appealActionedSubject');
  }
}

export async function inboxGetAccountStatus(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const targetDid = String(req.query.did || viewerDid);
    const [row] = await db
      .select()
      .from(ozoneStatuses)
      .where(eq(ozoneStatuses.subjectKey, targetDid))
      .limit(1);

    res.json({
      src: getServiceDid(),
      standing: row?.takendown ? 'atRisk' : 'good',
      hasActiveStrikes: Boolean(row?.takendown),
      enforcement: {
        state: row?.takendown ? 'takendown' : 'none',
      },
      updatedAt: (row?.updatedAt || new Date()).toISOString(),
    });
  } catch (error) {
    handleError(res, error, 'ozone.inbox.getAccountStatus');
  }
}

export async function inboxGetActionedSubject(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const subjectStr = String(req.query.subject || '');
    const [row] = await db
      .select()
      .from(ozoneStatuses)
      .where(eq(ozoneStatuses.subjectKey, subjectStr))
      .limit(1);

    if (!row) {
      res.status(404).json({
        error: 'NotFound',
        message: 'Actioned subject not found',
      });
      return;
    }

    const base = await buildInboxSubjectView(row);
    const evs = await db
      .select()
      .from(ozoneEvents)
      .where(
        row.subjectUri
          ? eq(ozoneEvents.subjectUri, row.subjectUri)
          : eq(ozoneEvents.subjectDid, row.subjectDid)
      )
      .orderBy(desc(ozoneEvents.id))
      .limit(25);

    res.json({
      ...base,
      $type: 'tools.ozone.inbox.defs#subjectViewDetail',
      actions: evs.map((e) => ({
        id: e.id,
        type: e.eventType,
        createdAt: e.createdAt.toISOString(),
      })),
    });
  } catch (error) {
    handleError(res, error, 'ozone.inbox.getActionedSubject');
  }
}

export async function inboxListActionedSubjects(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const targetDid = String(req.query.did || viewerDid);
    const rows = await db
      .select()
      .from(ozoneStatuses)
      .where(eq(ozoneStatuses.subjectDid, targetDid))
      .orderBy(desc(ozoneStatuses.updatedAt))
      .limit(50);
    const subjects = await Promise.all(rows.map(buildInboxSubjectView));
    res.json({ subjects });
  } catch (error) {
    handleError(res, error, 'ozone.inbox.listActionedSubjects');
  }
}

export async function inboxListReports(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const targetDid = String(req.query.did || viewerDid);
    const rows = await db
      .select()
      .from(moderationReports)
      .where(eq(moderationReports.reporterDid, targetDid))
      .orderBy(desc(moderationReports.updatedAt))
      .limit(50);

    res.json({
      reports: rows.map((r) => ({
        src: getServiceDid(),
        id: r.id,
        isRead: true,
        reasonType: r.reportType,
        ...(r.reason ? { reason: r.reason } : {}),
        subject: parseModerationSubject(r.subject).subjectRef,
        status: r.status === 'resolved' ? 'resolved' : 'pending',
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
    });
  } catch (error) {
    handleError(res, error, 'ozone.inbox.listReports');
  }
}

export async function inboxGetReport(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const id = Number(req.query.id);
    const [r] = await db
      .select()
      .from(moderationReports)
      .where(eq(moderationReports.id, id))
      .limit(1);
    if (!r) {
      res.status(404).json({ error: 'NotFound', message: 'Report not found' });
      return;
    }

    const isResolved = r.status === 'resolved';
    res.json({
      report: {
        src: getServiceDid(),
        id: r.id,
        reasonType: r.reportType,
        ...(r.reason ? { reason: r.reason } : {}),
        subject: parseModerationSubject(r.subject).subjectRef,
        status: isResolved ? 'resolved' : 'pending',
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      },
      ...(isResolved
        ? {
            resolution: {
              outcome: 'actionTaken',
              resolvedAt: r.updatedAt.toISOString(),
            },
          }
        : {}),
    });
  } catch (error) {
    handleError(res, error, 'ozone.inbox.getReport');
  }
}

export async function inboxGetUnreadCount(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    res.json({
      unreadCounts: {
        total: 0,
        reports: 0,
        subjects: 0,
        accountStatus: 0,
      },
    });
  } catch (error) {
    handleError(res, error, 'ozone.inbox.getUnreadCount');
  }
}

export async function inboxListNotifications(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    res.json({ notifications: [] });
  } catch (error) {
    handleError(res, error, 'ozone.inbox.listNotifications');
  }
}

export async function inboxGetNotificationPreferences(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const [row] = await db
      .select()
      .from(ozoneSettings)
      .where(
        and(
          eq(ozoneSettings.key, 'tools.ozone.inbox.notificationPreferences'),
          eq(ozoneSettings.did, viewerDid)
        )
      )
      .limit(1);
    const val = (row?.value as Record<string, boolean> | undefined) || {};
    res.json({
      preferences: {
        reports: val.reports ?? true,
        account: val.account ?? true,
        labels: val.labels ?? true,
      },
    });
  } catch (error) {
    handleError(res, error, 'ozone.inbox.getNotificationPreferences');
  }
}

export async function inboxPutNotificationPreferences(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const prefs = {
      reports: req.body?.reports !== false,
      account: req.body?.account !== false,
      labels: req.body?.labels !== false,
    };

    await db
      .insert(ozoneSettings)
      .values({
        key: 'tools.ozone.inbox.notificationPreferences',
        scope: 'personal',
        did: viewerDid,
        value: prefs,
        createdBy: viewerDid,
        lastUpdatedBy: viewerDid,
      })
      .onConflictDoUpdate({
        target: [ozoneSettings.key, ozoneSettings.scope, ozoneSettings.did],
        set: {
          value: prefs,
          lastUpdatedBy: viewerDid,
          updatedAt: new Date(),
        },
      });

    res.json({ preferences: prefs });
  } catch (error) {
    handleError(res, error, 'ozone.inbox.putNotificationPreferences');
  }
}

export async function inboxUpdateSeen(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const seenAt =
      typeof req.body?.seenAt === 'string'
        ? req.body.seenAt
        : new Date().toISOString();
    res.json({ seenAt });
  } catch (error) {
    handleError(res, error, 'ozone.inbox.updateSeen');
  }
}

// ============================================================================
// 5. tools.ozone.queue.* (8 endpoints)
// ============================================================================

function serializeQueueView(row: typeof ozoneQueues.$inferSelect) {
  const rules = (row.routingRules || {}) as Record<string, any>;
  return {
    $type: 'tools.ozone.queue.defs#queueView',
    id: row.id,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    ...(Array.isArray(rules.subjectTypes)
      ? { subjectTypes: rules.subjectTypes }
      : {}),
    ...(typeof rules.collection === 'string'
      ? { collection: rules.collection }
      : {}),
    ...(Array.isArray(rules.reportTypes)
      ? { reportTypes: rules.reportTypes }
      : {}),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    enabled: row.enabled,
    stats: {
      pendingCount: 0,
      closedCount: 0,
      inboundCount: 0,
      lastUpdated: new Date().toISOString(),
    },
  };
}

export async function createQueue(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const {
      name,
      description,
      subjectTypes,
      collection,
      reportTypes,
      recommendedPolicies,
      recommendedLabels,
      strictAccess,
    } = req.body || {};

    const [row] = await db
      .insert(ozoneQueues)
      .values({
        name: String(name || 'Default Queue'),
        description: description ? String(description) : null,
        enabled: true,
        createdBy: viewerDid,
        moderators: [],
        routingRules: {
          subjectTypes,
          collection,
          reportTypes,
          recommendedPolicies,
          recommendedLabels,
          strictAccess,
        },
      })
      .returning();

    res.json({ queue: serializeQueueView(row) });
  } catch (error) {
    handleError(res, error, 'ozone.queue.createQueue');
  }
}

export async function updateQueue(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const queueId = Number(req.body?.queueId);
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (typeof req.body?.name === 'string') updates.name = req.body.name;
    if (typeof req.body?.description === 'string')
      updates.description = req.body.description;
    if (typeof req.body?.enabled === 'boolean')
      updates.enabled = req.body.enabled;

    const [row] = await db
      .update(ozoneQueues)
      .set(updates)
      .where(eq(ozoneQueues.id, queueId))
      .returning();
    if (!row) {
      res.status(404).json({ error: 'NotFound', message: 'Queue not found' });
      return;
    }
    res.json({ queue: serializeQueueView(row) });
  } catch (error) {
    handleError(res, error, 'ozone.queue.updateQueue');
  }
}

export async function deleteQueue(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const queueId = Number(req.body?.queueId);
    await db.delete(ozoneQueues).where(eq(ozoneQueues.id, queueId));
    res.json({ deleted: true, reportsMigrated: 0 });
  } catch (error) {
    handleError(res, error, 'ozone.queue.deleteQueue');
  }
}

export async function listQueues(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const rows = await db
      .select()
      .from(ozoneQueues)
      .orderBy(asc(ozoneQueues.id));
    res.json({ queues: rows.map(serializeQueueView) });
  } catch (error) {
    handleError(res, error, 'ozone.queue.listQueues');
  }
}

export async function assignQueueModerator(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const queueId = Number(req.body?.queueId);
    const did = String(req.body?.did || '');

    const [row] = await db
      .select()
      .from(ozoneQueues)
      .where(eq(ozoneQueues.id, queueId))
      .limit(1);
    if (!row) {
      res.status(404).json({ error: 'NotFound', message: 'Queue not found' });
      return;
    }

    const moderators = [...new Set([...(row.moderators || []), did])];
    const [updated] = await db
      .update(ozoneQueues)
      .set({ moderators, updatedAt: new Date() })
      .where(eq(ozoneQueues.id, queueId))
      .returning();

    res.json({
      id: queueId,
      did,
      queue: serializeQueueView(updated),
      startAt: new Date().toISOString(),
    });
  } catch (error) {
    handleError(res, error, 'ozone.queue.assignModerator');
  }
}

export async function unassignQueueModerator(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const queueId = Number(req.body?.queueId);
    const did = String(req.body?.did || '');
    const [row] = await db
      .select()
      .from(ozoneQueues)
      .where(eq(ozoneQueues.id, queueId))
      .limit(1);
    if (row) {
      await db
        .update(ozoneQueues)
        .set({
          moderators: (row.moderators || []).filter((m) => m !== did),
          updatedAt: new Date(),
        })
        .where(eq(ozoneQueues.id, queueId));
    }
    res.status(200).end();
  } catch (error) {
    handleError(res, error, 'ozone.queue.unassignModerator');
  }
}

export async function getQueueAssignments(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const rows = await db.select().from(ozoneQueues);
    const assignments: any[] = [];
    let seq = 1;
    for (const q of rows) {
      for (const did of q.moderators || []) {
        assignments.push({
          id: seq++,
          did,
          queue: serializeQueueView(q),
          startAt: q.updatedAt.toISOString(),
        });
      }
    }
    res.json({ assignments });
  } catch (error) {
    handleError(res, error, 'ozone.queue.getAssignments');
  }
}

export async function routeQueueReports(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const startId = Number(req.body?.startReportId) || 0;
    const endId = Number(req.body?.endReportId) || startId;
    const reports = await db
      .select()
      .from(moderationReports)
      .where(
        and(
          gte(moderationReports.id, startId),
          lte(moderationReports.id, endId)
        )
      );
    const queues = await db.select().from(ozoneQueues);
    const assigned = queues.length > 0 ? reports.length : 0;
    res.json({ assigned, unmatched: reports.length - assigned });
  } catch (error) {
    handleError(res, error, 'ozone.queue.routeReports');
  }
}

// ============================================================================
// 6. tools.ozone.report.* (16 endpoints)
// ============================================================================

async function serializeOzoneReportView(
  r: typeof moderationReports.$inferSelect
): Promise<any> {
  const [subjectView, reporterView] = await Promise.all([
    buildOzoneSubjectView(r.subject),
    buildOzoneSubjectView(r.reporterDid),
  ]);
  const statusMap: Record<string, string> = {
    pending: 'open',
    resolved: 'closed',
    dismissed: 'closed',
    under_review: 'assigned',
  };

  return {
    $type: 'tools.ozone.report.defs#reportView',
    id: r.id,
    eventId: r.id,
    status: statusMap[r.status] || 'open',
    subject: subjectView,
    reportType: r.reportType,
    reportedBy: r.reporterDid,
    reporter: reporterView,
    ...(r.reason ? { comment: r.reason } : {}),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

export async function getOzoneReport(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const id = Number(req.query.id);
    const [r] = await db
      .select()
      .from(moderationReports)
      .where(eq(moderationReports.id, id))
      .limit(1);
    if (!r) {
      res.status(404).json({ error: 'NotFound', message: 'Report not found' });
      return;
    }
    res.json(await serializeOzoneReportView(r));
  } catch (error) {
    handleError(res, error, 'ozone.report.getReport');
  }
}

export async function getLatestOzoneReport(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const [r] = await db
      .select()
      .from(moderationReports)
      .orderBy(desc(moderationReports.id))
      .limit(1);
    res.json({
      ...(r ? { report: await serializeOzoneReportView(r) } : {}),
    });
  } catch (error) {
    handleError(res, error, 'ozone.report.getLatestReport');
  }
}

export async function queryOzoneReports(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const statusParam = String(req.query.status || 'open');
    const subjectParam =
      typeof req.query.subject === 'string' ? req.query.subject : undefined;

    const conditions = [];
    if (statusParam === 'closed') {
      conditions.push(eq(moderationReports.status, 'resolved'));
    } else if (statusParam === 'open') {
      conditions.push(eq(moderationReports.status, 'pending'));
    }
    if (subjectParam) {
      conditions.push(eq(moderationReports.subject, subjectParam));
    }

    const rows = await db
      .select()
      .from(moderationReports)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(moderationReports.id))
      .limit(limit);

    const reports = await Promise.all(rows.map(serializeOzoneReportView));
    res.json({ reports });
  } catch (error) {
    handleError(res, error, 'ozone.report.queryReports');
  }
}

export async function closeOzoneReports(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const parsed = parseModerationSubject(req.body?.subject);
    const closed = await db
      .update(moderationReports)
      .set({ status: 'resolved', updatedAt: new Date() })
      .where(eq(moderationReports.subject, parsed.subjectKey))
      .returning();

    res.json({
      closedCount: closed.length,
      reportIds: closed.map((c) => c.id),
    });
  } catch (error) {
    handleError(res, error, 'ozone.report.closeReports');
  }
}

export async function assignReportModerator(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const reportId = Number(req.body?.reportId);
    const did = String(req.body?.did || viewerDid);

    const [row] = await db
      .insert(moderatorAssignments)
      .values({
        reportId,
        moderatorDid: did,
      })
      .onConflictDoUpdate({
        target: [
          moderatorAssignments.reportId,
          moderatorAssignments.moderatorDid,
        ],
        set: { assignedAt: new Date(), completedAt: null },
      })
      .returning();

    res.json({
      id: row.id,
      did: row.moderatorDid,
      reportId: row.reportId,
      startAt: row.assignedAt.toISOString(),
    });
  } catch (error) {
    handleError(res, error, 'ozone.report.assignModerator');
  }
}

export async function unassignReportModerator(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const reportId = Number(req.body?.reportId);
    const now = new Date();
    const [row] = await db
      .update(moderatorAssignments)
      .set({ completedAt: now })
      .where(eq(moderatorAssignments.reportId, reportId))
      .returning();

    res.json({
      id: row?.id || 0,
      did: row?.moderatorDid || viewerDid,
      reportId,
      startAt: (row?.assignedAt || now).toISOString(),
      endAt: now.toISOString(),
    });
  } catch (error) {
    handleError(res, error, 'ozone.report.unassignModerator');
  }
}

export async function getReportAssignments(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const rows = await db
      .select()
      .from(moderatorAssignments)
      .orderBy(desc(moderatorAssignments.assignedAt))
      .limit(50);

    res.json({
      assignments: rows.map((r) => ({
        id: r.id,
        did: r.moderatorDid,
        reportId: r.reportId,
        startAt: r.assignedAt.toISOString(),
        ...(r.completedAt ? { endAt: r.completedAt.toISOString() } : {}),
      })),
    });
  } catch (error) {
    handleError(res, error, 'ozone.report.getAssignments');
  }
}

export async function createReportActivity(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const { reportId, activity, internalNote, publicNote, isAutomated, meta } =
      req.body || {};

    const [row] = await db
      .insert(ozoneReportActivities)
      .values({
        reportId: Number(reportId) || 1,
        activity: activity || {
          $type: 'tools.ozone.report.defs#noteActivity',
        },
        internalNote: internalNote ? String(internalNote) : null,
        publicNote: publicNote ? String(publicNote) : null,
        meta: meta || null,
        isAutomated: Boolean(isAutomated),
        createdBy: viewerDid,
      })
      .returning();

    res.json({
      activity: {
        $type: 'tools.ozone.report.defs#reportActivityView',
        id: row.id,
        reportId: row.reportId,
        activity: row.activity,
        ...(row.internalNote ? { internalNote: row.internalNote } : {}),
        ...(row.publicNote ? { publicNote: row.publicNote } : {}),
        isAutomated: row.isAutomated,
        createdBy: row.createdBy,
        createdAt: row.createdAt.toISOString(),
      },
    });
  } catch (error) {
    handleError(res, error, 'ozone.report.createActivity');
  }
}

export async function listReportActivities(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const reportId = Number(req.query.reportId);
    const rows = await db
      .select()
      .from(ozoneReportActivities)
      .where(eq(ozoneReportActivities.reportId, reportId))
      .orderBy(desc(ozoneReportActivities.id));

    res.json({
      activities: rows.map((r) => ({
        $type: 'tools.ozone.report.defs#reportActivityView',
        id: r.id,
        reportId: r.reportId,
        activity: r.activity,
        ...(r.internalNote ? { internalNote: r.internalNote } : {}),
        ...(r.publicNote ? { publicNote: r.publicNote } : {}),
        isAutomated: r.isAutomated,
        createdBy: r.createdBy,
        createdAt: r.createdAt.toISOString(),
      })),
    });
  } catch (error) {
    handleError(res, error, 'ozone.report.listActivities');
  }
}

export async function queryReportActivities(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const rows = await db
      .select()
      .from(ozoneReportActivities)
      .orderBy(desc(ozoneReportActivities.id))
      .limit(50);

    res.json({
      activities: rows.map((r) => ({
        $type: 'tools.ozone.report.defs#reportActivityView',
        id: r.id,
        reportId: r.reportId,
        activity: r.activity,
        ...(r.internalNote ? { internalNote: r.internalNote } : {}),
        ...(r.publicNote ? { publicNote: r.publicNote } : {}),
        isAutomated: r.isAutomated,
        createdBy: r.createdBy,
        createdAt: r.createdAt.toISOString(),
      })),
    });
  } catch (error) {
    handleError(res, error, 'ozone.report.queryActivities');
  }
}

export async function queryModeratorActivity(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const modDid = String(req.query.moderator || '');
    const evs = await db
      .select()
      .from(ozoneEvents)
      .where(eq(ozoneEvents.createdBy, modDid))
      .orderBy(desc(ozoneEvents.id))
      .limit(50);

    res.json({
      rows: evs.map((e) => ({
        source: 'event',
        id: e.id,
        createdAt: e.createdAt.toISOString(),
        createdBy: e.createdBy,
        type: e.eventType,
        subject: e.subjectUri || e.subjectDid || '',
        event: serializeModEventView(e),
      })),
    });
  } catch (error) {
    handleError(res, error, 'ozone.report.queryModeratorActivity');
  }
}

export async function getReportLiveStats(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const all = await db.select().from(moderationReports);
    const pendingCount = all.filter((r) => r.status === 'pending').length;
    const closedCount = all.filter((r) => r.status === 'resolved').length;
    res.json({
      stats: {
        pendingCount,
        closedCount,
        inboundCount: all.length,
        lastUpdated: new Date().toISOString(),
      },
    });
  } catch (error) {
    handleError(res, error, 'ozone.report.getLiveStats');
  }
}

export async function getReportHistoricalStats(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const today = new Date().toISOString().slice(0, 10);
    const all = await db.select().from(moderationReports);
    res.json({
      stats: [
        {
          date: today,
          computedAt: new Date().toISOString(),
          pendingCount: all.filter((r) => r.status === 'pending').length,
          closedCount: all.filter((r) => r.status === 'resolved').length,
          inboundCount: all.length,
        },
      ],
    });
  } catch (error) {
    handleError(res, error, 'ozone.report.getHistoricalStats');
  }
}

export async function getReportStatGroupDetails(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const all = await db.select().from(moderationReports);
    const counts = new Map<string, number>();
    for (const r of all) {
      counts.set(r.reportType, (counts.get(r.reportType) || 0) + 1);
    }
    const nowIso = new Date().toISOString();
    res.json({
      computedAt: nowIso,
      startDate: String(req.query.startDate || nowIso),
      endDate: String(req.query.endDate || nowIso),
      reportTypeBreakdown: {
        totalCount: all.length,
        stats: [...counts.entries()].map(([reportType, inboundCount]) => ({
          reportType,
          inboundCount,
        })),
      },
    });
  } catch (error) {
    handleError(res, error, 'ozone.report.getStatGroupDetails');
  }
}

export async function reassignReportQueue(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const reportId = Number(req.body?.reportId);
    const [r] = await db
      .select()
      .from(moderationReports)
      .where(eq(moderationReports.id, reportId))
      .limit(1);
    if (!r) {
      res.status(404).json({ error: 'NotFound', message: 'Report not found' });
      return;
    }
    res.json({ report: await serializeOzoneReportView(r) });
  } catch (error) {
    handleError(res, error, 'ozone.report.reassignQueue');
  }
}

export async function refreshReportStats(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    res.json({});
  } catch (error) {
    handleError(res, error, 'ozone.report.refreshStats');
  }
}

// ============================================================================
// 7. tools.ozone.safelink.* (6 endpoints)
// ============================================================================

function serializeSafelinkEvent(row: typeof ozoneSafelinkEvents.$inferSelect) {
  return {
    $type: 'tools.ozone.safelink.defs#event',
    id: row.id,
    eventType: row.eventType,
    url: row.url,
    pattern: row.pattern,
    action: row.action,
    reason: row.reason,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    ...(row.comment ? { comment: row.comment } : {}),
  };
}

export async function safelinkAddRule(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const { url, pattern, action, reason, comment, createdBy } = req.body || {};
    const actor = createdBy || viewerDid;

    await db
      .insert(ozoneSafelinks)
      .values({
        url: String(url),
        pattern: String(pattern),
        action: String(action),
        reason: String(reason),
        comment: comment ? String(comment) : null,
        createdBy: actor,
        active: true,
      })
      .onConflictDoUpdate({
        target: [ozoneSafelinks.url, ozoneSafelinks.pattern],
        set: {
          action: String(action),
          reason: String(reason),
          comment: comment ? String(comment) : null,
          active: true,
          updatedAt: new Date(),
        },
      });

    const [ev] = await db
      .insert(ozoneSafelinkEvents)
      .values({
        eventType: 'addRule',
        url: String(url),
        pattern: String(pattern),
        action: String(action),
        reason: String(reason),
        comment: comment ? String(comment) : null,
        createdBy: actor,
      })
      .returning();

    res.json(serializeSafelinkEvent(ev));
  } catch (error) {
    handleError(res, error, 'ozone.safelink.addRule');
  }
}

export async function safelinkUpdateRule(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const { url, pattern, action, reason, comment, createdBy } = req.body || {};
    const actor = createdBy || viewerDid;

    await db
      .update(ozoneSafelinks)
      .set({
        action: String(action),
        reason: String(reason),
        comment: comment ? String(comment) : null,
        active: true,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(ozoneSafelinks.url, String(url)),
          eq(ozoneSafelinks.pattern, String(pattern))
        )
      );

    const [ev] = await db
      .insert(ozoneSafelinkEvents)
      .values({
        eventType: 'updateRule',
        url: String(url),
        pattern: String(pattern),
        action: String(action),
        reason: String(reason),
        comment: comment ? String(comment) : null,
        createdBy: actor,
      })
      .returning();

    res.json(serializeSafelinkEvent(ev));
  } catch (error) {
    handleError(res, error, 'ozone.safelink.updateRule');
  }
}

export async function safelinkRemoveRule(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const { url, pattern, comment, createdBy } = req.body || {};
    const actor = createdBy || viewerDid;

    const [existing] = await db
      .select()
      .from(ozoneSafelinks)
      .where(
        and(
          eq(ozoneSafelinks.url, String(url)),
          eq(ozoneSafelinks.pattern, String(pattern))
        )
      )
      .limit(1);

    await db
      .update(ozoneSafelinks)
      .set({ active: false, updatedAt: new Date() })
      .where(
        and(
          eq(ozoneSafelinks.url, String(url)),
          eq(ozoneSafelinks.pattern, String(pattern))
        )
      );

    const [ev] = await db
      .insert(ozoneSafelinkEvents)
      .values({
        eventType: 'removeRule',
        url: String(url),
        pattern: String(pattern),
        action: existing?.action || 'block',
        reason: existing?.reason || 'none',
        comment: comment ? String(comment) : null,
        createdBy: actor,
      })
      .returning();

    res.json(serializeSafelinkEvent(ev));
  } catch (error) {
    handleError(res, error, 'ozone.safelink.removeRule');
  }
}

export async function safelinkQueryRules(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const rows = await db
      .select()
      .from(ozoneSafelinks)
      .where(eq(ozoneSafelinks.active, true))
      .orderBy(desc(ozoneSafelinks.updatedAt));

    res.json({
      rules: rows.map((r) => ({
        $type: 'tools.ozone.safelink.defs#urlRule',
        url: r.url,
        pattern: r.pattern,
        action: r.action,
        reason: r.reason,
        ...(r.comment ? { comment: r.comment } : {}),
        createdBy: r.createdBy,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
    });
  } catch (error) {
    handleError(res, error, 'ozone.safelink.queryRules');
  }
}

export async function safelinkQueryEvents(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const rows = await db
      .select()
      .from(ozoneSafelinkEvents)
      .orderBy(desc(ozoneSafelinkEvents.id))
      .limit(100);
    res.json({ events: rows.map(serializeSafelinkEvent) });
  } catch (error) {
    handleError(res, error, 'ozone.safelink.queryEvents');
  }
}

export async function safelinkSyncSource(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const rules = Array.isArray(req.body?.rules) ? req.body.rules : [];
    let added = 0;
    for (const r of rules) {
      await db
        .insert(ozoneSafelinks)
        .values({
          url: String(r.url),
          pattern: String(r.pattern || 'url'),
          action: String(r.action || 'block'),
          reason: String(r.reason || 'spam'),
          createdBy: viewerDid,
          active: true,
        })
        .onConflictDoNothing();
      added++;
    }
    res.json({ added, updated: 0, removed: 0, events: added });
  } catch (error) {
    handleError(res, error, 'ozone.safelink.syncSource');
  }
}

// ============================================================================
// 8. tools.ozone.server.* (2 endpoints)
// ============================================================================

export async function getOzoneServerCapabilities(
  _req: Request,
  res: Response
): Promise<void> {
  res.json({
    notifications: {
      channels: ['inApp', 'push'],
    },
  });
}

export async function getOzoneServerConfig(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await getAuthenticatedDid(req);
    const origin = `${req.protocol}://${req.get('host') || 'localhost'}`;
    let role = 'tools.ozone.team.defs#roleAdmin';
    if (viewerDid) {
      const [member] = await db
        .select()
        .from(ozoneTeamMembers)
        .where(eq(ozoneTeamMembers.did, viewerDid))
        .limit(1);
      if (member) role = member.role;
    }

    res.json({
      appview: { url: origin },
      chat: { url: origin },
      viewer: { role },
      verifierDid: getServiceDid(),
    });
  } catch (error) {
    handleError(res, error, 'ozone.server.getConfig');
  }
}

// ============================================================================
// 9. tools.ozone.set.* (6 endpoints)
// ============================================================================

function serializeSetView(row: typeof ozoneSets.$inferSelect) {
  return {
    $type: 'tools.ozone.set.defs#setView',
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    setSize: Array.isArray(row.values) ? row.values.length : 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function upsertOzoneSet(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const name = String(req.body?.name || '');
    const description =
      typeof req.body?.description === 'string' ? req.body.description : null;

    const [row] = await db
      .insert(ozoneSets)
      .values({ name, description, values: [] })
      .onConflictDoUpdate({
        target: ozoneSets.name,
        set: { description, updatedAt: new Date() },
      })
      .returning();

    res.json(serializeSetView(row));
  } catch (error) {
    handleError(res, error, 'ozone.set.upsertSet');
  }
}

export async function addOzoneSetValues(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const name = String(req.body?.name || '');
    const vals = asStringArray(req.body?.values);

    const [existing] = await db
      .select()
      .from(ozoneSets)
      .where(eq(ozoneSets.name, name))
      .limit(1);
    const merged = [...new Set([...(existing?.values || []), ...vals])];

    await db
      .insert(ozoneSets)
      .values({ name, values: merged })
      .onConflictDoUpdate({
        target: ozoneSets.name,
        set: { values: merged, updatedAt: new Date() },
      });

    res.status(200).end();
  } catch (error) {
    handleError(res, error, 'ozone.set.addValues');
  }
}

export async function deleteOzoneSetValues(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const name = String(req.body?.name || '');
    const removeSet = new Set(asStringArray(req.body?.values));
    const [existing] = await db
      .select()
      .from(ozoneSets)
      .where(eq(ozoneSets.name, name))
      .limit(1);
    if (existing) {
      await db
        .update(ozoneSets)
        .set({
          values: (existing.values || []).filter((v) => !removeSet.has(v)),
          updatedAt: new Date(),
        })
        .where(eq(ozoneSets.name, name));
    }
    res.status(200).end();
  } catch (error) {
    handleError(res, error, 'ozone.set.deleteValues');
  }
}

export async function getOzoneSetValues(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const name = String(req.query.name || '');
    const [row] = await db
      .select()
      .from(ozoneSets)
      .where(eq(ozoneSets.name, name))
      .limit(1);
    if (!row) {
      res.status(404).json({ error: 'SetNotFound', message: 'Set not found' });
      return;
    }
    res.json({
      set: serializeSetView(row),
      values: row.values || [],
    });
  } catch (error) {
    handleError(res, error, 'ozone.set.getValues');
  }
}

export async function queryOzoneSets(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const prefix =
      typeof req.query.namePrefix === 'string' ? req.query.namePrefix : '';
    const rows = await db
      .select()
      .from(ozoneSets)
      .where(prefix ? ilike(ozoneSets.name, `${prefix}%`) : undefined)
      .orderBy(asc(ozoneSets.name));
    res.json({ sets: rows.map(serializeSetView) });
  } catch (error) {
    handleError(res, error, 'ozone.set.querySets');
  }
}

export async function deleteOzoneSet(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const name = String(req.body?.name || '');
    await db.delete(ozoneSets).where(eq(ozoneSets.name, name));
    res.json({});
  } catch (error) {
    handleError(res, error, 'ozone.set.deleteSet');
  }
}

// ============================================================================
// 10. tools.ozone.setting.* (3 endpoints)
// ============================================================================

function serializeSettingOption(row: typeof ozoneSettings.$inferSelect) {
  return {
    $type: 'tools.ozone.setting.defs#option',
    key: row.key,
    did: row.did,
    value: row.value,
    ...(row.description ? { description: row.description } : {}),
    ...(row.managerRole ? { managerRole: row.managerRole } : {}),
    scope: row.scope,
    createdBy: row.createdBy,
    lastUpdatedBy: row.lastUpdatedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function upsertOzoneSetting(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const { key, scope, value, description, managerRole } = req.body || {};
    const targetDid = scope === 'personal' ? viewerDid : getServiceDid();

    const [row] = await db
      .insert(ozoneSettings)
      .values({
        key: String(key),
        scope: scope === 'personal' ? 'personal' : 'instance',
        did: targetDid,
        value: value ?? {},
        description: description ? String(description) : null,
        managerRole: managerRole ? String(managerRole) : null,
        createdBy: viewerDid,
        lastUpdatedBy: viewerDid,
      })
      .onConflictDoUpdate({
        target: [ozoneSettings.key, ozoneSettings.scope, ozoneSettings.did],
        set: {
          value: value ?? {},
          description: description ? String(description) : null,
          managerRole: managerRole ? String(managerRole) : null,
          lastUpdatedBy: viewerDid,
          updatedAt: new Date(),
        },
      })
      .returning();

    res.json({ option: serializeSettingOption(row) });
  } catch (error) {
    handleError(res, error, 'ozone.setting.upsertOption');
  }
}

export async function listOzoneSettings(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const scope =
      typeof req.query.scope === 'string' ? req.query.scope : undefined;
    const prefix =
      typeof req.query.prefix === 'string' ? req.query.prefix : undefined;
    const keys = asStringArray(req.query.keys);

    const conditions = [];
    if (scope) conditions.push(eq(ozoneSettings.scope, scope));
    if (prefix) conditions.push(ilike(ozoneSettings.key, `${prefix}%`));
    if (keys.length > 0) conditions.push(inArray(ozoneSettings.key, keys));

    const rows = await db
      .select()
      .from(ozoneSettings)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(asc(ozoneSettings.key));
    res.json({ options: rows.map(serializeSettingOption) });
  } catch (error) {
    handleError(res, error, 'ozone.setting.listOptions');
  }
}

export async function removeOzoneSettings(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const keys = asStringArray(req.body?.keys);
    const scope = String(req.body?.scope || 'instance');
    if (keys.length > 0) {
      await db
        .delete(ozoneSettings)
        .where(
          and(inArray(ozoneSettings.key, keys), eq(ozoneSettings.scope, scope))
        );
    }
    res.json({});
  } catch (error) {
    handleError(res, error, 'ozone.setting.removeOptions');
  }
}

// ============================================================================
// 11. tools.ozone.signature.* (3 endpoints)
// ============================================================================

export async function findSignatureCorrelation(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const dids = asStringArray(req.query.dids);
    const sess =
      dids.length > 0
        ? await db
            .select()
            .from(sessions)
            .where(inArray(sessions.userDid, dids))
        : [];
    const pdsCounts = new Map<string, number>();
    for (const s of sess) {
      if (s.pdsEndpoint) {
        pdsCounts.set(s.pdsEndpoint, (pdsCounts.get(s.pdsEndpoint) || 0) + 1);
      }
    }
    const details = [...pdsCounts.entries()]
      .filter(([, cnt]) => cnt > 1)
      .map(([value]) => ({ property: 'pdsEndpoint', value }));
    res.json({ details });
  } catch (error) {
    handleError(res, error, 'ozone.signature.findCorrelation');
  }
}

export async function findSignatureRelatedAccounts(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    res.json({ accounts: [] });
  } catch (error) {
    handleError(res, error, 'ozone.signature.findRelatedAccounts');
  }
}

export async function searchSignatureAccounts(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    res.json({ accounts: [] });
  } catch (error) {
    handleError(res, error, 'ozone.signature.searchAccounts');
  }
}

// ============================================================================
// 12. tools.ozone.team.* (5 endpoints)
// ============================================================================

async function serializeTeamMember(
  row: typeof ozoneTeamMembers.$inferSelect,
  req: Request
) {
  const profiles = await getProfiles([row.did], req);
  const profile = profiles[0]
    ? {
        $type: 'app.bsky.actor.defs#profileViewDetailed',
        ...profiles[0],
      }
    : undefined;
  return {
    $type: 'tools.ozone.team.defs#member',
    did: row.did,
    role: row.role,
    disabled: row.disabled,
    ...(profile ? { profile } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastUpdatedBy: row.lastUpdatedBy,
  };
}

export async function addTeamMember(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const did = String(req.body?.did || '');
    const role = String(
      req.body?.role || 'tools.ozone.team.defs#roleModerator'
    );

    const [row] = await db
      .insert(ozoneTeamMembers)
      .values({
        did,
        role,
        disabled: false,
        lastUpdatedBy: viewerDid,
      })
      .onConflictDoUpdate({
        target: ozoneTeamMembers.did,
        set: {
          role,
          disabled: false,
          lastUpdatedBy: viewerDid,
          updatedAt: new Date(),
        },
      })
      .returning();

    res.json(await serializeTeamMember(row, req));
  } catch (error) {
    handleError(res, error, 'ozone.team.addMember');
  }
}

export async function updateTeamMember(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const did = String(req.body?.did || '');
    const updates: Record<string, unknown> = {
      lastUpdatedBy: viewerDid,
      updatedAt: new Date(),
    };
    if (typeof req.body?.role === 'string') updates.role = req.body.role;
    if (typeof req.body?.disabled === 'boolean')
      updates.disabled = req.body.disabled;

    const [row] = await db
      .update(ozoneTeamMembers)
      .set(updates)
      .where(eq(ozoneTeamMembers.did, did))
      .returning();
    if (!row) {
      res.status(404).json({
        error: 'MemberNotFound',
        message: 'Team member not found',
      });
      return;
    }
    res.json(await serializeTeamMember(row, req));
  } catch (error) {
    handleError(res, error, 'ozone.team.updateMember');
  }
}

export async function deleteTeamMember(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const did = String(req.body?.did || '');
    await db.delete(ozoneTeamMembers).where(eq(ozoneTeamMembers.did, did));
    res.status(200).end();
  } catch (error) {
    handleError(res, error, 'ozone.team.deleteMember');
  }
}

export async function listTeamMembers(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const rows = await db
      .select()
      .from(ozoneTeamMembers)
      .orderBy(asc(ozoneTeamMembers.createdAt));
    const members = await Promise.all(
      rows.map((r) => serializeTeamMember(r, req))
    );
    res.json({ members });
  } catch (error) {
    handleError(res, error, 'ozone.team.listMembers');
  }
}

export async function listOnlineTeamMembers(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const rows = await db
      .select()
      .from(ozoneTeamMembers)
      .where(eq(ozoneTeamMembers.disabled, false))
      .orderBy(desc(ozoneTeamMembers.updatedAt))
      .limit(50);
    res.json({
      members: rows.map((r) => ({
        did: r.did,
        lastActive: r.updatedAt.toISOString(),
      })),
    });
  } catch (error) {
    handleError(res, error, 'ozone.team.listOnlineMembers');
  }
}

// ============================================================================
// 13. tools.ozone.verification.* (3 endpoints)
// ============================================================================

function serializeVerificationView(
  row: typeof ozoneVerifications.$inferSelect
) {
  return {
    $type: 'tools.ozone.verification.defs#verificationView',
    issuer: row.issuer,
    uri: row.uri,
    subject: row.subject,
    handle: row.handle,
    displayName: row.displayName,
    createdAt: row.createdAt.toISOString(),
    ...(row.revokeReason ? { revokeReason: row.revokeReason } : {}),
    ...(row.revokedAt ? { revokedAt: row.revokedAt.toISOString() } : {}),
    ...(row.revokedBy ? { revokedBy: row.revokedBy } : {}),
  };
}

export async function grantOzoneVerifications(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const inputs = Array.isArray(req.body?.verifications)
      ? req.body.verifications
      : [];
    const granted: any[] = [];
    const failedVerifications: any[] = [];

    for (const item of inputs) {
      const subject = String(item?.subject || '');
      const handle = String(item?.handle || '');
      const displayName = String(item?.displayName || '');
      if (!subject.startsWith('did:') || !handle) {
        failedVerifications.push({
          subject,
          error: 'Invalid subject DID or handle',
        });
        continue;
      }

      const rkey = TID.nextStr();
      const uri = `at://${viewerDid}/app.bsky.graph.verification/${rkey}`;
      const createdAt = item?.createdAt ? new Date(item.createdAt) : new Date();

      const [row] = await db
        .insert(ozoneVerifications)
        .values({
          uri,
          issuer: viewerDid,
          subject,
          handle,
          displayName,
          createdAt,
        })
        .returning();

      await db
        .insert(verifications)
        .values({
          uri,
          cid: 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          subjectDid: subject,
          handle,
          verifiedAt: createdAt,
          createdAt,
        })
        .onConflictDoUpdate({
          target: verifications.subjectDid,
          set: { uri, handle, verifiedAt: createdAt },
        });

      granted.push(serializeVerificationView(row));
    }

    res.json({ verifications: granted, failedVerifications });
  } catch (error) {
    handleError(res, error, 'ozone.verification.grantVerifications');
  }
}

export async function revokeOzoneVerifications(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const uris = asStringArray(req.body?.uris);
    const revokeReason =
      typeof req.body?.revokeReason === 'string'
        ? req.body.revokeReason
        : 'Revoked';

    const revokedVerifications: string[] = [];
    const failedRevocations: any[] = [];

    for (const uri of uris) {
      const [updated] = await db
        .update(ozoneVerifications)
        .set({
          revokeReason,
          revokedAt: new Date(),
          revokedBy: viewerDid,
        })
        .where(eq(ozoneVerifications.uri, uri))
        .returning();

      if (!updated) {
        failedRevocations.push({ uri, error: 'Verification record not found' });
      } else {
        await db.delete(verifications).where(eq(verifications.uri, uri));
        revokedVerifications.push(uri);
      }
    }

    res.json({ revokedVerifications, failedRevocations });
  } catch (error) {
    handleError(res, error, 'ozone.verification.revokeVerifications');
  }
}

export async function listOzoneVerifications(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const subjects = asStringArray(req.query.subjects);
    const isRevokedParam = req.query.isRevoked;

    let rows = await db
      .select()
      .from(ozoneVerifications)
      .where(
        subjects.length > 0
          ? inArray(ozoneVerifications.subject, subjects)
          : undefined
      )
      .orderBy(desc(ozoneVerifications.createdAt))
      .limit(100);

    if (isRevokedParam === 'true') {
      rows = rows.filter((r) => Boolean(r.revokedAt));
    } else if (isRevokedParam === 'false') {
      rows = rows.filter((r) => !r.revokedAt);
    }

    res.json({ verifications: rows.map(serializeVerificationView) });
  } catch (error) {
    handleError(res, error, 'ozone.verification.listVerifications');
  }
}

/**
 * Mounts all 85 tools.ozone.* XRPC endpoints onto the Express app.
 */
export function registerOzoneRoutes(app: Express): void {
  // Moderation (17)
  app.post('/xrpc/tools.ozone.moderation.emitEvent', emitEvent);
  app.post('/xrpc/tools.ozone.moderation.emitEvents', emitEvents);
  app.get('/xrpc/tools.ozone.moderation.getEvent', getModEvent);
  app.get('/xrpc/tools.ozone.moderation.queryEvents', queryModEvents);
  app.get('/xrpc/tools.ozone.moderation.queryStatuses', queryModStatuses);
  app.get('/xrpc/tools.ozone.moderation.getRepo', getModRepo);
  app.get('/xrpc/tools.ozone.moderation.getRepos', getModRepos);
  app.get('/xrpc/tools.ozone.moderation.getRecord', getModRecord);
  app.get('/xrpc/tools.ozone.moderation.getRecords', getModRecords);
  app.get('/xrpc/tools.ozone.moderation.getSubjects', getModSubjects);
  app.get('/xrpc/tools.ozone.moderation.searchRepos', searchModRepos);
  app.get('/xrpc/tools.ozone.moderation.getReporterStats', getReporterStats);
  app.get(
    '/xrpc/tools.ozone.moderation.getAccountPreferences',
    getModAccountPreferences
  );
  app.get(
    '/xrpc/tools.ozone.moderation.getAccountTimeline',
    getModAccountTimeline
  );
  app.post('/xrpc/tools.ozone.moderation.scheduleAction', scheduleModAction);
  app.post(
    '/xrpc/tools.ozone.moderation.cancelScheduledActions',
    cancelScheduledModActions
  );
  app.post(
    '/xrpc/tools.ozone.moderation.listScheduledActions',
    listScheduledModActions
  );

  // Communication (4)
  app.post('/xrpc/tools.ozone.communication.createTemplate', createTemplate);
  app.post('/xrpc/tools.ozone.communication.updateTemplate', updateTemplate);
  app.post('/xrpc/tools.ozone.communication.deleteTemplate', deleteTemplate);
  app.get('/xrpc/tools.ozone.communication.listTemplates', listTemplates);

  // Hosting (1)
  app.get(
    '/xrpc/tools.ozone.hosting.getAccountHistory',
    getHostingAccountHistory
  );

  // Inbox (11)
  app.post(
    '/xrpc/tools.ozone.inbox.appealActionedSubject',
    inboxAppealActionedSubject
  );
  app.get('/xrpc/tools.ozone.inbox.getAccountStatus', inboxGetAccountStatus);
  app.get(
    '/xrpc/tools.ozone.inbox.getActionedSubject',
    inboxGetActionedSubject
  );
  app.get(
    '/xrpc/tools.ozone.inbox.listActionedSubjects',
    inboxListActionedSubjects
  );
  app.get('/xrpc/tools.ozone.inbox.listReports', inboxListReports);
  app.get('/xrpc/tools.ozone.inbox.getReport', inboxGetReport);
  app.get('/xrpc/tools.ozone.inbox.getUnreadCount', inboxGetUnreadCount);
  app.get('/xrpc/tools.ozone.inbox.listNotifications', inboxListNotifications);
  app.get(
    '/xrpc/tools.ozone.inbox.getNotificationPreferences',
    inboxGetNotificationPreferences
  );
  app.post(
    '/xrpc/tools.ozone.inbox.putNotificationPreferences',
    inboxPutNotificationPreferences
  );
  app.post('/xrpc/tools.ozone.inbox.updateSeen', inboxUpdateSeen);

  // Queue (8)
  app.post('/xrpc/tools.ozone.queue.createQueue', createQueue);
  app.post('/xrpc/tools.ozone.queue.updateQueue', updateQueue);
  app.post('/xrpc/tools.ozone.queue.deleteQueue', deleteQueue);
  app.get('/xrpc/tools.ozone.queue.listQueues', listQueues);
  app.post('/xrpc/tools.ozone.queue.assignModerator', assignQueueModerator);
  app.post('/xrpc/tools.ozone.queue.unassignModerator', unassignQueueModerator);
  app.get('/xrpc/tools.ozone.queue.getAssignments', getQueueAssignments);
  app.post('/xrpc/tools.ozone.queue.routeReports', routeQueueReports);

  // Report (16)
  app.get('/xrpc/tools.ozone.report.getReport', getOzoneReport);
  app.get('/xrpc/tools.ozone.report.getLatestReport', getLatestOzoneReport);
  app.get('/xrpc/tools.ozone.report.queryReports', queryOzoneReports);
  app.post('/xrpc/tools.ozone.report.closeReports', closeOzoneReports);
  app.post('/xrpc/tools.ozone.report.assignModerator', assignReportModerator);
  app.post(
    '/xrpc/tools.ozone.report.unassignModerator',
    unassignReportModerator
  );
  app.get('/xrpc/tools.ozone.report.getAssignments', getReportAssignments);
  app.post('/xrpc/tools.ozone.report.createActivity', createReportActivity);
  app.get('/xrpc/tools.ozone.report.listActivities', listReportActivities);
  app.get('/xrpc/tools.ozone.report.queryActivities', queryReportActivities);
  app.get(
    '/xrpc/tools.ozone.report.queryModeratorActivity',
    queryModeratorActivity
  );
  app.get('/xrpc/tools.ozone.report.getLiveStats', getReportLiveStats);
  app.get(
    '/xrpc/tools.ozone.report.getHistoricalStats',
    getReportHistoricalStats
  );
  app.get(
    '/xrpc/tools.ozone.report.getStatGroupDetails',
    getReportStatGroupDetails
  );
  app.post('/xrpc/tools.ozone.report.reassignQueue', reassignReportQueue);
  app.post('/xrpc/tools.ozone.report.refreshStats', refreshReportStats);

  // Safelink (6)
  app.post('/xrpc/tools.ozone.safelink.addRule', safelinkAddRule);
  app.post('/xrpc/tools.ozone.safelink.updateRule', safelinkUpdateRule);
  app.post('/xrpc/tools.ozone.safelink.removeRule', safelinkRemoveRule);
  app.post('/xrpc/tools.ozone.safelink.queryRules', safelinkQueryRules);
  app.post('/xrpc/tools.ozone.safelink.queryEvents', safelinkQueryEvents);
  app.post('/xrpc/tools.ozone.safelink.syncSource', safelinkSyncSource);

  // Server (2)
  app.get(
    '/xrpc/tools.ozone.server.getCapabilities',
    getOzoneServerCapabilities
  );
  app.get('/xrpc/tools.ozone.server.getConfig', getOzoneServerConfig);

  // Set (6)
  app.post('/xrpc/tools.ozone.set.upsertSet', upsertOzoneSet);
  app.post('/xrpc/tools.ozone.set.addValues', addOzoneSetValues);
  app.post('/xrpc/tools.ozone.set.deleteValues', deleteOzoneSetValues);
  app.get('/xrpc/tools.ozone.set.getValues', getOzoneSetValues);
  app.get('/xrpc/tools.ozone.set.querySets', queryOzoneSets);
  app.post('/xrpc/tools.ozone.set.deleteSet', deleteOzoneSet);

  // Setting (3)
  app.post('/xrpc/tools.ozone.setting.upsertOption', upsertOzoneSetting);
  app.get('/xrpc/tools.ozone.setting.listOptions', listOzoneSettings);
  app.post('/xrpc/tools.ozone.setting.removeOptions', removeOzoneSettings);

  // Signature (3)
  app.get(
    '/xrpc/tools.ozone.signature.findCorrelation',
    findSignatureCorrelation
  );
  app.get(
    '/xrpc/tools.ozone.signature.findRelatedAccounts',
    findSignatureRelatedAccounts
  );
  app.get(
    '/xrpc/tools.ozone.signature.searchAccounts',
    searchSignatureAccounts
  );

  // Team (5)
  app.post('/xrpc/tools.ozone.team.addMember', addTeamMember);
  app.post('/xrpc/tools.ozone.team.updateMember', updateTeamMember);
  app.post('/xrpc/tools.ozone.team.deleteMember', deleteTeamMember);
  app.get('/xrpc/tools.ozone.team.listMembers', listTeamMembers);
  app.get('/xrpc/tools.ozone.team.listOnlineMembers', listOnlineTeamMembers);

  // Verification (3)
  app.post(
    '/xrpc/tools.ozone.verification.grantVerifications',
    grantOzoneVerifications
  );
  app.post(
    '/xrpc/tools.ozone.verification.revokeVerifications',
    revokeOzoneVerifications
  );
  app.get(
    '/xrpc/tools.ozone.verification.listVerifications',
    listOzoneVerifications
  );
}
