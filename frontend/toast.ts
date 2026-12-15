import './toast.css';

export type ToastTone = 'default' | 'success' | 'error';

let region: HTMLDivElement;
let status: HTMLDivElement;
const visible = new Map<HTMLElement, () => void>();

export function initToast() {
  if (status) return;
  status = document.createElement('div');
  status.className = 'pa-toast-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-atomic', 'true');
  document.body.appendChild(status);

  region = document.createElement('div');
  region.className = 'pa-toast-region';
  region.setAttribute('role', 'region');
  region.setAttribute('aria-label', '通知');
  if ('showPopover' in region) region.setAttribute('popover', 'manual');
  document.body.appendChild(region);
}

export function showToast(message: string, tone: ToastTone = 'default', durationMs = 2600) {
  if (!message || document.querySelector('dialog:modal')) return;
  initToast();

  if (visible.size >= 3) {
    const replaceable = [...visible].find(([item]) => !item.contains(document.activeElement));
    replaceable?.[1]();
  }

  const item = document.createElement('div');
  item.className = 'pa-toast-item';
  item.dataset.tone = tone;

  const text = document.createElement('span');
  text.textContent = message;

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'pa-toast-close';
  close.setAttribute('aria-label', '关闭通知');
  close.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

  let timer: number | undefined;
  let pointerOver = false;
  const dismiss = () => {
    window.clearTimeout(timer);
    item.remove();
    visible.delete(item);
    if (visible.size === 0 && region.matches(':popover-open')) region.hidePopover();
  };
  const schedule = () => {
    window.clearTimeout(timer);
    if (!pointerOver && !item.contains(document.activeElement)) {
      timer = window.setTimeout(dismiss, durationMs);
    }
  };

  close.addEventListener('click', () => {
    const restoreFocus = document.activeElement === close;
    dismiss();
    if (restoreFocus && origin instanceof HTMLElement && origin.isConnected) origin.focus({ preventScroll: true });
  });
  item.addEventListener('pointerenter', () => { pointerOver = true; schedule(); });
  item.addEventListener('pointerleave', () => { pointerOver = false; schedule(); });
  item.addEventListener('focusin', () => window.clearTimeout(timer));
  item.addEventListener('focusout', (event) => {
    if (!(event.relatedTarget instanceof Node) || !item.contains(event.relatedTarget)) {
      window.clearTimeout(timer);
      if (!pointerOver) timer = window.setTimeout(dismiss, durationMs);
    }
  });

  const origin = document.activeElement;
  item.append(text, close);
  visible.set(item, dismiss);
  region.appendChild(item);

  if (region.hasAttribute('popover') && !region.matches(':popover-open')) {
    try {
      region.showPopover();
    } catch {
      region.removeAttribute('popover');
    }
  }

  const announcement = document.createElement('span');
  announcement.textContent = message;
  status.replaceChildren(announcement);
  schedule();
}
