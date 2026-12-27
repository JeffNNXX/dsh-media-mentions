// Only DSH's editor owns the distinction between a file chip and literal text.
// Never discover files by searching prompts, history, model output or the DOM.
const formats = new Map(Object.entries({
  wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg',
  opus: 'audio/ogg', webm: 'audio/webm',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
}));
export const MAX_BYTES = 50 * 1024 * 1024;
const WINDOW = 1024 * 1024;

function absolute(raw) {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f"\u202a-\u202e\u2066-\u2069]/u.test(raw)) return null;
  const windows = /^[a-z]:[\\/]/i.test(raw);
  if (!windows && (!raw.startsWith('/') || raw.includes('\\'))) return null;
  const path = windows ? raw.replaceAll('\\', '/') : raw;
  const parts = path.slice(windows ? 3 : 1).split('/');
  if (parts.at(-1) === '') parts.pop();
  if (parts.some(part => !part || part === '..' || part === '.' || part.includes(':') ||
    (windows && (/[. ]$|[?*<>|]/.test(part) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))))) return null;
  // Do not fold case on a case-sensitive filesystem. Even on Windows use an
  // exact directory boundary; case differences can safely require a click.
  return (windows ? path[0].toUpperCase() + ':/' : '/') + parts.join('/');
}

export function mentions(input, cwd) {
  const result = new Map();
  const root = absolute(cwd);
  if (input.claim || input.draft.trimStart().startsWith('/')) return result;
  for (const chip of input.occurrences) {
    const { source, ref, appearance, clipboardText, offset, length, occurrenceId } = chip;
    if (source !== 'reference' || appearance !== 'file' || chip.invalid || typeof ref !== 'string' ||
      !Number.isSafeInteger(occurrenceId) || !Number.isSafeInteger(offset) || offset < 0 ||
      ref !== clipboardText || ref.length !== length || input.draft.slice(offset, offset + length) !== ref) continue;
    if (!ref.startsWith('@')) continue;
    const quoted = ref.startsWith('@"') && ref.endsWith('"');
    const raw = quoted ? ref.slice(2, -1) : ref.slice(1);
    if (!raw || (!quoted && /\s/.test(raw)) || /[\\/]$/.test(raw)) continue;
    const relative = !/^(?:[a-z]:|[\\/]|~)/i.test(raw);
    const path = absolute(relative && root ? root.replace(/\/$/, '') + '/' + raw : raw);
    if (!path) continue;
    const name = path.split('/').at(-1);
    const mime = formats.get(name.slice(name.lastIndexOf('.') + 1).toLowerCase());
    if (!mime || name.lastIndexOf('.') < 1) continue;
    const existing = result.get(path);
    if (existing) { existing.ids.push(occurrenceId); continue; }
    const inside = !!root && path.startsWith(root.replace(/\/$/, '') + '/');
    const sensitive = path.split('/').some(part => part.startsWith('.'));
    const reason = !inside ? 'outside' : sensitive ? 'hidden' : mime === 'audio/webm' ? 'container' : null;
    result.set(path, { path, name, mime, kind: mime.split('/')[0], ids: [occurrenceId], reason });
  }
  return result;
}

export function supported(selection, kind) {
  if (selection?.provider !== 'openai-codex') return false;
  // DSH 0.3 does not expose an audio flag in its generic model directory.
  // Do not infer support from the word 'Astra' or a user-defined model ID.
  return selection.model === 'gpt-6.3-astra' || (kind === 'image' && selection.model === 'gpt-6.2-sol');
}

export function validHeader(mime, bytes) {
  const at = (n, text) => Array.from(text).every((c, i) => bytes[n + i] === c.charCodeAt(0));
  switch (mime) {
    case 'audio/wav': return at(0, 'RIFF') && at(8, 'WAVE');
    case 'audio/mpeg': return (bytes.length >= 10 && at(0, 'ID3') && bytes[3] !== 255 && bytes[4] !== 255 && bytes.slice(6, 10).every(b => b < 128)) ||
      (bytes.length >= 4 && bytes[0] === 255 && (bytes[1] & 230) === 226 && (bytes[1] & 24) !== 8 && (bytes[2] & 240) !== 240 && (bytes[2] & 12) !== 12);
    case 'audio/mp4': return at(4, 'ftyp') && (at(8, 'M4A ') || at(8, 'M4B '));
    case 'audio/ogg': return at(0, 'OggS') && (at(28, 'OpusHead') || at(28, '\x01vorbis') || at(28, 'Speex   '));
    case 'audio/webm': return at(0, '\x1a\x45\xdf\xa3') && String.fromCharCode(...bytes.subarray(0, 64)).toLowerCase().includes('webm');
    case 'image/png': return at(0, '\x89PNG\r\n\x1a\n');
    case 'image/jpeg': return at(0, '\xff\xd8\xff');
    case 'image/webp': return at(0, 'RIFF') && at(8, 'WEBP');
    case 'image/gif': return at(0, 'GIF87a') || at(0, 'GIF89a');
    default: return false;
  }
}

export class MediaError extends Error {}

// DSH 0.4 added executionWorkingDirectory and WorkspaceLocation together.
// Choose before reading; never retry a refusal with a different host or protocol.
export function workspaceReader(session, rpc) {
  const locations = typeof session.executionWorkingDirectory === 'function';
  function local() {
    const host = session.projections.faceOf('workingDirectoryHost').getSnapshot();
    return host === null || (!locations && host === undefined);
  }
  function address(path) {
    if (!local()) throw new MediaError('remoteHost');
    if (!absolute(path)) throw new MediaError('unreadable');
    return locations ? { path } : path;
  }
  return {
    local,
    stat: (id, path, signal) => rpc.stat(id, address(path), signal),
    readBytes: (id, path, options, signal) => rpc.readBytes(id, address(path), options, signal),
  };
}

function unpack(reply) {
  if (!reply?.ok) throw new MediaError('unreadable');
  return reply.value;
}

export function allowance(drafts, item, limits) {
  let bytes = 0, count = 0;
  for (const { file, kind } of drafts) {
    if (file.name === item.name) throw new MediaError('duplicate');
    const mime = formats.get(file.name.split('.').at(-1).toLowerCase());
    const same = item.kind === 'image' ? kind === 'image' : kind !== 'image' && mime?.startsWith('audio/');
    if (same) { count++; bytes += file.size; }
  }
  if (item.kind === 'image' && limits) {
    if (!limits.mediaTypes?.includes(item.mime)) throw new MediaError('imageFormat');
    if (count >= Math.min(20, limits.maxImagesPerMessage)) throw new MediaError('tooMany');
    return Math.min(MAX_BYTES - bytes, limits.maxImageBytes, limits.maxMessageImageBytes - bytes);
  }
  if (count >= (item.kind === 'audio' ? 8 : 20)) throw new MediaError('tooMany');
  return MAX_BYTES - bytes;
}

export async function readMedia(rpc, sessionId, item, budget, signal, progress) {
  signal.throwIfAborted();
  const stat = async () => unpack(await rpc.stat(sessionId, item.path, signal));
  const initial = await stat();
  const { bytes, version } = initial;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || typeof version !== 'string' || !version) throw new MediaError('unreadable');
  if (bytes > Math.min(MAX_BYTES, budget)) throw new MediaError('tooLarge');
  const check = snapshot => {
    if (absolute(snapshot.absolutePath) !== item.path || snapshot.version !== version || snapshot.bytes !== bytes) throw new MediaError('changed');
  };
  check(initial);
  const chunks = [];
  for (let offset = 0; offset < bytes;) {
    signal.throwIfAborted();
    const length = Math.min(WINDOW, bytes - offset);
    const page = unpack(await rpc.readBytes(sessionId, item.path, { range: { offset, length } }, signal));
    signal.throwIfAborted();
    check(page);
    if (page.offset !== offset || !(page.data instanceof Uint8Array) || page.data.byteLength !== length ||
      page.eof !== (offset + length === bytes)) throw new MediaError('changed');
    if (offset === 0 && !validHeader(item.mime, page.data)) throw new MediaError('badHeader');
    chunks.push(page.data);
    offset += length;
    progress(offset / bytes);
  }
  check(await stat());
  signal.throwIfAborted();
  return new File(chunks, item.name, { type: item.mime });
}
