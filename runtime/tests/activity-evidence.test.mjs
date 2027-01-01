import assert from 'node:assert/strict';
import test from 'node:test';
import { collectDeterministicActivityMemberships as classify } from '../engine/activity-memberships.mjs';

const day = {id:'chzzk:101', broadcastDate:'2025-05-01', title:'주말 방송', durationSeconds:7200};
const event = {id:'weekend', title:'주말모임 합방', activityType:'collab', dates:['2025-04-29']};
const check = (b, video, group = event) => classify({
  broadcasts:[b], events:[group], replayVideos:video ? [video] : [],
  activityAliases:{weekend:['주말모임','주모']},
});
test('An in-stream title or an exact replay can identify a group without changing the game', () => {
  const changed = {...day, category:'puzzle', changes:[{title:'주말모임 어셈블'}]};
  assert.equal(check(changed)[0].activityId, event.id);
  assert.equal(changed.category,'puzzle');
  const replay = {platform:'chzzk', videoId:'101', title:'주모 합방'};
  assert.equal(check(day,replay).length,1);
  assert.deepEqual(check(day,{...replay,videoId:'102'}),[]);
  assert.deepEqual(check(day,{...replay,title:'주말모임 합방 후기'}),[]);
  assert.deepEqual(check(day,replay,{...event,managerLocked:true}),[]);
  assert.deepEqual(check({...day,eventIds:['weekend']},replay),[]);
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initWorkspace, openDaylineStore, extractAndSaveActivities } from '../src/index.mjs';

test('Activity rebuild uses the game at the time of a group and preserves its curated dates', async () => {
  const ws = await mkdtemp(join(process.env.CHZZ_AGENT_TEMP_ROOT || tmpdir(), 'activity-evidence-'));
  const channelId = '8'.repeat(32);
  try {
    await initWorkspace(ws, { name:'예시', slug:'sample', chzzkChannelId:channelId, provider:'rss_public' });
    const store = await openDaylineStore(ws);
    try {
      async function add(day, solo = false) {
        const date = '2025-05-0' + day;
        const end = date + 'T21:00:00+09:00';
        const details = {changes:solo ? [] : [
          {at:date+'T19:00:00+09:00', title:'친구들과 합방',category:'별빛퍼즐'},
        ]};
        await store.DB.prepare(`INSERT INTO broadcast_records
          (source,record_id,local_date,start_at,end_at,title,category,visual_json,details_json,ended_ms,updated_at)
          VALUES ('chzzk_vod',?,?,?,?,?,?,'{}',?,?,?)`).bind(
          '500'+day,date,date+'T17:00:00+09:00',end,solo ? '별빛퍼즐 혼자 도전' : '개인 방송',
          '다른게임',JSON.stringify(details),Date.parse(end),end).run();
      }
      await add(1); await add(2);
      await extractAndSaveActivities(store,{workspaceDir:ws,channelId});
      await store.DB.prepare("UPDATE cva_dayline_daemon_state SET activities_curated_through_date='2025-05-02' WHERE id=1").run();
      await add(3); await add(4); await add(5,true);
      await extractAndSaveActivities(store,{workspaceDir:ws,channelId});
      const {results}=await store.DB.prepare(`SELECT local_date FROM dayline_activity_memberships m
        JOIN dayline_activities a ON a.activity_id=m.activity_id WHERE a.title='별빛퍼즐 합방' ORDER BY local_date`).all();
      assert.deepEqual(results.map(row=>row.local_date),[1,2,3,4].map(day=>'2025-05-0'+day));
    } finally {store.close();}
  } finally {await rm(ws,{recursive:true,force:true});}
});

test('A verified main replay of a restarted stream needs the exact, playable earlier part', () => {
  const first={partNumber:1, matchStatus:'verified', playbackStatus:'playable', broadcastStartAt:'2025-05-01T12:00:00Z'};
  const vod={...first,partNumber:2,url:'https://chzzk.naver.com/video/101',title:'주말모임 합방',broadcastStartAt:'2025-05-01T12:04:00Z'};
  const record={...day,startedAt:first.broadcastStartAt,endedAt:'2025-05-01T15:00:00Z', links:{vod,additionalVods:[first]}};
  assert.equal(check(record).length,1);
  assert.deepEqual(check({...record,links:{vod}}),[]);
  assert.deepEqual(check({...record,endedAt:'2025-05-01T12:03:00Z'}),[]);
  assert.deepEqual(check({...record,links:{vod,additionalVods:[{...first,playbackStatus:'withdrawn'}]}}),[]);
});
