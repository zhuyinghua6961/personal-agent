export const maxASRAudio = 8 * 1024 * 1024;
const maxSeconds = 120;
const wavRates = new Set([8000, 16000, 22050, 24000, 32000, 44100, 48000]);

function wavSeconds(audio: Buffer) {
  if (audio.length < 44 || audio.readUInt32LE(4) !== audio.length - 8 || audio.toString('latin1', 8, 12) !== 'WAVE') return;
  let sampleRate = 0;
  let blockAlign = 0;
  let samples = 0;
  for (let offset = 12; offset < audio.length;) {
    if (offset + 8 > audio.length) return;
    const id = audio.toString('latin1', offset, offset + 4);
    const size = audio.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size % 2);
    if (offset > audio.length) return;
    if (id === 'fmt ') {
      if (size < 16 || sampleRate || audio.readUInt16LE(start) !== 1) return;
      const channels = audio.readUInt16LE(start + 2);
      sampleRate = audio.readUInt32LE(start + 4);
      blockAlign = audio.readUInt16LE(start + 12);
      if (channels < 1 || channels > 2 || !wavRates.has(sampleRate) || blockAlign !== channels * 2 ||
          audio.readUInt32LE(start + 8) !== sampleRate * blockAlign || audio.readUInt16LE(start + 14) !== 16) return;
    }
    if (id === 'data') {
      if (!blockAlign || samples || !size || size % blockAlign) return;
      samples = size / blockAlign;
    }
  }
  if (samples) return samples / sampleRate;
}

const oggCRCTable = Array.from({ length: 256 }, (_, value) => {
  let crc = value << 24;
  for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ ((crc & 0x80000000) ? 0x04c11db7 : 0);
  return crc;
});

function validOggCRC(page: Buffer) {
  let crc = 0;
  for (let index = 0; index < page.length; index++) {
    const byte = index >= 22 && index < 26 ? 0 : page[index];
    crc = (crc << 8) ^ oggCRCTable[(crc >>> 24) ^ byte];
  }
  return (crc >>> 0) === page.readUInt32LE(22);
}

// Opus packet duration is expressed on Ogg's 48 kHz timeline (RFC 6716 and RFC 7845).
function opusSamples(prefix: number[], length: number) {
  if (!length) return 0;
  const config = prefix[0] >> 3;
  const frameSamples = config >= 16 ? 120 << (config % 4)
    : config >= 12 ? 480 << (config % 2)
      : [480, 960, 1920, 2880][config % 4];
  const code = prefix[0] & 3;
  const frames = code === 0 ? 1 : code === 3 ? prefix[1] & 63 : 2;
  const duration = frames * frameSamples;
  return duration <= 5760 ? duration : 0;
}

function oggSeconds(audio: Buffer) {
  let serial = 0;
  let sequence = 0;
  let packet = 0;
  let packetLength = 0;
  let prefix: number[] = [];
  let preSkip = 0;
  let decoded = 0;
  let previousGranule = 0;
  for (let offset = 0; offset < audio.length; sequence++) {
    if (offset + 27 > audio.length || audio.toString('latin1', offset, offset + 4) !== 'OggS' ||
        audio[offset + 4] !== 0 || audio.readUInt32LE(offset + 18) !== sequence) return;
    const flags = audio[offset + 5];
    const granule = Number(audio.readBigInt64LE(offset + 6));
    const pageSerial = audio.readUInt32LE(offset + 14);
    const headerEnd = offset + 27 + audio[offset + 26];
    if (headerEnd > audio.length || flags > 7 || Boolean(flags & 1) !== (packetLength > 0)) return;
    if (sequence === 0) {
      if (flags !== 2) return;
      serial = pageSerial;
    } else if (serial !== pageSerial || flags & 2) return;
    const previousPacket = packet;
    let data = headerEnd;
    for (let lace = offset + 27; lace < headerEnd; lace++) {
      const size = audio[lace];
      if (data + size > audio.length) return;
      for (let index = 0; index < size && prefix.length < 19; index++) prefix.push(audio[data + index]);
      data += size;
      packetLength += size;
      if (size === 255) continue;
      if (packet === 0) {
        if (packetLength !== 19 || Buffer.from(prefix.slice(0, 8)).toString() !== 'OpusHead' ||
            prefix[8] !== 1 || ![1, 2].includes(prefix[9]) || prefix[18] !== 0) return;
        preSkip = prefix[10] + prefix[11] * 256;
      } else if (packet === 1) {
        if (packetLength < 16 || Buffer.from(prefix.slice(0, 8)).toString() !== 'OpusTags') return;
      } else {
        const samples = opusSamples(prefix, packetLength);
        if (!samples) return;
        decoded += samples;
      }
      packet++;
      packetLength = 0;
      prefix = [];
    }
    if (!validOggCRC(audio.subarray(offset, data))) return;
    offset = data;
    if (sequence === 0 && (packet !== 1 || packetLength)) return;
    if (flags & 4) {
      if (offset !== audio.length || packet <= Math.max(2, previousPacket) || packetLength ||
          granule < previousGranule || granule > decoded || granule <= preSkip) return;
      return (granule - preSkip) / 48000;
    }
    if (packet === previousPacket) {
      if (granule !== -1) return;
    } else {
      if (granule !== decoded) return;
      previousGranule = granule;
    }
  }
}

export function describeASRAudio(audio: Buffer) {
  if (audio.length > maxASRAudio) return { errorCode: 'ASR_FILE_TOO_LARGE' } as const;
  const wav = audio.toString('latin1', 0, 4) === 'RIFF';
  const seconds = wav ? wavSeconds(audio) : oggSeconds(audio);
  if (!seconds) return { errorCode: 'BUILTIN_INVALID_REQUEST' } as const;
  if (seconds > maxSeconds) return { errorCode: 'ASR_DURATION_LIMIT' } as const;
  return wav ? { type: 'audio/wav', name: 'recording.wav' } as const : { type: 'audio/ogg', name: 'recording.ogg' } as const;
}
