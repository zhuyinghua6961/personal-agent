import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { CalendarClock, Clock, Eye, History, MessagesSquare, Pause, Pencil, Play, Plus, RotateCcw, Save, Sparkles, Trash2, X, Zap } from 'lucide-react';
import { ApiError, type Api, type Summary } from './conversations';
import type { TaskRunLocation } from './taskRunLocation';
import { ConfirmDialog } from './ConfirmDialog';
import { bindDialogLightDismiss } from '../../dialog';
import { showToast } from '../../toast';
import './scheduled-tasks.css';

const endpoint = '/v1/scheduled-tasks';
const states: Record<string, string> = {
  active: '启用', paused: '暂停', completed: '已完成', queued: '待派发', ready: '等待执行',
  running: '执行中', succeeded: '成功', failed: '失败', skipped: '已跳过', cancelled: '已取消',
  pending: '待交付', delivered: '已交付',
};
const stateTone = (state: string) => state === 'active' || state === 'succeeded' || state === 'delivered' ? 'success'
  : state === 'paused' || state === 'pending' || state === 'queued' || state === 'ready' ? 'warning'
  : state === 'failed' ? 'danger' : 'neutral';
const triggers: Record<string, string> = { scheduled: '定时', manual: '手动', retry: '重跑' };

type Frequency = 'daily' | 'weekly' | 'monthly';
type CalendarTime = { day?: number; time: string };
type Schedule = { type: 'once' | 'calendar' | 'cron' | 'interval'; timeZone: string; runAt?: string; expression?: string;
  anchorAt?: string; intervalSeconds?: number; frequency?: Frequency; times?: CalendarTime[] };
type EmailOptions = { onSuccess: boolean; onFailure: boolean };
type EmailAvailability = 'available' | 'verified_email_required' | 'unavailable';
type TaskList = { tasks: Task[]; emailNotificationAvailability?: EmailAvailability };
const emailStates = {
  pending: '等待发送', sent: '邮件服务器已接收', failed: '发送失败，可检查账号邮箱或联系管理员',
  skipped: '已跳过', unknown: '投递结果未知',
};
type Task = { emailNotifications?: EmailOptions; id: string; name: string; instruction: string; modelId: string; conversationId: string | null; schedule: Schedule; state: string; nextAt: string | null; revision: number };
type Run = { id: string; status: string; trigger: string; requestedAt: string; scheduledAt: string | null;
  failureReason?: string; emailNotification?: { status: keyof typeof emailStates } | null;
  startedAt: string | null; finishedAt: string | null; errorCode?: string; deliveryStatus?: string; deliveryErrorCode?: string;
  executionConversationId: string | null; turnId?: string; destinationConversationId?: string; assistantMessageId?: string };
type Draft = { emailNotifications: EmailOptions; name: string; instruction: string; model: string; type: Schedule['type']; timeZone: string;
  expression: string; runAt: string; anchorAt: string; minutes: number; frequency: Frequency; times: CalendarTime[] };
type ConversationCreation = { id: string; title: string; description: string; close: (saved: boolean) => void };
const defaultTimes: CalendarTime[] = [{ time: '08:00', day: 1 }];
const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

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
  if (type === 'calendar') return { type, timeZone, frequency: draft.frequency,
    times: draft.times.map(({ day, time }) => draft.frequency === 'daily' ? { time } : { day, time }) };
  if (type === 'once') return { type, timeZone, runAt: timeInZone(draft.runAt, timeZone) };
  return { type, timeZone, anchorAt: timeInZone(draft.anchorAt, timeZone), intervalSeconds: draft.minutes * 60 };
}

function taskDraft(preferredModel: string, task?: Pick<Task, 'name' | 'instruction' | 'modelId' | 'schedule' | 'emailNotifications'>): Draft {
  const spec = task?.schedule;
  const zone = spec?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    emailNotifications: task?.emailNotifications ?? { onSuccess: false, onFailure: false },
    name: task?.name ?? '', instruction: task?.instruction ?? '', model: task?.modelId ?? preferredModel,
    type: spec?.type ?? 'calendar', timeZone: zone, expression: spec?.expression ?? '0 8 * * *',
    runAt: localInput(spec?.runAt, zone), anchorAt: localInput(spec?.anchorAt ?? new Date().toISOString(), zone),
    minutes: (spec?.intervalSeconds ?? 300) / 60, frequency: spec?.frequency ?? 'daily',
    times: spec?.times?.map((slot) => ({ ...slot, day: slot.day ?? 1 })) ?? defaultTimes,
  };
}

export function ScheduledTasks({ enabled, refreshCapability, api, conversations, models, preferredModel, inConversation, openConversation, linkedRun, closeLinkedRun }: {
  enabled: boolean; refreshCapability: () => void;
  api: Api; conversations: Summary[]; models: { id: string; name: string }[]; preferredModel: string;
  inConversation?: ConversationCreation;
  linkedRun?: TaskRunLocation;
  closeLinkedRun?: () => void;
  openConversation: (id: string, messageId?: string) => void;
}) {
  const [availability, setAvailability] = useState<EmailAvailability>();
  const [availabilityError, setAvailabilityError] = useState(false);
  const [availabilityAttempt, setAvailabilityAttempt] = useState(0);
  const [linkedDetail, setLinkedDetail] = useState<Run>();
  const [linkedError, setLinkedError] = useState('');
  const [detailAttempt, setDetailAttempt] = useState(0);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const formTrigger = useRef<HTMLButtonElement>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [editing, setEditing] = useState<Task | null>();
  const [draft, setDraft] = useState<Draft | undefined>(() => inConversation ? taskDraft(preferredModel) : undefined);
  const [inspecting, setInspecting] = useState('');
  const [runs, setRuns] = useState<Run[]>([]);
  const [runCursor, setRunCursor] = useState<string | null>(null);
  const [olderRuns, setOlderRuns] = useState<Run[]>([]);
  const [preview, setPreview] = useState<string[]>();
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [loading, setLoading] = useState(true);
  const [creationKey, setCreationKey] = useState(() => crypto.randomUUID());
  const [description, setDescription] = useState(inConversation?.description ?? '');
  const [clarification, setClarification] = useState('');
  const [deletingTask, setDeletingTask] = useState<Task | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const createTrigger = useRef<HTMLButtonElement>(null);
  const modalRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(inConversation?.close);
  closeRef.current = inConversation?.close;
  const contextID = inConversation?.id;

  useLayoutEffect(() => {
    const el = modalRef.current;
    if (!contextID || !el) return;
    el.showModal();
    return () => el.close();
  }, [contextID]);

  useLayoutEffect(() => {
    const el = modalRef.current;
    if (!contextID || !el) return;
    return bindDialogLightDismiss(el, () => { if (!working) closeRef.current?.(false); }, () => !working);
  }, [contextID, working]);

  useEffect(() => {
    if (!contextID) return;
    const controller = new AbortController();
    setAvailabilityError(false);
    void api<TaskList>(endpoint, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setAvailability(result.emailNotificationAvailability);
    }).catch(() => { if (!controller.signal.aborted) setAvailabilityError(true); });
    return () => controller.abort();
  }, [api, contextID, availabilityAttempt]);

  useEffect(() => {
    if (!linkedRun || working) return;
    const controller = new AbortController();
    let retry: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const result = await api<Run>(`${endpoint}/${linkedRun.task}/runs/${linkedRun.run}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setLinkedDetail(result);
        setLinkedError('');
        retry = setTimeout(() => void refresh(), 5000);
      } catch (failure) {
        if (controller.signal.aborted) return;
        setLinkedDetail(undefined);
        setLinkedError(failure instanceof ApiError && failure.status === 404 ? '找不到这次运行。' : '无法加载运行记录。');
      }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(retry); };
  }, [api, linkedRun, detailAttempt, working]);

  useLayoutEffect(() => {
    if (linkedRun) detailHeading.current?.focus();
  }, [linkedRun]);

  useEffect(() => {
    if (contextID || working) return;
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const response = await api<TaskList>(endpoint, { signal: controller.signal });
        if (!controller.signal.aborted) {
          setTasks(response.tasks ?? []);
          setAvailability(response.emailNotificationAvailability);
        }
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
  }, [api, contextID, inspecting, olderRuns.length, working]);

  function edit(trigger: HTMLButtonElement, task?: Task) {
    formTrigger.current = trigger;
    setEditing(task ?? null);
    setDescription('');
    setClarification('');
    setPreview(undefined);
    setCreationKey(crypto.randomUUID());
    setDraft(taskDraft(preferredModel, task));
  }

  function closeForm() {
    setDraft(undefined);
  }

  useLayoutEffect(() => {
    if (draft || working || !formTrigger.current) return;
    const trigger = formTrigger.current;
    formTrigger.current = null;
    (trigger.isConnected ? trigger : createTrigger.current)?.focus();
  }, [draft, working]);

  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((current) => current ? { ...current, [key]: value } : current);
    setPreview(undefined);
  };

  async function execute(action: () => Promise<void>) {
    setError('');
    setWorking(true);
    try { await action(); }
    catch (failure) {
      if (failure instanceof ApiError && failure.code === 'FEATURE_UNAVAILABLE') refreshCapability();
      setError(failure instanceof Error ? failure.message : '请求失败。');
    }
    finally { setWorking(false); }
  }

  async function reload() {
    const result = await api<TaskList>(endpoint);
    setTasks(result.tasks ?? []);
    if (inspecting) {
      const result = await api<{ runs: Run[]; nextCursor: string | null }>(`${endpoint}/${inspecting}/runs`);
      setRuns(result.runs ?? []);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || working || !enabled) return;
    void execute(async () => {
      const target = editing ? `${endpoint}/${editing.id}` : contextID ? `/v1/conversations/${contextID}/scheduled-tasks` : endpoint;
      await api(target, {
        method: editing ? 'PATCH' : 'POST', headers: { 'Idempotency-Key': creationKey },
        body: JSON.stringify({ name: draft.name, instruction: draft.instruction, modelId: draft.model || preferredModel,
          schedule: scheduleFrom(draft), revision: editing?.revision, emailNotifications: availability ? draft.emailNotifications : undefined }),
      });
      if (inConversation) { inConversation.close(true); return; }
      closeForm();
      showToast(editing ? '任务已更新' : '定时任务已创建');
      await reload();
    });
  }

  function command(task: string, suffix: string, method = 'POST', feedback?: string) {
    void execute(async () => {
      await api(`${endpoint}/${task}${suffix}`, { method, headers: { 'Idempotency-Key': crypto.randomUUID() } });
      if (feedback) showToast(feedback);
      await reload();
    });
  }

  function renderRun(run: Run, taskID: string, timeZone?: string, linked = false) {
    return <div className="schedule-run" key={run.id}>
      <div><time dateTime={run.scheduledAt ?? run.requestedAt}>{dateLabel(run.scheduledAt ?? run.requestedAt, timeZone)}</time>
        <p><span className="status-pill state-dot" data-tone={stateTone(run.status)}>{triggers[run.trigger]} · {states[run.status]}{run.deliveryStatus && ` · ${states[run.deliveryStatus]}`}</span></p>
        {run.failureReason && <small>{run.failureReason}</small>}
        {run.deliveryErrorCode && <small>报告交付失败。</small>}
        {run.emailNotification && <p className="muted">邮件 · {emailStates[run.emailNotification.status]}</p>}
      </div>
      <div className="schedule-actions">
        {run.executionConversationId && (run.status === 'succeeded' || !linked) && <button type="button" onClick={() => openConversation(run.executionConversationId!, run.assistantMessageId)}><Eye size={14} aria-hidden="true" /> 查看执行</button>}
        {run.deliveryStatus === 'delivered' && run.destinationConversationId && <button type="button" onClick={() => openConversation(run.destinationConversationId!, run.assistantMessageId)}><MessagesSquare size={14} aria-hidden="true" /> 查看报告</button>}
        {['queued', 'ready', 'running'].includes(run.status) && <button type="button" disabled={working} onClick={() => command(taskID, `/runs/${run.id}/cancel`)}><X size={14} aria-hidden="true" /> 取消运行</button>}
        {enabled && ['failed', 'skipped', 'cancelled'].includes(run.status) && <button type="button" disabled={working} onClick={() => command(taskID, `/runs/${run.id}/retry`)}><RotateCcw size={14} aria-hidden="true" /> 重跑</button>}
        {run.deliveryStatus === 'failed' && <button type="button" disabled={working} onClick={() => command(taskID, `/runs/${run.id}/redeliver`)}><RotateCcw size={14} aria-hidden="true" /> 重试交付</button>}
      </div>
    </div>;
  }

  const formId = contextID ? 'schedule-modal-form' : undefined;
  const actionButtons = <div className="schedule-actions">
    <button type="button" disabled={working} onClick={() => void execute(async () => {
      if (!draft) return;
      const result = await api<{ times: string[] }>(`${endpoint}/preview`, { method: 'POST', body: JSON.stringify(scheduleFrom(draft)) });
      setPreview(result.times);
    })}><Eye size={14} aria-hidden="true" /> 预览执行时间</button>
    <button type="button" disabled={working} onClick={() => inConversation ? inConversation.close(false) : closeForm()}>取消</button>
    <button type="submit" form={formId} className="primary" disabled={working || !enabled}><Save size={15} aria-hidden="true" /> 保存任务</button>
  </div>;

  const formContent = draft && <form id={formId} className="schedule-form" onSubmit={save}>
    {!contextID && <h3 className="dialog-title-with-icon"><CalendarClock size={17} aria-hidden="true" /><span>{editing ? '编辑任务' : '新建定时任务'}</span></h3>}
    {!editing && <p className="muted schedule-target">{inConversation ? `执行对话 · ${inConversation.title}` : '首次运行时创建对话。'}</p>}
    {!editing && <div className="schedule-draft">
      <label>用一句话起草<input maxLength={8000} placeholder="每天早上 8 点，整理 AI 新闻" value={description} onChange={(e) => { setDescription(e.target.value); setClarification(''); }} /></label>
      <button type="button" disabled={working || !description.trim()} onClick={() => void execute(async () => {
        const result = await api<{ name?: string; instruction?: string; schedule?: Schedule; clarification?: string }>(`${endpoint}/draft`, {
          method: 'POST', body: JSON.stringify({ description, timeZone: draft.timeZone }),
        });
        if (result.clarification) { setClarification(result.clarification); return; }
        const spec = result.schedule;
        if (!spec) return;
        setDraft((current) => current && taskDraft(current.model, {
          name: result.name ?? current.name, instruction: result.instruction ?? current.instruction,
          modelId: current.model, schedule: spec, emailNotifications: current.emailNotifications,
        }));
        setPreview(undefined);
      })}><Sparkles size={15} aria-hidden="true" /> 生成草稿</button>
      {clarification && <p role="status">{clarification}</p>}
    </div>}
    <label>任务名称<input required maxLength={120} value={draft.name} onChange={(e) => update('name', e.target.value)} /></label>
    <label>任务说明<textarea required rows={3} maxLength={16384} value={draft.instruction} onChange={(e) => update('instruction', e.target.value)} /></label>
    <div className="schedule-grid">
      <label>执行周期<select value={draft.type} onChange={(e) => update('type', e.target.value as Schedule['type'])}>
        <option value="calendar">日历周期</option><option value="interval">固定间隔</option>
        <option value="once">一次</option><option value="cron">Cron 表达式</option>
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
    </div>
    {availability && <fieldset className="schedule-email">
      <legend>邮件通知</legend>
      {([{ key: 'onSuccess', label: '成功时发邮件' }, { key: 'onFailure', label: '失败时发邮件' }] as const).map(({ key, label }) =>
        <label key={key}><input type="checkbox" checked={draft.emailNotifications[key]}
          disabled={working || availability !== 'available' && !draft.emailNotifications[key] && !editing?.emailNotifications?.[key]}
          onChange={(event) => update('emailNotifications', { ...draft.emailNotifications, [key]: event.target.checked })} />{label}</label>)}
      <small className="muted">{availability === 'verified_email_required' ? '请在账号设置中确认已验证的邮箱后启用通知。' :
        availability === 'unavailable' ? '邮件通知暂不可用。' : '邮件发往账号设置中当前已验证的邮箱。'}</small>
    </fieldset>}
    {availabilityError && <p role="status">无法读取邮件通知设置。 <button type="button" onClick={() => setAvailabilityAttempt((count) => count + 1)}>重试</button></p>}
    {draft.type === 'calendar' && <fieldset className="schedule-calendar">
      <legend>执行时间</legend>
      <label className="schedule-frequency">重复周期<select value={draft.frequency} onChange={(e) => {
        const frequency = e.target.value as Frequency;
        setDraft({ ...draft, frequency, times: draft.times.map((slot) => ({ ...slot, day: frequency === 'weekly' ? Math.min(slot.day ?? 1, 7) : slot.day ?? 1 })) });
        setPreview(undefined);
      }}><option value="daily">每天</option><option value="weekly">每周</option><option value="monthly">每月</option></select></label>
      {draft.times.map((slot, index) => <div className="schedule-calendar-row" key={index}>
        {draft.frequency !== 'daily' && <label>{draft.frequency === 'weekly' ? '星期' : '每月日期'}<select
          aria-label={draft.frequency === 'weekly' ? '星期' : '每月日期'} value={slot.day} onChange={(e) =>
          update('times', draft.times.map((item, i) => i === index ? { ...item, day: Number(e.target.value) } : item))}>
          {draft.frequency === 'weekly' ? weekdays.map((day, i) => <option key={day} value={i + 1}>{day}</option>) :
            Array.from({ length: 31 }, (_, i) => <option key={i} value={i + 1}>{i + 1} 日</option>)}
        </select></label>}
        <label>时间<input type="time" required value={slot.time} onChange={(e) =>
          update('times', draft.times.map((item, i) => i === index ? { ...item, time: e.target.value } : item))} /></label>
        {draft.times.length > 1 && <button type="button" aria-label={`移除第 ${index + 1} 个时间点`}
          onClick={() => update('times', draft.times.filter((_, i) => i !== index))}><X size={14} aria-hidden="true" /> 移除</button>}
      </div>)}
      {draft.frequency === 'monthly' && draft.times.some(({ day }) => (day ?? 0) > 28) &&
        <small className="muted">当月没有所选日期时，跳过该时间点。</small>}
      <button type="button" disabled={draft.times.length >= 48} onClick={() =>
        update('times', [...draft.times, { day: draft.times.at(-1)?.day ?? 1, time: '' }])}><Plus size={14} aria-hidden="true" /> 添加时间点</button>
    </fieldset>}
    {preview && <ul className="schedule-preview-list" aria-label="未来执行时间">{preview.map((time) => <li key={time}><Clock size={13} aria-hidden="true" /> {dateLabel(time, draft.timeZone)}</li>)}
      {!preview.length && <li>没有未来的执行时间。</li>}</ul>}
    {!contextID && actionButtons}
  </form>;

  if (contextID && inConversation) {
    return <dialog ref={modalRef} className="profile-dialog schedule-modal" aria-labelledby="schedule-modal-title"
      onCancel={(event) => { event.preventDefault(); if (!working) inConversation.close(false); }}
      onKeyDown={(event) => event.stopPropagation()}>
      <div className="profile-heading schedule-modal-head">
        <h2 id="schedule-modal-title" className="dialog-title-with-icon"><CalendarClock size={18} aria-hidden="true" /><span>新建定时任务</span></h2>
        <button type="button" className="icon-button" aria-label="关闭" disabled={working} onClick={() => inConversation.close(false)}><X size={18} /></button>
      </div>
      <div className="schedule-modal-body">
        {error && <p role="alert" className="error">{error}</p>}
        {formContent}
      </div>
      <div className="schedule-modal-footer">{actionButtons}</div>
    </dialog>;
  }

  return <div className="schedule-area">
    <div className="schedule-bar">
      <div className="schedule-heading">
        <h2>任务计划</h2>
        <p className="muted">按计划自动唤醒助手执行任务并投递报告</p>
      </div>
      <button type="button" ref={createTrigger} className="primary" onClick={(event) => edit(event.currentTarget)} disabled={working || !enabled}><Plus size={16} aria-hidden="true" /> 新建任务</button>
    </div>
    {!enabled && <p role="status" className="muted">定时任务已关闭。仍可查看历史或取消运行。</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {linkedRun && <section className="schedule-item schedule-linked-run" aria-labelledby="schedule-run-heading">
      <div className="schedule-bar">
        <h3 id="schedule-run-heading" tabIndex={-1} ref={detailHeading}>定时任务运行详情</h3>
        <button type="button" onClick={() => {
          closeLinkedRun?.();
          requestAnimationFrame(() => createTrigger.current?.focus());
        }}>关闭详情</button>
      </div>
      {linkedError ? <div><p role="alert">{linkedError}</p>
        <button type="button" onClick={() => { setLinkedError(''); setDetailAttempt((count) => count + 1); }}>重新加载运行</button></div> :
        linkedDetail ? renderRun(linkedDetail, linkedRun.task, tasks.find(({ id }) => id === linkedRun.task)?.schedule.timeZone, true) :
        <p role="status">正在加载运行记录…</p>}
    </section>}
    {formContent}
    {loading && <p role="status" className="muted">正在加载任务…</p>}
    {!loading && !tasks.length && <div className="empty-state-card"><CalendarClock size={24} aria-hidden="true" /><p className="muted">还没有定时任务。</p></div>}
    <div className="schedule-list">{tasks.map((task) => {
      const conversation = conversations.find(({ id }) => id === task.conversationId);
      return <article key={task.id} className="schedule-item">
      <div className="schedule-bar">
        <div className="schedule-item-head">
          <span className="schedule-item-icon" aria-hidden="true"><CalendarClock size={17} /></span>
          <div>
            <h3>{task.name}</h3>
            <p className="muted schedule-meta"><Clock size={13} aria-hidden="true" /> {task.state === 'active' && task.nextAt ? `下次 ${dateLabel(task.nextAt, task.schedule.timeZone)}` : '没有待执行的计划'} · {task.schedule.timeZone}</p>
          </div>
        </div>
        <span className="status-pill state-dot" data-tone={stateTone(task.state)}>{states[task.state]}</span>
      </div>
      <p className="schedule-instruction">{task.instruction}</p>
      <p className="muted schedule-conv">{conversation ? `${conversation.title}${conversation.archived ? '（已归档）' : ''}` :
        task.conversationId ? '已关联对话' : '首次运行时创建对话'}</p>
      <div className="schedule-actions">
        {task.conversationId && <button type="button" onClick={() => openConversation(task.conversationId!)}><MessagesSquare size={14} aria-hidden="true" /> 打开对话</button>}
        {enabled && ['active', 'paused'].includes(task.state) && <button type="button" disabled={working} onClick={(event) => edit(event.currentTarget, task)}><Pencil size={14} aria-hidden="true" /> 编辑</button>}
        {task.state === 'active' && <button type="button" disabled={working} onClick={() => command(task.id, '/pause', 'POST', '任务已暂停')}><Pause size={14} aria-hidden="true" /> 暂停</button>}
        {enabled && task.state === 'paused' && <button type="button" disabled={working} onClick={() => command(task.id, '/resume', 'POST', '任务已恢复')}><Play size={14} aria-hidden="true" /> 恢复</button>}
        <button type="button" disabled={working || !enabled} onClick={() => { setInspecting(task.id); setRuns([]); setOlderRuns([]); setRunCursor(null); command(task.id, '/runs', 'POST', '已触发立即运行'); }}><Zap size={14} aria-hidden="true" /> 立即运行</button>
        <button type="button" aria-expanded={inspecting === task.id} onClick={() => { setRuns([]); setOlderRuns([]); setRunCursor(null); setInspecting(inspecting === task.id ? '' : task.id); }}><History size={14} aria-hidden="true" /> 运行历史</button>
        <button type="button" className="danger-button" disabled={working} onClick={(event) => {
          deleteTrigger.current = event.currentTarget;
          setDeleteError('');
          setDeletingTask(task);
        }}><Trash2 size={14} aria-hidden="true" /> 删除</button>
      </div>
      {inspecting === task.id && <div className="schedule-runs">
        {!runs.length && <p className="muted">暂无运行记录。</p>}
        {[...runs, ...olderRuns.filter((run) => !runs.some(({ id }) => id === run.id))]
          .map((run) => renderRun(run, task.id, task.schedule.timeZone))}
        {runCursor && <button type="button" disabled={working} onClick={() => void execute(async () => {
          const result = await api<{ runs: Run[]; nextCursor: string | null }>(`${endpoint}/${task.id}/runs?before=${runCursor}`);
          setOlderRuns((current) => [...current, ...result.runs]);
          setRunCursor(result.nextCursor);
        })}>加载更早的记录</button>}
      </div>}
    </article>; })}</div>
    <ConfirmDialog
      open={!!deletingTask}
      title="删除定时任务"
      message={deletingTask ? `确定删除任务「${deletingTask.name}」？删除后将停止后续计划执行。` : ''}
      confirmLabel="确认删除"
      danger
      busy={working}
      error={deleteError}
      onCancel={() => {
        setDeletingTask(null);
        requestAnimationFrame(() => {
          const trigger = deleteTrigger.current?.isConnected ? deleteTrigger.current : createTrigger.current;
          trigger?.focus({ preventScroll: true });
        });
      }}
      onConfirm={async () => {
        if (!deletingTask || working) return;
        setWorking(true);
        setDeleteError('');
        try {
          await api(`${endpoint}/${deletingTask.id}`, { method: 'DELETE' }).catch((failure: unknown) => {
            if (!(failure instanceof ApiError && failure.status === 404 && failure.code === 'SCHEDULED_TASK_NOT_FOUND')) throw failure;
          });
          setTasks((current) => current.filter(({ id }) => id !== deletingTask.id));
          if (inspecting === deletingTask.id) setInspecting('');
          if (editing?.id === deletingTask.id) {
            setEditing(undefined);
            setDraft(undefined);
          }
          setDeletingTask(null);
          requestAnimationFrame(() => {
            createTrigger.current?.focus({ preventScroll: true });
            showToast('任务已删除');
          });
        } catch (failure) {
          setDeleteError(failure instanceof Error ? failure.message : '删除失败，请重试。');
        } finally {
          setWorking(false);
        }
      }}
    />
  </div>;
}
