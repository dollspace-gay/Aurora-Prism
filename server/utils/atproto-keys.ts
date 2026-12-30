import fs from 'fs';
import crypto from 'crypto';
import { fromString, concat } from 'uint8arrays';
import { base58btc } from 'multiformats/bases/base58';
import { varint } from 'multiformats';
import { secp256k1 } from '@noble/curves/secp256k1';
import { p256 } from '@noble/curves/p256';
import { sha256 } from '@noble/hashes/sha256';

interface LoadedAtprotoKey {
  curve: 'secp256k1' | 'p256';
  privateKeyBytes: Uint8Array;
  publicKeyCompressed: Uint8Array;
  publicKeyMultibase: string;
}

let cachedKey: LoadedAtprotoKey | null = null;

function encodeMultikey(codec: number, compressedPubKey: Uint8Array): string {
  const prefixLen = varint.encodingLength(codec);
  const prefix = new Uint8Array(prefixLen);
  varint.encodeTo(codec, prefix);
  return base58btc.encode(concat([prefix, compressedPubKey]));
}

function loadKeyFromPem(pem: string): LoadedAtprotoKey | null {
  try {
    const keyObj = crypto.createPrivateKey({ key: pem, format: 'pem' });
    const jwk = keyObj.export({ format: 'jwk' }) as {
      kty?: string;
      crv?: string;
      d?: string;
    };
    if (jwk.kty !== 'EC' || !jwk.d) {
      return null;
    }
    const privateKeyBytes = fromString(jwk.d, 'base64url');
    if (jwk.crv === 'secp256k1') {
      const publicKeyCompressed = secp256k1.getPublicKey(privateKeyBytes, true);
      return {
        curve: 'secp256k1',
        privateKeyBytes,
        publicKeyCompressed,
        publicKeyMultibase: encodeMultikey(0xe7, publicKeyCompressed),
      };
    }
    if (jwk.crv === 'P-256') {
      const publicKeyCompressed = p256.getPublicKey(privateKeyBytes, true);
      return {
        curve: 'p256',
        privateKeyBytes,
        publicKeyCompressed,
        publicKeyMultibase: encodeMultikey(0x1200, publicKeyCompressed),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function getAppViewSigningKey(): LoadedAtprotoKey {
  if (cachedKey) {
    return cachedKey;
  }

  const privateKeyPath =
    process.env.APPVIEW_PRIVATE_KEY_PATH || '/app/appview-private.pem';
  if (fs.existsSync(privateKeyPath)) {
    try {
      const pem = fs.readFileSync(privateKeyPath, 'utf-8').trim();
      const loaded = loadKeyFromPem(pem);
      if (loaded) {
        cachedKey = loaded;
        return loaded;
      }
    } catch {
      // Fall through to secondary key sources
    }
  }

  const oauthKeysetPath = process.env.OAUTH_KEYSET_PATH;
  if (oauthKeysetPath && fs.existsSync(oauthKeysetPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(oauthKeysetPath, 'utf-8')) as {
        privateKeyPem?: string;
      };
      if (raw.privateKeyPem) {
        const loaded = loadKeyFromPem(raw.privateKeyPem);
        if (loaded) {
          cachedKey = loaded;
          return loaded;
        }
      }
    } catch {
      // Fall through to deterministic fallback
    }
  }

  const seedSource =
    process.env.APPVIEW_SIGNING_KEY ||
    process.env.SESSION_SECRET ||
    'aurora-prism-atproto-signing-key';
  const privateKeyBytes = sha256(new TextEncoder().encode(seedSource));
  const publicKeyCompressed = secp256k1.getPublicKey(privateKeyBytes, true);
  cachedKey = {
    curve: 'secp256k1',
    privateKeyBytes,
    publicKeyCompressed,
    publicKeyMultibase: encodeMultikey(0xe7, publicKeyCompressed),
  };
  return cachedKey;
}

export function getAppViewPublicKeyMultibase(): string {
  if (process.env.APPVIEW_ATPROTO_PUBKEY_MULTIBASE) {
    return process.env.APPVIEW_ATPROTO_PUBKEY_MULTIBASE;
  }
  return getAppViewSigningKey().publicKeyMultibase;
}

export function signAtprotoBytes(data: Uint8Array): Uint8Array {
  const key = getAppViewSigningKey();
  const digest = sha256(data);
  if (key.curve === 'p256') {
    const sig = p256.sign(digest, key.privateKeyBytes, { lowS: true });
    return sig.toCompactRawBytes();
  }
  const sig = secp256k1.sign(digest, key.privateKeyBytes, { lowS: true });
  return sig.toCompactRawBytes();
}

function base64UrlEncode(input: Uint8Array | string): string {
  const buf =
    typeof input === 'string'
      ? Buffer.from(input, 'utf-8')
      : Buffer.from(input);
  return buf.toString('base64url');
}

export function mintAtprotoServiceJwt(params: {
  iss: string;
  aud: string;
  sub?: string;
  lxm?: string;
  expiresInSec?: number;
}): string {
  const key = getAppViewSigningKey();
  const alg = key.curve === 'p256' ? 'ES256' : 'ES256K';
  const now = Math.floor(Date.now() / 1000);
  const exp = now + (params.expiresInSec ?? 60);
  const jti = crypto.randomBytes(16).toString('hex');

  const header = { typ: 'JWT', alg };
  const payload: Record<string, unknown> = {
    iss: params.iss,
    aud: params.aud,
    iat: now,
    exp,
    jti,
  };
  if (params.sub) payload.sub = params.sub;
  if (params.lxm) payload.lxm = params.lxm;

  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
    JSON.stringify(payload)
  )}`;
  const sigBytes = signAtprotoBytes(new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64UrlEncode(sigBytes)}`;
}

export function isLoopbackHost(hostOrHostname: string): boolean {
  const hostname = hostOrHostname
    .replace(/^\[/, '')
    .replace(/\](:\d+)?$/, '')
    .split(':')[0]
    .toLowerCase();
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname.endsWith('.localhost')
  );
}

export function buildUntaintedLoopbackUrl(parsed: URL): string | null {
  if (!isLoopbackHost(parsed.hostname)) return null;
  const scheme =
    parsed.protocol === 'https:'
      ? 'https'
      : parsed.protocol === 'http:'
        ? 'http'
        : null;
  if (!scheme) return null;
  const hostLiteral =
    parsed.hostname.toLowerCase() === 'localhost' ? 'localhost' : '127.0.0.1';
  const portNum = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : scheme === 'https'
      ? 443
      : 80;
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return null;
  }
  const fixedOrigin = `${scheme}://${hostLiteral}:${portNum}`;
  if (parsed.pathname.includes('..') || parsed.pathname.includes('\\')) {
    return null;
  }
  const candidate = new URL(fixedOrigin);
  candidate.pathname = parsed.pathname;
  candidate.search = parsed.search;
  if (candidate.origin !== fixedOrigin) {
    return null;
  }
  return candidate.toString();
}

export function decodeDidWebHostAndPath(did: string): {
  host: string;
  path: string;
  isLoopback: boolean;
  origin: string;
  didDocUrl: string;
} {
  const stripped = did.replace(/^did:web:/, '');
  const parts = stripped.split(':').map((part) => decodeURIComponent(part));
  const host = parts[0];
  const path = parts.length > 1 ? '/' + parts.slice(1).join('/') : '';
  const loopback = isLoopbackHost(host);
  const protocol =
    loopback && process.env.DID_WEB_ALLOW_HTTP !== 'false' ? 'http' : 'https';
  const origin = `${protocol}://${host}`;
  const didDocUrl = path
    ? `${origin}${path}/did.json`
    : `${origin}/.well-known/did.json`;
  return { host, path, isLoopback: loopback, origin, didDocUrl };
}
