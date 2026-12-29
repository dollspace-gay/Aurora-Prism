import { z } from 'zod';
import { schemas as officialAtprotoSchemas } from '@atproto/api';

const strongRefSchema = z
  .object({
    uri: z.string(),
    cid: z.string(),
  })
  .passthrough();

// Lexicon schemas for all 26 AT Protocol & Bluesky record types in @atproto/api@0.34.3
export const postSchema = z
  .object({
    $type: z.literal('app.bsky.feed.post'),
    text: z.string().max(3000),
    createdAt: z.string(),
    reply: z.optional(
      z.object({
        root: strongRefSchema,
        parent: strongRefSchema,
      })
    ),
    embed: z.optional(z.any()),
    langs: z.optional(z.array(z.string())),
    facets: z.optional(z.array(z.any())),
    labels: z.optional(z.any()),
    tags: z.optional(z.array(z.string().max(640))),
  })
  .passthrough();

export const likeSchema = z
  .object({
    $type: z.literal('app.bsky.feed.like'),
    subject: strongRefSchema,
    createdAt: z.string(),
    via: z.optional(strongRefSchema),
  })
  .passthrough();

export const repostSchema = z
  .object({
    $type: z.literal('app.bsky.feed.repost'),
    subject: strongRefSchema,
    createdAt: z.string(),
    via: z.optional(strongRefSchema),
  })
  .passthrough();

export const profileSchema = z
  .object({
    $type: z.literal('app.bsky.actor.profile'),
    displayName: z.optional(z.string().max(640)),
    description: z.optional(z.string().max(2560)),
    pronouns: z.optional(z.string().max(200)),
    website: z.optional(z.string()),
    avatar: z.optional(z.unknown()),
    banner: z.optional(z.any()),
    labels: z.optional(z.any()),
    joinedViaStarterPack: z.optional(strongRefSchema),
    pinnedPost: z.optional(strongRefSchema),
    links: z.optional(z.array(strongRefSchema).max(10)),
    createdAt: z.optional(z.string()),
  })
  .passthrough();

export const actorStatusSchema = z
  .object({
    $type: z.literal('app.bsky.actor.status'),
    status: z.string(),
    embed: z.optional(z.any()),
    durationMinutes: z.optional(z.number().int().min(1)),
    createdAt: z.string(),
  })
  .passthrough();

export const actorLinkSchema = z
  .object({
    $type: z.literal('app.bsky.actor.link'),
    url: z.string(),
    title: z.optional(z.string().max(320)),
    icon: z.optional(z.unknown()),
    labels: z.optional(z.any()),
    createdAt: z.string(),
  })
  .passthrough();

export const contentVisibilityDeclarationSchema = z
  .object({
    $type: z.literal('app.bsky.actor.contentVisibilityDeclaration'),
    hideFromAlgorithmicRecommendations: z.boolean(),
  })
  .passthrough();

export const followSchema = z
  .object({
    $type: z.literal('app.bsky.graph.follow'),
    subject: z.string(),
    createdAt: z.string(),
    via: z.optional(strongRefSchema),
  })
  .passthrough();

export const blockSchema = z
  .object({
    $type: z.literal('app.bsky.graph.block'),
    subject: z.string(),
    createdAt: z.string(),
  })
  .passthrough();

export const feedGeneratorSchema = z
  .object({
    $type: z.literal('app.bsky.feed.generator'),
    did: z.string(),
    displayName: z.string(),
    description: z.optional(z.string()),
    descriptionFacets: z.optional(z.array(z.any())),
    avatar: z.optional(z.unknown()),
    acceptsInteractions: z.optional(z.boolean()),
    labels: z.optional(z.any()),
    contentMode: z.optional(z.string()),
    createdAt: z.string(),
  })
  .passthrough();

export const postGateSchema = z
  .object({
    $type: z.literal('app.bsky.feed.postgate'),
    post: z.string(),
    createdAt: z.string(),
    detachedEmbeddingUris: z.optional(z.array(z.string()).max(50)),
    embeddingRules: z.optional(z.array(z.any()).max(5)),
  })
  .passthrough();

export const threadGateSchema = z
  .object({
    $type: z.literal('app.bsky.feed.threadgate'),
    post: z.string(),
    createdAt: z.string(),
    allow: z.optional(z.array(z.any()).max(5)),
    hiddenReplies: z.optional(z.array(z.string()).max(300)),
  })
  .passthrough();

export const starterPackSchema = z
  .object({
    $type: z.literal('app.bsky.graph.starterpack'),
    name: z.string(),
    description: z.optional(z.string()),
    descriptionFacets: z.optional(z.array(z.any())),
    list: z.optional(z.string()),
    feeds: z.optional(
      z.array(
        z.object({
          uri: z.string(),
        })
      )
    ),
    createdAt: z.string(),
  })
  .passthrough();

export const listSchema = z
  .object({
    $type: z.literal('app.bsky.graph.list'),
    name: z.string(),
    purpose: z.string(),
    description: z.optional(z.string()),
    descriptionFacets: z.optional(z.array(z.any())),
    avatar: z.optional(z.unknown()),
    labels: z.optional(z.any()),
    createdAt: z.string(),
  })
  .passthrough();

export const listItemSchema = z
  .object({
    $type: z.literal('app.bsky.graph.listitem'),
    list: z.string(),
    subject: z.string(),
    createdAt: z.string(),
  })
  .passthrough();

export const listBlockSchema = z
  .object({
    $type: z.literal('app.bsky.graph.listblock'),
    subject: z.string(),
    createdAt: z.string(),
  })
  .passthrough();

export const referenceListOptOutSchema = z
  .object({
    $type: z.literal('app.bsky.graph.referencelistoptout'),
    subject: z.string(),
    createdAt: z.string(),
  })
  .passthrough();

export const verificationSchema = z
  .object({
    $type: z.literal('app.bsky.graph.verification'),
    subject: z.string(),
    handle: z.string(),
    displayName: z.string(),
    createdAt: z.string(),
  })
  .passthrough();

export const labelerServiceSchema = z
  .object({
    $type: z.literal('app.bsky.labeler.service'),
    policies: z.any(),
    labels: z.optional(z.any()),
    reasonTypes: z.optional(z.array(z.string())),
    subjectTypes: z.optional(z.array(z.string())),
    subjectCollections: z.optional(z.array(z.string())),
    createdAt: z.string(),
  })
  .passthrough();

export const notificationDeclarationSchema = z
  .object({
    $type: z.literal('app.bsky.notification.declaration'),
    allowSubscriptions: z.string(),
  })
  .passthrough();

export const chatDeclarationSchema = z
  .object({
    $type: z.literal('chat.bsky.actor.declaration'),
    allowIncoming: z.string(),
    allowGroupInvites: z.optional(z.string()),
  })
  .passthrough();

export const labelRecordSchema = z
  .object({
    $type: z.literal('com.atproto.label.record'),
    uri: z.string(),
    cid: z.optional(z.string()),
    val: z.string().max(128),
    cts: z.string(),
    exp: z.optional(z.string()),
  })
  .passthrough();

export const lexiconSchemaRecordSchema = z
  .object({
    $type: z.literal('com.atproto.lexicon.schema'),
    lexicon: z.number().int(),
  })
  .passthrough();

export const memberspaceMemberSchema = z
  .object({
    $type: z.literal('com.atproto.memberspace.member'),
    read: z.boolean(),
    write: z.boolean(),
  })
  .passthrough();

export const spacePolicySchema = z
  .object({
    $type: z.literal('com.atproto.space.policy'),
    policy: z.any(),
  })
  .passthrough();

export const germDeclarationSchema = z
  .object({
    $type: z.literal('com.germnetwork.declaration'),
    version: z.string().min(5).max(14),
    currentKey: z.any(),
    messageMe: z.optional(z.any()),
    keyPackage: z.optional(z.any()),
    continuityProofs: z.optional(z.array(z.any())),
  })
  .passthrough();

const RECORD_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'app.bsky.feed.post': postSchema,
  'app.bsky.feed.like': likeSchema,
  'app.bsky.feed.repost': repostSchema,
  'app.bsky.feed.generator': feedGeneratorSchema,
  'app.bsky.feed.postgate': postGateSchema,
  'app.bsky.feed.threadgate': threadGateSchema,
  'app.bsky.actor.profile': profileSchema,
  'app.bsky.actor.status': actorStatusSchema,
  'app.bsky.actor.link': actorLinkSchema,
  'app.bsky.actor.contentVisibilityDeclaration':
    contentVisibilityDeclarationSchema,
  'app.bsky.graph.follow': followSchema,
  'app.bsky.graph.block': blockSchema,
  'app.bsky.graph.list': listSchema,
  'app.bsky.graph.listitem': listItemSchema,
  'app.bsky.graph.listblock': listBlockSchema,
  'app.bsky.graph.referencelistoptout': referenceListOptOutSchema,
  'app.bsky.graph.starterpack': starterPackSchema,
  'app.bsky.graph.verification': verificationSchema,
  'app.bsky.labeler.service': labelerServiceSchema,
  'app.bsky.notification.declaration': notificationDeclarationSchema,
  'chat.bsky.actor.declaration': chatDeclarationSchema,
  'com.atproto.label.record': labelRecordSchema,
  'com.atproto.lexicon.schema': lexiconSchemaRecordSchema,
  'com.atproto.memberspace.member': memberspaceMemberSchema,
  'com.atproto.space.policy': spacePolicySchema,
  'com.germnetwork.declaration': germDeclarationSchema,
};

const officialSchemaMap = new Map<string, Record<string, unknown>>(
  (officialAtprotoSchemas as unknown as Array<Record<string, unknown>>).map(
    (s) => [s.id as string, s]
  )
);

export function resolveBuiltInLexiconSchema(
  nsid: string
): Record<string, unknown> | undefined {
  return officialSchemaMap.get(nsid);
}

export class LexiconValidator {
  private validCount = 0;
  private invalidCount = 0;
  private unknownCount = 0;
  private errorLog: Array<{ type: string; error: string; timestamp: Date }> =
    [];

  validate(type: string, record: unknown): boolean {
    const schema = RECORD_SCHEMAS[type];
    if (!schema) {
      this.unknownCount++;
      return true;
    }

    try {
      schema.parse(record);
      this.validCount++;
      return true;
    } catch (error) {
      this.invalidCount++;
      this.errorLog.push({
        type,
        error: error instanceof Error ? error.message : 'Unknown error',
        timestamp: new Date(),
      });
      if (this.errorLog.length > 1000) {
        this.errorLog.shift();
      }
      return false;
    }
  }

  getStats() {
    const total = this.validCount + this.invalidCount + this.unknownCount;
    return {
      total,
      valid: this.validCount,
      invalid: this.invalidCount,
      unknown: this.unknownCount,
      errorRate: total > 0 ? (this.invalidCount / total) * 100 : 0,
      recentErrors: this.errorLog.slice(-10),
    };
  }

  resetStats() {
    this.validCount = 0;
    this.invalidCount = 0;
    this.unknownCount = 0;
    this.errorLog = [];
  }

  getSupportedLexicons() {
    return Object.keys(RECORD_SCHEMAS).map((name) => ({
      name,
      version: 'v0.34.3',
    }));
  }
}

export const lexiconValidator = new LexiconValidator();
