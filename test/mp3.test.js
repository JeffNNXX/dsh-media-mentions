import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectMp3 } from '../src/mp3.js';

// Zero side information: no scalefactors or spectral data, i.e. silence.
function silent(length = 417, format = 0xfb, rate = 0x90, mode = 0) {
  const frame = Buffer.alloc(length);
  frame.set([255, format, rate, mode]);
  return frame;
}

const a = silent(); // MPEG-1, 44.1 kHz, stereo, 128 kb/s
const b = silent(418, 0xfb, 0x92, 0x40); // padded, joint stereo
const c = silent(626, 0xfb, 0xb0); // 192 kb/s
const source = Buffer.concat([a, b, c, a]);
const time = n => n * 1152 / 44100;

test('validates a full CBR stream and excludes ID3v2.4 (including footer) and ID3v1', () => {
  const header = Buffer.from([73, 68, 51, 4, 0, 16, 0, 0, 1, 2]);
  const footer = Buffer.from(header);
  footer.write('3DI');
  const tag = Buffer.alloc(128, 7);
  tag.write('TAG');
  const audio = Buffer.concat([a, b, a, b]);
  const file = Buffer.concat([header, Buffer.alloc(130, 255), footer, audio, tag]);
  const result = selectMp3(file);
  assert.deepEqual(result, { data: audio, start: 0, end: time(4), duration: time(4), sampleRate: 44100, channels: 2 });
  assert.equal(result.data.buffer.byteLength, audio.length);
  assert.throws(() => selectMp3(file.subarray(0, 149)), /footer/);
  assert.throws(() => selectMp3(Buffer.concat([audio.subarray(0, -128), tag])), /Truncated/);
});

test('VBR selection expands outwards to overlapping frames, not neighboring frames', () => {
  const clip = selectMp3(source, { start: 0.03, end: 0.07 });
  assert.deepEqual(clip, { data: Buffer.concat([b, c]), start: time(1), end: time(3), duration: time(4), sampleRate: 44100, channels: 2 });
  assert.deepEqual(selectMp3(source, { start: time(2), end: time(3) }).data, c);
  assert.deepEqual(selectMp3(source, { end: time(1) }).data, a);
  assert.deepEqual(selectMp3(source, { start: time(2) }).data, Buffer.concat([c, a]));
  assert.deepEqual(selectMp3(source, { end: time(4) }).data, source);
});

test('uses 576 samples per MPEG-2 and MPEG-2.5 frame and supports mono and low bit rates', () => {
  for (const [one, two, sampleRate, channels] of [
    [silent(192, 0xf3, 0x84, 0xc0), silent(73, 0xf3, 0x36, 0xc0), 24000, 1],
    [silent(52, 0xe3, 0x10), silent(418, 0xe3, 0x82), 11025, 2],
    [silent(72, 0xe3, 0x18), silent(576, 0xe3, 0x88), 8000, 2],
    [silent(24, 0xf3, 0x14), silent(25, 0xf3, 0x16), 24000, 2],
  ]) {
    const start = 576 / sampleRate, end = 2 * start;
    const clip = selectMp3(Buffer.concat([one, two]), { start });
    assert.deepEqual(clip, { data: two, start, end, duration: end, sampleRate, channels });
  }
});

test('exact second boundaries do not drift after thousands of frames', () => {
  const tiny = silent(24, 0xf3, 0x14);
  const stream = Buffer.alloc(5000 * tiny.length, tiny);
  const clip = selectMp3(stream, { start: 60, end: 75 });
  assert.equal(clip.start, 60);
  assert.equal(clip.end, 75);
  assert.equal(clip.duration, 120);
  assert.equal(clip.data.length, 625 * tiny.length);
});

test('discards old Xing, Info and VBRI frames without trusting their durations', () => {
  for (const [name, at, header, frame] of [
    ['Xing', 36, silent(), a], ['Info', 38, silent(417, 0xfa), a], ['VBRI', 36, silent(), a],
    ['Xing', 13, silent(192, 0xf3, 0x84, 0xc0), silent(192, 0xf3, 0x84, 0xc0)],
  ]) {
    header.write(name, at);
    header.fill(255, at + 4);
    const audio = Buffer.concat([frame, frame]);
    const file = Buffer.concat([header, audio]);
    assert.deepEqual(selectMp3(file), selectMp3(audio));
    assert.deepEqual(selectMp3(file, { end: 0.01 }).data, frame);
    assert.throws(() => selectMp3(Buffer.concat([audio, header])), /seek header/);
  }
});

test('rejects missing, truncated, malformed or inconsistent frames even after the selection', () => {
  assert.throws(() => selectMp3(new Uint8Array(source)), /Buffer/);
  for (const invalid of [Buffer.alloc(0), a, Buffer.from('text'), source.subarray(0, -1),
    Buffer.concat([Buffer.from('not mp3'), source]), Buffer.concat([a, Buffer.from('junk'), source])]) {
    assert.throws(() => selectMp3(invalid), /MP3/);
  }
  for (const badTail of [Buffer.from('extra'), Buffer.from([255]), silent(417, 0xfd), silent(417, 0xeb),
    silent(417, 0xfb, 0), silent(417, 0xfb, 0xf0), silent(417, 0xfb, 0x9c), silent(417, 0xfb, 0x90, 2),
    silent(417, 0xfb, 0x90, 0xc0), silent(384, 0xfb, 0x94), silent().fill(255, 4, 36)]) {
    assert.throws(() => selectMp3(Buffer.concat([source, badTail]), { end: 0.01 }), /MP3|Layer III/);
  }
});

test('rejects invalid ID3 versions, flags, sizes and truncated tags', () => {
  for (const tag of [[3], [5, 0, 0, 0, 0, 0, 0], [3, 0, 16, 0, 0, 0, 0], [4, 0, 0, 128, 0, 0, 0], [4, 0, 0, 0, 0, 0, 1]]) {
    assert.throws(() => selectMp3(Buffer.from([73, 68, 51, ...tag])), /ID3/);
  }
});

test('checks Layer III data lengths and bit reservoir without adding pre-roll', () => {
  const borrower = silent();
  borrower.writeUInt16BE(1 << 7, 4); // 9-bit main_data_begin
  const file = Buffer.concat([a, borrower, b]);
  assert.deepEqual(selectMp3(file, { start: time(1), end: time(2) }).data, borrower);
  borrower.writeUInt16BE(382 << 7, 4); // a has just 381 payload bytes
  assert.throws(() => selectMp3(Buffer.concat([a, borrower])), /reservoir/);
  const oversized = silent();
  oversized.writeUInt16BE(4095, 6); // first 12-bit part2_3_length, starting at bit 20
  assert.throws(() => selectMp3(Buffer.concat([a, oversized])), /data length/);
});

test('keeps only declared audio bits, including reservoir data across frames', () => {
  const first = silent(), second = silent();
  first.write('private', 60);
  first[416] = 255;
  second.writeUInt16BE(1 << 7, 4); // one byte borrowed from the preceding frame
  second.writeUInt16BE(11, 6); // eleven one-bits: zero quads with count1 table A
  second[36] = 255;
  second.write('private', 37);
  const file = Buffer.concat([a, b, first, second]);
  const whole = selectMp3(file);
  assert(!whole.data.includes('private'));
  assert.equal(whole.data.at(-418), 255);
  assert.equal(whole.data.at(-417 + 36), 224); // unused low bits cleared
  assert.deepEqual(selectMp3(file, { start: time(2), end: time(3) }).data, a);
  assert.equal(file.at(-417 + 36), 255); // no mutation
});

test('does not clamp invalid or out-of-bounds requests or fall back to the full file', () => {
  for (const range of [{ start: -1 }, { start: NaN }, { end: Infinity }, { end: 0 }, { start: 0.03, end: 0.02 },
    { start: time(4) }, { start: 10 }, { end: time(4) + 0.0001 }]) {
    assert.throws(() => selectMp3(source, range), RangeError);
  }
});
