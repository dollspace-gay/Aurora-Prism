/**
 * Embed Resolver for AT Protocol embeds
 * Handles dynamic embed structures (images, external links, quotes, videos)
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- Embeds have dynamic structure per type */

import { db } from '../../db';
import {
  posts,
  users,
  postAggregations,
  postGates,
} from '../../../shared/schema';
import { eq, inArray } from 'drizzle-orm';
import { VideoUriBuilder } from './video-uri-builder';
import { CID } from 'multiformats/cid';
import * as Digest from 'multiformats/hashes/digest';

export interface ResolvedEmbed {
  $type: string;
  [key: string]: any;
}

export class EmbedResolver {
  private readonly MAX_DEPTH = 3;
  private cache = new Map<string, ResolvedEmbed | null>();
  private videoUriBuilder: VideoUriBuilder;

  constructor() {
    this.videoUriBuilder = new VideoUriBuilder();
  }

  /**
   * Convert raw multihash hex string to proper CID
   * Handles the avatar/banner CIDs stored as multihashes in the database
   */
  private multihashToCid(multihash: string): string | null {
    try {
      // If it's already a proper CID (starts with 'baf'), return as-is
      if (multihash.startsWith('baf')) {
        return multihash;
      }

      // Convert hex string to Uint8Array
      const bytes = new Uint8Array(multihash.length / 2);
      for (let i = 0; i < multihash.length; i += 2) {
        bytes[i / 2] = parseInt(multihash.substr(i, 2), 16);
      }

      // Parse the multihash to get code and digest
      const code = bytes[0];
      const digestLength = bytes[1];
      const digestBytes = bytes.slice(2, 2 + digestLength);

      // Create proper multihash digest
      const multihashDigest = Digest.create(code, digestBytes);

      // Create CID (version 1, codec 0x55 for raw, multihash)
      const cidObj = CID.create(1, 0x55, multihashDigest);

      return cidObj.toString();
    } catch (error) {
      console.error(
        '[EMBED_RESOLVER] Error converting multihash: %s',
        multihash,
        error
      );
      return null;
    }
  }

  /**
   * Resolve embeds recursively up to MAX_DEPTH levels
   * Handles circular reference detection
   */
  async resolveEmbeds(
    postUris: string[],
    depth = 0,
    visited = new Set<string>(),
    dataLoader?: any
  ): Promise<Map<string, ResolvedEmbed | null>> {
    console.log(
      `[EMBED_RESOLVER] Resolving embeds for ${postUris.length} posts at depth ${depth}`
    );
    if (depth >= this.MAX_DEPTH || postUris.length === 0) {
      return new Map();
    }

    // Filter out already visited URIs (circular reference protection)
    const newUris = postUris.filter((uri) => !visited.has(uri));
    if (newUris.length === 0) {
      return new Map();
    }

    // Mark all URIs as visited
    newUris.forEach((uri) => visited.add(uri));

    // Check cache first
    const uncachedUris = newUris.filter((uri) => !this.cache.has(uri));

    if (uncachedUris.length === 0) {
      const result = new Map();
      newUris.forEach((uri) => {
        result.set(uri, this.cache.get(uri) || null);
      });
      return result;
    }

    // Fetch posts with embeds
    let postsData: any[];
    if (dataLoader) {
      // Use DataLoader for batched loading
      const loadedPosts = await Promise.all(
        uncachedUris.map((uri) => dataLoader.posts.load(uri))
      );
      postsData = loadedPosts.filter(Boolean);
    } else {
      // Fallback to direct database query
      postsData =
        uncachedUris.length > 0
          ? await db
              .select()
              .from(posts)
              .where(inArray(posts.uri, uncachedUris))
          : [];
    }

    const result = new Map<string, ResolvedEmbed | null>();
    const childUris: string[] = [];

    for (const post of postsData) {
      if (!post.embed) {
        result.set(post.uri, null);
        this.cache.set(post.uri, null);
        continue;
      }

      const embed = post.embed as any;
      let resolved: ResolvedEmbed | null = null;

      // Handle different embed types
      if (embed.$type === 'app.bsky.embed.record') {
        // Quote post or record embed
        const recordUri = embed.record?.uri;
        if (recordUri) {
          childUris.push(recordUri);
          resolved = {
            $type: 'app.bsky.embed.record#view',
            record: {
              $type: 'app.bsky.embed.record#viewNotFound', // Placeholder, will be hydrated
              uri: recordUri,
              notFound: true,
            },
          };
        } else {
          // If no record URI, skip this embed (invalid data)
          resolved = null;
        }
      } else if (embed.$type === 'app.bsky.embed.recordWithMedia') {
        // Quote with media
        const recordUri = embed.record?.record?.uri;
        if (recordUri) {
          childUris.push(recordUri);
          resolved = {
            $type: 'app.bsky.embed.recordWithMedia#view',
            record: {
              $type: 'app.bsky.embed.record#view',
              record: {
                $type: 'app.bsky.embed.record#viewNotFound', // Placeholder, will be hydrated
                uri: recordUri,
                notFound: true,
              },
            },
            media: this.resolveMediaEmbed(embed.media, post.authorDid),
          };
        } else {
          // If no record URI, just show the media (not recordWithMedia)
          resolved = this.resolveMediaEmbed(embed.media, post.authorDid);
        }
      } else if (embed.$type === 'app.bsky.embed.images') {
        // Images
        console.log(`[EMBED_RESOLVER] Resolving images embed for ${post.uri}`);
        resolved = this.resolveImagesEmbed(embed, post.authorDid);
        console.log(`[EMBED_RESOLVER] Resolved images:`, resolved);
      } else if (embed.$type === 'app.bsky.embed.external') {
        // External link
        resolved = this.resolveExternalEmbed(embed, post.authorDid);
      } else if (embed.$type === 'app.bsky.embed.video') {
        // Video
        resolved = this.resolveVideoEmbed(embed, post.authorDid);
      } else if (embed.$type === 'app.bsky.embed.gallery') {
        // Multi-media Gallery
        resolved = this.resolveGalleryEmbed(embed, post.authorDid);
      }

      result.set(post.uri, resolved);
      this.cache.set(post.uri, resolved);
    }

    // Fetch full post data and postGates for embedded records
    if (childUris.length > 0 && depth < this.MAX_DEPTH - 1) {
      const [childPosts, childGates] = await Promise.all([
        db
          .select()
          .from(posts)
          .leftJoin(users, eq(posts.authorDid, users.did))
          .leftJoin(postAggregations, eq(posts.uri, postAggregations.postUri))
          .where(inArray(posts.uri, childUris)),
        db
          .select()
          .from(postGates)
          .where(inArray(postGates.postUri, childUris)),
      ]);

      const postGatesByUri = new Map(
        childGates.map((g) => [g.postUri, g.embeddingRules])
      );

      const childEmbeds = new Map<string, any>();

      // Collect reply URIs to fetch their CIDs
      const replyUris = new Set<string>();
      for (const { posts: post } of childPosts) {
        if (post?.parentUri) replyUris.add(post.parentUri);
        if (post?.rootUri) replyUris.add(post.rootUri);
      }

      // Fetch CIDs for parent/root posts if needed
      const replyCids = new Map<string, string>();
      if (replyUris.size > 0) {
        const replyPosts = await db
          .select({ uri: posts.uri, cid: posts.cid })
          .from(posts)
          .where(inArray(posts.uri, Array.from(replyUris)));

        for (const rp of replyPosts) {
          replyCids.set(rp.uri, rp.cid);
        }
      }

      const childPostEmbedUris: string[] = [];
      const childViewRecords: any[] = [];

      for (const {
        posts: post,
        users: author,
        post_aggregations: agg,
      } of childPosts) {
        if (!post) continue;

        // Build author object - omit fields that are missing rather than using empty strings
        // Use handle.invalid as fallback (matches Bluesky's approach)
        const handle = author?.handle || 'handle.invalid';

        const authorView: any = {
          did: author?.did || post.authorDid,
          handle: handle,
        };

        // displayName must be a string if present, or use handle as fallback
        if (author?.displayName && typeof author.displayName === 'string') {
          authorView.displayName = author.displayName;
        } else {
          authorView.displayName = handle;
        }

        // Only include avatar if we can generate a valid URI
        if (author?.avatarUrl) {
          let avatarUri: string | undefined;
          if (author.avatarUrl.startsWith('http')) {
            avatarUri = author.avatarUrl;
          } else {
            avatarUri = this.directCidToCdnUrl(
              author.avatarUrl,
              author.did,
              'avatar'
            );
          }
          // Only include avatar field if we got a valid non-empty string URI
          if (
            avatarUri &&
            typeof avatarUri === 'string' &&
            avatarUri.trim() !== ''
          ) {
            authorView.avatar = avatarUri;
          }
        }

        // Construct full record value following app.bsky.feed.post schema
        const recordValue: any = {
          $type: 'app.bsky.feed.post',
          text: post.text || '',
          createdAt:
            post.createdAt?.toISOString() || post.indexedAt?.toISOString(),
        };

        // Include reply object with proper CIDs (only if CIDs are available)
        if (post.parentUri) {
          const rootUri = post.rootUri || post.parentUri;
          const rootCid = replyCids.get(rootUri);
          const parentCid = replyCids.get(post.parentUri);

          // Only include reply if we have the required CIDs
          if (rootCid && parentCid) {
            recordValue.reply = {
              root: { uri: rootUri, cid: rootCid },
              parent: { uri: post.parentUri, cid: parentCid },
            };
          }
        }

        // Include tags if present
        if (post.tags && Array.isArray(post.tags) && post.tags.length > 0) {
          recordValue.tags = post.tags;
        }

        // Include RAW embed in record value (lexical form, not hydrated view)
        if (post.embed) {
          recordValue.embed = post.embed;
        }

        // Create viewRecord structure following AT Protocol spec
        const viewRecord: any = {
          $type: 'app.bsky.embed.record#viewRecord',
          uri: post.uri,
          cid: post.cid,
          author: authorView,
          value: recordValue,
          indexedAt: post.indexedAt?.toISOString(),
          likeCount: agg?.likeCount || 0,
          replyCount: agg?.replyCount || 0,
          repostCount: agg?.repostCount || 0,
          quoteCount: agg?.quoteCount || 0,
        };

        // Track if this child post has embeds for recursive resolution
        if (post.embed && depth + 1 < this.MAX_DEPTH) {
          childPostEmbedUris.push(post.uri);
        }

        childEmbeds.set(post.uri, viewRecord);
        childViewRecords.push({ uri: post.uri, viewRecord });
      }

      // Recursively resolve embeds in child posts (for quote-of-quote scenarios)
      if (childPostEmbedUris.length > 0) {
        const nestedEmbeds = await this.resolveEmbeds(
          childPostEmbedUris,
          depth + 1,
          visited,
          dataLoader
        );

        // Attach HYDRATED view embeds to viewRecords.embeds array (not value.embed)
        for (const { uri, viewRecord } of childViewRecords) {
          if (nestedEmbeds.has(uri)) {
            const resolved = nestedEmbeds.get(uri);
            if (resolved) {
              // Add hydrated view to embeds array
              viewRecord.embeds = [resolved];
            }
          }
        }
      }

      // Update parent embeds with resolved children
      console.log(
        `[EMBED_RESOLVER] Updating ${result.size} parent embeds with ${childEmbeds.size} resolved children`
      );
      for (const [uri, embed] of Array.from(result.entries())) {
        if (embed && embed.$type === 'app.bsky.embed.record#view') {
          const recordUri = embed.record?.uri;
          const gateRules = recordUri
            ? postGatesByUri.get(recordUri)
            : undefined;
          const isDetached = Boolean(
            gateRules?.detachedEmbeddingUris?.includes(uri)
          );
          if (recordUri && isDetached) {
            embed.record = {
              $type: 'app.bsky.embed.record#viewDetached',
              uri: recordUri,
              detached: true,
            };
          } else if (recordUri && childEmbeds.has(recordUri)) {
            embed.record = childEmbeds.get(recordUri);
          }
        } else if (
          embed &&
          embed.$type === 'app.bsky.embed.recordWithMedia#view'
        ) {
          const recordUri = embed.record?.record?.uri;
          const gateRules = recordUri
            ? postGatesByUri.get(recordUri)
            : undefined;
          const isDetached = Boolean(
            gateRules?.detachedEmbeddingUris?.includes(uri)
          );
          if (recordUri && isDetached) {
            embed.record.record = {
              $type: 'app.bsky.embed.record#viewDetached',
              uri: recordUri,
              detached: true,
            };
          } else if (recordUri && childEmbeds.has(recordUri)) {
            embed.record.record = childEmbeds.get(recordUri);
          }
        }
      }
    }

    return result;
  }

  private resolveImagesEmbed(embed: any, authorDid: string): ResolvedEmbed {
    console.log(
      `[EMBED_RESOLVER] resolveImagesEmbed called with:`,
      JSON.stringify(embed).substring(0, 200)
    );
    const result = {
      $type: 'app.bsky.embed.images#view',
      images: (embed.images || [])
        .map((img: any) => {
          console.log(
            `[EMBED_RESOLVER] Processing image:`,
            JSON.stringify(img).substring(0, 150)
          );
          const thumb = this.blobToCdnUrl(
            img.image,
            authorDid,
            'feed_thumbnail'
          );
          const fullsize = this.blobToCdnUrl(
            img.image,
            authorDid,
            'feed_fullsize'
          );

          console.log(
            `[EMBED_RESOLVER] Blob URLs - thumb: ${thumb}, fullsize: ${fullsize}`
          );

          // Only include images with valid URLs
          if (!thumb || !fullsize) {
            console.log(`[EMBED_RESOLVER] Skipping image - invalid URLs`);
            return null;
          }

          return {
            thumb,
            fullsize,
            alt: img.alt || '',
            aspectRatio: img.aspectRatio,
          };
        })
        .filter((img: any) => img !== null), // Filter out null entries
    };
    console.log(
      `[EMBED_RESOLVER] Final result has ${result.images.length} images`
    );
    return result;
  }

  private resolveExternalEmbed(embed: any, authorDid: string): ResolvedEmbed {
    const thumbUrl = embed.external?.thumb
      ? this.blobToCdnUrl(embed.external.thumb, authorDid, 'feed_thumbnail')
      : undefined;

    const external: any = {
      uri: embed.external?.uri || '',
      title: embed.external?.title || '',
      description: embed.external?.description || '',
    };

    // Only include thumb if we have a valid URL
    if (thumbUrl && thumbUrl.length > 0) {
      external.thumb = thumbUrl;
    }

    return {
      $type: 'app.bsky.embed.external#view',
      external,
    };
  }

  private resolveVideoEmbed(embed: any, authorDid: string): ResolvedEmbed {
    const cid = embed.video?.ref?.$link || embed.video?.ref || '';

    // Generate playlist and thumbnail URLs using VideoUriBuilder
    const playlist = this.videoUriBuilder.playlist({ did: authorDid, cid });
    const thumbnailFromEmbed = embed.thumbnail
      ? this.blobToCdnUrl(embed.thumbnail, authorDid, 'feed_thumbnail')
      : undefined;

    // Use video URI builder thumbnail as fallback if embed thumbnail is missing
    const thumbnail =
      thumbnailFromEmbed ||
      this.videoUriBuilder.thumbnail({ did: authorDid, cid });

    return {
      $type: 'app.bsky.embed.video#view',
      cid,
      playlist, // Required field - must be a valid URL
      thumbnail,
      alt: embed.alt || '',
      aspectRatio: embed.aspectRatio,
    };
  }

  private resolveGalleryEmbed(embed: any, authorDid: string): ResolvedEmbed {
    const items = (embed.items || [])
      .map((item: any) => {
        const thumbnail = this.blobToCdnUrl(
          item.image,
          authorDid,
          'feed_thumbnail'
        );
        const fullsize = this.blobToCdnUrl(
          item.image,
          authorDid,
          'feed_fullsize'
        );
        if (!thumbnail || !fullsize) {
          return null;
        }
        return {
          $type: 'app.bsky.embed.gallery#viewImage',
          thumbnail,
          fullsize,
          alt: item.alt || '',
          aspectRatio: item.aspectRatio || { width: 1, height: 1 },
        };
      })
      .filter((img: any) => img !== null);

    return {
      $type: 'app.bsky.embed.gallery#view',
      items,
    };
  }

  private resolveMediaEmbed(media: any, authorDid: string): any {
    if (!media) return undefined;

    if (media.$type === 'app.bsky.embed.images') {
      return this.resolveImagesEmbed(media, authorDid);
    } else if (media.$type === 'app.bsky.embed.external') {
      return this.resolveExternalEmbed(media, authorDid);
    } else if (media.$type === 'app.bsky.embed.video') {
      return this.resolveVideoEmbed(media, authorDid);
    } else if (media.$type === 'app.bsky.embed.gallery') {
      return this.resolveGalleryEmbed(media, authorDid);
    }

    return undefined;
  }

  private blobToCdnUrl(
    blob: any,
    did: string,
    preset:
      | 'feed_thumbnail'
      | 'feed_fullsize'
      | 'avatar'
      | 'banner' = 'feed_thumbnail'
  ): string | undefined {
    if (!blob || !blob.ref) return undefined;

    let cid: string;

    // Handle different blob ref formats
    if (typeof blob.ref === 'string') {
      cid = blob.ref;
    } else if (blob.ref.$link) {
      cid = blob.ref.$link;
    } else if (blob.ref.code && blob.ref.bytes) {
      // Handle Uint8Array serialized as object from database
      // Convert bytes object to Uint8Array
      const bytesObj = blob.ref.bytes;
      const bytesArray = new Uint8Array(
        Object.keys(bytesObj).map((k) => bytesObj[k])
      );

      try {
        // Parse the bytes as a CID
        const cidObj = CID.decode(bytesArray);
        cid = cidObj.toString();
      } catch (error) {
        console.error(
          `[EMBED_RESOLVER] Failed to decode CID from bytes:`,
          error
        );
        return undefined;
      }
    } else {
      console.error(`[EMBED_RESOLVER] Unknown blob ref format:`, blob.ref);
      return undefined;
    }

    // Check for the string "undefined" which can happen with improper data extraction
    if (!cid || cid === 'undefined') return undefined;

    // Convert multihash to proper CID if needed
    if (!cid.startsWith('baf')) {
      const converted = this.multihashToCid(cid);
      if (!converted) {
        console.error(
          `[EMBED_RESOLVER] Failed to convert multihash to CID: ${cid}`
        );
        return undefined;
      }
      cid = converted;
    }

    // Use local image proxy to fetch from Bluesky CDN
    return `/img/${preset}/plain/${did}/${cid}@jpeg`;
  }

  // Transform a plain CID string (as stored in database) to CDN URL
  private directCidToCdnUrl(
    cid: string,
    did: string,
    preset:
      | 'feed_thumbnail'
      | 'feed_fullsize'
      | 'avatar'
      | 'banner' = 'feed_thumbnail'
  ): string | undefined {
    // Check for falsy values and the literal string "undefined"
    if (!cid || cid === 'undefined') return undefined;

    // Convert multihash to proper CID if needed
    let finalCid = cid;
    if (!cid.startsWith('baf')) {
      const converted = this.multihashToCid(cid);
      if (!converted) {
        console.error(
          `[EMBED_RESOLVER] Failed to convert multihash to CID: ${cid}`
        );
        return undefined;
      }
      finalCid = converted;
    }

    // Use local image proxy to fetch from Bluesky CDN
    return `/img/${preset}/plain/${did}/${finalCid}@jpeg`;
  }

  /**
   * Clear the embed cache
   */
  clearCache() {
    this.cache.clear();
  }
}
