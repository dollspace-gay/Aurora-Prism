/**
 * Forensic Bluesky Trust & Safety Evidence Bundle (.zip) Packager
 *
 * Packages verifiable evidence of cyber mobbing/dogpiling, coordinated inauthentic
 * behavior (CIB), block-evasion harassment, weaponized lists, and deleted posts into
 * a self-contained, cryptographically signed PKZIP archive containing:
 * - REPORT.md & README_VERIFY.md (executive T&S incident brief & offline verification guide)
 * - proofs/*.car (raw author-signed ATProto Repo v3 CAR blocks for create, update & delete commits)
 * - proofs/commit_proofs_ledger.json & proofs/verified_deleted_records_from_car.json
 * - evidence/deleted_records_tombstones.json & evidence/post_edit_versions.json
 * - identity/did_lineage_and_plc_audit.json (historical handles, PDS hosts, PLC rotation/signing keys)
 * - heuristics/dogpile_raid_analysis.json
 * - heuristics/coordination_cib_graph.json
 * - heuristics/harassment_block_evasion_and_lists.json
 * - artifacts/selectors_and_media_forensics.json
 * - verify_evidence.mjs (standalone offline SHA-256 + AppView sig + Repo v3 CAR ECDSA/MST verifier)
 * - MANIFEST.sha256.json & MANIFEST.sig.json
 */

import crypto from 'crypto';
import { readCarWithRoot, MemoryBlockstore, MST, def } from '@atproto/repo';
import { cborDecode } from '@atproto/lex-cbor';
import { desc, inArray } from 'drizzle-orm';
import { db } from '../db';
import {
  osintArtifacts,
  osintCommitProofs,
  osintIdentityEvents,
  osintMediaForensics,
  osintTombstones,
  posts,
  postVersions,
  users,
} from '@shared/schema';
import { commitVerifier } from './commit-verifier';
import { osintThreatDetectors } from './osint-threat-detectors';
import { buildZipArchive, type ZipEntryInput } from '../utils/zip-writer';
import {
  getAppViewPublicKeyMultibase,
  signAtprotoBytes,
} from '../utils/atproto-keys';

export interface EvidencePackageParams {
  caseTitle?: string;
  phenomenon?:
    | 'cyber_mobbing_dogpile'
    | 'coordinated_inauthentic_behavior'
    | 'block_evasion_harassment'
    | 'weaponized_lists'
    | 'deleted_content_provenance'
    | 'comprehensive_incident';
  notes?: string;
  targetUri?: string;
  targetDid?: string;
  suspectDids?: string[];
  windowSeconds?: number;
  minCoActions?: number;
}

function sanitizeFileSlug(val: string): string {
  return val
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 48);
}

function stringifyJsonSafe(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, val) => {
      if (val instanceof Uint8Array) {
        return { $bytesBase64: Buffer.from(val).toString('base64') };
      }
      if (
        val &&
        typeof val === 'object' &&
        'asCID' in (val as Record<string, unknown>)
      ) {
        return { $link: String(val) };
      }
      return val;
    },
    2
  );
}

const STANDALONE_VERIFIER_SCRIPT = `#!/usr/bin/env node
/**
 * Standalone Offline Cryptographic Evidence Verifier for Bluesky Trust & Safety
 *
 * Usage (from inside the unzipped evidence directory):
 *   node verify_evidence.mjs
 *
 * Independently verifies:
 * 1. SHA-256 integrity of every file in MANIFEST.sha256.json
 * 2. AppView ECDSA signature over MANIFEST.sha256.json (MANIFEST.sig.json)
 * 3. Every raw author-signed ATProto Repo v3 .car commit file in proofs/*.car:
 *    - Commit root CBOR structure & repo DID binding
 *    - Author #atproto ECDSA commit signature (verifyCommitSig)
 *    - Merkle Search Tree (MST) inclusion proofs for created/edited records
 *      (recovering the exact CBOR payload of deleted posts directly from the signed CAR!)
 *    - Merkle Search Tree (MST) non-inclusion proofs (null) for delete commits
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function importPkg(pkgName) {
  try {
    return await import(pkgName);
  } catch {
    const searchDirs = [
      __dirname,
      process.cwd(),
      ...(process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean),
    ];
    for (const dir of searchDirs) {
      try {
        const req = createRequire(path.join(path.resolve(dir), '_resolver_.js'));
        const resolved = req.resolve(pkgName);
        return await import(pathToFileURL(resolved).href);
      } catch {
        // try next directory
      }
    }
    throw new Error('Could not resolve ' + pkgName);
  }
}

async function loadAtprotoModules() {
  const repo = await importPkg('@atproto/repo');
  const cr = await importPkg('@atproto/crypto');
  const cb = await importPkg('@atproto/lex-cbor');
  return { repo, cr, cb };
}

async function main() {
  const manifestRaw = fs.readFileSync(
    path.join(__dirname, 'MANIFEST.sha256.json')
  );
  const manifest = JSON.parse(manifestRaw.toString('utf8'));
  const sigInfo = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'MANIFEST.sig.json'), 'utf8')
  );

  // 1. Verify SHA-256 of every bundled file
  let filesChecked = 0;
  for (const fileEntry of manifest.files) {
    const fullPath = path.join(__dirname, fileEntry.path);
    if (!fs.existsSync(fullPath)) {
      throw new Error('Missing file listed in manifest: ' + fileEntry.path);
    }
    const bytes = fs.readFileSync(fullPath);
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    if (sha !== fileEntry.sha256) {
      throw new Error(
        'SHA-256 mismatch for ' +
          fileEntry.path +
          ': expected ' +
          fileEntry.sha256 +
          ', got ' +
          sha
      );
    }
    filesChecked++;
  }

  const computedManifestSha = crypto
    .createHash('sha256')
    .update(manifestRaw)
    .digest('hex');
  if (computedManifestSha !== sigInfo.manifestSha256) {
    throw new Error('Manifest SHA-256 mismatch against MANIFEST.sig.json');
  }

  const { repo, cr, cb } = await loadAtprotoModules();

  // 2. Verify AppView ECDSA signature over MANIFEST.sha256.json
  const appviewDidKey = 'did:key:' + sigInfo.publicKeyMultibase;
  const manifestSigValid = await cr.verifySignature(
    appviewDidKey,
    new Uint8Array(manifestRaw),
    new Uint8Array(Buffer.from(sigInfo.signatureBase64, 'base64'))
  );
  if (!manifestSigValid) {
    throw new Error('AppView ECDSA signature over MANIFEST.sha256.json FAILED');
  }

  // 3. Independently verify every author-signed Repo v3 .car proof
  const ledger = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, 'proofs', 'commit_proofs_ledger.json'),
      'utf8'
    )
  );

  let carVerifiedCount = 0;
  const recoveredRecords = [];

  for (const item of ledger) {
    if (!item.carFile) continue;
    const carBytes = new Uint8Array(
      fs.readFileSync(path.join(__dirname, item.carFile))
    );
    const car = await repo.readCarWithRoot(carBytes);
    const blockstore = new repo.MemoryBlockstore(car.blocks);
    const commitObj = await blockstore.readObj(car.root, repo.def.commit);

    if (commitObj.did !== item.repoDid) {
      throw new Error(
        'Commit DID mismatch in ' + item.carFile + ': ' + commitObj.did
      );
    }

    if (item.signingDidKey) {
      const sigOk = await repo.verifyCommitSig(commitObj, item.signingDidKey);
      if (!sigOk) {
        throw new Error(
          'Author ECDSA commit signature FAILED on ' + item.carFile
        );
      }
    }

    const mst = repo.MST.load(blockstore, commitObj.data);
    for (const op of item.opsSummary || []) {
      const mstCid = await mst.get(op.path);
      if (op.action === 'delete') {
        if (mstCid !== null) {
          throw new Error(
            'MST non-inclusion proof failed for delete ' + op.path
          );
        }
      } else if (op.action === 'create' || op.action === 'update') {
        if (!mstCid) {
          throw new Error('MST inclusion proof missing key ' + op.path);
        }
        const rawBlock = car.blocks.get(mstCid);
        if (rawBlock) {
          const decoded = cb.cborDecode(rawBlock);
          recoveredRecords.push({
            uri: 'at://' + item.repoDid + '/' + op.path,
            rev: commitObj.rev,
            action: op.action,
            cid: mstCid.toString(),
            record: decoded,
          });
        }
      }
    }
    carVerifiedCount++;
  }

  console.log(
    JSON.stringify(
      {
        verified: true,
        filesIntegrityVerified: filesChecked,
        manifestSignatureVerified: manifestSigValid,
        carProofsVerified: carVerifiedCount,
        cryptographicallyRecoveredRecords: recoveredRecords.length,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('[EVIDENCE_VERIFICATION_FAILED]', err);
  process.exit(1);
});
`;

export async function buildTrustAndSafetyEvidenceZip(
  params: EvidencePackageParams
): Promise<{
  caseId: string;
  filename: string;
  zipBuffer: Buffer;
  summary: {
    caseId: string;
    phenomenon: string;
    involvedDidCount: number;
    tombstoneCount: number;
    carProofCount: number;
    recoveredCarRecordCount: number;
    dogpileIncidentCount: number;
    coordinatedClusterCount: number;
    blockEvasionCount: number;
    weaponizedListCount: number;
  };
}> {
  const now = new Date();
  const caseId = `case-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto
    .randomBytes(4)
    .toString('hex')}`;
  const phenomenon = params.phenomenon || 'comprehensive_incident';
  const caseTitle =
    params.caseTitle || `Aurora-Prism Bluesky T&S Evidence Package (${caseId})`;

  let resolvedTargetDid = params.targetDid;
  if (!resolvedTargetDid && params.targetUri?.startsWith('at://')) {
    resolvedTargetDid = params.targetUri.slice(5).split('/')[0] || undefined;
  }

  // Run all three threat & coordination detectors
  const [dogpileReport, cibReport, harassmentReport] = await Promise.all([
    osintThreatDetectors.detectDogpilesAndRaids({
      targetUri: params.targetUri,
      targetDid: resolvedTargetDid,
      minInteractions: 1,
      limit: 20,
    }),
    osintThreatDetectors.detectCoordinationNetworks({
      windowSeconds: params.windowSeconds,
      adaptiveWindow: params.windowSeconds === undefined,
      minCoActions: params.minCoActions ?? 2,
      limit: 20,
    }),
    osintThreatDetectors.detectHarassmentPatterns({
      targetDid: resolvedTargetDid,
      limit: 30,
    }),
  ]);

  // Assemble the full set of involved DIDs across target, suspects, raiders, hubs, clusters & block-evasion alts
  const involvedDidsSet = new Set<string>();
  if (resolvedTargetDid) involvedDidsSet.add(resolvedTargetDid);
  for (const s of params.suspectDids || []) {
    if (s && s.startsWith('did:')) involvedDidsSet.add(s);
  }
  for (const inc of dogpileReport.incidents) {
    involvedDidsSet.add(inc.targetDid);
    for (const sd of inc.socialDistance.strangerDids) involvedDidsSet.add(sd);
    for (const hub of inc.instigatorHubs) involvedDidsSet.add(hub.hubDid);
    for (const ht of inc.hitAndRunTombstones) involvedDidsSet.add(ht.repoDid);
  }
  for (const cl of cibReport.clusters) {
    for (const m of cl.members) involvedDidsSet.add(m.did);
  }
  for (const be of harassmentReport.blockEvasionIncidents) {
    involvedDidsSet.add(be.victimDid);
    involvedDidsSet.add(be.blockedDid);
    involvedDidsSet.add(be.suspectedAltDid);
  }
  for (const wl of harassmentReport.weaponizedListIncidents) {
    involvedDidsSet.add(wl.targetDid);
    for (const fl of wl.flaggedLists) involvedDidsSet.add(fl.creatorDid);
  }

  // Fallback: if no specific DIDs matched yet, include recent tombstoned & proof-bearing DIDs
  if (involvedDidsSet.size === 0) {
    const recentTombs = await db
      .select({ repoDid: osintTombstones.repoDid })
      .from(osintTombstones)
      .orderBy(desc(osintTombstones.deletedAt))
      .limit(25);
    for (const r of recentTombs) involvedDidsSet.add(r.repoDid);
  }

  const involvedDids = Array.from(involvedDidsSet).slice(0, 100);

  const [
    userProfiles,
    identityLineage,
    tombstones,
    commitProofs,
    artifacts,
    mediaForensics,
    livePosts,
  ] =
    involvedDids.length > 0
      ? await Promise.all([
          db.select().from(users).where(inArray(users.did, involvedDids)),
          db
            .select()
            .from(osintIdentityEvents)
            .where(inArray(osintIdentityEvents.did, involvedDids))
            .orderBy(desc(osintIdentityEvents.observedAt))
            .limit(1000),
          db
            .select()
            .from(osintTombstones)
            .where(inArray(osintTombstones.repoDid, involvedDids))
            .orderBy(desc(osintTombstones.deletedAt))
            .limit(500),
          db
            .select()
            .from(osintCommitProofs)
            .where(inArray(osintCommitProofs.repoDid, involvedDids))
            .orderBy(desc(osintCommitProofs.indexedAt))
            .limit(300),
          db
            .select()
            .from(osintArtifacts)
            .where(inArray(osintArtifacts.repoDid, involvedDids))
            .orderBy(desc(osintArtifacts.observedAt))
            .limit(1000),
          db
            .select()
            .from(osintMediaForensics)
            .where(inArray(osintMediaForensics.did, involvedDids))
            .orderBy(desc(osintMediaForensics.indexedAt))
            .limit(300),
          db
            .select()
            .from(posts)
            .where(inArray(posts.authorDid, involvedDids))
            .orderBy(desc(posts.createdAt))
            .limit(300),
        ])
      : [[], [], [], [], [], [], []];

  const relevantPostUris = Array.from(
    new Set([
      ...(params.targetUri ? [params.targetUri] : []),
      ...tombstones
        .filter((t) => t.collection === 'app.bsky.feed.post')
        .map((t) => t.uri),
      ...livePosts.map((p) => p.uri),
    ])
  ).slice(0, 300);

  const editVersions =
    relevantPostUris.length > 0
      ? await db
          .select()
          .from(postVersions)
          .where(inArray(postVersions.postUri, relevantPostUris))
          .orderBy(desc(postVersions.id))
      : [];

  // Export raw binary .car files & cryptographically decode deleted record payloads directly from signed CAR blocks!
  const entries: ZipEntryInput[] = [];
  const tombstonedUriSet = new Set(tombstones.map((t) => t.uri));
  const proofLedgerEntries: Array<Record<string, unknown>> = [];
  const verifiedRecordsFromCar: Array<Record<string, unknown>> = [];
  let carFileIdx = 1;

  // Process proofs chronologically so create -> update -> delete flows linearly
  const chronologicalProofs = [...commitProofs].reverse();

  for (const proof of chronologicalProofs) {
    let carRelativePath: string | null = null;
    let liveReverification: Record<string, unknown> | null = null;

    if (proof.carSliceBase64) {
      const carBuf = Buffer.from(proof.carSliceBase64, 'base64');
      const repoSlug = sanitizeFileSlug(proof.repoDid.replace(/^did:/, ''));
      const cidShort = sanitizeFileSlug(proof.commitCid.slice(-14));
      carRelativePath = `proofs/${String(carFileIdx++).padStart(3, '0')}_${repoSlug}_${sanitizeFileSlug(proof.rev)}_${cidShort}.car`;

      entries.push({
        path: carRelativePath,
        data: carBuf,
        modifiedAt: proof.relayTime || proof.indexedAt,
      });

      liveReverification = await commitVerifier.reverifyArchivedCarProof({
        repoDid: proof.repoDid,
        carSliceBase64: proof.carSliceBase64,
        signingDidKey: proof.signingDidKey,
        ops: proof.opsSummary,
      });

      // Decode actual CBOR record payloads directly from the signed CAR blocks
      try {
        const car = await readCarWithRoot(new Uint8Array(carBuf));
        const blockstore = new MemoryBlockstore(car.blocks);
        const commitObj = await blockstore.readObj(car.root, def.commit);
        const mst = MST.load(blockstore, commitObj.data);

        for (const op of proof.opsSummary || []) {
          const fullUri = `at://${proof.repoDid}/${op.path}`;
          const mstCid = await mst.get(op.path);
          if (
            (op.action === 'create' || op.action === 'update') &&
            mstCid !== null
          ) {
            const blockBytes = car.blocks.get(mstCid);
            if (blockBytes) {
              const decodedCbor = cborDecode(blockBytes);
              verifiedRecordsFromCar.push({
                uri: fullUri,
                currentlyDeleted: tombstonedUriSet.has(fullUri),
                action: op.action,
                repoDid: proof.repoDid,
                rev: commitObj.rev,
                commitCid: proof.commitCid,
                recordCid: mstCid.toString(),
                signingDidKey: proof.signingDidKey,
                ecdsaSignatureVerified: Boolean(
                  liveReverification?.signatureVerified
                ),
                mstInclusionVerified: true,
                carFile: carRelativePath,
                decodedRecordFromSignedCar: decodedCbor,
              });
            }
          } else if (op.action === 'delete' && mstCid === null) {
            verifiedRecordsFromCar.push({
              uri: fullUri,
              currentlyDeleted: true,
              action: 'delete',
              repoDid: proof.repoDid,
              rev: commitObj.rev,
              commitCid: proof.commitCid,
              recordCid: null,
              signingDidKey: proof.signingDidKey,
              ecdsaSignatureVerified: Boolean(
                liveReverification?.signatureVerified
              ),
              mstNonInclusionVerified: true,
              carFile: carRelativePath,
            });
          }
        }
      } catch {
        // recorded in liveReverification
      }
    }

    proofLedgerEntries.push({
      proofId: proof.id,
      repoDid: proof.repoDid,
      commitCid: proof.commitCid,
      rev: proof.rev,
      sinceRev: proof.sinceRev,
      mstRootCid: proof.mstRootCid,
      prevDataCid: proof.prevDataCid,
      sigBase64: proof.sigBase64,
      signingDidKey: proof.signingDidKey,
      signatureVerifiedAtIngest: proof.signatureVerified,
      reverificationAtExport: liveReverification,
      opsSummary: proof.opsSummary,
      carFile: carRelativePath,
      relayTime: proof.relayTime?.toISOString() || null,
      indexedAt: proof.indexedAt.toISOString(),
    });
  }

  const appviewDid = process.env.APPVIEW_DID || 'did:web:aurora-prism.local';
  const appviewPubKey = getAppViewPublicKeyMultibase();

  // Build Human-Readable Executive Report for Bluesky Trust & Safety
  const reportMarkdown = [
    `# Bluesky Trust & Safety Forensic Evidence Report`,
    ``,
    `- **Case ID**: \`${caseId}\``,
    `- **Title**: ${caseTitle}`,
    `- **Primary Phenomenon**: \`${phenomenon}\``,
    `- **Generated At (UTC)**: \`${now.toISOString()}\``,
    `- **Generating AppView DID**: \`${appviewDid}\` (\`did:key:${appviewPubKey}\`)`,
    ...(params.targetUri ? [`- **Target URI**: \`${params.targetUri}\``] : []),
    ...(resolvedTargetDid
      ? [`- **Target DID**: \`${resolvedTargetDid}\``]
      : []),
    ...(params.notes ? [`- **Investigator Notes**: ${params.notes}`] : []),
    ``,
    `## 1. Executive Summary`,
    ``,
    `| Evidence Dimension | Observed Count |`,
    `| --- | --- |`,
    `| Involved Actor DIDs | **${involvedDids.length}** |`,
    `| Archived Deleted Record Tombstones | **${tombstones.length}** |`,
    `| Post Edit History Versions | **${editVersions.length}** |`,
    `| Author-Signed Repo v3 \`.car\` Proofs | **${carFileIdx - 1}** |`,
    `| Cryptographically Recovered CAR Operations | **${verifiedRecordsFromCar.length}** |`,
    `| Dogpile / Raid Thread Incidents | **${dogpileReport.incidents.length}** |`,
    `| Coordinated Co-Action Clusters (CooRnet / TF-IDF) | **${cibReport.clusters.length}** |`,
    `| Block-Evasion Sockpuppet Correlations | **${harassmentReport.blockEvasionIncidents.length}** |`,
    `| Weaponized Public List / Starter-Pack Incidents | **${harassmentReport.weaponizedListIncidents.length}** |`,
    ``,
    `## 2. Cryptographic Proof of Deleted & Edited Content`,
    ``,
    `Every record creation, edit, and deletion in AT Protocol is committed inside a user's signed Repo v3 Merkle Search Tree (MST).`,
    `Even when an actor deletes harassing posts or rotates handles:`,
    `1. \`proofs/*.car\` contains the **raw binary Repo v3 CAR slices** signed by each actor's \`#atproto\` private key.`,
    `2. \`proofs/verified_deleted_records_from_car.json\` contains the **exact CBOR post/record payloads decoded directly from the signed \`create\`/\`update\` CAR blocks**, paired with the signed \`delete\` CAR block proving MST key removal.`,
    `3. \`identity/did_lineage_and_plc_audit.json\` contains the historical \`did:plc\` / \`did:web\` verification keys, rotation keys, handle swaps, and PDS host migrations binding each \`did:key\` to the actor DID at the time of signature.`,
    ``,
    `## 3. Detected Threat Heuristics Summary`,
    ``,
    `### 3.1 Cyber Mobbing / Dogpiling / Quote-Post Raids`,
    ...(dogpileReport.incidents.length > 0
      ? dogpileReport.incidents.map(
          (inc) =>
            `- **\`${inc.targetUri}\`** — Classification: **\`${inc.classification}\`** (Threat Score: **${inc.threatScore}/100**, Pile-On Score: \`${inc.metrics.pileOnScore}\`, >=3-Hop Stranger Influx: \`${Math.round(inc.socialDistance.strangerRatio * 100)}%\`, Instigator Hubs: \`${inc.instigatorHubs.map((h) => h.hubDid).join(', ') || 'none'}\`, Hit-and-Run Deleted Replies/Quotes: \`${inc.hitAndRunTombstones.length}\`, Triggers: \`${inc.triggeredHeuristics.join('; ')}\`)`
        )
      : [`- No dogpile incidents matched the current filter.`]),
    ``,
    `### 3.2 Coordinated Inauthentic Behavior (CooRnet Adaptive Window = ${cibReport.coornetAdaptiveWindowMs}ms)`,
    ...(cibReport.clusters.length > 0
      ? cibReport.clusters.map(
          (cl) =>
            `- **\`${cl.clusterId}\`** — **${cl.memberCount} actors**, **${cl.totalCoActions} synchronized co-actions**, Mean Cosine Similarity: \`${cl.meanSimilarity}\`, Core Coordinators: \`${cl.members
              .filter((m) => m.role === 'core_coordinator')
              .map((m) => m.did)
              .join(', ')}\`, Shared PDS/Keys: \`${
              [
                ...cl.sharedInfrastructure.sharedPdsHosts,
                ...cl.sharedInfrastructure.sharedKeys,
              ].join(', ') || 'n/a'
            }\``
        )
      : [`- No multi-incident co-action clusters exceeded threshold.`]),
    ``,
    `### 3.3 Block-Evasion & Weaponized Lists`,
    ...(harassmentReport.blockEvasionIncidents.length > 0
      ? harassmentReport.blockEvasionIncidents.map(
          (be) =>
            `- **Block Evasion**: Victim \`${be.victimDid}\` blocked \`${be.blockedDid}\` at \`${be.blockedAt}\`; suspected alt \`${be.suspectedAltDid}\` engaged \`${be.delayAfterBlockSeconds}s\` later via \`${be.interactionUri}\` (Confidence: **${be.confidenceScore}/100**, Signals: \`${be.correlationSignals.join(', ')}\`)`
        )
      : [`- No block-evasion incidents matched.`]),
    ...(harassmentReport.weaponizedListIncidents.length > 0
      ? harassmentReport.weaponizedListIncidents.map(
          (wl) =>
            `- **Weaponized Lists**: Target \`${wl.targetDid}\` placed on **${wl.listCount}** public lists across **${wl.distinctCreators}** creators (${wl.deletedItemCount} hit-and-run deleted listitems; Severity: **${wl.severityScore}/100**)`
        )
      : [`- No weaponized list incidents matched.`]),
    ``,
  ].join('\n');

  const readmeVerify = [
    `# Offline Verification Instructions (Bluesky Trust & Safety)`,
    ``,
    `1. Unzip this archive into an empty folder:`,
    `   \`\`\`bash`,
    `   unzip aurora-ts-evidence-${caseId}.zip -d ${caseId}`,
    `   cd ${caseId}`,
    `   \`\`\``,
    `2. Run the embedded cryptographic verifier (Node.js 20+ with \`@atproto/repo\`, \`@atproto/crypto\`, \`@atproto/lex-cbor\`):`,
    `   \`\`\`bash`,
    `   node verify_evidence.mjs`,
    `   \`\`\``,
    `3. \`verify_evidence.mjs\` will independently verify:`,
    `   - Every file's SHA-256 digest against \`MANIFEST.sha256.json\``,
    `   - The AppView's ECDSA signature in \`MANIFEST.sig.json\``,
    `   - Every raw author-signed \`.car\` file in \`proofs/*.car\` (ECDSA commit signature + MST inclusion of deleted post CBOR blocks + MST non-inclusion on delete commits).`,
    ``,
  ].join('\n');

  entries.push(
    { path: 'REPORT.md', data: reportMarkdown, modifiedAt: now },
    { path: 'README_VERIFY.md', data: readmeVerify, modifiedAt: now },
    {
      path: 'verify_evidence.mjs',
      data: STANDALONE_VERIFIER_SCRIPT,
      modifiedAt: now,
    },
    {
      path: 'proofs/commit_proofs_ledger.json',
      data: stringifyJsonSafe(proofLedgerEntries),
      modifiedAt: now,
    },
    {
      path: 'proofs/verified_deleted_records_from_car.json',
      data: stringifyJsonSafe(verifiedRecordsFromCar),
      modifiedAt: now,
    },
    {
      path: 'evidence/deleted_records_tombstones.json',
      data: stringifyJsonSafe(tombstones),
      modifiedAt: now,
    },
    {
      path: 'evidence/post_edit_versions.json',
      data: stringifyJsonSafe(editVersions),
      modifiedAt: now,
    },
    {
      path: 'evidence/live_posts_snapshot.json',
      data: stringifyJsonSafe(livePosts),
      modifiedAt: now,
    },
    {
      path: 'identity/did_lineage_and_plc_audit.json',
      data: stringifyJsonSafe({
        involvedDids,
        currentProfiles: userProfiles,
        identityEvents: identityLineage,
      }),
      modifiedAt: now,
    },
    {
      path: 'heuristics/dogpile_raid_analysis.json',
      data: stringifyJsonSafe(dogpileReport),
      modifiedAt: now,
    },
    {
      path: 'heuristics/coordination_cib_graph.json',
      data: stringifyJsonSafe(cibReport),
      modifiedAt: now,
    },
    {
      path: 'heuristics/harassment_block_evasion_and_lists.json',
      data: stringifyJsonSafe(harassmentReport),
      modifiedAt: now,
    },
    {
      path: 'artifacts/selectors_and_media_forensics.json',
      data: stringifyJsonSafe({
        artifacts,
        mediaForensics,
      }),
      modifiedAt: now,
    }
  );

  // Build deterministic SHA-256 manifest over all files added so far, then sign it with AppView's #atproto key!
  const manifestFiles = entries.map((e) => {
    const buf =
      typeof e.data === 'string' ? Buffer.from(e.data, 'utf8') : e.data;
    return {
      path: e.path,
      bytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  });

  const manifestJson = JSON.stringify(
    {
      caseId,
      caseTitle,
      phenomenon,
      generatedAt: now.toISOString(),
      appviewDid,
      files: manifestFiles,
    },
    null,
    2
  );
  const manifestBuf = Buffer.from(manifestJson, 'utf8');
  const manifestSha256 = crypto
    .createHash('sha256')
    .update(manifestBuf)
    .digest('hex');
  const manifestSigBytes = signAtprotoBytes(new Uint8Array(manifestBuf));

  const sigJson = JSON.stringify(
    {
      appviewDid,
      publicKeyMultibase: appviewPubKey,
      manifestSha256,
      signatureBase64: Buffer.from(manifestSigBytes).toString('base64'),
      signedAt: now.toISOString(),
    },
    null,
    2
  );

  entries.push(
    { path: 'MANIFEST.sha256.json', data: manifestBuf, modifiedAt: now },
    { path: 'MANIFEST.sig.json', data: sigJson, modifiedAt: now }
  );

  const zipBuffer = buildZipArchive(entries);
  const filename = `aurora-ts-evidence-${caseId}.zip`;

  return {
    caseId,
    filename,
    zipBuffer,
    summary: {
      caseId,
      phenomenon,
      involvedDidCount: involvedDids.length,
      tombstoneCount: tombstones.length,
      carProofCount: carFileIdx - 1,
      recoveredCarRecordCount: verifiedRecordsFromCar.length,
      dogpileIncidentCount: dogpileReport.incidents.length,
      coordinatedClusterCount: cibReport.clusters.length,
      blockEvasionCount: harassmentReport.blockEvasionIncidents.length,
      weaponizedListCount: harassmentReport.weaponizedListIncidents.length,
    },
  };
}
