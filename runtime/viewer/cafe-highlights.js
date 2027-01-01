// Board days are chronological. The existing 90-day archive is newest first.
export function cafeHighlights(days, today, recent) {
  const confirmed = days.filter(day => day.date >= today && day.status === 'confirmed');
  if (confirmed.length) return { caption: '확정 일정', icon: 'week', rows: confirmed };

  const past = days.filter(day => day.date <= today && day.status === 'broadcast').reverse();
  if (days.at(-1)?.date < today) return { caption: '지난 방송', icon: 'video', rows: past };

  // A new week or month can start before the first stream. Fill from earlier dates only.
  const earlier = recent.filter(day => day.date < days[0]?.date && day.date <= today);
  return { caption: '최근 방송', icon: 'video', rows: past.concat(earlier).slice(0, 6) };
}
