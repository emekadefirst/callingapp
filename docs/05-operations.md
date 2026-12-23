# appCall operations

_Status: Milestone 1, local and single-host deployment guidance._

## Run modes

| Mode | Command | Ports | Notes |
| --- | --- | --- | --- |
| Development | `npm run dev` | Vite `127.0.0.1:5180`, signaling `127.0.0.1:8787` | Vite proxies `/api` and `/ws` to Bun. Set `APP_CALL_WEB_PORT` and `PORT` to change ports. |
| Production-like single port | `npm run build && npm start` | `127.0.0.1:8787` | Bun serves the built static client, APIs, and WebSockets from one origin. |
| Preview only | `npm --prefix appCall run preview` | `127.0.0.1:4180` | Not configured with a backend proxy; use single-port mode instead. |

Use HTTPS/WSS in any real deployment. Browsers only allow microphone access on
HTTPS or on localhost-style secure origins. `http://127.0.0.1` is accepted for
local development.

## Configuration

Copy [`.env.example`](../.env.example) to `.env` at the repository root.
Bun loads `.env` automatically when the backend is started from the root.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | Signaling listen port. |
| `HOST` | `127.0.0.1` | Listen address. Keep loopback behind a proxy; set `0.0.0.0` in a container where the port is not publicly exposed. |
| `STATIC_DIR` | `<repo>/appCall/dist` | Built client directory. Set empty to disable static serving (for example when Vite serves it in development). |
| `STUN_URLS` | Cloudflare + Google STUN | Comma-separated `stun:`/`stuns:` URLs. Empty disables STUN. Public STUN is for evaluation; self-host for production if required. |
| `TURN_URLS` | empty | Comma-separated `turn:`/`turns:` URLs. Required in practice for many mobile and enterprise paths. |
| `TURN_SHARED_SECRET` | unset | Preferred TURN mode. HMAC secret shared with coturn (`use-auth-secret`). Never send it to clients. |
| `TURN_TTL_SECONDS` | `600` | Lifetime of derived TURN credentials, 60-3600 seconds. `/api/ice` is `no-store`. |
| `TURN_USERNAME` / `TURN_PASSWORD` | unset | Static fallback only for a provider that cannot issue TURN REST credentials. Do not combine with `TURN_SHARED_SECRET`. |
| `ALLOWED_ORIGINS` | unset | Comma-separated exact browser origins, no paths. **Set in production.** WebSocket upgrades require an allowed `Origin`; APIs reject an unlisted `Origin` when one is supplied (same-origin GETs and probes without `Origin` still work). Empty allows any origin. |
| `MAX_ROOMS` | `1000` | In-memory room ceiling. A join beyond it gets `SERVER_BUSY`. |
| `SESSION_GRACE_MS` | `20000` | How long an abruptly disconnected seat (and its room slot) is held for a pure signaling resume. Explicit leave is immediate. 100-300000 ms; tune against room-slot pressure and mobile handover times. |
| `ICE_TRANSPORT_POLICY` | `all` | `all` tries direct candidates and falls back to TURN. `relay` forces TURN-only media. `/api/ice` returns the policy to the client. |
| `HEARTBEAT_INTERVAL_MS` | `25000` | Application ping cadence. |
| `CLIENT_TIMEOUT_MS` | `65000` | A participant that stops answering (and sends no messages) is removed. Keep comfortably above the heartbeat interval. |
| `JOIN_TIMEOUT_MS` | `10000` | An unauthenticated socket that never sends `join` is closed. |
| `RATE_WINDOW_MS` / `RATE_MAX_MESSAGES` | `10000` / `160` | Per-socket signaling-message budget. Exceeding it closes with policy code 4008. |
| `ENABLE_HSTS` | `false` | Adds `Strict-Transport-Security` when true. Enable only when the whole origin is permanently HTTPS. |

Invalid config fails at startup with a specific message. TURN URLs require either
`TURN_SHARED_SECRET` or a username/password pair. WebSocket frames are capped
at roughly 52 KiB in the server, while JSON messages and SDP strings have
smaller protocol limits; permessage-deflate is disabled.

### TURN with ephemeral credentials

The backend already derives coturn-compatible REST credentials:
`username = "<unix-expiry>:appcall"` and
`credential = base64(HMAC-SHA1(sharedSecret, username))`.

Example backend environment:

```dotenv
TURN_URLS=turn:turn.example.com:3478,turns:turn.example.com:5349
TURN_SHARED_SECRET=<same long random secret as coturn>
TURN_TTL_SECONDS=600
```

Example coturn configuration (adapt paths and external IP):

```ini
listening-port=3478
tls-listening-port=5349
fingerprint
use-auth-secret
static-auth-secret=<same long random secret as the backend>
realm=call.example.com
external-ip=<public IP>
min-port=49160
max-port=49200
no-multicast-peers
no-cli
cert=/etc/letsencrypt/live/turn.example.com/fullchain.pem
pkey=/etc/letsencrypt/live/turn.example.com/privkey.pem
```

Open UDP/TCP 3478 and TLS 5349 plus the relay port range in the firewall.
Some restrictive networks only allow TLS on port **443**; configure coturn or
its TLS front end for that path and include
`turns:turn.example.com:443?transport=tcp` in `TURN_URLS`. A 5349-only listener
is conventional but not sufficient for those networks.
Confirm the TURN provider supports the same HMAC-SHA1 REST scheme before using
`TURN_SHARED_SECRET`; otherwise fall back to static credentials. Rotate the
shared secret by restarting both coturn and the backend. TURN relays ciphertext
when DTLS-SRTP is used; it still must be treated as infrastructure with cost and
privacy implications.

## Single-host deployment

1. Build with `npm run build`. The budget gate must pass.
2. Put a TLS-terminating reverse proxy in front of one Bun process.
3. Set `HOST=127.0.0.1`, `PORT=8787`, `STATIC_DIR` to the built client, and
   `ALLOWED_ORIGINS=https://call.example.com`.
4. Configure `TURN_URLS` and `TURN_SHARED_SECRET`; make sure STUN/TURN egress is
   allowed. For an initial relay-only proof, temporarily set
   `ICE_TRANSPORT_POLICY=relay`, confirm the call-health panel says **Relay**
   on both devices, then return to `all` for normal calls.
5. Verify externally:

```bash
curl -fsS https://call.example.com/api/health
curl -fsS https://call.example.com/api/ice
```

6. Open the site in two separate browsers/devices, start a room, join with the
   link, and confirm audio through both direct and TURN-forced paths. Only a
   real TURN test can prove that relay path.

Reverse-proxy essentials:

- Preserve `Host` and forward `Upgrade`/`Connection` for `/ws`.
- Set proxy read/idle timeout above 60 seconds (the server pings every 25 s; the
  server-side idle timeout is 120 s). Nginx example:

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 75s;
}
```

- Do not cache `index.html` or `/api/*`. The backend already sets `no-cache` for
  HTML and `no-store` for APIs; hashed assets under `/assets/` are immutable for
  one year.
- Do not enable response compression for WebSocket upgrades; normal HTTP
  compression for static assets is fine.
- The backend sets CSP, `X-Content-Type-Options`, `Referrer-Policy`,
  `X-Frame-Options`, and a microphone-only Permissions Policy. No inline script
  or style is used, so the strict CSP works as shipped.

## Scaling and restart behavior

- **One signaling process only.** Rooms are in memory. A second process or a
  load balancer without room affinity can route the two participants to
  different room maps and break negotiation. The media path is peer-to-peer
  and does not depend on signaling after setup.
- **In-process socket drops use grace seats.** A dropped socket no longer
  removes the seat immediately: the peer sees `online: false`, the seat is
  held for `SESSION_GRACE_MS`, and a reconnect with the same client id +
  private resume token restores it without a new offer as long as the pairing
  epoch is unchanged. After grace, `peer-left: disconnected` is sent and the
  room slot is free. A third joiner may be refused while a disconnected seat
  is still inside its grace window. See ADR 0005.
- **Planned signaling restart:** sockets close with code 1001. Clients back off
  from about 0.5 s up to 8 s plus up to 250 ms jitter, retry join with the same
  tab client id + private resume token, and renegotiate when the other side
  re-appears. Because the process lost its rooms, this is a new pairing.
  If both browsers were already connected and remain connected to each other,
  the first to rejoin waits; when the second rejoins, the existing participant
  gets `peer-joined` and sends a reset offer. The E2E test confirms this locally
  with both browsers back live on fresh connections.
- **Only one side returns:** that side gets a fresh room with its original code
  and waits. The other side reconnects to the same code and re-forms the pair.
- **Accepted limitation:** a signaling restart removes all rooms. Waiting
  rooms do not survive and there is no guarantee both sides reconnect at once.
  When upgrading for multi-instance operation, add room affinity or a shared
  room directory and a load test; see ADR 0002.
- **Client rollback:** signaling protocol is versioned (`PROTOCOL_VERSION = 2`).
  There are no migrations or stored user data. Deploy the static client and
  signaling server as one version; a protocol mismatch becomes a visible fatal
  error instead of silent half-working negotiation. Rolling both back together
  is safe; calls in flight may drop during either deploy.

## Health, metrics, and logs

`GET /api/health` returns only aggregate values:

```json
{
  "status": "ok",
  "service": "appcall-signaling",
  "version": "0.1.0",
  "protocol": 2,
  "rooms": 0,
  "participants": 0,
  "sockets": 0,
  "uptimeSeconds": 42
}
```

It never includes room codes, names, IPs, or SDP. Use it for liveness checks.
`GET /api/ice` is intentionally a small public config response; TURN credentials
are short-lived and not logged.

There is no product analytics or call-quality telemetry in Milestone 1. The
backend prints startup info only; reverse-proxy access logs may still contain
IPs, timestamps, and request paths. Define a retention policy before production.
Recommended alerts: health probe failures, WebSocket upgrade 5xx/403 rate,
process restarts, and TURN credential/allocation failures (from the TURN
provider, not this server).

## Troubleshooting

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Caller sees "Waiting" forever | Invite never reached the second browser, the second side could not reconnect, or origin policy rejected its WebSocket. | Check the invite code, then WS proxy Upgrade headers and `ALLOWED_ORIGINS`. `curl /api/health` shows only aggregate capacity. |
| Both sides stuck "Connecting" / "Reconnecting" | ICE cannot find a usable path (symmetric NAT, UDP blocked) or TURN is absent/misconfigured. | Test with TURN enabled and `/api/ice` showing short-lived credentials; check TURN firewall and shared secret. |
| "This call already has two participants." | Room is full; capacity is intentionally two. A dropped peer may still hold the second seat during the 20 s grace window. | Start a new room; if a peer closed their tab, retry after the grace period or have them return through the invite. |
| Mic permission error | Site not HTTPS/localhost, permission blocked, or device busy. | Allow microphone for the origin, close the competing app, or switch device. |
| Users reconnect repeatedly after deploy | Two signaling instances behind a round-robin balancer with in-memory rooms. | Run one instance or add room affinity. |
| High TURN bandwidth / cost | Many calls are relayed; TURN egress is usually the main variable cost. | Track TURN allocations, cap credentials TTL, consider regional relays; direct P2P has no media bandwidth cost. |

## Before exposing this publicly

- Real coturn deployment (UDP + TLS/443 + HMAC REST credentials) verified by
  forcing relay from separate networks. The local `node-turn` relay and its
  delay/jitter/loss wrapper are test-only evidence, not a production server.
- `ALLOWED_ORIGINS`, HTTPS/WSS, HSTS only if appropriate, no default secrets.
- Edge/application abuse protection and account/room authorization design.
- Log retention, privacy notice, and data-processing review.
- Capacity and soak tests appropriate to expected traffic; incident rollback
  runbook.
- Dependency and container image patching process.
- Security review and accessibility audit.

Those gaps are tracked in the [roadmap](02-roadmap.md) and
[progress log](PROGRESS.md).
