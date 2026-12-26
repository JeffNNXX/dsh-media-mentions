import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { stereoWav } from './wav.js';

const demuxers = new Map([
  ['.wav', 'wav'], ['.mp3', 'mp3'], ['.flac', 'flac'], ['.aac', 'aac'], ['.m4a', 'mov'],
  ['.ogg', 'ogg'], ['.opus', 'ogg'], ['.webm', 'matroska'], ['.aif', 'aiff'], ['.aiff', 'aiff'],
]);
export const canDecode = extension => demuxers.has(extension);
const MIB = 1024 ** 2;
export const MAX_DECODE_INPUT = 512 * MIB;
const maxSeconds = 1200;

// There is deliberately no model-provided binary, command, URL or filter.
// A desktop started before a WinGet install may still have its old PATH.
async function* candidates() {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA && path.isAbsolute(process.env.LOCALAPPDATA)) {
    const base = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet');
    yield path.join(base, 'Links', 'ffmpeg.exe');
    const root = path.join(base, 'Packages', 'Gyan.FFmpeg.Essentials_Microsoft.Winget.Source_8wekyb3d8bbwe');
    const versions = await readdir(root).catch(() => []);
    for (const v of versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
      if (/^ffmpeg-[0-9.]+-essentials_build$/.test(v)) yield path.join(root, v, 'bin', 'ffmpeg.exe');
    }
  }
  yield process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

export async function decoderFor(ctx, cwd, signal) {
  const host = ctx.get?.('subprocess');
  if (!host) return;
  for await (const command of candidates()) {
    signal.throwIfAborted();
    try {
      const located = await host.resolveExecutable(command, undefined, signal);
      const binary = await realpath(located);
      const relative = path.relative(cwd, binary);
      if (!path.isAbsolute(binary) || /^[\\/]{2}/.test(binary) ||
          (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep))) continue;
      if (process.platform === 'win32' && path.extname(binary).toLowerCase() !== '.exe') continue;
      return { host, binary };
    } catch { signal.throwIfAborted(); }
  }
}

export async function decodeAudio(decoder, source, ext, { start = 0, end }, caller) {
  const demux = demuxers.get(ext);
  if (!demux || source.size > MAX_DECODE_INPUT) throw new Error('FFmpeg input must be a supported file up to 512 MiB.');
  if (start > 86400 || (end !== undefined && (end - start > maxSeconds || end - start < 1 / 48000))) {
    throw new Error('Choose a nonempty clip up to 20 minutes, starting within the first 24 hours.');
  }
  // Keep short clips lossless after decoding. Bound long requests by both
  // runtime and bytes; the extra second detects overlong, unbounded inputs.
  const pcm = end !== undefined && end - start <= 120;
  const duration = end === undefined ? maxSeconds + 1 : end - start;
  const mov = demux === 'mov';
  const argv = [decoder.binary, '-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror',
    '-max_alloc', '67108864', '-threads', '1', '-protocol_whitelist', mov ? 'pipe,cache' : 'pipe',
    '-f', demux, ...(mov ? ['-enable_drefs', '0', '-use_absolute_path', '0', '-read_ahead_limit', '-1'] : []),
    '-i', mov ? 'cache:pipe:0' : 'pipe:0', '-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1',
    '-ss', start.toFixed(6), '-t', duration.toFixed(6), '-threads', '1', '-ar', '48000', '-ac', '2',
    ...(pcm ? ['-c:a', 'pcm_s16le', '-f', 's16le'] :
      ['-c:a', 'libmp3lame', '-b:a', '160k', '-write_xing', '0', '-id3v2_version', '0', '-f', 'mp3']),
    'pipe:1'];
  const signal = AbortSignal.any([caller, AbortSignal.timeout(24000)]);
  signal.throwIfAborted();
  const handle = decoder.host.spawn({
    argv, cwd: path.dirname(decoder.binary), signal, graceMs: 500, env: { FFREPORT: undefined },
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 4096 } },
  });
  const chunks = [];
  let size = 0;
  async function* input() {
    for (let i = 0; i < source.size; i += MIB) {
      signal.throwIfAborted();
      yield await source.read(i, Math.min(MIB, source.size - i));
    }
  }
  // Finishing a requested range may close stdin before all source bytes are
  // consumed. Only tolerate that when the decoder itself exits successfully.
  const write = pipeline(input(), handle.stdin, { signal }).catch(error => {
    if (error.code === 'EOF' && error.syscall === 'write') return; // Windows pipe
    if (!['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET'].includes(error.code)) throw error;
  });
  const read = (async () => {
    for await (const chunk of handle.stdout) {
      size += chunk.byteLength;
      if (size > 26 * MIB) throw new Error('Audio exceeded the decode budget; select a shorter interval.');
      chunks.push(chunk);
    }
  })();
  const pending = [handle.done, read, write];
  try {
    const [outcome] = await Promise.all(pending);
    signal.throwIfAborted();
    if (outcome.exitCode !== 0) throw new Error('FFmpeg could not decode this audio stream; check the file and format.');
    if (!size) throw new Error('The interval contains no audio. Check start and end.');
  } catch (error) {
    handle.terminate();
    await Promise.allSettled(pending);
    if (caller.aborted) caller.throwIfAborted();
    if (signal.aborted) throw new Error('FFmpeg timed out. Request a shorter or earlier interval.');
    throw error;
  }
  const bytes = Buffer.concat(chunks, size);
  // 160 kbps CBR without Xing or ID3: 20,000 bytes/sec plus encoder padding.
  const seconds = pcm ? size / 192000 : size / 20000;
  if (seconds > maxSeconds + 0.1) throw new Error('Audio exceeds 20 minutes. Use start and end to select a shorter interval.');
  const actualEnd = Math.min(end ?? Infinity, start + seconds);
  return {
    data: pcm ? stereoWav(bytes) : bytes, extension: pcm ? '.wav' : '.mp3',
    start, end: actualEnd, sampleRate: 48000, channels: 2, approximate: !pcm,
  };
}
