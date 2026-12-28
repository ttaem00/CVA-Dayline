// Run before styles paint; this preference contains only the selected appearance.
(() => {
  const key = document.documentElement.dataset.themeKey || 'cva-dayline-theme';
  const isWidget = typeof location !== 'undefined' && new URLSearchParams(location.search).get('widget') === '1';
  const widgetAppearance = isWidget ? matchMedia('(prefers-color-scheme: light)') : null;
  const rawDefault = (document.documentElement.dataset.defaultTheme || '').toLowerCase();
  function preferredTheme() {
    try {
      const saved = localStorage.getItem(key);
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {}
    if (isWidget) return widgetAppearance?.matches ? 'light' : 'dark';
    if (rawDefault === 'dark') return 'dark';
    if (rawDefault === 'system' && typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
    return 'light';
  }
  let theme = preferredTheme();
  if (isWidget) {
    document.documentElement.dataset.widget = '1';
  }
  const fontsLink = typeof document.getElementById === 'function' ? document.getElementById('dayline-fonts-css') : null;
  if (fontsLink && fontsLink.media === 'print') {
    if (fontsLink.sheet) fontsLink.media = 'all';
    else fontsLink.addEventListener('load', () => { fontsLink.media = 'all'; }, { once: true });
    if (typeof setTimeout === 'function') {
      setTimeout(() => { if (fontsLink.media === 'print') fontsLink.media = 'all'; }, 1500);
    }
  }
  const apply = () => {
    document.documentElement.dataset.theme = theme;
    document.querySelectorAll('[data-theme-toggle]').forEach(button => {
      const isIconBtn = button.id === 'theme' || button.classList.contains('icon');
      if (isIconBtn && typeof window !== 'undefined' && window.daylineIcon) {
        button.innerHTML = window.daylineIcon(theme === 'dark' ? 'sun' : 'moon');
      } else if (!isIconBtn) {
        button.textContent = theme === 'dark' ? '라이트 모드' : '다크 모드';
      }
      button.setAttribute('aria-label', theme === 'dark' ? '라이트 모드로 전환' : '다크 모드로 전환');
      button.title = theme === 'dark' ? '라이트 모드로 전환' : '다크 모드로 전환';
    });
    const metaLight = document.documentElement.dataset.themeColorLight || '#ffb44b';
    const metaDark = document.documentElement.dataset.themeColorDark || '#15181e';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? metaDark : metaLight);
  };
  apply();
  if (widgetAppearance) {
    const syncWidgetTheme = () => {
      theme = preferredTheme();
      apply();
    };
    widgetAppearance.addEventListener('change', syncWidgetTheme);
    window.addEventListener('storage', event => {
      if (event.key === key || event.key === null) syncWidgetTheme();
    });
  }
  if (document.currentScript?.hasAttribute('data-calendar-shell')) {
    const requestedMonth = new URLSearchParams(location.search).get('month');
    const kstMonth = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 7);
    const month = /^20\d{2}-(?:0[1-9]|1[0-2])$/.test(requestedMonth) ? requestedMonth : kstMonth;
    const [year, monthNumber] = month.split('-').map(Number);
    const firstWeekday = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay();
    const days = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
    document.documentElement.dataset.initialCalendarWeeks = Math.ceil((firstWeekday + days) / 7);
  }
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    let transition, change = 0;
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    document.querySelectorAll('[data-theme-toggle]').forEach(button => button.addEventListener('click', () => {
      theme = theme === 'dark' ? 'light' : 'dark';
      const request = ++change;
      const update = () => { if (request === change) apply(); };
      transition?.skipTransition();
      if (!document.querySelector('.calendar-stage') || reducedMotion.matches || !document.startViewTransition) update();
      else {
        try {
          const next = document.startViewTransition(update);
          transition = next;
          next.ready.catch(() => {});
          const settle = () => { if (transition === next) transition = null; };
          next.finished.then(settle, settle);
        } catch { update(); }
      }
      try { localStorage.setItem(key, theme); } catch {}
    }));
  }, { once: true });
})();
