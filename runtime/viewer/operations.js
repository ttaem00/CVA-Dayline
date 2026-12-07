import { normalizeSchedule, preservedOutlook } from './schedule-model.js';
import { gameArtworkKey } from './content.js';
import { eventKind } from './plan-view.js';
import { normalizeRecords } from './records.js';
import { normalizeLink } from './links.js';

export const CHANNEL = '';
export const BASE = '';
export const SCHEMA = 'chzz-schedule.job.v1';
const key = r => r.source + ':' + r.id;
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
export async function readAdminResponse(response) {
  const authError = () => Object.assign(new Error('관리자 로그인이 필요합니다. 새 탭에서 로그인한 뒤 이 화면으로 돌아와 다시 시도해 주세요.'), {status:401,code:'ADMIN_AUTH'});
  if(response.type==='opaqueredirect' || response.redirected || [301,302,303,307,308].includes(response.status))throw authError();
  if(response.status===401 || response.status===403 && !response.headers.get('Content-Type')?.includes('application/json'))throw authError();
  let result;
  try{result=await response.json();}catch{throw Object.assign(new Error('서버 응답을 읽지 못했습니다. 입력은 유지되어 있습니다. 잠시 후 다시 확인해 주세요.'),{status:response.status});}
  if(!response.ok || result?.error)throw Object.assign(new Error(typeof result?.error==='string'?result.error:result?.error?.message || '요청에 실패했습니다.'),{
    status:response.status,code:result?.error?.code || result?.code,
  });
  return result;
}
export async function adminApi(path, options={}) {
  let response;
  try{response=await fetch(BASE+'/admin/api/'+path,{credentials:'same-origin',cache:'no-store',...options,redirect:'manual',
    headers:options.body?{'Content-Type':'application/json','X-TTaem-Schedule-Action':'1',...options.headers}:undefined});}
  catch{throw new Error('연결이 끊겨 결과를 확인하지 못했습니다. 입력은 유지되어 있습니다. 현재 상태를 확인해 주세요.');}
  return readAdminResponse(response);
}
export async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,'0')).join('');
}
export function batches(records) {
  const chunks = []; let chunk = [];
  for(const record of records) {
    if(JSON.stringify({records:[record]}).length > 85000) throw new Error('RECORD_TOO_LARGE');
    if(chunk.length===50 || JSON.stringify({records:[...chunk,record]}).length>85000) {
      chunks.push(chunk);chunk=[];
    }
    chunk.push(record);
  }
  if(chunk.length)chunks.push(chunk);
  return chunks;
}
export function normalizeJob(raw, now=Date.now()) {
  if(raw?.schema!==SCHEMA || false || raw.channelId!==CHANNEL) throw new Error('WRONG_SCHEDULE_TARGET');
  if(raw.kind==='plans') {
    const checked = normalizeSchedule({streamer:raw.streamer,events:raw.events,...(raw.linksByDate===undefined?{}:{linksByDate:raw.linksByDate})});
    const removeIds=raw.removeIds??[];
    if(!Array.isArray(removeIds) || removeIds.length>150 || new Set(removeIds).size!==removeIds.length ||
      removeIds.some(id=>typeof id!=='string'||!/^[A-Za-z0-9_-]{1,80}$/.test(id)||checked.events.some(e=>e.id===id)))throw new Error('INVALID_EXPLICIT_REMOVALS');
    if(!checked.events.length && !removeIds.length && raw.notice===undefined && !Object.keys(checked.linksByDate || {}).length)throw new Error('EMPTY_PLAN_JOB');
    const events=checked.events.map(e=>{
      const original=raw.events.find(r=>r.id===e.id);
      if(original.weekday!==undefined) {
        const weekday=['일','월','화','수','목','금','토'][new Date(e.date+'T12:00:00+09:00').getUTCDay()];
        if(String(original.weekday).replace('요일','')!==weekday)throw new Error('WEEKDAY_DATE_MISMATCH:'+e.date);
      }
      for(const field of ['visual','details','condition'])if(original[field]===undefined)delete e[field];
      return e;
    });
    return {schema:SCHEMA,kind:'plans',streamer:raw.streamer,channelId:CHANNEL,events,removeIds,
      ...(checked.linksByDate===undefined?{}:{linksByDate:checked.linksByDate}),
      ...(raw.notice===undefined?{}:{notice:normalizeSchedule({streamer:raw.streamer,notice:raw.notice,events:[]}).notice})};
  }
  if(raw.kind!=='records' || !Array.isArray(raw.records) || raw.records.length>5000)throw new Error('INVALID_RECORD_JOB');
  const records=batches(raw.records).flatMap(normalizeRecords), seen=new Set();
  for(const r of records) {
    if(Date.parse(r.endAt)>now)throw new Error('BROADCAST_NOT_ENDED');
    if(seen.has(key(r)))throw new Error('DUPLICATE_RECORD_JOB');
    seen.add(key(r));
    if(r.source==='collector' && (!r.broadcastId?.startsWith('chzzk:'+CHANNEL+':') || !r.broadcastStartAt))throw new Error('UNVERIFIED_COLLECTOR_IDENTITY');
    if(r.source==='chzzk_vod' && (!r.broadcastId?.startsWith('chzzk:') || !r.broadcastStartAt))throw new Error('UNVERIFIED_COLLECTOR_IDENTITY');
  }
  return {schema:SCHEMA,kind:'records',streamer:raw.streamer,channelId:CHANNEL,records};
}
// A narrow automation input. This operation never accepts a replacement array.
export function normalizeLinkAppend(raw) {
  if (!raw || !Object.hasOwn(raw, 'link') || !Array.isArray(raw.dates) || Object.keys(raw).length !== 2 ||
      !raw.dates.length || raw.dates.length > 20 || new Set(raw.dates).size !== raw.dates.length ||
      raw.dates.some(date => typeof date !== 'string' || !/^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/.test(date))) {
    throw new Error('INVALID_LINK_APPEND');
  }
  try {
    const link = normalizeLink(raw.link);
    if (raw.dates.length > 1 && link.relation !== 'broadcast_edit') {
      throw new Error('INVALID_LINK_APPEND');
    }
    normalizeSchedule({streamer:'', events:[], linksByDate:Object.fromEntries(raw.dates.map(date => [date, [link]]))});
    return {dates:raw.dates, link};
  } catch {
    throw new Error('INVALID_LINK_APPEND');
  }
}

export function mergePlans(draft, job) {
  const current=normalizeSchedule(draft), entries=new Map(current.events.map(e=>[e.id,e]));
  const changes=[];
  for(const id of job.removeIds || []) {
    const old=entries.get(id);if(old){entries.delete(id);changes.push({action:'remove',before:old,after:null});}
  }
  for(const event of job.events) {
    const old=entries.get(event.id);
    if(!old && current.events.some(e=>e.date===event.date && e.title===event.title))throw new Error('USE_EXISTING_EVENT_ID:'+event.date);
    const next={...old,...event};
    if (eventKind(next)==='off') delete next.gameName;
    if (old?.gameName && event.gameName && gameArtworkKey(old.gameName)!==gameArtworkKey(event.gameName) &&
        event.visual===undefined && old.visual?.imageId) next.visual={...old.visual,imageId:''};
    if (old?.gameName && event.gameName===undefined && event.visual &&
        (event.visual.imageId!==old.visual?.imageId || event.visual.content!==old.visual?.content)) next.gameName=null;
    if (event.outlook === undefined && old?.outlook !== undefined) next.outlook = preservedOutlook(old, next);
    entries.set(event.id,next);
    if(!same(old,next))changes.push({action:old?'update':'add',before:old||null,after:next});
  }
  const linksByDate={...current.linksByDate};
  for(const [date,links] of Object.entries(job.linksByDate || {})) {
    const before=linksByDate[date] || [];
    if(links.length)linksByDate[date]=links;else delete linksByDate[date];
    if(!same(before,links))changes.push({action:'links',before:{date,links:before},after:{date,links}});
  }
  const next=normalizeSchedule({...current,events:[...entries.values()],...(job.notice===undefined?{}:{notice:job.notice}),
    ...(current.linksByDate!==undefined || job.linksByDate!==undefined?{linksByDate}:{})});
  if(next.notice!==current.notice)changes.push({action:'notice',before:current.notice,after:next.notice});
  return {draft:next,changes};
}
export function diffRecords(records, previous) {
  const existing=new Map(previous.map(r=>[key(r),r]));
  const changes=[];
  for(const record of records) {
    const before=existing.get(key(record));
    const after=normalizeRecords([{...before,...record}])[0];
    const comparable=before && normalizeRecords([before])[0];
    if(!same(comparable,after))changes.push({action:before?'update':'add',before:comparable||null,after,input:record});
  }
  return changes;
}

// Executes only inside the existing authenticated admin origin. No credential export.
export async function runOperation(raw, {action='preview',receipt=null,request=null,location=globalThis.location}={}) {
  if(!location || !((false) || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(location.origin)) ||
    !location.pathname.startsWith(BASE+'/admin/'))throw new Error('OPEN_AUTHENTICATED_SCHEDULE_ADMIN');
  const api=request || (async(path,method='GET',body)=>{
    if(path.startsWith('/admin/api/'))return adminApi(path.slice('/admin/api/'.length),{method,...(body===undefined?{}:{body:JSON.stringify(body)})});
    const response=await fetch(BASE+path,{method,credentials:'same-origin',cache:'no-store',
      headers:body===undefined?{}:{'Content-Type':'application/json','X-TTaem-Schedule-Action':'1'},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    if(!response.ok || !response.headers.get('Content-Type')?.includes('application/json'))throw new Error('ADMIN_API_UNAVAILABLE:'+response.status);
    const value=await response.json();if(value.error)throw new Error(value.error);return value;
  });
  const job=normalizeJob(raw), jobHash=await digest(job);
  if(!['preview','save','publish','apply'].includes(action))throw new Error('INVALID_OPERATION_ACTION');
  if(job.kind==='plans') {
    if(action==='apply')throw new Error('PLANS_REQUIRE_SAVE_OR_PUBLISH');
    const state=await api('/admin/api/state');
    const merged=mergePlans(state.draft,job);
    const review={schema:'chzz-schedule.review.v1',kind:'plans',jobHash,baseVersion:state.draftVersion,
      baseHash:state.draftHash,changes:merged.changes,draft:merged.draft,
      pendingOtherEdits:!state.published || !same(mergePlans(state.published,job).draft,merged.draft),
      needsPublish:!same(merged.draft,state.published),publishedVersion:state.publishedVersion};
    if(action==='preview')return review;
    if(!receipt || receipt.jobHash!==jobHash || receipt.baseVersion!==state.draftVersion || receipt.baseHash!==state.draftHash ||
      !same(receipt.draft,merged.draft))throw new Error('STALE_OR_MISSING_REVIEW');
    if(action==='publish' && review.pendingOtherEdits)throw new Error('EXISTING_UNPUBLISHED_EDITS_REVIEW_REQUIRED');
    let saved=state;
    if(merged.changes.length)saved=await api('/admin/api/draft','PUT',{baseVersion:state.draftVersion,draft:merged.draft});
    if(action==='save')return {status:merged.changes.length?'DRAFT_SAVED':'NO_CHANGE',draftVersion:saved.draftVersion};
    if(same(merged.draft,state.published))return {status:'NO_CHANGE',publishedVersion:state.publishedVersion};
    const result=await api('/admin/api/publish','POST',{draftVersion:saved.draftVersion,reviewedHash:saved.draftHash});
    const publicResult=await api('/api/schedule');
    if(!same(normalizeSchedule(publicResult.schedule),merged.draft))throw new Error('PUBLIC_READBACK_MISMATCH');
    return {status:'PUBLISHED',publishedVersion:result.publishedVersion,changed:merged.changes.length};
  }
  if(!['preview','apply'].includes(action))throw new Error('RECORDS_REQUIRE_PREVIEW_OR_APPLY');
  const previous=[],overlaps=[];
  for(const chunk of batches(job.records)) {
    const found=await api('/admin/api/records/lookup','POST',{records:chunk});
    previous.push(...found.records);overlaps.push(...(found.conflicts || []));
  }
  const changes=diffRecords(job.records,previous);
  const months=[...new Set(changes.map(c=>c.after.date.slice(0,7)))];
  const changedKeys=new Set(changes.map(c=>key(c.after)));
  const conflicts=overlaps.filter(r=>changedKeys.has(key(r)));
  const baseline=await digest(previous);
  const review={schema:'chzz-schedule.review.v1',kind:'records',jobHash,baseline,changes,conflicts,months};
  if(action==='preview')return review;
  if(!receipt || receipt.jobHash!==jobHash || receipt.baseline!==baseline || !same(receipt.changes,changes))throw new Error('STALE_OR_MISSING_REVIEW');
  if(conflicts.length)throw new Error('CROSS_SOURCE_OVERLAP_REQUIRES_RECONCILIATION');
  if(!changes.length)return {status:'NO_CHANGE',imported:0};
  let imported=0;
  try {
    for(const action of ['add','update']) {
      const records=changes.filter(change=>change.action===action).map(change=>change.input);
      for(const chunk of batches(records)) {
        imported+=(await api('/admin/api/records','POST',{records:chunk,insertOnly:action==='add'})).imported;
      }
    }
    const actual=[];
    for(const chunk of batches(changes.map(c=>c.input)))actual.push(...(await api('/admin/api/records/lookup','POST',{records:chunk})).records);
    if(diffRecords(changes.map(c=>c.input),actual).length)throw new Error('RECORD_READBACK_MISMATCH');
    const publicActual=[];
    for(const month of months)publicActual.push(...(await api('/api/records?month='+month)).records);
    if(diffRecords(changes.map(c=>c.input),publicActual).length)throw new Error('PUBLIC_RECORD_READBACK_MISMATCH');
    return {status:imported?'RECORDS_UPDATED':'NO_CHANGE',imported,months};
  } catch(error) {
    throw new Error('RECORD_UPDATE_INTERRUPTED:'+imported+'/'+changes.length+':'+error.message);
  }
}
