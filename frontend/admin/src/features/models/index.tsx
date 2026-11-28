import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { FlaskConical, KeyRound, Plus, RefreshCw, RotateCcw, Save, Send, Trash2 } from 'lucide-react';
import { ApiError, dateLabel, errorMessage } from '../../api';
import type { AdminPageProps, Page } from '../../api';
import './models.css';

const root = '/v1/admin/model-config';
const idPattern = '[A-Za-z0-9._\\-]+';
interface Model { id: string; name: string; upstreamModel: string; enabled: boolean }
interface Provider {
  id: string; name: string; baseUrl: string; protocol: 'openai-compatible'; models: Model[];
  includeUsage?: boolean; hasApiKey: boolean;
}
interface Draft { revision: number; providers: Provider[] }
interface State { activeVersionId: string; activeConfig: { providers: Provider[] }; draft: Draft }
interface Version { versionId: string; publishedAt: string; publishedBy: string; reason: string; rollbackOf: string | null }
interface TestResult { ok: boolean; latencyMs: number; errorCode?: string }
type Row<T> = T & { rowKey: string; isNew?: boolean };
type EditProvider = Row<Omit<Provider, 'models'> & { models: Row<Model>[] }>;

function rows(providers: Provider[]): EditProvider[] {
  return providers.map((provider) => ({ ...provider, rowKey: provider.id,
    models: provider.models.map((model) => ({ ...model, rowKey: model.id })) }));
}

function payload(providers: EditProvider[]) {
  return providers.map(({ rowKey: _, isNew: __, hasApiKey: ___, models, ...provider }) => ({
    ...provider, models: models.map(({ rowKey: _key, isNew: _new, ...model }) => model),
  }));
}

function ProviderList({ providers }: { providers: Provider[] }) {
  if (!providers.length) return <p className="muted">暂无供应商。</p>;
  return <div className="model-provider-list">{providers.map((provider) => <section key={provider.id}>
    <div className="model-row"><h3>{provider.name} <code>{provider.id}</code></h3>
      <span className={provider.hasApiKey ? 'model-success' : 'muted'}>
        <KeyRound size={15} />{provider.hasApiKey ? '密钥已配置' : '密钥未配置'}
      </span>
    </div>
    <p className="muted model-address">{provider.baseUrl} · {provider.protocol}</p>
    {provider.models.length ? <div className="model-table model-provider-table"><table role="table">
      <thead><tr><th>模型</th><th>模型 ID</th><th>上游模型</th><th>状态</th></tr></thead>
      <tbody role="rowgroup">{provider.models.map((model) => <tr role="row" key={model.id}><td role="cell">{model.name}</td>
        <td role="cell"><code>{provider.id}/{model.id}</code></td>
        <td role="cell"><span className="model-mobile-label">上游模型 </span>{model.upstreamModel}</td>
        <td role="cell">{model.enabled ? '已启用' : '已停用'}</td></tr>)}</tbody>
    </table></div> : <p className="muted">暂无模型。</p>}
  </section>)}</div>;
}

function DraftEditor({ providers, onChange, onSave, disabled }: {
  providers: EditProvider[]; onChange: (value: EditProvider[]) => void;
  onSave: (event: FormEvent<HTMLFormElement>) => void; disabled: boolean;
}) {
  function update(index: number, patch: Partial<EditProvider>) {
    onChange(providers.map((entry, current) => current === index ? { ...entry, ...patch } : entry));
  }
  return <form onSubmit={onSave} className="model-edit">
    <fieldset disabled={disabled}>
      <div className="model-row"><h3>供应商与模型</h3>
        <button type="button" onClick={() => onChange([...providers, { id: '', name: '', baseUrl: '',
          protocol: 'openai-compatible', models: [], hasApiKey: false, rowKey: crypto.randomUUID(), isNew: true }])}>
          <Plus size={16} />添加供应商
        </button>
      </div>
      {!providers.length && <p className="muted">暂无供应商。</p>}
      {providers.map((provider, index) => <section key={provider.rowKey} className="model-provider-edit">
        <div className="model-row"><h4>{provider.name || '新供应商'}</h4>
          <button type="button" className="icon-button" aria-label={`移除供应商 ${provider.name || index + 1}`} title="移除供应商"
            onClick={() => onChange(providers.filter((_, current) => current !== index))}><Trash2 size={17} /></button>
        </div>
        <div className="model-fields model-provider-fields">
          <label>供应商名称<input required maxLength={200} value={provider.name} onChange={(event) => update(index, { name: event.target.value })} /></label>
          <label>供应商 ID<input required pattern={idPattern} maxLength={128} readOnly={!provider.isNew}
            value={provider.id} onChange={(event) => update(index, { id: event.target.value })} /></label>
          <label>API 根地址<input required type="url" maxLength={2048} value={provider.baseUrl}
            onChange={(event) => update(index, { baseUrl: event.target.value })} /></label>
        </div>
        <div className="model-row model-models-heading"><strong>模型</strong>
          <button type="button" onClick={() => update(index, { models: [...provider.models, { rowKey: crypto.randomUUID(),
            isNew: true, id: '', name: '', upstreamModel: '', enabled: true }] })}><Plus size={16} />添加模型</button>
        </div>
        {provider.models.map((model, modelIndex) => {
          function changeModel(patch: Partial<Model>) {
            update(index, { models: provider.models.map((entry, current) => current === modelIndex ? { ...entry, ...patch } : entry) });
          }
          return <div className="model-fields model-model-fields" key={model.rowKey}>
            <label>模型名称<input required maxLength={200} value={model.name} onChange={(event) => changeModel({ name: event.target.value })} /></label>
            <label>模型 ID<input required pattern={idPattern} maxLength={128} readOnly={!model.isNew} value={model.id}
              onChange={(event) => changeModel({ id: event.target.value })} /></label>
            <label>上游模型<input required maxLength={200} value={model.upstreamModel} onChange={(event) => changeModel({ upstreamModel: event.target.value })} /></label>
            <label className="model-check"><input type="checkbox" checked={model.enabled} onChange={(event) => changeModel({ enabled: event.target.checked })} />启用</label>
            <button type="button" className="icon-button" aria-label={`移除模型 ${model.name || modelIndex + 1}`} title="移除模型"
              onClick={() => update(index, { models: provider.models.filter((_, current) => current !== modelIndex) })}><Trash2 size={17} /></button>
          </div>;
        })}
      </section>)}
      <button className="primary" type="submit"><Save size={16} />保存草稿</button>
    </fieldset>
  </form>;
}

export default function Models({ account, api }: AdminPageProps) {
  const owner = account.role === 'owner';
  const [view, setView] = useState<'active' | 'draft' | 'history'>('active');
  const [data, setData] = useState<State>();
  const [history, setHistory] = useState<Page<Version>>();
  const [providers, setProviders] = useState<EditProvider[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [providerId, setProviderId] = useState('');
  const [modelId, setModelId] = useState('');
  const [test, setTest] = useState<TestResult>();
  const [rollbackTarget, setRollbackTarget] = useState('');

  function adopt(next: State) {
    setData(next);
    setProviders(rows(next.draft.providers));
    setTest(undefined);
  }
  async function load(signal?: AbortSignal) {
    const [state, versions] = await Promise.all([
      api<State>(root, { signal }), api<Page<Version>>(`${root}/versions`, { signal }),
    ]);
    if (signal?.aborted) return;
    adopt(state);
    setHistory(versions);
  }
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    void load(controller.signal).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [api]);

  async function perform(work: () => Promise<void>, success = '') {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
      setNotice(success);
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'REVISION_CONFLICT') {
        setRollbackTarget('');
        try {
          await load();
          setError('模型配置已更新，页面已重新加载。请核对版本后重试。');
        } catch {
          setError('模型配置已更新。请刷新后再试。');
        }
      } else setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  function send<T>(path: string, method: 'PUT' | 'POST', body: object) {
    return api<T>(`${root}${path}`, { method, body: JSON.stringify(body) });
  }
  const dirty = Boolean(data && JSON.stringify(payload(providers)) !== JSON.stringify(payload(rows(data.draft.providers))));
  const models = data?.draft.providers.flatMap((provider) => provider.models.filter((model) => model.enabled)
    .map((model) => ({ id: `${provider.id}/${model.id}`, label: `${provider.name} / ${model.name}` }))) ?? [];
  const selectedProvider = data?.draft.providers.find((entry) => entry.id === providerId)?.id ?? '';
  const selectedModel = models.some((entry) => entry.id === modelId) ? modelId : '';

  return <section className="model-config">
    <div className="model-row model-page-heading"><h1>模型配置</h1>
      <button type="button" disabled={busy || dirty} onClick={() => void perform(() => load())}><RefreshCw size={16} />刷新</button>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p className="model-success" role="status">{notice}</p>}
    {!data && busy && <p className="muted" role="status">正在加载模型配置…</p>}
    {data && <>
      <nav className="model-tabs" aria-label="模型配置视图">
        {([['active', '当前版本'], ['draft', '草稿'], ['history', '发布历史']] as const).map(([id, label]) =>
          <button type="button" aria-current={view === id ? 'page' : undefined} key={id} onClick={() => setView(id)}>{label}</button>)}
      </nav>
      {view === 'active' && <>
        <p className="model-version"><code>{data.activeVersionId}</code></p>
        <ProviderList providers={data.activeConfig.providers} />
      </>}
      {view === 'draft' && <>
        <div className="model-row model-section-heading"><h2>修订 {data.draft.revision}</h2>
          {owner && dirty && <button type="button" disabled={busy} onClick={() => setProviders(rows(data.draft.providers))}>
            <RotateCcw size={16} />放弃更改</button>}
        </div>
        {owner ? <>
          <DraftEditor providers={providers} onChange={setProviders} disabled={busy} onSave={(event) => {
            event.preventDefault();
            void perform(async () => {
              const draft = await send<Draft>('/draft', 'PUT', { revision: data.draft.revision, providers: payload(providers) });
              adopt({ ...data, draft });
            }, '草稿已保存。');
          }} />
          {dirty && <p className="muted">有未保存的更改。</p>}
          <div className="model-actions">
            <form onSubmit={(event) => {
              event.preventDefault();
              const field = event.currentTarget.elements.namedItem('apiKey') as HTMLInputElement;
              const apiKey = field.value;
              field.value = '';
              void perform(async () => {
                const { revision, hasApiKey } = await send<{ revision: number; hasApiKey: boolean }>(
                  `/draft/providers/${encodeURIComponent(selectedProvider)}/credential`, 'PUT', { revision: data.draft.revision, apiKey });
                adopt({ ...data, draft: { revision, providers: data.draft.providers.map((entry) =>
                  entry.id === selectedProvider ? { ...entry, hasApiKey } : entry) } });
              }, 'API Key 已更新。');
            }}>
              <fieldset disabled={busy || dirty || !data.draft.providers.length}>
                <h3>供应商密钥</h3>
                <div className="model-action-field"><label htmlFor="model-config-provider">供应商</label>
                  <select id="model-config-provider" required value={selectedProvider} onChange={(event) => setProviderId(event.target.value)}>
                  <option value="">选择供应商</option>
                  {data.draft.providers.map((entry) => <option value={entry.id} key={entry.id}>{entry.name} · {entry.hasApiKey ? '已配置' : '未配置'}</option>)}
                  </select>
                </div>
                <label>新 API Key<input type="password" name="apiKey" key={providerId} required maxLength={8192} autoComplete="new-password" /></label>
                <button type="submit"><KeyRound size={16} />更新密钥</button>
              </fieldset>
            </form>
            <form onSubmit={(event) => {
              event.preventDefault();
              setTest(undefined);
              void perform(async () => setTest(await send<TestResult>('/draft/tests', 'POST',
                { revision: data.draft.revision, modelId: selectedModel })));
            }}>
              <fieldset disabled={busy || dirty || !models.length}>
                <h3>连接测试</h3>
                <div className="model-action-field"><label htmlFor="model-config-probe">启用的模型</label>
                  <select id="model-config-probe" required value={selectedModel}
                    onChange={(event) => { setModelId(event.target.value); setTest(undefined); }}>
                  <option value="">选择模型</option>
                  {models.map((entry) => <option value={entry.id} key={entry.id}>{entry.label}</option>)}
                  </select>
                </div>
                <button type="submit"><FlaskConical size={16} />测试连接</button>
                {test && <p role="status" className={test.ok ? 'model-success' : 'error'}>
                  {test.ok ? '连接成功' : `连接失败 · ${test.errorCode ?? 'UPSTREAM_ERROR'}`} · {test.latencyMs} 毫秒
                </p>}
              </fieldset>
            </form>
            <form onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              const reason = new FormData(form).get('reason');
              void perform(async () => {
                await send('/publish', 'POST', { revision: data.draft.revision, expectedActiveVersionId: data.activeVersionId, reason });
                form.reset();
                await load();
                setView('active');
              }, '模型配置已发布。');
            }}>
              <fieldset disabled={busy || dirty}>
                <h3>发布草稿</h3>
                <label>发布原因<input required name="reason" maxLength={500} /></label>
                <button type="submit" className="primary"><Send size={16} />发布版本</button>
              </fieldset>
            </form>
          </div>
        </> : <ProviderList providers={data.draft.providers} />}
      </>}
      {view === 'history' && <>
        <div className="model-table model-history"><table>
          <thead><tr><th>版本</th><th>发布时间</th><th>操作者</th><th>原因</th>{owner && <th>操作</th>}</tr></thead>
          <tbody>{history?.items.map((entry) => <tr key={entry.versionId}>
            <td><code>{entry.versionId}</code>{entry.versionId === data.activeVersionId && <div className="model-success">当前版本</div>}
              {entry.rollbackOf && <div className="muted">回滚自 <code>{entry.rollbackOf}</code></div>}</td>
            <td>{dateLabel(entry.publishedAt)}</td><td>{entry.publishedBy}</td><td>{entry.reason}</td>
            {owner && <td><button type="button" disabled={busy || dirty || entry.versionId === data.activeVersionId}
              onClick={() => setRollbackTarget(entry.versionId)}><RotateCcw size={16} />回滚</button></td>}
          </tr>)}</tbody>
        </table></div>
        {history?.nextCursor && <button className="model-more" type="button" disabled={busy} onClick={() => {
          const cursor = history.nextCursor;
          void perform(async () => {
            const next = await api<Page<Version>>(`${root}/versions?cursor=${encodeURIComponent(cursor!)}`);
            setHistory({ items: [...history.items, ...next.items], nextCursor: next.nextCursor });
          });
        }}>加载更多</button>}
        {owner && rollbackTarget && <form className="model-rollback" onSubmit={(event) => {
          event.preventDefault();
          const reason = new FormData(event.currentTarget).get('reason');
          void perform(async () => {
            await send('/rollback', 'POST', { targetVersionId: rollbackTarget, expectedActiveVersionId: data.activeVersionId, reason });
            setRollbackTarget('');
            await load();
            setView('active');
          }, '已回滚并发布新版本。');
        }}>
          <h3>回滚到 <code>{rollbackTarget}</code></h3>
          <label>回滚原因<input required name="reason" maxLength={500} disabled={busy} /></label>
          <div className="model-row"><button type="button" disabled={busy} onClick={() => setRollbackTarget('')}>取消</button>
            <button type="submit" className="primary" disabled={busy || dirty}><RotateCcw size={16} />确认回滚</button></div>
        </form>}
      </>}
    </>}
  </section>;
}
