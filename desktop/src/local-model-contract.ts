import type { LocalToolReceipt } from './local-harness';
import type {
  ExecutionKind, LocalBrowserPageContext, LocalClarificationReply, LocalModelStatus, ModelReference, TurnScope,
} from '../../frontend/user/src/desktopLocal/contract';

export type ModelCall = { id: string; name: string; arguments: string };
export type ModelDefinition = { name: string; description: string; schema: Record<string, unknown> };
export type RemoteTool = { connectionId: string; revision: number; tool: string; label: string };
export type ToolResult = {
  status: 'succeeded' | 'failed' | 'denied' | 'cancelled' | 'expired' | 'interrupted';
  code?: string;
  message?: string;
  result?: unknown;
  sources?: { url: string; title: string }[];
};
export type ToolStep = {
  id: string;
  call: ModelCall;
  started?: boolean;
  reference?: ModelReference;
  argumentsRedacted?: boolean;
  result?: ToolResult;
  historyResult?: ToolResult;
};
export type ModelRound = { text: string; steps: ToolStep[] };
export type ModelRun = TurnScope & LocalModelStatus & {
  accountId?: string;
  harness?: {
    remoteSessionId?: string;
    remoteTurnId?: string;
    retryOf?: string;
    resume?: boolean;
    cancelPending?: boolean;
    receipts: LocalToolReceipt[];
    startedBrowserCalls?: string[];
    browserTargets?: Record<string, string>;
    mutations?: Record<string, string>;
    workspace?: { instructions: string; files: boolean; commands: boolean; projectCommands?: boolean; dateCommand?: boolean; bound?: boolean; browserRead?: boolean; browserPage?: LocalBrowserPageContext; bashReadonly?: boolean; parallelRead?: boolean };
    browserPage?: LocalBrowserPageContext;
    attachmentIds?: string[];
    skillId?: string;
    mcpMode?: 'off' | 'manual' | 'auto';
    mcpConnectionIds?: string[];
    billingQuoteVersion?: string;
    thinkingMode?: string;
    thinkingEffort?: string;
    clarificationReply?: LocalClarificationReply;
  };
  origin: string;
  skillId?: string;
  mcpConnectionId?: string;
  selectedSkill?: { name: string; version: string; instructions: string };
  definitions?: ModelDefinition[];
  remote?: Record<string, RemoteTool>;
  rounds: ModelRound[];
};
export type ToolDispatch = {
  kind: ExecutionKind;
  label: string;
  args: Record<string, unknown>;
  remote?: RemoteTool;
};
