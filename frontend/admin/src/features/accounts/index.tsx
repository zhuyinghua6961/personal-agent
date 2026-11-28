import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ChevronRight, Search, X } from 'lucide-react';
import { ApiError, dateLabel, errorMessage, type AdminApi, type AdminPageProps } from '../../api';
import { Pager, usePage } from '../paging';

const roleLabels = { user: '普通用户', operator: '运营管理员', owner: '所有者' };
const statusLabels = { active: '启用', suspended: '停用' };
type Account = {
  id: string; email: string | null; role: keyof typeof roleLabels; status: keyof typeof statusLabels;
  createdAt: string; lastLoginAt: string | null; revision: number;
};
const accountsPath = '/v1/admin/accounts';
const accountPath = (id: string) => `${accountsPath}/${encodeURIComponent(id)}`;

export default function Accounts({ account, api, onIdentityChanged }: AdminPageProps & { onIdentityChanged: () => void }) {
  const [filters, setFilters] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const paging = usePage<Account>(api, accountsPath, filters);
  const owner = account.role === 'owner';
  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(event.currentTarget)) {
      if (typeof value === 'string' && value.trim()) params.set(key, value.trim());
    }
    paging.reset();
    setFilters(params.toString());
  }
  return <>
    <div className="page-header"><h1>账号</h1></div>
    <form className="filters" onSubmit={filter}>
      <label className="search-field"><span>邮箱或账号 ID</span><input name="q" type="search" placeholder="搜索账号" maxLength={256} /></label>
      <label><span>角色</span><select name="role" defaultValue=""><option value="">全部角色</option>{Object.entries(roleLabels).map(([id, text]) =>
        <option key={id} value={id}>{text}</option>)}</select></label>
      <label><span>状态</span><select name="status" defaultValue=""><option value="">全部状态</option>{Object.entries(statusLabels).map(([id, text]) =>
        <option key={id} value={id}>{text}</option>)}</select></label>
      <button type="submit"><Search size={16} />查询</button>
    </form>
    <div className="table-frame">
      <div className="table-scroll"><table className="accounts-table">
        <thead><tr><th>邮箱 / 账号 ID</th><th>角色</th><th>状态</th><th>最近登录</th><th aria-label="详情" /></tr></thead>
        <tbody>{paging.page?.items.map((row) => <tr key={row.id}>
          <td><button className="table-link" onClick={() => setSelected(row.id)}>{row.email ?? row.id}</button>{row.email && <small>{row.id}</small>}</td>
          <td>{roleLabels[row.role]}</td><td><span className={`status ${row.status}`}>{statusLabels[row.status]}</span></td>
          <td className="date-cell">{dateLabel(row.lastLoginAt)}</td>
          <td><button className="icon-button" aria-label={`查看 ${row.email ?? row.id} 详情`} title="查看详情" onClick={() => setSelected(row.id)}><ChevronRight size={18} /></button></td>
        </tr>)}</tbody>
      </table></div>
      {paging.error ? <p className="table-note error" role="alert">{paging.error}</p> : !paging.page || !paging.page.items.length
        ? <p className="table-note" role="status">{paging.page ? '没有匹配的账号' : '正在加载账号…'}</p> : null}
      <Pager {...paging} />
    </div>
    {selected && <AccountDialog key={selected} api={api} id={selected} owner={owner} onClose={() => setSelected(null)} onSave={() => {
      paging.refresh();
      if (selected === account.id) onIdentityChanged();
    }} />}
  </>;
}
function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} onCancel={(event) => { event.preventDefault(); onClose(); }} aria-labelledby="dialog-title">
    <header><h2 id="dialog-title">{title}</h2><button className="icon-button" aria-label="关闭" title="关闭" onClick={onClose}><X size={19} /></button></header>
    <div className="dialog-body">{children}</div>
  </dialog>;
}

function AccountDialog({ api, id, owner, onClose, onSave }: { api: AdminApi; id: string; owner: boolean; onClose: () => void; onSave: () => void }) {
  const [row, setRow] = useState<Account | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void api<Account>(accountPath(id), { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setRow(value); })
      .catch((failure) => { if (!controller.signal.aborted) setError(errorMessage(failure)); });
    return () => controller.abort();
  }, [api, id]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!row || busy) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setSaved(false);
    setError('');
    try {
      const updated = await api<Account>(accountPath(id), {
        method: 'PATCH', body: JSON.stringify({ ...Object.fromEntries(data), revision: row.revision }),
      });
      setRow(updated);
      setSaved(true);
      onSave();
    } catch (failure) {
      setError(errorMessage(failure));
      if (failure instanceof ApiError && failure.code === 'REVISION_CONFLICT') {
        const latest = await api<Account>(accountPath(id)).catch(() => null);
        setRow(latest);
        onSave();
      }
    } finally { setBusy(false); }
  }
  return <Dialog title="账号详情" onClose={onClose}>
    {error && <p className="error" role="alert">{error}</p>}
    {saved && <p className="success" role="status">账号已更新</p>}
    {row ? <>
      <dl className="metadata">
        <dt>账号 ID</dt><dd>{row.id}</dd><dt>邮箱</dt><dd>{row.email ?? '暂无'}</dd>
        <dt>创建时间</dt><dd>{dateLabel(row.createdAt)}</dd><dt>最近登录</dt><dd>{dateLabel(row.lastLoginAt)}</dd>
        <dt>角色</dt><dd>{roleLabels[row.role]}</dd><dt>状态</dt><dd>{statusLabels[row.status]}</dd>
      </dl>
      {owner && <form onSubmit={(event) => void save(event)} key={row.revision} className="dialog-form">
        <div className="split-fields">
          <label><span>调整角色</span><select name="role" defaultValue={row.role}>{Object.entries(roleLabels).map(([id, text]) => <option key={id} value={id}>{text}</option>)}</select></label>
          <label><span>调整状态</span><select name="status" defaultValue={row.status}>{Object.entries(statusLabels).map(([id, text]) => <option key={id} value={id}>{text}</option>)}</select></label>
        </div>
        <label><span>操作原因</span><textarea name="reason" required maxLength={500} rows={3} /></label>
        <div className="dialog-actions"><button type="button" onClick={onClose}>关闭</button><button className="primary" disabled={busy}>{busy ? '正在保存…' : '保存变更'}</button></div>
      </form>}
    </> : !error && <p role="status">正在加载详情…</p>}
  </Dialog>;
}
