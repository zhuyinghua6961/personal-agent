import { Cloud, Laptop } from 'lucide-react';

export function DesktopModeSwitch({ mode, onBeforeSwitch }: {
  mode: 'local' | 'cloud';
  onBeforeSwitch?: () => void;
}) {
  return <div className="desktop-mode-switch" role="group" aria-label="运行模式">
    <a
      className="desktop-mode-option"
      href="/desktop/local"
      aria-current={mode === 'local' ? 'page' : undefined}
      onClick={(event) => {
        if (mode === 'local') {
          event.preventDefault();
          return;
        }
        onBeforeSwitch?.();
      }}
    >
      <Laptop size={14} aria-hidden="true" />
      <span>本地</span>
    </a>
    <a
      className="desktop-mode-option"
      href="/"
      aria-current={mode === 'cloud' ? 'page' : undefined}
      onClick={(event) => {
        if (mode === 'cloud') {
          event.preventDefault();
          return;
        }
        onBeforeSwitch?.();
      }}
    >
      <Cloud size={14} aria-hidden="true" />
      <span>云端</span>
    </a>
  </div>;
}
