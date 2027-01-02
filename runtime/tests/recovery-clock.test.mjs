import test from 'node:test';
import assert from 'node:assert/strict';
import '../viewer/dayline-data-source.js';

const {createDataSource, hydratePeriodPayload} = globalThis.DaylineDataSource;
const date='2026-02-03', midnight=date+'T00:00:00+09:00';

test('compact period data never invents a collector key from an unknown or approximate start', () => {
  const broadcasts=[
    {id:'record:manual:a',startedAt:midnight,clockKnown:false,durationKnown:false},
    {id:'record:manual:b',startedAt:date+'T20:40:00+09:00',startApproximate:true},
    {id:'record:collector:c',startedAt:midnight}
  ];
  const rows=hydratePeriodPayload({compact:true,broadcasts}).broadcasts;
  assert.equal(rows[0].clockKnown,false);
  assert.equal(rows[0].recordKey,undefined);
  assert.equal(rows[1].startApproximate,true);
  assert.equal(rows[1].recordKey,undefined);
  assert.equal(rows[2].recordKey,'record:collector:'+new Date(midnight).toISOString());
});

test('static archive keeps untimed broadcasts after known starts and excludes them from playable-only results',async()=>{
  const base={kind:'record',date,title:'Movie night',source:'manual',startAt:midnight};
  const items=[
    {...base,key:'a',clockKnown:false,durationKnown:false,endAt:midnight},
    {...base,key:'b',endAt:date+'T00:08:00+09:00'},
    {...base,key:'c',endAt:date+'T01:00:00+09:00'}
  ];
  const ds=createDataSource({mode:'static-json',fetch:async()=>({ok:true,json:async()=>({items})})});
  const result=await ds.fetchArchive({kind:'record',excludeShort:true});
  assert.deepEqual(result.items.map(item=>item.key),['c','a']);
  assert.equal((await ds.fetchArchive({playableOnly:true})).total,0);
});
