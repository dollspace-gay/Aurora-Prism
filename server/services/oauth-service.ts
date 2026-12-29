import {
  NodeOAuthClient,
  NodeSavedState,
  NodeSavedSession,
} from '@atproto/oauth-client-node';
import { JoseKey } from '@atproto/jwk-jose';
import { generateKeyPairSync, webcrypto } from 'crypto';
import { decodeDidWebHostAndPath, isLoopbackHost } from '../utils/atproto-keys';

const DEFAULT_OAUTH_SCOPE =
  process.env.OAUTH_SCOPE || 'atproto transition:generic';

const getBaseUrlInfo = (): { baseUrl: string; isLoopback: boolean } => {
  if (process.env.APPVIEW_DID) {
    const appviewDid = process.env.APPVIEW_DID;
    if (appviewDid.startsWith('did:web:')) {
      const { origin, isLoopback } = decodeDidWebHostAndPath(appviewDid);
      return { baseUrl: origin, isLoopback };
    }
    try {
      const u = new URL(appviewDid);
      return { baseUrl: appviewDid, isLoopback: isLoopbackHost(u.host) };
    } catch {
      return { baseUrl: appviewDid, isLoopback: false };
    }
  }

  if (process.env.REPLIT_DOMAINS) {
    const domain = process.env.REPLIT_DOMAINS.split(',')[0];
    return { baseUrl: `https://${domain}`, isLoopback: isLoopbackHost(domain) };
  }

  const port = process.env.PORT || '5000';
  return { baseUrl: `http://127.0.0.1:${port}`, isLoopback: true };
};

const { baseUrl: BASE_URL, isLoopback: IS_LOOPBACK_BASE } = getBaseUrlInfo();
const LOOPBACK_REDIRECT_URL = BASE_URL.replace(
  /^https?:\/\/localhost(:\d+)?/,
  (_m, portPart) => `http://127.0.0.1${portPart || ''}`
);
const CALLBACK_URL = `${IS_LOOPBACK_BASE ? LOOPBACK_REDIRECT_URL : BASE_URL}/api/auth/callback`;
const CLIENT_ID = IS_LOOPBACK_BASE
  ? `http://localhost?redirect_uri=${encodeURIComponent(CALLBACK_URL)}&scope=${encodeURIComponent(DEFAULT_OAUTH_SCOPE)}`
  : `${BASE_URL}/client-metadata.json`;

class DatabaseStateStore {
  private readonly STATE_TTL = 10 * 60 * 1000;

  constructor() {
    setInterval(() => this.cleanup(), 60000);
  }

  private async cleanup() {
    const { storage } = await import('../storage');
    await storage.deleteExpiredOAuthStates();
  }

  async set(key: string, state: NodeSavedState): Promise<void> {
    const { storage } = await import('../storage');
    const expiresAt = new Date(Date.now() + this.STATE_TTL);
    await storage.saveOAuthState(key, state, expiresAt);
  }

  async get(key: string): Promise<NodeSavedState | undefined> {
    const { storage } = await import('../storage');
    const state = await storage.getOAuthState(key);
    return state as NodeSavedState | undefined;
  }

  async del(key: string): Promise<void> {
    const { storage } = await import('../storage');
    await storage.deleteOAuthState(key);
  }
}

class DatabaseSessionStore {
  private locks = new Map<string, Promise<void>>();

  async lock<T>(key: string, fn: () => T | PromiseLike<T>): Promise<T> {
    while (this.locks.has(key)) {
      await this.locks.get(key);
    }

    let releaseLock: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    this.locks.set(key, lockPromise);

    try {
      return await fn();
    } finally {
      this.locks.delete(key);
      releaseLock!();
    }
  }

  async set(sub: string, session: NodeSavedSession): Promise<void> {
    return this.lock(sub, async () => {
      const { storage } = await import('../storage');
      const { encryptionService } = await import('./encryption');

      const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

      const existingUser = await storage.getUser(sub);
      if (!existingUser) {
        await storage.createUser({
          did: sub,
          handle: sub,
        });
        console.log('[OAUTH] Created user record for %s', sub);
      }

      // SECURITY: Encrypt sensitive session data before any storage operation
      // Never log or expose session object - it contains OAuth tokens
      let encryptedSession: string;
      let encryptedRefreshToken: string;

      try {
        encryptedSession = await encryptionService.encrypt(
          JSON.stringify(session)
        );
      } catch {
        // SECURITY: Never include session data in error logs
        console.error('[OAUTH] Failed to encrypt session for user');
        throw new Error('Session encryption failed');
      }

      try {
        encryptedRefreshToken = session.tokenSet.refresh_token
          ? await encryptionService.encrypt(session.tokenSet.refresh_token)
          : '';
      } catch {
        // SECURITY: Never include token data in error logs
        console.error('[OAUTH] Failed to encrypt refresh token for user');
        throw new Error('Token encryption failed');
      }

      // Extract only safe metadata before storage operations
      const pdsEndpoint = session.tokenSet.iss || '';

      const existingSession = await storage.getSession(sub);

      if (existingSession) {
        await storage.updateSession(sub, {
          accessToken: encryptedSession,
          refreshToken: encryptedRefreshToken,
          expiresAt,
        });
      } else {
        await storage.createSession({
          id: sub,
          userDid: sub,
          accessToken: encryptedSession,
          refreshToken: encryptedRefreshToken,
          pdsEndpoint,
          expiresAt,
        });
      }
    });
  }

  async get(sub: string): Promise<NodeSavedSession | undefined> {
    return this.lock(sub, async () => {
      const { storage } = await import('../storage');
      const { encryptionService } = await import('./encryption');

      const dbSession = await storage.getSession(sub);
      if (!dbSession) return undefined;

      try {
        const savedSession = JSON.parse(
          await encryptionService.decrypt(dbSession.accessToken)
        );
        return savedSession as NodeSavedSession;
      } catch {
        // SECURITY: Never log error details - could contain partial token data
        console.error('[OAUTH] Failed to decrypt session for user');
        return undefined;
      }
    });
  }

  async del(sub: string): Promise<void> {
    return this.lock(sub, async () => {
      const { storage } = await import('../storage');
      await storage.deleteSession(sub);
    });
  }
}

export class OAuthService {
  private client: NodeOAuthClient | null = null;
  private publicJwks: { keys: unknown[] } = { keys: [] };
  private initPromise: Promise<void>;

  constructor() {
    this.initPromise = this.initialize();
  }

  private async initialize() {
    try {
      const keysetPath = process.env.OAUTH_KEYSET_PATH;

      if (!keysetPath) {
        throw new Error(
          'OAUTH_KEYSET_PATH environment variable is required. ' +
            'Generate keys using oauth-keyset-json.sh and mount oauth-keyset.json'
        );
      }

      console.log('[OAUTH] Loading keyset from file: %s', keysetPath);
      const fs = await import('fs/promises');
      const keysetData = JSON.parse(await fs.readFile(keysetPath, 'utf-8'));

      if (!keysetData.privateKeyPem || !keysetData.kid) {
        throw new Error(
          'Invalid oauth-keyset.json: missing privateKeyPem or kid'
        );
      }

      const keyset = [
        await JoseKey.fromImportable(keysetData.privateKeyPem, keysetData.kid),
      ];
      console.log('[OAUTH] Loaded keyset from file successfully');

      const sessionStore = new DatabaseSessionStore();

      // Runtime implementation functions for OAuth client
      const requestLock = <T>(
        key: string,
        fn: () => T | PromiseLike<T>
      ): Promise<T> => {
        return sessionStore.lock(key, fn);
      };

      const getRandomValues = (byteLength: number): Uint8Array => {
        const array = new Uint8Array(byteLength);
        webcrypto.getRandomValues(array);
        return array;
      };

      const digest = async (
        data: Uint8Array,
        algorithm: { name: string }
      ): Promise<Uint8Array> => {
        const algoName = algorithm.name.toUpperCase().replace(/(\d+)/, '-$1');
        const hash = await webcrypto.subtle.digest(algoName, data);
        return new Uint8Array(hash);
      };

      const createKey = async (
        _algs: string[]
      ): Promise<Awaited<ReturnType<typeof JoseKey.fromImportable>>> => {
        // Generate ES256 key pair using crypto
        const { privateKey } = generateKeyPairSync('ec', {
          namedCurve: 'P-256',
          publicKeyEncoding: { type: 'spki', format: 'pem' },
          privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        });

        // Convert to JoseKey format
        return await JoseKey.fromImportable(privateKey, 'dpop');
      };

      const clientMetadata = IS_LOOPBACK_BASE
        ? {
            client_id: CLIENT_ID,
            client_name: 'AT Protocol AppView (Loopback)',
            redirect_uris: [CALLBACK_URL] as [string, ...string[]],
            grant_types: ['authorization_code', 'refresh_token'] as [
              'authorization_code',
              'refresh_token',
            ],
            scope: DEFAULT_OAUTH_SCOPE,
            response_types: ['code'] as ['code'],
            application_type: 'native' as const,
            token_endpoint_auth_method: 'none' as const,
            dpop_bound_access_tokens: true,
          }
        : {
            client_id: CLIENT_ID,
            client_name: 'AT Protocol AppView',
            client_uri: BASE_URL,
            redirect_uris: [CALLBACK_URL] as [string, ...string[]],
            grant_types: ['authorization_code', 'refresh_token'] as [
              'authorization_code',
              'refresh_token',
            ],
            scope: DEFAULT_OAUTH_SCOPE,
            response_types: ['code'] as ['code'],
            application_type: 'web' as const,
            token_endpoint_auth_method: 'private_key_jwt' as const,
            token_endpoint_auth_signing_alg: 'ES256' as const,
            dpop_bound_access_tokens: true,
            jwks_uri: `${BASE_URL}/jwks.json`,
          };

      this.client = new NodeOAuthClient({
        clientMetadata,
        ...(IS_LOOPBACK_BASE ? {} : { keyset }),
        stateStore: new DatabaseStateStore(),
        sessionStore,
        runtimeImplementation: {
          requestLock,
          getRandomValues,
          digest,
          createKey,
        },
      });
      this.publicJwks = {
        keys: keyset.map((k) => k.publicJwk).filter(Boolean),
      };

      console.log('[OAUTH] Client initialized successfully');
    } catch (error) {
      console.error('[OAUTH] Failed to initialize client:', error);
      throw error;
    }
  }

  async ensureInitialized() {
    await this.initPromise;
    if (!this.client) {
      throw new Error('OAuth client not initialized');
    }
    return this.client;
  }

  get clientMetadata() {
    return this.client?.clientMetadata;
  }

  get jwks() {
    return this.client?.jwks ?? this.publicJwks;
  }

  async initiateLogin(
    handle: string,
    state: string,
    scope?: string
  ): Promise<string> {
    const client = await this.ensureInitialized();
    const url = await client.authorize(handle, {
      state,
      ...(scope ? { scope } : {}),
    });
    return url.toString();
  }

  async handleCallback(params: URLSearchParams): Promise<{
    success: boolean;
    session?: {
      did: string;
      handle?: string;
    };
    state?: string | null;
    error?: string;
  }> {
    try {
      const client = await this.ensureInitialized();
      const result = await client.callback(params);

      return {
        success: true,
        session: {
          did: result.session.did,
        },
        state: result.state,
      };
    } catch (error) {
      console.error('[OAUTH] Callback error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'OAuth callback failed',
      };
    }
  }

  async getSession(did: string) {
    const client = await this.ensureInitialized();
    try {
      return await client.restore(did);
    } catch (error) {
      console.error('[OAUTH] Failed to restore session:', error);
      return null;
    }
  }

  async revokeSession(did: string) {
    const client = await this.ensureInitialized();
    try {
      await client.revoke(did);
    } catch (error) {
      console.error('[OAUTH] Failed to revoke session:', error);
    }
  }
}

export const oauthService = new OAuthService();
