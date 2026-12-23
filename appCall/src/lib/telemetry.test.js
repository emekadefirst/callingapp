import { describe, expect, test } from 'bun:test';
import { extractSample } from './telemetry.js';

function report({
  bytes = 0,
  lost = 0,
  received = 0,
  remoteFraction = null,
  rtt = null,
  jitter = null,
  available = null,
  path = 'direct',
  codecId = 'codec-opus',
} = {}) {
  const entries = [
    ['in-1', { id: 'in-1', type: 'inbound-rtp', kind: 'audio', bytesReceived: bytes, packetsLost: lost, packetsReceived: received, jitter, codecId }],
    ['out-1', { id: 'out-1', type: 'outbound-rtp', kind: 'audio', bytesSent: bytes, packetsSent: received, codecId }],
    ['transport-1', { id: 'transport-1', type: 'transport', selectedCandidatePairId: 'pair-1' }],
    ['pair-1', { id: 'pair-1', type: 'candidate-pair', state: 'succeeded', nominated: true, selected: true, currentRoundTripTime: rtt, availableOutgoingBitrate: available, localCandidateId: 'local-1', remoteCandidateId: 'remote-1' }],
    ['local-1', { id: 'local-1', type: 'local-candidate', candidateType: 'host' }],
    ['remote-1', { id: 'remote-1', type: 'remote-candidate', candidateType: path }],
    ['codec-opus', { id: 'codec-opus', type: 'codec', mimeType: 'audio/opus' }],
  ];
  if (remoteFraction !== null) {
    entries.push(['remote-in-1', { id: 'remote-in-1', type: 'remote-inbound-rtp', kind: 'audio', fractionLost: remoteFraction, roundTripTime: rtt }]);
  }
  return new Map(entries);
}

describe('extractSample', () => {
  test('first sample establishes baseline without inventing rates', () => {
    const { sample, baseline } = extractSample(report({ bytes: 1000, received: 100 }), null, 10_000);
    expect(sample.bitrateKbps).toBeNull();
    expect(sample.sendKbps).toBeNull();
    expect(sample.lossPct).toBeNull();
    expect(baseline).toEqual({
      at: 10_000,
      inbound: { bytesReceived: 1000, packetsReceived: 100, packetsLost: 0 },
      outbound: { bytesSent: 1000, packetsSent: 100 },
    });
  });

  test('second sample computes bitrate, delta loss, RTT, jitter and selected path', () => {
    const first = extractSample(report({ bytes: 1000, received: 100, lost: 0 }), null, 10_000);
    const secondReport = report({
      bytes: 6000,
      received: 400,
      lost: 1,
      remoteFraction: 0.03,
      rtt: 0.12,
      jitter: 0.02,
      available: 80_000,
      path: 'relay',
    });
    const { sample, baseline } = extractSample(secondReport, first.baseline, 11_500);
    // 5000 bytes in 1.5 s = 26.666... kbps, rounded to one decimal.
    expect(sample.bitrateKbps).toBe(26.7);
    expect(sample.sendKbps).toBe(26.7);
    // 300 received, 1 lost -> 0.332%; remote says 3%, so the worse value is used.
    expect(sample.inboundLossPct).toBe(0.3);
    expect(sample.remoteLossPct).toBe(3);
    expect(sample.lossPct).toBe(3);
    expect(sample.rttMs).toBe(120);
    expect(sample.jitterMs).toBe(20);
    expect(sample.availableKbps).toBe(80);
    expect(sample.icePath).toBe('relay');
    expect(sample.codec).toBe('opus');
    expect(baseline.inbound.bytesReceived).toBe(6000);
  });

  test('candidate pair fallback works without a selectedCandidatePairId', () => {
    const raw = report({ bytes: 0, received: 0 });
    raw.get('transport-1').selectedCandidatePairId = undefined;
    for (const stat of raw.values()) {
      if (stat.type === 'candidate-pair') stat.selected = undefined;
    }
    const { sample } = extractSample(raw, null, 1000);
    expect(sample.icePath).toBe('direct');
  });

  test('counter resets and missing directions become null rather than negative data', () => {
    const first = extractSample(report({ bytes: 5000, received: 500 }), null, 10_000);
    const { sample } = extractSample(report({ bytes: 200, received: 20 }), first.baseline, 11_500);
    expect(sample.bitrateKbps).toBeNull();
    expect(sample.sendKbps).toBeNull();
    expect(sample.lossPct).toBeNull();
  });

  test('empty report is a valid unknown sample with an empty baseline', () => {
    const { sample, baseline } = extractSample(new Map(), null, 1234);
    expect(sample).toMatchObject({
      at: 1234,
      bitrateKbps: null,
      lossPct: null,
      rttMs: null,
      jitterMs: null,
      availableKbps: null,
      icePath: 'unknown',
      codec: null,
    });
    expect(baseline.inbound).toBeNull();
    expect(baseline.outbound).toBeNull();
  });
});
