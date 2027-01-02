import { useEffect, useRef, useState } from 'react';

const minimum = { left: 210, right: 236 };
const defaults = { left: 256, right: 276, browserRight: 480 };
type Side = 'left' | 'right';
const storageKey = 'personal-agent.sidebar-widths';

export function useSidebarWidths(options?: { wideRight?: boolean }) {
  const wideRight = Boolean(options?.wideRight);
  const [saved, setSaved] = useState(() => {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
      return {
        left: Number.isFinite(value?.left) ? value.left as number : defaults.left,
        right: Number.isFinite(value?.right) ? value.right as number : defaults.right,
        browserRight: Number.isFinite(value?.browserRight) ? value.browserRight as number : defaults.browserRight,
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

  const limit = (side: Side) => {
    if (side === 'left') {
      return Math.max(minimum.left, Math.min(420, Math.floor((viewport - 360) / 2)));
    }
    if (wideRight) {
      return Math.max(minimum.right, Math.min(760, viewport - 380));
    }
    return Math.max(minimum.right, Math.min(480, Math.floor((viewport - 360) / 2)));
  };
  const clamp = (side: Side, width: number) => Math.max(minimum[side], Math.min(limit(side), width));
  const activeRightSource = wideRight ? Math.max(saved.right, saved.browserRight) : saved.right;

  return {
    left: clamp('left', saved.left),
    right: clamp('right', activeRightSource),
    limit,
    set(side: Side, value: number) {
      const next = clamp(side, value);
      setSaved((previous) => {
        if (side === 'right' && wideRight) {
          return { ...previous, browserRight: next };
        }
        return { ...previous, [side]: next };
      });
    },
  };
}

export function SidebarResize({ side, width, maximum, change, onDraggingChange }: {
  side: Side; width: number; maximum: number; change: (width: number) => void;
  onDraggingChange?: (dragging: boolean) => void;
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
      onDraggingChange?.(true);
    }}
    onPointerMove={(event) => {
      if (drag.current?.pointer !== event.pointerId) return;
      change(drag.current.width + direction * (event.clientX - drag.current.x));
    }}
    onLostPointerCapture={() => {
      if (drag.current) {
        drag.current = null;
        onDraggingChange?.(false);
      }
    }}
    onKeyDown={(event) => {
      const next = ({ ArrowLeft: width - 16 * direction, ArrowRight: width + 16 * direction,
        Home: minimum[side], End: maximum } as Record<string, number>)[event.key];
      if (next === undefined) return;
      event.preventDefault();
      change(next);
    }} />;
}
