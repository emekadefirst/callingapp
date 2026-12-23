import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

export interface AppConfig {
  port: number;
  hostname: string;
  stunUrls: string[];
  turnUrls: string[];
  turnUsername: string | null;
  turnPassword: string | null;
  turnSharedSecret: string | null;
  turnTtlSeconds: number;
  iceTransportPolicy: 'all' | 'relay';
  allowedOrigins: Set<string> | null;
  staticDir: string | null;
  maxRooms: number;
  heartbeatIntervalMs: number;
  clientTimeoutMs: number;
  joinTimeoutMs: number;
  sessionGraceMs: number;
  rateWindowMs: number;
  rateMaxMessages: number;
  hsts: boolean;
}

export interface IceServerConfig {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface IceConfig {
  iceServers: IceServerConfig[];
  ttlSeconds: number;
  iceTransportPolicy: 'all' | 'relay';
}

const DEFAULT_STUN_URLS = 'stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302';
const BACKEND_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_STATIC_DIR = resolve(BACKEND_DIR, '..', 'appCall', 'dist');

function readInt(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseUrlList(raw: string, schemes: RegExp, label: string): string[] {
  const urls = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  for (const url of urls) {
    if (!schemes.test(url) || url.length > 256) {
      throw new Error(`${label} contains an unsupported URL: ${url}`);
    }
  }
  return urls;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const stunRaw = env.STUN_URLS ?? DEFAULT_STUN_URLS;
  const stunUrls = parseUrlList(stunRaw, /^stuns?:[^\s]+$/i, 'STUN_URLS');

  const turnUrls = parseUrlList(
    env.TURN_URLS ?? '',
    /^turns?:[^\s]+$/i,
    'TURN_URLS',
  );
  const turnUsername = env.TURN_USERNAME?.trim() || null;
  const turnPassword = env.TURN_PASSWORD || null;
  const turnSharedSecret = env.TURN_SHARED_SECRET || null;
  const policyRaw = (env.ICE_TRANSPORT_POLICY ?? 'all').trim().toLowerCase();
  if (policyRaw !== 'all' && policyRaw !== 'relay') {
    throw new Error('ICE_TRANSPORT_POLICY must be "all" or "relay"');
  }

  if (turnUrls.length > 0 && !turnSharedSecret) {
    if (!turnUsername || !turnPassword) {
      throw new Error(
        'TURN_URLS requires either TURN_SHARED_SECRET (preferred) or TURN_USERNAME + TURN_PASSWORD',
      );
    }
  }
  if (turnUrls.length === 0 && (turnSharedSecret || turnUsername || turnPassword)) {
    throw new Error('TURN credentials were provided without TURN_URLS');
  }

  const staticDirRaw = env.STATIC_DIR;
  const staticDir =
    staticDirRaw === undefined
      ? DEFAULT_STATIC_DIR
      : staticDirRaw.trim() === ''
        ? null
        : resolve(staticDirRaw);

  const originsRaw = env.ALLOWED_ORIGINS?.trim();
  let allowedOrigins: Set<string> | null = null;
  if (originsRaw) {
    allowedOrigins = new Set(
      originsRaw
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    );
    for (const origin of allowedOrigins) {
      let parsed: URL;
      try {
        parsed = new URL(origin);
      } catch {
        throw new Error(`ALLOWED_ORIGINS contains an invalid origin: ${origin}`);
      }
      if (parsed.origin !== origin) {
        throw new Error(`ALLOWED_ORIGINS entries must be origins without paths: ${origin}`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`ALLOWED_ORIGINS must use http or https: ${origin}`);
      }
    }
  }

  return {
    port: readInt(env, 'PORT', 8787, 0, 65535),
    hostname: env.HOST?.trim() || '127.0.0.1',
    stunUrls,
    turnUrls,
    turnUsername,
    turnPassword,
    turnSharedSecret,
    turnTtlSeconds: readInt(env, 'TURN_TTL_SECONDS', 600, 60, 3600),
    iceTransportPolicy: policyRaw,
    allowedOrigins,
    staticDir,
    maxRooms: readInt(env, 'MAX_ROOMS', 1000, 1, 100000),
    heartbeatIntervalMs: readInt(env, 'HEARTBEAT_INTERVAL_MS', 25_000, 25, 120_000),
    clientTimeoutMs: readInt(env, 'CLIENT_TIMEOUT_MS', 65_000, 100, 300_000),
    joinTimeoutMs: readInt(env, 'JOIN_TIMEOUT_MS', 10_000, 50, 60_000),
    sessionGraceMs: readInt(env, 'SESSION_GRACE_MS', 20_000, 100, 300_000),
    rateWindowMs: readInt(env, 'RATE_WINDOW_MS', 10_000, 100, 60_000),
    rateMaxMessages: readInt(env, 'RATE_MAX_MESSAGES', 160, 10, 10_000),
    hsts: env.ENABLE_HSTS === 'true',
  };
}

export function createIceConfig(config: AppConfig, nowMs = Date.now()): IceConfig {
  const iceServers: IceServerConfig[] = [];
  if (config.stunUrls.length > 0) {
    iceServers.push({ urls: config.stunUrls });
  }

  if (config.turnUrls.length > 0) {
    if (config.turnSharedSecret) {
      // coturn's TURN REST API: username "<unix expiry>:<label>", credential
      // base64(HMAC-SHA1(shared secret, username)). This is the documented
      // `use-auth-secret` / `static-auth-secret` credential format.
      const expires = Math.floor(nowMs / 1000) + config.turnTtlSeconds;
      const username = `${expires}:appcall`;
      const credential = createHmac('sha1', config.turnSharedSecret)
        .update(username)
        .digest('base64');
      iceServers.push({ urls: config.turnUrls, username, credential });
    } else if (config.turnUsername && config.turnPassword) {
      iceServers.push({
        urls: config.turnUrls,
        username: config.turnUsername,
        credential: config.turnPassword,
      });
    }
  }

  return {
    iceServers,
    // STUN has no credential to rotate; TURN REST credentials are the short-lived part.
    ttlSeconds: config.turnUrls.length > 0 ? config.turnTtlSeconds : 0,
    iceTransportPolicy: config.iceTransportPolicy,
  };
}
