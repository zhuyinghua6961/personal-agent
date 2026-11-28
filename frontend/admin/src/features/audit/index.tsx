import { useState, type FormEvent } from 'react';
import { Search } from 'lucide-react';
import { dateLabel, type AdminPageProps } from '../../api';
import { Pager, usePage } from '../paging';

const actions: Record<string, string> = {
  'account.update': '账号变更', 'account.invite': '创建邀请', 'model_config.publish': '发布模型配置',
  'model_config.rollback': '回滚模型配置', 'model_config.test': '测试模型',
  'model_config.credential_update': '更新模型密钥', 'announcement.publish': '发布公告', 'announcement.withdraw': '撤回公告',
};
type AuditEvent = {
  id: string; createdAt: string; actorId: string; action: string; targetId: string;
  result: 'success' | 'failure'; requestId: string; changes: Record<string, unknown>; reason: string | null;
};

export default function Audit({ api }: AdminPageProps) {
  const [filters, setFilters] = useState('');
  const [filterError, setFilterError] = useState('');
  const paging = usePage<AuditEvent>(api, '/v1/admin/audit-events', filters);
  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(event.currentTarget)) {
      if (typeof value !== 'string' || !value.trim()) continue;
      params.set(key, key === 'from' || key === 'to' ? new Date(value).toISOString() : value.trim());
    }
    const from = params.get('from');
    const to = params.get('to');
    if (from && to && from >= to) {
      setFilterError('结束时间必须晚于开始时间。');
      return;
    }
    setFilterError('');
    paging.reset();
    setFilters(params.toString());
  }
  return <>
    <div className="page-header"><h1>操作日志</h1></div>
    <form className="filters" onSubmit={filter}>
      <label><span>操作者 ID</span><input name="actorId" maxLength={1024} /></label>
      <label><span>操作</span><select name="action"><option value="">全部操作</option>{Object.entries(actions).map(([key, label]) =>
        <option key={key} value={key}>{label}</option>)}</select></label>
      <label><span>目标 ID</span><input name="targetId" maxLength={1024} /></label>
      <label><span>开始时间</span><input type="datetime-local" name="from" /></label>
      <label><span>结束时间</span><input type="datetime-local" name="to" /></label>
      <button type="submit"><Search size={16} />查询</button>
    </form>
    {filterError && <p className="error" role="alert">{filterError}</p>}
    <div className="table-frame">
      <div className="table-scroll"><table>
        <thead><tr><th>时间</th><th>操作者 ID</th><th>操作</th><th>目标 ID</th><th>结果</th><th>详情</th></tr></thead>
        <tbody>{paging.page?.items.map((entry) => <tr key={entry.id}>
          <td className="date-cell">{dateLabel(entry.createdAt)}</td>
          <td className="break-word">{entry.actorId}</td><td>{actions[entry.action] ?? entry.action}</td><td className="break-word">{entry.targetId}</td>
          <td><span className={`status ${entry.result === 'success' ? 'active' : 'suspended'}`}>{entry.result === 'success' ? '成功' : '失败'}</span></td>
          <td><details><summary>查看</summary><dl className="metadata audit-meta">
            <dt>请求 ID</dt><dd className="mono">{entry.requestId}</dd>
            {entry.reason && <><dt>原因</dt><dd>{entry.reason}</dd></>}
            {Object.keys(entry.changes).length > 0 && <><dt>变更</dt><dd><pre>{JSON.stringify(entry.changes, null, 2)}</pre></dd></>}
          </dl></details></td>
        </tr>)}</tbody>
      </table></div>
      {paging.error ? <p className="table-note error" role="alert">{paging.error}</p> : !paging.page || !paging.page.items.length
        ? <p className="table-note" role="status">{paging.page ? '没有匹配的操作日志' : '正在加载操作日志…'}</p> : null}
      <Pager {...paging} />
    </div>
  </>;
}
