import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LocalExecution, LocalProject, LocalSession, LocalTurn, LocalView, TurnScope } from '../../frontend/user/src/desktopLocal/contract';
import { workspaceIdentity, type WorkspaceSnapshot } from './local-permissions';
import type { ModelRun } from './local-model-contract';
import { historyExecution, historyModelRun } from './local-history';
import { LocalInputError } from './local-workspace';

type ProjectRow = Omit<LocalProject, 'sessions' | 'archived'> & { archived: number };
type SessionRow = Omit<LocalSession, 'archived' | 'cloudSessionId' | 'lastActiveAt'> & {
  archived: number;
  cloudSessionId: string | null;
  lastActiveAt: string | null;
};
type TurnRow = Omit<LocalTurn, 'messages' | 'cancelled' | 'modelRun' | 'modelAttempts'> & { seq: number; cancelled: number };
type MessageRow = LocalTurn['messages'][number] & { turnId: string };

function text(value: unknown, label: string, limit: number, required = true): string {
  if (typeof value !== 'string' || value.length > limit || value.includes('\0') || (required && !value.trim())) {
    throw new LocalInputError(`${label}须为${required ? '非空文本，且' : ''}最多 ${limit} 个字符。`);
  }
  return required ? value.trim() : value;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)) {
    throw new LocalInputError('本地记录标识无效。');
  }
  return value;
}

function folderDisplayName(directory: string): string {
  const trimmed = directory.replace(/[\\/]+$/u, '');
  const raw = basename(trimmed || directory).trim() || directory.trim() || '工作区';
  return Array.from(raw).slice(0, 120).join('');
}

export class LocalStore {
  private readonly db: DatabaseSync;

  constructor(fileName: string) {
    mkdirSync(dirname(fileName), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(fileName);
    try {
      const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
      if (version === 0) {
        this.transaction(() => this.db.exec(`
          CREATE TABLE projects (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, instructions TEXT NOT NULL,
            workspace_path TEXT, archived INTEGER NOT NULL DEFAULT 0,
            selected_session_id TEXT
          ) STRICT;
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
            title TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0
          ) STRICT;
          CREATE INDEX sessions_project ON sessions(project_id);
          CREATE TABLE turns (
            seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
            session_id TEXT NOT NULL REFERENCES sessions(id),
            workspace_path TEXT, instructions TEXT NOT NULL, created_at TEXT NOT NULL
          ) STRICT;
          CREATE INDEX turns_session ON turns(session_id);
          CREATE TABLE messages (
            seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
            turn_id TEXT NOT NULL REFERENCES turns(id),
            role TEXT NOT NULL CHECK (role IN ('user', 'assistant')), content TEXT NOT NULL
          ) STRICT;
          CREATE INDEX messages_turn ON messages(turn_id);
          CREATE TABLE selection (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            project_id TEXT REFERENCES projects(id)
          ) STRICT;
          INSERT INTO selection (singleton) VALUES (1);
          PRAGMA user_version = 1;
        `));
      } else if (version !== 1 && version !== 2 && version !== 3 && version !== 4) {
        throw new LocalInputError('本地记录版本不受支持。请使用创建这些记录的版本打开。');
      }
      if (version === 0 || version === 1) {
        this.transaction(() => this.db.exec(`
          ALTER TABLE turns ADD COLUMN workspace_identity TEXT;
          ALTER TABLE turns ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0;
          CREATE TABLE local_executions (
            id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(id), record TEXT NOT NULL
          ) STRICT;
          CREATE INDEX local_executions_turn ON local_executions(turn_id);
          PRAGMA user_version = 2;
        `));
      }
      if (version !== 3 && version !== 4) {
        this.transaction(() => this.db.exec(`
          CREATE TABLE local_model_runs (
            seq INTEGER PRIMARY KEY,
            id TEXT NOT NULL UNIQUE,
            turn_id TEXT NOT NULL REFERENCES turns(id),
            status TEXT NOT NULL,
            record TEXT NOT NULL
          ) STRICT;
          CREATE INDEX local_model_runs_turn ON local_model_runs(turn_id, seq);
          PRAGMA user_version = 3;
        `));
      }
      if (version !== 4) {
        this.transaction(() => {
          this.db.exec(`
            CREATE TABLE harness_device (id TEXT PRIMARY KEY) STRICT;
            CREATE TABLE harness_sessions (
              session_id TEXT PRIMARY KEY REFERENCES sessions(id), origin TEXT NOT NULL, remote_id TEXT NOT NULL
            ) STRICT;
            CREATE TABLE harness_steps (
              turn_id TEXT NOT NULL REFERENCES turns(id), remote_id TEXT NOT NULL, id TEXT NOT NULL,
              PRIMARY KEY (turn_id, remote_id)
            ) STRICT;
            PRAGMA user_version = 4;
          `);
          this.db.prepare('INSERT INTO harness_device (id) VALUES (?)').run(randomUUID());
        });
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  view(): LocalView {
    const projects = (this.db.prepare(`
      SELECT id, name, instructions, workspace_path AS workspacePath, archived FROM projects ORDER BY rowid
    `).all() as ProjectRow[]).map((project): LocalProject => ({
      ...project, archived: Boolean(project.archived), sessions: [],
    }));
    const projectsById = new Map(projects.map((project) => [project.id, project]));
    const sessions = this.db.prepare(`
      SELECT s.id, s.project_id AS projectId, s.title, s.archived, h.remote_id AS cloudSessionId,
        (SELECT MAX(t.created_at) FROM turns t WHERE t.session_id = s.id) AS lastActiveAt
      FROM sessions s LEFT JOIN harness_sessions h ON h.session_id = s.id ORDER BY s.rowid
    `).all() as unknown as SessionRow[];
    for (const { cloudSessionId, lastActiveAt, archived, ...session } of sessions) {
      projectsById.get(session.projectId)?.sessions.push({
        ...session,
        archived: Boolean(archived),
        ...(cloudSessionId ? { cloudSessionId } : {}),
        ...(lastActiveAt ? { lastActiveAt } : {}),
      });
    }
    const { projectId, sessionId } = this.db.prepare(`
      SELECT p.id AS projectId, s.id AS sessionId
      FROM selection
      LEFT JOIN projects p ON p.id = selection.project_id AND p.archived = 0
      LEFT JOIN sessions s ON s.id = p.selected_session_id AND s.project_id = p.id AND s.archived = 0
    `).get() as Pick<LocalView, 'projectId' | 'sessionId'>;
    return { projects, projectId, sessionId, turns: sessionId ? this.readContext(sessionId).turns : [] };
  }

  // An invocation for an existing turn reads its original instructions and directory.
  // Callers must check that recorded directory again before using it for execution.
  readContext(sessionId: string, turnId?: string) {
    const session = this.session(sessionId);
    const project = this.project(session.projectId);
    const turn = turnId ? this.db.prepare(`
      SELECT seq, workspace_path AS workspacePath, instructions FROM turns WHERE id = ? AND session_id = ?
    `).get(turnId, session.id) as Pick<TurnRow, 'seq' | 'workspacePath' | 'instructions'> | undefined : undefined;
    if (turnId && !turn) throw new LocalInputError('该轮次不属于当前会话。');

    const through = turn?.seq ?? Number.MAX_SAFE_INTEGER;
    const turns = this.db.prepare(`
      SELECT id, workspace_path AS workspacePath, instructions, created_at AS createdAt, cancelled
      FROM turns WHERE session_id = ? AND seq <= ? ORDER BY seq
    `).all(session.id, through) as Omit<TurnRow, 'seq'>[];
    const messages = this.db.prepare(`
      SELECT m.id, m.turn_id AS turnId, m.role, m.content
      FROM messages m JOIN turns t ON t.id = m.turn_id
      WHERE t.session_id = ? AND t.seq <= ? ORDER BY t.seq, m.seq
    `).all(session.id, through) as MessageRow[];
    const byTurn = new Map(turns.map((row): [string, LocalTurn] => [row.id, { ...row, cancelled: Boolean(row.cancelled), messages: [] }]));
    for (const { turnId: key, ...message } of messages) byTurn.get(key)?.messages.push(message);
    const modelRuns = this.db.prepare(`
      SELECT r.id, r.turn_id AS turnId, r.status, json_extract(r.record, '$.modelId') AS modelId,
        json_extract(r.record, '$.previousId') AS previousId, json_extract(r.record, '$.message') AS message,
        json_extract(r.record, '$.code') AS code, json_extract(r.record, '$.startedAt') AS startedAt,
        json_extract(r.record, '$.finishedAt') AS finishedAt,
        json_extract(r.record, '$.harness.remoteTurnId') AS remoteTurnId,
        json_extract(r.record, '$.clarification') AS clarificationJson,
        json_extract(r.record, '$.webSources') AS webSourcesJson,
        json_extract(r.record, '$.attachedBrowserPage') AS attachedBrowserPageJson,
        json_extract(r.record, '$.harness.clarificationReply.turnId') AS clarificationReplyTo
      FROM local_model_runs r JOIN turns t ON t.id = r.turn_id
      WHERE t.session_id = ? AND t.seq <= ? ORDER BY r.seq
    `).all(session.id, through) as unknown as (NonNullable<LocalTurn['modelRun']> & {
      turnId: string;
      clarificationJson?: string | null;
      webSourcesJson?: string | null;
      attachedBrowserPageJson?: string | null;
    })[];
    for (const { turnId: key, clarificationJson, webSourcesJson, attachedBrowserPageJson, ...modelRun } of modelRuns) {
      if (typeof clarificationJson === 'string' && clarificationJson) {
        try {
          modelRun.clarification = JSON.parse(clarificationJson);
        } catch {
          // Ignore malformed legacy clarification records.
        }
      }
      if (typeof webSourcesJson === 'string' && webSourcesJson) {
        try {
          modelRun.webSources = JSON.parse(webSourcesJson);
        } catch {
          // Ignore malformed legacy web source records.
        }
      }
      if (typeof attachedBrowserPageJson === 'string' && attachedBrowserPageJson) {
        try {
          modelRun.attachedBrowserPage = JSON.parse(attachedBrowserPageJson);
        } catch {
          // Ignore malformed legacy browser page records.
        }
      }
      const current = byTurn.get(key)!;
      (current.modelAttempts ??= []).push(modelRun);
      current.modelRun = modelRun;
    }
    return {
      projectId: project.id, sessionId: session.id,
      workspacePath: turn ? turn.workspacePath : project.workspacePath,
      instructions: turn ? turn.instructions : project.instructions,
      turns: [...byTurn.values()],
    };
  }

  executionScope(scope: TurnScope, requireActive = true): WorkspaceSnapshot {
    const session = this.session(scope.sessionId);
    const turn = this.db.prepare(`
      SELECT workspace_path AS path, workspace_identity AS identity, cancelled FROM turns WHERE id = ? AND session_id = ?
    `).get(id(scope.turnId), session.id) as (WorkspaceSnapshot & { cancelled: number }) | undefined;
    if (!turn) throw new LocalInputError('该轮次不属于当前会话。');
    if (requireActive) {
      this.activeProject(session.projectId);
      if (session.archived) throw new LocalInputError('请先恢复会话。');
      if (turn.cancelled) throw new LocalInputError('本轮已取消。请在新轮次继续。');
    }
    return { path: turn.path, identity: turn.identity };
  }

  cancelExecution(scope: TurnScope): void {
    this.executionScope(scope, false);
    this.db.prepare('UPDATE turns SET cancelled = 1 WHERE id = ?').run(scope.turnId);
  }

  execution(key: unknown): LocalExecution | undefined {
    const row = this.db.prepare('SELECT record FROM local_executions WHERE id = ?').get(id(key));
    return row && JSON.parse(String(row.record));
  }

  executions(sessionId?: string): LocalExecution[] {
    const rows = sessionId === undefined
      ? this.db.prepare("SELECT record FROM local_executions WHERE json_extract(record, '$.state') IN ('started','pending','allowed','running','stopping')").all()
      : this.db.prepare(`
        SELECT e.record FROM local_executions e JOIN turns t ON t.id = e.turn_id WHERE t.session_id = ? ORDER BY e.rowid
      `).all(this.session(sessionId).id);
    return rows.map(({ record }) => JSON.parse(String(record)));
  }

  saveExecution(record: LocalExecution): void {
    this.db.prepare(`
      INSERT INTO local_executions(id, turn_id, record) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET record = excluded.record
    `).run(record.id, record.turnId, JSON.stringify(historyExecution(record)));
  }

  modelRun(key: string): ModelRun | undefined {
    const row = this.db.prepare('SELECT record FROM local_model_runs WHERE id = ?').get(id(key));
    return row && JSON.parse(String(row.record));
  }

  latestModelRun(scope: TurnScope): ModelRun | undefined {
    this.executionScope(scope, false);
    const row = this.db.prepare('SELECT record FROM local_model_runs WHERE turn_id = ? ORDER BY seq DESC LIMIT 1').get(scope.turnId);
    return row && JSON.parse(String(row.record));
  }

  unfinishedModelRuns(): ModelRun[] {
    return this.db.prepare("SELECT record FROM local_model_runs WHERE status = 'running' OR json_extract(record, '$.harness.cancelPending') = 1").all()
      .map(({ record }) => JSON.parse(String(record)));
  }

  saveModelRun(run: ModelRun): void {
    this.db.prepare(`
      INSERT INTO local_model_runs(id,turn_id,status,record) VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status,record=excluded.record
    `).run(run.id, run.turnId, run.status, JSON.stringify(historyModelRun(run)));
  }

  beginModelRun(run: ModelRun, content?: string): void {
    this.transaction(() => {
      if (content !== undefined) this.appendTurn(id(run.turnId), this.session(run.sessionId), text(content, '消息', 100000));
      this.executionScope(run);
      if (content !== undefined && this.latestModelRun(run)) throw new LocalInputError('该轮次已开始模型执行。');
      this.saveModelRun(run);
    });
  }

  commitModelStep(run: ModelRun, event: LocalExecution, answer?: string): void {
    this.transaction(() => {
      this.executionScope(run);
      if (answer !== undefined) {
        this.db.prepare("INSERT INTO messages (id,turn_id,role,content) VALUES (?,?,'assistant',?)")
          .run(randomUUID(), run.turnId, answer);
      }
      this.saveExecution(event);
      this.saveModelRun(run);
    });
  }

  harnessDevice(): string {
    return String(this.db.prepare('SELECT id FROM harness_device').get()!.id);
  }

  harnessSession(sessionId: string, origin: string) {
    const binding = this.db.prepare('SELECT origin,remote_id AS remoteId FROM harness_sessions WHERE session_id=?').get(this.session(sessionId).id);
    if (binding && binding.origin !== origin) throw new LocalInputError('请切回会话原服务器。');
    return binding ? String(binding.remoteId) : undefined;
  }

  bindHarnessRun(run: ModelRun) {
    this.transaction(() => {
      const current = this.harnessSession(run.sessionId, run.origin);
      if (current && current !== run.harness!.remoteSessionId) throw new LocalInputError('云端会话标识不匹配。');
      this.db.prepare('INSERT INTO harness_sessions (session_id,origin,remote_id) VALUES (?,?,?) ON CONFLICT DO NOTHING')
        .run(run.sessionId, run.origin, run.harness!.remoteSessionId!);
      this.saveModelRun(run);
    });
  }

  cloudExecutionId(turnId: string, remoteId: string) {
    const existing = this.db.prepare('SELECT id FROM harness_steps WHERE turn_id=? AND remote_id=?').get(turnId, remoteId);
    if (existing) return String(existing.id);
    const id = randomUUID();
    this.db.prepare('INSERT INTO harness_steps (turn_id,remote_id,id) VALUES (?,?,?)').run(turnId, remoteId, id);
    return id;
  }

  finishHarnessRun(run: ModelRun, answer?: string) {
    this.transaction(() => {
      if (answer !== undefined) {
        this.db.prepare("INSERT INTO messages (id,turn_id,role,content) VALUES (?,?,'assistant',?) ON CONFLICT(id) DO NOTHING")
          .run(run.id, run.turnId, answer);
      }
      this.saveModelRun(run);
    });
  }

  workspacePath(projectId: unknown): string | null {
    return this.activeProject(projectId).workspacePath;
  }

  setWorkspace(projectId: unknown, directory: string | null): LocalView {
    return this.transaction(() => {
      const project = this.activeProject(projectId);
      const nextName = directory && project.workspacePath && project.name === folderDisplayName(project.workspacePath)
        ? folderDisplayName(directory)
        : project.name;
      this.db.prepare('UPDATE projects SET workspace_path = ?, name = ? WHERE id = ?').run(directory, nextName, project.id);
      return this.view();
    });
  }

  openWorkspace(directory: string): LocalView {
    const cleanDir = text(directory, '工作区路径', 4096);
    const name = folderDisplayName(cleanDir);
    return this.transaction(() => {
      const existing = this.db.prepare(`
        SELECT id, archived, selected_session_id AS selectedSessionId
        FROM projects WHERE workspace_path = ? ORDER BY archived ASC, rowid DESC LIMIT 1
      `).get(cleanDir) as { id: string; archived: number; selectedSessionId: string | null } | undefined;

      let projectId: string;
      let targetSessionId: string | null = null;
      if (existing) {
        projectId = existing.id;
        if (existing.archived) {
          this.db.prepare('UPDATE projects SET archived = 0 WHERE id = ?').run(projectId);
        }
        if (existing.selectedSessionId) {
          const activeSelected = this.db.prepare(
            'SELECT id FROM sessions WHERE id = ? AND project_id = ? AND archived = 0',
          ).get(existing.selectedSessionId, projectId) as { id: string } | undefined;
          if (activeSelected) targetSessionId = activeSelected.id;
        }
        if (!targetSessionId) {
          const latestActive = this.db.prepare(
            'SELECT id FROM sessions WHERE project_id = ? AND archived = 0 ORDER BY rowid DESC LIMIT 1',
          ).get(projectId) as { id: string } | undefined;
          if (latestActive) targetSessionId = latestActive.id;
        }
      } else {
        projectId = randomUUID();
        this.db.prepare('INSERT INTO projects(id, name, instructions, workspace_path, archived) VALUES (?, ?, ?, ?, 0)')
          .run(projectId, name, '', cleanDir);
      }

      if (!targetSessionId) {
        targetSessionId = randomUUID();
        this.db.prepare('INSERT INTO sessions(id, project_id, title, archived) VALUES (?, ?, ?, 0)')
          .run(targetSessionId, projectId, '新会话');
      }
      this.db.prepare('UPDATE projects SET selected_session_id = ? WHERE id = ?').run(targetSessionId, projectId);
      this.selectProject(projectId);
      return this.view();
    });
  }

  update(raw: unknown): LocalView {
    if (!raw || typeof raw !== 'object') throw new LocalInputError('操作参数无效。');
    const action = raw as Record<string, unknown>;
    // Each command and its resulting selection are committed together.
    return this.transaction(() => {
      this.apply(action);
      return this.view();
    });
  }

  private apply(action: Record<string, unknown>): void {
    const key = id(action.id);
    switch (action.type) {
      case 'create-project': {
        const name = text(action.name, '项目名称', 120);
        const instructions = text(action.instructions, '项目指令', 20000, false);
        this.db.prepare('INSERT INTO projects(id, name, instructions) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING').run(key, name, instructions);
        this.selectProject(this.activeProject(key).id);
        return;
      }
      case 'edit-project': {
        this.activeProject(key);
        this.db.prepare('UPDATE projects SET name = ?, instructions = ? WHERE id = ?')
          .run(text(action.name, '项目名称', 120), text(action.instructions, '项目指令', 20000, false), key);
        return;
      }
      case 'select-project':
        this.selectProject(this.activeProject(key).id);
        return;
      case 'archive-project':
        this.project(key);
        this.db.prepare('UPDATE projects SET archived = 1 WHERE id = ?').run(key);
        this.db.prepare('UPDATE selection SET project_id = NULL WHERE project_id = ?').run(key);
        return;
      case 'restore-project':
        this.project(key);
        this.db.prepare('UPDATE projects SET archived = 0 WHERE id = ?').run(key);
        this.selectProject(key);
        return;
      case 'unbind-workspace':
        this.activeProject(key);
        this.db.prepare('UPDATE projects SET workspace_path = NULL WHERE id = ?').run(key);
        return;
      case 'create-session': {
        const project = this.activeProject(action.projectId);
        this.db.prepare('INSERT INTO sessions(id, project_id, title) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING')
          .run(key, project.id, text(action.title, '会话名称', 120));
        const session = this.session(key);
        if (session.projectId !== project.id) throw new LocalInputError('会话标识已被占用。');
        this.selectSession(session);
        return;
      }
      case 'rename-session': {
        const session = this.session(key);
        this.activeProject(session.projectId);
        if (session.archived) throw new LocalInputError('请先恢复会话。');
        this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(text(action.title, '会话名称', 120), key);
        return;
      }
      case 'select-session':
        this.selectSession(this.session(key));
        return;
      case 'archive-session': {
        const session = this.session(key);
        this.activeProject(session.projectId);
        this.db.prepare('UPDATE sessions SET archived = 1 WHERE id = ?').run(key);
        this.db.prepare('UPDATE projects SET selected_session_id = NULL WHERE selected_session_id = ? AND id = ?').run(key, session.projectId);
        return;
      }
      case 'restore-session': {
        const session = this.session(key);
        this.activeProject(session.projectId);
        this.db.prepare('UPDATE sessions SET archived = 0 WHERE id = ?').run(key);
        this.selectSession({ ...session, archived: 0 });
        return;
      }
      case 'append-turn':
        this.appendTurn(key, this.session(action.sessionId), text(action.content, '消息', 100000));
        return;
      default:
        throw new LocalInputError('未知的本地操作。');
    }
  }

  private appendTurn(turnId: string, session: SessionRow, content: string): void {
    const existing = this.db.prepare(`
      SELECT t.session_id AS sessionId, m.content
      FROM turns t JOIN messages m ON m.turn_id = t.id AND m.role = 'user' WHERE t.id = ?
    `).get(turnId);
    if (existing) {
      if (existing.sessionId !== session.id || existing.content !== content) throw new LocalInputError('轮次标识已被占用。');
      return;
    }
    const project = this.activeProject(session.projectId);
    if (session.archived) throw new LocalInputError('请先恢复会话。');
    this.db.prepare('INSERT INTO turns(id, session_id, workspace_path, instructions, created_at, workspace_identity) VALUES (?, ?, ?, ?, ?, ?)')
      .run(turnId, session.id, project.workspacePath, project.instructions, new Date().toISOString(), workspaceIdentity(project.workspacePath));
    this.db.prepare("INSERT INTO messages(id, turn_id, role, content) VALUES (?, ?, 'user', ?)").run(randomUUID(), turnId, content);
  }

  private session(sessionId: unknown): SessionRow {
    const session = this.db.prepare('SELECT id, project_id AS projectId, title, archived FROM sessions WHERE id = ?')
      .get(id(sessionId)) as SessionRow | undefined;
    if (!session) throw new LocalInputError('会话不存在。');
    return session;
  }

  private project(projectId: unknown): ProjectRow {
    const project = this.db.prepare(`
      SELECT id, name, instructions, workspace_path AS workspacePath, archived
      FROM projects WHERE id = ?
    `).get(id(projectId)) as ProjectRow | undefined;
    if (!project) throw new LocalInputError('项目不存在。');
    return project;
  }

  private activeProject(projectId: unknown): ProjectRow {
    const project = this.project(projectId);
    if (project.archived) throw new LocalInputError('请先恢复项目。');
    return project;
  }

  private selectProject(projectId: string): void {
    this.db.prepare('UPDATE selection SET project_id = ? WHERE singleton = 1').run(projectId);
  }

  private selectSession(session: SessionRow): void {
    this.activeProject(session.projectId);
    if (session.archived) throw new LocalInputError('请先恢复会话。');
    this.db.prepare('UPDATE projects SET selected_session_id = ? WHERE id = ?').run(session.id, session.projectId);
    this.selectProject(session.projectId);
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
