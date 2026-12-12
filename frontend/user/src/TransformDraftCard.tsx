import { useState } from 'react';
import { AlertTriangle, CheckCircle2, FileSpreadsheet, Play } from 'lucide-react';
import type { TransformDraft } from './conversations';

const statusLabels: Record<TransformDraft['status'], string> = {
  pending: '待确认',
  executed: '已确认并生成',
  superseded: '已被新草案替代',
  failed: '核验未通过',
};

export function TransformDraftCard({
  draft,
  canConfirm,
  onConfirm,
}: {
  draft: TransformDraft;
  canConfirm: boolean;
  onConfirm: (draftId: string) => Promise<string | undefined>;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const isPending = draft.status === 'pending';
  const previews = draft.preview?.regions ?? (draft.preview ? [draft.preview] : []);

  async function confirm() {
    if (!isPending || submitting || !canConfirm) return;
    setSubmitting(true);
    setError('');
    try {
      const failure = await onConfirm(draft.draftId);
      if (failure) setError(failure);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="skill-draft transform-draft" aria-label="表格映射草案">
      <header className="transform-draft-header">
        <h3>
          <FileSpreadsheet size={18} aria-hidden="true" />
          <span>{draft.outputFilename}</span>
        </h3>
        <span className="transform-draft-status" data-status={draft.status} role="status">
          {draft.status === 'executed' && <CheckCircle2 size={14} aria-hidden="true" />}
          {statusLabels[draft.status] ?? draft.status}
        </span>
      </header>

      <div className="transform-draft-meta">
        {draft.templateName && (
          <div>
            <strong>目标模板：</strong>
            <span>{draft.templateName}</span>
          </div>
        )}
        {!!draft.sources?.length && (
          <div>
            <strong>源数据表：</strong>
            <span>
              {draft.sources
                .map(
                  (src) =>
                    `${src.fileName || src.alias}${src.sheet ? ` (${src.sheet})` : ''}` +
                    (src.validRows != null ? ` · 有效 ${src.validRows} 行` : ''),
                )
                .join('；')}
            </span>
          </div>
        )}
        {!!draft.formulaColumns?.length && (
          <div>
            <strong>保留公式列：</strong>
            <span>{draft.formulaColumns.join('、')}</span>
          </div>
        )}
        {!!draft.operations?.length && (
          <div>
            <strong>转换步骤：</strong>
            <span>{draft.operations.join(' → ')}</span>
          </div>
        )}
      </div>

      {!!draft.warnings?.length && (
        <ul className="transform-draft-warnings" aria-label="转换提示">
          {draft.warnings.map((warning, idx) => (
            <li key={`${warning.code ?? 'warn'}-${idx}`}>
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{warning.message}</span>
            </li>
          ))}
        </ul>
      )}

      {!!draft.mappings?.length && (
        <details open>
          <summary>字段映射清单（{draft.mappings.length} 列）</summary>
          <div className="transform-table-wrap">
            <table className="transform-table">
              <thead>
                <tr>
                  <th>源列 / 规则</th>
                  <th>目标位置</th>
                  <th>目标类型</th>
                  <th>必填</th>
                </tr>
              </thead>
              <tbody>
                {draft.mappings.map((item, idx) => (
                  <tr key={`${item.targetSheet}-${item.targetCol}-${idx}`}>
                    <td>{item.source}</td>
                    <td>
                      {item.targetSheet}!{item.targetCol}{item.startRow ?? ''}
                      {item.targetHeader ? ` (${item.targetHeader})` : ''}
                    </td>
                    <td>{item.targetType}{item.scale != null && `（${item.scale} 位小数）`}</td>
                    <td>{item.required ? '是' : '否'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}

      {previews.map((preview, index) => !!preview.columns?.length && (
        <details key={index} open>
          <summary>
            试算预览（{preview.sheet || '目标表'} · 展示前 {preview.rows?.length ?? 0} 行 / 共{' '}
            {preview.totalOutputRows ?? 0} 行）
          </summary>
          <div className="transform-table-wrap">
            <table className="transform-table">
              <thead>
                <tr>
                  {preview.columns.map((col, idx) => (
                    <th key={`${col}-${idx}`}>{col}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.rows?.length ? (
                  preview.rows.map((row, rIdx) => (
                    <tr key={rIdx}>
                      {row.map((cell, cIdx) => (
                        <td key={cIdx}>{cell}</td>
                      ))}
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={preview.columns.length} className="muted">
                      无输出数据行
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </details>
      ))}

      {!!draft.preflightChecks?.length && (
        <div className="transform-preflight">
          <strong>预对账核验：</strong>
          <ul>
            {draft.preflightChecks.map((check, idx) => (
              <li key={idx}>{check.name || '汇总核对'} · {check.kind === 'rows'
                ? `预期 ${check.expectedRows ?? '—'} 行，实际 ${check.actualRows ?? '—'} 行`
                : `${check.sourceSum ?? '—'} → ${check.targetSum ?? '—'}${check.delta ? `（差额 ${check.delta}）` : ''}`
              } · {check.status}</li>
            ))}
          </ul>
        </div>
      )}

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      <footer className="transform-draft-actions">
        {isPending ? (
          <>
            <button
              type="button"
              className="primary"
              disabled={!canConfirm || submitting}
              onClick={() => void confirm()}
            >
              <Play size={15} aria-hidden="true" />
              <span>{submitting ? '正在提交生成…' : '确认生成成品表'}</span>
            </button>
            <small className="muted">如需修改列映射或换算口径，直接在下方对话回复即可重新试算。</small>
          </>
        ) : (
          <span role="status" className="muted">
            {statusLabels[draft.status] ?? draft.status}
          </span>
        )}
      </footer>
    </section>
  );
}
