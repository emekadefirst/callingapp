import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const appRoot = resolve(root, 'appCall')
const distDir = resolve(appRoot, 'dist')
const screenshotsDir = resolve(root, 'docs', 'screenshots')
const evidenceDir = resolve(root, 'docs', 'evidence')
const port = Number(process.env.E2E_PORT || 8790)
const baseUrl = `http://127.0.0.1:${port}`
const bun = process.env.BUN_PATH || (process.platform === 'win32' ? 'bun.exe' : 'bun')
const turnRelayPort = Number(process.env.E2E_TURN_PORT || 3479)
const turnRelayControlPort = Number(process.env.E2E_TURN_CONTROL_PORT || 3480)
const turnRelayUsername = process.env.E2E_TURN_USERNAME || 'appcall-lab'
const turnRelayPassword = process.env.E2E_TURN_PASSWORD || 'appcall-lab-password'
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

mkdirSync(screenshotsDir, { recursive: true })
mkdirSync(evidenceDir, { recursive: true })

function log(message) {
  console.log(`[e2e] ${message}`)
}

async function loadPlaywright() {
  if (process.env.PLAYWRIGHT_CORE_PATH) {
    return import(pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href)
  }
  try {
    return await import('playwright-core')
  } catch {
    throw new Error(
      'playwright-core is missing. Run `npm install` in the repo root (no browser download is needed).',
    )
  }
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

function findTurnHost() {
  if (process.env.E2E_TURN_HOST) return process.env.E2E_TURN_HOST
  const addresses = []
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal || item.address.startsWith('169.254.')) continue
      const score = item.address.startsWith('192.168.')
        ? 0
        : item.address.startsWith('10.')
          ? 1
          : /^172\.(1[6-9]|2\d|3[01])\./.test(item.address)
            ? 2
            : 3
      addresses.push({ address: item.address, score })
    }
  }
  addresses.sort((left, right) => left.score - right.score)
  return addresses[0]?.address ?? '127.0.0.1'
}

// Chrome on this test host will not allocate against a loopback TURN address;
// bind the test relay to a non-internal IPv4 address so the browser exercises
// real TURN Allocate/CreatePermission/ChannelBind traffic on the machine.
const turnRelayHost = findTurnHost()
const turnRelayUrl = `turn:${turnRelayHost}:${turnRelayPort}?transport=udp`

let backendProcess = null
let backendLog = ''
let backendSpawnError = null
let backendEnvOverrides = {}
let turnRelayProcess = null
let turnRelayLog = ''
let turnRelaySpawnError = null

function spawnBackend() {
  backendSpawnError = null
  const child = spawn(bun, ['backend/index.ts'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      STATIC_DIR: distDir,
      STUN_URLS: '',
      TURN_URLS: '',
      TURN_SHARED_SECRET: '',
      TURN_USERNAME: '',
      TURN_PASSWORD: '',
      ICE_TRANSPORT_POLICY: 'all',
      // Exercise the same origin allow-list a public deployment should use.
      ALLOWED_ORIGINS: baseUrl,
      ...backendEnvOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const capture = (chunk) => {
    backendLog = (backendLog + chunk.toString()).slice(-6000)
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  child.on('error', (error) => {
    backendSpawnError = error
    backendLog += `\nspawn error: ${error.message}`
  })
  backendProcess = child
}

async function stopBackend() {
  const child = backendProcess
  backendProcess = null
  if (!child || child.exitCode !== null) return
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit))
  try {
    child.kill()
  } catch {
    // The process may already be gone.
  }
  await Promise.race([exited, sleep(3000)])
  if (child.exitCode === null) {
    try {
      child.kill('SIGKILL')
    } catch {
      // Best effort on platforms without SIGKILL.
    }
    await Promise.race([exited, sleep(1000)])
  }
}

async function startBackendAndWait(overrides) {
  if (overrides) backendEnvOverrides = overrides
  spawnBackend()
  const deadline = Date.now() + 10_000
  let lastError = null
  while (Date.now() < deadline) {
    if (backendSpawnError) throw backendSpawnError
    if (backendProcess?.exitCode !== null) {
      throw new Error(`Backend exited during startup.\n${backendLog}`)
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`)
      if (response.ok) return await response.json()
    } catch (error) {
      lastError = error
    }
    await sleep(100)
  }
  throw new Error(`Backend did not become healthy: ${lastError?.message ?? 'timeout'}\n${backendLog}`)
}

async function startTurnRelayAndWait() {
  turnRelayLog = ''
  turnRelaySpawnError = null
  const child = spawn(process.execPath, [resolve(root, 'scripts', 'turn-relay.mjs')], {
    cwd: root,
    env: {
      ...process.env,
      TURN_RELAY_PORT: String(turnRelayPort),
      TURN_RELAY_CONTROL_PORT: String(turnRelayControlPort),
      TURN_RELAY_HOST: turnRelayHost,
      TURN_RELAY_USERNAME: turnRelayUsername,
      TURN_RELAY_PASSWORD: turnRelayPassword,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const capture = (chunk) => {
    turnRelayLog = (turnRelayLog + chunk.toString()).slice(-4000)
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  child.on('error', (error) => {
    turnRelaySpawnError = error
    turnRelayLog += `\nspawn error: ${error.message}`
  })
  turnRelayProcess = child

  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (turnRelaySpawnError) throw turnRelaySpawnError
    if (child.exitCode !== null) {
      throw new Error(`Local TURN relay exited during startup.\n${turnRelayLog}`)
    }
    if (
      turnRelayLog.includes('[turn-relay] UDP') &&
      turnRelayLog.includes('[turn-relay] control ')
    ) {
      await sleep(250)
      return
    }
    await sleep(80)
  }
  throw new Error(`Local TURN relay did not start.\n${turnRelayLog}`)
}

async function setRelayImpairment(config) {
  const response = await fetch(`http://127.0.0.1:${turnRelayControlPort}/impair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(config),
  })
  if (!response.ok) throw new Error(`Turn relay control failed: HTTP ${response.status}`)
  return await response.json()
}

async function stopTurnRelay() {
  const child = turnRelayProcess
  turnRelayProcess = null
  if (!child || child.exitCode !== null) return
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit))
  try {
    child.kill()
  } catch {
    // Already gone.
  }
  await Promise.race([exited, sleep(2000)])
  if (child.exitCode === null) {
    try {
      child.kill('SIGKILL')
    } catch {
      // Best effort.
    }
    await Promise.race([exited, sleep(1000)])
  }
}

async function instrument(context) {
  await context.addInitScript(() => {
    try {
      const NativePeerConnection = window.RTCPeerConnection
      if (NativePeerConnection) {
        const TrackedPeerConnection = function (...args) {
          const pc = new NativePeerConnection(...args)
          ;(window.__appCallPcs ||= []).push(pc)
          return pc
        }
        Object.setPrototypeOf(TrackedPeerConnection, NativePeerConnection)
        TrackedPeerConnection.prototype = NativePeerConnection.prototype
        Object.defineProperty(window, 'RTCPeerConnection', {
          configurable: true,
          writable: true,
          value: TrackedPeerConnection,
        })
      }
    } catch {
      // Instrumentation is only for evidence. The call must still be testable if
      // a future browser locks down this global.
    }
    try {
      const NativeWebSocket = window.WebSocket
      if (NativeWebSocket) {
        const TrackedWebSocket = function (...args) {
          const socket = new NativeWebSocket(...args)
          ;(window.__appCallSockets ||= []).push(socket)
          return socket
        }
        Object.setPrototypeOf(TrackedWebSocket, NativeWebSocket)
        TrackedWebSocket.prototype = NativeWebSocket.prototype
        Object.defineProperty(window, 'WebSocket', {
          configurable: true,
          writable: true,
          value: TrackedWebSocket,
        })
      }
    } catch {
      // See above.
    }
    try {
      const devices = navigator.mediaDevices
      if (devices?.getUserMedia) {
        const native = devices.getUserMedia.bind(devices)
        devices.getUserMedia = async (...args) => {
          const stream = await native(...args)
          ;(window.__appCallTracks ||= []).push(...stream.getTracks())
          return stream
        }
      }
    } catch {
      // See above.
    }
  })
}

function collectIssues(page, label, issues) {
  page.on('pageerror', (error) => issues.push({ label, kind: 'pageerror', text: error.message }))
  page.on('console', (message) => {
    if (message.type() === 'error') {
      issues.push({ label, kind: 'console', text: message.text() })
    }
  })
}

async function snapshot(page) {
  return page.evaluate(async () => {
    const pcs = window.__appCallPcs || []
    const sockets = window.__appCallSockets || []
    const tracks = window.__appCallTracks || []
    const pc = pcs.at(-1) ?? null
    const base = {
      pcCount: pcs.length,
      socketCount: sockets.length,
      socketStates: sockets.map((socket) => socket.readyState),
      allPcStates: pcs.map((item) => item.connectionState),
      allTrackStates: tracks.map((track) => track.readyState),
      pc: null,
    }
    if (!pc) return base

    let report = null
    try {
      report = await pc.getStats()
    } catch {
      // A closed or replaced PC can reject getStats. The connection state is
      // still the useful evidence in that case.
    }
    let inbound = null
    let outbound = null
    report?.forEach((stat) => {
      if (stat.kind !== 'audio' && stat.mediaType !== 'audio') return
      if (stat.type === 'inbound-rtp') inbound = stat
      if (stat.type === 'outbound-rtp') outbound = stat
    })
    const audio = document.querySelector('audio')
    const remoteTrack = audio?.srcObject?.getAudioTracks?.()[0] ?? null
    const sender = pc.getSenders?.().find((item) => item.track?.kind === 'audio') ?? null
    return {
      ...base,
      pc: {
        connectionState: pc.connectionState,
        iceConnectionState: pc.iceConnectionState,
        signalingState: pc.signalingState,
        localSdp: pc.localDescription?.sdp ?? null,
        remoteSdp: pc.remoteDescription?.sdp ?? null,
        inboundBytes: inbound?.bytesReceived ?? null,
        inboundPackets: inbound?.packetsReceived ?? null,
        outboundBytes: outbound?.bytesSent ?? null,
        outboundPackets: outbound?.packetsSent ?? null,
        localTrackState: sender?.track?.readyState ?? null,
        localTrackEnabled: sender?.track?.enabled ?? null,
        remoteTrackState: remoteTrack?.readyState ?? null,
        remoteTrackMuted: remoteTrack?.muted ?? null,
        audioPaused: audio?.paused ?? null,
        audioHasStream: Boolean(audio?.srcObject),
      },
    }
  })
}

async function waitConnected(page, minimumPcCount = 1, timeout = 30_000) {
  await page.waitForFunction(
    (minimum) => {
      const screen = document.querySelector('[data-testid="call-screen"]')
      const pcs = window.__appCallPcs || []
      return (
        screen?.getAttribute('data-phase') === 'connected' &&
        pcs.length >= minimum &&
        pcs.at(-1)?.connectionState === 'connected'
      )
    },
    minimumPcCount,
    { timeout },
  )
}

async function selectedIcePath(page) {
  return page.evaluate(async () => {
    const pc = (window.__appCallPcs || []).at(-1)
    if (!pc) return null
    const stats = []
    const report = await pc.getStats()
    report.forEach((stat) => stats.push(stat))
    const byId = new Map(stats.map((stat) => [stat.id, stat]))
    const transport = stats.find((stat) => stat.type === 'transport' && stat.selectedCandidatePairId)
    const pair =
      (transport?.selectedCandidatePairId
        ? byId.get(transport.selectedCandidatePairId)
        : null) ??
      stats.find((stat) => stat.type === 'candidate-pair' && stat.selected) ??
      stats.find((stat) => stat.type === 'candidate-pair' && stat.nominated) ??
      null
    const local = pair?.localCandidateId ? byId.get(pair.localCandidateId) : null
    const remote = pair?.remoteCandidateId ? byId.get(pair.remoteCandidateId) : null
    return {
      localType: local?.candidateType ?? null,
      remoteType: remote?.candidateType ?? null,
      state: pair?.state ?? null,
      nominated: Boolean(pair?.nominated),
    }
  })
}

async function readCallHealth(page) {
  return page.evaluate(() => ({
    phase: document.querySelector('[data-testid="call-screen"]')?.getAttribute('data-phase') ?? null,
    profile: document.querySelector('[data-testid="profile-label"]')?.textContent ?? null,
    quality:
      document.querySelector('[data-testid="quality-label"]')?.getAttribute('data-quality') ?? null,
    rttText: document.querySelector('[data-testid="rtt-value"]')?.textContent ?? null,
  }))
}

async function waitForQuality(page) {
  await page.waitForFunction(
    () => {
      const label = document.querySelector('[data-testid="quality-label"]')
      return Boolean(label) && label.getAttribute('data-quality') !== 'measuring'
    },
    null,
    { timeout: 10_000 },
  )
}

async function liveCheck(page, label, waitMs = 1600) {
  const first = await snapshot(page)
  assert.ok(first.pc, `${label}: no peer connection was captured`)
  assert.equal(first.pc.connectionState, 'connected', `${label}: transport not connected`)
  assert.equal(first.pc.localTrackState, 'live', `${label}: local track is not live`)
  assert.equal(first.pc.localTrackEnabled, true, `${label}: local track should be unmuted`)
  assert.equal(first.pc.remoteTrackState, 'live', `${label}: remote track is not live`)
  assert.equal(first.pc.remoteTrackMuted, false, `${label}: remote track is muted`)
  assert.equal(first.pc.audioPaused, false, `${label}: remote audio element is paused`)
  assert.equal(first.pc.audioHasStream, true, `${label}: audio element has no stream`)

  const startedAt = Date.now()
  await sleep(waitMs)
  const second = await snapshot(page)
  assert.ok(second.pc, `${label}: peer connection disappeared during media check`)
  assert.equal(second.pc.connectionState, 'connected', `${label}: transport dropped during media check`)
  assert.equal(second.pcCount, first.pcCount, `${label}: connection was replaced during media check`)
  const seconds = (Date.now() - startedAt) / 1000
  const inboundDelta = second.pc.inboundBytes - first.pc.inboundBytes
  const outboundDelta = second.pc.outboundBytes - first.pc.outboundBytes
  assert.ok(inboundDelta > 0, `${label}: no inbound audio bytes arrived (${inboundDelta})`)
  assert.ok(outboundDelta > 0, `${label}: no outbound audio bytes were sent (${outboundDelta})`)
  const result = {
    receivedKbps: Number(((inboundDelta * 8) / seconds / 1000).toFixed(1)),
    sentKbps: Number(((outboundDelta * 8) / seconds / 1000).toFixed(1)),
    inboundBytes: second.pc.inboundBytes,
    outboundBytes: second.pc.outboundBytes,
  }
  log(
    `${label}: media flowing at ${result.receivedKbps} kbps in / ${result.sentKbps} kbps out (payload stats)`,
  )
  return result
}

function unexpectedIssues(issues) {
  const expectedDuringRestart =
    /WebSocket connection to .* failed|ERR_CONNECTION_REFUSED|Failed to load resource: net::ERR_CONNECTION_REFUSED|WebSocket is closed before the connection is established/i
  return issues.filter(
    (issue) => issue.kind === 'pageerror' || !expectedDuringRestart.test(issue.text),
  )
}

async function run() {
  if (process.env.E2E_SKIP_BUILD !== '1') {
    const build = spawnSync(process.execPath, [resolve(root, 'scripts', 'build.mjs')], {
      cwd: root,
      stdio: 'inherit',
      env: process.env,
    })
    if (build.status !== 0) throw new Error('Client build or budget check failed')
  }
  if (!existsSync(resolve(distDir, 'index.html'))) {
    throw new Error('No built client found. Run `npm run build` first.')
  }

  const { chromium } = await loadPlaywright()
  const chromePath = findChrome()
  const browser = await chromium.launch({
    headless: process.env.E2E_HEADED !== '1',
    ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  })

  const issues = []
  const screenshots = []
  const evidence = {}
  let pageA = null
  let pageB = null
  let mobileContext = null

  try {
    const health = await startBackendAndWait()
    log(`Chrome ${await browser.version()}; backend healthy on ${baseUrl}`)
    assert.equal(health.status, 'ok')

    // A phone-sized pass over the lobby, independent of the call contexts.
    mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      locale: 'en-US',
    })
    const mobilePage = await mobileContext.newPage()
    await mobilePage.goto(baseUrl, { waitUntil: 'networkidle' })
    const mobileOverflow = await mobilePage.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      inner: window.innerWidth,
    }))
    assert.ok(
      mobileOverflow.width <= mobileOverflow.inner,
      `Mobile lobby overflows horizontally: ${JSON.stringify(mobileOverflow)}`,
    )
    await mobilePage.screenshot({
      path: resolve(screenshotsDir, 'landing-mobile.png'),
      fullPage: true,
    })
    screenshots.push('docs/screenshots/landing-mobile.png')
    await mobileContext.close()
    mobileContext = null

    const contextOptions = {
      viewport: { width: 1440, height: 1000 },
      permissions: ['microphone', 'clipboard-read', 'clipboard-write'],
      locale: 'en-US',
    }
    const contextA = await browser.newContext(contextOptions)
    await instrument(contextA)
    pageA = await contextA.newPage()
    collectIssues(pageA, 'caller', issues)

    log('Caller lands, starts a room, and copies the invite')
    await pageA.goto(baseUrl, { waitUntil: 'networkidle' })
    assert.match(await pageA.title(), /appCall/)
    assert.match(await pageA.locator('h1').innerText(), /Clear calls/)
    const desktopOverflow = await pageA.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      inner: window.innerWidth,
    }))
    assert.ok(
      desktopOverflow.width <= desktopOverflow.inner,
      `Desktop lobby overflows horizontally: ${JSON.stringify(desktopOverflow)}`,
    )
    await pageA.screenshot({ path: resolve(screenshotsDir, 'landing.png'), fullPage: true })
    screenshots.push('docs/screenshots/landing.png')

    await pageA.locator('#caller-name').fill('Ada')
    await pageA.getByRole('button', { name: /Start a private call/i }).click()
    await pageA.getByTestId('call-screen').waitFor()
    await pageA.waitForFunction(
      () => document.querySelector('[data-testid="call-screen"]')?.getAttribute('data-phase') === 'waiting',
    )
    const room = (await pageA.getByTestId('room-code').innerText()).replace(/\s+/g, '')
    assert.match(room, /^[a-hj-km-np-z02-9]{12}$/)
    const inviteUrl = await pageA.locator('#invite-url').inputValue()
    assert.equal(new URL(inviteUrl).searchParams.get('room'), room)
    assert.equal(new URL(pageA.url()).searchParams.get('room'), room)
    assert.equal(new URL(inviteUrl).origin, baseUrl)
    await pageA.screenshot({ path: resolve(screenshotsDir, 'call-waiting.png'), fullPage: true })
    screenshots.push('docs/screenshots/call-waiting.png')

    await pageA.getByTestId('copy-invite').click()
    await pageA.getByTestId('copy-invite').filter({ hasText: 'Copied' }).waitFor()
    const clipboard = await pageA.evaluate(() => navigator.clipboard.readText())
    assert.equal(clipboard, inviteUrl, 'clipboard did not receive the invite link')

    log('Callee opens the invite in a second browser context and joins')
    const contextB = await browser.newContext(contextOptions)
    await instrument(contextB)
    pageB = await contextB.newPage()
    collectIssues(pageB, 'callee', issues)
    await pageB.goto(inviteUrl, { waitUntil: 'networkidle' })
    assert.equal(
      await pageB.getByRole('button', { name: 'Join with code' }).getAttribute('aria-pressed'),
      'true',
    )
    assert.equal((await pageB.locator('#room-code').inputValue()).replace(/\s+/g, ''), room)
    await pageB.locator('#caller-name').fill('Grace')
    const setupStartedAt = Date.now()
    await pageB.getByRole('button', { name: 'Join the call' }).click()
    await Promise.all([waitConnected(pageA, 1), waitConnected(pageB, 1)])
    const setupMs = Date.now() - setupStartedAt
    log(`Both browsers report a connected WebRTC session after ${setupMs} ms`)
    assert.ok(setupMs < 6000, `Call setup was unexpectedly slow: ${setupMs} ms`)

    await Promise.all([waitForQuality(pageA), waitForQuality(pageB)])
    assert.equal(await pageA.getByTestId('stage-title').innerText(), 'Grace')
    assert.equal(await pageB.getByTestId('stage-title').innerText(), 'Ada')
    assert.equal(await pageA.getByTestId('profile-label').innerText(), 'Balanced')
    assert.equal(await pageB.getByTestId('profile-label').innerText(), 'Balanced')

    const callerMedia = await liveCheck(pageA, 'caller')
    const calleeMedia = await liveCheck(pageB, 'callee')
    evidence.mediaFlow = { caller: callerMedia, callee: calleeMedia }
    await pageA.screenshot({ path: resolve(screenshotsDir, 'call-connected.png'), fullPage: true })
    screenshots.push('docs/screenshots/call-connected.png')

    await pageA.setViewportSize({ width: 390, height: 844 })
    await sleep(250)
    const mobileCallOverflow = await pageA.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      inner: window.innerWidth,
    }))
    assert.ok(
      mobileCallOverflow.width <= mobileCallOverflow.inner,
      `Mobile call screen overflows horizontally: ${JSON.stringify(mobileCallOverflow)}`,
    )
    await pageA.screenshot({ path: resolve(screenshotsDir, 'call-mobile.png'), fullPage: true })
    screenshots.push('docs/screenshots/call-mobile.png')
    await pageA.setViewportSize({ width: 1440, height: 1000 })

    log('Mute toggles the real local sender track and survives no state loss')
    const beforeMute = await snapshot(pageA)
    assert.equal(beforeMute.pc.localTrackEnabled, true)
    await pageA.getByTestId('mute-button').click()
    await pageA.waitForFunction(
      () => document.querySelector('[data-testid="mute-button"]')?.getAttribute('aria-pressed') === 'true',
    )
    const muted = await snapshot(pageA)
    assert.equal(muted.pc.localTrackEnabled, false, 'muted sender track is still enabled')
    await pageA.getByTestId('mute-button').click()
    await pageA.waitForFunction(
      () => document.querySelector('[data-testid="mute-button"]')?.getAttribute('aria-pressed') === 'false',
    )
    const unmuted = await snapshot(pageA)
    assert.equal(unmuted.pc.localTrackEnabled, true, 'unmuted sender track stayed disabled')

    log('Dropping only the caller signaling socket; the server seat and media path should survive')
    const beforeSocketDropA = await snapshot(pageA)
    const beforeSocketDropB = await snapshot(pageB)
    const socketDropStartedAt = Date.now()
    await pageA.evaluate(() => {
      window.__appCallSockets.at(-1).close(4000, 'e2e signaling-only drop')
    })
    await pageB.waitForFunction(
      () =>
        document.querySelector('[data-testid="call-screen"]')?.getAttribute('data-peer-online') ===
        'false',
      null,
      { timeout: 4000 },
    )
    assert.equal(
      await pageB.getByTestId('call-screen').getAttribute('data-phase'),
      'connected',
      'callee media should stay live while the caller signaling socket is down',
    )
    await pageA.waitForFunction(
      (minimumSocketCount) => {
        const screen = document.querySelector('[data-testid="call-screen"]')
        return (
          screen?.getAttribute('data-phase') === 'connected' &&
          (window.__appCallSockets?.length ?? 0) > minimumSocketCount
        )
      },
      beforeSocketDropA.socketCount,
      { timeout: 12_000 },
    )
    await pageB.waitForFunction(
      () =>
        document.querySelector('[data-testid="call-screen"]')?.getAttribute('data-peer-online') ===
        'true',
      null,
      { timeout: 8000 },
    )
    const socketDropRecoveryMs = Date.now() - socketDropStartedAt
    const afterSocketDropA = await snapshot(pageA)
    const afterSocketDropB = await snapshot(pageB)
    assert.equal(
      afterSocketDropA.pcCount,
      beforeSocketDropA.pcCount,
      'a signaling-only drop must not rebuild the caller peer connection',
    )
    assert.equal(
      afterSocketDropB.pcCount,
      beforeSocketDropB.pcCount,
      'a signaling-only drop must not rebuild the callee peer connection',
    )
    assert.equal(
      afterSocketDropA.pc.remoteSdp,
      beforeSocketDropA.pc.remoteSdp,
      'a pure resume must not renegotiate the caller SDP',
    )
    assert.equal(
      afterSocketDropB.pc.remoteSdp,
      beforeSocketDropB.pc.remoteSdp,
      'a pure resume must not renegotiate the callee SDP',
    )
    log(
      `Signaling socket resumed in ${socketDropRecoveryMs} ms with the same peer connections and SDP`,
    )
    await liveCheck(pageA, 'caller after signaling-only resume')
    await liveCheck(pageB, 'callee after signaling-only resume')
    evidence.afterSignalingSocketResume = {
      recoveryMs: socketDropRecoveryMs,
      samePeerConnections: true,
      sameRemoteSdp: true,
    }

    log('Fault-injecting a media failure on the offerer; verifying ICE restart on the same connection')
    const beforeIceRestartA = await snapshot(pageA)
    const beforeIceRestartB = await snapshot(pageB)
    const iceRestartStartedAt = Date.now()
    await pageA.evaluate(() => {
      const pc = window.__appCallPcs.at(-1)
      Object.defineProperty(pc, 'connectionState', {
        configurable: true,
        get: () => 'failed',
      })
      pc.dispatchEvent(new Event('connectionstatechange'))
    })
    await pageA.waitForFunction(
      () => document.querySelector('[data-testid="call-screen"]')?.getAttribute('data-phase') === 'reconnecting',
      null,
      { timeout: 5000 },
    )
    // The engine waits 800 ms for a failed connection, then creates an
    // iceRestart offer on the same RTCPeerConnection. Let that handshake
    // finish, remove the artificial getter, and let the real state surface.
    await sleep(1300)
    const iceRestoreAt = Date.now()
    await pageA.evaluate(() => {
      const pc = window.__appCallPcs.at(-1)
      delete pc.connectionState
      pc.dispatchEvent(new Event('connectionstatechange'))
    })
    await waitConnected(pageA, beforeIceRestartA.pcCount, 12_000)
    const iceRecoveryAfterRestoreMs = Date.now() - iceRestoreAt
    const iceRestartTestElapsedMs = Date.now() - iceRestartStartedAt
    const afterIceRestartA = await snapshot(pageA)
    const afterIceRestartB = await snapshot(pageB)
    assert.equal(
      afterIceRestartA.pcCount,
      beforeIceRestartA.pcCount,
      'ICE restart should reuse the caller peer connection',
    )
    assert.equal(
      afterIceRestartB.pcCount,
      beforeIceRestartB.pcCount,
      'ICE restart should reuse the callee peer connection',
    )
    assert.notEqual(
      afterIceRestartB.pc.remoteSdp,
      beforeIceRestartB.pc.remoteSdp,
      'the callee did not accept a fresh ICE-restart session description',
    )
    assert.notEqual(
      afterIceRestartA.pc.remoteSdp,
      beforeIceRestartA.pc.remoteSdp,
      'the caller did not receive a fresh ICE-restart answer',
    )
    assert.ok(
      Number(await pageA.getByTestId('recoveries-value').innerText()) >= 1,
      'recoveries counter did not record the ICE restart',
    )
    log(
      `ICE restart handshake completed on the same peer connection (${iceRecoveryAfterRestoreMs} ms after clearing the injected state)`,
    )
    await waitForQuality(pageA)
    await waitForQuality(pageB)
    const iceRecoveredCaller = await liveCheck(pageA, 'caller after ICE restart')
    const iceRecoveredCallee = await liveCheck(pageB, 'callee after ICE restart')
    evidence.afterIceRestart = { caller: iceRecoveredCaller, callee: iceRecoveredCallee }

    log('Stopping and restarting signaling underneath the live call')
    const beforeRestartA = await snapshot(pageA)
    const beforeRestartB = await snapshot(pageB)
    const restartStartedAt = Date.now()
    await stopBackend()
    await sleep(300)
    const healthAfterRestart = await startBackendAndWait()
    assert.equal(healthAfterRestart.status, 'ok')
    assert.equal(healthAfterRestart.rooms, 0, 'in-memory rooms should be empty after restart')
    await Promise.all([
      waitConnected(pageA, beforeRestartA.pcCount + 1, 30_000),
      waitConnected(pageB, beforeRestartB.pcCount + 1, 30_000),
    ])
    const signalingRestartRecoveryMs = Date.now() - restartStartedAt
    log(`Both browsers renegotiated automatically in ${signalingRestartRecoveryMs} ms`)
    assert.ok(
      signalingRestartRecoveryMs < 20_000,
      `Signaling restart took too long: ${signalingRestartRecoveryMs} ms`,
    )
    await Promise.all([waitForQuality(pageA), waitForQuality(pageB)])
    const recoveredCaller = await liveCheck(pageA, 'caller after signaling restart')
    const recoveredCallee = await liveCheck(pageB, 'callee after signaling restart')
    evidence.afterSignalingRestart = { caller: recoveredCaller, callee: recoveredCallee }
    assert.equal(await pageA.getByTestId('stage-title').innerText(), 'Grace')
    assert.equal(await pageB.getByTestId('stage-title').innerText(), 'Ada')

    log('Grace hangs up; Ada waits in the room; Ada ends and everything releases')
    await pageB.getByTestId('end-call').click()
    await pageB.locator('#caller-name').waitFor()
    await pageA.waitForFunction(
      () => {
        const screen = document.querySelector('[data-testid="call-screen"]')
        const title = document.querySelector('[data-testid="stage-title"]')?.textContent ?? ''
        return screen?.getAttribute('data-phase') === 'waiting' && title.includes('Grace left the call')
      },
    )
    await sleep(250)
    const calleeAfterEnd = await snapshot(pageB)
    assert.ok(calleeAfterEnd.allPcStates.every((state) => state === 'closed'), 'callee left a PC open')
    assert.ok(calleeAfterEnd.allTrackStates.every((state) => state === 'ended'), 'callee left a track live')
    assert.ok(calleeAfterEnd.socketStates.every((state) => state === 3), 'callee left a socket open')

    await pageA.getByTestId('end-call').click()
    await pageA.locator('#caller-name').waitFor()
    await sleep(250)
    const callerAfterEnd = await snapshot(pageA)
    assert.ok(callerAfterEnd.allPcStates.every((state) => state === 'closed'), 'caller left a PC open')
    assert.ok(callerAfterEnd.allTrackStates.every((state) => state === 'ended'), 'caller left a track live')
    assert.ok(callerAfterEnd.socketStates.every((state) => state === 3), 'caller left a socket open')
    assert.equal(new URL(pageA.url()).search, '', 'room query should be cleared after hanging up')

    log('Starting the test TURN relay and forcing a relay-only call through it')
    await stopBackend()
    await startTurnRelayAndWait()
    const relayHealth = await startBackendAndWait({
      TURN_URLS: turnRelayUrl,
      TURN_USERNAME: turnRelayUsername,
      TURN_PASSWORD: turnRelayPassword,
      ICE_TRANSPORT_POLICY: 'relay',
    })
    assert.equal(relayHealth.status, 'ok')
    const relayIce = await (await fetch(`${baseUrl}/api/ice`)).json()
    assert.equal(relayIce.iceTransportPolicy, 'relay')
    assert.ok(
      relayIce.iceServers.some(
        (server) =>
          server.urls.includes(turnRelayUrl) &&
          server.username === turnRelayUsername &&
          server.credential === turnRelayPassword,
      ),
      'relay-only backend did not expose the test TURN server',
    )

    const relayContextA = await browser.newContext(contextOptions)
    const relayContextB = await browser.newContext(contextOptions)
    await instrument(relayContextA)
    await instrument(relayContextB)
    const relayA = await relayContextA.newPage()
    const relayB = await relayContextB.newPage()
    collectIssues(relayA, 'relay-caller', issues)
    collectIssues(relayB, 'relay-callee', issues)
    const relaySetupStartedAt = Date.now()
    await relayA.goto(baseUrl, { waitUntil: 'networkidle' })
    await relayA.locator('#caller-name').fill('Relay Ada')
    await relayA.getByRole('button', { name: /Start a private call/i }).click()
    await relayA.waitForFunction(
      () => document.querySelector('[data-testid="call-screen"]')?.getAttribute('data-phase') === 'waiting',
    )
    const relayInviteUrl = await relayA.locator('#invite-url').inputValue()
    await relayB.goto(relayInviteUrl, { waitUntil: 'networkidle' })
    await relayB.locator('#caller-name').fill('Relay Grace')
    await relayB.getByRole('button', { name: 'Join the call' }).click()
    await Promise.all([waitConnected(relayA, 1, 25_000), waitConnected(relayB, 1, 25_000)])
    const relaySetupMs = Date.now() - relaySetupStartedAt
    await Promise.all([waitForQuality(relayA), waitForQuality(relayB)])
    await Promise.all([
      relayA.waitForFunction(
        () => document.querySelector('[data-testid="path-value"]')?.textContent === 'Relay',
        null,
        { timeout: 12_000 },
      ),
      relayB.waitForFunction(
        () => document.querySelector('[data-testid="path-value"]')?.textContent === 'Relay',
        null,
        { timeout: 12_000 },
      ),
    ])
    const relayPathA = await selectedIcePath(relayA)
    const relayPathB = await selectedIcePath(relayB)
    for (const [label, path] of [
      ['relay caller', relayPathA],
      ['relay callee', relayPathB],
    ]) {
      assert.equal(path?.localType, 'relay', `${label}: local ICE candidate was not a TURN relay`)
      assert.equal(path?.remoteType, 'relay', `${label}: remote ICE candidate was not a TURN relay`)
    }
    const relayMediaA = await liveCheck(relayA, 'relay caller')
    const relayMediaB = await liveCheck(relayB, 'relay callee')
    log(`Relay-only call connected in ${relaySetupMs} ms; both selected candidate pairs are relay`)
    await relayA.screenshot({ path: resolve(screenshotsDir, 'call-relay.png'), fullPage: true })
    screenshots.push('docs/screenshots/call-relay.png')
    evidence.relayCall = {
      setupMs: relaySetupMs,
      relayUrl: turnRelayUrl,
      relayName: 'node-turn (test-only UDP relay, not coturn)',
      iceTransportPolicy: relayIce.iceTransportPolicy,
      selectedPath: { caller: relayPathA, callee: relayPathB },
      media: { caller: relayMediaA, callee: relayMediaB },
    }

    log('Impairing relayed media: +300 ms delay, 40 ms jitter, 5% packet loss')
    const impairmentAppliedAt = Date.now()
    const appliedImpairment = await setRelayImpairment({
      delayMs: 300,
      jitterMs: 40,
      lossPercent: 5,
    })
    await Promise.all([
      relayA.waitForFunction(
        () => document.querySelector('[data-testid="profile-label"]')?.textContent === 'Eco',
        null,
        { timeout: 20_000 },
      ),
      relayB.waitForFunction(
        () => document.querySelector('[data-testid="profile-label"]')?.textContent === 'Eco',
        null,
        { timeout: 20_000 },
      ),
    ])
    const degradationMs = Date.now() - impairmentAppliedAt
    const degradedA = await readCallHealth(relayA)
    const degradedB = await readCallHealth(relayB)
    for (const [label, health] of [
      ['relay caller under impairment', degradedA],
      ['relay callee under impairment', degradedB],
    ]) {
      assert.equal(health.profile, 'Eco', `${label}: adaptive profile did not step down`)
      assert.equal(health.quality, 'poor', `${label}: network label should be poor`)
      assert.ok(
        Number.parseFloat(health.rttText) >= 400,
        `${label}: expected relay-delayed RTT, got ${health.rttText}`,
      )
    }
    log(
      `Both sides stepped down to Eco in ${degradationMs} ms; RTT ${degradedA.rttText} / ${degradedB.rttText}`,
    )
    const impairedMediaA = await liveCheck(relayA, 'relay caller under impairment', 1200)
    const impairedMediaB = await liveCheck(relayB, 'relay callee under impairment', 1200)
    assert.equal(await relayA.getByTestId('call-screen').getAttribute('data-phase'), 'connected')
    assert.equal(await relayB.getByTestId('call-screen').getAttribute('data-phase'), 'connected')

    log('Clearing relay impairment and waiting for the adaptive policy to step back up')
    const impairmentClearedAt = Date.now()
    const clearedImpairment = await setRelayImpairment({
      delayMs: 0,
      jitterMs: 0,
      lossPercent: 0,
    })
    await Promise.all([
      relayA.waitForFunction(
        () =>
          /Balanced|Clear/.test(document.querySelector('[data-testid="profile-label"]')?.textContent ?? ''),
        null,
        { timeout: 25_000 },
      ),
      relayB.waitForFunction(
        () =>
          /Balanced|Clear/.test(document.querySelector('[data-testid="profile-label"]')?.textContent ?? ''),
        null,
        { timeout: 25_000 },
      ),
    ])
    const recoveryMs = Date.now() - impairmentClearedAt
    const recoveredA = await readCallHealth(relayA)
    const recoveredB = await readCallHealth(relayB)
    assert.notEqual(recoveredA.profile, 'Eco')
    assert.notEqual(recoveredB.profile, 'Eco')
    assert.ok(recoveredA.quality !== 'poor' && recoveredB.quality !== 'poor')
    log(
      `Adaptive profile recovered to ${recoveredA.profile} / ${recoveredB.profile} in ${recoveryMs} ms`,
    )
    const recoveredRelayMediaA = await liveCheck(relayA, 'relay caller after impairment cleared')
    const recoveredRelayMediaB = await liveCheck(relayB, 'relay callee after impairment cleared')
    evidence.relayCall.impairment = {
      applied: appliedImpairment,
      degraded: {
        transitionMs: degradationMs,
        caller: degradedA,
        callee: degradedB,
        media: { caller: impairedMediaA, callee: impairedMediaB },
      },
      cleared: clearedImpairment,
      recovered: {
        transitionMs: recoveryMs,
        caller: recoveredA,
        callee: recoveredB,
        media: { caller: recoveredRelayMediaA, callee: recoveredRelayMediaB },
      },
    }

    await relayB.getByTestId('end-call').click()
    await relayB.locator('#caller-name').waitFor()
    await relayA.waitForFunction(
      () => document.querySelector('[data-testid="call-screen"]')?.getAttribute('data-phase') === 'waiting',
    )
    await relayA.getByTestId('end-call').click()
    await relayA.locator('#caller-name').waitFor()
    await relayContextA.close()
    await relayContextB.close()

    const unexpected = unexpectedIssues(issues)
    assert.equal(
      unexpected.length,
      0,
      `Unexpected browser errors:\n${unexpected.map((item) => `${item.label} ${item.kind}: ${item.text}`).join('\n')}`,
    )

    evidence.capturedAt = new Date().toISOString()
    evidence.passed = true
    evidence.roomIdLength = room.length
    evidence.setupMs = setupMs
    evidence.signalingSocketDropRecoveryMs = socketDropRecoveryMs
    evidence.iceRestartTestElapsedMs = iceRestartTestElapsedMs
    evidence.iceRecoveryAfterRestoreMs = iceRecoveryAfterRestoreMs
    evidence.signalingRestartRecoveryMs = signalingRestartRecoveryMs
    evidence.relaySetupMs = relaySetupMs
    evidence.relayDegradationMs = degradationMs
    evidence.relayProfileRecoveryMs = recoveryMs
    evidence.screenshots = screenshots
    evidence.browser = await browser.version()
    evidence.tests = {
      lobbyDesktopAndMobileLayout: 'pass',
      roomCreationAndInviteClipboard: 'pass',
      twoContextAudioFlow: 'pass',
      profileStartsBalanced: 'pass',
      muteSenderTrack: 'pass',
      signalingSocketDropResumesWithoutRenegotiation: 'pass',
      faultInjectedIceRestartOnSamePeerConnection: 'pass',
      signalingRestartRecoveryWithRenegotiation: 'pass',
      relayOnlyCallThroughTurn: 'pass',
      relayImpairmentDegradesAndRecoversAdaptiveProfile: 'pass',
      explicitHangupAndPeerLeftState: 'pass',
      peerConnectionTrackAndSocketCleanup: 'pass',
      unexpectedBrowserErrors: 0,
    }
    writeFileSync(
      resolve(evidenceDir, 'last-e2e.json'),
      `${JSON.stringify(evidence, null, 2)}\n`,
    )
    log(
      `PASS: setup ${setupMs} ms, signaling-only resume ${socketDropRecoveryMs} ms, ICE restart test ${iceRestartTestElapsedMs} ms, signaling-server restart recovery ${signalingRestartRecoveryMs} ms, relay setup ${relaySetupMs} ms, relay degrade ${degradationMs} ms, relay profile recovery ${recoveryMs} ms`,
    )
  } catch (error) {
    await Promise.all(
      [pageA, pageB].filter(Boolean).map(async (page, index) => {
        try {
          await page.screenshot({
            path: resolve(evidenceDir, `e2e-failure-${index === 0 ? 'caller' : 'callee'}.png`),
            fullPage: true,
          })
        } catch {
          // The page may already be closed.
        }
      }),
    )
    console.error(`[e2e] FAIL: ${error.stack || error.message}`)
    if (backendLog) console.error(`[e2e] Backend log tail:\n${backendLog}`)
    if (turnRelayLog) console.error(`[e2e] TURN relay log tail:\n${turnRelayLog}`)
    writeFileSync(
      resolve(evidenceDir, 'last-e2e.json'),
      `${JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          passed: false,
          error: String(error.message),
          evidenceSoFar: evidence,
          browserIssues: issues,
        },
        null,
        2,
      )}\n`,
    )
    process.exitCode = 1
  } finally {
    await browser.close().catch(() => {})
    if (mobileContext) await mobileContext.close().catch(() => {})
    await stopBackend()
    await stopTurnRelay()
  }
}

await run()
