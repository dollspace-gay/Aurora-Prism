import { didResolver } from './did-resolver';

class IdentityResolver {
  private cache: Map<string, string>;
  private resolving: Map<string, Promise<string | null>>;

  constructor() {
    this.cache = new Map();
    this.resolving = new Map();
  }

  async resolveDidToHandle(did: string): Promise<string | null> {
    if (this.cache.has(did)) {
      return this.cache.get(did)!;
    }

    if (this.resolving.has(did)) {
      return this.resolving.get(did)!;
    }

    const promise = (async () => {
      try {
        // Delegate to didResolver.resolveDIDToHandle which enforces bidirectional handle verification
        const verifiedHandle = await didResolver.resolveDIDToHandle(did);
        if (verifiedHandle) {
          this.cache.set(did, verifiedHandle);
        }
        this.resolving.delete(did);
        return verifiedHandle;
      } catch {
        this.resolving.delete(did);
        return null;
      }
    })();

    this.resolving.set(did, promise);
    return promise;
  }

  async resolveDidsToHandles(dids: string[]): Promise<Map<string, string>> {
    const results = new Map<string, string>();

    const promises = dids.map(async (did) => {
      const handle = await this.resolveDidToHandle(did);
      if (handle) {
        results.set(did, handle);
      }
    });

    await Promise.all(promises);
    return results;
  }

  clearCache() {
    this.cache.clear();
    this.resolving.clear();
  }
}

export const identityResolver = new IdentityResolver();
