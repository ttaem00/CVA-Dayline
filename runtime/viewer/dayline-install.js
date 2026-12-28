const entry = document.getElementById('app-install-entry');
const openButton = document.getElementById('app-install-open');
const dialog = document.getElementById('app-install-dialog');
const closeButton = document.getElementById('app-install-close');
const continueButton = document.getElementById('app-install-continue');

if (entry && openButton && dialog && closeButton && continueButton &&
    typeof dialog.showModal === 'function' &&
    !matchMedia('(display-mode: standalone)').matches &&
    !navigator.standalone) {
  let installPrompt = null;
  entry.hidden = false;

  const devices = dialog.querySelectorAll('[data-install-device]');
  const guides = dialog.querySelectorAll('[data-install-guide]');

  function selectGuide(device) {
    for (const button of devices) button.setAttribute('aria-pressed', String(button.dataset.installDevice === device));
    for (const guide of guides) guide.hidden = guide.dataset.installGuide !== device;
  }

  const isAppleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  selectGuide(isAppleMobile ? 'ios' : /Android/.test(navigator.userAgent) ? 'android' : 'desktop');
  for (const button of devices) button.addEventListener('click', () => selectGuide(button.dataset.installDevice));

  function showGuide() {
    if (entry.hidden || dialog.open) return;
    openButton.focus({ preventScroll: true });
    dialog.showModal();
  }

  const status = document.getElementById('app-install-status');
  let canInstall = typeof navigator.install === 'function' && window.isSecureContext;

  function offerGuide() {
    if (entry.hidden || dialog.open || !status) return;
    status.textContent = '설치가 완료되지 않았어요. ';
    const help = document.createElement('button');
    help.type = 'button';
    help.textContent = '설치 도움말';
    help.setAttribute('aria-haspopup', 'dialog');
    help.addEventListener('click', showGuide);
    status.append(help);
  }
  let requesting = false;

  function syncInstallButtons() {
    const ready = canInstall || Boolean(installPrompt);
    if (!ready && document.activeElement === continueButton) closeButton.focus();
    continueButton.hidden = !ready;
    openButton.disabled = continueButton.disabled = requesting;
    openButton.dataset.installMode = canInstall ? 'native' : installPrompt ? 'prompt' : 'guide';
  }

  async function requestInstall() {
    if (entry.hidden || requesting) return;
    if (!canInstall && !installPrompt) {
      showGuide();
      return;
    }
    if (status) status.textContent = '브라우저에서 설치를 확인해 주세요.';
    requesting = true;
    const button = dialog.open ? continueButton : openButton;
    try {
      // Start the browser flow synchronously within the click's user activation.
      if (canInstall) {
        const installation = navigator.install();
        syncInstallButtons();
        await installation;
        if (status) status.textContent = '';
        if (dialog.open) dialog.close();
      } else {
        const prompt = installPrompt;
        installPrompt = null;
        const choice = prompt.prompt();
        syncInstallButtons();
        const result = await choice ?? await prompt.userChoice;
        if (status) status.textContent = '';
        if (result?.outcome === 'accepted') {
          if (dialog.open) dialog.close();
        } else offerGuide();
      }
    } catch (error) {
      if (status) status.textContent = '';
      if (error?.name === 'AbortError') offerGuide();
      else {
        canInstall = false;
        showGuide();
      }
    } finally {
      requesting = false;
      syncInstallButtons();
      if (!entry.hidden && !dialog.open) openButton.focus({ preventScroll: true });
      else if (dialog.open && !button.hidden) button.focus({ preventScroll: true });
    }
  }

  syncInstallButtons();
  openButton.addEventListener('click', requestInstall);
  continueButton.addEventListener('click', requestInstall);
  closeButton.addEventListener('click', () => { dialog.close(); });

  window.addEventListener('beforeinstallprompt', (event) => {
    if (entry.hidden || typeof event.prompt !== 'function') return;
    event.preventDefault();
    installPrompt = event;
    syncInstallButtons();
  });

  window.addEventListener('appinstalled', () => {
    const restoreFocus = dialog.contains(document.activeElement) || entry.contains(document.activeElement);
    installPrompt = null;
    syncInstallButtons();
    entry.hidden = true;
    if (dialog.open) dialog.close();
    if (restoreFocus) document.getElementById('notification-title')?.focus({ preventScroll: true });
  });
}
