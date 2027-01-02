import { join } from 'node:path';
import { app, dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type {
  ArtifactRequest, CommandInvocation, CommandRetry, FileDecision, FileInvocation, FileResponse,
  LocalBrowserSnapshotRequest, LocalInteractiveBrowserAction, LocalInteractiveBrowserBounds,
  LocalInteractiveBrowserState, LocalModelCatalog, LocalModelInvocation, LocalModelProgress, LocalResult, TurnScope,
} from '../../frontend/user/src/desktopLocal/contract';
import { LocalCommands } from './local-commands';
import { CommandRunner } from './local-command-process';
import { isAppUrl } from './config';
import { LocalExecutionError, LocalExecutions, localFailure } from './local-execution';
import { checkArtifact, listWorkspaceDirectory, parseFileAction, prepareFile, previewArtifact, previewWorkspaceFile, requestedTargets, resolveInsideWorkspace } from './local-files';
import { visibleExecution, visibleFileOutput } from './local-history';
import { LocalBrowser } from './local-browser';
import { LocalBrowserController } from './local-browser-controller';
import { LocalBrowserScreenshotStore } from './local-browser-screenshots';
import { LocalHarness } from './local-harness';
import { LocalStore } from './local-store';
import { inspectWorkspace, LocalInputError, resolveWorkspace } from './local-workspace';

export const LOCAL_PATH = '/desktop/local';

export function registerLocalIpc(fileName: string, mainWindow: () => BrowserWindow | null,
  serverOrigin: () => string | undefined, proxy: (request: Request, origin: string) => Promise<Response>) {
  let store: LocalStore | undefined;
  let picking = false;
  let executionService: LocalExecutions | undefined;
  let commandService: LocalCommands | undefined;
  let modelService: LocalHarness | undefined;
  let interactiveBrowser: LocalBrowserController | undefined;
  let browserScreenshots: LocalBrowserScreenshotStore | undefined;

  function send(channel: string, value: unknown) {
    const win = mainWindow();
    if (win && !win.isDestroyed()) {
      const url = new URL(win.webContents.getURL(), 'app://personal-agent');
      if (!isAppUrl(url) || url.pathname !== LOCAL_PATH) return;
      // Persisted records are queryable if the renderer navigates before delivery.
      try { win.webContents.send(channel, value); } catch { /* frame closed */ }
    }
  }

  function notify({ sessionId }: TurnScope) {
    send('desktop:local-execution-changed', sessionId);
  }

  function browserController() {
    return interactiveBrowser ??= new LocalBrowserController(
      mainWindow,
      (state: LocalInteractiveBrowserState) => send('desktop:local-browser-state', state),
    );
  }

  function screenshotStore() {
    return browserScreenshots ??= new LocalBrowserScreenshotStore(join(app.getPath('userData'), 'local-browser-shots'));
  }

  function models(data: LocalStore) {
    return modelService ??= new LocalHarness(data, executions(data), commands(data), proxy,
      (progress: LocalModelProgress) => send('desktop:local-model-progress', progress),
      (scope) => { notify(scope); send('desktop:local-model-changed', scope); }, serverOrigin,
      new LocalBrowser(), browserController(), screenshotStore());
  }

  function executions(data: LocalStore) {
    return executionService ??= new LocalExecutions(data, notify);
  }

  function commands(data: LocalStore) {
    const helper = app.isPackaged ? join(process.resourcesPath, 'local-command-helper')
      : join(__dirname, 'local-command-helper');
    return commandService ??= new LocalCommands(data, executions(data),
      new CommandRunner(helper, app.isPackaged, process.getSystemVersion(), app.getPath('userData')), notify);
  }

  function allowed(event: IpcMainInvokeEvent, win: BrowserWindow | null): win is BrowserWindow {
    if (!win || win.isDestroyed() || win.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame) return false;
    const frame = event.senderFrame;
    if (!frame?.url) return false;
    const url = new URL(frame.url);
    return isAppUrl(url) && url.pathname === LOCAL_PATH;
  }

  function handle<T>(channel: string, run: (data: LocalStore, input: unknown, window: BrowserWindow, event: IpcMainInvokeEvent) => T | Promise<T>) {
    ipcMain.handle('desktop:local-' + channel, async (event, input: unknown): Promise<LocalResult<T>> => {
      const win = mainWindow();
      if (!allowed(event, win)) throw new Error('FORBIDDEN');
      try {
        store ??= new LocalStore(fileName);
        return { ok: true, value: await run(store, input, win, event) };
      } catch (error) {
        if (error instanceof LocalExecutionError) return { ok: false, code: error.code, message: error.message };
        if (error instanceof LocalInputError) return { ok: false, message: error.message };
        console.error('Desktop local operation failed:', channel, (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN');
        return { ok: false, message: '无法完成本地操作。请检查本机存储权限和可用空间后重试。' };
      }
    });
  }

  handle('load', (data) => {
    models(data).restore();
    return data.view();
  });
  handle('update', (data, action) => {
    const view = data.update(action);
    executions(data).invalidateInactive();
    commands(data).invalidateInactive();
    models(data).invalidateInactive();
    return view;
  });
  handle('executions', (data, sessionId) => {
    models(data);
    if (typeof sessionId !== 'string') throw new LocalInputError('会话标识无效。');
    return data.executions(sessionId).map(visibleExecution);
  });
  handle('model-catalog', async (data): Promise<LocalModelCatalog> => {
    const origin = serverOrigin();
    if (!origin) throw new LocalExecutionError('SERVER_NOT_CONFIGURED', '请先连接服务器并登录。');
    const get = async <T>(path: string, headers?: Record<string, string>): Promise<T> => {
      const response = await proxy(new Request('app://personal-agent' + path, headers ? { headers } : undefined), origin);
      const payload = await response.json().catch(() => undefined);
      if (!response.ok || !payload) throw new LocalExecutionError(payload?.error?.code ?? 'SERVER_UNAVAILABLE',
        payload?.error?.message ?? '无法读取模型目录。');
      return payload;
    };
    const [modelsPayload, skills, mcp, profile] = await Promise.all([
      get<{ models: LocalModelCatalog['models']; visionAvailable?: boolean }>('/v1/models'),
      get<{ skills: LocalModelCatalog['skills'] }>('/v1/skills').catch(() => ({ skills: [] })),
      get<{ items: LocalModelCatalog['mcp'] }>('/v1/mcp/connections').catch(() => ({ items: [] })),
      get<{ localBrowserContext?: boolean; localImageAttachments?: boolean }>('/v1/profile', {
        'X-Personal-Agent-Local-Device': data.harnessDevice(),
      }).catch(() => ({} as { localBrowserContext?: boolean; localImageAttachments?: boolean })),
    ]);
    return {
      models: modelsPayload.models,
      skills: skills.skills,
      mcp: mcp.items.map(({ id, name, enabled }) => ({ id, name, enabled })),
      visionAvailable: modelsPayload.visionAvailable === true,
      localBrowserContext: profile.localBrowserContext === true,
      localImageAttachments: profile.localImageAttachments === true,
    };
  });
  handle('start-model', (data, raw) => models(data).start(request<LocalModelInvocation>(raw), serverOrigin()));
  handle('run-file', async (data, raw) => {
    const input = request<FileInvocation>(raw);
    const action = parseFileAction(input.action);
    return visibleFileResponse(await executions(data).submit(input, input.id, action.kind, requestedTargets(action),
      (workspace, signal) => prepareFile(workspace, action, signal)));
  });
  handle('decide-file', async (data, raw) => {
    const input = request<FileDecision>(raw);
    if (input.decision !== 'allow' && input.decision !== 'deny') throw new LocalInputError('审批决定无效。');
    return visibleFileResponse(await executions(data).decide(input));
  });
  handle('command-capability', (data, raw) => commands(data).capability(request<TurnScope>(raw)));
  handle('run-command', async (data, raw) => {
    const { sessionId, turnId, id, spec } = request<CommandInvocation>(raw);
    return visibleExecution(await commands(data).start({ sessionId, turnId, id, spec }));
  });
  handle('retry-command', async (data, raw) => {
    const { sessionId, turnId, id, previousId } = request<CommandRetry>(raw);
    return visibleExecution(await commands(data).start({ sessionId, turnId, id, previousId }));
  });
  handle('cancel-turn', async (data, raw) => {
    const scope = request<TurnScope>(raw);
    executions(data).cancelTurn(scope);
    commands(data).invalidateInactive();
    await models(data).cancel(scope);
  });
  handle('mcp-confirmations', (data, raw) => models(data).confirmations(request<TurnScope>(raw)));
  handle('mcp-confirm', (data, raw) => {
    const input = request<TurnScope & { callId: string; decision: 'allow' | 'allow_conversation' | 'skip' }>(raw);
    return models(data).confirmMCP(input, input.callId, input.decision);
  });
  handle('browser-snapshot', (data, raw) => models(data).browserSnapshot(request<LocalBrowserSnapshotRequest>(raw)));
  handle('browser-snapshot-image', (data, raw) => models(data).browserSnapshotImage(request<LocalBrowserSnapshotRequest>(raw)));
  handle('browser-state', () => browserController().getState());
  handle('browser-navigate', (_data, raw) => {
    if (!raw || typeof raw !== 'object' || typeof (raw as { url?: unknown }).url !== 'string') {
      throw new LocalInputError('网址参数无效。');
    }
    return browserController().navigate((raw as { url: string }).url);
  });
  handle('browser-control', (_data, raw) => {
    if (!raw || typeof raw !== 'object' || typeof (raw as { action?: unknown }).action !== 'string') {
      throw new LocalInputError('浏览器操作参数无效。');
    }
    return browserController().control((raw as { action: LocalInteractiveBrowserAction }).action);
  });
  handle('browser-approve-private', (_data, raw) => {
    if (!raw || typeof raw !== 'object' ||
      typeof (raw as { origin?: unknown }).origin !== 'string' ||
      typeof (raw as { allow?: unknown }).allow !== 'boolean') {
      throw new LocalInputError('内网访问确认参数无效。');
    }
    const { origin, allow } = raw as { origin: string; allow: boolean };
    return browserController().approvePrivate(origin, allow);
  });
  handle('browser-sync-layout', (_data, raw) => {
    if (!raw || typeof raw !== 'object') throw new LocalInputError('浏览器布局参数无效。');
    const { visible, occluded, bounds } = raw as {
      visible?: unknown;
      occluded?: unknown;
      bounds?: LocalInteractiveBrowserBounds;
    };
    browserController().syncLayout({ visible: Boolean(visible), occluded: Boolean(occluded), bounds });
  });
  handle('browser-capture-context', (_data, raw) => {
    const includeScreenshot = Boolean(raw && typeof raw === 'object' && (raw as { includeScreenshot?: unknown }).includeScreenshot === true);
    return browserController().captureContext(includeScreenshot);
  });
  handle('browser-resolve-takeover', (_data, raw) => {
    if (!raw || typeof raw !== 'object' ||
      typeof (raw as { callId?: unknown }).callId !== 'string' ||
      ((raw as { action?: unknown }).action !== 'submit' && (raw as { action?: unknown }).action !== 'skip')) {
      throw new LocalInputError('登录接管操作参数无效。');
    }
    const { callId, action } = raw as { callId: string; action: 'submit' | 'skip' };
    return browserController().resolveTakeover(callId, action);
  });
  handle('browser-dismiss-expired-takeover', () => browserController().dismissExpiredTakeover());
  handle('artifact', async (data, raw, win, event) => {
    const input = request<ArtifactRequest>(raw);
    const execution = data.execution(input.id);
    if (!execution || execution.sessionId !== input.sessionId || execution.turnId !== input.turnId ||
      !Number.isSafeInteger(input.index)) throw new LocalInputError('找不到该轮次的产物。');
    const artifact = execution.artifacts[input.index];
    if (!artifact) throw new LocalInputError('找不到该轮次的产物。');
    try {
      if (input.action === 'preview') return await previewArtifact(artifact);
      if (input.action !== 'open' && input.action !== 'reveal') throw new LocalInputError('产物操作无效。');
      await checkArtifact(artifact, input.action === 'open');
      if (!allowed(event, win)) throw new LocalInputError('已离开本地会话。');
      if (input.action === 'open') {
        const error = await shell.openPath(artifact.path);
        if (error) throw new LocalExecutionError('OPEN_FAILED', `系统无法打开此文件。${error}`);
      } else shell.showItemInFolder(artifact.path);
      return null;
    } catch (error) {
      const failure = localFailure(error);
      throw new LocalExecutionError(failure.code, failure.message);
    }
  });
  handle('workspace-status', (data, projectId) => inspectWorkspace(data.workspacePath(projectId)));
  handle('workspace-browse', async (data, raw) => {
    if (!raw || typeof raw !== 'object' || typeof (raw as { projectId?: unknown }).projectId !== 'string') {
      throw new LocalInputError('项目标识无效。');
    }
    const { projectId, path: relPath } = raw as { projectId: string; path?: unknown };
    if (relPath !== undefined && typeof relPath !== 'string') throw new LocalInputError('目录路径无效。');
    try {
      return await listWorkspaceDirectory(data.workspacePath(projectId), relPath ?? '.');
    } catch (error) {
      if (error instanceof LocalExecutionError || error instanceof LocalInputError) throw error;
      const failure = localFailure(error);
      throw new LocalExecutionError(failure.code, failure.message);
    }
  });
  handle('workspace-preview', async (data, raw) => {
    if (!raw || typeof raw !== 'object' ||
      typeof (raw as { projectId?: unknown }).projectId !== 'string' ||
      typeof (raw as { path?: unknown }).path !== 'string') {
      throw new LocalInputError('文件预览参数无效。');
    }
    const { projectId, path: relPath } = raw as { projectId: string; path: string };
    try {
      return await previewWorkspaceFile(data.workspacePath(projectId), relPath);
    } catch (error) {
      if (error instanceof LocalExecutionError || error instanceof LocalInputError) throw error;
      const failure = localFailure(error);
      throw new LocalExecutionError(failure.code, failure.message);
    }
  });
  handle('workspace-reveal', async (data, raw, win, event) => {
    if (!raw || typeof raw !== 'object' || typeof (raw as { projectId?: unknown }).projectId !== 'string') {
      throw new LocalInputError('定位文件参数无效。');
    }
    const { projectId, path: relPath } = raw as { projectId: string; path?: unknown };
    if (relPath !== undefined && typeof relPath !== 'string') throw new LocalInputError('路径无效。');
    try {
      const { targetReal, relative } = await resolveInsideWorkspace(data.workspacePath(projectId), relPath ?? '.');
      if (!allowed(event, win)) throw new LocalInputError('已离开本地会话。');
      if (relative === '.') {
        const error = await shell.openPath(targetReal);
        if (error) throw new LocalExecutionError('OPEN_FAILED', `无法打开目录。${error}`);
      } else {
        shell.showItemInFolder(targetReal);
      }
    } catch (error) {
      if (error instanceof LocalExecutionError || error instanceof LocalInputError) throw error;
      const failure = localFailure(error);
      throw new LocalExecutionError(failure.code, failure.message);
    }
  });
  handle('open-workspace', async (data, _input, win, event) => {
    if (picking) throw new LocalInputError('目录选择器已打开。');
    picking = true;
    try {
      if (!allowed(event, win)) return null;
      const result = await dialog.showOpenDialog(win, {
        title: '打开工作区',
        buttonLabel: '打开',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      const directory = await resolveWorkspace(result.filePaths[0]);
      if (!allowed(event, win)) return null;
      const view = data.openWorkspace(directory);
      executions(data).invalidateInactive();
      commands(data).invalidateInactive();
      models(data).invalidateInactive();
      return view;
    } finally {
      picking = false;
    }
  });
  handle('pick-workspace', async (data, projectId, win, event) => {
    if (picking) throw new LocalInputError('目录选择器已打开。');
    picking = true;
    try {
      const current = data.workspacePath(projectId);
      const status = await inspectWorkspace(current);
      if (!allowed(event, win)) return null;
      const result = await dialog.showOpenDialog(win, {
        title: '选择项目工作区',
        buttonLabel: '绑定工作区',
        defaultPath: current && status === 'ready' ? current : undefined,
        properties: ['openDirectory'],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      const directory = await resolveWorkspace(result.filePaths[0]);
      return allowed(event, win) ? data.setWorkspace(projectId, directory) : null;
    } finally {
      picking = false;
    }
  });
  return {
    detachInteractiveBrowser() {
      interactiveBrowser?.detachFromMainWindow();
    },
    shutdown() {
      interactiveBrowser?.detachFromMainWindow();
      const model = modelService?.shutdown();
      const command = commandService?.shutdown();
      return model || command ? Promise.allSettled([model, command]) : undefined;
    },
    close() {
      interactiveBrowser?.dispose();
      interactiveBrowser = undefined;
      executionService?.close();
      executionService = undefined;
      commandService = undefined;
      modelService = undefined;
      store?.close();
      store = undefined;
    },
  };
}

function request<T extends TurnScope>(value: unknown): T {
  if (!value || typeof value !== 'object' || !('sessionId' in value) || !('turnId' in value) ||
    typeof value.sessionId !== 'string' || typeof value.turnId !== 'string') {
    throw new LocalInputError('会话轮次参数无效。');
  }
  return value as T;
}

function visibleFileResponse(response: FileResponse): FileResponse {
  return { ...response, execution: visibleExecution(response.execution), output: visibleFileOutput(response.output) };
}
