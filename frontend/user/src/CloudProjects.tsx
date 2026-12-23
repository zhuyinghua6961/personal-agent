import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Folder, Plus, X } from 'lucide-react';
import { bindDialogLightDismiss } from '../../dialog';
import { showToast } from '../../toast';
import type { Api, Summary } from './conversations';

export type CloudProject = { id: string; name: string; instructions: string; archived: boolean; revision: number };
export type ProjectSource = { projectId: string; memoryId?: string; conversationId?: string; messageId?: string };
type Memory = { id: string; content: string; conversationId?: string; messageId?: string; inactive: boolean; revision: number };
export type ProjectDialog =
  | { kind: 'settings'; project?: CloudProject }
  | { kind: 'move'; conversation: Summary }
  | { kind: 'memories'; project: CloudProject }
  | { kind: 'save'; project: CloudProject; conversationId: string; messageId: string; content: string };

const createHeaders = (key: string) => ({ 'Idempotency-Key': key });

export function ProjectDialogs({ state, projects, api, refresh, revision, close, openConversation }: {
  state: ProjectDialog; projects: CloudProject[]; api: Api; refresh: () => void; revision: number;
  close: (moved?: boolean) => void; openConversation: (id: string, messageId?: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleID = useId();
  const project = state.kind === 'move' ? undefined : state.project;
  const currentProject = projects.find(({ id }) => id === project?.id) ?? project;
  const [name, setName] = useState(project?.name ?? '');
  const [instructions, setInstructions] = useState(project?.instructions ?? '');
  const [destination, setDestination] = useState(state.kind === 'move' ? state.conversation.projectId ?? '' : '');
  const [memoryItems, setMemoryItems] = useState<Memory[]>();
  const [memoryEditor, setMemoryEditor] = useState<Memory | null>();
  const [content, setContent] = useState(state.kind === 'save' ? state.content.slice(0, 4000) : '');
  const [loadError, setLoadError] = useState('');
  const [loadRetry, setLoadRetry] = useState(0);
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const createKey = useRef<{ body: string; key: string } | null>(null);
  const projectPath = '/v1/projects/' + project?.id;
  const memoryPath = projectPath + '/memories';
  const listing = state.kind === 'memories';
  const archived = currentProject?.archived === true;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);

  useEffect(() => {
    const element = dialog.current;
    if (element) return bindDialogLightDismiss(element, close, () => !inFlight.current);
  }, [close]);

  useEffect(() => {
    if (!listing) return;
    const controller = new AbortController();
    void api<{ items: Memory[] }>(memoryPath, { signal: controller.signal }).then(({ items }) => {
      if (!controller.signal.aborted) { setMemoryItems(items); setLoadError(''); }
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setLoadError(err instanceof Error ? err.message : '无法加载项目记忆。');
    });
    return () => controller.abort();
  }, [api, listing, memoryPath, revision, loadRetry]);

  async function run(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setFailure('');
    try { await action(); }
    catch (err) { setFailure(err instanceof Error ? err.message : '保存失败，请重试。'); }
    finally { inFlight.current = false; setBusy(false); }
  }

  async function create(path: string, value: object) {
    const body = JSON.stringify(value);
    if (createKey.current?.body !== body) createKey.current = { body, key: crypto.randomUUID() };
    await api(path, { method: 'POST', body, headers: createHeaders(createKey.current.key) });
    createKey.current = null;
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      if (state.kind === 'move') {
        await api('/v1/conversations/' + state.conversation.id + '/project', { method: 'PUT', body: JSON.stringify({
          projectId: destination || null, expectedProjectId: state.conversation.projectId ?? null,
        }) });
      } else if (state.kind === 'settings') {
        if (project) await api(projectPath, { method: 'PATCH', body: JSON.stringify({ name, instructions, revision: project.revision }) });
        else await create('/v1/projects', { name, instructions });
      } else {
        if (memoryEditor) {
          await api(memoryPath + '/' + memoryEditor.id, { method: 'PATCH', body: JSON.stringify({ content, revision: memoryEditor.revision }) });
        } else {
          await create(memoryPath, { content, ...(state.kind === 'save' && { conversationId: state.conversationId, messageId: state.messageId }) });
        }
        if (listing) { setMemoryEditor(undefined); setContent(''); setLoadRetry((n) => n + 1); }
      }
      refresh();
      showToast('已保存');
      if (!listing) close(state.kind === 'move');
    });
  }

  function archive() {
    if (!project) return;
    void run(async () => {
      await api(projectPath, { method: 'PATCH', body: JSON.stringify({ archived: !project.archived, revision: project.revision }) });
      refresh();
      showToast(project.archived ? '项目已恢复' : '项目已归档');
      close();
    });
  }

  let title = '项目记忆';
  if (state.kind === 'move') title = '移动会话';
  else if (state.kind === 'settings') title = project ? '项目设置' : '新建项目';
  else if (state.kind === 'save') title = '保存为项目记忆';

  return <dialog ref={dialog} className="profile-dialog cloud-project-dialog" aria-labelledby={titleID}
    onCancel={(event) => { event.preventDefault(); if (!inFlight.current) close(); }} onKeyDown={(event) => event.stopPropagation()}>
    <div className="profile-heading">
      <h2 id={titleID} className="dialog-title-with-icon"><Folder size={17} aria-hidden="true" />{title}</h2>
      <button type="button" className="icon-button" aria-label="关闭" disabled={busy} onClick={() => close()}><X size={18} /></button>
    </div>
    <form className="account-form" onSubmit={submit}>
      {state.kind === 'settings' && <>
        <label>项目名称<input autoFocus required maxLength={100} value={name} onChange={(event) => setName(event.target.value)} disabled={busy || archived} /></label>
        <label>项目指令<textarea rows={4} maxLength={4000} value={instructions} onChange={(event) => setInstructions(event.target.value)} disabled={busy || archived} /></label>
      </>}
      {state.kind === 'move' && <>
        <label>移动到<select autoFocus value={destination} onChange={(event) => setDestination(event.target.value)} disabled={busy}>
          <option value="">独立会话</option>
          {projects.filter(({ archived, id }) => !archived || id === state.conversation.projectId).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select></label>
        <small className="muted">{destination ? (state.conversation.projectReferenceEnabled === false ? '这段会话已关闭项目引用。' : '目标项目可引用这段会话的用户原话。') : '移出后，原项目不再自动引用这段会话。'}</small>
      </>}
      {listing && <>
        {loadError && <p className="field-error" role="alert">{loadError} <button type="button" onClick={() => setLoadRetry((n) => n + 1)}>重试</button></p>}
        {!memoryItems && !loadError && <p className="muted" role="status">正在加载项目记忆…</p>}
        {memoryItems?.length === 0 && <p className="muted">还没有已保存的记忆。</p>}
        {!!memoryItems?.length && <ul className="cloud-memory-list">{memoryItems.map((item) => <li key={item.id}>
          <p>{item.content}</p>
          {item.inactive && <span className="muted">已停用，来源已移出项目</span>}
          <div className="confirm-actions">
            {item.conversationId && <button type="button" onClick={() => { close(); openConversation(item.conversationId!, item.messageId); }}>查看来源</button>}
            {!archived && <><button type="button" disabled={busy} onClick={() => { setMemoryEditor(item); setContent(item.content); }}>编辑</button>
              <button type="button" disabled={busy} onClick={() => void run(async () => {
                await api(memoryPath + '/' + item.id, { method: 'DELETE' });
                if (memoryEditor?.id === item.id) { setMemoryEditor(undefined); setContent(''); }
                setLoadRetry((n) => n + 1);
                refresh();
              })}>删除</button></>}
          </div>
        </li>)}</ul>}
        {!archived && memoryEditor === undefined && <button type="button" onClick={() => { setMemoryEditor(null); setContent(''); }}>
          <Plus size={15} aria-hidden="true" /> 新增记忆
        </button>}
      </>}
      {(state.kind === 'save' || listing && memoryEditor !== undefined) && <>
        <label>记忆内容<textarea autoFocus required rows={4} value={content} maxLength={4000}
          onChange={(event) => setContent(event.target.value)} disabled={busy} /></label>
        {listing && <button type="button" disabled={busy} onClick={() => { setMemoryEditor(undefined); setContent(''); }}>取消编辑</button>}
      </>}
      {failure && <p className="field-error" role="alert">{failure}</p>}
      <div className="confirm-actions">
        {state.kind === 'settings' && project && <button type="button" disabled={busy} onClick={archive}>{archived ? '恢复项目' : '归档项目'}</button>}
        <button type="button" disabled={busy} onClick={() => close()}>{listing ? '关闭' : '取消'}</button>
        {(!listing || memoryEditor !== undefined) && !archived && <button type="submit" className="primary" disabled={busy ||
          (state.kind === 'settings' ? !name.trim() : state.kind === 'move' ? destination === (state.conversation.projectId ?? '') : !content.trim())}>
          {busy ? '保存中…' : state.kind === 'move' ? '移动' : '保存'}
        </button>}
      </div>
    </form>
  </dialog>;
}
