import { useEffect, useState } from 'react';
import type { DesktopLocalBridge, LocalMCPConfirmation, TurnScope } from './contract';

export function LocalMCPConfirmations({ bridge, sessionId, turnId }: TurnScope & { bridge: DesktopLocalBridge }) {
  const [calls, setCalls] = useState<LocalMCPConfirmation[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await bridge.mcpConfirmations({ sessionId, turnId });
        if (current && result.ok) setCalls(result.value);
      } catch {
        // The next refresh can recover transient errors without discarding a pending confirmation.
      } finally {
        if (current) timer = setTimeout(() => void load(), 1000);
      }
    }
    void load();
    return () => { current = false; clearTimeout(timer); };
  }, [bridge, sessionId, turnId, revision]);

  async function decide(callId: string, decision: 'allow' | 'allow_conversation' | 'skip') {
    if (busy) return;
    setBusy(callId);
    setError('');
    try {
      const result = await bridge.confirmMCP({ sessionId, turnId, callId, decision });
      if (!result.ok) setError(result.message);
      else setCalls(current => current.filter(call => call.id !== callId));
    } catch {
      setError('无法提交远程工具决定，请重试。');
    } finally {
      setBusy('');
      refresh(value => value + 1);
    }
  }

  return <>{calls.map(({ id, source, tool, target, arguments: args }) => <section key={id} className="local-execution">
    <div className="local-execution-heading"><strong>确认远程 MCP 调用</strong></div>
    <p>{source} · {tool} · {target}</p>
    {args !== undefined && <pre tabIndex={0}>{JSON.stringify(args, null, 2)}</pre>}
    <div className="local-file-buttons">
      <button type="button" disabled={!!busy} onClick={() => void decide(id, 'skip')}>跳过</button>
      <button type="button" disabled={!!busy} onClick={() => void decide(id, 'allow')}>允许本次</button>
      <button type="button" disabled={!!busy} onClick={() => void decide(id, 'allow_conversation')}>允许本会话</button>
    </div>
  </section>)}
    {error && <p role="alert">{error}</p>}
  </>;
}
