import './toast.css';

export type ToastTone = 'default' | 'success' | 'error';

let region: HTMLDivElement | null = null;
const supportsPopover = typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;

function ensureRegion(): HTMLDivElement {
  if (region && document.body.contains(region)) return region;
  region = document.createElement('div');
  region.className = 'pa-toast-region';
  region.setAttribute('role', 'region');
  region.setAttribute('aria-label', '通知');
  region.setAttribute('aria-live', 'polite');
  if (supportsPopover) region.setAttribute('popover', 'manual');
  document.body.appendChild(region);
  return region;
}

export function showToast(message: string, tone: ToastTone = 'default', durationMs = 2600) {
  if (typeof document === 'undefined' || !message) return;
  // Per modern-web-guidance: do not surface background toasts while a modal dialog traps focus.
  if (document.querySelector('dialog[open]')) return;

  const container = ensureRegion();
  if (supportsPopover && !container.matches(':popover-open')) {
    try { (container as HTMLElement & { showPopover(): void }).showPopover(); } catch { /* fallback to fixed z-index */ }
  }

  const item = document.createElement('div');
  item.className = 'pa-toast-item';
  item.dataset.tone = tone;
  item.dataset.entering = 'true';

  const text = document.createElement('span');
  text.textContent = message;

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'pa-toast-close';
  close.setAttribute('aria-label', '关闭通知');
  close.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

  item.append(text, close);
  container.appendChild(item);

  requestAnimationFrame(() => {
    delete item.dataset.entering;
  });

  let timer: number | undefined;
  const dismiss = () => {
    window.clearTimeout(timer);
    if (!item.parentNode) return;
    item.dataset.leaving = 'true';
    window.setTimeout(() => {
      item.remove();
      if (supportsPopover && container.childElementCount === 0 && container.matches(':popover-open')) {
        try { (container as HTMLElement & { hidePopover(): void }).hidePopover(); } catch { /* ignore */ }
      }
    }, 170);
  };

  const schedule = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(dismiss, durationMs);
  };

  close.addEventListener('click', dismiss);
  item.addEventListener('pointerenter', () => window.clearTimeout(timer));
  item.addEventListener('pointerleave', schedule);
  item.addEventListener('focusin', () => window.clearTimeout(timer));
  item.addEventListener('focusout', schedule);
  schedule();
}
