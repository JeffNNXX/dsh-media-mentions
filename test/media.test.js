import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mentions, readMedia, supported, validHeader, allowance, MAX_BYTES, workspaceReader } from '../src/media.js';
import { labelFor } from '../src/dock.js';

function draft(...names) {
  let draft = '请检查 ';
  const occurrences = names.map((name, i) => {
    const ref = /\s/.test(name) ? `@"${name}"` : `@${name}`;
    const offset = draft.length;
    draft += ref + ' ';
    return { source: 'reference', occurrenceId: i + 1, appearance: 'file', ref, clipboardText: ref, offset, length: ref.length };
  });
  return { draft, occurrences };
}

test('only selected, valid file chips match, never pasted prose', () => {
  const s = draft('a.mp3');
  for (const patch of [{ invalid: true }, { appearance: 'folder' }, { appearance: 'session' }, { source: 'foreign' }, { offset: 0 }, { ref: '@b.mp3' }]) {
    assert.equal(mentions({ ...s, occurrences: [{ ...s.occurrences[0], ...patch }] }, '/w').size, 0);
  }
  assert.equal(mentions({ draft: 'see @/w/f.wav', occurrences: [] }, '/w').size, 0);
  assert.equal(mentions({ ...s, claim: { name: 'goal' } }, '/w').size, 0);
  assert.equal(mentions({ ...s, draft: '/go ' + s.draft }, '/w').size, 0);
});

test('Desktop paths, UTF-16 chip offsets, case-insensitive formats, spaces and duplicates', () => {
  const list = mentions(draft('C:\\工作区\\声音 1.WAV', '图像😀.JPG', 'C:/工作区/声音 1.WAV', 'doc.md'), 'C:\\工作区');
  assert.deepEqual([...list.keys()], ['C:/工作区/声音 1.WAV', 'C:/工作区/图像😀.JPG']);
  assert.deepEqual([...list.values()][0].ids, [1, 3]);
  assert.equal([...list.values()][1].mime, 'image/jpeg');
  assert.equal([...list.values()][0].reason, null);
});

test('rejects ambiguous, traversal, network, device, stream and URL paths', () => {
  for (const name of ['../bad.wav', 'z/../x.mp3', 'C:secret.mp3', 'C:/name:secret.mp3', 'file:///a.wav', '\\\\server\\share\\a.wav', '//s/a.wav', 'C:/CON.wav', 'https://a/x.jpg', 'C:/dir\\.\\x.wav', 'foo\0.wav', 'a.ogg/', 'b\u202e.wav', '~/sample.mp3']) {
    assert.equal(mentions(draft(name), 'C:/work').size, 0, name);
  }
});

test('workspace prefix collisions and ambiguous containers require explicit selection', () => {
  const refs = [...mentions(draft('/work-2/song.mp3', '/work/song.webm', '/work/.cache/a.jpg', '/work/ok.png'), '/work').values()];
  assert.deepEqual(refs.map(x => x.reason), ['outside', 'container', 'hidden', null]);
});

test('route is a strict provider/model match', () => {
  const selection = { provider: 'openai-codex', model: 'gpt-6.3-astra' };
  assert.equal(supported(selection, 'audio'), true);
  assert.equal(supported({ ...selection, provider: 'other' }, 'audio'), false);
  assert.equal(supported({ ...selection, model: 'gpt-6.2-sol' }, 'audio'), false);
  assert.equal(supported({ ...selection, model: 'gpt-6.2-sol' }, 'image'), true);
});

test('audio and image signature checks reject wrong types', () => {
  for (const [mime, header] of Object.entries({
    'audio/wav': 'RIFF1234WAVE', 'audio/mpeg': 'ID3\x04\x00\x00\x00\x00\x00\x00', 'audio/mp4': '1234ftypM4A ',
    'audio/ogg': 'OggS' + '\0'.repeat(24) + 'OpusHead', 'audio/webm': '\x1a\x45\xdf\xa3webm',
    'image/png': '\x89PNG\r\n\x1a\n', 'image/jpeg': '\xff\xd8\xff', 'image/webp': 'RIFF1234WEBP', 'image/gif': 'GIF89a',
  })) {
    assert.equal(validHeader(mime, Buffer.from(header, 'latin1')), true, mime);
    assert.equal(validHeader(mime, Buffer.from('plain text')), false);
  }
  assert.equal(validHeader('audio/mpeg', Uint8Array.of(255, 251, 144, 0)), true);
  assert.equal(validHeader('audio/wav', Buffer.from('RIFF1234WEBP')), false);
});

const item = [...mentions(draft('test.wav'), '/work').values()][0];
function fixture(size) {
  const file = Buffer.alloc(size, 4);
  file.write('RIFF1234WAVE');
  const info = { absolutePath: item.path, version: 'a', bytes: size };
  const rpc = {
    stat: async () => ({ ok: true, value: { ...info } }),
    readBytes: async (_id, _path, { range: { offset, length } }) => ({ ok: true, value: {
      ...info, offset, data: file.subarray(offset, offset + length), eof: offset + length >= size,
    } }),
  };
  return { file, rpc, info };
}
test('chunk assembly is byte-for-byte and reports measured progress', async () => {
  const { file, rpc } = fixture(1024 * 1024 + 5);
  const progress = [];
  const result = await readMedia(rpc, 'S', item, MAX_BYTES, new AbortController().signal, v => progress.push(v));
  assert.equal(result.name, 'test.wav');
  assert.equal(result.type, 'audio/wav');
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), file);
  assert.equal(progress.length, 2);
  assert.equal(progress.at(-1), 1);
});

test('changed files, redirected targets, oversize and cancelled reads fail closed', async () => {
  const { rpc, info } = fixture(100);
  const stop = new AbortController();
  const run = (budget, progress = () => {}) => readMedia(rpc, 'S', item, budget, stop.signal, progress);
  await assert.rejects(run(20), /tooLarge/);
  await assert.rejects(run(100, () => { info.version = 'b'; }), /changed/);
  info.absolutePath = '/elsewhere/other.wav';
  await assert.rejects(run(100), /changed/);
  stop.abort();
  await assert.rejects(run(100), { name: 'AbortError' });
});

for (const modern of [false, true]) {
  test(`DSH ${modern ? '0.4 location' : '0.3 string'} applies to both stats and every byte window`, async () => {
    const { file, rpc } = fixture(1024 * 1024 + 1);
    const signal = new AbortController().signal;
    const session = { projections: { faceOf(key) {
      assert.equal(key, 'workingDirectoryHost');
      return { getSnapshot: () => null };
    } } };
    if (modern) session.executionWorkingDirectory = () => '/work';
    const calls = [];
    const remote = Object.fromEntries(Object.entries(rpc).map(([key, fn]) => [key, (...args) => {
      calls.push(key);
      assert.equal(args[0], 'S');
      assert.deepEqual(args[1], modern ? { path: item.path } : item.path);
      assert.equal(args.at(-1), signal);
      return fn(...args);
    }]));
    const reader = workspaceReader(session, remote);
    const output = await readMedia(reader, 'S', item, MAX_BYTES, signal, () => {});
    assert.deepEqual(calls, ['stat', 'readBytes', 'readBytes', 'stat']);
    assert.deepEqual(Buffer.from(await output.arrayBuffer()), file);
  });
}

test('0.4 refuses missing or remote hosts and never retries access errors as legacy reads', async () => {
  let host, calls = 0;
  const session = { executionWorkingDirectory() {}, projections: { faceOf: () => ({ getSnapshot: () => host }) } };
  const reader = workspaceReader(session, { stat: async () => { calls++; return { ok: false }; } });
  const run = () => readMedia(reader, 'S', item, MAX_BYTES, new AbortController().signal, () => {});
  await assert.rejects(run(), /remoteHost/);
  host = { id: 'remote', cwd: '/work' };
  await assert.rejects(run(), /remoteHost/);
  assert.equal(calls, 0);
  host = null;
  assert.throws(() => reader.stat('S', 'relative.wav'), /unreadable/);
  await assert.rejects(run(), /unreadable/);
  assert.equal(calls, 1);
});

test('host change between two windows stops reading before the next chunk', async () => {
  const { rpc } = fixture(1024 * 1024 + 14);
  let host = null, parts = 0;
  const session = { executionWorkingDirectory() {}, projections: { faceOf: () => ({ getSnapshot: () => host }) } };
  const reader = workspaceReader(session, rpc);
  await assert.rejects(readMedia(reader, 'S', item, MAX_BYTES, new AbortController().signal, () => {
    parts++; host = { id: 'elsewhere', cwd: '/work' };
  }), /remoteHost/);
  assert.equal(parts, 1);
});

test('budget accounts for existing attachments, including manual ones', () => {
  const f = { file: { name: 'other.WAV', size: 64 } };
  assert.equal(allowance([f], item), MAX_BYTES - 64);
  assert.throws(() => allowance(Array(8).fill(f), item), /tooMany/);
  assert.throws(() => allowance([{ file: { name: item.name } }], item), /duplicate/);
});

test('image intake honors projected MIME, count and total including unnamed images', () => {
  const limits = { maxImagesPerMessage: 2, maxImageBytes: 64, maxMessageImageBytes: 100, mediaTypes: ['image/png'] };
  const png = { name: 'a.png', mime: 'image/png', kind: 'image' };
  const manual = { kind: 'image', file: { name: '', size: 60 } };
  assert.equal(allowance([], png, limits), 64);
  assert.equal(allowance([manual], png, limits), 40);
  assert.throws(() => allowance([manual, manual], png, limits), /tooMany/);
  assert.throws(() => allowance([], { ...png, mime: 'image/jpeg' }, limits), /imageFormat/);
});

test('identical names show the shortest distinguishing path', () => {
  const list = [...mentions(draft('/w/x/sub/a.wav', '/w/y/sub/a.wav', '/w/x/b.wav'), '/w').values()];
  assert.deepEqual(list.map(item => labelFor(item, list)), ['x/sub/a.wav', 'y/sub/a.wav', 'b.wav']);
});
