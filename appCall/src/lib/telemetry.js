/**
 * Turn a browser RTCStatsReport into the small, fixed-size snapshot the call
 * policy and diagnostics use. Nothing here keeps history: the caller supplies
 * the previous cumulative counters and receives the next baseline.
 *
 * Units in a snapshot: milliseconds, kbps, and whole-number percentages.
 * A missing browser metric is null and is ignored by the policy.
 */

const round1 = (value) => Math.round(value * 10) / 10;

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function secondsToMs(value) {
  const number = finiteNumber(value);
  return number === null ? null : number * 1000;
}

function entriesOf(report) {
  const entries = [];
  if (!report) return entries;
  if (typeof report.forEach === 'function') {
    report.forEach((stat, id) => entries.push({ ...stat, id: stat.id ?? id }));
  } else if (Array.isArray(report)) {
    for (const stat of report) entries.push(stat);
  } else if (typeof report[Symbol.iterator] === 'function') {
    for (const stat of report) entries.push(stat);
  }
  return entries;
}

function isAudio(stat) {
  return stat.kind === 'audio' || stat.mediaType === 'audio';
}

function counter(stat, field) {
  return stat ? finiteNumber(stat[field]) : null;
}

function deltaRate(previous, current, previousField, currentField, elapsedMs) {
  if (!previous || !current || !(elapsedMs > 0)) return null;
  const before = finiteNumber(previous[previousField]);
  const after = finiteNumber(current[currentField]);
  if (before === null || after === null || after < before) return null;
  return ((after - before) * 8) / elapsedMs;
}

function maxKnown(...values) {
  const known = values.filter((value) => value !== null && value !== undefined);
  return known.length > 0 ? Math.max(...known) : null;
}

function codecName(stat, byId) {
  if (!stat?.codecId) return null;
  const codec = byId.get(stat.codecId);
  if (typeof codec?.mimeType !== 'string') return null;
  return codec.mimeType.replace(/^audio\//i, '').toLowerCase() || null;
}

/**
 * @param {RTCStatsReport | Map | Array | null} report
 * @param {{ at: number, inbound?: object|null, outbound?: object|null } | null} baseline
 * @param {number} nowMs
 * @returns {{ sample: object, baseline: object }}
 */
export function extractSample(report, baseline = null, nowMs = Date.now()) {
  const entries = entriesOf(report);
  const byId = new Map(entries.filter((stat) => stat.id).map((stat) => [stat.id, stat]));

  const inbound = entries.find((stat) => stat.type === 'inbound-rtp' && isAudio(stat)) ?? null;
  const remoteInbound =
    entries.find((stat) => stat.type === 'remote-inbound-rtp' && isAudio(stat)) ?? null;
  const outbound = entries.find((stat) => stat.type === 'outbound-rtp' && isAudio(stat)) ?? null;
  const transport = entries.find((stat) => stat.type === 'transport') ?? null;
  const pairs = entries.filter((stat) => stat.type === 'candidate-pair');
  const selectedPair =
    (transport?.selectedCandidatePairId
      ? byId.get(transport.selectedCandidatePairId)
      : null) ??
    pairs.find((stat) => stat.selected) ??
    pairs.find((stat) => stat.nominated && stat.state === 'succeeded') ??
    null;

  const localCandidate = selectedPair?.localCandidateId
    ? byId.get(selectedPair.localCandidateId)
    : null;
  const remoteCandidate = selectedPair?.remoteCandidateId
    ? byId.get(selectedPair.remoteCandidateId)
    : null;
  const candidateTypes = [localCandidate?.candidateType, remoteCandidate?.candidateType].filter(
    Boolean,
  );
  const icePath = candidateTypes.includes('relay')
    ? 'relay'
    : candidateTypes.length > 0
      ? 'direct'
      : 'unknown';

  const elapsedMs = baseline ? nowMs - baseline.at : null;
  const receiveKbps = elapsedMs
    ? deltaRate(baseline?.inbound, inbound, 'bytesReceived', 'bytesReceived', elapsedMs)
    : null;
  const sendKbps = elapsedMs
    ? deltaRate(baseline?.outbound, outbound, 'bytesSent', 'bytesSent', elapsedMs)
    : null;

  const inboundKbps = receiveKbps === null ? null : round1(receiveKbps);
  const outboundKbps = sendKbps === null ? null : round1(sendKbps);

  // Prefer a delta for inbound loss: it describes the interval since the last
  // sample. Fall back to the browser's own instantaneous fraction if this is
  // the first sample or a counter reset happened.
  let inboundLossPct = null;
  const packetsBefore = baseline?.inbound?.packetsReceived;
  const packetsAfter = counter(inbound, 'packetsReceived');
  const lostBefore = baseline?.inbound?.packetsLost;
  const lostAfter = counter(inbound, 'packetsLost');
  if (
    packetsBefore !== undefined &&
    packetsBefore !== null &&
    packetsAfter !== null &&
    lostBefore !== undefined &&
    lostBefore !== null &&
    lostAfter !== null &&
    packetsAfter >= packetsBefore &&
    lostAfter >= lostBefore
  ) {
    const received = packetsAfter - packetsBefore;
    const lost = lostAfter - lostBefore;
    if (received + lost > 0) inboundLossPct = (lost / (received + lost)) * 100;
  }
  if (inboundLossPct === null) {
    const fraction = finiteNumber(inbound?.fractionLost);
    if (fraction !== null) inboundLossPct = fraction * 100;
  }
  const remoteFraction = finiteNumber(remoteInbound?.fractionLost);
  const remoteLossPct = remoteFraction === null ? null : remoteFraction * 100;
  const lossPct = maxKnown(inboundLossPct, remoteLossPct);

  const rttSeconds = finiteNumber(remoteInbound?.roundTripTime);
  const pairRttSeconds = finiteNumber(selectedPair?.currentRoundTripTime);
  const rttMs =
    rttSeconds !== null
      ? rttSeconds * 1000
      : pairRttSeconds !== null
        ? pairRttSeconds * 1000
        : null;
  const jitterMs = secondsToMs(inbound?.jitter);
  const availableBps = finiteNumber(selectedPair?.availableOutgoingBitrate);
  const availableKbps = availableBps !== null && availableBps > 0 ? availableBps / 1000 : null;

  const sample = {
    at: nowMs,
    bitrateKbps: inboundKbps,
    sendKbps: outboundKbps,
    lossPct: lossPct === null ? null : round1(lossPct),
    inboundLossPct: inboundLossPct === null ? null : round1(inboundLossPct),
    remoteLossPct: remoteLossPct === null ? null : round1(remoteLossPct),
    rttMs: rttMs === null ? null : round1(rttMs),
    jitterMs: jitterMs === null ? null : round1(jitterMs),
    availableKbps: availableKbps === null ? null : round1(availableKbps),
    icePath,
    codec: codecName(outbound, byId) ?? codecName(inbound, byId),
  };

  // Fixed-size baseline: three small counter objects, no per-sample history.
  const nextBaseline = {
    at: nowMs,
    inbound: inbound
      ? {
          bytesReceived: counter(inbound, 'bytesReceived'),
          packetsReceived: counter(inbound, 'packetsReceived'),
          packetsLost: counter(inbound, 'packetsLost'),
        }
      : null,
    outbound: outbound
      ? {
          bytesSent: counter(outbound, 'bytesSent'),
          packetsSent: counter(outbound, 'packetsSent'),
        }
      : null,
  };

  return { sample, baseline: nextBaseline };
}
