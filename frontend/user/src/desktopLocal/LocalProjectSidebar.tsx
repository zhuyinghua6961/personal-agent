import { useState, type KeyboardEventHandler, type RefObject } from 'react';
import { Archive, ChevronRight, Folder, MessageSquare, Plus, Settings2, X } from 'lucide-react';
import { Brand } from '../Brand';
import type { LocalAction, LocalView } from './contract';

export type LocalEditor =
  | { type: 'create-project'; id: string }
  | { type: 'edit-project'; id: string; name: string; instructions: string }
  | { type: 'manage-session'; id: string; title: string };

export type OpenEditor = (editor: LocalEditor, trigger: HTMLButtonElement) => void;
type RunAction = (action: LocalAction) => Promise<boolean>;

export function LocalProjectSidebar({ view, visible, drawer, close, closeRef, busy, error, run, restoreFocus, edit, createSession, selectSession, onKeyDown }: {
  view?: LocalView;
  visible: boolean;
  drawer: boolean;
  close: () => void;
  closeRef: RefObject<HTMLButtonElement | null>;
  busy: boolean;
  error: string;
  run: RunAction;
  edit: OpenEditor;
  restoreFocus: (target: () => HTMLElement | null) => void;
  createSession: (projectId: string) => void;
  selectSession: (sessionId: string) => void;
  onKeyDown: KeyboardEventHandler<HTMLElement>;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const projects = view?.projects.filter((project) => !project.archived) ?? [];
  const archive = view?.projects.filter((project) => project.archived || project.sessions.some((session) => session.archived)) ?? [];
  const openProject = (id: string) => setCollapsed((current) => ({ ...current, [id]: false }));

  async function restore(action: LocalAction, projectId: string, focusId: string) {
    if (!await run(action)) return;
    openProject(projectId);
    restoreFocus(() => document.getElementById(focusId));
  }

  return <aside id="conversation-history" className="sidebar" aria-label="项目与会话" hidden={!visible}
    role={drawer ? 'dialog' : undefined} aria-modal={drawer && visible || undefined} onKeyDown={onKeyDown}>
    <div className="history-heading">
      <Brand />
      <button ref={closeRef} className="icon-button" type="button" aria-label="收起项目与会话" onClick={close}><X size={18} /></button>
    </div>
    <button id="local-new-project" className="new-chat primary" type="button" disabled={!view || busy}
      onClick={(event) => edit({ type: 'create-project', id: crypto.randomUUID() }, event.currentTarget)}>
      <Plus size={16} aria-hidden="true" />新建项目
    </button>
    {error && <p className="error" role="alert">{error}</p>}
    <nav className="history-scroll local-project-list" aria-label="项目列表">
      {view && !projects.length && <p className="muted history-empty">暂无活跃项目</p>}
      {projects.map((project) => {
        const expanded = !collapsed[project.id];
        const sessions = project.sessions.filter((session) => !session.archived);
        return <section key={project.id} aria-labelledby={`local-project-${project.id}`}>
          <div className="history-row local-project-row">
            <button type="button" className="icon-button local-chevron"
              aria-label={`${expanded ? '折叠' : '展开'} ${project.name}`}
              aria-expanded={expanded} aria-controls={`local-children-${project.id}`}
              onClick={() => setCollapsed((current) => ({ ...current, [project.id]: expanded }))}>
              <ChevronRight size={15} aria-hidden="true" />
            </button>
            <button id={`local-project-${project.id}`} className="history-entry" type="button" disabled={busy}
              title={project.name} aria-current={project.id === view?.projectId ? 'true' : undefined}
              onClick={() => { openProject(project.id); void run({ type: 'select-project', id: project.id }); }}>
              <Folder size={16} aria-hidden="true" /><span>{project.name}</span>
            </button>
            <button type="button" className="icon-button local-row-settings" aria-label={`项目设置 ${project.name}`} disabled={busy}
              onClick={(event) => edit({ type: 'edit-project', id: project.id, name: project.name, instructions: project.instructions }, event.currentTarget)}><Settings2 size={15} aria-hidden="true" /></button>
          </div>
          <div id={`local-children-${project.id}`} className="local-session-list" hidden={!expanded}>
            {sessions.map((session) => <div key={session.id} className="history-row">
              <button id={`local-session-${session.id}`} className="history-entry" type="button" title={session.title} disabled={busy}
                aria-current={session.id === view?.sessionId ? 'page' : undefined} onClick={() => selectSession(session.id)}>
                <MessageSquare size={14} aria-hidden="true" /><span>{session.title}</span>
              </button>
              <button type="button" className="icon-button local-row-settings" aria-label={`会话设置 ${session.title}`} disabled={busy}
                onClick={(event) => edit({ type: 'manage-session', id: session.id, title: session.title }, event.currentTarget)}><Settings2 size={15} aria-hidden="true" /></button>
            </div>)}
            <button className="history-schedules local-add-session" type="button" disabled={busy} onClick={() => createSession(project.id)}>
              <Plus size={14} aria-hidden="true" />新建会话
            </button>
          </div>
        </section>;
      })}
      {!!archive.length && <details className="local-archive">
        <summary><Archive size={15} aria-hidden="true" />已归档</summary>
        {archive.map((project) => <div key={project.id} className="local-archive-group">
          <p title={project.name}>{project.name}</p>
          {project.archived ? <button type="button" className="history-schedules" disabled={busy}
            onClick={() => void restore({ type: 'restore-project', id: project.id }, project.id, `local-project-${project.id}`)}>恢复项目</button>
            : project.sessions.filter((session) => session.archived).map((session) => <button key={session.id} type="button"
              className="history-schedules" disabled={busy} title={`恢复 ${session.title}`}
              onClick={() => void restore({ type: 'restore-session', id: session.id }, project.id, `local-session-${session.id}`)}>
              <MessageSquare size={14} aria-hidden="true" /><span>恢复 {session.title}</span>
            </button>)}
        </div>)}
      </details>}
    </nav>
  </aside>;
}
