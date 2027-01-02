// The storage timestamp of a day-only record identifies the date, never a clock or replay.
export function recordStartLabel(record, suffix = '') {
  if (record.uploadDateInferred) return '업로드일 추정';
  if (record.clockKnown === false || !record.startAt) return '시각 미확인';
  return (record.startApproximate ? '약 ' : '') + record.startAt.slice(11, 16) + suffix;
}

export function compareDayRecords(a, b) {
  return Number(a.clockKnown === false) - Number(b.clockKnown === false) || a.startAt.localeCompare(b.startAt);
}

export function hasRecordRange(record) {
  return Boolean(record?.startAt && record.endAt && record.clockKnown !== false &&
    record.durationKnown !== false && !record.uploadDateInferred);
}

export function segmentStartLabel(records, at) {
  const owner = records.find(r => r.startAt === at || r.changes?.some(ch => ch.at === at));
  if (owner && (owner.startAt === at || owner.clockKnown === false)) return recordStartLabel(owner);
  return at?.slice(11, 16) || '';
}
