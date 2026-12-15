let supportsDisplayTransition: boolean | undefined;

function canTransitionDisplay(): boolean {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit(): boolean {
  return Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay());
}

/**
 * Enable declarative closedby="any" light-dismiss with a pointer fallback
 * for browsers that do not yet support HTMLDialogElement.prototype.closedBy.
 */
export function bindDialogLightDismiss(
  dialog: HTMLDialogElement,
  onDismiss: () => void,
  canDismiss: () => boolean = () => true,
): () => void {
  dialog.setAttribute('closedby', canDismiss() ? 'any' : 'none');

  if ('closedBy' in HTMLDialogElement.prototype) {
    return () => undefined;
  }

  let startedOutside = false;

  function isOutside(event: MouseEvent) {
    if (event.target !== dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom;
  }

  function onPointerDown(event: PointerEvent) {
    if (event.isPrimary) startedOutside = event.button === 0 && canDismiss() && isOutside(event);
  }

  function onPointerCancel(event: PointerEvent) {
    if (event.isPrimary) startedOutside = false;
  }

  function onClick(event: MouseEvent) {
    const shouldDismiss = startedOutside && event.detail > 0 && canDismiss() && isOutside(event);
    startedOutside = false;
    if (shouldDismiss) onDismiss();
  }

  dialog.addEventListener('pointerdown', onPointerDown);
  dialog.addEventListener('pointercancel', onPointerCancel);
  dialog.addEventListener('click', onClick);
  return () => {
    dialog.removeEventListener('pointerdown', onPointerDown);
    dialog.removeEventListener('pointercancel', onPointerCancel);
    dialog.removeEventListener('click', onClick);
  };
}

/**
 * Animate top-layer exit smoothly even on browsers without discrete display/overlay support.
 */
export async function closeDialogAnimated(dialog: HTMLDialogElement | null | undefined) {
  if (!dialog || !dialog.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    const animations = dialog.getAnimations?.({ subtree: true }) ?? [];
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((animation) => animation.finished)),
        new Promise((resolve) => window.setTimeout(resolve, 260)),
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  if (dialog.open) dialog.close();
}
