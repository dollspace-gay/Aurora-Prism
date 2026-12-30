/**
 * Utility Service
 * Handles miscellaneous endpoints: labeler services, video jobs, upload limits, interactions
 */

import type { Request, Response } from 'express';
import { db } from '../../../db';
import { feedInteractions } from '@shared/schema';
import { storage } from '../../../storage';
import { labelService } from '../../label';
import { requireAuthDid } from '../utils/auth-helpers';
import { handleError } from '../utils/error-handler';
import {
  getLabelerServicesSchema,
  sendInteractionsSchema,
} from '../schemas/utility-schemas';
import * as videoService from '../../video-service';

import { getProfiles } from '../utils/profile-builder';

/**
 * Get labeler services for given DIDs
 * GET /xrpc/app.bsky.labeler.getServices
 */
export async function getServices(req: Request, res: Response): Promise<void> {
  try {
    const params = getLabelerServicesSchema.parse(req.query);
    const acceptedSources = (
      req as Request & { acceptedLabelerDids?: Set<string> }
    ).acceptedLabelerDids;

    const allServices = await Promise.all(
      params.dids.map(async (did: string) => {
        const services = await storage.getLabelerServicesByCreator(did);
        return services;
      })
    );

    const services = allServices.flat() as {
      uri: string;
      cid: string;
      creatorDid: string;
      likeCount: number;
      indexedAt: Date;
      policies?: { labelValues?: string[]; labelValueDefinitions?: unknown[] };
    }[];

    if (services.length === 0) {
      res.json({ views: [] });
      return;
    }

    const creatorDids = [...new Set(services.map((s) => s.creatorDid))];
    const creatorProfiles = await getProfiles(creatorDids, req);
    const profileMap = new Map(creatorProfiles.map((p) => [p.did, p]));

    const serviceUris = services.map((s) => s.uri);
    const activeLabelsMap = await labelService.getActiveLabelsForSubjects(
      serviceUris,
      acceptedSources
    );

    const views = services
      .map((service) => {
        const creatorDetailed = profileMap.get(service.creatorDid);
        if (!creatorDetailed) {
          return null;
        }

        const creatorView: Record<string, unknown> = {
          $type: 'app.bsky.actor.defs#profileView',
          did: creatorDetailed.did,
          handle: creatorDetailed.handle,
          ...(creatorDetailed.displayName
            ? { displayName: creatorDetailed.displayName }
            : {}),
          ...(creatorDetailed.description
            ? { description: creatorDetailed.description }
            : {}),
          ...(creatorDetailed.avatar ? { avatar: creatorDetailed.avatar } : {}),
          ...(creatorDetailed.associated
            ? { associated: creatorDetailed.associated }
            : {}),
          ...(creatorDetailed.indexedAt
            ? { indexedAt: creatorDetailed.indexedAt }
            : {}),
          ...(creatorDetailed.createdAt
            ? { createdAt: creatorDetailed.createdAt }
            : {}),
          ...(creatorDetailed.viewer ? { viewer: creatorDetailed.viewer } : {}),
          ...(Array.isArray(creatorDetailed.labels)
            ? { labels: creatorDetailed.labels }
            : {}),
        };

        const serviceLabels = activeLabelsMap.get(service.uri) || [];
        const formattedLabels = serviceLabels.map((l) =>
          labelService.formatLabelView(l)
        );

        if (params.detailed) {
          const rawPolicies = service.policies || { labelValues: [] };
          const policies = {
            labelValues: Array.isArray(rawPolicies.labelValues)
              ? rawPolicies.labelValues
              : [],
            ...(Array.isArray(rawPolicies.labelValueDefinitions)
              ? { labelValueDefinitions: rawPolicies.labelValueDefinitions }
              : {}),
          };
          return {
            $type: 'app.bsky.labeler.defs#labelerViewDetailed',
            uri: service.uri,
            cid: service.cid,
            creator: creatorView,
            policies,
            likeCount: service.likeCount || 0,
            indexedAt: service.indexedAt.toISOString(),
            labels: formattedLabels,
          };
        }

        return {
          $type: 'app.bsky.labeler.defs#labelerView',
          uri: service.uri,
          cid: service.cid,
          creator: creatorView,
          likeCount: service.likeCount || 0,
          indexedAt: service.indexedAt.toISOString(),
          labels: formattedLabels,
        };
      })
      .filter(Boolean);

    res.json({ views });
  } catch (error) {
    handleError(res, error, 'getServices');
  }
}

/**
 * Get video job status
 * GET /xrpc/app.bsky.video.getJobStatus
 */
export async function getJobStatus(req: Request, res: Response): Promise<void> {
  return videoService.getJobStatus(req, res);
}

/**
 * Get video upload limits
 * GET /xrpc/app.bsky.video.getUploadLimits
 */
export async function getUploadLimits(
  req: Request,
  res: Response
): Promise<void> {
  return videoService.getUploadLimits(req, res);
}

/**
 * Send user interactions for analytics
 * POST /xrpc/app.bsky.feed.sendInteractions
 */
export async function sendInteractions(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const body = sendInteractionsSchema.parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const rowsToInsert = body.interactions
      .filter((item) => typeof item.item === 'string' && item.item.length > 0)
      .map((item) => ({
        userDid,
        itemUri: item.item!,
        event: item.event || 'app.bsky.feed.defs#interactionSeen',
        feedContext: item.feedContext || null,
        reqId: item.reqId || null,
      }));

    if (rowsToInsert.length > 0) {
      await db.insert(feedInteractions).values(rowsToInsert);
    }

    const { metricsService } = await import('../../metrics');
    for (const _ of body.interactions) {
      metricsService.recordApiRequest();
    }

    res.json({});
  } catch (error) {
    handleError(res, error, 'sendInteractions');
  }
}
