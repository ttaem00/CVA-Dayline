import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSmartScheduleText, previewSmartSchedule } from '../viewer/smart-schedule-parser.js';

const baseDate = '2026-12-29';
const read = (text, date = baseDate) => parseSmartScheduleText(text, { baseDate: date, cafe: true });
const dates = items => items.map(item => item.date);
const both = ['2026-12-29', '2026-12-30'];

test('one shared off-day phrase covers the entire date list exactly once', () => {
  for (const line of [
    '29 30 휴방', '29일 30일 휴방', '12월 29일 30일 휴방', '12월 29일, 30일 휴방',
    '12/29, 12/30 휴방', '12/29 12/30 휴방', '12/29(화), 30일(수) 휴방',
    '화요일, 수요일 휴방 확정\n화요일, 수요일 휴방 확정입니다.',
    '화요일과 수요일은 휴방 확정입니다', '12/29, 12/30 휴방 확정\n12/29 휴방\n12/30 휴방',
    '오늘 내일 휴방', '오늘, 내일 휴방', '화, 수 휴방', '12/29 휴방\n12/30 휴방',
    '29 30 휴방\n12/29 휴방 확정\n12/30 휴방입니다',
  ]) {
    for (const items of [read(line), parseSmartScheduleText(line, { baseDate })]) {
      assert.deepEqual(dates(items), both, line);
      assert.ok(items.every(i => i.kind === 'off' && i.status === 'confirmed' && !i.reviewOnly && !i.time), line);
    }
  }
});

test('a cancelled or negated off-day must not become a confirmed off-day', () => {
  for (const line of ['12/29 휴방 아닙니다. 19시 방송', '12/29 휴방 안 합니다. 19시 방송', '12/29 휴방 취소, 19시 방송', '오늘 휴방이 아니라 오후 7시 방송']) {
    const items = read(line);
    assert.deepEqual(items.map(i => [i.kind, i.time, i.status]), [['broadcast', '19:00', 'confirmed']], line);
    assert.doesNotMatch(items[0].title, /휴방/);
  }
  for (const line of ['12/29 휴방 취소', '12/29 휴방 아님', '12/29 휴방 안 합니다', '12/29 휴방할 수도 있어요', '12/29 휴방?', '12/29 휴방 미정', '12/29 휴방 확정이 아닙니다', '12/29 휴방 여부']) {
    assert.ok(read(line).every(i => i.reviewOnly), line);
  }
});

test('a heading is not a weekday and a bare date is not a broadcast', () => {
  const items = read('일정 공지\n이번 주 일정 공지\n12/29\n12/29 휴방\n12/30 휴방');
  assert.deepEqual(dates(items), both);
  assert.ok(items.every(i => i.kind === 'off'));
  for (const line of ['일정 공지', '토요일정', '이번주 일정', '오늘의 일기', '12/29', '12월 29일, 30일', '29 30', '2/30 휴방', '2026-02-29 휴방', '2/28, 29일 휴방', '12/29 12/30 19시 방송 12/31 휴방', '12/29(월) 휴방', '12/29 19시 방송 12/30 21시 방송', '12/29 방송 일정 공지']) {
    assert.ok(read(line).every(i => i.reviewOnly), line);
  }
});

test('protect ambiguous same-date candidates, keep a plain tentative plan eligible', () => {
  const [tentative] = read('12/29 방송 미정');
  for (const line of ['12/29 휴방\n취소입니다. 19시 방송합니다.', '12/29 19시 방송 안합니다', '12/29 19시 방송은 취소', '12/29 휴방 12/30 방송']) {
    assert.ok(read(line).every(i => i.reviewOnly), line);
  }
  assert.equal(tentative.kind, 'broadcast');
  assert.equal(tentative.status, 'tentative');
  assert.ok(!tentative.reviewOnly);
  const conflicts = read('12/29 19시 방송\n12/29 휴방');
  assert.equal(conflicts.length, 2);
  assert.ok(conflicts.every(i => i.reviewOnly));
  for (const text of ['12/29 휴방\n휴방 취소', '12/29 휴방\n12/29 휴방 취소', '12/29 휴방 취소\n12/29 휴방']) {
    assert.ok(read(text).every(i => i.reviewOnly), text);
  }
});

test('Studio and Cafe retain Korean times, games, weekday lists and calendar boundaries', () => {
  const preview = previewSmartSchedule('수 7시 저챗, 목 휴방, 토 8시 마크 합방(미정)', { baseDate });
  assert.deepEqual(preview.unresolved, []);
  assert.deepEqual(preview.items.map(i => [i.date, i.kind, i.time, i.status]), [
    ['2026-12-30', 'broadcast', '19:00', 'confirmed'],
    ['2026-12-31', 'off', null, 'confirmed'],
    ['2027-01-02', 'broadcast', '20:00', 'tentative'],
  ]);
  assert.equal(preview.items[2].gameName, '마인크래프트');
  const items = read('이번 주 일정 공지\n12/14(월) 오후 8시 저챗 + 마크 합방\n12/15(화) 휴방 쉬어갑니다\n12/16(수) 아마 저녁 7시 30분 롤 내전 미정', '2026-12-10');
  assert.deepEqual(items.map(i => [i.date, i.time, i.status]), [
    ['2026-12-14', '20:00', 'confirmed'], ['2026-12-15', null, 'confirmed'], ['2026-12-16', '19:30', 'tentative'],
  ]);
  const separate = read('12/29 19:30 방송 / 12/30 휴방');
  assert.deepEqual(separate.map(i => [i.kind, i.time]), [['broadcast', '19:30'], ['off', null]]);
  assert.deepEqual(dates(read('12/31, 1/1 휴방')), ['2026-12-31', '2027-01-01']);
  assert.deepEqual(dates(read('내일모레 휴방')), ['2026-12-31']);
  assert.deepEqual(dates(read('다음주 월요일 휴방')), ['2027-01-04']);
  assert.deepEqual(dates(read('2028-02-29 휴방')), ['2028-02-29']);
});
