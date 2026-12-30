/**
 * PDS Client Service for AT Protocol
 *
 * Handles communication with Personal Data Servers (PDS)
 * - Token verification
 * - Proxying write operations
 * - API requests with authentication
 */

import { isUrlSafeToFetch } from '../utils/security';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- XRPC responses have dynamic structure
interface XRPCResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
}

export class PDSClient {
  /**
   * Verify an access token by calling an authenticated endpoint
   * Returns the DID associated with the token if valid, null otherwise
   */
  async verifyToken(
    expectedDid: string,
    pdsEndpoint: string,
    accessToken: string
  ): Promise<string | null> {
    try {
      const url = `${pdsEndpoint}/xrpc/com.atproto.server.getSession`;

      // SSRF protection: validate PDS endpoint
      if (!isUrlSafeToFetch(url)) {
        console.error('[PDS_CLIENT] SSRF protection: blocked unsafe PDS URL');
        return null;
      }

      // Use com.atproto.server.getSession - requires valid auth
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10000),
      });

      if (!response.ok) {
        console.error(
          `[PDS_CLIENT] Token verification failed: ${response.status}`
        );
        return null;
      }

      const session = await response.json();

      // Verify the DID in the session matches the expected DID
      if (!session.did) {
        console.error('[PDS_CLIENT] Session response missing DID');
        return null;
      }

      if (session.did !== expectedDid) {
        console.error(
          `[PDS_CLIENT] DID mismatch: expected=${expectedDid}, got=${session.did}`
        );
        return null;
      }

      return session.did;
    } catch (error) {
      console.error(
        '[PDS_CLIENT] Error verifying token for %s:',
        expectedDid,
        error
      );
      return null;
    }
  }

  /**
   * Create a post on the user's PDS
   */
  async createPost(
    pdsEndpoint: string,
    accessToken: string,
    did: string,
    record: {
      text: string;
      createdAt: string;
      reply?: {
        root: { uri: string; cid: string };
        parent: { uri: string; cid: string };
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- AT Protocol embeds have dynamic structure
      embed?: any;
    }
  ): Promise<XRPCResponse<{ uri: string; cid: string }>> {
    try {
      const url = `${pdsEndpoint}/xrpc/com.atproto.repo.createRecord`;

      // SSRF protection: validate PDS endpoint
      if (!isUrlSafeToFetch(url)) {
        return {
          success: false,
          error: 'SSRF protection: blocked unsafe PDS URL',
        };
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          repo: did,
          collection: 'app.bsky.feed.post',
          record: {
            ...record,
            $type: 'app.bsky.feed.post',
          },
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (!response.ok) {
        const errorText = await response.text();
        return {
          success: false,
          error: `PDS returned ${response.status}: ${errorText}`,
        };
      }

      const data = await response.json();
      return {
        success: true,
        data: {
          uri: data.uri,
          cid: data.cid,
        },
      };
    } catch (error) {
      // SECURITY: Never log full error objects - may contain auth headers
      console.error('[PDS_CLIENT] Error creating post:', {
        name: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Create a like on the user's PDS
   */
  async createLike(
    pdsEndpoint: string,
    accessToken: string,
    did: string,
    subject: { uri: string; cid: string }
  ): Promise<XRPCResponse<{ uri: string; cid: string }>> {
    try {
      const url = `${pdsEndpoint}/xrpc/com.atproto.repo.createRecord`;

      // SSRF protection: validate PDS endpoint
      if (!isUrlSafeToFetch(url)) {
        return {
          success: false,
          error: 'SSRF protection: blocked unsafe PDS URL',
        };
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          repo: did,
          collection: 'app.bsky.feed.like',
          record: {
            subject,
            createdAt: new Date().toISOString(),
            $type: 'app.bsky.feed.like',
          },
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!response.ok) {
        const errorText = await response.text();
        return {
          success: false,
          error: `PDS returned ${response.status}: ${errorText}`,
        };
      }

      const data = await response.json();
      return {
        success: true,
        data: {
          uri: data.uri,
          cid: data.cid,
        },
      };
    } catch (error) {
      // SECURITY: Never log full error objects - may contain auth headers
      console.error('[PDS_CLIENT] Error creating like:', {
        name: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Delete a record (like, post, follow, etc.) from the user's PDS
   */
  async deleteRecord(
    pdsEndpoint: string,
    accessToken: string,
    did: string,
    collection: string,
    rkey: string
  ): Promise<XRPCResponse> {
    try {
      const url = `${pdsEndpoint}/xrpc/com.atproto.repo.deleteRecord`;

      // SSRF protection: validate PDS endpoint
      if (!isUrlSafeToFetch(url)) {
        return {
          success: false,
          error: 'SSRF protection: blocked unsafe PDS URL',
        };
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          repo: did,
          collection,
          rkey,
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!response.ok) {
        const errorText = await response.text();
        return {
          success: false,
          error: `PDS returned ${response.status}: ${errorText}`,
        };
      }

      return { success: true };
    } catch (error) {
      // SECURITY: Never log full error objects - may contain auth headers
      console.error('[PDS_CLIENT] Error deleting record:', {
        name: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Create a follow on the user's PDS
   */
  async createFollow(
    pdsEndpoint: string,
    accessToken: string,
    did: string,
    subjectDid: string
  ): Promise<XRPCResponse<{ uri: string; cid: string }>> {
    try {
      const url = `${pdsEndpoint}/xrpc/com.atproto.repo.createRecord`;

      // SSRF protection: validate PDS endpoint
      if (!isUrlSafeToFetch(url)) {
        return {
          success: false,
          error: 'SSRF protection: blocked unsafe PDS URL',
        };
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          repo: did,
          collection: 'app.bsky.graph.follow',
          record: {
            subject: subjectDid,
            createdAt: new Date().toISOString(),
            $type: 'app.bsky.graph.follow',
          },
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!response.ok) {
        const errorText = await response.text();
        return {
          success: false,
          error: `PDS returned ${response.status}: ${errorText}`,
        };
      }

      const data = await response.json();
      return {
        success: true,
        data: {
          uri: data.uri,
          cid: data.cid,
        },
      };
    } catch (error) {
      // SECURITY: Never log full error objects - may contain auth headers
      console.error('[PDS_CLIENT] Error creating follow:', {
        name: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Get a record's CID for operations that require it
   */
  async getRecordCID(
    pdsEndpoint: string,
    repo: string,
    collection: string,
    rkey: string
  ): Promise<string | null> {
    try {
      const url = `${pdsEndpoint}/xrpc/com.atproto.repo.getRecord?repo=${repo}&collection=${collection}&rkey=${rkey}`;

      // SSRF protection: validate PDS endpoint
      if (!isUrlSafeToFetch(url)) {
        console.error('[PDS_CLIENT] SSRF protection: blocked unsafe PDS URL');
        return null;
      }

      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });

      if (!response.ok) {
        return null;
      }

      const data = await response.json();
      return data.cid || null;
    } catch (error) {
      // SECURITY: Never log full error objects - may contain auth headers
      console.error('[PDS_CLIENT] Error getting record CID:', {
        name: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
      return null;
    }
  }

  /**
   * Create a session by authenticating with a PDS
   * Proxies the authentication request to the user's home PDS
   * Returns the complete PDS response to preserve all AT Protocol fields
   */

  async createSession(
    pdsEndpoint: string,
    identifier: string,
    password: string
  ): Promise<
    XRPCResponse<{
      did: string;
      handle: string;
      accessJwt: string;
      refreshJwt: string;
    }>
  > {
    try {
      const url = `${pdsEndpoint}/xrpc/com.atproto.server.createSession`;

      // SSRF protection: validate PDS endpoint
      if (!isUrlSafeToFetch(url)) {
        return {
          success: false,
          error: 'SSRF protection: blocked unsafe PDS URL',
        };
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          identifier,
          password,
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (!response.ok) {
        const errorText = await response.text();
        let errorMessage = `Authentication failed: ${response.status}`;

        try {
          const errorJson = JSON.parse(errorText);
          errorMessage = errorJson.message || errorJson.error || errorMessage;
        } catch {
          // If not JSON, use the status message
        }

        console.error('[PDS_CLIENT] Create session failed: %s', errorMessage);
        return {
          success: false,
          error: errorMessage,
        };
      }

      const data = await response.json();

      // Validate response has minimum required fields
      if (!data.accessJwt || !data.refreshJwt || !data.did || !data.handle) {
        console.error(
          '[PDS_CLIENT] Invalid session response - missing required fields'
        );
        return {
          success: false,
          error: 'Invalid session response from PDS',
        };
      }

      console.log(
        `[PDS_CLIENT] Successfully created session for ${data.handle} (${data.did})`
      );

      // Return the complete response from PDS to preserve all AT Protocol fields
      // (active, status, authFactorToken, email, emailConfirmed, didDoc, etc.)
      return {
        success: true,
        data,
      };
    } catch (error) {
      // SECURITY: Never log full error objects - may contain auth headers
      console.error('[PDS_CLIENT] Error creating session:', {
        name: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Refresh an access token using a refresh token
   * Returns new access token, refresh token, and expiry information
   */
  async refreshAccessToken(
    pdsEndpoint: string,
    refreshToken: string
  ): Promise<
    XRPCResponse<{
      accessJwt: string;
      refreshJwt: string;
      did: string;
      handle: string;
    }>
  > {
    try {
      const url = `${pdsEndpoint}/xrpc/com.atproto.server.refreshSession`;

      // SSRF protection: validate PDS endpoint
      if (!isUrlSafeToFetch(url)) {
        return {
          success: false,
          error: 'SSRF protection: blocked unsafe PDS URL',
        };
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${refreshToken}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(10000),
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error(
          `[PDS_CLIENT] Token refresh failed: ${response.status} - ${errorText}`
        );
        return {
          success: false,
          error: `Token refresh failed: ${response.status}`,
        };
      }

      const data = await response.json();

      // Validate response has required fields
      if (!data.accessJwt || !data.refreshJwt || !data.did) {
        console.error(
          '[PDS_CLIENT] Invalid refresh response - missing required fields'
        );
        return {
          success: false,
          error: 'Invalid refresh response from PDS',
        };
      }

      console.log('[PDS_CLIENT] Successfully refreshed token for %s', data.did);

      return {
        success: true,
        data: {
          accessJwt: data.accessJwt,
          refreshJwt: data.refreshJwt,
          did: data.did,
          handle: data.handle || '',
        },
      };
    } catch (error) {
      // SECURITY: Never log full error objects - may contain auth headers
      console.error('[PDS_CLIENT] Error refreshing token:', {
        name: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Refresh session (alias for refreshAccessToken for XRPC compatibility)
   */

  async refreshSession(
    pdsEndpoint: string,
    refreshToken: string
  ): Promise<
    XRPCResponse<{
      accessJwt: string;
      refreshJwt: string;
      did: string;
      handle: string;
    }>
  > {
    return this.refreshAccessToken(pdsEndpoint, refreshToken);
  }

  /**
   * Get current session info using access token
   */

  async getSession(
    pdsEndpoint: string,
    accessToken: string
  ): Promise<XRPCResponse<{ did: string; handle: string }>> {
    try {
      const url = `${pdsEndpoint}/xrpc/com.atproto.server.getSession`;

      // SSRF protection: validate PDS endpoint
      if (!isUrlSafeToFetch(url)) {
        return {
          success: false,
          error: 'SSRF protection: blocked unsafe PDS URL',
        };
      }

      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10000),
      });

      if (!response.ok) {
        return {
          success: false,
          error: `Get session failed: ${response.status}`,
        };
      }

      const data = await response.json();
      return {
        success: true,
        data,
      };
    } catch (error) {
      // SECURITY: Never log full error objects - may contain auth headers
      console.error('[PDS_CLIENT] Error getting session:', {
        name: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Forwards a raw XRPC request to a PDS using the user's authentication token.
   * This method should be used when the AppView needs to make requests to a PDS
   * on behalf of a user, using the user's own authentication token.
   */
  /* eslint-disable @typescript-eslint/no-explicit-any -- XRPC proxy handles dynamic request/response data */
  async proxyXRPCWithUserAuth(
    pdsEndpoint: string,
    method: string,
    path: string,
    query: Record<string, any>,
    userToken: string,
    body: any,
    headers: any
  ): Promise<{ status: number; headers: Record<string, string>; body: any }> {
    /* eslint-enable @typescript-eslint/no-explicit-any */
    // Log request details for debugging
    // SECURITY: Never log any part of tokens - even prefixes reveal JWT structure
    console.log(
      `[PDS_CLIENT] Proxying request to PDS with user authentication:`,
      {
        pdsEndpoint,
        method,
        path,
        hasToken: !!userToken,
      }
    );

    return this.proxyXRPC(
      pdsEndpoint,
      method,
      path,
      query,
      userToken,
      body,
      headers
    );
  }

  /**
   * Forwards a raw XRPC request to a PDS.
   * This is used for proxying methods that are not implemented by the AppView.
   * It uses a strict allow-list for headers to prevent forwarding problematic ones.
   */
  /* eslint-disable @typescript-eslint/no-explicit-any -- XRPC proxy handles dynamic request/response data */
  async proxyXRPC(
    pdsEndpoint: string,
    method: string,
    path: string,
    query: Record<string, any>,
    accessToken: string,
    body: any,
    headers: any
  ): Promise<{ status: number; headers: Record<string, string>; body: any }> {
    /* eslint-enable @typescript-eslint/no-explicit-any */
    const searchParams = new URLSearchParams();
    for (const key in query) {
      const value = query[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          searchParams.append(key, item);
        }
      } else if (value !== undefined) {
        searchParams.append(key, String(value));
      }
    }

    const queryString = searchParams.toString();
    const url = `${pdsEndpoint}${path}${queryString ? `?${queryString}` : ''}`;

    // SSRF protection: validate PDS endpoint
    if (!isUrlSafeToFetch(url)) {
      console.error('[PDS_CLIENT] SSRF protection: blocked unsafe PDS URL');
      return {
        status: 403,
        headers: {},
        body: { error: 'SSRF protection: blocked unsafe PDS URL' },
      };
    }

    // Sanitize headers to prevent forwarding potentially problematic ones.
    const forwardedHeaders: Record<string, string> = {
      authorization: `Bearer ${accessToken}`,
    };
    if (headers['accept']) {
      forwardedHeaders['accept'] = headers['accept'] as string;
    }
    if (headers['user-agent']) {
      forwardedHeaders['user-agent'] = headers['user-agent'] as string;
    }
    if (headers['accept-language']) {
      forwardedHeaders['accept-language'] = headers[
        'accept-language'
      ] as string;
    }

    const fetchOptions: RequestInit = {
      method,
      headers: forwardedHeaders,
      signal: AbortSignal.timeout(20000),
    };

    if (method !== 'GET' && body && Object.keys(body).length > 0) {
      fetchOptions.body = JSON.stringify(body);
      (fetchOptions.headers as Record<string, string>)['content-type'] =
        'application/json';
    }

    // Log the request details for debugging
    console.log(`[PDS_CLIENT] Making request to PDS:`, {
      url,
      method,
      headers: {
        ...forwardedHeaders,
        authorization: forwardedHeaders.authorization
          ? 'Bearer [REDACTED]'
          : 'None',
      },
      hasBody: !!fetchOptions.body,
    });

    const response = await fetch(url, fetchOptions);

    const responseBody = await response.json().catch(() => response.text());

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() !== 'set-cookie') {
        responseHeaders[key] = value;
      }
    });

    // Log response details for debugging (avoid logging message which may contain tokens)
    console.log(`[PDS_CLIENT] PDS response:`, {
      status: response.status,
      statusText: response.statusText,
      hasBody: !!responseBody,
      // Only log error type, not message - PDS messages may contain token fragments
      errorType: responseBody?.error,
    });

    return {
      status: response.status,
      headers: responseHeaders,
      body: responseBody,
    };
  }
}

export const pdsClient = new PDSClient();
