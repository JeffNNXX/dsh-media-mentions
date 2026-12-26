import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import path from 'node:path';
import { canDecode, decodeAudio } from '../src/ffmpeg.js';

// Use stream fixtures so tests never need to download binaries or use a shell.
function fixture({ exitCode = 0, bytes = 192000 } = {}) {
  const signal = new AbortController().signal;
  const source = { size: 32, read: async (start, n) => Buffer.alloc(n, 7) };
  const calls = [];
  let received = 0;
  const decoder = {
    binary: path.resolve('trusted-bin/ffmpeg'),
    host: { spawn(request) {
      calls.push(request);
      return {
        stdin: new Writable({ write(chunk, _encoding, callback) { received += chunk.length; callback(); } }),
        stdout: Readable.from([Buffer.alloc(bytes)]),
        done: Promise.resolve({ exitCode }), terminate() {},
      };
    } },
  };
  return { decoder, source, signal, calls, received: () => received };
}

test('FFmpeg only receives fixed flags and bytes, never workspace paths or network protocols', async () => {
  for (const ext of ['.flac', '.mp3', '.m4a', '.aac', '.opus', '.ogg', '.webm', '.aiff']) {
    const t = fixture();
    const result = await decodeAudio(t.decoder, t.source, ext, { path: 'secret.mp3', start: 0.25, end: 1.25 }, t.signal);
    const [{ argv, cwd, stdio, env }] = t.calls;
    assert.equal(cwd, path.dirname(t.decoder.binary));
    assert.equal(stdio.stdin, 'pipe'); assert.equal(stdio.stdout, 'pipe'); assert.equal(env.FFREPORT, undefined);
    assert.equal(t.received(), 32);
    assert.equal(argv[argv.indexOf('-protocol_whitelist') + 1], ext === '.m4a' ? 'pipe,cache' : 'pipe');
    assert(argv.includes('-nostdin')); assert(!argv.join(' ').includes('secret'));
    assert.equal(argv[argv.indexOf('-ss') + 1], '0.250000');
    assert.equal(argv[argv.indexOf('-t') + 1], '1.000000');
    assert.equal(result.extension, '.wav'); assert.equal(result.data.length, 192044);
    assert.equal(result.data.readUInt32LE(40), 192000);
    assert.equal(result.end, 1.25); assert.equal(result.start, 0.25);
  }
});

test('open-ended and long requests use bounded MP3 encoding', async () => {
  for (const args of [{}, { start: 2, end: 135 }]) {
    const t = fixture({ bytes: 20000 });
    const clip = await decodeAudio(t.decoder, t.source, '.mp3', args, t.signal);
    assert.equal(clip.extension, '.mp3'); assert.equal(clip.approximate, true);
    assert.equal(clip.end - clip.start, 1);
    const [{ argv }] = t.calls;
    assert(argv.includes('160k')); assert(argv.includes('libmp3lame'));
    assert.equal(argv[argv.indexOf('-t') + 1], args.end ? '133.000000' : '1201.000000');
  }
});

test('refuse oversized inputs, unsupported containers and excessive ranges before spawning', async () => {
  const t = fixture();
  assert.equal(canDecode('.m3u8'), false);
  await assert.rejects(decodeAudio(t.decoder, t.source, '.m3u8', {}, t.signal), /supported/);
  await assert.rejects(decodeAudio(t.decoder, t.source, '.flac', { end: 1300 }, t.signal), /20 minutes/);
  await assert.rejects(decodeAudio(t.decoder, { size: 513 * 1024 ** 2 }, '.ogg', {}, t.signal), /512 MiB/);
  await assert.rejects(decodeAudio(t.decoder, t.source, '.flac', {}, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(t.calls, []);
});

test('a nonzero exit, incomplete PCM or empty output is never passed to the model', async () => {
  for (const options of [{ exitCode: 1 }, { bytes: 0 }, { bytes: 5 }]) {
    const t = fixture(options);
    await assert.rejects(decodeAudio(t.decoder, t.source, '.flac', { end: 1 }, t.signal), /could not decode|no audio|incomplete/);
  }
});
