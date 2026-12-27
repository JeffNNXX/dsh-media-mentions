import { MediaRouter } from './router.js';
import { mentions, workspaceReader } from './media.js';

const ns = 'mediaMentions';
const slot = 'conversation.input.dock';
const dict = {
  zh: {
    label: '媒体引用', audio: '原生音频', image: '原生图片', busy: '正在准备媒体附件…',
    waiting: '等待处理', reading: '正在读取', uploading: '正在暂存', ready: '将随消息发送',
    attach: '附带', pathOnly: '仅路径', cancel: '取消附件', retry: '重试', attachWebm: '确认纯音频并附带',
    moved: '工作区已更换 · 仅路径', refused: '未能附带 · 仅路径', imageFormat: '不支持的图片 · 仅路径',
    outside: '工作区外 · 仅路径', hidden: '隐藏目录 · 仅路径', restored: '原有草稿 · 仅路径',
    container: '请确认仅含音频', unsupported: '当前模型仅发路径', noAccess: '无法添加附件',
    remoteHost: '未确认本机环境 · 仅路径',
    duplicate: '已有同名附件', tooMany: '数量超限 · 仅路径', tooLarge: '大小超限 · 仅路径',
    badHeader: '格式不匹配 · 仅路径', changed: '文件已变化 · 仅路径', timeout: '读取超时 · 仅路径',
    unreadable: '无法读取 · 仅路径', failed: '暂存失败，请在附件栏重试',
    incompatible: '此版本缺少附件接口，文件仍按路径发送。',
    explain: 'DSH 会暂存附件，发送时交给模型服务商。「仅路径」保留原引用。',
  },
  en: {
    label: 'Media mentions', audio: 'Audio', image: 'Image', busy: 'Preparing media…',
    waiting: 'Queued', reading: 'Reading', uploading: 'Staging', ready: 'Will send with message',
    attach: 'Attach', pathOnly: 'Path only', cancel: 'Cancel attachment', retry: 'Retry', attachWebm: 'Attach audio-only WebM',
    moved: 'Workspace changed · path only', refused: 'Could not attach · path only', imageFormat: 'Unsupported image · path only',
    outside: 'Outside workspace · path only', hidden: 'Hidden folder · path only', restored: 'Existing draft · path only',
    container: 'Confirm audio only', unsupported: 'Path only for this model', noAccess: 'Cannot attach',
    remoteHost: 'Local host not confirmed · path only',
    duplicate: 'Same name already attached', tooMany: 'File limit · path only', tooLarge: 'Size limit · path only',
    badHeader: 'Format mismatch · path only', changed: 'File changed · path only', timeout: 'Timed out · path only',
    unreadable: 'Unreadable · path only', failed: 'Staging failed. Retry on the attachment.',
    incompatible: 'Attachment API unavailable in this version. Sending paths only.',
    explain: 'DSH stages a copy. Send shares it with the model provider. Path only keeps the reference.',
  },
};

const css = `
.dsh-mm{box-sizing:border-box;width:100%;min-width:0;max-height:150px;overflow:auto;overscroll-behavior:contain;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);font:inherit;font-size:12px;line-height:18px;container-type:inline-size}
.dsh-mm .mm-row{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto;align-items:center;gap:8px;padding:5px 10px;min-width:0}
.dsh-mm .mm-row+.mm-row{border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-mm .mm-note{padding:2px 10px 6px;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;overflow-wrap:anywhere}
.dsh-mm .mm-tag{display:inline-flex;gap:5px;color:var(--dsw-alias-brand-primary);align-items:center;font-weight:500;white-space:nowrap}
.dsh-mm .mm-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:ltr;unicode-bidi:isolate}
.dsh-mm .mm-status{display:inline-flex;align-items:center;gap:5px;color:var(--dsw-alias-label-secondary)}
.dsh-mm .mm-row[data-state="ready"] .mm-status{color:var(--dsw-alias-state-success-primary)}
.dsh-mm .mm-row[data-state="error"] .mm-status{color:var(--dsw-alias-state-warn-primary)}
.dsh-mm progress{max-width:52px;height:4px;accent-color:var(--dsw-alias-brand-primary)}
.dsh-mm .mm-action{appearance:none;cursor:pointer;color:var(--dsw-alias-brand-primary);border:1px solid var(--dsw-alias-border-l1);background:transparent;border-radius:7px;font:inherit;max-width:135px;white-space:normal;padding:3px 9px;min-height:27px}
.dsh-mm .mm-action:hover{background:var(--dsw-alias-bg-layer-2)}.dsh-mm .mm-action:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dsh-mm .mm-action:disabled{cursor:default;color:var(--dsw-alias-state-idle-primary)}
@container(max-width:445px){.dsh-mm .mm-row{grid-template-columns:auto minmax(0,1fr) auto;gap:2px 7px}.dsh-mm .mm-status{grid-area:2/1/3/3}.dsh-mm .mm-action{grid-area:1/3/3/4;min-height:34px}}
`;

const optIn = new Set(['pathOnly', 'outside', 'hidden', 'restored', 'moved', 'container']);
export function labelFor(row, rows) {
  const others = rows.filter(other => other.path !== row.path && other.name === row.name);
  const parts = row.path.split('/');
  let n = 1;
  while (n < parts.length && others.some(other => other.path.split('/').slice(-n).join('/') === parts.slice(-n).join('/'))) n++;
  return parts.slice(-n).join('/');
}
export function plugin(React) {
  const h = React.createElement;
  const useStore = store => React.useSyncExternalStore(
    React.useCallback(f => store.subscribe(f), [store]), () => store.getSnapshot(),
  );
  function symbol(kind) {
    const d = kind === 'audio' ? 'M2 8v4m4-8v12m4-14v16m4-12v8m4-6v4' :
      'M5 3h10q2 0 2 2v10q0 2-2 2H5q-2 0-2-2V5q0-2 2-2Zm-2 11 4-4 3 3 3-4 4 5M8 7h.01';
    return h('svg', { viewBox: '0 0 20 20', width: 16, height: 16, fill: 'none', 'aria-hidden': true },
      h('path', { d, stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }));
  }
  return {
    // Cordis 0.4 normalizes the 0.3 spelling to remote:workspaceFiles.
    inject: ['slots', 'sessions', 'locale', 'conversation', 'modelDirectories', 'remote', 'remote.workspaceFiles'],
    apply(ctx) {
      ctx.effect(() => ctx.locale.register(ns, dict));
      const t = ctx.locale.bind(ns);
      const conversation = ctx.conversation;
      const routers = new WeakMap();
      const owners = new WeakMap();
      // The native draft registry is version-sensitive. Incompatible hosts
      // keep normal input and get a diagnostic row instead of a broken dock.
      const compatible = ['createDrafts', 'resolveDraftAttachments', 'releaseDraftAttachment']
        .every(name => typeof conversation[name] === 'function') &&
        typeof conversation.input?.for === 'function' && typeof conversation.blocks?.storeFor === 'function' &&
        typeof conversation.blocks?.set === 'function' && typeof conversation.fileUploads?.subscribe === 'function' &&
        typeof ctx.modelDirectories.directoryFor === 'function' && typeof ctx.remote.workspaceFiles?.stat === 'function' &&
        typeof ctx.remote.workspaceFiles?.readBytes === 'function';

      function getRouter(binding) {
        if (routers.has(binding)) return routers.get(binding);
        const { sessionId, session } = binding;
        const router = new MediaRouter({
          sessionId, conversation, owners, rpc: workspaceReader(session, ctx.remote.workspaceFiles),
          input: conversation.input.for(binding.ctx), directory: ctx.modelDirectories.directoryFor(sessionId).store,
          busyText: () => t('busy'), retained: () => ctx.sessions.binding(sessionId) === binding && !session.getSnapshot().removed,
          cwd: () => typeof session.workingDirectory === 'function' ? session.workingDirectory()
            : session.projections.faceOf('workingDirectory').getSnapshot() ?? ctx.sessions.list.getSnapshot().byId[sessionId]?.cwd,
        });
        routers.set(binding, router);
        return router;
      }

      function Preview({ router, input, allowed, root, host, limits }) {
        const noteId = React.useId();
        const model = useStore(router.env.directory);
        const rows = React.useSyncExternalStore(router.subscribe, router.snapshot);
        const uploads = useStore(conversation.fileUploads);
        React.useLayoutEffect(() => {
          router.views = (router.views || 0) + 1;
          return () => { if (--router.views === 0) router.suspend(); };
        }, [router]);
        React.useLayoutEffect(() => {
          router.enabled = allowed;
          router.limits = limits;
          router.refresh();
        }, [router, input, model, allowed, root, host, limits]);
        if (!rows.length) return null;
        return h('section', { className: 'dsh-mm', 'aria-label': t('label') }, h('style', null, css), rows.map(row => {
          const upload = uploads[row.id];
          const status = row.status !== 'staged' ? row.status : upload?.status === 'ready' ? 'ready' : upload?.status === 'error' ? 'failed' : 'uploading';
          const pending = ['reading', 'uploading', 'waiting'].includes(status);
          const action = pending ? 'cancel' : row.id ? 'pathOnly' : row.webm ? 'attachWebm' : optIn.has(status) ? 'attach' : 'retry';
          const name = labelFor(row, rows);
          const tone = status === 'ready' ? 'ready' : action === 'retry' || status === 'failed' ? 'error' : 'idle';
          const title = `${row.path}\n${t('explain')}`;
          const progress = status === 'reading' ? row.progress : upload?.total ? upload.loaded / upload.total : undefined;
          return h('div', { key: row.path, className: 'mm-row', 'data-state': tone },
            h('span', { className: 'mm-tag', title: t('explain') }, symbol(row.kind), t(row.kind)),
            h('span', { className: 'mm-name', title }, name),
            h('span', { className: 'mm-status', role: 'status', 'aria-label': name }, pending && h('progress', { max: 1, value: progress, 'aria-label': t(status) }), t(status)),
            !row.disabled && h('button', {
              type: 'button', className: 'mm-action', disabled: input.phase !== 'plain', title,
              'aria-label': `${t(action)} · ${name}`, 'aria-describedby': noteId, onClick: () => router.toggle(row.path),
            }, t(action)));
        }), h('div', { id: noteId, className: 'mm-note' }, t('explain')));
      }

      function Dock({ input, session, sessionId, useAccess, useProjection }) {
        const read = useAccess('session/prompt');
        const upload = useAccess('fileUploads/upload');
        const root = useProjection('workingDirectory') ?? session.cwd;
        const host = useProjection('workingDirectoryHost');
        const limits = useProjection('imageLimits');
        const binding = ctx.sessions.binding(sessionId);
        if (!binding || session.subagent !== null || session.removed) return null;
        if (!compatible) {
          return mentions(input, root).size ? h('span', { role: 'status' }, t('incompatible')) : null;
        }
        return h(Preview, { key: sessionId, router: getRouter(binding), input, root, host, limits, allowed: !!(read && upload) });
      }
      ctx.slots.inject(slot, () => ctx.slots.register({
        name: slot, id: compatible ? 'dsh-media-mentions' : 'dsh-media-mentions-incompatible', order: 25, locale: ns,
      }, Dock));
    },
  };
}
