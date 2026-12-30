/**
 * Built-in chat.bsky.* DM & Group Chat Service (50 Endpoints)
 *
 * Implements the full AT Protocol Bluesky Chat lexicon suite:
 * - chat.bsky.actor.* (3)
 * - chat.bsky.convo.* (22)
 * - chat.bsky.group.* (16)
 * - chat.bsky.moderation.* (6 HTTP + 1 WS eventemitter hook)
 * - chat.bsky.notification.* (2)
 *
 * Enforces `chat.bsky.actor.declaration` (`allowIncoming: 'all' | 'following' | 'none'`)
 * and bidirectional `blocks`.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- XRPC union views require dynamic $type objects */

import { randomBytes } from 'crypto';
import { EventEmitter } from 'events';
import type { Express, Request, Response } from 'express';
import { TID } from '@atproto/common';
import { and, asc, desc, eq, gt, inArray, lt, ne, or } from 'drizzle-orm';
import { db } from '../../../db';
import {
  blocks,
  chatActorState,
  chatConvos,
  chatEvents,
  chatJoinRequests,
  chatMembers,
  chatMessages,
  chatReactions,
  follows,
  genericRecords,
} from '@shared/schema';
import { storage } from '../../../storage';
import { getAuthenticatedDid, requireAuthDid } from '../utils/auth-helpers';
import { handleError } from '../utils/error-handler';
import { getProfiles } from '../utils/profile-builder';

export const chatModEventsEmitter = new EventEmitter();

let lastTidStr = '';
function nextChatTid(): string {
  const next = TID.nextStr(lastTidStr || undefined);
  lastTidStr = next;
  return next;
}

function asStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map(String).filter(Boolean);
  if (typeof val === 'string' && val.trim() !== '') return [val.trim()];
  return [];
}

async function getOrCreateActorChatState(did: string) {
  const [existing] = await db
    .select()
    .from(chatActorState)
    .where(eq(chatActorState.did, did))
    .limit(1);
  if (existing) return existing;
  const [created] = await db
    .insert(chatActorState)
    .values({
      did,
      chatDisabled: false,
      notificationInclude: 'all',
      notificationPush: true,
      requestInclude: 'all',
      requestPush: true,
      deleted: false,
    })
    .onConflictDoNothing()
    .returning();
  if (created) return created;
  const [reread] = await db
    .select()
    .from(chatActorState)
    .where(eq(chatActorState.did, did))
    .limit(1);
  return reread!;
}

async function hasBlockBetween(didA: string, didB: string): Promise<boolean> {
  if (didA === didB) return false;
  const rows = await db
    .select()
    .from(blocks)
    .where(
      or(
        and(eq(blocks.blockerDid, didA), eq(blocks.blockedDid, didB)),
        and(eq(blocks.blockerDid, didB), eq(blocks.blockedDid, didA))
      )
    )
    .limit(1);
  return rows.length > 0;
}

async function doesActorFollow(
  followerDid: string,
  followingDid: string
): Promise<boolean> {
  const rows = await db
    .select()
    .from(follows)
    .where(
      and(
        eq(follows.followerDid, followerDid),
        eq(follows.followingDid, followingDid)
      )
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Evaluates whether `senderDid` is allowed to initiate/send messages to `recipientDid`
 * per `chat.bsky.actor.declaration/self` and bidirectional blocks.
 */
async function canActorChatWith(
  senderDid: string,
  recipientDid: string
): Promise<{ allowed: boolean; reason?: string }> {
  if (senderDid === recipientDid) return { allowed: true };

  const [senderState, recipientState] = await Promise.all([
    getOrCreateActorChatState(senderDid),
    getOrCreateActorChatState(recipientDid),
  ]);

  if (senderState.chatDisabled) {
    return { allowed: false, reason: 'Sender chat access is disabled' };
  }
  if (recipientState.chatDisabled) {
    return { allowed: false, reason: 'Recipient chat access is disabled' };
  }

  if (await hasBlockBetween(senderDid, recipientDid)) {
    return { allowed: false, reason: 'block between actors' };
  }

  const declUri = `at://${recipientDid}/chat.bsky.actor.declaration/self`;
  const [decl] = await db
    .select()
    .from(genericRecords)
    .where(eq(genericRecords.uri, declUri))
    .limit(1);

  const allowIncoming =
    (decl?.record as { allowIncoming?: string } | undefined)?.allowIncoming ||
    'all';

  if (allowIncoming === 'none') {
    return {
      allowed: false,
      reason: 'recipient has disabled incoming chat requests',
    };
  }

  if (allowIncoming === 'following') {
    const followsSender = await doesActorFollow(recipientDid, senderDid);
    if (!followsSender) {
      return {
        allowed: false,
        reason: 'recipient only accepts chats from users they follow',
      };
    }
  }

  return { allowed: true };
}

async function buildChatProfileMap(
  dids: string[],
  req: Request
): Promise<Map<string, any>> {
  const uniqueDids = [...new Set(dids.filter(Boolean))];
  if (uniqueDids.length === 0) return new Map();

  const [profiles, states] = await Promise.all([
    getProfiles(uniqueDids, req),
    db
      .select()
      .from(chatActorState)
      .where(inArray(chatActorState.did, uniqueDids)),
  ]);
  const stateByDid = new Map(states.map((s) => [s.did, s]));
  const map = new Map<string, any>();

  for (const p of profiles as Array<Record<string, any>>) {
    const did = String(p.did);
    const st = stateByDid.get(did);
    map.set(did, {
      $type: 'chat.bsky.actor.defs#profileViewBasic',
      did,
      handle:
        typeof p.handle === 'string' && !p.handle.startsWith('did:')
          ? p.handle
          : 'handle.invalid',
      ...(p.displayName ? { displayName: p.displayName } : {}),
      ...(p.avatar ? { avatar: p.avatar } : {}),
      ...(p.associated ? { associated: p.associated } : {}),
      ...(p.viewer ? { viewer: p.viewer } : {}),
      labels: Array.isArray(p.labels) ? p.labels : [],
      ...(st?.chatDisabled ? { chatDisabled: true } : {}),
    });
  }

  // Fallback for DIDs not yet indexed in users table
  for (const did of uniqueDids) {
    if (!map.has(did)) {
      const user = await storage.getUser(did);
      const st = stateByDid.get(did);
      map.set(did, {
        $type: 'chat.bsky.actor.defs#profileViewBasic',
        did,
        handle:
          user?.handle && !user.handle.startsWith('did:')
            ? user.handle
            : 'handle.invalid',
        ...(user?.displayName ? { displayName: user.displayName } : {}),
        labels: [],
        ...(st?.chatDisabled ? { chatDisabled: true } : {}),
      });
    }
  }

  return map;
}

async function emitChatLog(
  convoId: string,
  rev: string,
  targetDid: string | null,
  eventType: string,
  payload: Record<string, unknown>
): Promise<void> {
  await db.insert(chatEvents).values({
    rev,
    convoId,
    targetDid,
    eventType,
    payload: {
      $type: eventType,
      rev,
      convoId,
      ...payload,
    },
  });
}

async function buildMessageView(
  msg: typeof chatMessages.$inferSelect,
  viewerDid: string | undefined,
  includeReplyParent = true
): Promise<any> {
  if (msg.systemData) {
    return {
      $type: 'chat.bsky.convo.defs#systemMessageView',
      id: msg.id,
      rev: msg.rev,
      sentAt: msg.sentAt.toISOString(),
      data: msg.systemData,
    };
  }

  const deletedForViewer =
    msg.deletedGlobal ||
    (viewerDid &&
      Array.isArray(msg.deletedForDids) &&
      msg.deletedForDids.includes(viewerDid));

  if (deletedForViewer) {
    return {
      $type: 'chat.bsky.convo.defs#deletedMessageView',
      id: msg.id,
      rev: msg.rev,
      sender: { did: msg.senderDid },
      sentAt: msg.sentAt.toISOString(),
    };
  }

  const reactionRows = await db
    .select()
    .from(chatReactions)
    .where(eq(chatReactions.messageId, msg.id))
    .orderBy(asc(chatReactions.createdAt));

  const reactions = reactionRows.map((r) => ({
    $type: 'chat.bsky.convo.defs#reactionView',
    value: r.value,
    sender: { did: r.senderDid },
    createdAt: r.createdAt.toISOString(),
  }));

  let replyTo: any = undefined;
  if (includeReplyParent && msg.replyToId) {
    const [parent] = await db
      .select()
      .from(chatMessages)
      .where(eq(chatMessages.id, msg.replyToId))
      .limit(1);
    if (parent) {
      replyTo = await buildMessageView(parent, viewerDid, false);
    }
  }

  return {
    $type: 'chat.bsky.convo.defs#messageView',
    id: msg.id,
    rev: msg.rev,
    text: msg.text,
    ...(Array.isArray(msg.facets) && msg.facets.length > 0
      ? { facets: msg.facets }
      : {}),
    ...(msg.embed ? { embed: msg.embed } : {}),
    reactions,
    ...(replyTo ? { replyTo } : {}),
    sender: { did: msg.senderDid },
    sentAt: msg.sentAt.toISOString(),
  };
}

function buildJoinLinkView(convo: typeof chatConvos.$inferSelect): any | null {
  if (!convo.joinLinkCode) return null;
  return {
    $type: 'chat.bsky.group.defs#joinLinkView',
    code: convo.joinLinkCode,
    enabledStatus: convo.joinLinkEnabled ? 'enabled' : 'disabled',
    requireApproval: convo.joinLinkRequireApproval,
    joinRule: convo.joinLinkRule || 'anyone',
    createdAt: (convo.joinLinkCreatedAt || convo.createdAt).toISOString(),
  };
}

async function buildConvoView(
  convo: typeof chatConvos.$inferSelect,
  viewerDid: string,
  req: Request
): Promise<any> {
  const memberRows = await db
    .select()
    .from(chatMembers)
    .where(eq(chatMembers.convoId, convo.id))
    .orderBy(asc(chatMembers.id));

  const activeMemberRows =
    convo.kind === 'direct'
      ? memberRows
      : memberRows.filter((m) => m.status !== 'left');

  const viewerMembership = memberRows.find((m) => m.memberDid === viewerDid);
  const profileMap = await buildChatProfileMap(
    activeMemberRows.map((m) => m.memberDid),
    req
  );

  const members = activeMemberRows.slice(0, 10).map((m) => {
    const base = profileMap.get(m.memberDid)!;
    if (convo.kind === 'group') {
      return {
        ...base,
        kind: {
          $type: 'chat.bsky.actor.defs#groupConvoMember',
          role: m.role === 'owner' ? 'owner' : 'standard',
          ...(m.addedByDid && profileMap.get(m.addedByDid)
            ? { addedBy: profileMap.get(m.addedByDid) }
            : {}),
        },
      };
    }
    return {
      ...base,
      kind: { $type: 'chat.bsky.actor.defs#directConvoMember' },
    };
  });

  let lastMessage: any = undefined;
  if (convo.lastMessageId) {
    const [msg] = await db
      .select()
      .from(chatMessages)
      .where(eq(chatMessages.id, convo.lastMessageId))
      .limit(1);
    if (msg) {
      lastMessage = await buildMessageView(msg, viewerDid);
    }
  }

  let kindObj: any;
  if (convo.kind === 'group') {
    const lockStatus = convo.lockedPermanently
      ? 'locked-permanently'
      : convo.locked
        ? 'locked'
        : 'unlocked';
    const joinLink = buildJoinLinkView(convo);
    let joinRequestCount: number | undefined;
    let unreadJoinRequestCount: number | undefined;
    if (viewerMembership?.role === 'owner' || convo.creatorDid === viewerDid) {
      const pendingReqs = await db
        .select()
        .from(chatJoinRequests)
        .where(
          and(
            eq(chatJoinRequests.convoId, convo.id),
            eq(chatJoinRequests.status, 'pending')
          )
        );
      joinRequestCount = Math.min(21, pendingReqs.length);
      unreadJoinRequestCount = pendingReqs.filter((r) => !r.readByOwner).length;
    }

    kindObj = {
      $type: 'chat.bsky.convo.defs#groupConvo',
      createdAt: convo.createdAt.toISOString(),
      ...(joinLink ? { joinLink } : {}),
      ...(joinRequestCount !== undefined ? { joinRequestCount } : {}),
      ...(unreadJoinRequestCount !== undefined
        ? { unreadJoinRequestCount }
        : {}),
      lockStatus,
      lockStatusModerationOverride: false,
      memberCount: activeMemberRows.length,
      memberLimit: 50,
      name: convo.name || 'Group Chat',
    };
  } else {
    kindObj = {
      $type: 'chat.bsky.convo.defs#directConvo',
    };
  }

  return {
    $type: 'chat.bsky.convo.defs#convoView',
    id: convo.id,
    rev: convo.rev,
    members,
    ...(lastMessage ? { lastMessage } : {}),
    muted: viewerMembership?.muted ?? false,
    status: viewerMembership?.status === 'request' ? 'request' : 'accepted',
    unreadCount: viewerMembership?.unreadCount ?? 0,
    kind: kindObj,
  };
}

async function requireActiveMember(
  convoId: string,
  viewerDid: string,
  res: Response
): Promise<{
  convo: typeof chatConvos.$inferSelect;
  membership: typeof chatMembers.$inferSelect;
} | null> {
  const [convo] = await db
    .select()
    .from(chatConvos)
    .where(eq(chatConvos.id, convoId))
    .limit(1);
  if (!convo) {
    res
      .status(400)
      .json({ error: 'InvalidRequest', message: 'Convo not found' });
    return null;
  }

  const [membership] = await db
    .select()
    .from(chatMembers)
    .where(
      and(
        eq(chatMembers.convoId, convoId),
        eq(chatMembers.memberDid, viewerDid)
      )
    )
    .limit(1);

  if (!membership || membership.status === 'left') {
    res.status(400).json({
      error: 'InvalidRequest',
      message: 'User is not a member of this conversation',
    });
    return null;
  }

  return { convo, membership };
}

async function insertSystemMessage(
  convoId: string,
  senderDid: string,
  data: Record<string, unknown>
): Promise<{ msg: typeof chatMessages.$inferSelect; rev: string }> {
  const rev = nextChatTid();
  const msgId = nextChatTid();
  const [msg] = await db
    .insert(chatMessages)
    .values({
      id: msgId,
      convoId,
      rev,
      senderDid,
      text: '',
      systemData: data,
    })
    .returning();
  await db
    .update(chatConvos)
    .set({ rev, lastMessageId: msg.id, updatedAt: new Date() })
    .where(eq(chatConvos.id, convoId));
  return { msg, rev };
}

// ============================================================================
// 1. chat.bsky.actor.* (3 endpoints)
// ============================================================================

export async function getActorStatus(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;
    const st = await getOrCreateActorChatState(userDid);
    res.json({
      chatDisabled: st.chatDisabled,
      canCreateGroups: !st.chatDisabled,
      groupMemberLimit: 50,
    });
  } catch (error) {
    handleError(res, error, 'chat.actor.getStatus');
  }
}

export async function deleteChatAccount(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;
    await getOrCreateActorChatState(userDid);
    await db
      .update(chatActorState)
      .set({ deleted: true, updatedAt: new Date() })
      .where(eq(chatActorState.did, userDid));

    const memberships = await db
      .select()
      .from(chatMembers)
      .where(eq(chatMembers.memberDid, userDid));
    for (const m of memberships) {
      await db
        .update(chatMembers)
        .set({ status: 'left', unreadCount: 0 })
        .where(eq(chatMembers.id, m.id));
    }

    res.json({});
  } catch (error) {
    handleError(res, error, 'chat.actor.deleteAccount');
  }
}

export async function exportChatAccountData(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const memberships = await db
      .select()
      .from(chatMembers)
      .where(eq(chatMembers.memberDid, userDid));
    const convoIds = memberships.map((m) => m.convoId);
    const lines: string[] = [];

    if (convoIds.length > 0) {
      const convos = await db
        .select()
        .from(chatConvos)
        .where(inArray(chatConvos.id, convoIds));
      for (const c of convos) {
        lines.push(
          JSON.stringify({
            $type: 'chat.bsky.convo.defs#convoView',
            id: c.id,
            rev: c.rev,
            kind: c.kind,
            createdAt: c.createdAt.toISOString(),
          })
        );
      }

      const msgs = await db
        .select()
        .from(chatMessages)
        .where(eq(chatMessages.senderDid, userDid))
        .orderBy(asc(chatMessages.sentAt));
      for (const msg of msgs) {
        lines.push(
          JSON.stringify({
            $type: 'chat.bsky.convo.defs#messageView',
            id: msg.id,
            convoId: msg.convoId,
            rev: msg.rev,
            text: msg.text,
            sender: { did: msg.senderDid },
            sentAt: msg.sentAt.toISOString(),
          })
        );
      }
    }

    res.setHeader('Content-Type', 'application/jsonl');
    res.send(lines.join('\n') + (lines.length > 0 ? '\n' : ''));
  } catch (error) {
    handleError(res, error, 'chat.actor.exportAccountData');
  }
}

// ============================================================================
// 2. chat.bsky.convo.* (22 endpoints)
// ============================================================================

async function findExistingDirectConvo(
  didA: string,
  didB: string
): Promise<typeof chatConvos.$inferSelect | null> {
  const rowsA = await db
    .select()
    .from(chatMembers)
    .where(eq(chatMembers.memberDid, didA));
  if (rowsA.length === 0) return null;

  const candidateIds = rowsA.map((r) => r.convoId);
  const directConvos = await db
    .select()
    .from(chatConvos)
    .where(
      and(inArray(chatConvos.id, candidateIds), eq(chatConvos.kind, 'direct'))
    );

  for (const convo of directConvos) {
    const members = await db
      .select()
      .from(chatMembers)
      .where(eq(chatMembers.convoId, convo.id));
    const memberSet = new Set(members.map((m) => m.memberDid));
    if (didA === didB && memberSet.size === 1 && memberSet.has(didA)) {
      return convo;
    }
    if (
      didA !== didB &&
      memberSet.size === 2 &&
      memberSet.has(didA) &&
      memberSet.has(didB)
    ) {
      return convo;
    }
  }
  return null;
}

export async function getConvoAvailability(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;

    const rawMembers = asStringArray(req.query.members);
    const memberSet = new Set([viewerDid, ...rawMembers]);
    if (memberSet.size === 0 || memberSet.size > 10) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'members must include between 1 and 10 DIDs',
      });
      return;
    }

    const otherDid = [...memberSet].find((d) => d !== viewerDid) || viewerDid;
    const check = await canActorChatWith(viewerDid, otherDid);
    const existing = await findExistingDirectConvo(viewerDid, otherDid);

    res.json({
      canChat: check.allowed,
      ...(existing
        ? { convo: await buildConvoView(existing, viewerDid, req) }
        : {}),
    });
  } catch (error) {
    handleError(res, error, 'chat.convo.getConvoAvailability');
  }
}

export async function getConvoForMembers(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;

    const rawMembers = asStringArray(req.query.members);
    const memberSet = new Set([viewerDid, ...rawMembers]);
    if (memberSet.size === 0 || memberSet.size > 2) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Direct convos support 1 or 2 members',
      });
      return;
    }

    const otherDid = [...memberSet].find((d) => d !== viewerDid) || viewerDid;
    let convo = await findExistingDirectConvo(viewerDid, otherDid);

    if (!convo) {
      const check = await canActorChatWith(viewerDid, otherDid);
      if (!check.allowed) {
        res.status(400).json({
          error: 'InvalidRequest',
          message: check.reason || 'Cannot initiate chat with recipient',
        });
        return;
      }

      const convoId = nextChatTid();
      const rev = nextChatTid();
      const [created] = await db
        .insert(chatConvos)
        .values({
          id: convoId,
          rev,
          kind: 'direct',
          creatorDid: viewerDid,
        })
        .returning();
      convo = created;

      await db.insert(chatMembers).values({
        convoId,
        memberDid: viewerDid,
        status: 'accepted',
        role: 'standard',
      });
      await emitChatLog(
        convoId,
        rev,
        viewerDid,
        'chat.bsky.convo.defs#logBeginConvo',
        {}
      );

      if (otherDid !== viewerDid) {
        const recipientFollowsSender = await doesActorFollow(
          otherDid,
          viewerDid
        );
        await db.insert(chatMembers).values({
          convoId,
          memberDid: otherDid,
          status: recipientFollowsSender ? 'accepted' : 'request',
          role: 'standard',
        });
        await emitChatLog(
          convoId,
          rev,
          otherDid,
          'chat.bsky.convo.defs#logBeginConvo',
          {}
        );
      }
    } else {
      // Re-join if viewer previously left
      await db
        .update(chatMembers)
        .set({ status: 'accepted' })
        .where(
          and(
            eq(chatMembers.convoId, convo.id),
            eq(chatMembers.memberDid, viewerDid),
            eq(chatMembers.status, 'left')
          )
        );
    }

    res.json({
      convo: await buildConvoView(convo, viewerDid, req),
    });
  } catch (error) {
    handleError(res, error, 'chat.convo.getConvoForMembers');
  }
}

export async function getConvo(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.query.convoId || '');
    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    res.json({
      convo: await buildConvoView(ctx.convo, viewerDid, req),
    });
  } catch (error) {
    handleError(res, error, 'chat.convo.getConvo');
  }
}

export async function getConvoMembers(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.query.convoId || '');
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const offset = req.query.cursor ? Number(req.query.cursor) || 0 : 0;

    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    const rows = await db
      .select()
      .from(chatMembers)
      .where(
        and(eq(chatMembers.convoId, convoId), ne(chatMembers.status, 'left'))
      )
      .orderBy(asc(chatMembers.id))
      .limit(limit + 1)
      .offset(offset);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const profileMap = await buildChatProfileMap(
      page.map((m) => m.memberDid),
      req
    );

    const members = page.map((m) => {
      const base = profileMap.get(m.memberDid)!;
      if (ctx.convo.kind === 'group') {
        return {
          ...base,
          kind: {
            $type: 'chat.bsky.actor.defs#groupConvoMember',
            role: m.role === 'owner' ? 'owner' : 'standard',
          },
        };
      }
      return {
        ...base,
        kind: { $type: 'chat.bsky.actor.defs#directConvoMember' },
      };
    });

    res.json({
      members,
      ...(hasMore ? { cursor: String(offset + limit) } : {}),
    });
  } catch (error) {
    handleError(res, error, 'chat.convo.getConvoMembers');
  }
}

export async function listConvos(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const readState =
      typeof req.query.readState === 'string' ? req.query.readState : undefined;
    const statusFilter =
      typeof req.query.status === 'string' ? req.query.status : undefined;
    const kindFilter =
      typeof req.query.kind === 'string' ? req.query.kind : undefined;
    const cursor =
      typeof req.query.cursor === 'string' ? req.query.cursor : undefined;

    const memberships = await db
      .select()
      .from(chatMembers)
      .where(
        and(
          eq(chatMembers.memberDid, viewerDid),
          ne(chatMembers.status, 'left')
        )
      );

    const filteredMemberships = memberships.filter((m) => {
      if (statusFilter && m.status !== statusFilter) return false;
      if (readState === 'unread' && m.unreadCount <= 0) return false;
      return true;
    });

    if (filteredMemberships.length === 0) {
      res.json({ convos: [] });
      return;
    }

    const convoIds = filteredMemberships.map((m) => m.convoId);
    let convoRows = await db
      .select()
      .from(chatConvos)
      .where(inArray(chatConvos.id, convoIds))
      .orderBy(desc(chatConvos.rev));

    if (kindFilter) {
      convoRows = convoRows.filter((c) => c.kind === kindFilter);
    }
    if (cursor) {
      convoRows = convoRows.filter((c) => c.rev < cursor);
    }

    const hasMore = convoRows.length > limit;
    const page = hasMore ? convoRows.slice(0, limit) : convoRows;
    const convos = await Promise.all(
      page.map((c) => buildConvoView(c, viewerDid, req))
    );

    res.json({
      convos,
      ...(hasMore && page.length > 0
        ? { cursor: page[page.length - 1].rev }
        : {}),
    });
  } catch (error) {
    handleError(res, error, 'chat.convo.listConvos');
  }
}

export async function listConvoRequests(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);

    const reqMemberships = await db
      .select()
      .from(chatMembers)
      .where(
        and(
          eq(chatMembers.memberDid, viewerDid),
          eq(chatMembers.status, 'request')
        )
      )
      .limit(limit);

    const requests: any[] = [];
    if (reqMemberships.length > 0) {
      const convoRows = await db
        .select()
        .from(chatConvos)
        .where(
          inArray(
            chatConvos.id,
            reqMemberships.map((m) => m.convoId)
          )
        );
      for (const c of convoRows) {
        requests.push(await buildConvoView(c, viewerDid, req));
      }
    }

    // Also include outgoing pending group join requests as joinRequestConvoView
    const outgoingJoinReqs = await db
      .select()
      .from(chatJoinRequests)
      .where(
        and(
          eq(chatJoinRequests.requesterDid, viewerDid),
          eq(chatJoinRequests.status, 'pending')
        )
      )
      .limit(limit);

    for (const jr of outgoingJoinReqs) {
      const [groupConvo] = await db
        .select()
        .from(chatConvos)
        .where(eq(chatConvos.id, jr.convoId))
        .limit(1);
      if (groupConvo) {
        const profileMap = await buildChatProfileMap(
          [groupConvo.creatorDid],
          req
        );
        const memberRows = await db
          .select()
          .from(chatMembers)
          .where(
            and(
              eq(chatMembers.convoId, groupConvo.id),
              ne(chatMembers.status, 'left')
            )
          );
        requests.push({
          $type: 'chat.bsky.group.defs#joinRequestConvoView',
          convoId: groupConvo.id,
          name: groupConvo.name || 'Group Chat',
          owner: profileMap.get(groupConvo.creatorDid),
          memberCount: memberRows.length,
          memberLimit: 50,
          viewer: {
            requestedAt: jr.createdAt.toISOString(),
          },
        });
      }
    }

    res.json({ requests: requests.slice(0, limit) });
  } catch (error) {
    handleError(res, error, 'chat.convo.listConvoRequests');
  }
}

export async function acceptConvo(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    if (ctx.membership.status === 'accepted') {
      res.json({});
      return;
    }

    const rev = nextChatTid();
    await db
      .update(chatMembers)
      .set({ status: 'accepted' })
      .where(eq(chatMembers.id, ctx.membership.id));
    await db
      .update(chatConvos)
      .set({ rev, updatedAt: new Date() })
      .where(eq(chatConvos.id, convoId));
    await emitChatLog(
      convoId,
      rev,
      viewerDid,
      'chat.bsky.convo.defs#logAcceptConvo',
      {}
    );

    res.json({ rev });
  } catch (error) {
    handleError(res, error, 'chat.convo.acceptConvo');
  }
}

export async function leaveConvo(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    const rev = nextChatTid();
    await db
      .update(chatMembers)
      .set({ status: 'left', unreadCount: 0 })
      .where(eq(chatMembers.id, ctx.membership.id));
    await db
      .update(chatConvos)
      .set({ rev, updatedAt: new Date() })
      .where(eq(chatConvos.id, convoId));
    await emitChatLog(
      convoId,
      rev,
      viewerDid,
      'chat.bsky.convo.defs#logLeaveConvo',
      {}
    );

    if (ctx.convo.kind === 'group') {
      await insertSystemMessage(convoId, viewerDid, {
        $type: 'chat.bsky.convo.defs#systemMessageDataMemberLeave',
        member: { did: viewerDid },
      });
    }

    res.json({ convoId, rev });
  } catch (error) {
    handleError(res, error, 'chat.convo.leaveConvo');
  }
}

export async function muteConvo(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    const rev = nextChatTid();
    await db
      .update(chatMembers)
      .set({ muted: true })
      .where(eq(chatMembers.id, ctx.membership.id));
    await emitChatLog(
      convoId,
      rev,
      viewerDid,
      'chat.bsky.convo.defs#logMuteConvo',
      {}
    );

    res.json({ convo: await buildConvoView(ctx.convo, viewerDid, req) });
  } catch (error) {
    handleError(res, error, 'chat.convo.muteConvo');
  }
}

export async function unmuteConvo(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    const rev = nextChatTid();
    await db
      .update(chatMembers)
      .set({ muted: false })
      .where(eq(chatMembers.id, ctx.membership.id));
    await emitChatLog(
      convoId,
      rev,
      viewerDid,
      'chat.bsky.convo.defs#logUnmuteConvo',
      {}
    );

    res.json({ convo: await buildConvoView(ctx.convo, viewerDid, req) });
  } catch (error) {
    handleError(res, error, 'chat.convo.unmuteConvo');
  }
}

export async function lockConvo(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    if (ctx.convo.kind !== 'group' || ctx.membership.role !== 'owner') {
      res.status(403).json({
        error: 'Forbidden',
        message: 'Only the group owner can lock a group conversation',
      });
      return;
    }

    const { msg, rev } = await insertSystemMessage(convoId, viewerDid, {
      $type: 'chat.bsky.convo.defs#systemMessageDataLockConvo',
      lockedBy: { did: viewerDid },
    });
    const [updated] = await db
      .update(chatConvos)
      .set({ locked: true, rev, updatedAt: new Date() })
      .where(eq(chatConvos.id, convoId))
      .returning();

    const profileMap = await buildChatProfileMap([viewerDid], req);
    await emitChatLog(convoId, rev, null, 'chat.bsky.convo.defs#logLockConvo', {
      message: await buildMessageView(msg, viewerDid),
      relatedProfiles: [profileMap.get(viewerDid)],
    });

    res.json({ convo: await buildConvoView(updated, viewerDid, req) });
  } catch (error) {
    handleError(res, error, 'chat.convo.lockConvo');
  }
}

export async function unlockConvo(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    if (
      ctx.convo.kind !== 'group' ||
      ctx.membership.role !== 'owner' ||
      ctx.convo.lockedPermanently
    ) {
      res.status(403).json({
        error: 'Forbidden',
        message: 'Cannot unlock this group conversation',
      });
      return;
    }

    const { msg, rev } = await insertSystemMessage(convoId, viewerDid, {
      $type: 'chat.bsky.convo.defs#systemMessageDataUnlockConvo',
      unlockedBy: { did: viewerDid },
    });
    const [updated] = await db
      .update(chatConvos)
      .set({ locked: false, rev, updatedAt: new Date() })
      .where(eq(chatConvos.id, convoId))
      .returning();

    const profileMap = await buildChatProfileMap([viewerDid], req);
    await emitChatLog(
      convoId,
      rev,
      null,
      'chat.bsky.convo.defs#logUnlockConvo',
      {
        message: await buildMessageView(msg, viewerDid),
        relatedProfiles: [profileMap.get(viewerDid)],
      }
    );

    res.json({ convo: await buildConvoView(updated, viewerDid, req) });
  } catch (error) {
    handleError(res, error, 'chat.convo.unlockConvo');
  }
}

async function sendSingleMessageInternal(
  convoId: string,
  senderDid: string,
  messageInput: {
    text?: string;
    facets?: unknown[];
    embed?: unknown;
    replyTo?: { messageId?: string };
  },
  req: Request
): Promise<any> {
  const [convo] = await db
    .select()
    .from(chatConvos)
    .where(eq(chatConvos.id, convoId))
    .limit(1);
  if (!convo) {
    throw new Error('Convo not found');
  }
  if (convo.locked || convo.lockedPermanently) {
    throw new Error('Conversation is locked');
  }

  const senderState = await getOrCreateActorChatState(senderDid);
  if (senderState.chatDisabled) {
    throw new Error('Chat is disabled for this account');
  }

  const members = await db
    .select()
    .from(chatMembers)
    .where(eq(chatMembers.convoId, convoId));
  const senderMember = members.find((m) => m.memberDid === senderDid);
  if (!senderMember || senderMember.status === 'left') {
    throw new Error('User is not a member of this conversation');
  }

  if (convo.kind === 'direct') {
    const other = members.find((m) => m.memberDid !== senderDid);
    if (other) {
      const check = await canActorChatWith(senderDid, other.memberDid);
      if (!check.allowed) {
        throw new Error(check.reason || 'Cannot message recipient');
      }
    }
  }

  const msgId = nextChatTid();
  const rev = nextChatTid();
  const text = typeof messageInput.text === 'string' ? messageInput.text : '';

  const [inserted] = await db
    .insert(chatMessages)
    .values({
      id: msgId,
      convoId,
      rev,
      senderDid,
      text,
      facets: Array.isArray(messageInput.facets) ? messageInput.facets : null,
      embed: (messageInput.embed as Record<string, unknown>) || null,
      replyToId: messageInput.replyTo?.messageId || null,
    })
    .returning();

  await db
    .update(chatConvos)
    .set({ rev, lastMessageId: msgId, updatedAt: new Date() })
    .where(eq(chatConvos.id, convoId));

  // Auto-accept convo for sender, increment unread count for other active members
  for (const m of members) {
    if (m.memberDid === senderDid) {
      await db
        .update(chatMembers)
        .set({ status: 'accepted', lastReadRev: rev, unreadCount: 0 })
        .where(eq(chatMembers.id, m.id));
    } else if (m.status !== 'left') {
      await db
        .update(chatMembers)
        .set({ unreadCount: m.unreadCount + 1 })
        .where(eq(chatMembers.id, m.id));
    }
  }

  const view = await buildMessageView(inserted, senderDid);
  const profileMap = await buildChatProfileMap([senderDid], req);
  await emitChatLog(
    convoId,
    rev,
    null,
    'chat.bsky.convo.defs#logCreateMessage',
    {
      message: view,
      relatedProfiles: [profileMap.get(senderDid)],
    }
  );

  chatModEventsEmitter.emit('modEvent', {
    $type: 'chat.bsky.moderation.subscribeModEvents#eventConvoFirstMessage',
    convoId,
    messageId: msgId,
    rev,
    user: senderDid,
    recipients: members
      .filter((m) => m.memberDid !== senderDid)
      .map((m) => m.memberDid),
    createdAt: inserted.sentAt.toISOString(),
  });

  return view;
}

export async function sendMessage(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const message = req.body?.message;
    if (!convoId || !message || typeof message.text !== 'string') {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'convoId and message.text are required',
      });
      return;
    }

    try {
      const view = await sendSingleMessageInternal(
        convoId,
        viewerDid,
        message,
        req
      );
      res.json(view);
    } catch (msgErr) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: msgErr instanceof Error ? msgErr.message : String(msgErr),
      });
    }
  } catch (error) {
    handleError(res, error, 'chat.convo.sendMessage');
  }
}

export async function sendMessageBatch(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    if (rawItems.length === 0 || rawItems.length > 100) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'items must contain between 1 and 100 entries',
      });
      return;
    }

    const items = [];
    for (const entry of rawItems) {
      const view = await sendSingleMessageInternal(
        String(entry.convoId || ''),
        viewerDid,
        entry.message || {},
        req
      );
      items.push(view);
    }
    res.json({ items });
  } catch (error) {
    handleError(res, error, 'chat.convo.sendMessageBatch');
  }
}

export async function getMessages(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.query.convoId || '');
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const cursor =
      typeof req.query.cursor === 'string' ? req.query.cursor : undefined;

    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    const conditions = [eq(chatMessages.convoId, convoId)];
    if (cursor) {
      conditions.push(lt(chatMessages.id, cursor));
    }

    const rows = await db
      .select()
      .from(chatMessages)
      .where(and(...conditions))
      .orderBy(desc(chatMessages.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const messages = await Promise.all(
      page.map((m) => buildMessageView(m, viewerDid))
    );
    const senderDids = [...new Set(page.map((m) => m.senderDid))];
    const profileMap = await buildChatProfileMap(senderDids, req);

    res.json({
      messages,
      relatedProfiles: [...profileMap.values()],
      ...(hasMore && page.length > 0
        ? { cursor: page[page.length - 1].id }
        : {}),
    });
  } catch (error) {
    handleError(res, error, 'chat.convo.getMessages');
  }
}

export async function deleteMessageForSelf(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const messageId = String(req.body?.messageId || '');

    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    const [msg] = await db
      .select()
      .from(chatMessages)
      .where(
        and(eq(chatMessages.id, messageId), eq(chatMessages.convoId, convoId))
      )
      .limit(1);
    if (!msg) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Message not found in conversation',
      });
      return;
    }

    const rev = nextChatTid();
    const deletedList = Array.from(
      new Set([...(msg.deletedForDids || []), viewerDid])
    );
    await db
      .update(chatMessages)
      .set({ deletedForDids: deletedList, rev })
      .where(eq(chatMessages.id, messageId));

    const deletedView = {
      $type: 'chat.bsky.convo.defs#deletedMessageView',
      id: msg.id,
      rev,
      sender: { did: msg.senderDid },
      sentAt: msg.sentAt.toISOString(),
    };

    await emitChatLog(
      convoId,
      rev,
      viewerDid,
      'chat.bsky.convo.defs#logDeleteMessage',
      { message: deletedView }
    );

    res.json(deletedView);
  } catch (error) {
    handleError(res, error, 'chat.convo.deleteMessageForSelf');
  }
}

export async function addReaction(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const messageId = String(req.body?.messageId || '');
    const value = String(req.body?.value || '').trim();

    if (!convoId || !messageId || !value) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'convoId, messageId, and value are required',
      });
      return;
    }

    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    const [msg] = await db
      .select()
      .from(chatMessages)
      .where(
        and(eq(chatMessages.id, messageId), eq(chatMessages.convoId, convoId))
      )
      .limit(1);
    if (!msg) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Message not found',
      });
      return;
    }

    const createdAt = new Date();
    await db
      .insert(chatReactions)
      .values({
        convoId,
        messageId,
        senderDid: viewerDid,
        value,
        createdAt,
      })
      .onConflictDoNothing();

    const rev = nextChatTid();
    const [updatedMsg] = await db
      .update(chatMessages)
      .set({ rev })
      .where(eq(chatMessages.id, messageId))
      .returning();
    await db
      .update(chatConvos)
      .set({ rev, updatedAt: new Date() })
      .where(eq(chatConvos.id, convoId));

    const view = await buildMessageView(updatedMsg, viewerDid);
    const reactionView = {
      $type: 'chat.bsky.convo.defs#reactionView',
      value,
      sender: { did: viewerDid },
      createdAt: createdAt.toISOString(),
    };
    const profileMap = await buildChatProfileMap(
      [viewerDid, msg.senderDid],
      req
    );
    await emitChatLog(
      convoId,
      rev,
      null,
      'chat.bsky.convo.defs#logAddReaction',
      {
        message: view,
        reaction: reactionView,
        relatedProfiles: [...profileMap.values()],
      }
    );

    res.json({ message: view });
  } catch (error) {
    handleError(res, error, 'chat.convo.addReaction');
  }
}

export async function removeReaction(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const messageId = String(req.body?.messageId || '');
    const value = String(req.body?.value || '').trim();

    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    const [msg] = await db
      .select()
      .from(chatMessages)
      .where(
        and(eq(chatMessages.id, messageId), eq(chatMessages.convoId, convoId))
      )
      .limit(1);
    if (!msg) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Message not found',
      });
      return;
    }

    await db
      .delete(chatReactions)
      .where(
        and(
          eq(chatReactions.messageId, messageId),
          eq(chatReactions.senderDid, viewerDid),
          eq(chatReactions.value, value)
        )
      );

    const rev = nextChatTid();
    const [updatedMsg] = await db
      .update(chatMessages)
      .set({ rev })
      .where(eq(chatMessages.id, messageId))
      .returning();

    const view = await buildMessageView(updatedMsg, viewerDid);
    const reactionView = {
      $type: 'chat.bsky.convo.defs#reactionView',
      value,
      sender: { did: viewerDid },
      createdAt: new Date().toISOString(),
    };
    const profileMap = await buildChatProfileMap(
      [viewerDid, msg.senderDid],
      req
    );
    await emitChatLog(
      convoId,
      rev,
      null,
      'chat.bsky.convo.defs#logRemoveReaction',
      {
        message: view,
        reaction: reactionView,
        relatedProfiles: [...profileMap.values()],
      }
    );

    res.json({ message: view });
  } catch (error) {
    handleError(res, error, 'chat.convo.removeReaction');
  }
}

export async function updateRead(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const messageId =
      typeof req.body?.messageId === 'string' ? req.body.messageId : undefined;

    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    const rev = nextChatTid();
    await db
      .update(chatMembers)
      .set({ unreadCount: 0, lastReadRev: rev })
      .where(eq(chatMembers.id, ctx.membership.id));

    const targetMsgId = messageId || ctx.convo.lastMessageId;
    if (targetMsgId) {
      const [msg] = await db
        .select()
        .from(chatMessages)
        .where(eq(chatMessages.id, targetMsgId))
        .limit(1);
      if (msg) {
        await emitChatLog(
          convoId,
          rev,
          viewerDid,
          'chat.bsky.convo.defs#logReadConvo',
          { message: await buildMessageView(msg, viewerDid) }
        );
      }
    }

    res.json({ convo: await buildConvoView(ctx.convo, viewerDid, req) });
  } catch (error) {
    handleError(res, error, 'chat.convo.updateRead');
  }
}

export async function updateAllRead(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const statusFilter =
      typeof req.body?.status === 'string' ? req.body.status : undefined;

    const memberships = await db
      .select()
      .from(chatMembers)
      .where(
        and(
          eq(chatMembers.memberDid, viewerDid),
          ne(chatMembers.status, 'left')
        )
      );

    let updatedCount = 0;
    const rev = nextChatTid();
    for (const m of memberships) {
      if (statusFilter && m.status !== statusFilter) continue;
      if (m.unreadCount > 0) {
        await db
          .update(chatMembers)
          .set({ unreadCount: 0, lastReadRev: rev })
          .where(eq(chatMembers.id, m.id));
        updatedCount++;
      }
    }

    res.json({ updatedCount });
  } catch (error) {
    handleError(res, error, 'chat.convo.updateAllRead');
  }
}

export async function getUnreadCounts(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const includeGroups =
      req.query.includeGroupChats === 'true' ||
      req.query.includeGroupChats === undefined;

    const memberships = await db
      .select()
      .from(chatMembers)
      .where(
        and(
          eq(chatMembers.memberDid, viewerDid),
          ne(chatMembers.status, 'left')
        )
      );

    let allowedConvoIds: Set<string> | null = null;
    if (!includeGroups && memberships.length > 0) {
      const convos = await db
        .select()
        .from(chatConvos)
        .where(
          and(
            inArray(
              chatConvos.id,
              memberships.map((m) => m.convoId)
            ),
            eq(chatConvos.kind, 'direct')
          )
        );
      allowedConvoIds = new Set(convos.map((c) => c.id));
    }

    let unreadAcceptedConvos = 0;
    let unreadRequestConvos = 0;
    for (const m of memberships) {
      if (allowedConvoIds && !allowedConvoIds.has(m.convoId)) continue;
      if (m.unreadCount > 0) {
        if (m.status === 'request') unreadRequestConvos++;
        else unreadAcceptedConvos++;
      }
    }

    res.json({
      unreadAcceptedConvos,
      unreadRequestConvos,
    });
  } catch (error) {
    handleError(res, error, 'chat.convo.getUnreadCounts');
  }
}

export async function getLog(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const cursor =
      typeof req.query.cursor === 'string' && req.query.cursor.trim()
        ? req.query.cursor.trim()
        : undefined;

    const memberships = await db
      .select()
      .from(chatMembers)
      .where(eq(chatMembers.memberDid, viewerDid));
    const convoIds = memberships.map((m) => m.convoId);

    if (convoIds.length === 0) {
      res.json({ logs: [] });
      return;
    }

    const conditions = [inArray(chatEvents.convoId, convoIds)];
    if (cursor) {
      conditions.push(gt(chatEvents.rev, cursor));
    }

    const rows = await db
      .select()
      .from(chatEvents)
      .where(and(...conditions))
      .orderBy(asc(chatEvents.id))
      .limit(100);

    const visible = rows.filter(
      (r) => !r.targetDid || r.targetDid === viewerDid
    );
    const logs = visible.map((r) => r.payload);
    const nextCursor =
      visible.length > 0 ? visible[visible.length - 1].rev : cursor;

    res.json({
      logs,
      ...(nextCursor ? { cursor: nextCursor } : {}),
    });
  } catch (error) {
    handleError(res, error, 'chat.convo.getLog');
  }
}

// ============================================================================
// 3. chat.bsky.group.* (16 endpoints)
// ============================================================================

export async function createGroup(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const name = String(req.body?.name || '').trim();
    const rawMembers: string[] = asStringArray(req.body?.members);

    if (!name) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Group name is required',
      });
      return;
    }

    const st = await getOrCreateActorChatState(viewerDid);
    if (st.chatDisabled) {
      res.status(403).json({
        error: 'Forbidden',
        message: 'Chat is disabled for this account',
      });
      return;
    }

    const convoId = nextChatTid();
    const rev = nextChatTid();
    const [convo] = await db
      .insert(chatConvos)
      .values({
        id: convoId,
        rev,
        kind: 'group',
        name,
        creatorDid: viewerDid,
      })
      .returning();

    await db.insert(chatMembers).values({
      convoId,
      memberDid: viewerDid,
      status: 'accepted',
      role: 'owner',
    });
    await emitChatLog(
      convoId,
      rev,
      viewerDid,
      'chat.bsky.convo.defs#logBeginConvo',
      {}
    );

    const uniqueOthers = [...new Set(rawMembers)].filter(
      (d: string) => d !== viewerDid
    );
    for (const memberDid of uniqueOthers.slice(0, 49)) {
      const check = await canActorChatWith(viewerDid, memberDid);
      if (!check.allowed) continue;
      const followsOwner = await doesActorFollow(memberDid, viewerDid);
      await db.insert(chatMembers).values({
        convoId,
        memberDid,
        status: followsOwner ? 'accepted' : 'request',
        role: 'standard',
        addedByDid: viewerDid,
      });
      await emitChatLog(
        convoId,
        rev,
        memberDid,
        'chat.bsky.convo.defs#logBeginConvo',
        {}
      );
    }

    res.json({ convo: await buildConvoView(convo, viewerDid, req) });
  } catch (error) {
    handleError(res, error, 'chat.group.createGroup');
  }
}

export async function editGroup(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const name = String(req.body?.name || '').trim();
    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    if (ctx.convo.kind !== 'group' || ctx.membership.role !== 'owner') {
      res.status(403).json({
        error: 'Forbidden',
        message: 'Only the group owner can edit the group',
      });
      return;
    }

    const oldName = ctx.convo.name || undefined;
    const { msg, rev } = await insertSystemMessage(convoId, viewerDid, {
      $type: 'chat.bsky.convo.defs#systemMessageDataEditGroup',
      ...(oldName ? { oldName } : {}),
      newName: name,
    });
    const [updated] = await db
      .update(chatConvos)
      .set({ name, rev, updatedAt: new Date() })
      .where(eq(chatConvos.id, convoId))
      .returning();

    await emitChatLog(convoId, rev, null, 'chat.bsky.convo.defs#logEditGroup', {
      message: await buildMessageView(msg, viewerDid),
    });

    res.json({ convo: await buildConvoView(updated, viewerDid, req) });
  } catch (error) {
    handleError(res, error, 'chat.group.editGroup');
  }
}

export async function addGroupMembers(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const membersToAdd = asStringArray(req.body?.members);

    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;
    if (ctx.convo.kind !== 'group' || ctx.membership.role !== 'owner') {
      res.status(403).json({
        error: 'Forbidden',
        message: 'Only the group owner can add members',
      });
      return;
    }

    const addedDids: string[] = [];
    for (const did of membersToAdd) {
      if (did === viewerDid) continue;
      const check = await canActorChatWith(viewerDid, did);
      if (!check.allowed) continue;

      const followsOwner = await doesActorFollow(did, viewerDid);
      await db
        .insert(chatMembers)
        .values({
          convoId,
          memberDid: did,
          status: followsOwner ? 'accepted' : 'request',
          role: 'standard',
          addedByDid: viewerDid,
        })
        .onConflictDoUpdate({
          target: [chatMembers.convoId, chatMembers.memberDid],
          set: {
            status: followsOwner ? 'accepted' : 'request',
            addedByDid: viewerDid,
          },
        });
      addedDids.push(did);

      const { msg, rev } = await insertSystemMessage(convoId, viewerDid, {
        $type: 'chat.bsky.convo.defs#systemMessageDataAddMember',
        member: { did },
        role: 'standard',
        addedBy: { did: viewerDid },
      });
      const profileMap = await buildChatProfileMap([did, viewerDid], req);
      await emitChatLog(
        convoId,
        rev,
        did,
        'chat.bsky.convo.defs#logBeginConvo',
        {}
      );
      await emitChatLog(
        convoId,
        rev,
        null,
        'chat.bsky.convo.defs#logAddMember',
        {
          message: await buildMessageView(msg, viewerDid),
          relatedProfiles: [...profileMap.values()],
        }
      );
    }

    const [freshConvo] = await db
      .select()
      .from(chatConvos)
      .where(eq(chatConvos.id, convoId))
      .limit(1);
    const addedProfileMap = await buildChatProfileMap(addedDids, req);

    res.json({
      convo: await buildConvoView(freshConvo!, viewerDid, req),
      addedMembers: addedDids
        .map((d) => addedProfileMap.get(d))
        .filter(Boolean),
    });
  } catch (error) {
    handleError(res, error, 'chat.group.addMembers');
  }
}

export async function removeGroupMembers(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const membersToRemove = asStringArray(req.body?.members);

    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;
    if (ctx.convo.kind !== 'group' || ctx.membership.role !== 'owner') {
      res.status(403).json({
        error: 'Forbidden',
        message: 'Only the group owner can remove members',
      });
      return;
    }

    for (const did of membersToRemove) {
      if (did === viewerDid) continue;
      await db
        .update(chatMembers)
        .set({ status: 'left', unreadCount: 0 })
        .where(
          and(eq(chatMembers.convoId, convoId), eq(chatMembers.memberDid, did))
        );
      const { msg, rev } = await insertSystemMessage(convoId, viewerDid, {
        $type: 'chat.bsky.convo.defs#systemMessageDataRemoveMember',
        member: { did },
        removedBy: { did: viewerDid },
      });
      const profileMap = await buildChatProfileMap([did, viewerDid], req);
      await emitChatLog(
        convoId,
        rev,
        did,
        'chat.bsky.convo.defs#logLeaveConvo',
        {}
      );
      await emitChatLog(
        convoId,
        rev,
        null,
        'chat.bsky.convo.defs#logRemoveMember',
        {
          message: await buildMessageView(msg, viewerDid),
          relatedProfiles: [...profileMap.values()],
        }
      );
    }

    const [freshConvo] = await db
      .select()
      .from(chatConvos)
      .where(eq(chatConvos.id, convoId))
      .limit(1);
    res.json({ convo: await buildConvoView(freshConvo!, viewerDid, req) });
  } catch (error) {
    handleError(res, error, 'chat.group.removeMembers');
  }
}

export async function createJoinLink(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const requireApproval = Boolean(req.body?.requireApproval);
    const joinRule =
      req.body?.joinRule === 'followedByOwner' ? 'followedByOwner' : 'anyone';

    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;
    if (ctx.convo.kind !== 'group' || ctx.membership.role !== 'owner') {
      res.status(403).json({
        error: 'Forbidden',
        message: 'Only the group owner can create a join link',
      });
      return;
    }

    const code =
      ctx.convo.joinLinkCode || randomBytes(12).toString('base64url');
    const now = new Date();
    const { msg, rev } = await insertSystemMessage(convoId, viewerDid, {
      $type: 'chat.bsky.convo.defs#systemMessageDataCreateJoinLink',
    });

    const [updated] = await db
      .update(chatConvos)
      .set({
        joinLinkCode: code,
        joinLinkEnabled: true,
        joinLinkRequireApproval: requireApproval,
        joinLinkRule: joinRule,
        joinLinkCreatedAt: now,
        rev,
        updatedAt: now,
      })
      .where(eq(chatConvos.id, convoId))
      .returning();

    await emitChatLog(
      convoId,
      rev,
      null,
      'chat.bsky.convo.defs#logCreateJoinLink',
      { message: await buildMessageView(msg, viewerDid) }
    );

    res.json({ joinLink: buildJoinLinkView(updated)! });
  } catch (error) {
    handleError(res, error, 'chat.group.createJoinLink');
  }
}

export async function editJoinLink(req: Request, res: Response): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;
    if (
      ctx.convo.kind !== 'group' ||
      ctx.membership.role !== 'owner' ||
      !ctx.convo.joinLinkCode
    ) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Group join link does not exist or caller is not owner',
      });
      return;
    }

    const requireApproval =
      req.body?.requireApproval !== undefined
        ? Boolean(req.body.requireApproval)
        : ctx.convo.joinLinkRequireApproval;
    const joinRule =
      req.body?.joinRule === 'followedByOwner' ||
      req.body?.joinRule === 'anyone'
        ? req.body.joinRule
        : ctx.convo.joinLinkRule;

    const { msg, rev } = await insertSystemMessage(convoId, viewerDid, {
      $type: 'chat.bsky.convo.defs#systemMessageDataEditJoinLink',
    });
    const [updated] = await db
      .update(chatConvos)
      .set({
        joinLinkRequireApproval: requireApproval,
        joinLinkRule: joinRule,
        rev,
        updatedAt: new Date(),
      })
      .where(eq(chatConvos.id, convoId))
      .returning();

    await emitChatLog(
      convoId,
      rev,
      null,
      'chat.bsky.convo.defs#logEditJoinLink',
      { message: await buildMessageView(msg, viewerDid) }
    );

    res.json({ joinLink: buildJoinLinkView(updated)! });
  } catch (error) {
    handleError(res, error, 'chat.group.editJoinLink');
  }
}

export async function enableJoinLink(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;
    if (
      ctx.convo.kind !== 'group' ||
      ctx.membership.role !== 'owner' ||
      !ctx.convo.joinLinkCode
    ) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Join link does not exist or caller is not owner',
      });
      return;
    }

    const { msg, rev } = await insertSystemMessage(convoId, viewerDid, {
      $type: 'chat.bsky.convo.defs#systemMessageDataEnableJoinLink',
    });
    const [updated] = await db
      .update(chatConvos)
      .set({ joinLinkEnabled: true, rev, updatedAt: new Date() })
      .where(eq(chatConvos.id, convoId))
      .returning();

    await emitChatLog(
      convoId,
      rev,
      null,
      'chat.bsky.convo.defs#logEnableJoinLink',
      { message: await buildMessageView(msg, viewerDid) }
    );

    res.json({ joinLink: buildJoinLinkView(updated)! });
  } catch (error) {
    handleError(res, error, 'chat.group.enableJoinLink');
  }
}

export async function disableJoinLink(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;
    if (
      ctx.convo.kind !== 'group' ||
      ctx.membership.role !== 'owner' ||
      !ctx.convo.joinLinkCode
    ) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Join link does not exist or caller is not owner',
      });
      return;
    }

    const { msg, rev } = await insertSystemMessage(convoId, viewerDid, {
      $type: 'chat.bsky.convo.defs#systemMessageDataDisableJoinLink',
    });
    const [updated] = await db
      .update(chatConvos)
      .set({ joinLinkEnabled: false, rev, updatedAt: new Date() })
      .where(eq(chatConvos.id, convoId))
      .returning();

    await emitChatLog(
      convoId,
      rev,
      null,
      'chat.bsky.convo.defs#logDisableJoinLink',
      { message: await buildMessageView(msg, viewerDid) }
    );

    res.json({ joinLink: buildJoinLinkView(updated)! });
  } catch (error) {
    handleError(res, error, 'chat.group.disableJoinLink');
  }
}

export async function getJoinLinkPreviews(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await getAuthenticatedDid(req);
    const codes = asStringArray(req.query.codes);

    const joinLinkPreviews: any[] = [];
    for (const code of codes.slice(0, 25)) {
      const [convo] = await db
        .select()
        .from(chatConvos)
        .where(eq(chatConvos.joinLinkCode, code))
        .limit(1);

      if (!convo) {
        joinLinkPreviews.push({
          $type: 'chat.bsky.group.defs#invalidJoinLinkPreviewView',
          code,
        });
        continue;
      }

      if (!convo.joinLinkEnabled) {
        joinLinkPreviews.push({
          $type: 'chat.bsky.group.defs#disabledJoinLinkPreviewView',
          code,
        });
        continue;
      }

      const members = await db
        .select()
        .from(chatMembers)
        .where(
          and(eq(chatMembers.convoId, convo.id), ne(chatMembers.status, 'left'))
        );
      const profileMap = await buildChatProfileMap([convo.creatorDid], req);
      const isMember =
        viewerDid && members.some((m) => m.memberDid === viewerDid);

      let viewerObj: any = undefined;
      if (viewerDid) {
        const [pending] = await db
          .select()
          .from(chatJoinRequests)
          .where(
            and(
              eq(chatJoinRequests.convoId, convo.id),
              eq(chatJoinRequests.requesterDid, viewerDid),
              eq(chatJoinRequests.status, 'pending')
            )
          )
          .limit(1);
        if (pending) {
          viewerObj = { requestedAt: pending.createdAt.toISOString() };
        }
      }

      joinLinkPreviews.push({
        $type: 'chat.bsky.group.defs#joinLinkPreviewView',
        convoId: convo.id,
        code,
        name: convo.name || 'Group Chat',
        owner: profileMap.get(convo.creatorDid),
        memberCount: members.length,
        memberLimit: 50,
        requireApproval: convo.joinLinkRequireApproval,
        joinRule: convo.joinLinkRule || 'anyone',
        ...(isMember && viewerDid
          ? { convo: await buildConvoView(convo, viewerDid, req) }
          : {}),
        ...(viewerObj ? { viewer: viewerObj } : {}),
      });
    }

    res.json({ joinLinkPreviews });
  } catch (error) {
    handleError(res, error, 'chat.group.getJoinLinkPreviews');
  }
}

export async function requestJoinGroup(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const code = String(req.body?.code || '').trim();

    const [convo] = await db
      .select()
      .from(chatConvos)
      .where(eq(chatConvos.joinLinkCode, code))
      .limit(1);
    if (!convo || !convo.joinLinkEnabled) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Join link is invalid or disabled',
      });
      return;
    }

    if (await hasBlockBetween(viewerDid, convo.creatorDid)) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Cannot join this group',
      });
      return;
    }

    if (convo.joinLinkRule === 'followedByOwner') {
      const followed = await doesActorFollow(convo.creatorDid, viewerDid);
      if (!followed && viewerDid !== convo.creatorDid) {
        res.status(403).json({
          error: 'Forbidden',
          message: 'Only users followed by the group owner can join',
        });
        return;
      }
    }

    const [existingMember] = await db
      .select()
      .from(chatMembers)
      .where(
        and(
          eq(chatMembers.convoId, convo.id),
          eq(chatMembers.memberDid, viewerDid)
        )
      )
      .limit(1);

    if (existingMember && existingMember.status !== 'left') {
      res.json({
        status: 'joined',
        convo: await buildConvoView(convo, viewerDid, req),
      });
      return;
    }

    if (convo.joinLinkRequireApproval) {
      await db
        .insert(chatJoinRequests)
        .values({
          convoId: convo.id,
          requesterDid: viewerDid,
          status: 'pending',
          readByOwner: false,
        })
        .onConflictDoUpdate({
          target: [chatJoinRequests.convoId, chatJoinRequests.requesterDid],
          set: {
            status: 'pending',
            readByOwner: false,
            createdAt: new Date(),
          },
        });

      const rev = nextChatTid();
      const profileMap = await buildChatProfileMap([viewerDid], req);
      await emitChatLog(
        convo.id,
        rev,
        convo.creatorDid,
        'chat.bsky.convo.defs#logIncomingJoinRequest',
        { member: profileMap.get(viewerDid) }
      );
      await emitChatLog(
        convo.id,
        rev,
        viewerDid,
        'chat.bsky.convo.defs#logOutgoingJoinRequest',
        {}
      );

      res.json({ status: 'pending' });
      return;
    }

    await db
      .insert(chatMembers)
      .values({
        convoId: convo.id,
        memberDid: viewerDid,
        status: 'accepted',
        role: 'standard',
      })
      .onConflictDoUpdate({
        target: [chatMembers.convoId, chatMembers.memberDid],
        set: { status: 'accepted' },
      });

    const { msg, rev } = await insertSystemMessage(convo.id, viewerDid, {
      $type: 'chat.bsky.convo.defs#systemMessageDataMemberJoin',
      member: { did: viewerDid },
      role: 'standard',
    });
    const profileMap = await buildChatProfileMap([viewerDid], req);
    await emitChatLog(
      convo.id,
      rev,
      viewerDid,
      'chat.bsky.convo.defs#logBeginConvo',
      {}
    );
    await emitChatLog(
      convo.id,
      rev,
      null,
      'chat.bsky.convo.defs#logMemberJoin',
      {
        message: await buildMessageView(msg, viewerDid),
        relatedProfiles: [profileMap.get(viewerDid)],
      }
    );

    const [freshConvo] = await db
      .select()
      .from(chatConvos)
      .where(eq(chatConvos.id, convo.id))
      .limit(1);

    res.json({
      status: 'joined',
      convo: await buildConvoView(freshConvo!, viewerDid, req),
    });
  } catch (error) {
    handleError(res, error, 'chat.group.requestJoin');
  }
}

export async function approveJoinRequest(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const memberDid = String(req.body?.member || '');

    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;
    if (ctx.convo.kind !== 'group' || ctx.membership.role !== 'owner') {
      res.status(403).json({
        error: 'Forbidden',
        message: 'Only the group owner can approve join requests',
      });
      return;
    }

    await db
      .update(chatJoinRequests)
      .set({ status: 'approved', readByOwner: true })
      .where(
        and(
          eq(chatJoinRequests.convoId, convoId),
          eq(chatJoinRequests.requesterDid, memberDid)
        )
      );

    await db
      .insert(chatMembers)
      .values({
        convoId,
        memberDid,
        status: 'accepted',
        role: 'standard',
      })
      .onConflictDoUpdate({
        target: [chatMembers.convoId, chatMembers.memberDid],
        set: { status: 'accepted' },
      });

    const { msg, rev } = await insertSystemMessage(convoId, viewerDid, {
      $type: 'chat.bsky.convo.defs#systemMessageDataMemberJoin',
      member: { did: memberDid },
      role: 'standard',
      approvedBy: { did: viewerDid },
    });
    const profileMap = await buildChatProfileMap([memberDid, viewerDid], req);
    await emitChatLog(
      convoId,
      rev,
      viewerDid,
      'chat.bsky.convo.defs#logApproveJoinRequest',
      { member: profileMap.get(memberDid) }
    );
    await emitChatLog(
      convoId,
      rev,
      memberDid,
      'chat.bsky.convo.defs#logBeginConvo',
      {}
    );
    await emitChatLog(
      convoId,
      rev,
      null,
      'chat.bsky.convo.defs#logMemberJoin',
      {
        message: await buildMessageView(msg, viewerDid),
        relatedProfiles: [...profileMap.values()],
      }
    );

    const [freshConvo] = await db
      .select()
      .from(chatConvos)
      .where(eq(chatConvos.id, convoId))
      .limit(1);
    res.json({ convo: await buildConvoView(freshConvo!, viewerDid, req) });
  } catch (error) {
    handleError(res, error, 'chat.group.approveJoinRequest');
  }
}

export async function rejectJoinRequest(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const memberDid = String(req.body?.member || '');

    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;
    if (ctx.convo.kind !== 'group' || ctx.membership.role !== 'owner') {
      res.status(403).json({
        error: 'Forbidden',
        message: 'Only the group owner can reject join requests',
      });
      return;
    }

    await db
      .update(chatJoinRequests)
      .set({ status: 'rejected', readByOwner: true })
      .where(
        and(
          eq(chatJoinRequests.convoId, convoId),
          eq(chatJoinRequests.requesterDid, memberDid)
        )
      );

    const rev = nextChatTid();
    const profileMap = await buildChatProfileMap([memberDid], req);
    await emitChatLog(
      convoId,
      rev,
      viewerDid,
      'chat.bsky.convo.defs#logRejectJoinRequest',
      { member: profileMap.get(memberDid) }
    );

    res.json({});
  } catch (error) {
    handleError(res, error, 'chat.group.rejectJoinRequest');
  }
}

export async function withdrawJoinRequest(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');

    await db
      .update(chatJoinRequests)
      .set({ status: 'withdrawn' })
      .where(
        and(
          eq(chatJoinRequests.convoId, convoId),
          eq(chatJoinRequests.requesterDid, viewerDid)
        )
      );

    const rev = nextChatTid();
    await emitChatLog(
      convoId,
      rev,
      viewerDid,
      'chat.bsky.convo.defs#logWithdrawOutgoingJoinRequest',
      {}
    );

    res.json({});
  } catch (error) {
    handleError(res, error, 'chat.group.withdrawJoinRequest');
  }
}

export async function updateJoinRequestsRead(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.body?.convoId || '');
    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;

    await db
      .update(chatJoinRequests)
      .set({ readByOwner: true })
      .where(eq(chatJoinRequests.convoId, convoId));

    const rev = nextChatTid();
    await emitChatLog(
      convoId,
      rev,
      viewerDid,
      'chat.bsky.convo.defs#logReadJoinRequests',
      {}
    );

    res.json({});
  } catch (error) {
    handleError(res, error, 'chat.group.updateJoinRequestsRead');
  }
}

export async function listJoinRequests(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.query.convoId || '');
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const offset = req.query.cursor ? Number(req.query.cursor) || 0 : 0;

    const ctx = await requireActiveMember(convoId, viewerDid, res);
    if (!ctx) return;
    if (ctx.convo.kind !== 'group' || ctx.membership.role !== 'owner') {
      res.status(403).json({
        error: 'Forbidden',
        message: 'Only the group owner can list join requests',
      });
      return;
    }

    const rows = await db
      .select()
      .from(chatJoinRequests)
      .where(
        and(
          eq(chatJoinRequests.convoId, convoId),
          eq(chatJoinRequests.status, 'pending')
        )
      )
      .orderBy(desc(chatJoinRequests.createdAt))
      .limit(limit + 1)
      .offset(offset);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const profileMap = await buildChatProfileMap(
      page.map((r) => r.requesterDid),
      req
    );

    res.json({
      requests: page.map((r) => ({
        $type: 'chat.bsky.group.defs#joinRequestView',
        convoId,
        requestedBy: profileMap.get(r.requesterDid),
        requestedAt: r.createdAt.toISOString(),
      })),
      ...(hasMore ? { cursor: String(offset + limit) } : {}),
    });
  } catch (error) {
    handleError(res, error, 'chat.group.listJoinRequests');
  }
}

export async function listMutualGroups(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const subjectDid = String(req.query.subject || '');
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);

    const [viewerMemberships, subjectMemberships] = await Promise.all([
      db
        .select()
        .from(chatMembers)
        .where(
          and(
            eq(chatMembers.memberDid, viewerDid),
            ne(chatMembers.status, 'left')
          )
        ),
      db
        .select()
        .from(chatMembers)
        .where(
          and(
            eq(chatMembers.memberDid, subjectDid),
            ne(chatMembers.status, 'left')
          )
        ),
    ]);

    const subjectConvoSet = new Set(subjectMemberships.map((m) => m.convoId));
    const mutualIds = viewerMemberships
      .map((m) => m.convoId)
      .filter((id) => subjectConvoSet.has(id));

    if (mutualIds.length === 0) {
      res.json({ convos: [] });
      return;
    }

    const groupRows = await db
      .select()
      .from(chatConvos)
      .where(
        and(inArray(chatConvos.id, mutualIds), eq(chatConvos.kind, 'group'))
      )
      .limit(limit);

    const convos = await Promise.all(
      groupRows.map((c) => buildConvoView(c, viewerDid, req))
    );
    res.json({ convos });
  } catch (error) {
    handleError(res, error, 'chat.group.listMutualGroups');
  }
}

// ============================================================================
// 4. chat.bsky.moderation.* (6 HTTP endpoints)
// ============================================================================

async function buildModerationConvoView(convo: typeof chatConvos.$inferSelect) {
  if (convo.kind === 'group') {
    const [members, pendingReqs] = await Promise.all([
      db
        .select()
        .from(chatMembers)
        .where(
          and(eq(chatMembers.convoId, convo.id), ne(chatMembers.status, 'left'))
        ),
      db
        .select()
        .from(chatJoinRequests)
        .where(
          and(
            eq(chatJoinRequests.convoId, convo.id),
            eq(chatJoinRequests.status, 'pending')
          )
        ),
    ]);
    const joinLink = buildJoinLinkView(convo);
    return {
      $type: 'chat.bsky.moderation.defs#convoView',
      id: convo.id,
      rev: convo.rev,
      kind: {
        $type: 'chat.bsky.moderation.defs#groupConvo',
        createdAt: convo.createdAt.toISOString(),
        ...(joinLink ? { joinLink } : {}),
        joinRequestCount: Math.min(21, pendingReqs.length),
        lockStatus: convo.lockedPermanently
          ? 'locked-permanently'
          : convo.locked
            ? 'locked'
            : 'unlocked',
        memberCount: members.length,
        memberLimit: 50,
        name: convo.name || 'Group Chat',
      },
    };
  }

  return {
    $type: 'chat.bsky.moderation.defs#convoView',
    id: convo.id,
    rev: convo.rev,
    kind: {
      $type: 'chat.bsky.moderation.defs#directConvo',
    },
  };
}

export async function getModerationActorMetadata(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const actorDid = String(req.query.actor || '');

    const memberships = await db
      .select()
      .from(chatMembers)
      .where(eq(chatMembers.memberDid, actorDid));
    const convoIds = memberships.map((m) => m.convoId);

    const allMessages =
      convoIds.length > 0
        ? await db
            .select()
            .from(chatMessages)
            .where(inArray(chatMessages.convoId, convoIds))
        : [];
    const convos =
      convoIds.length > 0
        ? await db
            .select()
            .from(chatConvos)
            .where(inArray(chatConvos.id, convoIds))
        : [];

    const now = Date.now();
    const dayAgo = now - 24 * 3600 * 1000;
    const monthAgo = now - 30 * 24 * 3600 * 1000;

    const computeWindow = (sinceMs: number) => {
      const msgs = allMessages.filter(
        (m) => !m.systemData && m.sentAt.getTime() >= sinceMs
      );
      const sent = msgs.filter((m) => m.senderDid === actorDid).length;
      const received = msgs.length - sent;
      const windowConvos = convos.filter(
        (c) => c.createdAt.getTime() >= sinceMs
      );
      return {
        messagesSent: sent,
        messagesReceived: received,
        convos: windowConvos.length,
        convosStarted: windowConvos.filter((c) => c.creatorDid === actorDid)
          .length,
      };
    };

    res.json({
      day: computeWindow(dayAgo),
      month: computeWindow(monthAgo),
      all: computeWindow(0),
    });
  } catch (error) {
    handleError(res, error, 'chat.moderation.getActorMetadata');
  }
}

export async function getModerationConvo(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.query.convoId || '');
    const [convo] = await db
      .select()
      .from(chatConvos)
      .where(eq(chatConvos.id, convoId))
      .limit(1);
    if (!convo) {
      res.status(404).json({ error: 'NotFound', message: 'Convo not found' });
      return;
    }
    res.json({ convo: await buildModerationConvoView(convo) });
  } catch (error) {
    handleError(res, error, 'chat.moderation.getConvo');
  }
}

export async function getModerationConvos(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoIds = asStringArray(req.query.convoIds);
    if (convoIds.length === 0) {
      res.json({ convos: [] });
      return;
    }
    const rows = await db
      .select()
      .from(chatConvos)
      .where(inArray(chatConvos.id, convoIds));
    const convos = await Promise.all(rows.map(buildModerationConvoView));
    res.json({ convos });
  } catch (error) {
    handleError(res, error, 'chat.moderation.getConvos');
  }
}

export async function getModerationConvoMembers(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const convoId = String(req.query.convoId || '');
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const offset = req.query.cursor ? Number(req.query.cursor) || 0 : 0;

    const rows = await db
      .select()
      .from(chatMembers)
      .where(eq(chatMembers.convoId, convoId))
      .orderBy(asc(chatMembers.id))
      .limit(limit + 1)
      .offset(offset);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const profileMap = await buildChatProfileMap(
      page.map((m) => m.memberDid),
      req
    );

    res.json({
      members: page.map((m) => profileMap.get(m.memberDid)).filter(Boolean),
      ...(hasMore ? { cursor: String(offset + limit) } : {}),
    });
  } catch (error) {
    handleError(res, error, 'chat.moderation.getConvoMembers');
  }
}

export async function getModerationMessageContext(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const messageId = String(req.query.messageId || '');
    const before = Math.min(Math.max(Number(req.query.before) || 5, 0), 50);
    const after = Math.min(Math.max(Number(req.query.after) || 5, 0), 50);

    const [anchor] = await db
      .select()
      .from(chatMessages)
      .where(eq(chatMessages.id, messageId))
      .limit(1);
    if (!anchor) {
      res.json({ messages: [] });
      return;
    }

    const convoId = String(req.query.convoId || anchor.convoId);
    const [older, newer] = await Promise.all([
      before > 0
        ? db
            .select()
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.convoId, convoId),
                lt(chatMessages.id, anchor.id)
              )
            )
            .orderBy(desc(chatMessages.id))
            .limit(before)
        : Promise.resolve([]),
      after > 0
        ? db
            .select()
            .from(chatMessages)
            .where(
              and(
                eq(chatMessages.convoId, convoId),
                gt(chatMessages.id, anchor.id)
              )
            )
            .orderBy(asc(chatMessages.id))
            .limit(after)
        : Promise.resolve([]),
    ]);

    const ordered = [...older.reverse(), anchor, ...newer];
    const messages = await Promise.all(
      ordered.map((m) => buildMessageView(m, undefined))
    );
    res.json({ messages });
  } catch (error) {
    handleError(res, error, 'chat.moderation.getMessageContext');
  }
}

export async function updateActorAccess(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const actor = String(req.body?.actor || '');
    const allowAccess = Boolean(req.body?.allowAccess);

    await getOrCreateActorChatState(actor);
    await db
      .update(chatActorState)
      .set({ chatDisabled: !allowAccess, updatedAt: new Date() })
      .where(eq(chatActorState.did, actor));

    res.status(200).end();
  } catch (error) {
    handleError(res, error, 'chat.moderation.updateActorAccess');
  }
}

// ============================================================================
// 5. chat.bsky.notification.* (2 endpoints)
// ============================================================================

export async function getChatNotificationPreferences(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const st = await getOrCreateActorChatState(viewerDid);
    res.json({
      preferences: {
        chat: {
          include: st.notificationInclude === 'follows' ? 'follows' : 'all',
          push: st.notificationPush,
        },
        chatRequest: {
          include: st.requestInclude === 'follows' ? 'follows' : 'all',
          push: st.requestPush,
        },
      },
    });
  } catch (error) {
    handleError(res, error, 'chat.notification.getPreferences');
  }
}

export async function putChatNotificationPreferences(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const viewerDid = await requireAuthDid(req, res);
    if (!viewerDid) return;
    const st = await getOrCreateActorChatState(viewerDid);

    const chatPref = req.body?.chat;
    const reqPref = req.body?.chatRequest;
    const nextInclude =
      chatPref?.include === 'follows' || chatPref?.include === 'all'
        ? chatPref.include
        : st.notificationInclude;
    const nextPush =
      typeof chatPref?.push === 'boolean' ? chatPref.push : st.notificationPush;
    const nextReqInclude =
      reqPref?.include === 'follows' || reqPref?.include === 'all'
        ? reqPref.include
        : st.requestInclude;
    const nextReqPush =
      typeof reqPref?.push === 'boolean' ? reqPref.push : st.requestPush;

    await db
      .update(chatActorState)
      .set({
        notificationInclude: nextInclude,
        notificationPush: nextPush,
        requestInclude: nextReqInclude,
        requestPush: nextReqPush,
        updatedAt: new Date(),
      })
      .where(eq(chatActorState.did, viewerDid));

    res.json({
      preferences: {
        chat: { include: nextInclude, push: nextPush },
        chatRequest: { include: nextReqInclude, push: nextReqPush },
      },
    });
  } catch (error) {
    handleError(res, error, 'chat.notification.putPreferences');
  }
}

/**
 * Mounts all 49 HTTP chat.bsky.* endpoints onto the Express app.
 * (The 50th def, `chat.bsky.moderation.subscribeModEvents`, is mounted on the WebSocket upgrade router.)
 */
export function registerChatRoutes(app: Express): void {
  // Actor (3)
  app.get('/xrpc/chat.bsky.actor.getStatus', getActorStatus);
  app.post('/xrpc/chat.bsky.actor.deleteAccount', deleteChatAccount);
  app.get('/xrpc/chat.bsky.actor.exportAccountData', exportChatAccountData);

  // Convo (22)
  app.post('/xrpc/chat.bsky.convo.acceptConvo', acceptConvo);
  app.post('/xrpc/chat.bsky.convo.addReaction', addReaction);
  app.post('/xrpc/chat.bsky.convo.deleteMessageForSelf', deleteMessageForSelf);
  app.get('/xrpc/chat.bsky.convo.getConvo', getConvo);
  app.get('/xrpc/chat.bsky.convo.getConvoAvailability', getConvoAvailability);
  app.get('/xrpc/chat.bsky.convo.getConvoForMembers', getConvoForMembers);
  app.get('/xrpc/chat.bsky.convo.getConvoMembers', getConvoMembers);
  app.get('/xrpc/chat.bsky.convo.getLog', getLog);
  app.get('/xrpc/chat.bsky.convo.getMessages', getMessages);
  app.get('/xrpc/chat.bsky.convo.getUnreadCounts', getUnreadCounts);
  app.post('/xrpc/chat.bsky.convo.leaveConvo', leaveConvo);
  app.get('/xrpc/chat.bsky.convo.listConvoRequests', listConvoRequests);
  app.get('/xrpc/chat.bsky.convo.listConvos', listConvos);
  app.post('/xrpc/chat.bsky.convo.lockConvo', lockConvo);
  app.post('/xrpc/chat.bsky.convo.muteConvo', muteConvo);
  app.post('/xrpc/chat.bsky.convo.removeReaction', removeReaction);
  app.post('/xrpc/chat.bsky.convo.sendMessage', sendMessage);
  app.post('/xrpc/chat.bsky.convo.sendMessageBatch', sendMessageBatch);
  app.post('/xrpc/chat.bsky.convo.unlockConvo', unlockConvo);
  app.post('/xrpc/chat.bsky.convo.unmuteConvo', unmuteConvo);
  app.post('/xrpc/chat.bsky.convo.updateAllRead', updateAllRead);
  app.post('/xrpc/chat.bsky.convo.updateRead', updateRead);

  // Group (16)
  app.post('/xrpc/chat.bsky.group.addMembers', addGroupMembers);
  app.post('/xrpc/chat.bsky.group.approveJoinRequest', approveJoinRequest);
  app.post('/xrpc/chat.bsky.group.createGroup', createGroup);
  app.post('/xrpc/chat.bsky.group.createJoinLink', createJoinLink);
  app.post('/xrpc/chat.bsky.group.disableJoinLink', disableJoinLink);
  app.post('/xrpc/chat.bsky.group.editGroup', editGroup);
  app.post('/xrpc/chat.bsky.group.editJoinLink', editJoinLink);
  app.post('/xrpc/chat.bsky.group.enableJoinLink', enableJoinLink);
  app.get('/xrpc/chat.bsky.group.getJoinLinkPreviews', getJoinLinkPreviews);
  app.get('/xrpc/chat.bsky.group.listJoinRequests', listJoinRequests);
  app.get('/xrpc/chat.bsky.group.listMutualGroups', listMutualGroups);
  app.post('/xrpc/chat.bsky.group.rejectJoinRequest', rejectJoinRequest);
  app.post('/xrpc/chat.bsky.group.removeMembers', removeGroupMembers);
  app.post('/xrpc/chat.bsky.group.requestJoin', requestJoinGroup);
  app.post(
    '/xrpc/chat.bsky.group.updateJoinRequestsRead',
    updateJoinRequestsRead
  );
  app.post('/xrpc/chat.bsky.group.withdrawJoinRequest', withdrawJoinRequest);

  // Moderation (6 HTTP)
  app.get(
    '/xrpc/chat.bsky.moderation.getActorMetadata',
    getModerationActorMetadata
  );
  app.get('/xrpc/chat.bsky.moderation.getConvo', getModerationConvo);
  app.get(
    '/xrpc/chat.bsky.moderation.getConvoMembers',
    getModerationConvoMembers
  );
  app.get('/xrpc/chat.bsky.moderation.getConvos', getModerationConvos);
  app.get(
    '/xrpc/chat.bsky.moderation.getMessageContext',
    getModerationMessageContext
  );
  app.post('/xrpc/chat.bsky.moderation.updateActorAccess', updateActorAccess);

  // Notification (2)
  app.get(
    '/xrpc/chat.bsky.notification.getPreferences',
    getChatNotificationPreferences
  );
  app.post(
    '/xrpc/chat.bsky.notification.putPreferences',
    putChatNotificationPreferences
  );
}
