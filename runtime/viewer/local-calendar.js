import { createDesktopWidgetShell } from './widget-shell.js';
import { attachLightDismiss } from './dialog-utils.js';

export function setupLocalCalendar({ calendar, scheduleError, widget, reload, ...navigation }) {
  attachLightDismiss();
  if (widget) document.documentElement.setAttribute('data-local-widget', '');
  const studioChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('cva-dayline-studio') : null;
  const hint = document.querySelector('#calendar-hint');
  if (hint && !widget) hint.textContent = '빈 날짜를 눌러 일정을 추가하세요. 방송이 있는 날은 일정과 기록을 볼 수 있어요.';
  let localClientPromise;
  let quickPlanPromise;
  let quickPlan;
  let suggestionsRequest;

  function getLocalStudioClient() {
    localClientPromise ??= import(new URL('./studio-client.js', import.meta.url).href)
      .then(({ createStudioClient }) => createStudioClient())
      .catch((error) => {
        localClientPromise = null;
        throw error;
      });
    return localClientPromise;
  }

  async function refreshAfterLocalSave(date) {
    suggestionsRequest = null;
    studioChannel?.postMessage({ type: 'mutated' });
    await reload();
    if (date && document.activeElement === document.body) {
      calendar.querySelector(`.mobile-date[data-date="${date}"]`)?.focus({ preventScroll: true });
    }
  }
  async function openCalendarQuickPlan(date, anchor) {
    try {
      quickPlanPromise ??= Promise.all([
        import(new URL('./quick-plan.js', import.meta.url).href),
        getLocalStudioClient(),
      ]).then(([{ mountQuickPlan }, client]) => {
        quickPlan = mountQuickPlan({
          getSuggestions: () => {
            suggestionsRequest ??= client.request('overview?view=quick-plan')
              .then((overview) => overview.quickPlanSuggestions)
              .catch((error) => {
                suggestionsRequest = null;
                throw error;
              });
            return suggestionsRequest;
          },
          save: ({ date, title, time, status, gameName }) => client.mutate('plan/upsert', {
            date, title, time: time || null, gameName: gameName ?? '',
            kind: status === 'rest' ? 'off' : 'broadcast',
            status: status === 'rest' ? 'confirmed' : status,
            publish: true,
          }),
          onSaved: ({ date }) => refreshAfterLocalSave(date),
        });
        return quickPlan;
      }).catch((error) => {
        quickPlanPromise = null;
        throw error;
      });
      const editor = await quickPlanPromise;
      const target = anchor.isConnected ? anchor : calendar.querySelector(`.quick-add-anchor[data-date="${date}"]`);
      if (target) editor.open(date, target);
    } catch {
      scheduleError.hidden = false;
      scheduleError.textContent = '빠른 등록을 열지 못했습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요.';
    }
  }

  const shell = widget && createDesktopWidgetShell({
    ...navigation,
    savePlans: async items => (await getLocalStudioClient()).mutate('plan/batch-upsert', { items, publish: true }),
    onMutated: refreshAfterLocalSave,
  });
  return {
    openCalendarQuickPlan,
    update(state) {
      quickPlan?.restoreAnchor(date => calendar.querySelector(`.mobile-date[data-date="${date}"]`));
      if (shell) shell.update({ ...state, isLoopback: true, isStaticMode: false });
    },
  };
}
