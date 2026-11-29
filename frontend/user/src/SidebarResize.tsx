import { useEffect, useRef, useState } from 'react';

const minimum = { left: 190, right: 236 };
const defaults = { left: 246, right: 300 };
type Side = keyof typeof defaults;
const storageKey = 'personal-agent.sidebar-widths';

export function useSidebarWidths() {
  const [saved, setSaved] = useState(() => {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
      return {
        left: Number.isFinite(value?.left) ? value.left as number : defaults.left,
        right: Number.isFinite(value?.right) ? value.right as number : defaults.right,
      };
    } catch {
      return defaults;
    }
  });
  const [viewport, setViewport] = useState(window.innerWidth);
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(saved)); } catch { /* Storage can be unavailable. */ }
  }, [saved]);
  const limit = (side: Side) => Math.max(minimum[side], Math.min(side === 'left' ? 420 : 480, Math.floor((viewport - 360) / 2)));
  const clamp = (side: Side, width: number) => Math.max(minimum[side], Math.min(limit(side), width));
  return {
    left: clamp('left', saved.left), right: clamp('right', saved.right),
    limit,
    set(side: Side, value: number) { setSaved((previous) => ({ ...previous, [side]: clamp(side, value) })); },
  };
}

export function SidebarResize({ side, width, maximum, change }: {
  side: Side; width: number; maximum: number; change: (width: number) => void;
}) {
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const direction = side === 'left' ? 1 : -1;
  return <div className={`sidebar-resize sidebar-resize-${side}`} role="separator" tabIndex={0}
    aria-label={side === 'left' ? '调整对话列表宽度' : '调整对话侧栏宽度'}
    aria-controls={side === 'left' ? 'conversation-history' : 'conversation-sidebar'}
    aria-orientation="vertical" aria-valuemin={minimum[side]} aria-valuemax={maximum} aria-valuenow={width}
    onPointerDown={(event) => {
      if (!event.isPrimary || event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { pointer: event.pointerId, x: event.clientX, width };
    }}
    onPointerMove={(event) => {
      if (drag.current?.pointer !== event.pointerId) return;
      change(drag.current.width + direction * (event.clientX - drag.current.x));
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onKeyDown={(event) => {
      const next = ({ ArrowLeft: width - 16 * direction, ArrowRight: width + 16 * direction,
        Home: minimum[side], End: maximum } as Record<string, number>)[event.key];
      if (next === undefined) return;
      event.preventDefault();
      change(next);
    }} />;
}
