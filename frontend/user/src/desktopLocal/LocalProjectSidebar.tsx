import { useState, type KeyboardEventHandler, type RefObject } from 'react';
import { Archive, CirclePlus, Folder, FolderOpen, FolderPlus, MoreHorizontal, Plus, X } from 'lucide-react';
import { Brand } from '../Brand';
import { DesktopModeSwitch } from './DesktopModeSwitch';
import { formatRelativeTime } from './localUiHelpers';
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
  const [archiveOpen, setArchiveOpen] = useState(false);
  const projects = view?.projects.filter((project) => !project.archived) ?? [];
  const archive = view?.projects.filter((project) => project.archived || project.sessions.some((session) => session.archived)) ?? [];
  const activeProject = projects.find((project) => project.id === view?.projectId) ?? projects[0];
  const openProject = (id: string) => setCollapsed((current) => ({ ...current, [id]: false }));

  async function restore(action: LocalAction, projectId: string, focusId: string) {
    if (!await run(action)) return;
    openProject(projectId);
    restoreFocus(() => document.getElementById(focusId));
  }

  return <aside id="conversation-history" className="sidebar local-sidebar" aria-label="项目与会话" hidden={!visible}
    role={drawer ? 'dialog' : undefined} aria-modal={drawer && visible || undefined} onKeyDown={onKeyDown}>
    <div className="history-heading">
      <Brand />
      <button ref={closeRef} className="icon-button" type="button" aria-label="收起项目与会话" onClick={close}><X size={18} /></button>
    </div>
    <DesktopModeSwitch mode="local" />
    <button
      type="button"
      className="local-new-session-btn"
      disabled={!view || busy}
      onClick={(event) => {
        if (activeProject) {
          openProject(activeProject.id);
          createSession(activeProject.id);
        } else {
          edit({ type: 'create-project', id: crypto.randomUUID() }, event.currentTarget);
        }
      }}
    >
      <CirclePlus size={15} aria-hidden="true" />
      <span>{activeProject ? '新会话' : '新建项目'}</span>
    </button>
    {error && <p className="error" role="alert">{error}</p>}
    <nav className="history-scroll local-project-list" aria-label="工作区与会话列表">
      <div className="local-section-header">
        <span>工作区</span>
        <div className="local-section-actions">
          {archive.length > 0 && (
            <button
              type="button"
              className="icon-button local-section-icon"
              aria-label="查看已归档"
              aria-expanded={archiveOpen}
              aria-controls="local-archive-panel"
              title={`已归档（${archive.length}）`}
              onClick={() => setArchiveOpen((open) => !open)}
            >
              <Archive size={14} aria-hidden="true" />
            </button>
          )}
          <button
            id="local-new-project"
            type="button"
            className="icon-button local-section-icon"
            aria-label="新建项目"
            title="新建项目"
            disabled={!view || busy}
            onClick={(event) => edit({ type: 'create-project', id: crypto.randomUUID() }, event.currentTarget)}
          >
            <FolderPlus size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      {view && !projects.length && <p className="muted history-empty">暂无工作区项目</p>}

      {projects.map((project) => {
        const isCurrentProject = project.id === view?.projectId;
        const expanded = !collapsed[project.id];
        const sessions = project.sessions.filter((session) => !session.archived);
        return <section key={project.id} className="local-ws-group" aria-labelledby={`local-project-${project.id}`}>
          <div className="local-ws-row" data-active={isCurrentProject || undefined}>
            <button
              id={`local-project-${project.id}`}
              className="local-ws-entry"
              type="button"
              disabled={busy}
              title={project.workspacePath ? `${project.name} · ${project.workspacePath}` : project.name}
              aria-current={isCurrentProject ? 'true' : undefined}
              aria-expanded={expanded}
              onClick={() => {
                if (isCurrentProject) {
                  setCollapsed((current) => ({ ...current, [project.id]: expanded }));
                } else {
                  openProject(project.id);
                  void run({ type: 'select-project', id: project.id });
                }
              }}
            >
              {expanded ? <FolderOpen size={15} aria-hidden="true" /> : <Folder size={15} aria-hidden="true" />}
              <span>{project.name}</span>
            </button>
            <div className="local-row-actions">
              <button
                type="button"
                className="icon-button local-row-action"
                aria-label={`在 ${project.name} 中新建会话`}
                title="新建会话"
                disabled={busy}
                onClick={() => {
                  openProject(project.id);
                  createSession(project.id);
                }}
              >
                <Plus size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-button local-row-action"
                aria-label={`项目设置 ${project.name}`}
                title="项目设置"
                disabled={busy}
                onClick={(event) => edit({ type: 'edit-project', id: project.id, name: project.name, instructions: project.instructions }, event.currentTarget)}
              >
                <MoreHorizontal size={14} aria-hidden="true" />
              </button>
            </div>
          </div>

          <div id={`local-children-${project.id}`} className="local-session-list" hidden={!expanded}>
            {sessions.map((session) => {
              const isCurrentSession = session.id === view?.sessionId;
              const timeText = formatRelativeTime(session.lastActiveAt);
              return <div key={session.id} className="local-session-row" data-active={isCurrentSession || undefined}>
                <button
                  id={`local-session-${session.id}`}
                  className="local-session-entry"
                  type="button"
                  title={session.title}
                  disabled={busy}
                  aria-current={isCurrentSession ? 'page' : undefined}
                  onClick={() => selectSession(session.id)}
                >
                  <span className="local-session-title">{session.title}</span>
                  {timeText && <span className="local-session-time">{timeText}</span>}
                </button>
                <div className="local-row-actions">
                  <button
                    type="button"
                    className="icon-button local-row-action"
                    aria-label={`会话设置 ${session.title}`}
                    title="会话设置"
                    disabled={busy}
                    onClick={(event) => edit({ type: 'manage-session', id: session.id, title: session.title }, event.currentTarget)}
                  >
                    <MoreHorizontal size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>;
            })}
          </div>
        </section>;
      })}

      {archive.length > 0 && archiveOpen && (
        <section id="local-archive-panel" className="local-archive-panel" aria-label="已归档项目与会话">
          <p className="local-archive-title">已归档</p>
          {archive.map((project) => (
            <div key={project.id} className="local-archive-group">
              {project.archived ? (
                <div className="local-archive-item">
                  <span title={project.name}>{project.name}</span>
                  <button
                    type="button"
                    className="local-archive-restore"
                    disabled={busy}
                    onClick={() => void restore({ type: 'restore-project', id: project.id }, project.id, `local-project-${project.id}`)}
                  >
                    恢复项目
                  </button>
                </div>
              ) : (
                project.sessions.filter((session) => session.archived).map((session) => (
                  <div key={session.id} className="local-archive-item">
                    <span title={`${project.name} / ${session.title}`}>{session.title}</span>
                    <button
                      type="button"
                      className="local-archive-restore"
                      disabled={busy}
                      onClick={() => void restore({ type: 'restore-session', id: session.id }, project.id, `local-session-${session.id}`)}
                    >
                      恢复
                    </button>
                  </div>
                ))
              )}
            </div>
          ))}
        </section>
      )}
    </nav>
  </aside>;
}
