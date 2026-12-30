/**
 * XRPC Orchestrator/Facade
 *
 * Provides a unified interface for all XRPC endpoints.
 */

import type { Request, Response } from 'express';

import * as bookmarkService from './services/bookmark-service';
import * as searchService from './services/search-service';
import * as utilityService from './services/utility-service';
import * as preferencesService from './services/preferences-service';
import * as notificationService from './services/notification-service';
import * as starterPackService from './services/starter-pack-service';
import * as pushNotificationService from './services/push-notification-service';
import * as feedGeneratorService from './services/feed-generator-service';
import * as listService from './services/list-service';
import * as graphService from './services/graph-service';
import * as timelineService from './services/timeline-service';
import * as actorService from './services/actor-service';
import * as moderationService from './services/moderation-service';
import * as unspeccedService from './services/unspecced-service';
import * as postInteractionService from './services/post-interaction-service';
import * as atprotoResolutionService from './services/atproto-resolution-service';
import * as videoService from '../video-service';

export class XRPCOrchestrator {
  // Bookmark Service
  async createBookmark(req: Request, res: Response): Promise<void> {
    return bookmarkService.createBookmark(req, res);
  }
  async deleteBookmark(req: Request, res: Response): Promise<void> {
    return bookmarkService.deleteBookmark(req, res);
  }
  async getBookmarks(req: Request, res: Response): Promise<void> {
    return bookmarkService.getBookmarks(req, res);
  }

  // Search Service
  async searchPosts(req: Request, res: Response): Promise<void> {
    return searchService.searchPosts(req, res);
  }
  async searchPostsV2(req: Request, res: Response): Promise<void> {
    return searchService.searchPostsV2(req, res);
  }
  async searchActors(req: Request, res: Response): Promise<void> {
    return searchService.searchActors(req, res);
  }
  async searchActorsTypeahead(req: Request, res: Response): Promise<void> {
    return searchService.searchActorsTypeahead(req, res);
  }
  async searchStarterPacks(req: Request, res: Response): Promise<void> {
    return searchService.searchStarterPacks(req, res);
  }
  async searchStarterPacksV2(req: Request, res: Response): Promise<void> {
    return searchService.searchStarterPacksV2(req, res);
  }

  // Utility Service
  async getServices(req: Request, res: Response): Promise<void> {
    return utilityService.getServices(req, res);
  }
  async getJobStatus(req: Request, res: Response): Promise<void> {
    return utilityService.getJobStatus(req, res);
  }
  async getUploadLimits(req: Request, res: Response): Promise<void> {
    return utilityService.getUploadLimits(req, res);
  }
  async uploadVideo(req: Request, res: Response): Promise<void> {
    return videoService.uploadVideo(req, res);
  }
  async startVideoUpload(req: Request, res: Response): Promise<void> {
    return videoService.startUpload(req, res);
  }
  async uploadVideoPart(req: Request, res: Response): Promise<void> {
    return videoService.uploadPart(req, res);
  }
  async finishVideoUpload(req: Request, res: Response): Promise<void> {
    return videoService.finishUpload(req, res);
  }
  async abortVideoUpload(req: Request, res: Response): Promise<void> {
    return videoService.abortUpload(req, res);
  }
  async getVideoUploadStatus(req: Request, res: Response): Promise<void> {
    return videoService.getUploadStatus(req, res);
  }
  async sendInteractions(req: Request, res: Response): Promise<void> {
    return utilityService.sendInteractions(req, res);
  }

  // Preferences Service
  async getPreferences(req: Request, res: Response): Promise<void> {
    return preferencesService.getPreferences(req, res);
  }
  async putPreferences(req: Request, res: Response): Promise<void> {
    return preferencesService.putPreferences(req, res);
  }

  // Notification Service
  async listNotifications(req: Request, res: Response): Promise<void> {
    return notificationService.listNotifications(req, res);
  }
  async getGroupedNotifications(req: Request, res: Response): Promise<void> {
    return notificationService.getGroupedNotifications(req, res);
  }
  async getUnreadCount(req: Request, res: Response): Promise<void> {
    return notificationService.getUnreadCount(req, res);
  }
  async updateSeen(req: Request, res: Response): Promise<void> {
    return notificationService.updateSeen(req, res);
  }
  async updateNotificationSeen(req: Request, res: Response): Promise<void> {
    return notificationService.updateSeen(req, res);
  }
  async getNotificationPreferences(req: Request, res: Response): Promise<void> {
    return notificationService.getNotificationPreferences(req, res);
  }
  async putNotificationPreferences(req: Request, res: Response): Promise<void> {
    return notificationService.putNotificationPreferences(req, res);
  }
  async putNotificationPreferencesV2(
    req: Request,
    res: Response
  ): Promise<void> {
    return notificationService.putNotificationPreferencesV2(req, res);
  }
  async listActivitySubscriptions(req: Request, res: Response): Promise<void> {
    return notificationService.listActivitySubscriptions(req, res);
  }
  async putActivitySubscription(req: Request, res: Response): Promise<void> {
    return notificationService.putActivitySubscription(req, res);
  }

  // Starter Pack Service
  async getStarterPack(req: Request, res: Response): Promise<void> {
    return starterPackService.getStarterPack(req, res);
  }
  async getStarterPacks(req: Request, res: Response): Promise<void> {
    return starterPackService.getStarterPacks(req, res);
  }
  async getActorStarterPacks(req: Request, res: Response): Promise<void> {
    return starterPackService.getActorStarterPacks(req, res);
  }
  async getStarterPacksWithMembership(
    req: Request,
    res: Response
  ): Promise<void> {
    return starterPackService.getStarterPacksWithMembership(req, res);
  }
  async getOnboardingSuggestedStarterPacks(
    req: Request,
    res: Response
  ): Promise<void> {
    return starterPackService.getOnboardingSuggestedStarterPacks(req, res);
  }

  // Push Notification Service
  async registerPush(req: Request, res: Response): Promise<void> {
    return pushNotificationService.registerPush(req, res);
  }
  async unregisterPush(req: Request, res: Response): Promise<void> {
    return pushNotificationService.unregisterPush(req, res);
  }

  // Feed Generator Service
  async getFeedGenerator(req: Request, res: Response): Promise<void> {
    return feedGeneratorService.getFeedGenerator(req, res);
  }
  async getFeedGenerators(req: Request, res: Response): Promise<void> {
    return feedGeneratorService.getFeedGenerators(req, res);
  }
  async getActorFeeds(req: Request, res: Response): Promise<void> {
    return feedGeneratorService.getActorFeeds(req, res);
  }
  async getSuggestedFeeds(req: Request, res: Response): Promise<void> {
    return feedGeneratorService.getSuggestedFeeds(req, res);
  }
  async describeFeedGenerator(req: Request, res: Response): Promise<void> {
    return feedGeneratorService.describeFeedGenerator(req, res);
  }
  async getPopularFeedGenerators(req: Request, res: Response): Promise<void> {
    return feedGeneratorService.getPopularFeedGenerators(req, res);
  }
  async getSuggestedFeedsUnspecced(req: Request, res: Response): Promise<void> {
    return feedGeneratorService.getSuggestedFeedsUnspecced(req, res);
  }

  // List Service
  async getList(req: Request, res: Response): Promise<void> {
    return listService.getList(req, res);
  }
  async getLists(req: Request, res: Response): Promise<void> {
    return listService.getLists(req, res);
  }
  async getListFeed(req: Request, res: Response): Promise<void> {
    return listService.getListFeed(req, res);
  }
  async getListsWithMembership(req: Request, res: Response): Promise<void> {
    return listService.getListsWithMembership(req, res);
  }
  async getListMutes(req: Request, res: Response): Promise<void> {
    return listService.getListMutes(req, res);
  }
  async getListBlocks(req: Request, res: Response): Promise<void> {
    return listService.getListBlocks(req, res);
  }

  // Graph Service
  async getRelationships(req: Request, res: Response): Promise<void> {
    return graphService.getRelationships(req, res);
  }
  async getKnownFollowers(req: Request, res: Response): Promise<void> {
    return graphService.getKnownFollowers(req, res);
  }
  async getFollows(req: Request, res: Response): Promise<void> {
    return graphService.getFollows(req, res);
  }
  async getFollowers(req: Request, res: Response): Promise<void> {
    return graphService.getFollowers(req, res);
  }

  // Timeline Service
  async getTimeline(req: Request, res: Response): Promise<void> {
    return timelineService.getTimeline(req, res);
  }
  async getAuthorFeed(req: Request, res: Response): Promise<void> {
    return timelineService.getAuthorFeed(req, res);
  }
  async getPostThread(req: Request, res: Response): Promise<void> {
    return timelineService.getPostThread(req, res);
  }
  async getFeed(req: Request, res: Response): Promise<void> {
    return timelineService.getFeed(req, res);
  }
  async getFeedSkeleton(req: Request, res: Response): Promise<void> {
    return timelineService.getFeedSkeleton(req, res);
  }
  async getPostThreadV2(req: Request, res: Response): Promise<void> {
    return timelineService.getPostThreadV2(req, res);
  }
  async getPostThreadOtherV2(req: Request, res: Response): Promise<void> {
    return timelineService.getPostThreadOtherV2(req, res);
  }

  // Actor/Profile Service
  async getProfile(req: Request, res: Response): Promise<void> {
    return actorService.getProfile(req, res);
  }
  async getProfiles(req: Request, res: Response): Promise<void> {
    return actorService.getProfiles(req, res);
  }
  async getSuggestions(req: Request, res: Response): Promise<void> {
    return actorService.getSuggestions(req, res);
  }
  async getSuggestedFollowsByActor(req: Request, res: Response): Promise<void> {
    return actorService.getSuggestedFollowsByActor(req, res);
  }
  async getSuggestedUsersUnspecced(req: Request, res: Response): Promise<void> {
    return actorService.getSuggestedUsersUnspecced(req, res);
  }

  // Moderation Service
  async getBlocks(req: Request, res: Response): Promise<void> {
    return moderationService.getBlocks(req, res);
  }
  async getMutes(req: Request, res: Response): Promise<void> {
    return moderationService.getMutes(req, res);
  }
  async muteActor(req: Request, res: Response): Promise<void> {
    return moderationService.muteActor(req, res);
  }
  async unmuteActor(req: Request, res: Response): Promise<void> {
    return moderationService.unmuteActor(req, res);
  }
  async muteActorList(req: Request, res: Response): Promise<void> {
    return moderationService.muteActorList(req, res);
  }
  async unmuteActorList(req: Request, res: Response): Promise<void> {
    return moderationService.unmuteActorList(req, res);
  }
  async muteThread(req: Request, res: Response): Promise<void> {
    return moderationService.muteThread(req, res);
  }
  async unmuteThread(req: Request, res: Response): Promise<void> {
    return moderationService.unmuteThread(req, res);
  }
  async queryLabels(req: Request, res: Response): Promise<void> {
    return moderationService.queryLabels(req, res);
  }
  async createReport(req: Request, res: Response): Promise<void> {
    return moderationService.createReport(req, res);
  }

  // Unspecced & Age Assurance Service
  async getTaggedSuggestions(req: Request, res: Response): Promise<void> {
    return unspeccedService.getTaggedSuggestions(req, res);
  }
  async getTrendingTopics(req: Request, res: Response): Promise<void> {
    return unspeccedService.getTrendingTopics(req, res);
  }
  async getTrends(req: Request, res: Response): Promise<void> {
    return unspeccedService.getTrends(req, res);
  }
  async getUnspeccedConfig(req: Request, res: Response): Promise<void> {
    return unspeccedService.getUnspeccedConfig(req, res);
  }
  async getAgeAssuranceState(req: Request, res: Response): Promise<void> {
    return unspeccedService.getAgeAssuranceState(req, res);
  }
  async initAgeAssurance(req: Request, res: Response): Promise<void> {
    return unspeccedService.initAgeAssurance(req, res);
  }
  async getAgeAssuranceConfig(req: Request, res: Response): Promise<void> {
    return unspeccedService.getAgeAssuranceConfig(req, res);
  }
  async getAgeAssuranceStateV2(req: Request, res: Response): Promise<void> {
    return unspeccedService.getAgeAssuranceStateV2(req, res);
  }
  async beginAgeAssurance(req: Request, res: Response): Promise<void> {
    return unspeccedService.beginAgeAssurance(req, res);
  }
  async getAtmosphereApps(req: Request, res: Response): Promise<void> {
    return unspeccedService.getAtmosphereApps(req, res);
  }
  async getAtmosphereExploreTab(req: Request, res: Response): Promise<void> {
    return unspeccedService.getAtmosphereExploreTab(req, res);
  }
  async getAtmosphereExploreArticleRecommendations(
    req: Request,
    res: Response
  ): Promise<void> {
    return unspeccedService.getAtmosphereExploreArticleRecommendations(
      req,
      res
    );
  }
  async getAtmosphereTimelineV2(req: Request, res: Response): Promise<void> {
    return unspeccedService.getAtmosphereTimelineV2(req, res);
  }
  async getSuggestedOnboardingUsers(
    req: Request,
    res: Response
  ): Promise<void> {
    return unspeccedService.getSuggestedOnboardingUsers(req, res);
  }
  async getSuggestedStarterPacks(req: Request, res: Response): Promise<void> {
    return unspeccedService.getSuggestedStarterPacks(req, res);
  }
  async getSuggestedUsersForDiscover(
    req: Request,
    res: Response
  ): Promise<void> {
    return unspeccedService.getSuggestedUsersForDiscover(req, res);
  }
  async getSuggestedUsersForExplore(
    req: Request,
    res: Response
  ): Promise<void> {
    return unspeccedService.getSuggestedUsersForExplore(req, res);
  }
  async getSuggestedUsersForSeeMore(
    req: Request,
    res: Response
  ): Promise<void> {
    return unspeccedService.getSuggestedUsersForSeeMore(req, res);
  }
  async searchPostsSkeleton(req: Request, res: Response): Promise<void> {
    return unspeccedService.searchPostsSkeleton(req, res);
  }
  async searchActorsSkeleton(req: Request, res: Response): Promise<void> {
    return unspeccedService.searchActorsSkeleton(req, res);
  }
  async searchStarterPacksSkeleton(req: Request, res: Response): Promise<void> {
    return unspeccedService.searchStarterPacksSkeleton(req, res);
  }
  async getSuggestionsSkeleton(req: Request, res: Response): Promise<void> {
    return unspeccedService.getSuggestionsSkeleton(req, res);
  }
  async getSuggestedUsersSkeleton(req: Request, res: Response): Promise<void> {
    return unspeccedService.getSuggestedUsersSkeleton(req, res);
  }
  async getOnboardingSuggestedUsersSkeleton(
    req: Request,
    res: Response
  ): Promise<void> {
    return unspeccedService.getOnboardingSuggestedUsersSkeleton(req, res);
  }
  async getSuggestedUsersForDiscoverSkeleton(
    req: Request,
    res: Response
  ): Promise<void> {
    return unspeccedService.getSuggestedUsersForDiscoverSkeleton(req, res);
  }
  async getSuggestedUsersForExploreSkeleton(
    req: Request,
    res: Response
  ): Promise<void> {
    return unspeccedService.getSuggestedUsersForExploreSkeleton(req, res);
  }
  async getSuggestedUsersForSeeMoreSkeleton(
    req: Request,
    res: Response
  ): Promise<void> {
    return unspeccedService.getSuggestedUsersForSeeMoreSkeleton(req, res);
  }
  async getSuggestedFeedsSkeleton(req: Request, res: Response): Promise<void> {
    return unspeccedService.getSuggestedFeedsSkeleton(req, res);
  }
  async getSuggestedStarterPacksSkeleton(
    req: Request,
    res: Response
  ): Promise<void> {
    return unspeccedService.getSuggestedStarterPacksSkeleton(req, res);
  }
  async getOnboardingSuggestedStarterPacksSkeleton(
    req: Request,
    res: Response
  ): Promise<void> {
    return unspeccedService.getOnboardingSuggestedStarterPacksSkeleton(
      req,
      res
    );
  }
  async getTrendsSkeleton(req: Request, res: Response): Promise<void> {
    return unspeccedService.getTrendsSkeleton(req, res);
  }

  // Post Interaction Service
  async getPosts(req: Request, res: Response): Promise<void> {
    return postInteractionService.getPosts(req, res);
  }
  async getPostVersions(req: Request, res: Response): Promise<void> {
    return postInteractionService.getPostVersions(req, res);
  }
  async getLikes(req: Request, res: Response): Promise<void> {
    return postInteractionService.getLikes(req, res);
  }
  async getRepostedBy(req: Request, res: Response): Promise<void> {
    return postInteractionService.getRepostedBy(req, res);
  }
  async getQuotes(req: Request, res: Response): Promise<void> {
    return postInteractionService.getQuotes(req, res);
  }
  async getActorLikes(req: Request, res: Response): Promise<void> {
    return postInteractionService.getActorLikes(req, res);
  }

  // ATProto Identity, Lexicon, Drafts, Embeds & Contacts Service
  async resolveHandle(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.resolveHandle(req, res);
  }
  async resolveDid(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.resolveDid(req, res);
  }
  async resolveIdentity(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.resolveIdentity(req, res);
  }
  async resolveLexicon(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.resolveLexicon(req, res);
  }
  async getEmbedExternalView(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.getEmbedExternalView(req, res);
  }
  async getDrafts(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.getDrafts(req, res);
  }
  async createDraft(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.createDraft(req, res);
  }
  async updateDraft(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.updateDraft(req, res);
  }
  async deleteDraft(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.deleteDraft(req, res);
  }
  async getContactSyncStatus(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.getContactSyncStatus(req, res);
  }
  async getContactMatches(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.getContactMatches(req, res);
  }
  async importContacts(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.importContacts(req, res);
  }
  async dismissContactMatch(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.dismissContactMatch(req, res);
  }
  async removeContactData(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.removeContactData(req, res);
  }
  async sendContactNotification(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.sendContactNotification(req, res);
  }
  async startPhoneVerification(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.startPhoneVerification(req, res);
  }
  async verifyPhone(req: Request, res: Response): Promise<void> {
    return atprotoResolutionService.verifyPhone(req, res);
  }
}

export const xrpcOrchestrator = new XRPCOrchestrator();
export default xrpcOrchestrator;
