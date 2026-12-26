// A WAV range reader, not an audio decoder. Walk chunk headers, then fetch
// exactly the selected frames; do not forward LIST, artwork or other payloads.
const fail = message => { throw new Error(`WAV: ${message}`); };

function parseFormat(buf, size) {
  if (size < 16) fail('short fmt chunk');
  let format = buf.readUInt16LE(0);
  const channels = buf.readUInt16LE(2);
  const sampleRate = buf.readUInt32LE(4);
  const align = buf.readUInt16LE(12);
  const bits = buf.readUInt16LE(14);
  if (format === 0xfffe) {
    if (size < 40 || buf.readUInt16LE(16) < 22 || buf.readUInt16LE(18) > bits ||
        buf.subarray(28, 40).toString('hex') !== '00001000800000aa00389b71') fail('invalid extensible format');
    format = buf.readUInt32LE(24);
  }
  if (!(format === 1 && [8, 16, 24, 32].includes(bits)) && !(format === 3 && [32, 64].includes(bits))) {
    fail('use uncompressed PCM or IEEE float audio');
  }
  if (channels < 1 || channels > 32 || sampleRate < 1000 || sampleRate > 768000 ||
      align !== channels * bits / 8 || buf.readUInt32LE(8) !== sampleRate * align) fail('inconsistent audio format');
  // Extensible multichannel files need their original speaker mask and valid
  // bit count. Keep just this standardized prefix, not vendor extensions.
  const fmt = Buffer.from(buf.subarray(0, buf.readUInt16LE(0) === 0xfffe ? 40 : 16));
  if (fmt.length === 40) fmt.writeUInt16LE(22, 16);
  return { fmt, align, channels, sampleRate, floating: format === 3 };
}

async function layout(source) {
  if (source.size < 44) fail('file too short');
  const header = await source.read(0, 12);
  if (header.toString('latin1', 0, 4) !== 'RIFF' || header.toString('latin1', 8, 12) !== 'WAVE') {
    fail('expected a RIFF/WAVE header');
  }
  const limit = header.readUInt32LE(4) + 8;
  if (limit > source.size) fail('truncated RIFF data');
  let fmt, payload;
  let cursor = 12;
  for (let count = 0; cursor < limit; count++) {
    if (count >= 256 || limit - cursor < 8) fail('invalid or excessive chunks');
    const chunk = await source.read(cursor, 8);
    const kind = chunk.toString('latin1', 0, 4);
    const length = chunk.readUInt32LE(4);
    cursor += 8;
    if (cursor + length > limit) fail('truncated chunk');
    if (kind === 'fmt ') {
      if (fmt || length < 16) fail('invalid fmt chunk');
      fmt = parseFormat(await source.read(cursor, Math.min(length, 40)), length);
    } else if (kind === 'data') {
      if (payload || !length) fail('expected one non-empty data chunk');
      payload = { offset: cursor, length };
    }
    cursor += length + (length & 1);
  }
  if (!fmt || !payload || payload.length % fmt.align) fail('missing format or incomplete frames');
  return { ...fmt, ...payload };
}

function waveHeader(fmt, frames, byteLength, floating) {
  const header = Buffer.alloc(28 + fmt.length + (floating ? 12 : 0));
  header.write('RIFF');
  header.writeUInt32LE(header.length + byteLength + (byteLength & 1) - 8, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(fmt.length, 16);
  fmt.copy(header, 20);
  if (floating) {
    header.write('fact', 20 + fmt.length);
    header.writeUInt32LE(4, 24 + fmt.length);
    header.writeUInt32LE(frames, 28 + fmt.length);
  }
  header.write('data', header.length - 8);
  header.writeUInt32LE(byteLength, header.length - 4);
  return header;
}

export async function selectWav(source, { start = 0, end }, budget) {
  const { fmt, align, channels, sampleRate, floating, offset, length } = await layout(source);
  const frames = length / align;
  const duration = frames / sampleRate;
  // Pick the nearest frame boundary. Adjacent requests share a boundary,
  // with no gap, resampling, channel conversion or repeated frame.
  const from = Math.round(start * sampleRate);
  const to = end === undefined ? frames : Math.round(Math.min(duration, end) * sampleRate);
  if (from >= frames) fail(`start is outside the recording (${duration.toFixed(4)} s)`);
  if (to <= from) fail('the selected interval contains no samples');
  const size = (to - from) * align;
  const bytes = 28 + fmt.length + (floating ? 12 : 0) + size + (size & 1);
  if (bytes > budget) {
    const max = Math.floor((budget - 96) / align / sampleRate * 100) / 100;
    const error = new Error(`WAV: select a shorter interval (up to ${Math.min(1200, max)} seconds at this sample rate).`);
    error.code = 'WAV_TOO_LARGE';
    throw error;
  }
  const header = waveHeader(fmt, to - from, size, floating);
  const data = Buffer.alloc(bytes);
  header.copy(data);
  for (let index = 0; index < size;) {
    const n = Math.min(1024 * 1024, size - index);
    (await source.read(offset + from * align + index, n)).copy(data, header.length + index);
    index += n;
  }
  return { data, start: from / sampleRate, end: to / sampleRate, duration, sampleRate, channels };
}

// FFmpeg stdout is not seekable. Wrap the finished PCM in a WAV with exact
// lengths rather than forwarding a streaming header with unknown sizes.
export function stereoWav(pcm) {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1); fmt.writeUInt16LE(2, 2);
  fmt.writeUInt32LE(48000, 4); fmt.writeUInt32LE(192000, 8);
  fmt.writeUInt16LE(4, 12); fmt.writeUInt16LE(16, 14);
  if (pcm.length % 4 !== 0) fail('incomplete decoder output');
  return Buffer.concat([waveHeader(fmt, pcm.length / 4, pcm.length, false), pcm]);
}
