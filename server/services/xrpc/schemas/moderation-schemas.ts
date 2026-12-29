import { z } from 'zod';

/**
 * Moderation Schemas
 * Used for muting, blocking, labeling, and reporting
 */

export const getMutesSchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(50),
  cursor: z.string().optional(),
});

export const muteActorSchema = z.object({
  actor: z.string().min(1),
  onlyReposts: z.boolean().optional(),
  onlyQuoteposts: z.boolean().optional(),
});

export const getBlocksSchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(50),
  cursor: z.string().optional(),
});

export const getListMutesSchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(50),
  cursor: z.string().optional(),
});

export const getListBlocksSchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(50),
  cursor: z.string().optional(),
});

export const muteActorListSchema = z.object({
  list: z.string().regex(/^at:\/\//, 'Must be a valid AT-URI'),
});

export const unmuteActorListSchema = z.object({
  list: z.string().regex(/^at:\/\//, 'Must be a valid AT-URI'),
});

export const muteThreadSchema = z.object({
  root: z.string().regex(/^at:\/\//, 'Must be a valid AT-URI'),
});

export const queryLabelsSchema = z.object({
  uriPatterns: z
    .union([z.string(), z.array(z.string())])
    .transform((val) => (typeof val === 'string' ? [val] : val)),
  sources: z
    .union([z.string(), z.array(z.string())])
    .transform((val) => (typeof val === 'string' ? [val] : val))
    .optional(),
  limit: z.coerce.number().min(1).max(250).default(50),
  cursor: z.string().optional(),
});

export const createReportSchema = z.object({
  reasonType: z.string().min(1),
  reason: z.string().max(20000).optional(),
  subject: z.object({
    $type: z.string(),
    uri: z.string().optional(),
    did: z.string().optional(),
    cid: z.string().optional(),
  }),
  modTool: z
    .object({
      name: z.string(),
      meta: z.unknown().optional(),
    })
    .optional(),
});
