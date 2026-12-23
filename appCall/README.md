# appCall web client

React 19 + Vite client for appCall's one-to-one browser voice call.

## Run

Use the root scripts for normal development:

```bash
npm install            # at the repo root, once
npm run dev            # Vite on 5180 + signaling on 8787
npm run build          # production build + gzip budget gate
npm start              # signaling serves the built client on 8787
```

Direct scripts in this folder:

| Script | Purpose |
| --- | --- |
| `npm run dev` | Vite dev server (proxying `/api` and `/ws` to `APP_CALL_BACKEND_URL`, default 8787). Port from `APP_CALL_WEB_PORT`, default 5180. |
| `npm run build` | Vite production build into `dist/`. The root build also runs the budget check. |
| `npm run lint` | ESLint over the client. |
| `npm run preview` | Vite preview on 4180. Not proxied to signaling; use the single-port root `npm start` for a production-like check. |

## Source map

| Path | Responsibility |
| --- | --- |
| `src/App.jsx` | Page shell, room URL lifecycle, invite copy, lobby/call switching. |
| `src/components/Lobby.jsx` | Name, start/join mode, room-code normalization, form validation, microphone error surface. |
| `src/components/CallScreen.jsx` | Waiting/live/reconnecting/failed views, held-seat/peer-offline states, invite panel, mute/end/retry controls, call-health panel. |
| `src/call/CallEngine.js` | WebRTC lifecycle: pure signaling resume, reset offers, in-place ICE restarts, sender caps, stats sampling, cleanup, recovery timers. |
| `src/call/useCallSession.js` | React glue, `getUserMedia`, audio element attachment/autoplay recovery, unmount cleanup. |
| `src/lib/adaptive.js` | Pure three-profile hysteresis policy and payload estimates. |
| `src/lib/telemetry.js` | Pure RTCStatsReport -> fixed-size {sample, baseline}. |
| `src/lib/signaling-client.js` | WebSocket admission with client id + private resume token, pongs, capped backoff, offline/online handling, heartbeat watchdog. |
| `src/lib/*` tests | Bun tests for policy, telemetry, invite/format/messages, backoff. |

`shared/protocol.js` lives one level above this folder and is imported directly;
the Vite config allows the repo root for that single source of truth. It is
dependency-free and validates messages on both ends.

Runtime dependencies are only React and React DOM. There is no UI kit, state
manager, WebRTC wrapper, icon package, web font, analytics, or remote asset.
Microphone access is requested only from the explicit Start/Join click.

The engine reads the operator's `ICE_TRANSPORT_POLICY` (`all` or `relay`) from
`/api/ice`; a normal deployment leaves it `all` and relies on the browser's
ICE/TURN fallback. The root `npm run test:e2e` additionally verifies forced
relay and relay-port impairment using a test-only local relay; see
[`../docs/04-testing-and-budgets.md`](../docs/04-testing-and-budgets.md).

See the [root README](../README.md), [architecture](../docs/01-architecture.md),
[testing](../docs/04-testing-and-budgets.md), and
[operations](../docs/05-operations.md).
