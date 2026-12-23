import { useMemo, useState } from 'react';
import { AlertTriangle, Archive, CheckCircle2, Mail, MailCheck, MailOpen, Paperclip, Send, Trash2, XCircle } from 'lucide-react';
import { ApiError, type Api, type EmailActionDraft, type EmailComposeDraft, type EmailOrganizeDraft } from './conversations';
import { fileSizeLabel } from './FileTypeIcon';
import { showToast } from '../../toast';
import './email.css';

const statusLabels: Record<EmailActionDraft['status'], string> = {
  pending: '待确认',
  executing: '执行中',
  executed: '已完成',
  cancelled: '已取消',
  superseded: '已替代',
  failed: '执行失败',
  expired: '已失效',
};

const composeModeLabels: Record<string, string> = {
  compose: '发送新邮件',
  reply: '回复邮件',
  forward: '转发邮件',
};

const organizeActionMeta: Record<string, { label: string; button: string; danger?: boolean; icon: typeof Mail }> = {
  mark_read: { label: '标记为已读', button: '确认标记已读', icon: MailCheck },
  mark_unread: { label: '标记为未读', button: '确认标记未读', icon: MailOpen },
  archive: { label: '归档邮件', button: '确认归档', icon: Archive },
  delete: { label: '删除邮件', button: '确认删除', danger: true, icon: Trash2 },
};

function parseEmailAddresses(raw: string): string[] {
  return raw
    .split(/[\s,;，；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function sourceKindTag(kind?: string) {
  if (kind === 'email_attachment') return '邮件附件';
  if (kind === 'generated') return '生成文件';
  return '会话上传';
}

export function EmailActionDraftCard({
  api,
  conversationId,
  draft,
  onUpdated,
}: {
  api: Api;
  conversationId: string;
  draft: EmailActionDraft;
  onUpdated: (next: EmailActionDraft) => void;
}) {
  if (draft.kind === 'compose') {
    return <ComposeDraftCard api={api} conversationId={conversationId} draft={draft} onUpdated={onUpdated} />;
  }
  return <OrganizeDraftCard api={api} conversationId={conversationId} draft={draft} onUpdated={onUpdated} />;
}

function ComposeDraftCard({
  api,
  conversationId,
  draft,
  onUpdated,
}: {
  api: Api;
  conversationId: string;
  draft: EmailActionDraft;
  onUpdated: (next: EmailActionDraft) => void;
}) {
  const source = (draft.final ?? draft.draft) as EmailComposeDraft;
  const orig = draft.draft as EmailComposeDraft;
  const uncertain = draft.errorCode === 'EMAIL_DELIVERY_UNCERTAIN';
  const editable = draft.status === 'pending' || (draft.status === 'failed' && !uncertain);

  const [mailboxId, setMailboxId] = useState(source.mailboxId ?? draft.mailboxId ?? '');
  const [toInput, setToInput] = useState((source.to ?? []).join(', '));
  const [ccInput, setCcInput] = useState((source.cc ?? []).join(', '));
  const [bccInput, setBccInput] = useState((source.bcc ?? []).join(', '));
  const [showCcBcc, setShowCcBcc] = useState(Boolean(source.cc?.length || source.bcc?.length));
  const [subject, setSubject] = useState(source.subject ?? '');
  const [body, setBody] = useState(source.body ?? '');
  const [selectedAttachmentIds, setSelectedAttachmentIds] = useState<string[]>(
    () => (source.attachments ?? []).map((item) => item.id),
  );
  const [busy, setBusy] = useState<'confirm' | 'cancel' | ''>('');
  const [error, setError] = useState(draft.errorMessage ?? '');

  const availableAttachments = orig.availableAttachments ?? source.attachments ?? [];
  const availableMailboxes = orig.availableMailboxes ?? [];
  const maxMB = orig.maxAttachmentMB ?? source.maxAttachmentMB ?? 20;

  const selectedAttachments = useMemo(
    () => availableAttachments.filter((item) => selectedAttachmentIds.includes(item.id)),
    [availableAttachments, selectedAttachmentIds],
  );
  const totalBytes = useMemo(
    () => selectedAttachments.reduce((sum, item) => sum + item.size, 0),
    [selectedAttachments],
  );
  const overSize = totalBytes > maxMB * 1024 * 1024;

  function toggleAttachment(id: string) {
    setSelectedAttachmentIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  }

  async function handleConfirm() {
    if (!editable || busy) return;
    const to = parseEmailAddresses(toInput);
    const cc = parseEmailAddresses(ccInput);
    const bcc = parseEmailAddresses(bccInput);
    if (!to.length) {
      setError('请至少填写一个收件人邮箱地址。');
      return;
    }
    if (!subject.trim()) {
      setError('请填写邮件主题。');
      return;
    }
    if (overSize) {
      setError(`已选附件总大小超过上限（${maxMB} MiB），请取消勾选部分附件。`);
      return;
    }
    setBusy('confirm');
    setError('');
    try {
      const targetConv = draft.conversationId || conversationId;
      const res = await api<{ draft: EmailActionDraft; error?: { code: string; message: string } }>(
        `/v1/conversations/${targetConv}/email-drafts/${draft.draftId}/confirm`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': `email-confirm:${draft.draftId}` },
          body: JSON.stringify({
            mailboxId,
            to,
            cc,
            bcc,
            subject: subject.trim(),
            body,
            attachmentIds: selectedAttachmentIds,
          }),
        },
      );
      onUpdated(res.draft);
      if (res.error) {
        setError(res.error.message);
      } else {
        showToast('邮件已发送');
      }
    } catch (failure) {
      setError(failure instanceof ApiError || failure instanceof Error ? failure.message : '发送失败，请重试。');
    } finally {
      setBusy('');
    }
  }

  async function handleCancel() {
    if (!editable || busy) return;
    setBusy('cancel');
    setError('');
    try {
      const targetConv = draft.conversationId || conversationId;
      const res = await api<{ draft: EmailActionDraft }>(
        `/v1/conversations/${targetConv}/email-drafts/${draft.draftId}/cancel`,
        { method: 'POST', body: '{}' },
      );
      onUpdated(res.draft);
      showToast('已取消该邮件草稿');
    } catch (failure) {
      setError(failure instanceof ApiError || failure instanceof Error ? failure.message : '取消失败，请重试。');
    } finally {
      setBusy('');
    }
  }

  return (
    <section className="skill-draft email-draft-card" aria-label="邮件草稿确认卡片">
      <header className="email-draft-header">
        <h3>
          <Mail size={17} aria-hidden="true" />
          <span>{composeModeLabels[source.mode] ?? '发送邮件'}</span>
        </h3>
        <span className="status-pill" data-tone={draft.status === 'executed' ? 'success' : draft.status === 'failed' ? 'danger' : 'neutral'} role="status">
          {draft.status === 'executed' && <CheckCircle2 size={13} aria-hidden="true" />}
          {draft.status === 'failed' && <AlertTriangle size={13} aria-hidden="true" />}
          {draft.status === 'cancelled' && <XCircle size={13} aria-hidden="true" />}
          {uncertain ? '结果待核对' : statusLabels[draft.status] ?? draft.status}
        </span>
      </header>

      {source.sourceSubject && (
        <p className="email-draft-ref muted">
          关联原邮件：{source.sourceSubject}{source.sourceFrom ? `（${source.sourceFrom}）` : ''}
        </p>
      )}

      {editable ? (
        <div className="email-draft-form">
          <label>发件邮箱
            {availableMailboxes.length > 0 ? (
              <select value={mailboxId} disabled={!!busy} onChange={(event) => setMailboxId(event.target.value)}>
                {availableMailboxes.map((mb) => (
                  <option key={mb.id} value={mb.id}>{mb.label} ({mb.email})</option>
                ))}
              </select>
            ) : (
              <input value={`${source.mailboxLabel ?? ''} <${source.fromEmail ?? ''}>`} readOnly />
            )}
          </label>

          <label>
            <span className="email-label-row">
              <span>收件人（多个用逗号分隔）</span>
              {!showCcBcc && (
                <button type="button" className="email-link-button" onClick={() => setShowCcBcc(true)}>添加抄送/密送</button>
              )}
            </span>
            <input value={toInput} disabled={!!busy} placeholder="recipient@example.com"
              onChange={(event) => setToInput(event.target.value)} />
          </label>

          {showCcBcc && (
            <div className="email-draft-grid">
              <label>抄送 (Cc)
                <input value={ccInput} disabled={!!busy} placeholder="可选，多个用逗号分隔"
                  onChange={(event) => setCcInput(event.target.value)} />
              </label>
              <label>密送 (Bcc)
                <input value={bccInput} disabled={!!busy} placeholder="可选，多个用逗号分隔"
                  onChange={(event) => setBccInput(event.target.value)} />
              </label>
            </div>
          )}

          <label>主题
            <input value={subject} maxLength={300} disabled={!!busy} placeholder="请输入邮件主题"
              onChange={(event) => setSubject(event.target.value)} />
          </label>

          <label>正文
            <textarea rows={7} value={body} disabled={!!busy} placeholder="请输入邮件正文"
              onChange={(event) => setBody(event.target.value)} />
          </label>

          {availableAttachments.length > 0 && (
            <div className="email-draft-attachments">
              <div className="email-label-row">
                <strong><Paperclip size={14} aria-hidden="true" /> 会话附件（已选 {selectedAttachments.length} 个 · {fileSizeLabel(totalBytes)} / {maxMB} MiB）</strong>
              </div>
              <ul className="email-attach-picker">
                {availableAttachments.map((att) => {
                  const checked = selectedAttachmentIds.includes(att.id);
                  return (
                    <li key={att.id}>
                      <label className="email-attach-option" data-checked={checked || undefined}>
                        <input type="checkbox" checked={checked} disabled={!!busy}
                          onChange={() => toggleAttachment(att.id)} />
                        <span className="email-attach-name">{att.name}</span>
                        <span className="status-pill" data-tone={att.sourceKind === 'email_attachment' ? 'info' : 'neutral'}>
                          {sourceKindTag(att.sourceKind)}
                        </span>
                        <small className="muted">{fileSizeLabel(att.size)}</small>
                      </label>
                    </li>
                  );
                })}
              </ul>
              {overSize && <p className="field-error" role="alert">已选附件总大小超出 {maxMB} MiB 上限，请取消部分附件。</p>}
            </div>
          )}

          {error && <p className="error" role="alert">{error}</p>}

          <div className="email-draft-actions">
            <button type="button" disabled={!!busy} onClick={() => void handleCancel()}>
              {busy === 'cancel' ? '取消中…' : '取消'}
            </button>
            <button type="button" className="primary" disabled={!!busy || overSize} onClick={() => void handleConfirm()}>
              <Send size={14} aria-hidden="true" /> {busy === 'confirm' ? '发送中…' : draft.status === 'failed' ? '重试发送' : '确认发送'}
            </button>
          </div>
        </div>
      ) : (
        <div className="email-draft-readonly">
          <div><strong>发件人：</strong><span>{source.mailboxLabel ? `${source.mailboxLabel} (${source.fromEmail})` : source.fromEmail}</span></div>
          <div><strong>收件人：</strong><span>{(source.to ?? []).join('、')}</span></div>
          {!!source.cc?.length && <div><strong>抄送：</strong><span>{source.cc.join('、')}</span></div>}
          {!!source.bcc?.length && <div><strong>密送：</strong><span>{source.bcc.join('、')}</span></div>}
          <div><strong>主题：</strong><span>{source.subject}</span></div>
          {!!source.attachments?.length && (
            <div><strong>附件：</strong><span>{source.attachments.map((a) => a.name).join('、')}</span></div>
          )}
          <pre className="email-draft-body-preview">{source.body}</pre>
          {draft.status === 'executed' && typeof draft.result?.sentAt === 'string' && (
            <p className="account-notice" role="status">
              已于 {new Date(draft.result.sentAt).toLocaleString('zh-CN')} 成功发送。
            </p>
          )}
          {draft.errorMessage && draft.status !== 'executed' && (
            <p className="error" role="alert">{draft.errorMessage}</p>
          )}
        </div>
      )}
    </section>
  );
}

function OrganizeDraftCard({
  api,
  conversationId,
  draft,
  onUpdated,
}: {
  api: Api;
  conversationId: string;
  draft: EmailActionDraft;
  onUpdated: (next: EmailActionDraft) => void;
}) {
  const source = (draft.final ?? draft.draft) as EmailOrganizeDraft;
  const orig = draft.draft as EmailOrganizeDraft;
  const uncertain = draft.errorCode === 'EMAIL_ORGANIZE_UNCERTAIN';
  const editable = draft.status === 'pending' || (draft.status === 'failed' && !uncertain);
  const meta = organizeActionMeta[orig.action] ?? { label: orig.action, button: '确认执行', icon: Mail };
  const ActionIcon = meta.icon;

  const [selectedUids, setSelectedUids] = useState<number[]>(
    () => source.selectedUids ?? orig.items.map((item) => item.uid),
  );
  const [busy, setBusy] = useState<'confirm' | 'cancel' | ''>('');
  const [error, setError] = useState(draft.errorMessage ?? '');

  function toggleUid(uid: number) {
    setSelectedUids((current) =>
      current.includes(uid) ? current.filter((item) => item !== uid) : [...current, uid],
    );
  }

  async function handleConfirm() {
    if (!editable || busy) return;
    if (!selectedUids.length) {
      setError('请至少勾选一封邮件。');
      return;
    }
    setBusy('confirm');
    setError('');
    try {
      const targetConv = draft.conversationId || conversationId;
      const res = await api<{ draft: EmailActionDraft; error?: { code: string; message: string } }>(
        `/v1/conversations/${targetConv}/email-drafts/${draft.draftId}/confirm`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': `email-organize:${draft.draftId}` },
          body: JSON.stringify({ selectedUids }),
        },
      );
      onUpdated(res.draft);
      if (res.error) setError(res.error.message);
      else showToast(`已完成「${meta.label}」`);
    } catch (failure) {
      setError(failure instanceof ApiError || failure instanceof Error ? failure.message : '执行失败，请重试。');
    } finally {
      setBusy('');
    }
  }

  async function handleCancel() {
    if (!editable || busy) return;
    setBusy('cancel');
    setError('');
    try {
      const targetConv = draft.conversationId || conversationId;
      const res = await api<{ draft: EmailActionDraft }>(
        `/v1/conversations/${targetConv}/email-drafts/${draft.draftId}/cancel`,
        { method: 'POST', body: '{}' },
      );
      onUpdated(res.draft);
      showToast('已取消邮件整理操作');
    } catch (failure) {
      setError(failure instanceof ApiError || failure instanceof Error ? failure.message : '取消失败，请重试。');
    } finally {
      setBusy('');
    }
  }

  const allSelected = selectedUids.length === orig.items.length;

  return (
    <section className="skill-draft email-draft-card" data-danger={meta.danger || undefined} aria-label="邮箱整理确认卡片">
      <header className="email-draft-header">
        <h3>
          <ActionIcon size={17} aria-hidden="true" />
          <span>{meta.label}{orig.permanent ? '（彻底删除，不可恢复）' : orig.targetFolder ? ` → ${orig.targetFolder}` : ''}</span>
        </h3>
        <span className="status-pill" data-tone={draft.status === 'executed' ? 'success' : draft.status === 'failed' ? 'danger' : 'neutral'} role="status">
          {uncertain ? '结果待核对' : statusLabels[draft.status] ?? draft.status}
        </span>
      </header>

      <div className="email-organize-meta muted">
        <span>邮箱：{orig.mailboxLabel} ({orig.mailboxEmail})</span>
        <span>文件夹：{orig.folder}</span>
        <span>共 {orig.items.length} 封{editable ? `，已选 ${selectedUids.length} 封` : ''}</span>
      </div>

      {orig.permanent && editable && (
        <p className="field-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" /> 目标邮件已位于废纸篓或无废纸篓文件夹，确认后将永久删除且无法恢复。
        </p>
      )}

      {editable && orig.items.length > 1 && (
        <div className="email-select-all">
          <label className="mailbox-checkbox">
            <input type="checkbox" checked={allSelected} disabled={!!busy}
              onChange={() => setSelectedUids(allSelected ? [] : orig.items.map((i) => i.uid))} />
            <span>全选 / 取消全选</span>
          </label>
        </div>
      )}

      <ul className="email-organize-list" aria-label="待处理邮件列表">
        {orig.items.map((item) => {
          const checked = selectedUids.includes(item.uid);
          return (
            <li key={item.uid} className="email-organize-item" data-checked={checked || undefined}>
              {editable ? (
                <label className="email-organize-check">
                  <input type="checkbox" checked={checked} disabled={!!busy} onChange={() => toggleUid(item.uid)} />
                  <span className="email-organize-content">
                    <strong>{item.subject || '（无主题）'}</strong>
                    <small className="muted">{item.from} · {new Date(item.date).toLocaleString('zh-CN')}</small>
                  </span>
                </label>
              ) : (
                <div className="email-organize-content">
                  <strong>{item.subject || '（无主题）'}</strong>
                  <small className="muted">{item.from} · {new Date(item.date).toLocaleString('zh-CN')}</small>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {draft.status === 'executed' && draft.result && (
        <p className="account-notice" role="status">
          执行完成：成功 {Number(draft.result.succeeded ?? 0)} 封{Number(draft.result.failed ?? 0) > 0 ? `，失败 ${Number(draft.result.failed)} 封` : ''}。
        </p>
      )}
      {(error || draft.errorMessage) && <p className="error" role="alert">{error || draft.errorMessage}</p>}

      {editable && (
        <div className="email-draft-actions">
          <button type="button" disabled={!!busy} onClick={() => void handleCancel()}>
            {busy === 'cancel' ? '取消中…' : '取消'}
          </button>
          <button type="button" className={meta.danger ? 'danger-button' : 'primary'}
            disabled={!!busy || selectedUids.length === 0} onClick={() => void handleConfirm()}>
            <ActionIcon size={14} aria-hidden="true" /> {busy === 'confirm' ? '执行中…' : meta.button}
          </button>
        </div>
      )}
    </section>
  );
}
