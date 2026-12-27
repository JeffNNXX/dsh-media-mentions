import { mentions, supported, allowance, readMedia, MediaError } from './media.js';

// One instance per retained composer. The DSH draft, not this map, owns any
// accepted upload. In particular, never release an ID that has left the draft:
// after Send it belongs to the pending submission echo.
export class MediaRouter {
  constructor(env) {
    this.env = env;
    this.entries = new Map();
    this.choices = new Map();
    this.listeners = new Set();
    this.rows = [];
    this.initial = true;
    this.enabled = false;
    this.active = null;
    this.held = null;
  }

  subscribe = listener => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = () => this.rows;

  publish() {
    const rows = Array.from(this.entries, ([path, e]) => ({
      path, name: e.item.name, kind: e.item.kind, webm: e.item.mime === 'audio/webm', id: e.id,
      status: e.unavailable || e.skip || e.error || (e.id ? 'staged' : e === this.active?.entry ? 'reading' : 'waiting'),
      progress: e.progress, disabled: !!e.unavailable,
    }));
    if (JSON.stringify(rows) === JSON.stringify(this.rows)) return;
    this.rows = rows;
    for (const notify of this.listeners) notify();
  }

  // The short lock covers local byte preparation only. DSH handles gating
  // native uploads, including retries. Never replace someone else's lock.
  lock() {
    const { conversation, sessionId, busyText } = this.env;
    const blocks = conversation.blocks;
    const other = blocks.storeFor(sessionId).getSnapshot();
    if (other && other !== this.held) return false;
    if (!other) {
      const reason = busyText();
      blocks.set(sessionId, { reason });
      const held = blocks.storeFor(sessionId).getSnapshot();
      if (held?.reason !== reason) return false;
      this.held = held;
    }
    return true;
  }

  unlock() {
    if (!this.held) return;
    const { conversation: { blocks }, sessionId } = this.env;
    if (blocks.storeFor(sessionId).getSnapshot() === this.held) blocks.set(sessionId, undefined);
    this.held = null;
  }

  discard(entry) {
    if (this.active?.entry === entry) {
      this.active.abort.abort();
      this.active = null;
    }
    const { input, conversation } = this.env;
    const id = entry.id;
    if (id && input.removeAttachment(id)) {
      entry.id = null;
      conversation.releaseDraftAttachment(id);
    } else if (id && !input.state.getSnapshot().attachmentIds.includes(id)) entry.id = null;
    // A frozen, unaccepted submission still owns the original draft ID.
  }

  // DSH can move the same native draft IDs to another workspace. Drop only
  // our own moved files, never an unrelated upload with the same name.
  reclaimMoved(ids) {
    const { owners, conversation, input, sessionId } = this.env;
    const moved = new Set();
    if (!owners || !ids.length) return moved;
    for (const draft of conversation.resolveDraftAttachments(ids)) {
      const owner = owners.get(draft.file);
      if (owner && owner.id === draft.id && owner.sessionId !== sessionId && input.removeAttachment(draft.id)) {
        conversation.releaseDraftAttachment(draft.id);
        moved.add(owner.path);
      }
    }
    return moved;
  }

  remember(entry) {
    // Use the editor's per-chip identity, which survives undo. Never restore
    // an outside-workspace grant after a chip has disappeared.
    for (const id of entry.item.ids) this.choices.set(id, { path: entry.item.path, skip: entry.skip });
    while (this.choices.size > 512) this.choices.delete(this.choices.keys().next().value);
  }

  // This is a user-only, per-reference choice, never an agent tool.
  toggle(path) {
    const e = this.entries.get(path);
    if (!e || e.unavailable || this.env.input.state.getSnapshot().phase !== 'plain') return;
    if (e.skip || e.error) {
      e.skip = e.error = null;
      e.confirmed = true;
    } else {
      e.skip = 'pathOnly';
      e.confirmed = false;
      this.discard(e);
    }
    this.remember(e);
    this.refresh();
  }

  // Called on committed UI changes, not from an individual draft mutator.
  refresh() {
    const { input, directory } = this.env;
    const state = input.state.getSnapshot();
    if (['sending', 'submitting', 'adjudicating'].includes(state.phase)) {
      if (this.active) this.discard(this.active.entry);
      this.unlock();
      this.publish();
      return;
    }
    const moved = this.reclaimMoved(state.attachmentIds);
    const current = this.env.cwd();
    const candidates = mentions(state, current);
    const local = this.env.rpc.local?.() ?? true;
    const selection = directory.getSnapshot();
    for (const [path, e] of this.entries) {
      const item = candidates.get(path);
      if (!item || !item.ids.some(id => e.item.ids.includes(id))) {
        this.entries.delete(path);
        this.discard(e);
      }
    }
    for (const [path, item] of candidates) {
      let e = this.entries.get(path);
      if (!e) {
        const previous = item.ids.map(id => this.choices.get(id)).filter(Boolean);
        const changed = moved.has(path) || previous.some(choice => choice.path !== path);
        const skip = item.reason || (changed ? 'moved' : previous.find(choice => choice.skip)?.skip) ||
          (this.initial ? 'restored' : null);
        e = { item, skip, confirmed: false };
        this.entries.set(path, e);
      }
      e.item = item;
      if (e.id && !state.attachmentIds.includes(e.id)) {
        // The X in DSH's own rail also means 'keep just this path'.
        e.id = null;
        e.skip = 'pathOnly';
        e.confirmed = false;
      }
      if (item.reason && !e.confirmed && !e.skip) e.skip = item.reason;
      if (!local) {
        // A remote chip may name a different file after returning to local.
        e.confirmed = false;
        e.skip = item.reason || 'pathOnly';
        e.error = null;
      }
      this.remember(e);
      e.unavailable = !local ? 'remoteHost' : !this.enabled ? 'noAccess' : selection.pending || selection.routable !== true ||
        !supported(selection.current, item.kind) ? 'unsupported' : null;
      if (e.unavailable || e.skip) this.discard(e);
    }
    this.initial = false;
    if (!this.active) {
      const entry = Array.from(this.entries.values()).find(e => !e.id && !e.error && !e.unavailable && !e.skip);
      if (!entry) this.unlock();
      else if (this.lock()) {
        const task = { entry, abort: new AbortController() };
        entry.progress = 0;
        this.active = task;
        // Let the UI publish the lock first, including for a synchronous refusal.
        Promise.resolve().then(() => this.prepare(task));
      } else {
        this.held = null;
        for (const e of this.entries.values()) if (!e.id && !e.skip && !e.error && !e.unavailable) e.error = 'refused';
      }
    }
    this.publish();
  }

  async prepare(task) {
    if (this.active !== task) return;
    const { input, directory, conversation, sessionId, rpc } = this.env;
    const { entry, abort } = task;
    const { item } = entry;
    const timeout = setTimeout(() => {
      if (this.active !== task) return;
      entry.error = 'timeout';
      this.discard(entry);
      this.refresh();
    }, 30000);
    let draft;
    try {
      const remaining = () => allowance(conversation.resolveDraftAttachments(input.state.getSnapshot().attachmentIds), item, this.limits);
      const file = await readMedia(rpc, sessionId, item, remaining(), abort.signal, progress => {
        if (this.active !== task) return;
        entry.progress = progress;
        this.publish();
      });
      if (this.active !== task) return;
      const state = input.state.getSnapshot();
      const live = mentions(state, this.env.cwd()).get(item.path);
      const route = directory.getSnapshot();
      if (!this.enabled || rpc.local?.() === false || !this.env.retained() || state.phase !== 'plain' || !live ||
        !live.ids.some(id => item.ids.includes(id)) || (live.reason && !entry.confirmed) ||
        route.pending || route.routable !== true || !supported(route.current, item.kind)) return;
      if (file.size > remaining()) throw new MediaError('tooLarge');
      // Use the same File/receipt queue as DSH's own picker, not the Desktop
      // path bridge (which would just create another reference).
      [draft] = conversation.createDrafts(sessionId, [file], true);
      if (draft.kind !== (item.kind === 'image' ? 'image' : 'file') || !input.addAttachments([draft.id])) {
        throw new MediaError('refused');
      }
      entry.id = draft.id;
      this.env.owners?.set(draft.file, { sessionId, id: draft.id, path: item.path });
      draft = null;
    } catch (error) {
      if (this.active === task) entry.error = abort.signal.aborted ? 'timeout' : error instanceof MediaError ? error.message : 'unreadable';
    } finally {
      clearTimeout(timeout);
      if (draft) conversation.releaseDraftAttachment(draft.id);
      if (this.active === task) {
        this.active = null;
        if (!this.env.retained()) this.unlock();
        else this.refresh();
      }
    }
  }

  suspend() {
    this.enabled = false;
    try {
      for (const entry of this.entries.values()) this.discard(entry);
    } finally { this.unlock(); }
  }
}
