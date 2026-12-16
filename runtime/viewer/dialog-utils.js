export function attachLightDismiss(root = document) {
  if ('closedBy' in HTMLDialogElement.prototype) return;

  function backdropDialog(event) {
    const dialog = event.target;
    if (!(dialog instanceof HTMLDialogElement) ||
        dialog.getAttribute('closedby') !== 'any' || !dialog.matches(':modal')) return null;
    const bounds = dialog.getBoundingClientRect();
    const outside = event.clientX < bounds.left || event.clientX >= bounds.right ||
      event.clientY < bounds.top || event.clientY >= bounds.bottom;
    return outside ? dialog : null;
  }

  let pressed = null;
  root.addEventListener('pointerdown', (event) => { pressed = backdropDialog(event); });
  root.addEventListener('pointercancel', () => { pressed = null; });
  root.addEventListener('click', (event) => {
    const dialog = backdropDialog(event);
    const clickedBackdrop = dialog && dialog === pressed;
    pressed = null;
    if (!clickedBackdrop) return;
    if (typeof dialog.requestClose === 'function') dialog.requestClose();
    else if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
  });
}
