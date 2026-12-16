const kstDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const kstLabelFormatter = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
});

export function kstTodayDate(now = Date.now()) {
  const date = new Date(now);
  const parts = kstDateFormatter.formatToParts(date);
  return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type).value).join('-');
}

export function formatKstDateLabel(isoDate) {
  return kstLabelFormatter.format(new Date(`${isoDate}T12:00:00+09:00`));
}

export function addDaysIso(isoDate, deltaDays) {
  const date = new Date(`${isoDate}T12:00:00Z`);
  if (!Number.isFinite(date.getTime())) return isoDate;
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return date.toISOString().slice(0, 10);
}

export function weekdayIndexOfIso(isoDate) {
  return new Date(`${isoDate}T12:00:00Z`).getUTCDay() || 0;
}
