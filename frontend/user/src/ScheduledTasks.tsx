import { useEffect, useState, type FormEvent } from 'react';
import type { Api, Summary } from './conversations';
import './scheduled-tasks.css';

const endpoint = '/v1/scheduled-tasks';
const states: Record<string, string> = {
  active: '启用', paused: '暂停', completed: '已完成', queued: '待派发', ready: '等待执行',
  running: '执行中', succeeded: '成功', failed: '失败', skipped: '已跳过', cancelled: '已取消',
  pending: '待交付', delivered: '已交付',
};
const triggers: Record<string, string> = { scheduled: '定时', manual: '手动', retry: '重跑' };

type Schedule = { type: 'once' | 'cron' | 'interval'; timeZone: string; runAt?: string; expression?: string; anchorAt?: string; intervalSeconds?: number };
type Task = { id: string; name: string; instruction: string; modelId: string; destinationConversationId: string; schedule: Schedule; state: string; nextAt: string | null; revision: number };
type Run = { id: string; status: string; trigger: string; requestedAt: string; scheduledAt: string | null;
  startedAt: string | null; finishedAt: string | null; errorCode?: string; deliveryStatus?: string; deliveryErrorCode?: string;
  executionConversationId: string; turnId?: string; destinationConversationId?: string; assistantMessageId?: string };
type Draft = { name: string; instruction: string; model: string; destination: string; type: Schedule['type']; timeZone: string;
  expression: string; runAt: string; anchorAt: string; minutes: number };

function dateLabel(value: string, timeZone?: string) {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(value));
}

function localInput(value?: string, zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  if (!value) return '';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value));
  const get = (type: string) => parts.find((part) => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

function timeInZone(value: string, timeZone: string) {
  if (!value) throw new Error('请选择执行时间。');
  const requested = Date.parse(value + ':00Z');
  let instant = requested;
  for (let i = 0; i < 3; i += 1) {
    instant += requested - Date.parse(localInput(new Date(instant).toISOString(), timeZone) + ':00Z');
  }
  const earlier = instant - 3600000;
  if (localInput(new Date(earlier).toISOString(), timeZone) === value) instant = earlier;
  if (localInput(new Date(instant).toISOString(), timeZone) !== value) throw new Error('该时区没有这个时间，请选择其他时间。');
  return new Date(instant).toISOString();
}

function scheduleFrom(draft: Draft): Schedule {
  const { type, timeZone } = draft;
  if (type === 'cron') return { type, timeZone, expression: draft.expression };
  if (type === 'once') return { type, timeZone, runAt: timeInZone(draft.runAt, timeZone) };
  return { type, timeZone, anchorAt: timeInZone(draft.anchorAt, timeZone), intervalSeconds: draft.minutes * 60 };
}

export function ScheduledTasks({ api, conversations, models, preferredModel, selected, openConversation }: {
  api: Api; conversations: Summary[]; models: { id: string; name: string }[]; preferredModel: string; selected: string;
  openConversation: (id: string, messageId?: string) => void;
}) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [editing, setEditing] = useState<Task | null>();
  const [draft, setDraft] = useState<Draft>();
  const [inspecting, setInspecting] = useState('');
  const [runs, setRuns] = useState<Run[]>([]);
  const [runCursor, setRunCursor] = useState<string | null>(null);
  const [olderRuns, setOlderRuns] = useState<Run[]>([]);
  const [preview, setPreview] = useState<string[]>();
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [loading, setLoading] = useState(true);
  const [creationKey, setCreationKey] = useState('');
  const [description, setDescription] = useState('');
  const [clarification, setClarification] = useState('');
  const available = conversations.filter((item) => !item.archived);

  useEffect(() => {
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const response = await api<{ tasks: Task[] }>(endpoint, { signal: controller.signal });
        if (!controller.signal.aborted) setTasks(response.tasks ?? []);
        const history = inspecting && await api<{ runs: Run[]; nextCursor: string | null }>(`${endpoint}/${inspecting}/runs`, { signal: controller.signal });
        if (history && !controller.signal.aborted) {
          setRuns(history.runs ?? []);
          if (!olderRuns.length) setRunCursor(history.nextCursor);
        }
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法加载任务。');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void refresh();
    const interval = setInterval(() => void refresh(), 5000);
    return () => { controller.abort(); clearInterval(interval); };
  }, [api, inspecting, olderRuns.length]);

  function edit(task?: Task) {
    const zone = task?.schedule.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    setEditing(task ?? null);
    setDescription('');
    setClarification('');
    setPreview(undefined);
    setCreationKey(crypto.randomUUID());
    setDraft({
      name: task?.name ?? '', instruction: task?.instruction ?? '', model: task?.modelId ?? preferredModel,
      destination: task?.destinationConversationId ?? (available.some(({ id }) => id === selected) ? selected : available[0]?.id ?? ''),
      type: task?.schedule.type ?? 'once', timeZone: zone, expression: task?.schedule.expression ?? '0 8 * * *',
      runAt: localInput(task?.schedule.runAt, zone), anchorAt: localInput(task?.schedule.anchorAt ?? new Date().toISOString(), zone),
      minutes: (task?.schedule.intervalSeconds ?? 3600) / 60,
    });
  }

  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((current) => current ? { ...current, [key]: value } : current);
    setPreview(undefined);
  };

  async function execute(action: () => Promise<void>) {
    setError('');
    setWorking(true);
    try { await action(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '请求失败。'); }
    finally { setWorking(false); }
  }

  async function reload() {
    const result = await api<{ tasks: Task[] }>(endpoint);
    setTasks(result.tasks ?? []);
    if (inspecting) {
      const result = await api<{ runs: Run[]; nextCursor: string | null }>(`${endpoint}/${inspecting}/runs`);
      setRuns(result.runs ?? []);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    void execute(async () => {
      await api(editing ? `${endpoint}/${editing.id}` : endpoint, {
        method: editing ? 'PATCH' : 'POST', headers: { 'Idempotency-Key': creationKey },
        body: JSON.stringify({ name: draft.name, instruction: draft.instruction, modelId: draft.model || preferredModel,
          destinationConversationId: draft.destination, schedule: scheduleFrom(draft), revision: editing?.revision }),
      });
      setDraft(undefined);
      await reload();
    });
  }

  function command(task: string, suffix: string, method = 'POST') {
    void execute(async () => {
      await api(`${endpoint}/${task}${suffix}`, { method, headers: { 'Idempotency-Key': crypto.randomUUID() } });
      await reload();
    });
  }

  return <div className="schedule-area">
    <div className="schedule-bar"><h2>任务计划</h2>
      <button type="button" className="primary" onClick={() => edit()} disabled={!available.length || working}>新建任务</button>
    </div>
    {error && <p role="alert" className="error">{error}</p>}
    {!available.length && <p className="muted">请先创建一个对话来接收任务结果。</p>}
    {draft && <form className="schedule-form" onSubmit={save}>
      <h3>{editing ? '编辑任务' : '新建任务'}</h3>
      {!editing && <div className="schedule-draft">
        <label>用一句话起草<input maxLength={8000} placeholder="每天早上 8 点，整理 AI 新闻" value={description} onChange={(e) => { setDescription(e.target.value); setClarification(''); }} /></label>
        <button type="button" disabled={working || !description.trim()} onClick={() => void execute(async () => {
          const result = await api<{ name?: string; instruction?: string; schedule?: Schedule; clarification?: string }>(`${endpoint}/draft`, {
            method: 'POST', body: JSON.stringify({ description, timeZone: draft.timeZone }),
          });
          if (result.clarification) { setClarification(result.clarification); return; }
          const spec = result.schedule;
          if (!spec) return;
          setDraft({ ...draft, name: result.name ?? draft.name, instruction: result.instruction ?? draft.instruction,
            type: spec.type, timeZone: spec.timeZone, expression: spec.expression ?? draft.expression,
            runAt: localInput(spec.runAt, spec.timeZone), anchorAt: localInput(spec.anchorAt ?? new Date().toISOString(), spec.timeZone),
            minutes: (spec.intervalSeconds ?? 3600) / 60 });
          setPreview(undefined);
        })}>生成草稿</button>
        {clarification && <p role="status">{clarification}</p>}
      </div>}
      <label>任务名称<input required maxLength={120} value={draft.name} onChange={(e) => update('name', e.target.value)} /></label>
      <label>任务说明<textarea required rows={3} maxLength={16384} value={draft.instruction} onChange={(e) => update('instruction', e.target.value)} /></label>
      <div className="schedule-grid">
        <label>执行周期<select value={draft.type} onChange={(e) => update('type', e.target.value as Schedule['type'])}>
          <option value="once">一次</option><option value="cron">日历周期</option><option value="interval">固定间隔</option>
        </select></label>
        <label>时区<input required value={draft.timeZone} onChange={(e) => update('timeZone', e.target.value)} /></label>
        {draft.type === 'once' && <label>执行时间<input required type="datetime-local" value={draft.runAt} onChange={(e) => update('runAt', e.target.value)} /></label>}
        {draft.type === 'cron' && <label>五段 Cron 表达式<input required value={draft.expression} onChange={(e) => update('expression', e.target.value)} /></label>}
        {draft.type === 'interval' && <>
          <label>开始时间<input required type="datetime-local" value={draft.anchorAt} onChange={(e) => update('anchorAt', e.target.value)} /></label>
          <label>间隔（分钟）<input required type="number" min={5} max={527040} value={draft.minutes} onChange={(e) => update('minutes', Number(e.target.value))} /></label>
        </>}
        <label>模型<select required value={draft.model || preferredModel} onChange={(e) => update('model', e.target.value)}>
          {models.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <label>交付对话<select required value={draft.destination} onChange={(e) => update('destination', e.target.value)}>
          {available.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
        </select></label>
      </div>
      {preview && <ul aria-label="未来执行时间">{preview.map((time) => <li key={time}>{dateLabel(time, draft.timeZone)}</li>)}
        {!preview.length && <li>没有未来的执行时间。</li>}</ul>}
      <div className="schedule-actions">
        <button type="button" disabled={working} onClick={() => void execute(async () => {
          const result = await api<{ times: string[] }>(`${endpoint}/preview`, { method: 'POST', body: JSON.stringify(scheduleFrom(draft)) });
          setPreview(result.times);
        })}>预览执行时间</button>
        <button type="button" onClick={() => setDraft(undefined)}>取消</button>
        <button type="submit" className="primary" disabled={working}>保存任务</button>
      </div>
    </form>}
    {loading && <p role="status">正在加载任务…</p>}
    {!loading && !tasks.length && <p className="muted">还没有定时任务。</p>}
    <div className="schedule-list">{tasks.map((task) => <article key={task.id} className="schedule-item">
      <div className="schedule-bar"><h3>{task.name}</h3><span>{states[task.state]}</span></div>
      <p>{task.instruction}</p>
      <p className="muted">{task.state === 'active' && task.nextAt ? `下次 ${dateLabel(task.nextAt, task.schedule.timeZone)}` : '没有待执行的计划'} · {task.schedule.timeZone}</p>
      <div className="schedule-actions">
        {['active', 'paused'].includes(task.state) && <button type="button" disabled={working} onClick={() => edit(task)}>编辑</button>}
        {task.state === 'active' && <button type="button" disabled={working} onClick={() => command(task.id, '/pause')}>暂停</button>}
        {task.state === 'paused' && <button type="button" disabled={working} onClick={() => command(task.id, '/resume')}>恢复</button>}
        <button type="button" disabled={working} onClick={() => { setInspecting(task.id); setRuns([]); setOlderRuns([]); setRunCursor(null); command(task.id, '/runs'); }}>立即运行</button>
        <button type="button" aria-expanded={inspecting === task.id} onClick={() => { setRuns([]); setOlderRuns([]); setRunCursor(null); setInspecting(inspecting === task.id ? '' : task.id); }}>运行历史</button>
        <button type="button" disabled={working} onClick={() => { if (window.confirm(`删除任务「${task.name}」？`)) command(task.id, '', 'DELETE'); }}>删除</button>
      </div>
      {inspecting === task.id && <div className="schedule-runs">
        {!runs.length && <p className="muted">暂无运行记录。</p>}
        {[...runs, ...olderRuns.filter((run) => !runs.some(({ id }) => id === run.id))].map((run) => <div className="schedule-run" key={run.id}>
          <div><time dateTime={run.scheduledAt ?? run.requestedAt}>{dateLabel(run.scheduledAt ?? run.requestedAt, task.schedule.timeZone)}</time>
            <p>{triggers[run.trigger]} · {states[run.status]}{run.deliveryStatus && ` · ${states[run.deliveryStatus]}`}</p>
            {(run.errorCode || run.deliveryErrorCode) && <small>{run.errorCode || run.deliveryErrorCode}</small>}
          </div>
          <div className="schedule-actions">
            {run.turnId && <button type="button" onClick={() => openConversation(run.executionConversationId, run.assistantMessageId)}>查看执行</button>}
            {run.deliveryStatus === 'delivered' && run.destinationConversationId && <button type="button" onClick={() => openConversation(run.destinationConversationId!, run.assistantMessageId)}>查看报告</button>}
            {['queued', 'ready', 'running'].includes(run.status) && <button type="button" disabled={working} onClick={() => command(task.id, `/runs/${run.id}/cancel`)}>取消运行</button>}
            {['failed', 'skipped', 'cancelled'].includes(run.status) && <button type="button" disabled={working} onClick={() => command(task.id, `/runs/${run.id}/retry`)}>重跑</button>}
            {run.deliveryStatus === 'failed' && <button type="button" disabled={working} onClick={() => command(task.id, `/runs/${run.id}/redeliver`)}>重试交付</button>}
          </div>
        </div>)}
        {runCursor && <button type="button" disabled={working} onClick={() => void execute(async () => {
          const result = await api<{ runs: Run[]; nextCursor: string | null }>(`${endpoint}/${task.id}/runs?before=${runCursor}`);
          setOlderRuns((current) => [...current, ...result.runs]);
          setRunCursor(result.nextCursor);
        })}>加载更早的记录</button>}
      </div>}
    </article>)}</div>
  </div>;
}
