/// <reference lib="webworker" />

interface HashRequest {
  id: string;
  type: 'hash';
  buffer: ArrayBuffer;
}

interface PeaksRequest {
  id: string;
  type: 'peaks';
  channelData: Float32Array;
  buckets: number;
}

type WorkerRequest = HashRequest | PeaksRequest;

async function computeSha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function extractPeaks(channelData: Float32Array, buckets: number): number[] {
  const step = Math.max(1, Math.floor(channelData.length / buckets));
  const peaks: number[] = [];
  let maxPeak = 0.001;

  for (let i = 0; i < buckets; i++) {
    const start = i * step;
    const end = Math.min(channelData.length, start + step);
    let max = 0;
    const stride = Math.max(1, Math.floor(step / 32));
    for (let j = start; j < end; j += stride) {
      const val = Math.abs(channelData[j]);
      if (val > max) max = val;
    }
    if (max > maxPeak) maxPeak = max;
    peaks.push(max);
  }

  return peaks.map((p) => Math.max(0.06, Math.min(1, p / maxPeak)));
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === 'hash') {
      const hash = await computeSha256Hex(msg.buffer);
      self.postMessage({ id: msg.id, ok: true, result: hash });
    } else if (msg.type === 'peaks') {
      const peaks = extractPeaks(msg.channelData, msg.buckets);
      self.postMessage({ id: msg.id, ok: true, result: peaks });
    }
  } catch (err) {
    self.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : 'Worker processing failed',
    });
  }
};
