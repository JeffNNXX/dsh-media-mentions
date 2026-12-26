// Layer III bit rates in kb/s. Free format (index 0) has no bounded frame size here.
const MPEG1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATES = [44100, 48000, 32000];

function marker(data, at, text) {
  return data[at] === text.charCodeAt(0) && data.toString('latin1', at, at + text.length) === text;
}

function skipId3(data, at) {
  if (!marker(data, at, 'ID3')) return at;
  const version = data[at + 3], flags = data[at + 5];
  if (at + 10 > data.length || version < 2 || version > 4 || data[at + 4] === 255 || (flags & (255 >> version))) {
    throw new Error('Invalid or unsupported MP3 ID3v2 header.');
  }
  let size = 0;
  for (let i = at + 6; i < at + 10; i++) {
    if (data[i] > 127) throw new Error('Invalid MP3 ID3v2 tag size.');
    size = size * 128 + data[i];
  }
  const next = at + 10 + size;
  if (next > data.length) throw new Error('Truncated MP3 ID3v2 tag.');
  if (!(flags & 0x10)) return next;
  if (!marker(data, next, '3DI') || !data.subarray(at + 3, at + 10).equals(data.subarray(next + 3, next + 10))) {
    throw new Error('Invalid MP3 ID3v2 footer.');
  }
  return next + 10;
}

function readFrame(data, at, limit) {
  if (at + 4 > limit) throw new Error('Truncated MP3 frame header.');
  const format = data[at + 1], rate = data[at + 2], mode = data[at + 3];
  const version = (format >> 3) & 3, mpeg1 = version === 3;
  const kbps = (mpeg1 ? MPEG1 : MPEG2)[rate >> 4];
  const hz = RATES[(rate >> 2) & 3] / (mpeg1 ? 1 : version === 2 ? 2 : 4);
  const channels = (mode >> 6) === 3 ? 1 : 2;
  if ((format & 0xe6) !== 0xe2 || version === 1 || !kbps || !hz || (mode & 3) === 2) {
    throw new Error('Invalid or unsupported MPEG Layer III frame header.');
  }
  const next = at + Math.floor((mpeg1 ? 144000 : 72000) * kbps / hz) + ((rate >> 1) & 1);
  const crc = format & 1 ? 0 : 2;
  const side = mpeg1 ? (channels === 1 ? 17 : 32) : (channels === 1 ? 9 : 17);
  const sideAt = at + 4 + crc, main = sideAt + side;
  if (next > limit || main > next) throw new Error('Truncated MP3 audio frame.');

  // Some encoders use the unprotected offset even with CRC. Never reuse a
  // seek table or trust its frame count, duration or encoder-specific fields.
  for (let p = at + 4; p <= sideAt; p += 2) {
    if ((p + side + 4 <= next && (marker(data, p + side, 'Xing') || marker(data, p + side, 'Info'))) ||
        (p + 36 <= next && marker(data, p + 32, 'VBRI'))) return { next, hz, channels, index: true };
  }

  // Each granule/channel record starts with part2_3_length (12 bits) and
  // big_values (9 bits). main_data_begin points back into earlier payloads.
  const back = mpeg1 ? data.readUInt16BE(sideAt) >>> 7 : data[sideAt];
  const stride = mpeg1 ? 59 : 63;
  const records = channels * (mpeg1 ? 2 : 1);
  let bits = 0;
  for (let bit = side * 8 - records * stride; bit < side * 8; bit += stride) {
    const fields = data.readUInt32BE(sideAt + (bit >> 3)) >>> (11 - (bit & 7));
    if ((fields & 511) > 288) throw new Error('Invalid MP3 spectral pair count.');
    bits += (fields >>> 9) & 4095;
  }
  return { next, hz, channels, samples: mpeg1 ? 1152 : 576, main, back, bits };
}

// Revisit just the selected frames. Leave ancillary bytes and data belonging
// to later, unselected frames zeroed. A 9-bit back-pointer needs at most 511
// previous payload offsets, even when spanning several small frames.
function copyAudio(data, from, to) {
  const audio = Buffer.alloc(to - from);
  const reservoir = new Uint32Array(512);
  let payload = 0;
  for (let at = from; at < to;) {
    const { next, main, back, bits } = readFrame(data, at, to);
    data.copy(audio, at - from, at, main);
    const left = payload - back, right = left + Math.ceil(bits / 8);
    for (let i = Math.max(0, left); i < right; i++) {
      const src = i < payload ? reservoir[i & 511] : main + i - payload;
      audio[src - from] = data[src];
      if (i === right - 1 && (bits & 7)) audio[src - from] &= 255 << (8 - (bits & 7));
    }
    for (let i = main; i < next; i++) reservoir[payload++ & 511] = i;
    at = next;
  }
  return audio;
}

// Validate the entire bounded input even for a short selection. No resync scans:
// only consecutive complete frames, bracketed by recognized tags, are accepted.
export function selectMp3(data, { start = 0, end } = {}) {
  if (!Buffer.isBuffer(data)) throw new TypeError('MP3 input must be a Buffer.');
  if (!Number.isFinite(start) || start < 0 || (end !== undefined && (!Number.isFinite(end) || end <= start))) {
    throw new RangeError('Invalid MP3 time range: expected finite seconds with 0 <= start < end.');
  }
  // A truncated frame must not consume a trailing ID3v1 tag as audio.
  const limit = marker(data, data.length - 128, 'TAG') ? data.length - 128 : data.length;
  const first = skipId3(data, 0);
  let at = first, sampleRate, channels, from, to, actualStart, actualEnd;
  let samples = 0, frames = 0, spare = 511; // A prior cut may start with a partial reservoir.
  while (at < limit && data[at] === 255) {
    const frame = readFrame(data, at, limit);
    sampleRate ??= frame.hz;
    channels ??= frame.channels;
    if (sampleRate !== frame.hz || channels !== frame.channels) throw new Error('Inconsistent MP3 sample rate or channel count.');
    if (frame.index) {
      if (at !== first) throw new Error('Unexpected MP3 seek header inside the audio stream.');
    } else {
      const remaining = frame.back + frame.next - frame.main - Math.ceil(frame.bits / 8);
      if (frame.back > spare || remaining < 0) throw new Error('Invalid MP3 frame data length or bit reservoir.');
      spare = remaining;
      const left = samples / sampleRate;
      samples += frame.samples;
      frames++;
      const right = samples / sampleRate;
      if (right > start && (end === undefined || left < end)) {
        from ??= at;
        actualStart ??= left;
        to = frame.next;
        actualEnd = right;
      }
    }
    at = frame.next;
  }
  at = skipId3(data, at);
  if (at !== limit || frames < 2) throw new Error('Expected at least two consecutive MP3 audio frames and no extra data.');
  const duration = samples / sampleRate;
  if (start >= duration || end > duration) throw new RangeError(`MP3 time range exceeds the source duration (${duration} seconds).`);

  // Copy only overlapping frames, never pre-roll or tag blocks. A decoder may
  // mute the first samples due to reservoir dependencies; no gapless trimming.
  return { data: copyAudio(data, from, to), start: actualStart, end: actualEnd, duration, sampleRate, channels };
}
