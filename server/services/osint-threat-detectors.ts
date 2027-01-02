/**
 * Research-Backed Social Media Threat, Cyber-Mobbing, Harassment & CIB Detectors
 *
 * Implements peer-reviewed & production Trust & Safety heuristics:
 * 1. Cyber Mobbing / Dogpiling / Raid Detector:
 *    - Hostile Engagement Ratio: (replies + 2 * quotes) / (max(likes, 1) + reposts)
 *    - Social-Graph Distance Influx: 1-hop vs 2-hop vs >=3-hop stranger responder ratio
 *    - Core-Periphery Instigator Hub Discovery: common quote-post / followed ringleader hub H
 *    - Hawkes Self-Exciting Branching / Peak Velocity Acceleration & Lexical Shingle Homogeneity
 *    - Hit-and-Run Tombstoning (rapid post/reply deletion after notification delivery)
 *    - Victim Defensive Distress Signals (postgate quote-detachment, threadgate lock, blocks, target deletion)
 *
 * 2. Coordinated Inauthentic Behavior (CIB) Network Projector (Pacheco et al. + CooRnet):
 *    - Giglietto/Luceri CooRnet data-driven Delta-t synchronization threshold (top 10% fastest -> median 50% share span)
 *    - Multimodal Bipartite Action Graph (co-targets, co-URLs/domains/UTMs/selectors, co-pHash images)
 *    - TF-IDF / Inverse-Popularity Weighted One-Mode Actor-Actor Projection + Cosine/Jaccard pruning
 *    - Connected-Component Community Extraction + Power-Iteration Eigenvector Centrality & Timing Entropy
 *
 * 3. ATProto Harassment & Evasion Heuristics:
 *    - Block-Evasion Sockpuppet Correlation (post-block interactions sharing PDS host, PLC rotationKey, TID clockId, or burner genesis)
 *    - Weaponized Public Lists & Starter-Pack Targeting Bursts (including deleted hit-and-run listitems)
 */

import { and, desc, eq, gte, inArray, or, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  blocks,
  follows,
  listItems,
  lists,
  osintArtifacts,
  osintIdentityEvents,
  osintMediaForensics,
  osintTimingSignals,
  osintTombstones,
  postAggregations,
  postGates,
  posts,
  quotes,
  starterPacks,
  threadGates,
} from '@shared/schema';
import { buildTextShingleVector, cosineSimilarity } from './osint-intelligence';

const HARASSMENT_LIST_TERMS = [
  'target',
  'raid',
  'cringe',
  'lolcow',
  'harass',
  'brigade',
  'enemy',
  'enemies',
  'dunk',
  'expose',
  'clown',
  'ratio',
  'mob',
  'watch',
  'shame',
];

export interface DogpileAnalysisResult {
  targetUri: string;
  targetDid: string;
  targetPostDeleted: boolean;
  targetTextPreview: string;
  metrics: {
    likeCount: number;
    repostCount: number;
    replyCount: number;
    quoteCount: number;
    observedResponderEvents: number;
    distinctResponders: number;
    pileOnScore: number;
    quoteToLikeRatio: number;
  };
  socialDistance: {
    hop1Count: number;
    hop2Count: number;
    strangerCount: number;
    strangerRatio: number;
    strangerDids: string[];
  };
  instigatorHubs: Array<{
    hubDid: string;
    raiderFollowerCount: number;
    raiderFollowShare: number;
    quoteUri: string | null;
    quotedBeforeWave: boolean;
  }>;
  temporalAndLexical: {
    peakEventsPerMinute: number;
    hawkesBranchingEstimate: number;
    meanPairwiseSimilarity: number;
    lexicalEntropyBits: number;
  };
  hitAndRunTombstones: Array<{
    uri: string;
    repoDid: string;
    collection: string;
    textPreview: string;
    lifetimeSeconds: number | null;
    deletedInRev: string | null;
    deleteCommitCid: string | null;
  }>;
  victimMitigations: {
    detachedQuotesOrDisabledEmbeds: boolean;
    lockedThreadGate: boolean;
    blockedRespondersCount: number;
    deletedTargetPost: boolean;
  };
  threatScore: number;
  classification:
    | 'coordinated_raid'
    | 'quote_dunk_pileon'
    | 'harassment_swarm'
    | 'elevated_controversy'
    | 'organic';
  triggeredHeuristics: string[];
}

export interface CoordinatedClusterNode {
  did: string;
  weightedDegree: number;
  eigenvectorCentrality: number;
  role: 'core_coordinator' | 'bridge_amplifier' | 'periphery_participant';
  interArrivalEntropyBits: number | null;
  tidClockIds: number[];
  pdsHosts: string[];
}

export interface CoordinatedClusterReport {
  clusterId: string;
  memberCount: number;
  edgeCount: number;
  totalCoActions: number;
  meanSimilarity: number;
  sharedInfrastructure: {
    sharedPdsHosts: string[];
    sharedKeys: string[];
    sharedTidClockIds: number[];
  };
  members: CoordinatedClusterNode[];
  edges: Array<{
    actorA: string;
    actorB: string;
    coActionCount: number;
    tfidfWeight: number;
    jaccardSimilarity: number;
    cosineSimilarity: number;
    sampleActions: string[];
  }>;
}

function computeShannonEntropy(buckets: Map<string, number>): number {
  let total = 0;
  for (const c of buckets.values()) total += c;
  if (total <= 0) return 0;
  let h = 0;
  for (const c of buckets.values()) {
    if (c <= 0) continue;
    const p = c / total;
    h -= p * Math.log2(p);
  }
  return Number(h.toFixed(4));
}

function computeInterArrivalEntropy(timestampsMs: number[]): number | null {
  if (timestampsMs.length < 3) return null;
  const sorted = [...timestampsMs].sort((a, b) => a - b);
  const bins = new Map<string, number>();
  for (let i = 1; i < sorted.length; i++) {
    const deltaSec = Math.max(
      0,
      Math.round((sorted[i] - sorted[i - 1]) / 1000)
    );
    // Bucket into 5-second quantized intervals to expose periodic bot timers
    const binKey = String(Math.floor(deltaSec / 5) * 5);
    bins.set(binKey, (bins.get(binKey) || 0) + 1);
  }
  return computeShannonEntropy(bins);
}

/**
 * Compute power-iteration eigenvector centrality on an undirected weighted graph.
 */
function computeEigenvectorCentrality(
  nodes: string[],
  edges: Array<{ actorA: string; actorB: string; tfidfWeight: number }>
): Map<string, number> {
  const n = nodes.length;
  const result = new Map<string, number>();
  if (n === 0) return result;
  if (n === 1) {
    result.set(nodes[0], 1);
    return result;
  }

  const idxOf = new Map<string, number>(nodes.map((d, i) => [d, i]));
  const adj: Array<Array<{ to: number; w: number }>> = Array.from(
    { length: n },
    () => []
  );
  for (const e of edges) {
    const u = idxOf.get(e.actorA);
    const v = idxOf.get(e.actorB);
    if (u === undefined || v === undefined) continue;
    adj[u].push({ to: v, w: e.tfidfWeight });
    adj[v].push({ to: u, w: e.tfidfWeight });
  }

  let vec = new Array<number>(n).fill(1 / Math.sqrt(n));
  for (let iter = 0; iter < 20; iter++) {
    const next = new Array<number>(n).fill(0);
    for (let u = 0; u < n; u++) {
      let s = 0;
      for (const edge of adj[u]) {
        s += edge.w * vec[edge.to];
      }
      next[u] = s + 1e-6 * vec[u];
    }
    let normSq = 0;
    for (const val of next) normSq += val * val;
    const norm = Math.sqrt(normSq) || 1;
    vec = next.map((v) => v / norm);
  }

  const maxVal = Math.max(...vec, 1e-9);
  for (let i = 0; i < n; i++) {
    result.set(nodes[i], Number((vec[i] / maxVal).toFixed(4)));
  }
  return result;
}

class OsintThreatDetectorsService {
  /**
   * 1. Cyber Mobbing, Dogpiling & Quote-Post Raid Detector
   */
  async detectDogpilesAndRaids(params: {
    targetUri?: string;
    targetDid?: string;
    minInteractions?: number;
    limit?: number;
  }): Promise<{ incidents: DogpileAnalysisResult[] }> {
    const minInteractions = Math.max(1, params.minInteractions ?? 3);
    const limit = Math.min(50, Math.max(1, params.limit ?? 15));

    // Resolve candidate target posts (both live posts AND deleted victim posts in osint_tombstones!)
    const candidateTargets: Array<{
      uri: string;
      authorDid: string;
      text: string;
      deleted: boolean;
      createdAt: Date;
      metricsAtDeletion?: {
        likeCount?: number;
        repostCount?: number;
        replyCount?: number;
        quoteCount?: number;
      };
    }> = [];

    if (params.targetUri) {
      const [live] = await db
        .select()
        .from(posts)
        .where(eq(posts.uri, params.targetUri))
        .limit(1);
      if (live) {
        candidateTargets.push({
          uri: live.uri,
          authorDid: live.authorDid,
          text: live.text,
          deleted: false,
          createdAt: live.createdAt,
        });
      } else {
        const [tomb] = await db
          .select()
          .from(osintTombstones)
          .where(eq(osintTombstones.uri, params.targetUri))
          .orderBy(desc(osintTombstones.deletedAt))
          .limit(1);
        if (tomb) {
          const snap = (tomb.recordSnapshot || {}) as {
            text?: string;
            metricsAtDeletion?: {
              likeCount?: number;
              repostCount?: number;
              replyCount?: number;
              quoteCount?: number;
            };
          };
          candidateTargets.push({
            uri: tomb.uri,
            authorDid: tomb.repoDid,
            text: typeof snap.text === 'string' ? snap.text : '',
            deleted: true,
            createdAt: tomb.originalCreatedAt || tomb.deletedAt,
            metricsAtDeletion: snap.metricsAtDeletion,
          });
        }
      }
    } else if (params.targetDid) {
      const liveAuthorPosts = await db
        .select()
        .from(posts)
        .where(eq(posts.authorDid, params.targetDid))
        .orderBy(desc(posts.createdAt))
        .limit(30);
      for (const p of liveAuthorPosts) {
        candidateTargets.push({
          uri: p.uri,
          authorDid: p.authorDid,
          text: p.text,
          deleted: false,
          createdAt: p.createdAt,
        });
      }
      const deletedAuthorPosts = await db
        .select()
        .from(osintTombstones)
        .where(
          and(
            eq(osintTombstones.repoDid, params.targetDid),
            eq(osintTombstones.collection, 'app.bsky.feed.post')
          )
        )
        .orderBy(desc(osintTombstones.deletedAt))
        .limit(15);
      for (const t of deletedAuthorPosts) {
        if (candidateTargets.some((c) => c.uri === t.uri)) continue;
        const snap = (t.recordSnapshot || {}) as {
          text?: string;
          metricsAtDeletion?: {
            likeCount?: number;
            repostCount?: number;
            replyCount?: number;
            quoteCount?: number;
          };
        };
        candidateTargets.push({
          uri: t.uri,
          authorDid: t.repoDid,
          text: typeof snap.text === 'string' ? snap.text : '',
          deleted: true,
          createdAt: t.originalCreatedAt || t.deletedAt,
          metricsAtDeletion: snap.metricsAtDeletion,
        });
      }
    } else {
      // Discover posts with the highest (replyCount + quoteCount) activity
      const activeAggs = await db
        .select()
        .from(postAggregations)
        .where(
          gte(
            sql`${postAggregations.replyCount} + ${postAggregations.quoteCount}`,
            minInteractions
          )
        )
        .orderBy(
          desc(
            sql`${postAggregations.replyCount} + 2 * ${postAggregations.quoteCount}`
          )
        )
        .limit(40);

      const uris = activeAggs.map((a) => a.postUri);
      // Also check osint_timing_signals targets in case replies/quotes hit a deleted post
      const signalTargets = await db
        .select({
          targetUri: osintTimingSignals.targetUri,
          cnt: sql<number>`COUNT(*)::int`,
        })
        .from(osintTimingSignals)
        .where(
          sql`${osintTimingSignals.targetUri} LIKE 'at://%/app.bsky.feed.post/%'`
        )
        .groupBy(osintTimingSignals.targetUri)
        .having(gte(sql`COUNT(*)`, minInteractions))
        .limit(30);

      const allUris = Array.from(
        new Set([
          ...uris,
          ...signalTargets
            .map((s) => s.targetUri)
            .filter((u): u is string => Boolean(u)),
        ])
      );

      if (allUris.length > 0) {
        const liveRows = await db
          .select()
          .from(posts)
          .where(inArray(posts.uri, allUris));
        const liveSet = new Set(liveRows.map((r) => r.uri));
        for (const r of liveRows) {
          candidateTargets.push({
            uri: r.uri,
            authorDid: r.authorDid,
            text: r.text,
            deleted: false,
            createdAt: r.createdAt,
          });
        }
        const missing = allUris.filter((u) => !liveSet.has(u));
        if (missing.length > 0) {
          const tombs = await db
            .select()
            .from(osintTombstones)
            .where(inArray(osintTombstones.uri, missing));
          for (const t of tombs) {
            if (candidateTargets.some((c) => c.uri === t.uri)) continue;
            const snap = (t.recordSnapshot || {}) as {
              text?: string;
              metricsAtDeletion?: {
                likeCount?: number;
                repostCount?: number;
                replyCount?: number;
                quoteCount?: number;
              };
            };
            candidateTargets.push({
              uri: t.uri,
              authorDid: t.repoDid,
              text: typeof snap.text === 'string' ? snap.text : '',
              deleted: true,
              createdAt: t.originalCreatedAt || t.deletedAt,
              metricsAtDeletion: snap.metricsAtDeletion,
            });
          }
        }
      }
    }

    const incidents: DogpileAnalysisResult[] = [];

    for (const target of candidateTargets) {
      const analysis = await this.analyzeSingleTargetDogpile(target);
      if (
        params.targetUri ||
        analysis.metrics.observedResponderEvents >= minInteractions
      ) {
        incidents.push(analysis);
      }
    }

    incidents.sort((a, b) => b.threatScore - a.threatScore);
    return { incidents: incidents.slice(0, limit) };
  }

  private async analyzeSingleTargetDogpile(target: {
    uri: string;
    authorDid: string;
    text: string;
    deleted: boolean;
    createdAt: Date;
    metricsAtDeletion?: {
      likeCount?: number;
      repostCount?: number;
      replyCount?: number;
      quoteCount?: number;
    };
  }): Promise<DogpileAnalysisResult> {
    const [
      aggRows,
      liveReplies,
      quoteRows,
      allRepoTombstones,
      pGateRows,
      tGateRows,
      victimBlocks,
      target1HopFollows,
    ] = await Promise.all([
      db
        .select()
        .from(postAggregations)
        .where(eq(postAggregations.postUri, target.uri))
        .limit(1),
      db
        .select({
          uri: posts.uri,
          authorDid: posts.authorDid,
          text: posts.text,
          createdAt: posts.createdAt,
        })
        .from(posts)
        .where(
          or(eq(posts.parentUri, target.uri), eq(posts.rootUri, target.uri))
        )
        .limit(500),
      db
        .select()
        .from(quotes)
        .where(eq(quotes.quotedUri, target.uri))
        .limit(500),
      db
        .select()
        .from(osintTombstones)
        .where(eq(osintTombstones.collection, 'app.bsky.feed.post'))
        .orderBy(desc(osintTombstones.deletedAt))
        .limit(500),
      db
        .select()
        .from(postGates)
        .where(eq(postGates.postUri, target.uri))
        .limit(1),
      db
        .select()
        .from(threadGates)
        .where(eq(threadGates.postUri, target.uri))
        .limit(1),
      db
        .select()
        .from(blocks)
        .where(eq(blocks.blockerDid, target.authorDid))
        .limit(500),
      db
        .select({
          followerDid: follows.followerDid,
          followingDid: follows.followingDid,
        })
        .from(follows)
        .where(
          or(
            eq(follows.followerDid, target.authorDid),
            eq(follows.followingDid, target.authorDid)
          )
        )
        .limit(2000),
    ]);

    // Fetch live quote post texts & authors
    const quoteUris = quoteRows.map((q) => q.postUri);
    const liveQuotePosts =
      quoteUris.length > 0
        ? await db
            .select({
              uri: posts.uri,
              authorDid: posts.authorDid,
              text: posts.text,
              createdAt: posts.createdAt,
            })
            .from(posts)
            .where(inArray(posts.uri, quoteUris))
        : [];

    // Identify tombstoned replies & quote-posts targeting target.uri ("hit-and-run deletes")
    const hitAndRunTombstones: DogpileAnalysisResult['hitAndRunTombstones'] =
      [];
    for (const t of allRepoTombstones) {
      if (t.repoDid === target.authorDid) continue;
      const snap = (t.recordSnapshot || {}) as Record<string, unknown>;
      const parentUri =
        typeof snap.parentUri === 'string' ? snap.parentUri : '';
      const rootUri = typeof snap.rootUri === 'string' ? snap.rootUri : '';
      const embedStr = snap.embed ? JSON.stringify(snap.embed) : '';
      const isReplyOrQuoteToTarget =
        parentUri === target.uri ||
        rootUri === target.uri ||
        embedStr.includes(target.uri);

      if (isReplyOrQuoteToTarget) {
        const lifetimeSeconds = t.originalCreatedAt
          ? Math.max(
              0,
              Math.round(
                (t.deletedAt.getTime() - t.originalCreatedAt.getTime()) / 1000
              )
            )
          : null;
        hitAndRunTombstones.push({
          uri: t.uri,
          repoDid: t.repoDid,
          collection: t.collection,
          textPreview:
            typeof snap.text === 'string' ? snap.text.slice(0, 240) : '',
          lifetimeSeconds,
          deletedInRev: t.deletedInRev,
          deleteCommitCid: t.deleteCommitCid,
        });
      }
    }

    const responderEvents: Array<{
      uri: string;
      did: string;
      text: string;
      tsMs: number;
      kind: 'reply' | 'quote' | 'tombstone';
    }> = [];

    for (const r of liveReplies) {
      if (r.authorDid === target.authorDid) continue;
      responderEvents.push({
        uri: r.uri,
        did: r.authorDid,
        text: r.text,
        tsMs: r.createdAt.getTime(),
        kind: 'reply',
      });
    }
    for (const q of liveQuotePosts) {
      if (q.authorDid === target.authorDid) continue;
      responderEvents.push({
        uri: q.uri,
        did: q.authorDid,
        text: q.text,
        tsMs: q.createdAt.getTime(),
        kind: 'quote',
      });
    }
    for (const ht of hitAndRunTombstones) {
      responderEvents.push({
        uri: ht.uri,
        did: ht.repoDid,
        text: ht.textPreview,
        tsMs: Date.now(),
        kind: 'tombstone',
      });
    }

    const distinctResponders = Array.from(
      new Set(responderEvents.map((e) => e.did))
    );

    const agg = aggRows[0];
    const delMetrics = target.metricsAtDeletion;
    const likeCount = agg?.likeCount ?? delMetrics?.likeCount ?? 0;
    const repostCount = agg?.repostCount ?? delMetrics?.repostCount ?? 0;
    const replyCount = Math.max(
      agg?.replyCount ?? delMetrics?.replyCount ?? 0,
      liveReplies.filter((r) => r.authorDid !== target.authorDid).length +
        hitAndRunTombstones.length
    );
    const quoteCount = Math.max(
      agg?.quoteCount ?? delMetrics?.quoteCount ?? 0,
      liveQuotePosts.length
    );

    const pileOnScore = Number(
      (
        (replyCount + 2 * quoteCount) /
        (Math.max(likeCount, 1) + repostCount)
      ).toFixed(3)
    );
    const quoteToLikeRatio = Number(
      (quoteCount / Math.max(likeCount, 1)).toFixed(3)
    );

    // Compute 1-hop vs 2-hop vs >=3-hop social distance for all distinctResponders
    const hop1Set = new Set<string>();
    for (const f of target1HopFollows) {
      if (f.followerDid !== target.authorDid) hop1Set.add(f.followerDid);
      if (f.followingDid !== target.authorDid) hop1Set.add(f.followingDid);
    }

    const nonHop1Responders = distinctResponders.filter((d) => !hop1Set.has(d));
    const hop2Set = new Set<string>();
    const raiderOutboundFollows: Array<{
      followerDid: string;
      followingDid: string;
    }> = [];

    if (nonHop1Responders.length > 0) {
      const responderFollowRows = await db
        .select({
          followerDid: follows.followerDid,
          followingDid: follows.followingDid,
        })
        .from(follows)
        .where(
          or(
            inArray(follows.followerDid, nonHop1Responders),
            inArray(follows.followingDid, nonHop1Responders)
          )
        )
        .limit(4000);

      for (const rf of responderFollowRows) {
        if (nonHop1Responders.includes(rf.followerDid)) {
          raiderOutboundFollows.push(rf);
          if (hop1Set.has(rf.followingDid)) {
            hop2Set.add(rf.followerDid);
          }
        }
        if (
          nonHop1Responders.includes(rf.followingDid) &&
          hop1Set.has(rf.followerDid)
        ) {
          hop2Set.add(rf.followingDid);
        }
      }
    }

    let hop1Count = 0;
    let hop2Count = 0;
    const strangerDids: string[] = [];
    for (const d of distinctResponders) {
      if (hop1Set.has(d)) hop1Count++;
      else if (hop2Set.has(d)) hop2Count++;
      else strangerDids.push(d);
    }
    const strangerCount = strangerDids.length;
    const strangerRatio =
      distinctResponders.length > 0
        ? Number((strangerCount / distinctResponders.length).toFixed(3))
        : 0;

    // Core-Periphery Instigator Hub Discovery:
    // Find accounts H != target.authorDid followed by stranger raiders (especially if H quoted target.uri!)
    const hubFollowers = new Map<string, Set<string>>();
    const strangerSet = new Set(strangerDids);
    for (const rf of raiderOutboundFollows) {
      if (!strangerSet.has(rf.followerDid)) continue;
      if (rf.followingDid === target.authorDid) continue;
      const set = hubFollowers.get(rf.followingDid) || new Set<string>();
      set.add(rf.followerDid);
      hubFollowers.set(rf.followingDid, set);
    }

    const quoteByAuthor = new Map<string, { uri: string; tsMs: number }>();
    for (const qp of liveQuotePosts) {
      if (!quoteByAuthor.has(qp.authorDid)) {
        quoteByAuthor.set(qp.authorDid, {
          uri: qp.uri,
          tsMs: qp.createdAt.getTime(),
        });
      }
    }

    const earliestReplyMs =
      responderEvents.length > 0
        ? Math.min(...responderEvents.map((e) => e.tsMs))
        : Date.now();
    const medianWaveMs =
      responderEvents.length > 0
        ? [...responderEvents].sort((a, b) => a.tsMs - b.tsMs)[
            Math.floor(responderEvents.length / 2)
          ].tsMs
        : earliestReplyMs;

    const instigatorHubs: DogpileAnalysisResult['instigatorHubs'] = Array.from(
      hubFollowers.entries()
    )
      .filter(([hubDid, fset]) => fset.size >= 2 || quoteByAuthor.has(hubDid))
      .map(([hubDid, fset]) => {
        const qInfo = quoteByAuthor.get(hubDid);
        return {
          hubDid,
          raiderFollowerCount: fset.size,
          raiderFollowShare:
            strangerCount > 0
              ? Number((fset.size / strangerCount).toFixed(3))
              : 0,
          quoteUri: qInfo?.uri || null,
          quotedBeforeWave: qInfo ? qInfo.tsMs <= medianWaveMs + 5000 : false,
        };
      })
      .filter(
        (h) =>
          h.raiderFollowerCount >= 2 ||
          (Boolean(h.quoteUri) && h.raiderFollowerCount >= 1)
      )
      .sort(
        (a, b) =>
          Number(Boolean(b.quoteUri)) - Number(Boolean(a.quoteUri)) ||
          b.raiderFollowerCount - a.raiderFollowerCount
      )
      .slice(0, 5);

    // Velocity, Hawkes branching estimate & Lexical Shingle Homogeneity
    const minuteBuckets = new Map<number, number>();
    for (const ev of responderEvents) {
      const minKey = Math.floor(ev.tsMs / 60_000);
      minuteBuckets.set(minKey, (minuteBuckets.get(minKey) || 0) + 1);
    }
    const peakEventsPerMinute =
      minuteBuckets.size > 0 ? Math.max(...minuteBuckets.values()) : 0;
    const hawkesBranchingEstimate =
      quoteCount > 0
        ? Number((replyCount / (quoteCount + 1)).toFixed(3))
        : Number(
            (peakEventsPerMinute / Math.max(1, minuteBuckets.size)).toFixed(3)
          );

    const vectors = responderEvents
      .slice(0, 60)
      .map((e) => buildTextShingleVector(e.text))
      .filter((v) => v.size > 0);
    let simSum = 0;
    let simPairs = 0;
    for (let i = 0; i < vectors.length; i++) {
      for (let j = i + 1; j < vectors.length; j++) {
        simSum += cosineSimilarity(vectors[i], vectors[j]);
        simPairs++;
      }
    }
    const meanPairwiseSimilarity =
      simPairs > 0 ? Number((simSum / simPairs).toFixed(4)) : 0;

    const tokenDist = new Map<string, number>();
    for (const ev of responderEvents) {
      for (const tok of ev.text.toLowerCase().split(/\s+/)) {
        if (tok.length >= 3) {
          tokenDist.set(tok, (tokenDist.get(tok) || 0) + 1);
        }
      }
    }
    const lexicalEntropyBits = computeShannonEntropy(tokenDist);

    // Victim defensive distress mitigations
    const pGate = pGateRows[0];
    const pGateRules = pGate?.embeddingRules as
      | { disableRule?: string; detachedEmbeddingUris?: string[] }
      | Array<unknown>
      | undefined;
    const detachedQuotesOrDisabledEmbeds = Boolean(
      pGate &&
      ((Array.isArray(pGateRules) && pGateRules.length > 0) ||
        (pGateRules &&
          !Array.isArray(pGateRules) &&
          (Boolean(pGateRules.disableRule) ||
            (Array.isArray(pGateRules.detachedEmbeddingUris) &&
              pGateRules.detachedEmbeddingUris.length > 0))))
    );
    const lockedThreadGate = Boolean(tGateRows[0]);
    const responderSet = new Set(distinctResponders);
    const blockedRespondersCount = victimBlocks.filter((b) =>
      responderSet.has(b.blockedDid)
    ).length;

    // Composite threat scoring & heuristic explanations
    let score = 0;
    const triggeredHeuristics: string[] = [];

    if (pileOnScore >= 2.0 && replyCount + quoteCount >= 3) {
      score += Math.min(28, Math.round(pileOnScore * 6));
      triggeredHeuristics.push(
        `hostile_engagement_ratio(pileOnScore=${pileOnScore})`
      );
    }
    if (quoteToLikeRatio >= 1.0 && quoteCount >= 2) {
      score += 15;
      triggeredHeuristics.push(
        `quote_dunk_asymmetry(quoteToLike=${quoteToLikeRatio})`
      );
    }
    if (strangerRatio >= 0.75 && strangerCount >= 3) {
      score += 22;
      triggeredHeuristics.push(
        `out_of_network_stranger_surge(${Math.round(strangerRatio * 100)}%_>=3hop)`
      );
    }
    if (instigatorHubs.length > 0) {
      const topHub = instigatorHubs[0];
      score += topHub.quoteUri ? 22 : 14;
      triggeredHeuristics.push(
        `core_periphery_instigator_hub(${topHub.hubDid},followers=${topHub.raiderFollowerCount}${
          topHub.quoteUri ? ',quoted_target' : ''
        })`
      );
    }
    if (hitAndRunTombstones.length > 0) {
      score += Math.min(18, hitAndRunTombstones.length * 6);
      triggeredHeuristics.push(
        `hit_and_run_tombstoning(deletedRepliesOrQuotes=${hitAndRunTombstones.length})`
      );
    }
    if (meanPairwiseSimilarity >= 0.35 && vectors.length >= 3) {
      score += 12;
      triggeredHeuristics.push(
        `low_entropy_template_swarm(similarity=${meanPairwiseSimilarity})`
      );
    }
    if (
      detachedQuotesOrDisabledEmbeds ||
      lockedThreadGate ||
      blockedRespondersCount > 0 ||
      target.deleted
    ) {
      score += 12;
      triggeredHeuristics.push(
        `victim_defensive_mitigation(postgate=${detachedQuotesOrDisabledEmbeds},threadgate=${lockedThreadGate},blocks=${blockedRespondersCount},deleted=${target.deleted})`
      );
    }

    const threatScore = Math.min(100, score);
    let classification: DogpileAnalysisResult['classification'] = 'organic';
    if (
      threatScore >= 65 &&
      instigatorHubs.length > 0 &&
      strangerRatio >= 0.6
    ) {
      classification = 'coordinated_raid';
    } else if (
      threatScore >= 50 &&
      quoteCount >= 2 &&
      quoteToLikeRatio >= 1.0
    ) {
      classification = 'quote_dunk_pileon';
    } else if (threatScore >= 45) {
      classification = 'harassment_swarm';
    } else if (threatScore >= 25) {
      classification = 'elevated_controversy';
    }

    return {
      targetUri: target.uri,
      targetDid: target.authorDid,
      targetPostDeleted: target.deleted,
      targetTextPreview: target.text.slice(0, 280),
      metrics: {
        likeCount,
        repostCount,
        replyCount,
        quoteCount,
        observedResponderEvents: responderEvents.length,
        distinctResponders: distinctResponders.length,
        pileOnScore,
        quoteToLikeRatio,
      },
      socialDistance: {
        hop1Count,
        hop2Count,
        strangerCount,
        strangerRatio,
        strangerDids,
      },
      instigatorHubs,
      temporalAndLexical: {
        peakEventsPerMinute,
        hawkesBranchingEstimate,
        meanPairwiseSimilarity,
        lexicalEntropyBits,
      },
      hitAndRunTombstones,
      victimMitigations: {
        detachedQuotesOrDisabledEmbeds,
        lockedThreadGate,
        blockedRespondersCount,
        deletedTargetPost: target.deleted,
      },
      threatScore,
      classification,
      triggeredHeuristics,
    };
  }

  /**
   * 2. Bipartite Co-Action Graph Projection & CooRnet Coordination Detector
   */
  async detectCoordinationNetworks(params: {
    windowSeconds?: number;
    adaptiveWindow?: boolean;
    minCoActions?: number;
    minClusterSize?: number;
    actorDid?: string;
    limit?: number;
  }): Promise<{
    coornetAdaptiveWindowMs: number;
    appliedWindowMs: number;
    totalBipartiteActions: number;
    clusters: CoordinatedClusterReport[];
  }> {
    const minCoActions = Math.max(1, params.minCoActions ?? 2);
    const minClusterSize = Math.max(2, params.minClusterSize ?? 2);
    const limit = Math.min(50, Math.max(1, params.limit ?? 20));

    const [timingRows, artifactRows, mediaRows, identityRows] =
      await Promise.all([
        db
          .select()
          .from(osintTimingSignals)
          .orderBy(desc(osintTimingSignals.indexedAt))
          .limit(4000),
        db
          .select()
          .from(osintArtifacts)
          .where(
            inArray(osintArtifacts.artifactType, [
              'url',
              'utm_tag',
              'telegram',
              'github',
              'onion',
              'crypto_eth',
              'crypto_btc',
            ])
          )
          .orderBy(desc(osintArtifacts.observedAt))
          .limit(4000),
        db
          .select()
          .from(osintMediaForensics)
          .where(sql`${osintMediaForensics.dhashHex} IS NOT NULL`)
          .orderBy(desc(osintMediaForensics.indexedAt))
          .limit(1000),
        db
          .select()
          .from(osintIdentityEvents)
          .orderBy(desc(osintIdentityEvents.observedAt))
          .limit(2000),
      ]);

    interface ActionOccurrence {
      actorDid: string;
      actionKey: string;
      tsMs: number;
    }

    const occurrences: ActionOccurrence[] = [];
    const actorPostTimestamps = new Map<string, number[]>();
    const actorClockIds = new Map<string, Set<number>>();

    for (const t of timingRows) {
      const ts = t.tidTimestampMs ?? t.indexedAt.getTime();
      const tsList = actorPostTimestamps.get(t.repoDid) || [];
      tsList.push(ts);
      actorPostTimestamps.set(t.repoDid, tsList);

      if (typeof t.tidClockId === 'number') {
        const cset = actorClockIds.get(t.repoDid) || new Set<number>();
        cset.add(t.tidClockId);
        actorClockIds.set(t.repoDid, cset);
      }

      if (t.targetUri) {
        occurrences.push({
          actorDid: t.repoDid,
          actionKey: `target:${t.targetUri}`,
          tsMs: ts,
        });
      }
    }

    for (const a of artifactRows) {
      occurrences.push({
        actorDid: a.repoDid,
        actionKey: `selector:${a.artifactType}:${a.value}`,
        tsMs: a.observedAt.getTime(),
      });
    }

    for (const m of mediaRows) {
      if (!m.dhashHex) continue;
      occurrences.push({
        actorDid: m.did,
        actionKey: `phash:${m.dhashHex}`,
        tsMs: m.indexedAt.getTime(),
      });
    }

    // Group occurrences by actionKey
    const byAction = new Map<string, ActionOccurrence[]>();
    for (const occ of occurrences) {
      const arr = byAction.get(occ.actionKey) || [];
      arr.push(occ);
      byAction.set(occ.actionKey, arr);
    }

    // CooRnet Data-Driven Delta-t Calculation:
    // 1. Take all actions shared by >= 2 distinct actors
    // 2. Rank by overall spread span (fastest 10%)
    // 3. Compute median time required to accumulate 50% of shares
    const actionSpans: Array<{ totalSpanMs: number; halfShareSpanMs: number }> =
      [];
    for (const items of byAction.values()) {
      const distinctDids = new Set(items.map((i) => i.actorDid));
      if (distinctDids.size < 2) continue;
      const sorted = [...items].sort((a, b) => a.tsMs - b.tsMs);
      const totalSpanMs = Math.max(
        1,
        sorted[sorted.length - 1].tsMs - sorted[0].tsMs
      );
      const halfIdx = Math.max(1, Math.floor(sorted.length * 0.5));
      const halfShareSpanMs = Math.max(
        1,
        sorted[Math.min(halfIdx, sorted.length - 1)].tsMs - sorted[0].tsMs
      );
      actionSpans.push({ totalSpanMs, halfShareSpanMs });
    }

    let coornetAdaptiveWindowMs = 60_000;
    if (actionSpans.length > 0) {
      actionSpans.sort((a, b) => a.totalSpanMs - b.totalSpanMs);
      const top10Count = Math.max(1, Math.ceil(actionSpans.length * 0.1));
      const fastest10 = actionSpans
        .slice(0, top10Count)
        .map((x) => x.halfShareSpanMs)
        .sort((a, b) => a - b);
      const medianHalf = fastest10[Math.floor(fastest10.length / 2)] ?? 30_000;
      coornetAdaptiveWindowMs = Math.max(
        5_000,
        Math.min(3600_000, medianHalf * 2)
      );
    }

    const appliedWindowMs =
      typeof params.windowSeconds === 'number' && !params.adaptiveWindow
        ? Math.max(1, params.windowSeconds) * 1000
        : coornetAdaptiveWindowMs;

    // Project Bipartite Graph onto One-Mode Actor-Actor Network with TF-IDF weighting
    const actorActionSets = new Map<string, Set<string>>();
    const pairStats = new Map<
      string,
      {
        actorA: string;
        actorB: string;
        actions: Set<string>;
        tfidfWeight: number;
      }
    >();

    for (const [actionKey, items] of byAction.entries()) {
      const distinctActors = Array.from(new Set(items.map((i) => i.actorDid)));
      if (distinctActors.length < 2 || distinctActors.length > 200) continue;

      const sorted = [...items].sort((a, b) => a.tsMs - b.tsMs);
      // Inverse-popularity weight: rare shared selectors carry higher weight than popular posts
      const actionWeight = 1 / Math.log(1 + distinctActors.length);

      for (const d of distinctActors) {
        const aset = actorActionSets.get(d) || new Set<string>();
        aset.add(actionKey);
        actorActionSets.set(d, aset);
      }

      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 1; j < sorted.length; j++) {
          if (sorted[j].tsMs - sorted[i].tsMs > appliedWindowMs) break;
          const d1 = sorted[i].actorDid;
          const d2 = sorted[j].actorDid;
          if (d1 === d2) continue;
          const [actorA, actorB] = d1 < d2 ? [d1, d2] : [d2, d1];
          const pairKey = `${actorA}::${actorB}`;
          let entry = pairStats.get(pairKey);
          if (!entry) {
            entry = {
              actorA,
              actorB,
              actions: new Set<string>(),
              tfidfWeight: 0,
            };
            pairStats.set(pairKey, entry);
          }
          if (!entry.actions.has(actionKey)) {
            entry.actions.add(actionKey);
            entry.tfidfWeight += actionWeight;
          }
        }
      }
    }

    // Prune weak edges (< minCoActions) and compute Jaccard + Cosine similarities
    const validEdges: CoordinatedClusterReport['edges'] = [];
    const adj = new Map<string, Set<string>>();

    for (const entry of pairStats.values()) {
      const coActionCount = entry.actions.size;
      if (coActionCount < minCoActions) continue;

      const setA = actorActionSets.get(entry.actorA)?.size || coActionCount;
      const setB = actorActionSets.get(entry.actorB)?.size || coActionCount;
      const unionSize = Math.max(1, setA + setB - coActionCount);
      const jaccard = Number((coActionCount / unionSize).toFixed(4));
      const cosine = Number(
        (coActionCount / Math.max(1, Math.sqrt(setA * setB))).toFixed(4)
      );

      validEdges.push({
        actorA: entry.actorA,
        actorB: entry.actorB,
        coActionCount,
        tfidfWeight: Number(entry.tfidfWeight.toFixed(4)),
        jaccardSimilarity: jaccard,
        cosineSimilarity: cosine,
        sampleActions: Array.from(entry.actions).slice(0, 10),
      });

      const nA = adj.get(entry.actorA) || new Set<string>();
      nA.add(entry.actorB);
      adj.set(entry.actorA, nA);
      const nB = adj.get(entry.actorB) || new Set<string>();
      nB.add(entry.actorA);
      adj.set(entry.actorB, nB);
    }

    // Index identity infrastructure per DID for cluster correlation
    const pdsByDid = new Map<string, Set<string>>();
    const keysByDid = new Map<string, Set<string>>();
    for (const ev of identityRows) {
      if (ev.pdsHost) {
        const s = pdsByDid.get(ev.did) || new Set<string>();
        s.add(ev.pdsHost);
        pdsByDid.set(ev.did, s);
      }
      const kset = keysByDid.get(ev.did) || new Set<string>();
      if (ev.signingKey) kset.add(ev.signingKey);
      if (Array.isArray(ev.rotationKeys)) {
        for (const rk of ev.rotationKeys) {
          if (typeof rk === 'string') kset.add(rk);
        }
      }
      if (kset.size > 0) keysByDid.set(ev.did, kset);
    }

    // Extract Connected Components as Coordinated Clusters
    const visited = new Set<string>();
    const clusters: CoordinatedClusterReport[] = [];
    let clusterIdx = 1;

    for (const startDid of adj.keys()) {
      if (visited.has(startDid)) continue;
      const comp: string[] = [];
      const queue = [startDid];
      visited.add(startDid);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        comp.push(cur);
        for (const nxt of adj.get(cur) || []) {
          if (!visited.has(nxt)) {
            visited.add(nxt);
            queue.push(nxt);
          }
        }
      }

      if (comp.length < minClusterSize) continue;
      if (params.actorDid && !comp.includes(params.actorDid)) continue;

      const compSet = new Set(comp);
      const compEdges = validEdges.filter(
        (e) => compSet.has(e.actorA) && compSet.has(e.actorB)
      );
      const eigen = computeEigenvectorCentrality(comp, compEdges);

      const weightedDeg = new Map<string, number>();
      for (const e of compEdges) {
        weightedDeg.set(
          e.actorA,
          (weightedDeg.get(e.actorA) || 0) + e.tfidfWeight
        );
        weightedDeg.set(
          e.actorB,
          (weightedDeg.get(e.actorB) || 0) + e.tfidfWeight
        );
      }

      // Shared infrastructure tallies across cluster members
      const pdsFreq = new Map<string, number>();
      const keyFreq = new Map<string, number>();
      const clockFreq = new Map<number, number>();
      for (const d of comp) {
        for (const h of pdsByDid.get(d) || []) {
          pdsFreq.set(h, (pdsFreq.get(h) || 0) + 1);
        }
        for (const k of keysByDid.get(d) || []) {
          keyFreq.set(k, (keyFreq.get(k) || 0) + 1);
        }
        for (const c of actorClockIds.get(d) || []) {
          clockFreq.set(c, (clockFreq.get(c) || 0) + 1);
        }
      }

      const members: CoordinatedClusterNode[] = comp
        .map((did) => {
          const ec = eigen.get(did) ?? 0;
          const wd = Number((weightedDeg.get(did) ?? 0).toFixed(4));
          const role: CoordinatedClusterNode['role'] =
            ec >= 0.85
              ? 'core_coordinator'
              : ec >= 0.5
                ? 'bridge_amplifier'
                : 'periphery_participant';
          return {
            did,
            weightedDegree: wd,
            eigenvectorCentrality: ec,
            role,
            interArrivalEntropyBits: computeInterArrivalEntropy(
              actorPostTimestamps.get(did) || []
            ),
            tidClockIds: Array.from(actorClockIds.get(did) || []),
            pdsHosts: Array.from(pdsByDid.get(did) || []),
          };
        })
        .sort(
          (a, b) =>
            b.eigenvectorCentrality - a.eigenvectorCentrality ||
            b.weightedDegree - a.weightedDegree
        );

      const totalCoActions = compEdges.reduce(
        (acc, e) => acc + e.coActionCount,
        0
      );
      const meanSimilarity =
        compEdges.length > 0
          ? Number(
              (
                compEdges.reduce((acc, e) => acc + e.cosineSimilarity, 0) /
                compEdges.length
              ).toFixed(4)
            )
          : 0;

      clusters.push({
        clusterId: `cib-cluster-${clusterIdx++}`,
        memberCount: comp.length,
        edgeCount: compEdges.length,
        totalCoActions,
        meanSimilarity,
        sharedInfrastructure: {
          sharedPdsHosts: Array.from(pdsFreq.entries())
            .filter(([, cnt]) => cnt >= 2)
            .map(([h]) => h),
          sharedKeys: Array.from(keyFreq.entries())
            .filter(([, cnt]) => cnt >= 2)
            .map(([k]) => k),
          sharedTidClockIds: Array.from(clockFreq.entries())
            .filter(([, cnt]) => cnt >= 2)
            .map(([c]) => c),
        },
        members,
        edges: compEdges.sort((a, b) => b.tfidfWeight - a.tfidfWeight),
      });
    }

    clusters.sort(
      (a, b) =>
        b.memberCount - a.memberCount || b.totalCoActions - a.totalCoActions
    );

    return {
      coornetAdaptiveWindowMs,
      appliedWindowMs,
      totalBipartiteActions: byAction.size,
      clusters: clusters.slice(0, limit),
    };
  }

  /**
   * 3. ATProto Block-Evasion Sockpuppet & Weaponized List / Starter-Pack Detector
   */
  async detectHarassmentPatterns(params: {
    targetDid?: string;
    evasionWindowHours?: number;
    limit?: number;
  }) {
    const windowMs = Math.max(1, params.evasionWindowHours ?? 72) * 3600 * 1000;
    const limit = Math.min(100, Math.max(1, params.limit ?? 25));

    const blockRows = await db
      .select()
      .from(blocks)
      .where(
        params.targetDid ? eq(blocks.blockerDid, params.targetDid) : undefined
      )
      .orderBy(desc(blocks.createdAt))
      .limit(300);

    const blockEvasionIncidents: Array<{
      victimDid: string;
      blockedDid: string;
      blockedAt: string;
      suspectedAltDid: string;
      interactionUri: string;
      interactionCollection: string;
      delayAfterBlockSeconds: number;
      correlationSignals: string[];
      confidenceScore: number;
    }> = [];

    if (blockRows.length > 0) {
      const victimDids = Array.from(
        new Set(blockRows.map((b) => b.blockerDid))
      );
      const blockedDids = Array.from(
        new Set(blockRows.map((b) => b.blockedDid))
      );

      // Load victim post URIs so replies/quotes/likes/tombstones targeting victim posts are matched
      const victimPosts = await db
        .select({ uri: posts.uri, authorDid: posts.authorDid })
        .from(posts)
        .where(inArray(posts.authorDid, victimDids))
        .limit(1000);
      const postOwnerMap = new Map<string, string>(
        victimPosts.map((p) => [p.uri, p.authorDid])
      );

      const recentSignals = await db
        .select()
        .from(osintTimingSignals)
        .orderBy(desc(osintTimingSignals.indexedAt))
        .limit(3000);

      // Build forensic profile map for blocked accounts and potential alt accounts
      const allRelevantDids = Array.from(
        new Set([...blockedDids, ...recentSignals.map((s) => s.repoDid)])
      );
      const idEvents =
        allRelevantDids.length > 0
          ? await db
              .select()
              .from(osintIdentityEvents)
              .where(inArray(osintIdentityEvents.did, allRelevantDids))
          : [];

      const pdsMap = new Map<string, Set<string>>();
      const keyMap = new Map<string, Set<string>>();
      for (const ev of idEvents) {
        if (ev.pdsHost) {
          const s = pdsMap.get(ev.did) || new Set<string>();
          s.add(ev.pdsHost);
          pdsMap.set(ev.did, s);
        }
        const ks = keyMap.get(ev.did) || new Set<string>();
        if (ev.signingKey) ks.add(ev.signingKey);
        if (Array.isArray(ev.rotationKeys)) {
          for (const rk of ev.rotationKeys) {
            if (typeof rk === 'string') ks.add(rk);
          }
        }
        if (ks.size > 0) keyMap.set(ev.did, ks);
      }

      const clockMap = new Map<string, Set<number>>();
      const fpMap = new Map<string, Set<string>>();
      const firstSeenMap = new Map<string, number>();
      for (const sig of recentSignals) {
        const ts = sig.tidTimestampMs ?? sig.indexedAt.getTime();
        const prevFirst = firstSeenMap.get(sig.repoDid);
        if (prevFirst === undefined || ts < prevFirst) {
          firstSeenMap.set(sig.repoDid, ts);
        }
        if (typeof sig.tidClockId === 'number') {
          const cs = clockMap.get(sig.repoDid) || new Set<number>();
          cs.add(sig.tidClockId);
          clockMap.set(sig.repoDid, cs);
        }
        if (sig.clientFingerprint) {
          const fs = fpMap.get(sig.repoDid) || new Set<string>();
          fs.add(sig.clientFingerprint);
          fpMap.set(sig.repoDid, fs);
        }
      }

      for (const blk of blockRows) {
        const blockMs = blk.createdAt.getTime();
        for (const sig of recentSignals) {
          if (
            sig.repoDid === blk.blockerDid ||
            sig.repoDid === blk.blockedDid
          ) {
            continue;
          }
          const sigMs = sig.tidTimestampMs ?? sig.indexedAt.getTime();
          if (sigMs < blockMs || sigMs - blockMs > windowMs) continue;

          // Check if sig targets victim (directly by DID or via one of victim's posts)
          const targetsVictim =
            sig.targetUri === blk.blockerDid ||
            (sig.targetUri &&
              (sig.targetUri.startsWith(`at://${blk.blockerDid}/`) ||
                postOwnerMap.get(sig.targetUri) === blk.blockerDid));
          if (!targetsVictim) continue;

          const correlationSignals: string[] = [];
          let conf = 0;

          // 1. Shared PLC rotation key or signing key
          const kBlocked = keyMap.get(blk.blockedDid) || new Set<string>();
          const kAlt = keyMap.get(sig.repoDid) || new Set<string>();
          for (const k of kAlt) {
            if (kBlocked.has(k)) {
              correlationSignals.push(`shared_plc_key:${k}`);
              conf += 55;
            }
          }

          // 2. Shared custom PDS host
          const pBlocked = pdsMap.get(blk.blockedDid) || new Set<string>();
          const pAlt = pdsMap.get(sig.repoDid) || new Set<string>();
          for (const h of pAlt) {
            if (pBlocked.has(h) && h !== 'bsky.social') {
              correlationSignals.push(`shared_pds_host:${h}`);
              conf += 35;
            }
          }

          // 3. Newly active burner account first observed after or within 1h before block
          const firstAltMs = firstSeenMap.get(sig.repoDid);
          if (firstAltMs !== undefined && firstAltMs >= blockMs - 3600_000) {
            correlationSignals.push('post_block_fresh_actor_activity');
            conf += 25;
          }

          // 4. Shared non-zero TID 10-bit clockId
          const cBlocked = clockMap.get(blk.blockedDid) || new Set<number>();
          const cAlt = clockMap.get(sig.repoDid) || new Set<number>();
          for (const cid of cAlt) {
            if (cid !== 0 && cBlocked.has(cid)) {
              correlationSignals.push(`shared_tid_clock_id:${cid}`);
              conf += 20;
            }
          }

          // 5. Shared client fingerprint
          const fBlocked = fpMap.get(blk.blockedDid) || new Set<string>();
          const fAlt = fpMap.get(sig.repoDid) || new Set<string>();
          for (const fp of fAlt) {
            if (fBlocked.has(fp)) {
              correlationSignals.push(`shared_client_fingerprint:${fp}`);
              conf += 15;
            }
          }

          if (conf >= 35) {
            blockEvasionIncidents.push({
              victimDid: blk.blockerDid,
              blockedDid: blk.blockedDid,
              blockedAt: blk.createdAt.toISOString(),
              suspectedAltDid: sig.repoDid,
              interactionUri: sig.uri,
              interactionCollection: sig.collection,
              delayAfterBlockSeconds: Math.max(
                0,
                Math.round((sigMs - blockMs) / 1000)
              ),
              correlationSignals,
              confidenceScore: Math.min(100, conf),
            });
          }
        }
      }
    }

    // Weaponized Public Lists & Starter-Pack Targeting Detector
    const [allLists, allListItems, deletedListItems, allStarterPacks] =
      await Promise.all([
        db.select().from(lists).orderBy(desc(lists.createdAt)).limit(500),
        db
          .select()
          .from(listItems)
          .where(
            params.targetDid
              ? eq(listItems.subjectDid, params.targetDid)
              : undefined
          )
          .orderBy(desc(listItems.createdAt))
          .limit(2000),
        db
          .select()
          .from(osintTombstones)
          .where(eq(osintTombstones.collection, 'app.bsky.graph.listitem'))
          .orderBy(desc(osintTombstones.deletedAt))
          .limit(500),
        db
          .select()
          .from(starterPacks)
          .orderBy(desc(starterPacks.createdAt))
          .limit(300),
      ]);

    const listByUri = new Map(allLists.map((l) => [l.uri, l]));
    const spByListUri = new Map(allStarterPacks.map((sp) => [sp.listUri, sp]));

    const membershipsBySubject = new Map<
      string,
      Array<{
        listUri: string;
        itemUri: string;
        creatorDid: string;
        listName: string;
        listDescription: string;
        purpose: string;
        deleted: boolean;
        starterPackUri: string | null;
      }>
    >();

    for (const item of allListItems) {
      const parentList = listByUri.get(item.listUri);
      if (!parentList) continue;
      if (parentList.creatorDid === item.subjectDid) continue;
      const arr = membershipsBySubject.get(item.subjectDid) || [];
      arr.push({
        listUri: item.listUri,
        itemUri: item.uri,
        creatorDid: parentList.creatorDid,
        listName: parentList.name,
        listDescription: parentList.description || '',
        purpose: parentList.purpose,
        deleted: false,
        starterPackUri: spByListUri.get(item.listUri)?.uri || null,
      });
      membershipsBySubject.set(item.subjectDid, arr);
    }

    for (const tomb of deletedListItems) {
      const snap = (tomb.recordSnapshot || {}) as {
        list?: string;
        subject?: string;
      };
      if (!snap.subject || !snap.list) continue;
      if (params.targetDid && snap.subject !== params.targetDid) continue;
      if (tomb.repoDid === snap.subject) continue;
      const parentList = listByUri.get(snap.list);
      const arr = membershipsBySubject.get(snap.subject) || [];
      arr.push({
        listUri: snap.list,
        itemUri: tomb.uri,
        creatorDid: tomb.repoDid,
        listName: parentList?.name || '(deleted/unknown list)',
        listDescription: parentList?.description || '',
        purpose: parentList?.purpose || 'unknown',
        deleted: true,
        starterPackUri: spByListUri.get(snap.list)?.uri || null,
      });
      membershipsBySubject.set(snap.subject, arr);
    }

    const weaponizedListIncidents: Array<{
      targetDid: string;
      listCount: number;
      distinctCreators: number;
      deletedItemCount: number;
      flaggedLists: Array<{
        listUri: string;
        creatorDid: string;
        listName: string;
        purpose: string;
        deletedItem: boolean;
        starterPackUri: string | null;
        matchedTerms: string[];
      }>;
      severityScore: number;
    }> = [];

    for (const [subjectDid, entries] of membershipsBySubject.entries()) {
      const flagged = entries.map((e) => {
        const hay = `${e.listName} ${e.listDescription}`.toLowerCase();
        const matchedTerms = HARASSMENT_LIST_TERMS.filter((term) =>
          hay.includes(term)
        );
        return {
          listUri: e.listUri,
          creatorDid: e.creatorDid,
          listName: e.listName,
          purpose: e.purpose,
          deletedItem: e.deleted,
          starterPackUri: e.starterPackUri,
          matchedTerms,
        };
      });

      const hostileLists = flagged.filter(
        (f) => f.matchedTerms.length > 0 || f.deletedItem
      );
      const distinctCreators = new Set(entries.map((e) => e.creatorDid)).size;

      if (hostileLists.length >= 1 || distinctCreators >= 3) {
        const deletedItemCount = entries.filter((e) => e.deleted).length;
        const severityScore = Math.min(
          100,
          hostileLists.length * 30 +
            distinctCreators * 15 +
            deletedItemCount * 15
        );
        weaponizedListIncidents.push({
          targetDid: subjectDid,
          listCount: entries.length,
          distinctCreators,
          deletedItemCount,
          flaggedLists: hostileLists.length > 0 ? hostileLists : flagged,
          severityScore,
        });
      }
    }

    blockEvasionIncidents.sort((a, b) => b.confidenceScore - a.confidenceScore);
    weaponizedListIncidents.sort((a, b) => b.severityScore - a.severityScore);

    return {
      blockEvasionIncidents: blockEvasionIncidents.slice(0, limit),
      weaponizedListIncidents: weaponizedListIncidents.slice(0, limit),
    };
  }
}

export const osintThreatDetectors = new OsintThreatDetectorsService();
