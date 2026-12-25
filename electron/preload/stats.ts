import { updateHud } from './hud';
import { noteStats } from './gaming';

const pcLastTime: Record<number, number> = {};
const pcPrevBytes: Record<number, number> = {};
const pcLatest: Record<number, any> = {};
const pcDiagCount: Record<number, number> = {};

export function parseAndSendStats(statsList: any[], pcId: number = 0) {
  const currentTime = Date.now();
  const timeDelta = pcLastTime[pcId] ? (currentTime - pcLastTime[pcId]) / 1000 : 0;
  pcLastTime[pcId] = currentTime;

  // Diagnostic: log the report types of the first few ticks for each connection
  if ((pcDiagCount[pcId] = (pcDiagCount[pcId] || 0) + 1) <= 3) {
    const types: Record<string, number> = {};
    statsList.forEach((r: any) => { const k = r.type + (r.kind ? ':' + r.kind : ''); types[k] = (types[k] || 0) + 1; });
    console.log('JioCloudPlay: pc', pcId, 'report types', JSON.stringify(types));
  }

  let rtt: number | null = null;
  let jitter: number | null = null;
  let packetsLost: number | null = null;
  let packetLossRate: number | null = null;
  let bitrate: number | null = null;
  let fps: number | null = null;
  let resolution = '';
  let codec = '';
  let droppedFrames = 0;
  let decodeTime = 0;
  let decoderType = '';
  let freezeCount = 0;

  statsList.forEach((report: any) => {
    // A. Extract Candidate Pair Stats (RTT, Latency)
    if (report.type === 'candidate-pair' && report.state === 'succeeded') {
      rtt = report.currentRoundTripTime ? report.currentRoundTripTime * 1000 : null; // Convert to ms
    }

    // B. Extract Inbound Video Stats (Bitrate, Jitter, Packets Lost, Codec, Decoders)
    // Support both mediaType (deprecated) and kind (modern Chrome) keys
    if (report.type === 'inbound-rtp' && (report.mediaType === 'video' || report.kind === 'video')) {
      jitter = report.jitter ? report.jitter * 1000 : null; // Convert to ms
      
      const lost = report.packetsLost || 0;
      packetsLost = lost;
      
      const packetsReceived = report.packetsReceived || 0;
      const totalPackets = lost + packetsReceived;
      packetLossRate = totalPackets > 0 ? (lost / totalPackets) * 100 : 0;

      // Bitrate Calculation
      const bytesReceived = report.bytesReceived || 0;
      if (pcPrevBytes[pcId] !== undefined && timeDelta > 0) {
        const bytesDelta = bytesReceived - pcPrevBytes[pcId];
        bitrate = Math.max(0, (bytesDelta * 8) / timeDelta / 1000000); // Mbps
      }
      pcPrevBytes[pcId] = bytesReceived;

      // FPS and Resolution
      fps = report.framesPerSecond || 0;
      if (report.frameWidth && report.frameHeight) {
        resolution = `${report.frameWidth}x${report.frameHeight}`;
      }

      // Decoder Info
      // Chromium reports the decoder name only sometimes; powerEfficientDecoder says whether the
      // GPU decodes it. Show what is actually known instead of guessing "Hardware".
      const impl = report.decoderImplementation as string | undefined;
      const eff = report.powerEfficientDecoder as boolean | undefined;
      decoderType = impl
        ? impl + (eff === true ? ', GPU' : eff === false ? ', CPU' : '')
        : eff === true ? 'GPU' : eff === false ? 'CPU (software)' : 'unknown';
      decodeTime = report.totalDecodeTime ? (report.totalDecodeTime / (report.framesDecoded || 1)) * 1000 : 0; // ms per frame

      // Dropped Frames
      droppedFrames = report.framesDropped || 0;
      freezeCount = report.freezeCount || 0;

      // Codec lookup
      if (report.codecId) {
        const codecReport = statsList.find((r) => r.id === report.codecId);
        if (codecReport && codecReport.mimeType) {
          codec = codecReport.mimeType.replace('video/', '');
        }
      }
    }
  });

  // If codec is empty, check if we can resolve it from standard codec reports
  if (!codec) {
    statsList.forEach((report: any) => {
      if (report.type === 'codec' && report.mimeType && report.mimeType.startsWith('video/')) {
        codec = report.mimeType.replace('video/', '');
      }
    });
  }

  // Several peer connections can exist (video, audio, data). Keep each one's latest result
  // and merge, so a connection without video stats cannot blank the fields of the video one.
  pcLatest[pcId] = { rtt, jitter, packetsLost, packetLossRate, bitrate, fps, resolution, codec, droppedFrames, decodeTime, decoderType, freezeCount };
  const all = Object.values(pcLatest);
  const pick = (k: string): any => {
    for (const v of all) { if (v[k] !== null && v[k] !== undefined && v[k] !== '') return v[k]; }
    return null;
  };
  const merged = {
    rtt: pick('rtt'),
    jitter: pick('jitter'),
    packetsLost: pick('packetsLost'),
    packetLossRate: pick('packetLossRate'),
    bitrate: pick('bitrate'),
    fps: pick('fps'),
    resolution: pick('resolution') || '',
    codec: pick('codec') || '',
    droppedFrames: Math.max(0, ...all.map((v) => v.droppedFrames || 0)),
    decodeTime: pick('decodeTime') || 0,
    decoderType: pick('decoderType') || '',
    freezeCount: Math.max(0, ...all.map((v) => v.freezeCount || 0)),
  };

  updateHud(merged);
  noteStats();
}
