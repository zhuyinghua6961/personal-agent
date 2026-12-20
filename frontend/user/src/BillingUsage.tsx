import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronDown, ExternalLink, ReceiptText, RotateCw, Search, X } from 'lucide-react';
import { ApiError, type Api } from './conversations';

type Bill = { id: string; modelId: string; channel: string; state: string; phase: string; currency: string; createdAt: string;
  settledAt: string | null; charged: string; calculated: string | null; reversed: string };
type BillDetail = Bill & { upstreamModel: string; price: Record<typeof keys[number], string>; counts?: number[];
  subtotals?: string[]; rounding?: string; platformCovered: string; conversationId?: string; turnId?: string;
  ledgerId?: string; reversalId?: string; reversedAt?: string; usage?: { final: boolean } };
type Usage = { items: Bill[]; nextCursor: string | null; currency: string; from: string; to: string;
  summary: { requests: number; charged: string; reversed: string };
  series: { key: string; requests: number; charged: string; reversed: string }[] };
const channels: Record<string, string> = { web: '网页', qq: 'QQ', scheduled: '定时任务' };
const states: Record<string, string> = { pending: '待处理', reserved: '已预留', waiting: '待结算', charged: '已结算', waived: '免单' };
const keys = ['input', 'cacheRead', 'cacheWrite', 'output'] as const;
const labels = ['普通输入', '缓存读取', '缓存写入', '输出'];
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
function time(value: string) { return new Date(value).toLocaleString(); }
function dateFloor(value: string) { return new Date(value + 'T00:00:00'); }
const statusLabel = (bill: Pick<Bill, 'state'> & { phase?: string }) => bill.phase === 'shadow' && bill.state === 'charged' ? '已试算' : states[bill.state] ?? bill.state;

export function BillingUsage({ api }: { api: Api }) {
  const [usage, setUsage] = useState<Usage>();
  const [selected, setSelected] = useState('');
  const [filters, setFilters] = useState('');
  const [cursor, setCursor] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    const update = () => { setCursor(''); setRefresh((value) => value + 1); };
    window.addEventListener('billing.updated', update);
    return () => window.removeEventListener('billing.updated', update);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams(filters);
    params.set('timezone', timezone);
    if (cursor) params.set('cursor', cursor);
    if (cursor && usage) {
      params.set('from', usage.from);
      params.set('to', usage.to);
    }
    setLoading(true); setError('');
    void api<Usage>('/v1/billing/usage?' + params, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setUsage((previous) => cursor && previous ? { ...result, items: [...previous.items, ...result.items] } : result);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '消耗记录加载失败。');
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  // The stored boundaries are needed only when a user advances the cursor.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, filters, cursor, refresh]);
  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const params = new URLSearchParams();
    const from = String(fields.get('from') || '');
    const through = String(fields.get('through') || '');
    if (from) params.set('from', dateFloor(from).toISOString());
    if (through) {
      const end = dateFloor(through);
      end.setDate(end.getDate() + 1);
      params.set('to', end.toISOString());
    }
    for (const key of ['channel', 'model', 'state']) {
      const value = String(fields.get(key) || '').trim();
      if (value) params.set(key, value);
    }
    setUsage(undefined); setSelected(''); setCursor(''); setFilters(params.toString()); setRefresh((value) => value + 1);
  }
  return <section className="usage-panel" aria-label="消耗记录">
    <form className="usage-filters" onSubmit={search}>
      <label>开始日期<input type="date" name="from" /></label>
      <label>结束日期<input type="date" name="through" /></label>
      <label>渠道<select name="channel"><option value="">全部渠道</option>
        {Object.entries(channels).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
      </select></label>
      <label>模型 ID<input name="model" maxLength={257} /></label>
      <label>状态<select name="state"><option value="">全部状态</option>
        {Object.entries(states).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
      </select></label>
      <button type="submit" className="primary" disabled={loading}><Search size={14} aria-hidden="true" /> 查询消耗</button>
    </form>
    {loading && <p role="status" className="muted">正在读取消耗记录…</p>}
    {error && <p role="alert" className="error">{error} <button type="button" onClick={() => setRefresh((value) => value + 1)}><RotateCw size={14} aria-hidden="true" /> 重试</button></p>}
    {usage && <>
      <p className="usage-summary">{usage.summary.requests} 笔 · 实扣 {usage.currency} {usage.summary.charged} · 冲正 {usage.currency} {usage.summary.reversed}</p>
      {!!usage.series.length && <details className="usage-series"><summary><ChevronDown size={14} className="disclosure-chevron" aria-hidden="true" /> 按日查看汇总</summary>
        <ul className="wallet-ledger">{usage.series.map((day) => <li key={day.key}><span>{day.key} · {day.requests} 笔</span>
          <span>实扣 {usage.currency} {day.charged} · 冲正 {day.reversed}</span></li>)}</ul>
      </details>}
      {!usage.items.length && <p className="muted">该时段暂无消耗记录。</p>}
      <ul className="wallet-ledger">{usage.items.map((bill) => <li key={bill.id} className="usage-row">
        <button type="button" aria-expanded={selected === bill.id} onClick={() => setSelected(selected === bill.id ? '' : bill.id)}>
          <span>{bill.modelId}<small>{time(bill.createdAt)} · {channels[bill.channel]} · {statusLabel(bill)}</small></span>
          <strong>{bill.currency} {bill.charged}</strong>
        </button>
        {selected === bill.id && <BillingDetail api={api} id={bill.id} />}
      </li>)}</ul>
      {usage.nextCursor && <button type="button" disabled={loading || !!error} onClick={() => setCursor(usage.nextCursor!)}>更多消耗记录</button>}
    </>}
  </section>;
}

function BillingDetail({ api, id }: { api: Api; id: string }) {
  const [bill, setBill] = useState<BillDetail>();
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const update = (event: Event) => { if ((event as CustomEvent<{ id: string }>).detail.id === id) setRefresh((value) => value + 1); };
    window.addEventListener('billing.updated', update);
    setError('');
    void api<BillDetail>('/v1/billing/usage/' + id, { signal: controller.signal }).then(setBill).catch((failure) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '账单读取失败。');
    });
    return () => { controller.abort(); window.removeEventListener('billing.updated', update); };
  }, [api, id, refresh]);
  if (error) return <p role="alert" className="error">{error} <button type="button" onClick={() => setRefresh((value) => value + 1)}>重试</button></p>;
  if (!bill) return <p role="status" className="muted">正在读取账单…</p>;
  return <div className="usage-detail">
    <p>{bill.upstreamModel} · {statusLabel(bill)}{bill.settledAt ? ' · ' + time(bill.settledAt) : ''}</p>
    <div className="usage-table" tabIndex={0} role="region" aria-label="token 与费用构成">
      <table><thead><tr><th>类别</th><th>token</th><th>{bill.currency}/百万 token</th><th>金额</th></tr></thead>
        <tbody>{keys.map((key, i) => <tr key={key}><td>{labels[i]}</td><td>{bill.counts?.[i] ?? '—'}</td>
          <td>{bill.price[key]}</td><td>{bill.subtotals?.[i] ?? '—'}</td></tr>)}</tbody>
      </table>
    </div>
    {!bill.counts && <p className="muted">暂无可核实的完整用量。</p>}
    <p>理论费用 {bill.calculated ?? '—'} · 舍入差额 {bill.rounding ?? '—'} · 平台承担 {bill.platformCovered} · 实扣 {bill.charged} {bill.currency}</p>
    {bill.reversalId && <p>已冲正 {bill.currency} {bill.reversed}{bill.reversedAt ? ' · ' + time(bill.reversedAt) : ''}</p>}
    {bill.ledgerId && <small>流水 ID {bill.ledgerId}</small>}
    {bill.conversationId && !location.search.includes(bill.conversationId) && <p><a className="usage-link" href={'/?conversation=' + encodeURIComponent(bill.conversationId)}><ExternalLink size={13} aria-hidden="true" /> 查看原会话</a></p>}
  </div>;
}

type TurnScope = { conversationId: string; turnId: string };
type TurnBill = {
  items: (Pick<Bill, 'id' | 'modelId' | 'state' | 'currency' | 'charged' | 'reversed'> & { agent?: string })[];
  totals: { currency: string; charged: string; reversed: string; pending: number }[];
};

function TurnBillingDetail({ api, conversationId, turnId }: { api: Api } & TurnScope) {
  const [bill, setBill] = useState<TurnBill>();
  const [error, setError] = useState('');
  const [empty, setEmpty] = useState(false);
  const [selected, setSelected] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const sync = () => setRefresh((value) => value + 1);
    const update = (event: Event) => {
      if ((event as CustomEvent<{ turnId?: string }>).detail.turnId === turnId) sync();
    };
    window.addEventListener('billing.updated', update);
    window.addEventListener('billing.resync', sync);
    return () => {
      window.removeEventListener('billing.updated', update);
      window.removeEventListener('billing.resync', sync);
    };
  }, [turnId]);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api<TurnBill>(`/v1/conversations/${conversationId}/turns/${turnId}/billing`, { signal: controller.signal }).then((value) => {
      if (controller.signal.aborted) return;
      setBill(value);
      setEmpty(false);
    }).catch((failure) => {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 404) {
        setBill(undefined);
        setEmpty(true);
      } else {
        setError(failure instanceof Error ? failure.message : '账单读取失败。');
      }
    });
    return () => controller.abort();
  }, [api, conversationId, turnId, refresh]);
  return <>
    {error && <p role="alert" className="error">{error} <button type="button" onClick={() => setRefresh((value) => value + 1)}>重试</button></p>}
    {empty && <p className="muted">本轮暂无账单。</p>}
    {!bill && !error && !empty && <p role="status" className="muted">正在读取账单…</p>}
    {bill?.totals.map(({ currency, charged, reversed, pending }) => <p key={currency} className="usage-summary">
      实扣 {currency} {charged} · 冲正 {currency} {reversed}{pending > 0 && ` · ${pending} 笔待结算`}
    </p>)}
    {bill && <ul className="wallet-ledger">{bill.items.map((item) => <li key={item.id} className="usage-row">
      <button type="button" aria-expanded={selected === item.id} onClick={() => setSelected(selected === item.id ? '' : item.id)}>
        <span>{item.agent ? `子报告 · ${item.agent}` : '主回答'}<small>{item.modelId} · {statusLabel(item)}</small></span>
        <strong>{item.currency} {item.charged}</strong>
      </button>
      {selected === item.id && <BillingDetail api={api} id={item.id} />}
    </li>)}</ul>}
  </>;
}

export function AnswerBill({ api, id, turn }: { api: Api; id?: string; turn?: TurnScope }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = (element: HTMLDialogElement | null) => { if (element && !element.open) element.showModal(); };
  return <div className="answer-export"><button ref={trigger} type="button" className="bill-trigger" onClick={() => setOpen(true)}><ReceiptText size={14} aria-hidden="true" /> 查看账单</button>
    {open && <dialog ref={dialog} className="profile-dialog wallet-dialog" aria-label="本轮账单" onClose={() => {
      setOpen(false);
      trigger.current?.focus();
    }}>
      <div className="profile-heading"><h2 className="dialog-title-with-icon"><ReceiptText size={17} aria-hidden="true" /><span>本轮账单</span></h2><form method="dialog">
        <button autoFocus type="submit" className="icon-button" aria-label="关闭账单"><X size={18} /></button>
      </form></div>
      {turn ? <TurnBillingDetail api={api} {...turn} /> : id && <BillingDetail api={api} id={id} />}
    </dialog>}
  </div>;
}
