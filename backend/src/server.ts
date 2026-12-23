import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { MAX_MESSAGE_BYTES, PROTOCOL_VERSION } from '../../shared/protocol.js';
import { createIceConfig, loadConfig, type AppConfig } from './config.ts';
import { createSignalingHub, type SocketData } from './signaling.ts';

const SERVICE_NAME = 'appcall-signaling';
const SERVICE_VERSION = '0.1.0';
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

function securityHeaders(config: AppConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'permissions-policy': 'microphone=(self), camera=(), geolocation=()',
    'content-security-policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self'",
      "media-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
  };
  if (config.hsts) {
    headers['strict-transport-security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}

function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

function originAllowed(config: AppConfig, origin: string | null): boolean {
  return !config.allowedOrigins || (origin !== null && config.allowedOrigins.has(origin));
}

function corsHeaders(config: AppConfig, origin: string | null): Record<string, string> {
  if (!config.allowedOrigins || !origin || !config.allowedOrigins.has(origin)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, OPTIONS',
    'access-control-allow-headers': 'content-type',
    vary: 'Origin',
  };
}

function safeStaticPath(root: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const candidate = resolve(root, `.${decoded}`);
  const rel = relative(root, candidate);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  // On Windows a path may contain either separator; relative() normalizes it.
  return rel.split(sep).join('/');
}

export function createApp(config: AppConfig) {
  const hub = createSignalingHub(config);
  const security = securityHeaders(config);
  const indexFile = config.staticDir ? resolve(config.staticDir, 'index.html') : null;
  const hasStatic = indexFile ? existsSync(indexFile) : false;

  async function serveStatic(request: Request, pathname: string): Promise<Response> {
    if (!config.staticDir || !hasStatic) {
      return new Response('Not found', { status: 404, headers: security });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', {
        status: 405,
        headers: { ...security, allow: 'GET, HEAD' },
      });
    }

    const root = resolve(config.staticDir);
    const wantsHtmlFallback = !pathname.startsWith('/assets/') && !/\.[a-z0-9]+$/i.test(pathname);
    let relPath = pathname === '/' || pathname === '' ? 'index.html' : safeStaticPath(root, pathname);

    if (!relPath) return new Response('Not found', { status: 404, headers: security });
    let filePath = resolve(root, relPath);
    if (!existsSync(filePath)) {
      if (!wantsHtmlFallback) return new Response('Not found', { status: 404, headers: security });
      relPath = 'index.html';
      filePath = resolve(root, relPath);
    }

    let data: ArrayBuffer;
    try {
      const file = await readFile(filePath);
      data = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
    } catch {
      return new Response('Not found', { status: 404, headers: security });
    }

    const isAsset = relPath.startsWith('assets/');
    const headers: Record<string, string> = {
      ...security,
      'content-type': contentTypeFor(relPath),
      'cache-control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    };
    return new Response(request.method === 'HEAD' ? null : data, { status: 200, headers });
  }

  async function fetch(
    request: Request,
    server: Bun.Server<SocketData>,
  ): Promise<Response | undefined> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const origin = request.headers.get('origin');
    const cors = corsHeaders(config, origin);
    const method = request.method;

    if (pathname === '/ws') {
      if (!originAllowed(config, origin)) {
        return new Response('Origin not allowed', { status: 403, headers: security });
      }
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return json({ error: 'websocket_upgrade_required' }, 426, { ...security, ...cors });
      }
      const upgraded = server.upgrade(request, {
        data: {
          joined: false,
          lastSeen: Date.now(),
          windowStartedAt: Date.now(),
          windowCount: 0,
        },
      });
      if (upgraded) return undefined;
      return new Response('WebSocket upgrade failed', { status: 400, headers: security });
    }

    if (pathname.startsWith('/api/')) {
      // Same-origin GET fetches and health probes commonly omit Origin. Only
      // reject an API request when a browser supplied an unlisted Origin;
      // WebSocket upgrades still require an explicitly allowed Origin.
      if (config.allowedOrigins && origin !== null && !originAllowed(config, origin)) {
        return json({ error: 'origin_not_allowed' }, 403, security);
      }
      if (method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: { ...security, ...cors } });
      }
      if (method !== 'GET' && method !== 'HEAD') {
        return json({ error: 'method_not_allowed' }, 405, { ...security, ...cors, allow: 'GET, HEAD' });
      }
      if (pathname === '/api/health') {
        return json(
          {
            status: 'ok',
            service: SERVICE_NAME,
            version: SERVICE_VERSION,
            protocol: PROTOCOL_VERSION,
            ...hub.stats(),
          },
          200,
          { ...security, ...cors },
        );
      }
      if (pathname === '/api/ice') {
        return json(createIceConfig(config), 200, { ...security, ...cors });
      }
      return json({ error: 'not_found' }, 404, { ...security, ...cors });
    }

    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method not allowed', {
        status: 405,
        headers: { ...security, allow: 'GET, HEAD' },
      });
    }
    return serveStatic(request, pathname);
  }

  return {
    fetch,
    websocket: hub.websocket,
    hub,
    config,
    close() {
      hub.stop();
    },
  };
}

function contentTypeFor(path: string): string {
  const extension = path.slice(path.lastIndexOf('.')).toLowerCase();
  switch (extension) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.ico':
      return 'image/x-icon';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.webmanifest':
      return 'application/manifest+json';
    case '.woff2':
      return 'font/woff2';
    default:
      return 'application/octet-stream';
  }
}

export interface RunningServer {
  server: Bun.Server<SocketData>;
  app: ReturnType<typeof createApp>;
  url: string;
  port: number;
  stop(): void;
}

export function startServer(
  config: AppConfig = loadConfig(),
  options: { port?: number; hostname?: string } = {},
): RunningServer {
  const app = createApp(config);
  const server = Bun.serve<SocketData>({
    hostname: options.hostname ?? config.hostname,
    port: options.port ?? config.port,
    fetch: app.fetch,
    websocket: {
      ...app.websocket,
      data: {} as SocketData,
      maxPayloadLength: MAX_MESSAGE_BYTES + 4096,
      backpressureLimit: 256 * 1024,
      closeOnBackpressureLimit: true,
      perMessageDeflate: false,
      idleTimeout: 120,
    },
    development: false,
  });

  // Tests and local tools use port 0 to ask the OS for a free port.
  const port = server.port ?? options.port ?? config.port;
  const host = (options.hostname ?? config.hostname) === '0.0.0.0' ? '127.0.0.1' : (options.hostname ?? config.hostname);
  return {
    server,
    app,
    port,
    url: `http://${host}:${port}`,
    stop() {
      app.close();
      server.stop(true);
    },
  };
}
