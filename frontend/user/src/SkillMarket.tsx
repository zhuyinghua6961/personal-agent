import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, Globe, Package, Power, RotateCw, Search, Sparkles, Trash2, Upload, User } from 'lucide-react';
import type { Api, Skill } from './conversations';
import { ConfirmDialog } from './ConfirmDialog';
import './skills.css';

type MarketSkill = Skill & {
  state: 'enabled' | 'disabled' | 'removed';
  source: 'builtin' | 'personal' | 'community';
  published: boolean;
};
type Catalog = { discover: MarketSkill[]; installed: MarketSkill[] };
type Change = 'install' | 'enable' | 'disable' | 'remove' | 'publish';
const tabs = [{ id: 'discover', label: '发现' }, { id: 'installed', label: '已安装' }] as const;
const sources = { builtin: '内置', personal: '我创建的', community: '社区' };
const sourceIcons = { builtin: Package, personal: User, community: Globe };
const actions = { install: '安装', enable: '启用', disable: '禁用', remove: '删除', publish: '发布' };

export function SkillMarket({ api, onChange }: { api: Api; onChange: () => Promise<void> }) {
  const [tab, setTab] = useState<(typeof tabs)[number]['id']>('discover');
  const [query, setQuery] = useState('');
  const [catalog, setCatalog] = useState<Catalog>();
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmation, setConfirmation] = useState<{ skill: MarketSkill; action: 'remove' | 'publish' } | null>(null);
  const lastTab = useRef<HTMLButtonElement>(null);
  const confirmationTrigger = useRef<HTMLButtonElement | null>(null);
  const [confirmationError, setConfirmationError] = useState('');

  function closeConfirmation(destination: HTMLButtonElement | null) {
    setConfirmation(null);
    requestAnimationFrame(() => destination?.focus({ preventScroll: true }));
  }

  useEffect(() => {
    const controller = new AbortController();
    void api<Catalog>('/v1/skill-market', { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setCatalog(data);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '暂时无法加载技能。');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [api, reload]);

  const results = (catalog?.[tab] ?? []).filter(({ name, description }) =>
    [name, description].some((value) => value.toLowerCase().includes(query.trim().toLowerCase())));

  async function executeChange(skill: MarketSkill, action: Change) {
    if (pending) return;
    setPending(skill.id);
    setError('');
    setConfirmationError('');
    setNotice('');
    try {
      await api('/v1/skills/' + skill.id, action === 'remove' ? { method: 'DELETE' }
        : { method: 'PATCH', body: JSON.stringify({ action }) });
      const msg = actions[action] + '「' + skill.name + '」成功。';
      setNotice(msg);
      if (confirmation) closeConfirmation(lastTab.current);
      setReload((current) => current + 1);
      await onChange().catch(() => undefined);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : '操作失败，请重试。';
      if (confirmation) setConfirmationError(message);
      else setError(message);
    } finally {
      setPending('');
    }
  }

  function requestChange(skill: MarketSkill, action: Change, trigger?: HTMLButtonElement) {
    if (action === 'remove' || action === 'publish') {
      confirmationTrigger.current = trigger ?? null;
      setConfirmationError('');
      setConfirmation({ skill, action });
      return;
    }
    void executeChange(skill, action);
  }

  return <section className="skill-market" aria-label="技能市场">
    <div className="skill-market-toolbar">
      <div role="tablist" aria-label="技能" className="skill-market-tabs">
        {tabs.map(({ id, label }) => <button type="button" key={id} id={'skill-tab-' + id}
          ref={tab === id ? lastTab : undefined} role="tab" tabIndex={tab === id ? 0 : -1}
          aria-selected={tab === id} aria-controls="skill-market-panel"
          onClick={() => setTab(id)} onKeyDown={(event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const next = event.key === 'Home' ? 'discover' : event.key === 'End' ? 'installed' : id === 'discover' ? 'installed' : 'discover';
            setTab(next);
            document.getElementById('skill-tab-' + next)?.focus();
          }}>{label}</button>)}
      </div>
      <label className="skill-market-search">
        <Search size={15} aria-hidden="true" />
        <span className="visually-hidden">搜索市场技能</span>
        <input type="search" placeholder="搜索技能…" value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
    </div>
    <div id="skill-market-panel" className="skill-market-panel" role="tabpanel" aria-labelledby={'skill-tab-' + tab} tabIndex={0}>
      {loading && <p className="muted" role="status">正在加载技能…</p>}
      {error && <div className="skill-market-feedback"><p role="alert" className="error">{error}</p>
        {!catalog && <button type="button" onClick={() => {
          setLoading(true);
          setError('');
          setReload((current) => current + 1);
        }}><RotateCw size={14} aria-hidden="true" /> 重试</button>}</div>}
      {notice && <p role="status" className="skill-notice">{notice}</p>}
      {catalog && !results.length && <p className="skill-empty">{query ? '没有匹配的技能。' : tab === 'installed' ? '暂无已安装技能。' : '暂无可发现的技能。'}</p>}
      {!!results.length && <ul className="skill-market-list">
        {results.map((skill) => {
          const SourceIcon = sourceIcons[skill.source];
          return <li key={skill.id} className="skill-market-row">
            <div className="skill-market-head">
              <span className="skill-market-icon"><Sparkles size={17} aria-hidden="true" /></span>
              <div className="skill-market-info">
                <h2>{skill.name}</h2>
                <span className="skill-market-source"><SourceIcon size={13} aria-hidden="true" /> {sources[skill.source]}{skill.published && skill.source === 'personal' && ' · 已发布'}</span>
              </div>
              {tab === 'installed' && <span className="status-pill state-dot skill-market-state" data-enabled={skill.state === 'enabled'} data-tone={skill.state === 'enabled' ? 'success' : 'neutral'}>
                {skill.state === 'enabled' ? '已启用' : '已禁用'}
              </span>}
            </div>
            <p className="skill-market-desc">{skill.description}</p>
            <div className="skill-market-actions">
              {tab === 'discover' ? skill.state === 'removed'
                ? <button className="primary" type="button" disabled={!!pending} onClick={() => requestChange(skill, 'install')}><Download size={14} aria-hidden="true" /> 安装</button>
                : <span className="status-pill" data-tone={skill.state === 'disabled' ? 'neutral' : 'success'}><CheckCircle2 size={13} aria-hidden="true" /> {skill.locked ? '内置常驻' : skill.state === 'disabled' ? '已禁用' : '已安装'}</span>
                : skill.locked ? <span className="status-pill" data-tone="success"><CheckCircle2 size={13} aria-hidden="true" /> 系统内置 · 默认开启</span> : <>
                  <button type="button" disabled={!!pending} aria-label={(skill.state === 'enabled' ? '禁用 ' : '启用 ') + skill.name}
                    onClick={() => requestChange(skill, skill.state === 'enabled' ? 'disable' : 'enable')}>
                    <Power size={14} aria-hidden="true" /> {skill.state === 'enabled' ? '禁用' : '启用'}
                  </button>
                  {skill.source === 'personal' && !skill.published && <button type="button" disabled={!!pending}
                    aria-label={'发布 ' + skill.name} onClick={(event) => requestChange(skill, 'publish', event.currentTarget)}>
                    <Upload size={14} aria-hidden="true" /> 发布
                  </button>}
                  <button className="skill-delete" type="button" disabled={!!pending}
                    aria-label={'删除 ' + skill.name} onClick={(event) => requestChange(skill, 'remove', event.currentTarget)}>
                    <Trash2 size={14} aria-hidden="true" /> 删除
                  </button>
                </>}
            </div>
          </li>;
        })}
      </ul>}
    </div>
    <ConfirmDialog
      open={!!confirmation}
      title={confirmation?.action === 'remove' ? '删除技能' : '发布技能'}
      message={confirmation?.action === 'remove'
        ? `删除「${confirmation.skill.name}」？此账号将无法继续调用该技能。`
        : confirmation ? `发布「${confirmation.skill.name}」？其他用户可以在技能市场安装并使用其中的执行说明。` : ''}
      confirmLabel={confirmation?.action === 'remove' ? '确认删除' : '确认发布'}
      danger={confirmation?.action === 'remove'}
      busy={!!pending}
      error={confirmationError}
      onCancel={() => closeConfirmation(confirmationTrigger.current)}
      onConfirm={() => {
        if (confirmation) void executeChange(confirmation.skill, confirmation.action);
      }}
    />
  </section>;
}
