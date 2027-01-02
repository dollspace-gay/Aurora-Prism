/**
 * AT Protocol Repo v3 Commit, MST Proof & ECDSA Signature Verifier
 *
 * Verifies incoming firehose #commit CAR payloads:
 * 1. Parses the CAR root commit block and verifies commit.did === repo and commit.rev consistency
 * 2. Verifies Merkle Search Tree (MST) inclusion proofs for create/update ops and non-inclusion proofs for delete ops
 * 3. Resolves the repo DID's #atproto verificationMethod publicKeyMultibase and verifies the ECDSA commit signature
 *    via @atproto/repo verifyCommitSig (always enforced whenever the DID document resolves, and required for all
 *    commits when FIREHOSE_STRICT_SIGNATURES=true)
 * 4. Checks per-repository TID rev monotonicity to reject replayed/stale commits
 */

import {
  readCarWithRoot,
  MemoryBlockstore,
  MST,
  def,
  verifyCommitSig,
} from '@atproto/repo';
import { CID } from 'multiformats/cid';
import { didResolver } from './did-resolver';

const TID_REGEX = /^[234567abcdefghijklmnopqrstuvwxyz]{13}$/;

interface CachedSigningKey {
  didKey: string | null;
  expiresAt: number;
}

export interface CommitVerificationOp {
  action: 'create' | 'update' | 'delete' | string;
  path: string;
  cid?: string | CID | null;
}

export interface CommitProofMetadata {
  commitCid: string;
  rev: string;
  mstRootCid: string;
  prevDataCid: string | null;
  sigBase64: string;
  signingDidKey: string | null;
  signatureVerified: boolean;
  carSliceBase64: string | null;
}

export interface CommitVerificationResult {
  valid: boolean;
  reason?: string;
  rev?: string;
  signatureVerified?: boolean;
  proof?: CommitProofMetadata;
}

export class CommitVerifierService {
  private keyCache = new Map<string, CachedSigningKey>();
  private readonly CACHE_TTL_MS = 10 * 60 * 1000;
  private readonly NEGATIVE_CACHE_TTL_MS = 60 * 1000;
  private readonly MAX_CACHE_SIZE = 10000;

  /**
   * Check whether nextRev is monotonically newer than (or equal to, for idempotent retry) prevRev.
   * ATProto Repo v3 uses 13-character base32-sortable TIDs compared lexicographically by ASCII codepoint.
   */
  isMonotonicRev(
    prevRev: string | null | undefined,
    nextRev: string | null | undefined,
    allowEqual: boolean = false
  ): boolean {
    if (!prevRev || !nextRev) return true;
    if (!TID_REGEX.test(prevRev) || !TID_REGEX.test(nextRev)) {
      return true;
    }
    return allowEqual ? nextRev >= prevRev : nextRev > prevRev;
  }

  private async resolveRepoSigningDidKey(did: string): Promise<string | null> {
    if (did.startsWith('did:key:')) {
      return did;
    }

    const now = Date.now();
    const cached = this.keyCache.get(did);
    if (cached && cached.expiresAt > now) {
      return cached.didKey;
    }

    let didKey: string | null = null;
    try {
      const doc = await didResolver.resolveDID(did);
      const methods = doc?.verificationMethod || [];
      const atprotoMethod =
        methods.find(
          (m) => m.id === `${did}#atproto` || m.id.endsWith('#atproto')
        ) || methods[0];

      if (atprotoMethod?.publicKeyMultibase) {
        didKey = `did:key:${atprotoMethod.publicKeyMultibase}`;
      }
    } catch {
      didKey = null;
    }

    if (this.keyCache.size >= this.MAX_CACHE_SIZE) {
      const firstKey = this.keyCache.keys().next().value;
      if (firstKey) this.keyCache.delete(firstKey);
    }

    this.keyCache.set(did, {
      didKey,
      expiresAt:
        now + (didKey ? this.CACHE_TTL_MS : this.NEGATIVE_CACHE_TTL_MS),
    });

    return didKey;
  }

  invalidateSigningKey(did: string): void {
    this.keyCache.delete(did);
  }

  /**
   * Verify a Repo v3 commit CAR diff, MST proofs, and commit signature.
   */
  async verifyFirehoseCommit(params: {
    repo: string;
    rev?: string;
    blocks?: Uint8Array | null;
    ops: CommitVerificationOp[];
  }): Promise<CommitVerificationResult> {
    const { repo, rev, blocks, ops } = params;
    const strictSignatures = process.env.FIREHOSE_STRICT_SIGNATURES === 'true';

    if (!blocks || blocks.byteLength === 0) {
      if (strictSignatures) {
        return {
          valid: false,
          reason: 'Missing CAR blocks in strict verification mode',
        };
      }
      return { valid: true, rev, signatureVerified: false };
    }

    try {
      const car = await readCarWithRoot(blocks);
      const blockstore = new MemoryBlockstore(car.blocks);
      const commitObj = await blockstore.readObj(car.root, def.commit);

      if (commitObj.did !== repo) {
        return {
          valid: false,
          reason: `Commit DID mismatch: header repo=${repo} vs signed commit.did=${commitObj.did}`,
        };
      }

      if (rev && commitObj.rev && commitObj.rev !== rev) {
        return {
          valid: false,
          reason: `Commit rev mismatch: frame rev=${rev} vs signed commit.rev=${commitObj.rev}`,
        };
      }

      // Verify MST inclusion / deletion proofs for every operation
      const mst = MST.load(blockstore, commitObj.data);
      for (const op of ops) {
        if (!op.path) continue;
        const foundCid = await mst.get(op.path);

        if (op.action === 'delete') {
          if (foundCid !== null) {
            return {
              valid: false,
              reason: `MST non-inclusion proof failed for delete ${op.path}: key still points to ${foundCid.toString()}`,
            };
          }
        } else if (op.action === 'create' || op.action === 'update') {
          const expectedCidStr =
            typeof op.cid === 'string'
              ? op.cid
              : op.cid
                ? op.cid.toString()
                : '';
          if (!foundCid || foundCid.toString() !== expectedCidStr) {
            return {
              valid: false,
              reason: `MST inclusion proof failed for ${op.action} ${op.path}: expected ${expectedCidStr}, got ${foundCid?.toString() || 'null'}`,
            };
          }
          if (!car.blocks.has(foundCid)) {
            return {
              valid: false,
              reason: `CAR missing record block ${foundCid.toString()} for ${op.path}`,
            };
          }
        }
      }

      const commitCid = car.root.toString();
      const mstRootCid = commitObj.data.toString();
      const prevDataCid = commitObj.prev ? commitObj.prev.toString() : null;
      const sigBase64 = Buffer.from(commitObj.sig).toString('base64');
      const carSliceBase64 =
        blocks.byteLength <= 131072
          ? Buffer.from(blocks).toString('base64')
          : null;

      // Verify cryptographic ECDSA signature when DID signing key is resolvable (or strictly required)
      const didKey = await this.resolveRepoSigningDidKey(repo);
      if (didKey) {
        const sigValid = await verifyCommitSig(commitObj, didKey);
        if (!sigValid) {
          return {
            valid: false,
            reason: `Invalid cryptographic commit signature for ${repo} (key=${didKey})`,
            signatureVerified: false,
          };
        }
        return {
          valid: true,
          rev: commitObj.rev,
          signatureVerified: true,
          proof: {
            commitCid,
            rev: commitObj.rev,
            mstRootCid,
            prevDataCid,
            sigBase64,
            signingDidKey: didKey,
            signatureVerified: true,
            carSliceBase64,
          },
        };
      }

      if (strictSignatures) {
        return {
          valid: false,
          reason: `Could not resolve #atproto signing key for ${repo} in strict verification mode`,
          signatureVerified: false,
        };
      }

      return {
        valid: true,
        rev: commitObj.rev,
        signatureVerified: false,
        proof: {
          commitCid,
          rev: commitObj.rev,
          mstRootCid,
          prevDataCid,
          sigBase64,
          signingDidKey: null,
          signatureVerified: false,
          carSliceBase64,
        },
      };
    } catch (error) {
      return {
        valid: false,
        reason: `CAR/MST verification error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Re-verify an archived Repo v3 CAR slice, MST inclusion/non-inclusion proofs, and ECDSA signature
   * independently on demand for OSINT chain-of-custody verification.
   */
  async reverifyArchivedCarProof(params: {
    repoDid: string;
    carSliceBase64: string;
    signingDidKey?: string | null;
    ops?: CommitVerificationOp[];
  }): Promise<{
    valid: boolean;
    signatureVerified: boolean;
    mstVerified: boolean;
    commitCid?: string;
    rev?: string;
    mstRootCid?: string;
    signingDidKey?: string | null;
    verifiedOps?: Array<{
      action: string;
      path: string;
      mstValue: string | null;
      verified: boolean;
    }>;
    reason?: string;
  }> {
    try {
      const blocks = new Uint8Array(
        Buffer.from(params.carSliceBase64, 'base64')
      );
      const car = await readCarWithRoot(blocks);
      const blockstore = new MemoryBlockstore(car.blocks);
      const commitObj = await blockstore.readObj(car.root, def.commit);

      if (commitObj.did !== params.repoDid) {
        return {
          valid: false,
          signatureVerified: false,
          mstVerified: false,
          reason: `DID mismatch in archived CAR: expected ${params.repoDid}, got ${commitObj.did}`,
        };
      }

      const mst = MST.load(blockstore, commitObj.data);
      const verifiedOps: Array<{
        action: string;
        path: string;
        mstValue: string | null;
        verified: boolean;
      }> = [];
      let mstVerified = true;

      for (const op of params.ops || []) {
        if (!op.path) continue;
        const foundCid = await mst.get(op.path);
        const foundStr = foundCid ? foundCid.toString() : null;
        let ok = true;
        if (op.action === 'delete') {
          ok = foundCid === null;
        } else if (op.action === 'create' || op.action === 'update') {
          const expectedStr =
            typeof op.cid === 'string'
              ? op.cid
              : op.cid
                ? op.cid.toString()
                : '';
          ok = Boolean(foundStr && (!expectedStr || foundStr === expectedStr));
        }
        if (!ok) mstVerified = false;
        verifiedOps.push({
          action: op.action,
          path: op.path,
          mstValue: foundStr,
          verified: ok,
        });
      }

      const effectiveKey =
        params.signingDidKey ||
        (await this.resolveRepoSigningDidKey(params.repoDid));
      let signatureVerified = false;
      if (effectiveKey) {
        signatureVerified = await verifyCommitSig(commitObj, effectiveKey);
      }

      return {
        valid: mstVerified && (effectiveKey ? signatureVerified : true),
        signatureVerified,
        mstVerified,
        commitCid: car.root.toString(),
        rev: commitObj.rev,
        mstRootCid: commitObj.data.toString(),
        signingDidKey: effectiveKey,
        verifiedOps,
      };
    } catch (error) {
      return {
        valid: false,
        signatureVerified: false,
        mstVerified: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

export const commitVerifier = new CommitVerifierService();
