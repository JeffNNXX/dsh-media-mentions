import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { audioTool } from '../src/read-audio.js';
import { selectWav } from '../src/wav.js';

const label = '工作区录音 1.wav';
const cwd = path.resolve('test-assets');
const route = { provider: 'openai-codex', model: 'gpt-6.3-astra' };
const other = { ...route, model: 'gpt-6.2-sol' };
function chunk(tag, bytes) {
  const b = Buffer.alloc(8 + bytes.length + (bytes.length & 1));
  b.write(tag); b.writeUInt32LE(bytes.length, 4); bytes.copy(b, 8);
  return b;
}
function wave({ n = 8000, rate = 8000, channels = 1, bits = 16, floating = false, ext = false, extra = [] } = {}) {
  const align = channels * bits / 8;
  const fmt = Buffer.alloc(ext ? 40 : 16);
  fmt.writeUInt16LE(ext ? 65534 : floating ? 3 : 1);
  fmt.writeUInt16LE(channels, 2); fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE(rate * align, 8); fmt.writeUInt16LE(align, 12); fmt.writeUInt16LE(bits, 14);
  if (ext) {
    fmt.writeUInt16LE(22, 16); fmt.writeUInt16LE(bits, 18); fmt.writeUInt32LE(floating ? 3 : 1, 24);
    Buffer.from('00001000800000aa00389b71', 'hex').copy(fmt, 28);
  }
  const data = Buffer.alloc(n * align);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const b = Buffer.concat([Buffer.from('RIFF....WAVE'), ...extra, chunk('fmt ', fmt), chunk('data', data)]);
  b.writeUInt32LE(b.length - 8, 4);
  return b;
}
function source(data) {
  return { size: data.length, read: async (start, n) => data.subarray(start, start + n) };
}
function fixture(bytes = wave()) {
  const saved = [], contexts = [], reads = [], abort = new AbortController();
  const info = { type: 'file', size: bytes.length, version: 'v1' };
  const fs = {
    resolve: async name => name, contains: (parent, child) => child.startsWith(parent + path.sep),
    processPath: name => name, lstat: async () => info, stat: async () => ({ ...info }),
    async readByteRange(target, { offset, length }, signal) {
      assert.equal(signal, abort.signal);
      reads.push({ target, offset, length });
      return bytes.subarray(offset, offset + length);
    },
  };
  const ctx = {
    fs, workingDirectory: { get: () => cwd, host: () => undefined },
    attachments: { async saveFile(record) {
      saved.push(record); return { name: record.name, bytes: record.data.length, attachmentId: 'sha256:' + 'a'.repeat(64) };
    } },
  };
  const exec = {
    agent: { session: { requestHeader: () => ({ config: route }) }, model: { current: () => route } },
    signal: abort.signal, deferContext: message => contexts.push(message),
  };
  const tool = audioTool(ctx, msg => ({ ...msg, role: 'user' }));
  return { ctx, saved, contexts, reads, info, abort, exec, tool, run: (args = {}) => tool.execute({ path: label, ...args }, exec) };
}

test('read_audio queues an immutable file reference, not text, bytes or a forged human prompt', async () => {
  const original = wave();
  const t = fixture(original);
  const summary = await t.run();
  assert.equal(t.tool.name, 'read_audio');
  assert.equal(t.contexts.length, 1);
  const [msg] = t.contexts;
  assert.equal(msg.role, 'user'); assert.equal(msg.source.kind, 'read-audio');
  assert.equal(msg.content.length, 1); assert.equal(msg.content[0].type, 'file');
  assert.equal(msg.content[0].attachment.bytes, original.length);
  assert.deepEqual(t.saved[0].data, original);
  assert.match(t.saved[0].name, /\.wav$/);
  assert(!summary.includes(cwd)); assert(summary.length < 400);
  assert(!JSON.stringify(msg).includes('base64'));
});

test('fractional seconds, interleaved channels and adjacent sample boundaries', async () => {
  const bytes = wave({ channels: 2, bits: 24 });
  const t = fixture(bytes);
  await t.run({ path: path.join(cwd, label), start: 0.1234, end: 0.7654 });
  await t.run({ start: 0.7654 });
  const joined = Buffer.concat(t.saved.map(s => s.data.subarray(44)));
  assert.deepEqual(joined, bytes.subarray(44 + 6 * Math.round(0.1234 * 8000)));
  assert.equal(t.contexts.length, 2); assert.notEqual(t.saved[0].name, t.saved[1].name);
  assert.equal(t.saved[0].data.readUInt32LE(4), t.saved[0].data.length - 8);
});

test('a 60–75s slice reads only relevant frames, even from a large source', async () => {
  const bytes = wave({ rate: 48000, channels: 2, n: 1 });
  const size = 48000 * 4 * 2000;
  bytes.writeUInt32LE(size + 36, 4); bytes.writeUInt32LE(size, 40);
  const reads = [];
  const src = { size: size + 44, async read(p, n) {
    if (p < 44) return bytes.subarray(p, p + n);
    reads.push({ p, n }); return Buffer.alloc(n);
  } };
  await assert.rejects(selectWav(src, {}, 50 * 1024 ** 2), /shorter/);
  assert.equal(reads.length, 0);
  const clip = await selectWav(src, { start: 60, end: 75 }, 50 * 1024 ** 2);
  assert.equal(clip.data.length, 44 + 15 * 48000 * 4);
  assert.equal(clip.duration, 2000); assert.equal(clip.start, 60); assert.equal(clip.end, 75);
  assert.equal(reads[0].p, 44 + 60 * 48000 * 4);
  assert.equal(reads.at(-1).p + reads.at(-1).n, 44 + 75 * 48000 * 4);
  assert(reads.every(x => x.n <= 1024 ** 2));
});

test('strips unrelated RIFF metadata, pads odd chunks and preserves extensible float', async () => {
  const extra = [chunk('LIST', Buffer.from('private')), chunk('JUNK', Buffer.alloc(5))];
  const clip = await selectWav(source(wave({ extra, bits: 8 })), { end: 3 / 8000 }, 100);
  assert.equal(clip.data.length, 48); assert.equal(clip.data.readUInt32LE(40), 3);
  assert.equal(clip.data.at(-1), 0); assert(!clip.data.includes('private'));
  const f = await selectWav(source(wave({ extra, ext: true, bits: 32, floating: true })), { start: 0.5, end: 2 }, 50000);
  assert.equal(f.end, 1); assert.equal(f.data.readUInt16LE(20), 65534);
  assert.equal(f.data.readUInt32LE(f.data.indexOf('fact') + 8), 4000);
  assert(!f.data.includes('private'));
  assert.deepEqual((await selectWav(source(f.data), {}, 50000)).data, f.data);
});

test('bad times, out-of-range selections and malformed WAV never queue a whole recording', async () => {
  for (const args of [{ start: -1 }, { end: 0 }, { start: 0.6, end: 0.2 }, { start: 1 }, { end: NaN }, { end: Infinity }, { end: 0.000001 }]) {
    const t = fixture(); await assert.rejects(t.run(args)); assert.deepEqual(t.saved, []); assert.deepEqual(t.contexts, []);
  }
  for (const b of [Buffer.from('not sound'), wave().subarray(0, 45), wave({ extra: [chunk('data', Buffer.alloc(6))] }),
    wave({ bits: 40 }), wave({ n: 0 }), wave({ extra: Array(256).fill(chunk('abcd', Buffer.alloc(0))) })]) {
    const t = fixture(b); await assert.rejects(t.run(), /WAV/); assert.equal(t.saved.length, 0);
  }
});

test('denies unrelated paths, unsupported models, remote hosts and stale files', async () => {
  for (const file of ['../a.wav', '.git/a.wav', path.resolve('other', 'a.wav'), 'a.wav:ads.wav', '\\\\net\\a.wav', 'https://invalid/a.wav', 'a\0.wav', 'dir/', 'a.txt']) {
    const t = fixture(); await assert.rejects(t.run({ path: file })); assert.equal(t.reads.length, 0);
  }
  for (const breakIt of [
    t => { t.exec.agent.session.requestHeader = () => ({ config: other }); },
    t => { t.exec.agent.model.current = () => other; },
    t => { t.exec.host = { id: 'remote' }; },
    t => { t.ctx.workingDirectory.host = () => ({ id: 'other' }); },
    t => { t.ctx.fs.lstat = async () => ({ type: 'symlink' }); },
    t => { t.ctx.fs.contains = () => false; },
    t => { t.ctx.fs.processPath = () => path.resolve('unrelated.wav'); },
    t => t.abort.abort(),
  ]) {
    const t = fixture(); breakIt(t); await assert.rejects(t.run());
    assert.equal(t.reads.length, 0); assert.deepEqual(t.contexts, []);
  }
  const t = fixture(); let version = 0;
  t.ctx.fs.stat = async () => ({ ...t.info, version: `revision-${++version}` });
  await assert.rejects(t.run(), /changed/); assert.deepEqual(t.saved, []);
});

test('cancellation, model switches and failed storage do not defer any file', async () => {
  for (const change of [t => t.abort.abort(), t => { t.exec.agent.model.current = () => other; }, () => { throw Error('offline'); }]) {
    const t = fixture(); const save = t.ctx.attachments.saveFile;
    t.ctx.attachments.saveFile = async r => { const ref = await save(r); change(t); return ref; };
    await assert.rejects(t.run()); assert.deepEqual(t.contexts, []);
  }
});

test('missing FFmpeg never sends an unparsed container or ignores ranges', async () => {
  for (const name of ['voice.m4a', 'voice.ogg', 'voice.opus', 'voice.flac', 'voice.aac', 'voice.webm']) {
    const t = fixture(); await assert.rejects(t.run({ path: name, end: 0.2 }), /require/);
    assert.equal(t.reads.length, 0); await assert.rejects(t.run({ path: name }), /requires FFmpeg/);
    assert.deepEqual(t.contexts, []);
  }
});

test('oversize WAV gives an actionable shorter range even for sources larger than the FFmpeg input cap', async () => {
  const b = wave({ n: 1, rate: 48000, channels: 2 });
  for (const size of [192000 * 600, 192000 * 6000]) {
    b.writeUInt32LE(size + 36, 4); b.writeUInt32LE(size, 40);
    const t = fixture(b); t.info.size = size + 44;
    await assert.rejects(t.run({ start: 0, end: 300 }), /273\.06 seconds/);
    assert.equal(t.contexts.length, 0);
    assert(t.reads.every(({ offset }) => offset < 44));
  }
});
