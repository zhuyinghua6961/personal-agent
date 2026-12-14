import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BarChart3, ReceiptText, RefreshCw, Ticket, Wallet as WalletIcon, X } from 'lucide-react';
import type { Api } from './conversations';
import { BillingUsage } from './BillingUsage';
import { bindDialogLightDismiss } from '../../dialog';
import './wallet.css';

type Wallet = { currency: string; available: string; reserved: string; expiring: string };
type Entry = { id: string; kind: keyof typeof labels; amount: string; createdAt: string };
type Ledger = { items: Entry[]; nextCursor: string | null };
type Receipt = { amount: string; expiresAt: string | null; wallet: Wallet };
const labels = { grant: '额度发放', redemption: '兑换到账', deduction: '额度扣回', expiration: '额度到期', charge: '模型消耗', reversal: '账单冲正' };
const dateLabel = (date: string) => new Date(date).toLocaleString();

export function WalletDialog({ api, redemption, trigger, onClose }: {
  api: Api; redemption: boolean; trigger: (show: () => void) => ReactNode; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [wallet, setWallet] = useState<Wallet>();
  const [ledger, setLedger] = useState<Ledger>();
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [view, setView] = useState<'wallet' | 'ledger' | 'usage'>('wallet');
  const [open, setOpen] = useState(false);
  const controller = useRef<AbortController>(null);

  useEffect(() => () => controller.current?.abort(), []);

  useEffect(() => {
    const el = dialog.current;
    if (!el || !open) return;
    return bindDialogLightDismiss(el, () => { if (!busy) el.close(); }, () => !busy);
  }, [open, busy]);

  async function load(cursor?: string) {
    controller.current?.abort();
    const operation = new AbortController();
    controller.current = operation;
    setBusy(true);
    setError('');
    try {
      const ledgerPath = '/v1/billing/ledger' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : '');
      const [latest, entries] = await Promise.all([
        api<Wallet>('/v1/billing/wallet', { signal: operation.signal }),
        api<Ledger>(ledgerPath, { signal: operation.signal }),
      ]);
      if (operation.signal.aborted) return;
      setWallet(latest);
      setLedger((current) => cursor && current ? { ...entries, items: [...current.items, ...entries.items] } : entries);
    } catch (failure) {
      if (!operation.signal.aborted) setError(failure instanceof Error ? failure.message : '无法加载钱包，请重试。');
    } finally {
      if (!operation.signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    const update = () => { void load(); };
    window.addEventListener('billing.updated', update);
    return () => window.removeEventListener('billing.updated', update);
  }, [api, open]);

  async function redeem() {
    if (busy || !code.trim()) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const receipt = await api<Receipt>('/v1/billing/redeem', {
        method: 'POST', body: JSON.stringify({ code }),
      });
      setWallet(receipt.wallet);
      setCode('');
      setNotice('已到账 ' + receipt.wallet.currency + ' ' + receipt.amount +
        (receipt.expiresAt ? '，有效至 ' + dateLabel(receipt.expiresAt) : '，长期有效。'));
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '兑换失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return <>{trigger(() => {
    setNotice('');
    setCode('');
    setView('wallet');
    setOpen(true);
    dialog.current?.showModal();
    void load();
  })}<dialog ref={dialog} className="profile-dialog wallet-dialog" aria-labelledby="wallet-title"
    onClose={() => { setOpen(false); onClose(); }} onCancel={(event) => { event.stopPropagation(); if (busy) event.preventDefault(); }}
    onKeyDown={(event) => event.stopPropagation()}>
    <div className="profile-heading">
      <h2 id="wallet-title" className="dialog-title-with-icon"><WalletIcon size={18} aria-hidden="true" /><span>余额与用量</span></h2>
      <button autoFocus type="button" className="icon-button" aria-label="关闭钱包" aria-disabled={busy}
        onClick={() => { if (!busy) dialog.current?.close(); }}><X size={18} /></button>
    </div>
    <nav className="wallet-tabs" aria-label="钱包视图">
      <button type="button" aria-pressed={view === 'wallet'} onClick={() => setView('wallet')}><WalletIcon size={14} aria-hidden="true" /> 钱包</button>
      <button type="button" aria-pressed={view === 'ledger'} onClick={() => setView('ledger')}><ReceiptText size={14} aria-hidden="true" /> 余额流水</button>
      <button type="button" aria-pressed={view === 'usage'} onClick={() => setView('usage')}><BarChart3 size={14} aria-hidden="true" /> 消耗</button>
    </nav>
    {open && view === 'usage' && <BillingUsage api={api} />}
    {wallet && view === 'wallet' && <>
      <dl className="wallet-totals">
        <div><dt>可用额度</dt><dd>{wallet.currency} {wallet.available}</dd></div>
        <div><dt>预留额度</dt><dd>{wallet.currency} {wallet.reserved}</dd></div>
        <div><dt>7 天内到期</dt><dd>{wallet.currency} {wallet.expiring}</dd></div>
      </dl>
      {redemption && <form className="account-form wallet-redeem" onSubmit={(event) => { event.preventDefault(); void redeem(); }}>
        <label>兑换码<input name="redemption-code" value={code} onChange={(event) => setCode(event.target.value)}
          placeholder="输入兑换码" autoComplete="off" spellCheck={false} required maxLength={64} disabled={busy} /></label>
        <button className="primary" disabled={busy || !code.trim()}><Ticket size={15} aria-hidden="true" /> 兑换额度</button>
      </form>}
    </>}
    {wallet && view === 'ledger' && <>
      {ledger && (ledger.items.length > 0 ? <ul className="wallet-ledger">
        {ledger.items.map((item) => <li key={item.id}>
          <span><span>{labels[item.kind]}</span><small>{dateLabel(item.createdAt)}</small></span>
          <strong>{wallet.currency} {item.amount}</strong>
        </li>)}
      </ul> : <p className="muted">暂无流水。</p>)}
      {ledger?.nextCursor && <button type="button" disabled={busy} onClick={() => void load(ledger.nextCursor ?? undefined)}>更多流水</button>}
    </>}
    {busy && <p className="muted" role="status">正在处理…</p>}
    {notice && <p className="account-notice" role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {error && <button type="button" onClick={() => void load()} disabled={busy}><RefreshCw size={14} aria-hidden="true" /> 刷新钱包</button>}
  </dialog></>;
}
