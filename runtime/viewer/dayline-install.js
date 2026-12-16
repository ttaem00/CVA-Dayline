const entry = document.getElementById('app-install-entry');
const openButton = document.getElementById('app-install-open');
const dialog = document.getElementById('app-install-dialog');
const closeButton = document.getElementById('app-install-close');
const continueButton = document.getElementById('app-install-continue');

if (typeof dialog.showModal === 'function' && !matchMedia('(display-mode: standalone)').matches && !navigator.standalone) {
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

  function syncInstallButtons() {
    if (!installPrompt && document.activeElement === continueButton) closeButton.focus();
    openButton.textContent = installPrompt ? '앱 설치' : '설치 방법 보기';
    continueButton.hidden = !installPrompt;
  }

  async function requestInstall() {
    if (!installPrompt) {
      showGuide();
      return;
    }
    const prompt = installPrompt;
    const startedInGuide = dialog.open;
    installPrompt = null;
    try {
      const choicePromise = prompt.prompt();
      syncInstallButtons();
      const choice = await choicePromise;
      if (choice?.outcome === 'accepted' && dialog.open) dialog.close();
    } catch {
      syncInstallButtons();
      if (!startedInGuide) showGuide();
    }
  }

  openButton.addEventListener('click', requestInstall);
  continueButton.addEventListener('click', requestInstall);
  closeButton.addEventListener('click', () => { dialog.close(); });

  window.addEventListener('beforeinstallprompt', (event) => {
    if (entry.hidden || typeof event.prompt !== 'function') return;
    installPrompt = event;
    syncInstallButtons();
  });

  window.addEventListener('appinstalled', () => {
    const restoreFocus = dialog.contains(document.activeElement) || entry.contains(document.activeElement);
    installPrompt = null;
    syncInstallButtons();
    entry.hidden = true;
    if (dialog.open) dialog.close();
    if (restoreFocus) {
      const target = document.getElementById('notification-title') || document.getElementById('calendar-subscribe-open');
      target.focus({ preventScroll: true });
    }
  });
}
