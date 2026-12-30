import type { Request, Response, NextFunction } from 'express';
import { didResolver } from '../services/did-resolver';
import { authService, validateAndRefreshSession } from '../services/auth';
import {
  isContentTypeSafe,
  isUrlSafeToFetch,
  safeFetch,
  sanitizeResponseHeaders,
} from '../utils/security';
import {
  buildUntaintedLoopbackUrl,
  decodeDidWebHostAndPath,
  isLoopbackHost,
  mintAtprotoServiceJwt,
} from '../utils/atproto-keys';

const ATPROTO_PROXY_HEADER_RE =
  /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+#[a-zA-Z0-9_]+$/;

/**
 * AT Protocol Service Proxying Middleware (`atproto-proxy: <did>#<service_id>`)
 *
 * Per the AT Protocol HTTP / XRPC Service Proxying specification:
 * - If `atproto-proxy` targets this AppView's own DID (e.g., `#bsky_appview`,
 *   `#bsky_chat`, `#atproto_labeler`, `#bsky_notif`), route directly to the
 *   built-in local XRPC handlers.
 * - If `atproto-proxy` targets an external service DID, resolve the target DID
 *   document, locate `#<service_id>`, attach a signed inter-service JWT
 *   (`aud = targetDid`, `lxm = nsid`) when authenticated, forward the XRPC
 *   request, and stream back the sanitized upstream response.
 */
export const atprotoProxyMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  if (!req.path.startsWith('/xrpc/')) {
    next();
    return;
  }

  const rawProxyHeader = req.headers['atproto-proxy'];
  const proxyHeader = Array.isArray(rawProxyHeader)
    ? rawProxyHeader[0]
    : rawProxyHeader;

  if (!proxyHeader || !proxyHeader.trim()) {
    next();
    return;
  }

  const trimmed = proxyHeader.trim();
  if (!ATPROTO_PROXY_HEADER_RE.test(trimmed)) {
    res.status(400).json({
      error: 'InvalidRequest',
      message:
        'Invalid atproto-proxy header format (expected <did>#<service_id>)',
    });
    return;
  }

  if (req.headers['x-aurora-proxied'] === '1') {
    res.status(508).json({
      error: 'LoopDetected',
      message: 'Service proxy loop detected',
    });
    return;
  }

  const hashIdx = trimmed.indexOf('#');
  const targetDid = trimmed.slice(0, hashIdx);
  const serviceId = trimmed.slice(hashIdx + 1);
  const appviewDid = process.env.APPVIEW_DID || '';

  // Local built-in service routing when targetDid is this AppView
  if (appviewDid && targetDid === appviewDid) {
    res.setHeader('x-atproto-proxy-handled', 'local');
    res.setHeader('x-atproto-proxy-service', serviceId);
    next();
    return;
  }

  // Also allow local routing if targetDid is bsky chat/ozone default DID and built-in local override is enabled
  if (
    process.env.ATPROTO_PROXY_LOCAL_CHAT_DID === targetDid ||
    process.env.ATPROTO_PROXY_LOCAL_LABELER_DID === targetDid
  ) {
    res.setHeader('x-atproto-proxy-handled', 'local');
    res.setHeader('x-atproto-proxy-service', serviceId);
    next();
    return;
  }

  try {
    const didDoc = await didResolver.resolveDID(targetDid);
    if (!didDoc || !Array.isArray(didDoc.service)) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: `Unable to resolve DID document or services for ${targetDid}`,
      });
      return;
    }

    const matchingService = didDoc.service.find(
      (svc: { id?: string; serviceEndpoint?: unknown }) =>
        svc.id === `#${serviceId}` || svc.id === `${targetDid}#${serviceId}`
    );

    if (
      !matchingService ||
      typeof matchingService.serviceEndpoint !== 'string'
    ) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: `Service #${serviceId} not found in DID document for ${targetDid}`,
      });
      return;
    }

    const nsid = req.path.replace(/^\/xrpc\//, '').split('/')[0];
    if (!nsid || !/^[a-zA-Z0-9.-]+$/.test(nsid)) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Invalid XRPC NSID path for service proxy',
      });
      return;
    }

    let baseEndpoint: URL;
    try {
      baseEndpoint = new URL(matchingService.serviceEndpoint);
    } catch {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Invalid serviceEndpoint URL in DID document',
      });
      return;
    }

    const incomingParsed = new URL(req.originalUrl, 'http://localhost');
    const targetUrl = new URL(baseEndpoint.toString());
    targetUrl.pathname = `/xrpc/${nsid}`;
    targetUrl.search = incomingParsed.search;

    if (targetUrl.origin !== baseEndpoint.origin) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Target URL origin mismatch',
      });
      return;
    }

    const allowTrustedLoopback =
      isLoopbackHost(targetUrl.hostname) &&
      (process.env.ALLOW_LOOPBACK_ATPROTO_PROXY === 'true' ||
        (appviewDid.startsWith('did:web:') &&
          isLoopbackHost(decodeDidWebHostAndPath(appviewDid).host)));

    if (!allowTrustedLoopback && !isUrlSafeToFetch(targetUrl.toString())) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Target service endpoint failed SSRF safety validation',
      });
      return;
    }

    const outboundHeaders: Record<string, string> = {
      'x-aurora-proxied': '1',
      Accept:
        typeof req.headers.accept === 'string'
          ? req.headers.accept
          : 'application/json',
    };

    if (typeof req.headers['atproto-accept-labelers'] === 'string') {
      outboundHeaders['atproto-accept-labelers'] =
        req.headers['atproto-accept-labelers'];
    }
    if (typeof req.headers['content-type'] === 'string') {
      outboundHeaders['content-type'] = req.headers['content-type'];
    }

    // Mint or acquire inter-service JWT if requester is authenticated
    const rawToken = authService.extractToken(req);
    if (rawToken) {
      const authPayload = await authService.verifyToken(rawToken);
      if (authPayload?.did) {
        let serviceJwt: string | null = null;
        if (authPayload.sessionId) {
          const session = await validateAndRefreshSession(
            authPayload.sessionId
          );
          if (
            session?.accessToken &&
            session.accessToken !== 'tok' &&
            session.pdsEndpoint &&
            isUrlSafeToFetch(session.pdsEndpoint)
          ) {
            try {
              const saUrl = new URL(
                '/xrpc/com.atproto.server.getServiceAuth',
                session.pdsEndpoint
              );
              saUrl.searchParams.set('aud', targetDid);
              saUrl.searchParams.set('lxm', nsid);
              const saRes = await safeFetch(saUrl.toString(), {
                headers: { Authorization: `Bearer ${session.accessToken}` },
                signal: AbortSignal.timeout(3000),
              });
              if (saRes.ok) {
                const saJson = (await saRes.json()) as { token?: string };
                if (saJson.token) serviceJwt = saJson.token;
              }
            } catch {
              // Fall back to AppView-signed service JWT
            }
          }
        }

        if (!serviceJwt) {
          serviceJwt = mintAtprotoServiceJwt({
            iss: appviewDid || authPayload.did,
            sub: authPayload.did,
            aud: targetDid,
            lxm: nsid,
            expiresInSec: 60,
          });
        }
        outboundHeaders['Authorization'] = `Bearer ${serviceJwt}`;
      }
    }

    let requestBody: BodyInit | undefined;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (Buffer.isBuffer(req.body)) {
        requestBody = new Uint8Array(req.body);
      } else if (typeof req.body === 'string') {
        requestBody = req.body;
      } else if (req.body !== undefined && req.body !== null) {
        if (!outboundHeaders['content-type']) {
          outboundHeaders['content-type'] = 'application/json';
        }
        requestBody = JSON.stringify(req.body);
      }
    }

    const fetchOptions: RequestInit = {
      method: req.method,
      headers: outboundHeaders,
      body: requestBody,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    };
    const loopbackUrl = allowTrustedLoopback
      ? buildUntaintedLoopbackUrl(targetUrl)
      : null;
    if (allowTrustedLoopback && !loopbackUrl) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Invalid loopback service endpoint URL',
      });
      return;
    }
    const upstream = loopbackUrl
      ? await fetch(loopbackUrl, fetchOptions)
      : await safeFetch(targetUrl.toString(), fetchOptions);

    const contentType = upstream.headers.get('content-type') || undefined;
    if (contentType && !isContentTypeSafe(contentType)) {
      res.status(502).json({
        error: 'UnsafeResponse',
        message: 'Proxied service returned an unsafe content-type',
      });
      return;
    }

    const rawHeaders: Record<string, string> = {};
    upstream.headers.forEach((value, key) => {
      rawHeaders[key] = value;
    });
    const safeHeaders = sanitizeResponseHeaders(rawHeaders);
    res.set(safeHeaders);
    res.setHeader('x-atproto-proxy-handled', 'remote');
    res.setHeader('x-atproto-proxy-target', `${targetDid}#${serviceId}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const buf = Buffer.from(await upstream.arrayBuffer());
    res.type(contentType || 'application/octet-stream');
    res.status(upstream.status).send(buf);
  } catch (error) {
    console.error('[ATPROTO_PROXY] Error proxying XRPC request:', error);
    res.status(502).json({
      error: 'UpstreamFailure',
      message:
        error instanceof Error
          ? error.message
          : 'Failed to proxy request to target service',
    });
  }
};
