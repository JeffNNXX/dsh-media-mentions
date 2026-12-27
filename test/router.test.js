import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MediaRouter } from '../src/router.js';

// Exercise only the queue policy; these are ordinary data/service adapters,
// not a browser, GUI, or renderer. They do not access any real user files.
const turn = () => new Promise(resolve => setImmediate(resolve));
const file = Buffer.from('RIFF1234WAVE');
const route = { provider: 'openai-codex', model: 'gpt-6.3-astra' };
function fixture() {
  const state = { phase: 'plain', attachmentIds: [], occurrences: [], draft: '' };
  const selection = { routable: true, current: route };
  const files = new Map();
  const events = [];
  let next = 0, block;
  const info = path => ({ absolutePath: path, version: 'x', bytes: file.length });
  const env = {
    sessionId: 'S', busyText: () => 'reading', retained: () => true, cwd: () => '/work',
    directory: { getSnapshot: () => selection },
    input: {
      state: { getSnapshot: () => state },
      addAttachments(ids) { state.attachmentIds.push(...ids); return true; },
      removeAttachment(id) {
        if (!state.attachmentIds.includes(id) || state.phase === 'sending') return false;
        state.attachmentIds = state.attachmentIds.filter(x => x !== id);
        return true;
      },
    },
    conversation: {
      blocks: { storeFor: () => ({ getSnapshot: () => block }), set(id, value) { block = value; } },
      createDrafts(id, list, uploadImages) {
        assert.equal(id, 'S'); assert.equal(uploadImages, true);
        return list.map(file => {
          const draft = { file, kind: file.type.startsWith('image/') ? 'image' : 'file', id: String(++next) };
          files.set(draft.id, draft); events.push(`add:${file.name}`); return draft;
        });
      },
      resolveDraftAttachments: ids => ids.map(id => files.get(id)),
      releaseDraftAttachment(id) { events.push('release:' + id); files.delete(id); },
    },
    rpc: {
      stat: async (id, path) => { events.push('stat:' + path); return { ok: true, value: info(path) }; },
      readBytes: async (id, path, opts, signal) => ({ ok: true, value: { ...info(path), offset: 0, data: file, eof: true } }),
    },
  };
  const router = new MediaRouter(env);
  router.enabled = true;
  const draft = (...paths) => {
    state.draft = '';
    state.occurrences = paths.map((path, i) => {
      const ref = '@' + path, offset = state.draft.length;
      state.draft += ref + ' ';
      return { source: 'reference', appearance: 'file', ref, clipboardText: ref, offset, length: ref.length, occurrenceId: i };
    });
    router.refresh();
  };
  return { env, state, router, selection, files, draft, events, block: () => block };
}

test('stage once, preserve text, honor Path only and restore on request', async () => {
  const t = fixture(); t.draft(); t.draft('sample.wav', 'sample.wav');
  assert.ok(t.block()); await turn();
  assert.equal(t.block(), undefined);
  assert.equal(t.state.draft, '@sample.wav @sample.wav ');
  assert.equal(t.files.size, 1);
  assert.equal(t.router.rows[0].status, 'staged');
  t.router.toggle('/work/sample.wav'); t.router.refresh(); await turn();
  assert.equal(t.router.rows[0].status, 'pathOnly'); assert.equal(t.files.size, 0);
  t.router.toggle('/work/sample.wav'); await turn(); assert.equal(t.files.size, 1);
  t.draft(); assert.equal(t.files.size, 0); assert.equal(t.router.rows.length, 0);
});

test('existing draft, outside file and unsupported provider never read automatically', async () => {
  const t = fixture(); t.draft('restored.wav', '/other/file.wav'); await turn();
  assert.deepEqual(t.events, []);
  assert.deepEqual(t.router.rows.map(x => x.status), ['restored', 'outside']);
  t.router.toggle('/other/file.wav'); await turn();
  assert.equal(t.files.size, 1); assert(!t.events.includes('stat:/work/restored.wav'));
  t.selection.current = { provider: 'other', model: 'gpt-6.3-astra' };
  t.router.refresh(); assert.equal(t.files.size, 0);
  t.router.toggle('/work/restored.wav'); await turn();
  assert(!t.events.includes('stat:/work/restored.wav'));
});

test('manual removal is sticky; cancellation never releases other attachments', async () => {
  const t = fixture(); t.draft();
  t.files.set('original', { file: { name: 'text.md', size: 8 } }); t.state.attachmentIds.push('original');
  t.draft('a.wav'); await turn();
  t.env.input.removeAttachment('1'); t.env.conversation.releaseDraftAttachment('1');
  t.router.refresh(); t.router.refresh(); await turn();
  assert.deepEqual(t.state.attachmentIds, ['original']);
  assert.equal(t.router.rows[0].status, 'pathOnly');
  t.draft(); assert.deepEqual(t.state.attachmentIds, ['original']);
});

test('a session switching model or deleting the chip during a read cannot attach stale data', async () => {
  for (const op of ['model', 'erase', 'suspend', 'cancel', 'permission']) {
    const t = fixture(); t.draft();
    const pending = Promise.withResolvers();
    const read = t.env.rpc.readBytes;
    t.env.rpc.readBytes = async (...args) => { await pending.promise; return read(...args); };
    t.draft('a.wav'); await turn();
    if (op === 'model') { t.selection.current = { ...route, model: 'gpt-6.2-sol' }; t.router.refresh(); }
    if (op === 'erase') t.draft();
    if (op === 'suspend') t.router.suspend();
    if (op === 'cancel') t.router.toggle('/work/a.wav');
    if (op === 'permission') { t.router.enabled = false; t.router.refresh(); }
    pending.resolve(); await turn();
    assert.equal(t.files.size, 0, op); assert.equal(t.block(), undefined, op);
  }
});

test('send settlement transfers ownership to DSH, never releases accepted IDs', async () => {
  const t = fixture(); t.draft(); t.draft('sample.wav'); await turn();
  t.state.phase = 'sending'; t.router.refresh(); t.router.toggle('/work/sample.wav');
  assert.equal(t.files.size, 1);
  t.state.phase = 'plain'; t.state.attachmentIds = []; t.draft();
  assert.equal(t.files.size, 1); assert.equal(t.router.rows.length, 0);
});

test('a refused registration releases the file, unlocks the composer and allows retry', async () => {
  const t = fixture(); t.draft();
  const add = t.env.input.addAttachments; t.env.input.addAttachments = () => false;
  t.draft('bad.wav'); await turn();
  assert.equal(t.files.size, 0); assert.equal(t.block(), undefined);
  assert.equal(t.router.rows[0].status, 'refused');
  t.env.input.addAttachments = add; t.router.toggle('/work/bad.wav'); await turn();
  assert.equal(t.files.size, 1);
});

test('never remove a lock owned by another plugin or send unreadable bytes', async () => {
  const t = fixture(); t.draft(); t.env.rpc.stat = async () => ({ ok: false });
  t.draft('x.wav'); t.env.conversation.blocks.set('S', { reason: 'other' }); await turn();
  assert.equal(t.router.rows[0].status, 'unreadable');
  assert.equal(t.block().reason, 'other'); assert.equal(t.files.size, 0);
});

test('moving a draft invalidates the grant and withdraws only the exact generated ID', async () => {
  const a = fixture(), b = fixture();
  a.env.owners = b.env.owners = new WeakMap();
  b.env.sessionId = 'T';
  a.draft(); b.draft(); a.draft('/work/sample.wav'); await turn();
  const moved = a.files.get('1');
  a.state.attachmentIds = []; a.router.suspend();
  b.files.set('1', moved);
  b.files.set('manual', { id: 'manual', file: { name: 'sample.wav', size: 10 } });
  b.state.attachmentIds = ['manual', '1'];
  b.draft('/work/sample.wav'); await turn();
  assert.deepEqual(b.state.attachmentIds, ['manual']);
  assert.deepEqual(b.events, ['release:1']);
  assert.equal(b.router.rows[0].status, 'moved');
});

test('switching away while sending and returning to a rejected draft keeps ownership', async () => {
  const t = fixture(); t.draft(); t.draft('sample.wav'); await turn();
  t.state.phase = 'sending'; t.router.suspend();
  t.state.phase = 'plain'; t.router.enabled = true; t.router.refresh(); await turn();
  assert.equal(t.router.rows[0].status, 'staged');
  assert.equal(t.events.filter(x => x.startsWith('add:')).length, 1);
  t.draft(); assert.equal(t.files.size, 0);
});

test('opting out survives a slash command and undo of the same chip', async () => {
  const t = fixture(); t.draft(); t.draft('sample.wav'); await turn();
  t.router.toggle('/work/sample.wav'); t.draft(); t.draft('sample.wav');
  t.state.claim = { name: 'goal' }; t.router.refresh();
  t.state.claim = undefined; t.router.refresh(); await turn();
  assert.equal(t.router.rows[0].status, 'pathOnly');
  assert.equal(t.files.size, 0);
  assert.equal(t.events.filter(x => x.startsWith('add:')).length, 1);
});

test('a relative chip with a new root cannot silently read a namesake', async () => {
  const t = fixture(); t.draft(); t.draft('a.wav'); await turn();
  t.env.cwd = () => '/next'; t.router.refresh(); await turn();
  assert.equal(t.router.rows[0].status, 'moved');
  assert.equal(t.files.size, 0);
  assert(!t.events.includes('stat:/next/a.wav'));
});

test('WebM opt-in remains explicit even outside the workspace', async () => {
  const t = fixture(); t.draft(); t.draft('/other/sound.webm'); await turn();
  assert.equal(t.router.rows[0].webm, true);
  assert.equal(t.router.rows[0].status, 'outside');
  assert.deepEqual(t.events, []);
});

test('switching hosts withdraws staged media and requires explicit reattachment on return', async () => {
  const t = fixture();
  let local = true;
  t.env.rpc.local = () => local;
  t.draft(); t.draft('a.wav'); await turn();
  assert.equal(t.files.size, 1);
  local = false; t.router.refresh();
  assert.equal(t.files.size, 0);
  assert.equal(t.router.rows[0].status, 'remoteHost');
  assert.equal(t.router.rows[0].disabled, true);
  t.draft('a.wav', 'b.wav'); t.router.toggle('/work/b.wav'); await turn();
  assert(!t.events.includes('stat:/work/b.wav'));
  local = true; t.router.refresh(); await turn();
  assert.deepEqual(t.router.rows.map(row => row.status), ['pathOnly', 'pathOnly']);
  assert.equal(t.files.size, 0);
  t.router.toggle('/work/b.wav'); await turn();
  assert.equal(t.files.size, 1);
  assert.equal(t.block(), undefined);
});
