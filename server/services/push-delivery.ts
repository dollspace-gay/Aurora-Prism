/**
 * Outbound Push Notification Delivery Engine
 *
 * Delivers real push notifications for registered push_subscriptions across:
 * 1. WebPush (RFC 8030 + RFC 8292 VAPID ES256 JWT + RFC 8291 aes128gcm ECDH payload encryption)
 * 2. Android / FCM HTTP v1 & Legacy Server Key & Push Gateway Webhook
 * 3. iOS / Apple APNs over HTTP/2 with ES256 .p8 provider token
 *
 * Also runs a lightweight incremental background sweep so notifications inserted
 * directly into PostgreSQL by Python workers are delivered as well.
 */

import crypto from 'crypto';
import fs from 'fs';
import http2 from 'http2';
import { and, asc, eq, gt } from 'drizzle-orm';
import { db } from '../db';
import {
  notifications,
  pushSubscriptions,
  userPreferences,
  users,
  type Notification,
  type PushSubscription,
} from '@shared/schema';
import { isUrlSafeToFetch, safeFetch } from '../utils/security';
import {
  buildUntaintedLoopbackUrl,
  isLoopbackHost,
} from '../utils/atproto-keys';

interface WebPushKeys {
  p256dh?: string;
  auth?: string;
}

function base64UrlEncode(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString('base64url');
}

function base64UrlDecode(str: string): Buffer {
  return Buffer.from(str, 'base64url');
}

function hkdfSha256(
  salt: Buffer,
  ikm: Buffer,
  info: Buffer,
  length: number
): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));
}

export class PushDeliveryService {
  private vapidKeyPair: {
    privateKey: crypto.KeyObject;
    publicKeyUncompressed: Buffer;
  } | null = null;
  private dispatchedIds = new Set<number>();
  private lastSweptId: number | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private deliveredCount = 0;
  private failedCount = 0;

  private getOrCreateVapidKeys(): {
    privateKey: crypto.KeyObject;
    publicKeyUncompressed: Buffer;
  } {
    if (this.vapidKeyPair) return this.vapidKeyPair;

    if (process.env.VAPID_PRIVATE_KEY && process.env.VAPID_PUBLIC_KEY) {
      try {
        const pubBytes = base64UrlDecode(process.env.VAPID_PUBLIC_KEY);
        const dBytes = base64UrlDecode(process.env.VAPID_PRIVATE_KEY);
        const jwk: crypto.JsonWebKey = {
          kty: 'EC',
          crv: 'P-256',
          x: base64UrlEncode(pubBytes.subarray(1, 33)),
          y: base64UrlEncode(pubBytes.subarray(33, 65)),
          d: base64UrlEncode(dBytes),
        };
        const privateKey = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
        this.vapidKeyPair = { privateKey, publicKeyUncompressed: pubBytes };
        return this.vapidKeyPair;
      } catch {
        // Fall through to ephemeral P-256 key generation
      }
    }

    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const pubJwk = publicKey.export({ format: 'jwk' });
    const x = base64UrlDecode(pubJwk.x!);
    const y = base64UrlDecode(pubJwk.y!);
    const publicKeyUncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
    this.vapidKeyPair = { privateKey, publicKeyUncompressed };
    return this.vapidKeyPair;
  }

  getVapidPublicKey(): string {
    return base64UrlEncode(this.getOrCreateVapidKeys().publicKeyUncompressed);
  }

  private signVapidJwt(endpointUrl: string): {
    token: string;
    publicKeyB64: string;
  } {
    const { privateKey, publicKeyUncompressed } = this.getOrCreateVapidKeys();
    const parsed = new URL(endpointUrl);
    const aud = `${parsed.protocol}//${parsed.host}`;
    const subject =
      process.env.VAPID_SUBJECT || 'mailto:admin@aurora-prism.local';
    const header = base64UrlEncode(
      Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))
    );
    const payload = base64UrlEncode(
      Buffer.from(
        JSON.stringify({
          aud,
          exp: Math.floor(Date.now() / 1000) + 12 * 3600,
          sub: subject,
        })
      )
    );
    const signingInput = `${header}.${payload}`;
    const sig = crypto.sign('sha256', Buffer.from(signingInput), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    return {
      token: `${signingInput}.${base64UrlEncode(sig)}`,
      publicKeyB64: base64UrlEncode(publicKeyUncompressed),
    };
  }

  /**
   * Encrypt payload per RFC 8291 (aes128gcm WebPush content encoding)
   */
  encryptWebPushAes128Gcm(
    plaintext: Buffer,
    clientPublicKeyB64: string,
    clientAuthSecretB64: string
  ): Buffer {
    const uaPublic = base64UrlDecode(clientPublicKeyB64);
    const authSecret = base64UrlDecode(clientAuthSecretB64);

    const asEcdh = crypto.createECDH('prime256v1');
    asEcdh.generateKeys();
    const asPublic = asEcdh.getPublicKey();
    const ecdhSecret = asEcdh.computeSecret(uaPublic);

    const keyInfo = Buffer.concat([
      Buffer.from('WebPush: info\0', 'utf8'),
      uaPublic,
      asPublic,
    ]);
    const ikm = hkdfSha256(authSecret, ecdhSecret, keyInfo, 32);

    const salt = crypto.randomBytes(16);
    const cek = hkdfSha256(
      salt,
      ikm,
      Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'),
      16
    );
    const nonce = hkdfSha256(
      salt,
      ikm,
      Buffer.from('Content-Encoding: nonce\0', 'utf8'),
      12
    );

    const padded = Buffer.concat([plaintext, Buffer.from([0x02])]);
    const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
    const ciphertext = Buffer.concat([
      cipher.update(padded),
      cipher.final(),
      cipher.getAuthTag(),
    ]);

    // RFC 8188 aes128gcm header: salt (16) || rs (4, uint32BE=4096) || idlen (1, 65) || keyid (asPublic, 65)
    const rsBuf = Buffer.alloc(4);
    rsBuf.writeUInt32BE(4096, 0);
    const idLenBuf = Buffer.from([asPublic.length]);
    return Buffer.concat([salt, rsBuf, idLenBuf, asPublic, ciphertext]);
  }

  private async isPushAllowedByPreferences(
    recipientDid: string,
    reason: string
  ): Promise<boolean> {
    const [prefs] = await db
      .select({ v2: userPreferences.notificationPreferencesV2 })
      .from(userPreferences)
      .where(eq(userPreferences.userDid, recipientDid))
      .limit(1);

    if (!prefs || !prefs.v2 || typeof prefs.v2 !== 'object') {
      return true;
    }
    const reasonPref = (prefs.v2 as Record<string, { push?: boolean }>)[reason];
    if (reasonPref && typeof reasonPref.push === 'boolean') {
      return reasonPref.push;
    }
    return true;
  }

  private parseWebKeys(raw: unknown): WebPushKeys | null {
    if (!raw) return null;
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as WebPushKeys;
      } catch {
        return null;
      }
    }
    if (typeof raw === 'object') {
      return raw as WebPushKeys;
    }
    return null;
  }

  private async deliverWebPush(
    sub: PushSubscription,
    payloadJson: string
  ): Promise<number> {
    const endpoint = sub.endpoint || sub.token;
    if (!endpoint.startsWith('http://') && !endpoint.startsWith('https://')) {
      return 0;
    }

    let parsedEndpoint: URL;
    try {
      parsedEndpoint = new URL(endpoint);
    } catch {
      return 0;
    }

    const allowLoopback =
      process.env.ALLOW_LOOPBACK_WEBPUSH === 'true' &&
      isLoopbackHost(parsedEndpoint.hostname);

    if (!allowLoopback && !isUrlSafeToFetch(parsedEndpoint.toString())) {
      return 0;
    }

    const safeEndpointUrl = parsedEndpoint.toString();
    const { token: vapidJwt, publicKeyB64 } =
      this.signVapidJwt(safeEndpointUrl);
    const keys = this.parseWebKeys(sub.keys);
    const headers: Record<string, string> = {
      TTL: '86400',
      Urgency: 'normal',
      Authorization: `vapid t=${vapidJwt}, k=${publicKeyB64}`,
    };

    let body: Buffer | string;
    if (keys?.p256dh && keys?.auth) {
      body = this.encryptWebPushAes128Gcm(
        Buffer.from(payloadJson, 'utf8'),
        keys.p256dh,
        keys.auth
      );
      headers['Content-Encoding'] = 'aes128gcm';
      headers['Content-Type'] = 'application/octet-stream';
    } else {
      body = payloadJson;
      headers['Content-Type'] = 'application/json';
    }

    const fetchOptions: RequestInit = {
      method: 'POST',
      headers,
      body: body as unknown as BodyInit,
      signal: AbortSignal.timeout(8000),
    };
    const loopbackPushUrl = allowLoopback
      ? buildUntaintedLoopbackUrl(parsedEndpoint)
      : null;
    if (allowLoopback && !loopbackPushUrl) {
      return 0;
    }
    const response = loopbackPushUrl
      ? await fetch(loopbackPushUrl, fetchOptions)
      : await safeFetch(safeEndpointUrl, fetchOptions);
    return response.status;
  }

  private async deliverFcmOrWebhook(
    sub: PushSubscription,
    payloadObj: Record<string, unknown>
  ): Promise<number> {
    const webhookUrl = process.env.PUSH_WEBHOOK_URL;
    if (webhookUrl) {
      const r = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform: sub.platform,
          token: sub.token,
          appId: sub.appId,
          notification: payloadObj,
        }),
        signal: AbortSignal.timeout(8000),
      });
      return r.status;
    }

    const fcmServerKey = process.env.FCM_SERVER_KEY;
    if (fcmServerKey) {
      const r = await fetch('https://fcm.googleapis.com/fcm/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `key=${fcmServerKey}`,
        },
        body: JSON.stringify({
          to: sub.token,
          notification: {
            title: String(payloadObj.title || 'Bluesky'),
            body: String(payloadObj.body || ''),
          },
          data: payloadObj,
        }),
        signal: AbortSignal.timeout(8000),
      });
      return r.status;
    }

    return 0;
  }

  private async deliverApns(
    sub: PushSubscription,
    payloadObj: Record<string, unknown>
  ): Promise<number> {
    const webhookUrl = process.env.PUSH_WEBHOOK_URL;
    if (webhookUrl) {
      return this.deliverFcmOrWebhook(sub, payloadObj);
    }

    const keyPath = process.env.APNS_KEY_PATH;
    const keyId = process.env.APNS_KEY_ID;
    const teamId = process.env.APNS_TEAM_ID;
    if (!keyPath || !keyId || !teamId || !fs.existsSync(keyPath)) {
      return 0;
    }

    const privateKeyPem = await fs.promises.readFile(keyPath, 'utf8');
    const header = base64UrlEncode(
      Buffer.from(JSON.stringify({ alg: 'ES256', kid: keyId }))
    );
    const claims = base64UrlEncode(
      Buffer.from(
        JSON.stringify({ iss: teamId, iat: Math.floor(Date.now() / 1000) })
      )
    );
    const sig = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), {
      key: privateKeyPem,
      dsaEncoding: 'ieee-p1363',
    });
    const providerJwt = `${header}.${claims}.${base64UrlEncode(sig)}`;

    const apnsHost =
      process.env.APNS_SANDBOX === 'true'
        ? 'https://api.sandbox.push.apple.com'
        : 'https://api.push.apple.com';
    const topic = sub.appId || process.env.APNS_TOPIC || 'xyz.blueskyweb.app';

    return new Promise<number>((resolve) => {
      const client = http2.connect(apnsHost);
      client.on('error', () => {
        client.close();
        resolve(502);
      });
      const req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${sub.token}`,
        authorization: `bearer ${providerJwt}`,
        'apns-topic': topic,
        'apns-push-type': 'alert',
      });
      let status = 500;
      req.on('response', (headers) => {
        status = Number(headers[':status'] || 500);
      });
      req.on('end', () => {
        client.close();
        resolve(status);
      });
      req.on('error', () => {
        client.close();
        resolve(502);
      });
      req.end(
        JSON.stringify({
          aps: {
            alert: {
              title: String(payloadObj.title || 'Aurora Prism'),
              body: String(payloadObj.body || ''),
            },
            sound: 'default',
          },
          data: payloadObj,
        })
      );
    });
  }

  /**
   * Dispatch push notification to all registered devices of recipientDid
   */
  async dispatchNotification(notif: Notification): Promise<void> {
    if (!notif || !notif.recipientDid) return;
    if (notif.id && this.dispatchedIds.has(notif.id)) return;
    if (notif.id) {
      this.dispatchedIds.add(notif.id);
      if (this.dispatchedIds.size > 10000) {
        const oldest = this.dispatchedIds.values().next().value;
        if (oldest !== undefined) this.dispatchedIds.delete(oldest);
      }
      if (this.lastSweptId === null || notif.id > this.lastSweptId) {
        this.lastSweptId = notif.id;
      }
    }

    const subs = await db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.userDid, notif.recipientDid));

    if (subs.length === 0) return;

    const allowed = await this.isPushAllowedByPreferences(
      notif.recipientDid,
      notif.reason
    );
    if (!allowed) return;

    const [author] = await db
      .select({
        handle: users.handle,
        displayName: users.displayName,
      })
      .from(users)
      .where(eq(users.did, notif.authorDid))
      .limit(1);

    const actorLabel =
      author?.displayName ||
      (author?.handle && author.handle !== 'handle.invalid'
        ? `@${author.handle}`
        : notif.authorDid);

    const payloadObj = {
      uri: notif.uri.split('#')[0],
      reason: notif.reason,
      reasonSubject: notif.reasonSubject || undefined,
      authorDid: notif.authorDid,
      recipientDid: notif.recipientDid,
      title: actorLabel,
      body: `New ${notif.reason} notification from ${actorLabel}`,
      createdAt:
        notif.createdAt instanceof Date
          ? notif.createdAt.toISOString()
          : new Date().toISOString(),
    };
    const payloadJson = JSON.stringify(payloadObj);

    await Promise.allSettled(
      subs.map(async (sub) => {
        try {
          let status = 0;
          if (sub.platform === 'web' || sub.endpoint) {
            status = await this.deliverWebPush(sub, payloadJson);
          } else if (sub.platform === 'ios') {
            status = await this.deliverApns(sub, payloadObj);
          } else {
            status = await this.deliverFcmOrWebhook(sub, payloadObj);
          }

          if (status >= 200 && status < 300) {
            this.deliveredCount++;
          } else if (status === 404 || status === 410) {
            // Subscription expired/uninstalled — prune dead device registration
            await db
              .delete(pushSubscriptions)
              .where(
                and(
                  eq(pushSubscriptions.id, sub.id),
                  eq(pushSubscriptions.userDid, sub.userDid)
                )
              );
          } else if (status >= 400) {
            this.failedCount++;
          }
        } catch {
          this.failedCount++;
        }
      })
    );
  }

  /**
   * Start background sweep for notifications created by external/Python workers
   */
  startBackgroundSweep(intervalMs: number = 2500): void {
    if (this.sweepTimer || process.env.NODE_ENV === 'test') return;

    this.sweepTimer = setInterval(async () => {
      try {
        if (this.lastSweptId === null) {
          const rows = await db
            .select({ id: notifications.id })
            .from(notifications)
            .orderBy(asc(notifications.id));
          this.lastSweptId = rows.length > 0 ? rows[rows.length - 1].id : 0;
          return;
        }

        const pending = await db
          .select()
          .from(notifications)
          .where(gt(notifications.id, this.lastSweptId))
          .orderBy(asc(notifications.id))
          .limit(50);

        for (const row of pending) {
          if (row.id > this.lastSweptId) {
            this.lastSweptId = row.id;
          }
          await this.dispatchNotification(row);
        }
      } catch {
        // Ignore transient DB sweep errors
      }
    }, intervalMs);
  }

  stopBackgroundSweep(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  getMetrics() {
    return {
      delivered: this.deliveredCount,
      failed: this.failedCount,
      vapidPublicKey: this.getVapidPublicKey(),
    };
  }
}

export const pushDeliveryService = new PushDeliveryService();
