// Run before styles paint; this preference contains only the selected appearance.
(() => {
  const rootEl = document.documentElement;
  const key = rootEl.dataset.themeKey || 'cva-dayline-theme';
  const isWidget = typeof location !== 'undefined' && new URLSearchParams(location.search).get('widget') === '1';
  const rawDefault = (rootEl.dataset.defaultTheme || '').toLowerCase();
  const initialDefault = rawDefault === 'dark'
    ? 'dark'
    : (rawDefault === 'system' && typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  let theme = isWidget ? 'dark' : initialDefault;
  try {
    const saved = !isWidget ? localStorage.getItem(key) : null;
    if (saved === 'light' || saved === 'dark') theme = saved;
  } catch {}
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
      if (typeof window !== 'undefined' && window.daylineIcon) {
        button.innerHTML = window.daylineIcon(theme === 'dark' ? 'sun' : 'moon');
      } else {
        button.textContent = theme === 'dark' ? '라이트 모드' : '다크 모드';
      }
      button.setAttribute('aria-label', theme === 'dark' ? '라이트 모드로 전환' : '다크 모드로 전환');
      button.title = theme === 'dark' ? '라이트 모드로 전환' : '다크 모드로 전환';
    });
    const metaLight = rootEl.dataset.themeColorLight || '#ffb44b';
    const metaDark = rootEl.dataset.themeColorDark || '#15181e';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? metaDark : metaLight);
  };
  apply();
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
          next.finished.then(settle,settle);
        } catch { update(); }
      }
      try { localStorage.setItem(key, theme); } catch {}
    }));
  }, { once: true });
})();
