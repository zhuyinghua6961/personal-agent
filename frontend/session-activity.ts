export function trackSessionActivity(onExpired: () => void) {
  let next = 0;
  const events = ['pointerdown', 'keydown', 'wheel'] as const;
  function activity(event: Event) {
    if (!event.isTrusted || document.visibilityState !== 'visible' || Date.now() < next) return;
    next = Date.now() + 1000;
    void fetch('/v1/session/activity', { method: 'POST', cache: 'no-store', redirect: 'error' })
      .then((response) => {
        if (response.status === 401 || response.status === 403) onExpired();
      }).catch(() => {});
  }
  for (const event of events) window.addEventListener(event, activity, { passive: true });
  return () => {
    for (const event of events) window.removeEventListener(event, activity);
  };
}
