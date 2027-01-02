import { hasRecordRange, recordStartLabel } from './record-clock.js';
import { linkSummary } from './flow.js';
import { motionReduced } from './cells.js';
import {archiveVideoLink,calendarVideoRelations,createArchiveClient,durationLabel,videoKey,searchPeriod,thumbnailSource} from './archive-client.js';
import {CATEGORY_ALIAS_GROUPS,canonicalCategory,categoryDisplayLabel} from './category-aliases.js';
import {loadPublishedGameArtwork,recordContents,recordHistoryFor,recordSegmentVisual,usesGenericGameArtwork,visualFor} from './content.js';
import {kstDate} from './plan-view.js';
const make=(tag,className='',text='')=>{const n=document.createElement(tag);n.className=className;if(text)n.textContent=text;return n;};
const api=createArchiveClient(),videos=Object.create(null),summaries=new Map(),months=new Map();
const matchClock=new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
let openCalendarDate,openSearchDay,navigationIntent=0,showCalendar,metadataStatus;
// The archive's rolling default is not an explicit explorer filter.
export function explorerPeriod(mode, period) {
  if (mode === 'recent' || mode === 'all') return {months:'12'};
  const bounds = {from:period.from, to:period.to, month:mode === 'month' ? period.from.slice(0,7) : ''};
  // Reopened archive searches restore explicit from/to as a date range.
  if (period.from?.endsWith('-01-01') && period.to === period.from.slice(0,4)+'-12-31') bounds.end = period.to;
  return bounds;
}
export function registerCalendarDateOpener(opener){openCalendarDate=opener;}
export function registerSearchDayOpener(opener){openSearchDay=opener;}
export function cancelCalendarDateOpening(){++navigationIntent;}
export async function requestCalendarDate(date){if(!showCalendar) return window.openScheduleDate?.(date,document.querySelector('#today'));
const intent=showCalendar();return openCalendarDate?.(date,()=>navigationIntent===intent);}
function remember(video){videos[video.url]={...video,start:video.broadcastStartAt,thumbnail:video.thumbnailUrl,duration:durationLabel(video.durationSeconds)};}
function isUnavailableChzzkReplay(video){
  return (video?.platform==='chzzk'||video?.kind==='chzzk')
    && video.playbackStatus!=null && video.playbackStatus!=='playable';
}
function isUnavailableArchiveLink(link){
  return isUnavailableChzzkReplay(link)||isUnavailableChzzkReplay(videos[link.url]);
}
function platformBadge(platform,text){const badge=make('span','platform-badge');if(platform==='chzzk'||platform==='youtube'){const icon=make('img','platform-icon');icon.src='./assets/'+platform+'-icon.png';icon.width=24;icon.height=24;icon.alt='';icon.setAttribute('aria-hidden','true');badge.append(icon);}badge.append(document.createTextNode(text||(platform==='youtube'?'YouTube':platform==='chzzk'?'치지직':'CVA 요약')));return badge;}
function thumbnail(media, src, fallbackSrc = null) {
  if (!src && !fallbackSrc) { media.append(make('span', 'thumbnail-fallback', '이미지 없음')); return; }
  const primary = src || fallbackSrc;
  const secondary = (src && fallbackSrc && fallbackSrc !== src) ? fallbackSrc : null;
  const image = make('img', 'related-link-thumb');
  let activeRaw = primary;
  let activeDisplay = thumbnailSource(primary);
  let originalTried = activeDisplay === activeRaw;
  let secondaryTried = !secondary;
  image.src = activeDisplay;
  image.width = 320;
  image.height = 180;
  image.alt = '';
  image.loading = 'lazy';
  image.decoding = 'async';
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', () => {
    if (!originalTried) {
      originalTried = true;
      image.src = activeRaw;
      return;
    }
    if (!secondaryTried && secondary) {
      secondaryTried = true;
      activeRaw = secondary;
      activeDisplay = thumbnailSource(secondary);
      originalTried = activeDisplay === activeRaw;
      image.src = activeDisplay;
      return;
    }
    image.hidden = true;
    media.append(make('span', 'thumbnail-fallback', '이미지 없음'));
  });
  media.append(image);
}
export function enhanceVideoLink(anchor,link){
  let meta=videos[link.url];
  if(!meta&&link.kind==='youtube'){
    const key=videoKey(link);if(!key)return;
    meta={platform:'youtube',title:link.label||anchor.querySelector('.related-link-title').textContent,
      thumbnail:'https://i.ytimg.com/vi/'+key.slice('youtube:'.length)+'/hqdefault.jpg',publishedOn:link.publishedOn};
  }
  if(!meta)return;
  anchor.classList.add('enhanced-video');const media=make('span','related-link-media');thumbnail(media,meta.thumbnail);if(meta.duration){const duration=make('span','related-link-duration',meta.duration);duration.setAttribute('aria-label','영상 길이 '+meta.duration);media.append(duration);}anchor.querySelector('.related-link-icon')?.replaceWith(media);anchor.querySelector('.related-link-title').textContent=meta.title;const source=anchor.querySelector('.related-link-source');source.replaceChildren(platformBadge(meta.platform,meta.platform==='chzzk'?'치지직 · 다시보기':'YouTube'+(link.relation==='upload'?' · 업로드 '+(meta.publishedOn||'날짜 확인 전'):'')));anchor.setAttribute('aria-label',meta.title+' · '+(meta.platform==='youtube'?'YouTube':'치지직')+' · 새 탭');
}
function recordStartMsSet(record) {
  const out = new Set();
  if (!record || typeof record !== 'object' || record.clockKnown === false || record.startApproximate) return out;
  for (const ms of Array.isArray(record.mergedStartMsList) ? record.mergedStartMsList : []) {
    if (Number.isFinite(ms)) out.add(ms);
  }
  for (const raw of [record.primaryStartAt, record.broadcastStartAt, record.startAt]) {
    const ms = raw ? Date.parse(raw) : NaN;
    if (Number.isFinite(ms)) out.add(ms);
  }
  return out;
}
function isShortRestartFragmentVideo(video, maxDurationSec) {
  const dur = Number(video?.durationSeconds);
  return Number.isFinite(dur) && dur > 0 && dur < 900 && Number.isFinite(maxDurationSec) && maxDurationSec >= Math.max(900, dur * 3);
}
export function replayFor(record){
  const startSet = recordStartMsSet(record);
  const primaryStartMs = record?.primaryStartAt ? Date.parse(record.primaryStartAt) : NaN;
  const candidates = [];
  for(const link of record.links||[]){
    const video=videos[link.url];
    if(link.kind==='chzzk' && /^https:\/\/chzzk\.naver\.com\/video\/\d+$/.test(link.url) &&
       video?.durationSeconds>0 && startSet.has(Date.parse(video.start))){
      candidates.push({...video,url:link.url,isPrimaryMatch:Number.isFinite(primaryStartMs)&&Date.parse(video.start)===primaryStartMs});
    }
  }
  if(!candidates.length)return null;
  candidates.sort((a,b)=>((b.isPrimaryMatch?1:0)-(a.isPrimaryMatch?1:0))||((Number(b.durationSeconds)||0)-(Number(a.durationSeconds)||0)));
  const {isPrimaryMatch:_drop,...best}=candidates[0];
  return best;
}
export function groupRecordLinks(records,links){
  const consumed=new Set();
  return {
    records:records.map(record=>{
      const startSet=recordStartMsSet(record);
      const fragSet=new Set(Array.isArray(record.fragmentStartMsList)?record.fragmentStartMsList.filter(Number.isFinite):[]);
      const own=links.filter(link=>link.relation!=='upload'&&videos[link.url]?.start&&startSet.has(Date.parse(videos[link.url].start)));
      const grouped=[...new Map([...(record.links||[]),...own].filter(link=>!isUnavailableArchiveLink(link)).map(link=>[link.url+'|'+(link.relation||''),link])).values()];
      grouped.forEach(link=>consumed.add(link.url+'|'+(link.relation||'')));
      const chzzkDurs=grouped.filter(l=>l.kind==='chzzk').map(l=>Number(videos[l.url]?.durationSeconds)||0).filter(d=>d>0);
      const maxChzzkDur=chzzkDurs.length?Math.max(...chzzkDurs):0;
      const tagged=grouped.map(link=>{
        if(link.kind!=='chzzk')return link;
        const vid=videos[link.url];
        const vStart=vid?.start?Date.parse(vid.start):NaN;
        const isFrag=Boolean(link.isRestartFragment)||(Number.isFinite(vStart)&&fragSet.has(vStart))||isShortRestartFragmentVideo(vid,maxChzzkDur);
        return isFrag?{...link,isRestartFragment:true}:link;
      });
      tagged.sort((a,b)=>
        ((a.isRestartFragment?1:0)-(b.isRestartFragment?1:0))||
        ((a.kind==='youtube'&&a.relation==='broadcast_replay'?0:1)-(b.kind==='youtube'&&b.relation==='broadcast_replay'?0:1))||
        ((Number(videos[b.url]?.durationSeconds)||0)-(Number(videos[a.url]?.durationSeconds)||0))
      );
      return {...record,links:tagged};
    }),
    links:links.filter(link=>!isUnavailableArchiveLink(link)&&!consumed.has(link.url+'|'+(link.relation||'')))
  };
}
export async function loadCalendarArchive(month,schedule,records,loadedItems){
  let pending=months.get(month);
  try{
    if(!pending||Date.now()-pending.at>=60000){
      const refresh={at:Date.now(),videos:pending?.videos||[]};
      const source=loadedItems ? Promise.resolve(loadedItems) :
        api.calendarMonth ? api.calendarMonth(month) : api.month(month);
      refresh.task=source.then(items=>{
        if(months.get(month)!==refresh)return;
        const rows=[];
        for(const item of items){
          if(item.kind==='video'&&item.video){rows.push(item.video);remember(item.video);}
          if(item.kind==='summary')summaries.set(item.summary.videoNo,item.summary);
        }
        refresh.videos=rows;
      });
      months.set(month,refresh);pending=refresh;
    }
    await pending.task;
    const links=[...Object.entries(schedule?.linksByDate||{}).filter(([date])=>date.startsWith(month)).flatMap(([,values])=>values),...records.flatMap(record=>record.links||[])];
    const ids=links.filter(link=>!videos[link.url]).map(videoKey).filter(Boolean);for(const video of await api.videos(ids))remember(video);
    if (metadataStatus) metadataStatus.textContent='';return true;
  }catch{
    if(months.get(month)===pending)pending.at=0;
    if (metadataStatus) metadataStatus.textContent='영상 정보를 불러오지 못했습니다. 연결된 원본 링크는 계속 열 수 있어요.';
    return false;
  }
}
export function isMismatchedChzzkReplayDate(video, targetDate) {
  if (!video || video.platform !== 'chzzk' || !video.broadcastStartAt) return false;
  const ms = Date.parse(video.broadcastStartAt);
  return Number.isFinite(ms) && kstDate(new Date(ms)) !== targetDate;
}
export function calendarArchiveLinks(existing,month){
  const output=Object.fromEntries(Object.entries(existing).map(([date,links])=>[
    date,
    links.filter(link => !isUnavailableArchiveLink(link) && !(link.kind === 'chzzk' && (
      (videos[link.url] && isMismatchedChzzkReplayDate(videos[link.url], date))
      || ((link.broadcastStartAt || link.archiveBroadcastStartAt) && isMismatchedChzzkReplayDate({ platform: 'chzzk', broadcastStartAt: link.broadcastStartAt || link.archiveBroadcastStartAt }, date))
    )))
  ]));
  for(const video of months.get(month)?.videos||[]){
    if(isUnavailableChzzkReplay(video))continue;
    for(const relation of calendarVideoRelations(video)){
      if(!relation.date.startsWith(month))continue;
      if(relation.relation==='broadcast_replay' && isMismatchedChzzkReplayDate(video, relation.date))continue;
      const links=output[relation.date]||=[];
      const link=archiveVideoLink(video,relation);
      if(relation.relation==='broadcast_replay' && video.broadcastStartAt){
        link.archiveBroadcastStartAt=video.broadcastStartAt;
      }
      const index=links.findIndex(item=>item.url===link.url && (item.relation||'')===(link.relation||''));
      if(index<0)links.push(link);else links[index]={...links[index],...link};
    }
  }
  return output;
}
export function archiveUploadPreview(date,links=[]){
  const linked=(months.get(date.slice(0,7))?.videos||[]).filter(video=>video.platform==='youtube' && video.thumbnailUrl &&
    calendarVideoRelations(video).some(relation=>relation.date===date && relation.relation==='upload'));
  linked.sort((first,second)=>(second.publishedAt||'').localeCompare(first.publishedAt||'')||first.url.localeCompare(second.url));
  const [video]=linked;
  if(video)return {image:video.thumbnailUrl,title:video.title};
  const uploads=[];
  for(const link of links){
    if(link.kind!=='youtube'||link.relation!=='upload')continue;
    const key=videoKey(link);
    if(key)uploads.push({id:key.slice('youtube:'.length),publishedAt:link.publishedAt,title:link.label});
  }
  const [upload]=uploads.sort((a,b)=>(b.publishedAt||'').localeCompare(a.publishedAt||'')||a.id.localeCompare(b.id));
  return upload ? {image:'https://i.ytimg.com/vi/'+upload.id+'/hqdefault.jpg',title:upload.title||'유튜브 업로드'} : null;
}
const MEMBERS_ONLY_REPLAY_TITLE_RE = /\[\s*멤버십(?:\s*전용)?\s*\]|\(\s*멤버십\s*전용\s*\)|\bmembers[\s-]*only\b/i;
function isDedicatedReplayVideo(video) {
  if (!video || video.platform !== 'youtube') return false;
  if (video.membershipOnly === true || video.playbackStatus === 'members_only' || video.playbackStatus === 'restricted') return false;
  if (MEMBERS_ONLY_REPLAY_TITLE_RE.test(video.title || '')) return false;
  const streamer = globalThis.DAYLINE_CHANNEL_PACK?.streamer || {};
  const vodChId = String(streamer.youtubeVodChannelId || '').trim();
  const mainChId = String(streamer.youtubeChannelId || '').trim();
  if (vodChId && vodChId !== mainChId && video.channelId && String(video.channelId).trim() !== vodChId) return false;
  return true;
}
function exactRecordReplays(record, available) {
  const startSet = recordStartMsSet(record);
  const out = available.filter(video => video.thumbnailUrl && startSet.has(Date.parse(video.broadcastStartAt)) &&
    (video.relations || []).some(relation => relation.date === record.date && relation.relation === 'broadcast_replay'));
  out.sort((a, b) => (Number(b.durationSeconds) || 0) - (Number(a.durationSeconds) || 0));
  return out;
}
export function archiveRecordThumbnail(records, category, candidates) {
  for (const record of records) {
    if (!recordContents(record).some(item => item.key === 'game' && item.category === category)) continue;
    const available = candidates ?? months.get(record.date.slice(0,7))?.videos ?? [];
    for (const link of record.links || []) {
      if (!(link.kind === 'youtube' && link.relation === 'broadcast_replay')) continue;
      const linkedVid = videos[link.url] || available.find(video => video.url === link.url);
      if (linkedVid && !isDedicatedReplayVideo(linkedVid)) continue;
      const source = linkedVid?.thumbnailUrl;
      if (source) return thumbnailSource(source);
    }
    const matches = exactRecordReplays(record, available);
    const ytReplay = matches.find(v => v.platform === 'youtube' && isDedicatedReplayVideo(v));
    if (ytReplay) return thumbnailSource(ytReplay.thumbnailUrl);
    const chzzkLinkVids = [];
    for (const link of record.links || []) {
      if (link.kind !== 'chzzk') continue;
      const vObj = videos[link.url] || available.find(video => video.url === link.url);
      if (vObj?.thumbnailUrl) chzzkLinkVids.push({ vObj, isFrag: Boolean(link.isRestartFragment) });
    }
    if (chzzkLinkVids.length) {
      chzzkLinkVids.sort((a, b) => ((a.isFrag ? 1 : 0) - (b.isFrag ? 1 : 0)) || ((Number(b.vObj.durationSeconds) || 0) - (Number(a.vObj.durationSeconds) || 0)));
      return thumbnailSource(chzzkLinkVids[0].vObj.thumbnailUrl);
    }
    const chzzkReplay = matches.find(v => v.platform === 'chzzk');
    if (chzzkReplay) return thumbnailSource(chzzkReplay.thumbnailUrl);
    const fallbackMatch = matches.find(v => v.platform !== 'youtube' || isDedicatedReplayVideo(v));
    if (fallbackMatch) return thumbnailSource(fallbackMatch.thumbnailUrl);
  }
  return null;
}

export function archiveRecordArtwork(record, replayThumbnail, representative=visualFor(record)) {
  const matchedAt=record.match?.source==='record' ? Date.parse(record.match.at) : NaN;
  if(Number.isFinite(matchedAt)) {
    const row=recordHistoryFor(record).find(change=>Date.parse(change.at)===matchedAt);
    if(row) {
      const segment=recordSegmentVisual(record,row,representative);
      if(segment.preferredImage || !usesGenericGameArtwork(segment))return segment.preferredImage || segment.image;
    }
  }
  return usesGenericGameArtwork(representative) && replayThumbnail ? replayThumbnail : representative.image;
}

export function archiveDayPreview(date){
  const matches=(months.get(date.slice(0,7))?.videos||[])
    .filter(video=>calendarVideoRelations(video).some(relation=>relation.date===date && !(relation.relation==='broadcast_replay' && isMismatchedChzzkReplayDate(video, relation.date))));
  if(matches.length){
    const chzzkStarts=new Set(matches.filter(v=>v.platform==='chzzk'&&v.broadcastStartAt).map(v=>Date.parse(v.broadcastStartAt)).filter(Number.isFinite));
    const ytReplays=matches.filter(v=>v.platform==='youtube'&&v.thumbnailUrl&&isDedicatedReplayVideo(v)&&calendarVideoRelations(v).some(r=>r.date===date&&r.relation==='broadcast_replay'))
      .sort((a,b)=>(Number(b.durationSeconds)||0)-(Number(a.durationSeconds)||0));
    const chzzkThumbs=matches.filter(v=>v.platform==='chzzk'&&v.thumbnailUrl)
      .sort((a,b)=>(Number(b.durationSeconds)||0)-(Number(a.durationSeconds)||0));
    const sortedMatches=matches.slice().sort((a,b)=>(Number(b.durationSeconds)||0)-(Number(a.durationSeconds)||0));
    const video=ytReplays.find(v=>chzzkStarts.has(Date.parse(v.broadcastStartAt)))||ytReplays[0]
      ||chzzkThumbs[0]
      ||sortedMatches[0];
    const relation=calendarVideoRelations(video).find(item=>item.date===date && !(item.relation==='broadcast_replay' && isMismatchedChzzkReplayDate(video, item.date)));
    return {title:video.title,image:video.thumbnailUrl,label:relation.relation==='upload'?'영상 업로드':'방송 영상',count:matches.length};
  }
  const summary=[...summaries.values()].find(item=>item.broadcastDate===date);
  return summary?{title:summary.title,image:'./assets/dayline-symbol.svg',label:'방송 요약',count:1}:null;
}
function summaryGroup(selected){const group=make('section','day-summary-links');group.append(make('h3','','방송 요약'));for(const summary of selected){const anchor=make('a','public-summary-link');anchor.href=summary.url;anchor.append(platformBadge('summary','CVA 요약'),make('strong','',summary.title),make('span','','요약 보기 →'));group.append(anchor);}return group;}
function summariesForRecord(record){const ids=new Set((record.links||[]).map(videoKey).filter(key=>key?.startsWith('chzzk:')).map(key=>key.slice(6)));return [...summaries.values()].filter(summary=>ids.has(summary.videoNo)&&(!summary.broadcastDate||summary.broadcastDate===record.date));}
export function appendPublicSummaries(target,date){const selected=[...summaries.values()].filter(summary=>summary.broadcastDate===date);if(selected.length)target.append(summaryGroup(selected));}

export function initDayline(){
metadataStatus=make('p','quiet');metadataStatus.id='archive-status';metadataStatus.setAttribute('role','status');document.querySelector('.calendar-guidance').append(metadataStatus);
const stage=document.querySelector('.calendar-stage');
const form=stage.querySelector('.archive-main-search');
const inputShell=form.querySelector('.archive-search-input');
const query=form.querySelector('#archive-query');
const clear=form.querySelector('.archive-search-clear');
inputShell.onclick=event=>{if(event.target===inputShell)query.focus();};
const period=make('div','archive-period');period.setAttribute('role','group');period.setAttribute('aria-label','검색 기간');
const periodLabel=make('label','','기간'),periodMode=make('select');periodMode.id='archive-period-mode';periodLabel.htmlFor=periodMode.id;
for(const [value,text]of [['recent','최근 3개월'],['all','전체 기간'],['year','연도별'],['month','월별'],['range','날짜 구간']]){const option=make('option','',text);option.value=value;periodMode.append(option);}
const yearLabel=make('label','archive-period-value','연도'),year=make('input');year.type='number';year.min='2000';year.max='2099';year.step='1';year.value=kstDate().slice(0,4);year.disabled=true;year.setAttribute('inputmode','numeric');year.setAttribute('aria-label','검색 연도');yearLabel.append(year);yearLabel.hidden=true;
const monthLabel=make('label','archive-period-value','월'),month=make('input');month.type='month';month.min='2000-01';month.max='2099-12';month.value=kstDate().slice(0,7);month.disabled=true;month.setAttribute('aria-label','검색 월');monthLabel.append(month);monthLabel.hidden=true;
const range=make('div','archive-period-range');range.hidden=true;
const fromLabel=make('label','archive-period-value','시작일'),from=make('input'),toLabel=make('label','archive-period-value','종료일'),to=make('input');
for(const [field,name,value]of [[from,'검색 시작일',kstDate().slice(0,7)+'-01'],[to,'검색 종료일',kstDate()]]){field.type='date';field.min='2000-01-01';field.max='2099-12-31';field.value=value;field.disabled=true;field.setAttribute('aria-label',name);}
fromLabel.append(from);toLabel.append(to);range.append(fromLabel,toLabel);
const options=form.querySelector('.archive-search-options'),toggle=options.querySelector('summary');
options.ontoggle=()=>{toggle.setAttribute('aria-expanded',String(options.open));fitOptions(options,optionPanel);};
const optionPanel=make('div','archive-options-panel'),apply=make('button','archive-options-apply','적용하고 검색');optionPanel.id='archive-options-panel';apply.type='submit';
const sorting=make('div','archive-sort-choices'),sortButtons=new Map();sorting.setAttribute('role','group');sorting.setAttribute('aria-label','검색 결과 정렬');
for(const [value,text]of [['newest','최근 날짜순'],['oldest','오래된 날짜순']]){const button=make('button','archive-sort-choice'),check=make('span','','✓');button.type='button';check.setAttribute('aria-hidden','true');check.hidden=value!=='newest';button.append(make('span','',text),check);button.setAttribute('aria-pressed',String(value==='newest'));button.onclick=()=>{appliedSort=value;displayOptions.open=false;void runSearch(false,true);displayToggle.focus();};sorting.append(button);sortButtons.set(value,button);}
period.append(periodLabel,periodMode,yearLabel,monthLabel,range);optionPanel.append(make('strong','','검색 옵션'),period,apply);options.append(optionPanel);
function periodLabelText(period){return periodMode.value==='recent'?'최근 3개월 · '+period.from.replaceAll('-','.')+' – '+period.to.replaceAll('-','.'):periodMode.value==='year'?Number(year.value)+'년':periodMode.value==='month'?month.value.replace('-','년 ')+'월':periodMode.value==='range'?period.from.replaceAll('-','.')+' – '+period.to.replaceAll('-','.'):'전체 기간';}
let appliedPeriodMode='recent';
const initialPeriod=searchPeriod(appliedPeriodMode);
const sortLabelText=value=>value==='oldest'?'오래된 날짜순':'최근 날짜순';
const sortShortText=value=>value==='oldest'?'오래된순':'최근순';
const appliedScope=make('p','archive-applied-period',periodLabelText(initialPeriod));appliedScope.hidden=true;appliedScope.setAttribute('aria-label','적용된 검색 기간');
function fitOptions(details,panel){if(details.open)panel.style.maxHeight=Math.max(0,Math.min(innerHeight*.65,innerHeight-panel.getBoundingClientRect().top-16))+'px';}
function periodChanged(){yearLabel.hidden=periodMode.value!=='year';monthLabel.hidden=periodMode.value!=='month';range.hidden=periodMode.value!=='range';for(const [field,hidden]of [[year,yearLabel.hidden],[month,monthLabel.hidden],[from,range.hidden],[to,range.hidden]]){field.disabled=hidden;field.required=!hidden;}to.setCustomValidity(!range.hidden&&from.value&&to.value&&from.value>to.value?'종료일은 시작일과 같거나 이후여야 합니다.':'');fitOptions(options,optionPanel);}
periodMode.onchange=year.onchange=month.onchange=from.onchange=to.onchange=()=>{savedPeriodBeforePin=null;periodChanged();};
form.addEventListener('invalid',event=>{if(period.contains(event.target))options.open=true;},true);
document.addEventListener('click',event=>{if(!options.contains(event.target))options.open=false;if(!displayOptions.contains(event.target))displayOptions.open=false;if(!categoryCombo.contains(event.target))categoryCombo.close();if(!activityCombo.contains(event.target))activityCombo.close();if(!videoKindCombo.contains(event.target))videoKindCombo.close();});
options.addEventListener('keydown',event=>{if(event.key==='Escape'){options.open=false;toggle.focus();event.stopPropagation();}});
// All icons come from the same fixed set as the calendar header.
const withGlyph=(node,name)=>{
  if(window.daylineIcon)node.insertAdjacentHTML('afterbegin',window.daylineIcon(name));
  return node;
};
withGlyph(toggle,'sliders');
const search=make('section','archive-workspace');search.hidden=true;search.setAttribute('aria-labelledby','archive-results-title');
const head=make('header','archive-results-heading'),title=make('h1','','기록 찾기');title.id='archive-results-title';const count=make('p','archive-result-count');count.setAttribute('role','status');
const scopeRow=make('div','archive-period-row'),changePeriod=make('button','archive-change-period','기간 변경');changePeriod.type='button';changePeriod.onclick=event=>{event.stopPropagation();options.open=true;periodMode.focus();};scopeRow.append(appliedScope,withGlyph(changePeriod,'week'));
const back=make('button','archive-back','← 달력');back.type='button';back.onclick=()=>{showCalendar();document.querySelector('#month-title').focus();};const caption=withGlyph(make('div','archive-caption'),'archive');
caption.append(title);
head.append(caption,back,scopeRow);
const filters=make('div','archive-search-filters');filters.setAttribute('role','group');filters.setAttribute('aria-label','자료 종류');let selected='all';
for(const [key,text]of [['all','전체'],['record','방송'],['video','영상'],['summary','요약']]){const button=make('button','',text);button.type='button';button.setAttribute('aria-label',key==='record'?'방송 기록':key==='summary'?'공개 요약':text);button.setAttribute('aria-pressed',String(key=== 'all'));button.onclick=()=>{selected=key;filters.querySelectorAll('button').forEach(item=>item.setAttribute('aria-pressed',String(item===button)));void runSearch(false,true);};filters.append(button);}
const displayOptions=make('details','archive-display-options'),displayToggle=make('summary','archive-display-more'),currentSort=make('span','','최근순');const sortChevron=make('span','archive-display-chevron');sortChevron.setAttribute('aria-hidden','true');displayToggle.append(currentSort,sortChevron);displayToggle.setAttribute('role','button');displayToggle.setAttribute('aria-label','표시 옵션 더보기 · 최근 날짜순');displayToggle.setAttribute('aria-expanded','false');displayToggle.setAttribute('aria-controls','archive-display-panel');
const displayForm=make('div','archive-options-panel archive-display-panel');displayForm.id='archive-display-panel';displayForm.setAttribute('aria-label','표시 옵션');displayForm.append(make('strong','','표시 옵션'),sorting,make('p','archive-options-note','카드에 표시된 날짜 기준 · 날짜 미확인은 마지막'));displayOptions.append(displayToggle,displayForm);
displayOptions.ontoggle=()=>{displayToggle.setAttribute('aria-expanded',String(displayOptions.open));fitOptions(displayOptions,displayForm);};displayOptions.addEventListener('keydown',event=>{if(event.key==='Escape'){displayOptions.open=false;displayToggle.focus();event.stopPropagation();}});
window.addEventListener('resize',()=>{fitOptions(options,optionPanel);fitOptions(displayOptions,displayForm);});

const discoveryFilters=make('div','archive-discovery-filters');
discoveryFilters.setAttribute('role','group');
discoveryFilters.setAttribute('aria-label','세부 검색 필터');

const ACTIVITY_KIND_LABELS={server:'서버',tournament:'대회',collab:'합방',event:'활동'};
let categoryFacetItems=CATEGORY_ALIAS_GROUPS.map(([canonical,aliases])=>({
  value:canonical,label:categoryDisplayLabel(canonical),
  keywords:[canonical,...aliases].join(' ').toLowerCase(),meta:''
}));
let activityFacetItems=[];
let selectedCategory='',selectedActivity='',selectedVideoKind='';
const openCombos=[];
function closeAllCombos(except=null){
  for(const close of openCombos)close(except);
}
function createSearchableFilter({id,label,emptyLabel,placeholder='',kindTabs,getItems,onSelect,allowCustom=false,searchable=true}){
  const wrap=make('div','archive-filter-field archive-combo');
  const labelEl=make('span','archive-filter-label',label);
  const control=make('div','archive-combo-control');
  const trigger=make('button','archive-filter-select archive-combo-trigger',emptyLabel);
  trigger.type='button';trigger.id=id;trigger.setAttribute('aria-haspopup','dialog');trigger.setAttribute('aria-expanded','false');
  const clearBtn=make('button','archive-combo-clear','×');
  clearBtn.type='button';clearBtn.hidden=true;clearBtn.setAttribute('aria-label',`${label} 필터 해제`);
  control.append(trigger,clearBtn);

  const popover=make('div','archive-combo-popover');popover.hidden=true;
  let searchInput=null;
  if(searchable){
    searchInput=make('input','archive-combo-search');
    searchInput.type='search';searchInput.placeholder=placeholder;searchInput.autocomplete='off';
    searchInput.setAttribute('aria-label',`${label} 검색`);
    popover.append(searchInput);
  }

  let activeKind='';
  const kindButtons=[];
  if(kindTabs?.length){
    const tabs=make('div','archive-combo-tabs');tabs.setAttribute('role','group');tabs.setAttribute('aria-label',`${label} 종류`);
    for(const [k,text]of kindTabs){
      const b=make('button','archive-combo-tab',text);b.type='button';b.setAttribute('aria-pressed',String(k===''));
      b.onclick=()=>{
        activeKind=k;
        for(const btn of kindButtons)btn.setAttribute('aria-pressed',String(btn===b));
        renderOptions();
        (searchInput||listbox).focus();
      };
      kindButtons.push(b);tabs.append(b);
    }
    popover.append(tabs);
  }

  const listbox=make('ul','archive-combo-options');listbox.setAttribute('role','listbox');listbox.setAttribute('aria-label',`${label} 목록`);
  if(!searchable)listbox.tabIndex=-1;
  popover.append(listbox);
  wrap.append(labelEl,control,popover);

  let currentValue='',currentDisplay=emptyLabel,activeIdx=-1,visibleEntries=[];
  function syncTrigger(){
    trigger.textContent=currentValue?currentDisplay:emptyLabel;
    trigger.classList.toggle('has-value',Boolean(currentValue));
    clearBtn.hidden=!currentValue;
  }
  function choose(val,display){
    currentValue=val;currentDisplay=val?(display||val):emptyLabel;
    syncTrigger();
    setOpen(false);
    onSelect(currentValue);
  }
  function renderOptions(){
    listbox.replaceChildren();activeIdx=-1;visibleEntries=[];
    const rawQuery=searchInput?searchInput.value.trim():'';
    const qLower=rawQuery.toLowerCase();
    const allOption=make('li','archive-combo-option');allOption.setAttribute('role','option');
    allOption.setAttribute('aria-selected',String(!currentValue));
    allOption.append(make('span','archive-combo-opt-label',emptyLabel));
    allOption.onclick=()=>choose('',emptyLabel);
    if(!qLower){listbox.append(allOption);visibleEntries.push({value:'',node:allOption,choose:()=>choose('',emptyLabel)});}
    const items=getItems().filter(item=>{
      if(activeKind&&item.kind!==activeKind)return false;
      if(!qLower)return true;
      return `${item.label} ${item.value} ${item.keywords||''} ${item.meta||''}`.toLowerCase().includes(qLower);
    });
    for(const item of items){
      const li=make('li','archive-combo-option');li.setAttribute('role','option');
      li.setAttribute('aria-selected',String(currentValue===item.value));
      li.append(make('span','archive-combo-opt-label',item.label));
      if(item.meta)li.append(make('span','archive-combo-opt-meta',item.meta));
      li.onclick=()=>choose(item.value,item.label);
      listbox.append(li);
      visibleEntries.push({value:item.value,node:li,choose:()=>choose(item.value,item.label)});
    }
    if(allowCustom&&rawQuery){
      const canonical=canonicalCategory(rawQuery);
      const exactExists=items.some(i=>i.value===canonical||i.label.toLowerCase()===rawQuery.toLowerCase());
      if(!exactExists){
        const li=make('li','archive-combo-option is-custom');li.setAttribute('role','option');
        li.append(make('span','archive-combo-opt-label',`‘${rawQuery}’ 직접 필터`),make('span','archive-combo-opt-meta','입력값'));
        li.onclick=()=>choose(canonical,categoryDisplayLabel(canonical));
        listbox.append(li);
        visibleEntries.push({value:canonical,node:li,choose:()=>choose(canonical,categoryDisplayLabel(canonical))});
      }
    }
    if(!searchable){
      activeIdx=Math.max(0,visibleEntries.findIndex(e=>e.value===currentValue));
      visibleEntries.forEach((x,i)=>x.node.classList.toggle('is-active',i===activeIdx));
    }
    if(!visibleEntries.length){
      const empty=make('li','archive-combo-empty','일치하는 항목이 없습니다.');
      listbox.append(empty);
    }
  }
  function setOpen(next){
    if(next)closeAllCombos(wrap);
    popover.hidden=!next;
    trigger.setAttribute('aria-expanded',String(next));
    if(next){
      if(searchInput)searchInput.value='';
      renderOptions();
      (searchInput||listbox).focus();
    }
  }
  function handleNavKeydown(e){
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setOpen(false);trigger.focus();return;}
    if(e.key==='ArrowDown'){e.preventDefault();if(visibleEntries.length){activeIdx=(activeIdx+1)%visibleEntries.length;visibleEntries.forEach((x,i)=>x.node.classList.toggle('is-active',i===activeIdx));visibleEntries[activeIdx].node.scrollIntoView({block:'nearest'});}return;}
    if(e.key==='ArrowUp'){e.preventDefault();if(visibleEntries.length){activeIdx=(activeIdx-1+visibleEntries.length)%visibleEntries.length;visibleEntries.forEach((x,i)=>x.node.classList.toggle('is-active',i===activeIdx));visibleEntries[activeIdx].node.scrollIntoView({block:'nearest'});}return;}
    if(e.key==='Enter'||(!searchable&&e.key===' ')){
      e.preventDefault();
      if(activeIdx>=0&&visibleEntries[activeIdx])visibleEntries[activeIdx].choose();
      else if(visibleEntries.length===1)visibleEntries[0].choose();
      else if(allowCustom&&searchInput?.value.trim()){
        const canonical=canonicalCategory(searchInput.value.trim());
        choose(canonical,categoryDisplayLabel(canonical));
      }else if(visibleEntries.length)visibleEntries[0].choose();
    }
  }
  openCombos.push(except=>{if(except!==wrap&&!popover.hidden)setOpen(false);});
  trigger.onclick=e=>{e.stopPropagation();setOpen(popover.hidden);};
  clearBtn.onclick=e=>{e.stopPropagation();choose('',emptyLabel);};
  if(searchInput){
    searchInput.oninput=()=>renderOptions();
    searchInput.addEventListener('keydown',handleNavKeydown);
  }else{
    listbox.addEventListener('keydown',handleNavKeydown);
  }
  return {
    el:wrap,
    get selection(){return currentValue?currentDisplay:'';},
    setValue(val,display){currentValue=val||'';currentDisplay=val?(display||val):emptyLabel;syncTrigger();},
    refresh(){if(!popover.hidden)renderOptions();},
    contains:target=>wrap.contains(target),
    close:()=>setOpen(false)
  };
}

const categoryCombo=createSearchableFilter({
  id:'archive-category-filter',label:'게임·카테고리',emptyLabel:'전체 게임·카테고리',placeholder:'롤, 마크, 데바데 등 검색',
  allowCustom:true,
  getItems:()=>categoryFacetItems,
  onSelect:val=>{selectedCategory=val;syncFilterResetVisibility();void runSearch(false,true);}
});
const activityCombo=createSearchableFilter({
  id:'archive-activity-filter',label:'활동',emptyLabel:'모든 활동',placeholder:'서버, 대회, 합방 등 검색',
  kindTabs:[['','전체'],['server','서버'],['tournament','대회'],['collab','합방']],
  getItems:()=>activityFacetItems,
  onSelect:val=>{
    selectedActivity=val;
    syncFilterResetVisibility();
    if(val&&periodMode.value==='recent'&&!savedPeriodBeforePin){
      periodMode.value='all';
      periodChanged();
      void runSearch(false,false);
      return;
    }
    void runSearch(false,true);
  }
});
const videoKindLabels=new Map([
  ['chzzk_vod','치지직 다시보기'],['youtube_full_replay','YouTube 풀 다시보기'],
  ['youtube_edit','YouTube 편집본'],['youtube_short','YouTube 쇼츠']
]);
const videoKindCombo=createSearchableFilter({
  id:'archive-video-kind-filter',label:'영상 형태',emptyLabel:'모든 영상 형태',searchable:false,
  getItems:()=>Array.from(videoKindLabels,([value,label])=>({value,label})),
  onSelect:val=>{selectedVideoKind=val;syncFilterResetVisibility();void runSearch(false,true);}
});

const toggleGroup=make('div','archive-filter-toggles');
toggleGroup.setAttribute('role','group');
toggleGroup.setAttribute('aria-label','조건 좁히기');
let keyOnly=false,hasScenes=false,playableOnly=false,excludeShort=true;
const filterGuide=make('div','archive-filter-guide');
filterGuide.id='archive-filter-guide';
filterGuide.hidden=true;
const guideButton=make('button','archive-guide-toggle','조건 안내');
guideButton.type='button';
guideButton.setAttribute('aria-controls',filterGuide.id);
guideButton.setAttribute('aria-expanded','false');
guideButton.onclick=()=>{
  filterGuide.hidden=!filterGuide.hidden;
  guideButton.setAttribute('aria-expanded',String(!filterGuide.hidden));
};
const filterHint=make('div','archive-filter-hint');
filterHint.setAttribute('role','status');
function makeFilterToggle(id,label,description,hint,getState,setState){
  const btn=withGlyph(make('button','archive-filter-toggle',label),{key:'star',scenes:'scene',playable:'video'}[id]);
  btn.type='button';
  btn.dataset.filter=id;
  btn.setAttribute('aria-pressed','false');
  const row=make('p','archive-guide-row');
  const definition=make('span','',description);
  definition.id='archive-guide-'+id;
  row.append(make('strong','',label),definition);
  filterGuide.append(row);
  btn.setAttribute('aria-describedby',definition.id);
  filterHint.append(make('span','hint-'+id,hint));
  btn.onclick=()=>{
    const next=!getState();
    setState(next);
    btn.setAttribute('aria-pressed',String(next));
    void runSearch(false,true);
  };
  return btn;
}
const keyToggle=makeFilterToggle('key','추천 방송',
  '추천 점수나 편집 검토를 바탕으로 DAYLINE이 고른 방송만 찾아요.',
  '추천 점수나 편집 검토를 바탕으로 고른 방송만 보여요.',()=>keyOnly,v=>{keyOnly=v;});
const scenesToggle=makeFilterToggle('scenes','장면·게임 구간 있음',
  '등록된 장면이나 게임 구간, 영상과 연결된 타임라인 구간이 하나라도 있는 방송을 찾아요.',
  '장면이나 게임·타임라인 구간이 있는 방송만 보여요.',()=>hasScenes,v=>{hasScenes=v;});
const playableToggle=makeFilterToggle('playable','재생 가능한 영상',
  '재생 가능으로 확인된 영상과 그 영상이 연결된 방송을 찾아요. 영상 형태를 고르면 해당 형태만 확인해요.',
  '재생 가능한 영상과 그 영상이 연결된 방송만 보여요.',()=>playableOnly,v=>{playableOnly=v;});
const shortToggle=makeFilterToggle('excludeShort','10분 미만 제외',
  '10분 미만 짧은 방송과 재시작 파편 다시보기를 숨겨요. 검색어가 직접 일치하는 방송이나 편집본·쇼츠는 그대로 표시돼요.',
  '10분 미만 짧은 방송은 숨기고 있어요.',()=>excludeShort,v=>{excludeShort=v;});
shortToggle.setAttribute('aria-pressed','true');
filterHint.append(make('span','hint-combined','선택한 조건을 모두 만족하는 결과만 보여요.'));
const resetFiltersBtn=make('button','archive-filter-reset','필터 초기화');
resetFiltersBtn.type='button';
resetFiltersBtn.hidden=true;
toggleGroup.append(keyToggle,scenesToggle,playableToggle,shortToggle,guideButton,resetFiltersBtn);
discoveryFilters.append(categoryCombo.el,activityCombo.el,videoKindCombo.el,toggleGroup,filterGuide,filterHint);

const toolbar=make('div','archive-results-toolbar');toolbar.append(filters,count,displayOptions);
const revisionNotice=make('div','archive-revision-notice');
revisionNotice.hidden=true;
revisionNotice.setAttribute('role','status');
const revisionText=make('span','','검색 도중 방송 자료가 새로 갱신되었습니다.');
const revisionReload=make('button','archive-revision-reload','최신 목록 다시 불러오기');
revisionReload.type='button';
revisionReload.onclick=()=>{revisionNotice.hidden=true;void runSearch(false,true);};
revisionNotice.append(revisionText,revisionReload);

const hitTimeline=make('section','archive-hit-timeline');
hitTimeline.id='archive-hit-timeline';
hitTimeline.setAttribute('aria-label','검색 결과 타임라인');
hitTimeline.hidden=true;

const results=make('div','archive-search-results'),more=make('button','archive-load-more','결과 더 보기'),error=make('p','archive-search-error'),retry=make('button','archive-retry','다시 시도');more.type=retry.type='button';error.setAttribute('role','status');more.hidden=retry.hidden=true;const discovery=stage.querySelector('.archive-discovery');
const filterFold=make('button','archive-filter-fold');
filterFold.type='button';
discoveryFilters.id='archive-discovery-filters';
filterFold.setAttribute('aria-controls',discoveryFilters.id);
filterFold.setAttribute('aria-expanded','false');
const selectionNote=make('span','archive-selection-note');
filterFold.append(make('strong','','세부 조건'),selectionNote);
filterFold.onclick=()=>filterFold.setAttribute('aria-expanded',String(filterFold.getAttribute('aria-expanded')!=='true'));
if(discovery){discovery.append(head,form,filterFold,discoveryFilters);search.append(toolbar,revisionNotice,hitTimeline,results,error,more,retry);}
else{search.append(head,filterFold,discoveryFilters,toolbar,revisionNotice,hitTimeline,results,error,more,retry);}
stage.append(search);
const calendarNav=document.querySelector('#preview-calendar-nav'),archiveNav=document.querySelector('#preview-archive-nav'),periodNav=document.querySelector('#preview-period-nav'),timelineNav=document.querySelector('#preview-timeline-nav');let controller,searchRequest=0,nextCursor=null,shown=0,appliedQuery='',appliedPeriod=initialPeriod,appliedPeriodLabel=periodLabelText(initialPeriod),appliedSort='newest',appliedCategory='',appliedActivity='',appliedVideoKind='',latestCorpusRevision='',savedPeriodBeforePin=null,savedMatchedDatesBeforePin=null,pinnedHitDate='',activeTimelineTarget=null,requestedBroadcastRef='',requestedVideoRef='',pendingBroadcastLocate=false,autoPageBudget=0;
const searchPageCache=new Map(),MAX_SEARCH_CACHE=24;
function clearPinnedTimeline(){savedPeriodBeforePin=null;savedMatchedDatesBeforePin=null;pinnedHitDate='';}

const periodSnapshot=document.querySelector('meta[name="dayline-period-snapshot"]')?.content.split(' ');
function buildExplorerHref(baseRel, {from='',to='',end='',month='',months='',q='',category='',activity='',videoKind='',kind='',sort='',broadcast='',video='',tab='',playable=false,scenes=false,includeAll=false,rev=''}={}){
  const staged=periodSnapshot?.length===4;
  const baseHref=staged && baseRel==='./period/' ? './period/index.html' : baseRel;
  const url=new URL(baseHref,import.meta.url);
  if(staged){
    const [end,...periodStarts]=periodSnapshot;
    url.searchParams.set('end',end);
    const scope=/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month||'')&&month<=end.slice(0,7);
    const period=scope?periodStarts.findIndex(start=>month>=start.slice(0,7)):-1;
    url.searchParams.set('months',String(months || [3,6,12][Math.max(0,period)]));
    if(period>=0&&!months)url.searchParams.set('month',month);
  }else{
    if(from&&to){
      url.searchParams.set('from',from);
      url.searchParams.set('to',to);
    }else if(months){
      url.searchParams.set('months',String(months));
    }
    if(end)url.searchParams.set('end',end);
    if(/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month||''))url.searchParams.set('month',month);
  }
  if(q)url.searchParams.set('q',q);
  const normCat=canonicalCategory(category||'');
  if(normCat)url.searchParams.set('category',normCat);
  if(activity)url.searchParams.set('activity',activity);
  if(videoKind)url.searchParams.set('videoKind',videoKind);
  if(kind&&kind!=='all')url.searchParams.set('kind',kind);
  if(tab)url.searchParams.set('tab',tab);
  if(playable)url.searchParams.set('playable','1');
  if(scenes)url.searchParams.set('scenes','1');
  if(sort==='oldest')url.searchParams.set('sort','oldest');
  if(broadcast)url.searchParams.set('broadcast',broadcast);
  if(video)url.searchParams.set('video',video);
  if(rev)url.searchParams.set('rev',rev);
  if(typeof location!=='undefined' && new URLSearchParams(location.search||'').get('viewer')==='1')url.searchParams.set('viewer','1');
  return url.href;
}
function buildPeriodHref(opts={}){return buildExplorerHref('./period/', opts);}
function buildTimelineHref(opts={}){return buildExplorerHref('./timeline/', opts);}
function appliedExplorerFilters(){
  return {
    ...explorerPeriod(appliedPeriodMode,appliedPeriod),
    q:appliedQuery,
    category:appliedCategory,
    activity:appliedActivity,
    videoKind:appliedVideoKind,
    kind:selected!=='all'?selected:'',
    playable:playableOnly,
    scenes:hasScenes,
    sort:appliedSort,
    includeAll:false,
    rev:latestCorpusRevision
  };
}

function currentSearchNavContext(){
  if(search.hidden) return {months:'12',rev:latestCorpusRevision};
  return {...appliedExplorerFilters(),broadcast:requestedBroadcastRef,video:requestedVideoRef};
}

const explorerLinkSyncers=[];
function syncExplorerLinks(){for(const fn of explorerLinkSyncers)fn();}
function attachPeriodLinkSync(link,context,builder=buildPeriodHref){
  const sync=()=>{link.href=builder(context());};
  explorerLinkSyncers.push(sync);
  sync();
  for(const event of ['focus','pointerdown','contextmenu','click'])link.addEventListener(event,sync);
}

const calendarPeriodLink=document.querySelector('#calendar-period-link');
if(calendarPeriodLink){
  attachPeriodLinkSync(calendarPeriodLink,()=>({months:'12',rev:latestCorpusRevision}));
}
if(periodNav){
  attachPeriodLinkSync(periodNav,currentSearchNavContext,buildPeriodHref);
}
if(timelineNav){
  attachPeriodLinkSync(timelineNav,currentSearchNavContext,buildTimelineHref);
}
const toolbarPeriodLink=make('a','period-report-link','기간 탐색에서 보기');
toolbarPeriodLink.target='_blank';toolbarPeriodLink.rel='noopener';
toolbarPeriodLink.setAttribute('aria-label','현재 조건으로 기간 탐색에서 보기 (새 탭)');
attachPeriodLinkSync(toolbarPeriodLink,appliedExplorerFilters);
toolbar.append(withGlyph(toolbarPeriodLink,'chart'));

function currentCategoryValue(){
  return canonicalCategory(selectedCategory||'');
}
function syncFilterResetVisibility(){
  const active=Boolean(currentCategoryValue()||selectedActivity||selectedVideoKind||keyOnly||hasScenes||playableOnly||!excludeShort);
  const before=resetFiltersBtn.hidden===active ? [...toggleGroup.children].map(el=>[el,el.offsetLeft,el.offsetTop]):[];
  resetFiltersBtn.hidden=!active;
  if(before.length && !motionReduced()){
    for(const [el,x,y] of before){
      if(el.hidden||!el.animate) continue;
      if(el===resetFiltersBtn) appear(el);
      else if(x!==el.offsetLeft||y!==el.offsetTop)
        el.animate([{transform:'translate('+(x-el.offsetLeft)+'px,'+(y-el.offsetTop)+'px)'},{transform:'none'}],{duration:160,easing:'ease-out'});
    }
  }
  const chosen=[categoryCombo.selection,activityCombo.selection,videoKindCombo.selection,
    keyOnly&&keyToggle.textContent,hasScenes&&scenesToggle.textContent,playableOnly&&playableToggle.textContent,
    !excludeShort&&'10분 미만 포함'].filter(Boolean);
  selectionNote.textContent=chosen.length?chosen.join(' · '):'게임 · 활동 · 영상 형태';
  selectionNote.classList.toggle('is-selected',active);
}
resetFiltersBtn.onclick=()=>{
  clearPinnedTimeline();
  selectedCategory='';selectedActivity='';selectedVideoKind='';
  categoryCombo.setValue('','전체 게임·카테고리');
  activityCombo.setValue('','모든 활동');
  videoKindCombo.setValue('','모든 영상 형태');
  keyOnly=false;hasScenes=false;playableOnly=false;excludeShort=true;
  keyToggle.setAttribute('aria-pressed','false');
  scenesToggle.setAttribute('aria-pressed','false');
  playableToggle.setAttribute('aria-pressed','false');
  shortToggle.setAttribute('aria-pressed','true');
  syncFilterResetVisibility();
  void runSearch(false,true);
};
function restorePinnedPeriod(){
  if(!savedPeriodBeforePin)return;
  const saved=savedPeriodBeforePin;
  clearPinnedTimeline();
  periodMode.value=saved.mode;
  year.value=saved.year;
  month.value=saved.month;
  from.value=saved.from;
  to.value=saved.to;
  periodChanged();
  void runSearch();
}
// Keep the complete date distribution visible while choosing a precise day.
function attachDayLens(track, entries, start, end, readout) {
  const day = 86400000;
  const slots = Math.min(5,entries.length);
  const indexOf = date => Math.round((Date.parse(date+'T00:00:00Z')-start)/day);
  const byDay = new Map();
  const marks = track.querySelectorAll('.hit-timeline-marker');
  entries.forEach((entry, i) => {
    const offset = indexOf(entry.date);
    if (Number.isFinite(offset)) byDay.set(offset,{entry,marker:marks[i]});
  });
  const offsets = [...byDay.keys()].sort((a,b)=>a-b);
  if (offsets.length < slots || slots < 2) return;
  const last = Math.round((end-start)/day);
  const focus = make('div','day-lens-focus');
  const range = make('input','day-lens-range');
  range.type='range';
  range.id='archive-day-lens';
  range.min='0';
  range.max=String(last);
  range.setAttribute('aria-label','날짜 확대 · 좌우 방향키로 기록이 있는 날 이동');
  for (const mark of marks) { mark.tabIndex=-1; mark.setAttribute('aria-hidden','true'); }
  track.classList.add('has-day-lens');
  track.append(focus,range);
  const lens=make('div','day-lens');
  const fan=make('div','day-lens-fan');
  fan.setAttribute('aria-hidden','true');
  const strip=make('div','day-lens-strip');
  strip.setAttribute('role','group');
  strip.setAttribute('aria-label','검색 결과가 있는 날짜');
  const detail=make('div','day-lens-detail');
  const preview=make('span','day-lens-title');
  const go=make('button','day-lens-go','이날 기록 보기');
  go.type='button';
  detail.append(preview,go);
  lens.append(fan,strip,detail);
  hitTimeline.append(lens);
  let selected, first, currentMark;
  const choices=Array.from({length:slots},(_,i)=>{
    const btn=make('button','day-lens-day');
    btn.type='button';
    btn.append(make('strong'),make('span'));
    btn.onclick=()=>select(offsets[first+i],false);
    strip.append(btn);
    return btn;
  });
  function select(offset,center) {
    if (!byDay.has(offset)) return;
    const {entry,marker}=byDay.get(offset);
    const position=offsets.indexOf(offset);
    const nextFirst=center ? Math.max(0,Math.min(position-Math.floor(slots/2),offsets.length-slots)) : first;
    if (selected===offset && first===nextFirst) return;
    selected=offset;
    first=nextFirst;
    range.value=String(offset);
    const stamp=entry.date.replaceAll('-','.');
    range.setAttribute('aria-valuetext',stamp+' · '+entry.count+'건');
    const left=Math.max(0,Math.min(97,(offsets[first]-.5)*100/last));
    const right=Math.max(3,Math.min(100,(offsets[first+slots-1]+.5)*100/last));
    hitTimeline.style.setProperty('--lens-left',left+'%');
    hitTimeline.style.setProperty('--lens-right',right+'%');
    hitTimeline.style.setProperty('--slot-width',100/slots+'%');
    hitTimeline.style.setProperty('--slot-offset',String(position-first));
    currentMark?.classList.remove('is-inspected');
    marker.classList.add('is-inspected');
    currentMark=marker;
    choices.forEach((btn,i)=>{
      const {date,count}=byDay.get(offsets[first+i]).entry;
      btn.firstElementChild.textContent=date.slice(5).replace('-','.');
      btn.lastElementChild.textContent=count+'건';
      btn.setAttribute('aria-pressed',String(position===first+i));
      btn.setAttribute('aria-label',date+' · '+count+'건');
    });
    readout.textContent=stamp+' · '+entry.count+'건';
    preview.textContent=entry.sampleTitle||stamp+' 방송 기록';
    go.setAttribute('aria-label',stamp+' 이날 기록 보기');
    if(!dragging) appear(preview);
  }
  const nearest=value=>offsets.reduce((best,d)=>Math.abs(d-value)<Math.abs(best-value)?d:best);
  let dragging=false;
  range.addEventListener('pointerdown',()=>{dragging=true; readout.setAttribute('aria-live','off');});
  const settle=()=>{dragging=false;readout.setAttribute('aria-live','polite');range.value=String(selected);};
  range.addEventListener('pointerup',settle);
  range.addEventListener('pointercancel',settle);
  range.oninput=()=>{
    const near=nearest(range.valueAsNumber);
    select(near,true);
    if(!dragging)range.value=String(near);
  };
  range.onkeydown=e=>{
    const i=offsets.indexOf(selected);
    const shift={ArrowLeft:-1,ArrowRight:1,ArrowUp:1,ArrowDown:-1,PageUp:5,PageDown:-5,Home:-offsets.length,End:offsets.length}[e.key];
    if(!shift || e.altKey || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    select(offsets[Math.max(0,Math.min(i+shift,offsets.length-1))],true);
  };
  go.onclick=()=>byDay.get(selected).marker.click();
  select(byDay.has(indexOf(pinnedHitDate))?indexOf(pinnedHitDate):offsets.at(-1),true);
}
function appear(node) {
  if(node.animate && !motionReduced()){
    node.animate([{opacity:.5,transform:'translateY(4px)'},{opacity:1,transform:'none'}],{duration:180,easing:'ease-out'});
  }
}
function renderHitTimeline(matchedDates){
  const displayDates=(savedPeriodBeforePin&&Array.isArray(savedMatchedDatesBeforePin)&&savedMatchedDatesBeforePin.length)
    ? savedMatchedDatesBeforePin
    : matchedDates;
  if(!Array.isArray(displayDates)||(!displayDates.length&&!savedPeriodBeforePin)){
    hitTimeline.hidden=true;
    hitTimeline.replaceChildren();
    return;
  }
  hitTimeline.hidden=false;
  hitTimeline.replaceChildren();
  const totalHits=displayDates.reduce((sum,d)=>sum+(d.count||0),0);
  const headRow=make('div','hit-timeline-head');
  const summaryEl=make('div','hit-timeline-summary');
  summaryEl.append(withGlyph(make('strong','','검색 결과 타임라인'),'pulse'),make('span','hit-timeline-meta',displayDates.length?`${displayDates.length}일 · ${totalHits}건`:'선택한 날짜 결과 없음'));
  const pinnedEntry=pinnedHitDate?displayDates.find(d=>d.date===pinnedHitDate):null;
  const defaultReadout=pinnedEntry
    ? `${pinnedEntry.date.replaceAll('-','.')} · ${pinnedEntry.count}건${pinnedEntry.sampleTitle?' · '+pinnedEntry.sampleTitle:''}`
    : displayDates.length===1
      ? `${displayDates[0].date.replaceAll('-','.')}${displayDates[0].sampleTitle?' · '+displayDates[0].sampleTitle:''}`
      : displayDates.length>1
        ? `${displayDates[0].date.replaceAll('-','.')} – ${displayDates.at(-1).date.replaceAll('-','.')}`
        : '';
  const readout=make('span','hit-timeline-readout',defaultReadout);
  readout.setAttribute('aria-live','polite');
  headRow.append(summaryEl,readout);
  if(savedPeriodBeforePin){
    const actions=make('div','hit-timeline-actions');
    const restoreBtn=make('button','hit-timeline-restore','이전 기간 보기');
    restoreBtn.type='button';
    restoreBtn.onclick=restorePinnedPeriod;
    actions.append(restoreBtn);
    headRow.append(actions);
  }
  hitTimeline.append(headRow);
  if(!displayDates.length)return;

  const firstMatchDate=displayDates[0].date,lastMatchDate=displayDates.at(-1).date;
  const boundSource=savedPeriodBeforePin?{from:savedPeriodBeforePin.appliedFrom||savedPeriodBeforePin.from,to:savedPeriodBeforePin.appliedTo||savedPeriodBeforePin.to}:appliedPeriod;
  const hasBoundedPeriod=Boolean(boundSource?.from&&boundSource?.to&&boundSource.from<=boundSource.to&&boundSource.to<'2099-01-01');
  const rawStartStr=hasBoundedPeriod&&boundSource.from<firstMatchDate?boundSource.from:firstMatchDate;
  const rawEndStr=hasBoundedPeriod&&boundSource.to>lastMatchDate?boundSource.to:lastMatchDate;
  const startMs=Date.parse(rawStartStr+'T00:00:00Z'),endMs=Date.parse(rawEndStr+'T00:00:00Z');
  const spanStartMs=endMs<=startMs?startMs-86400000:startMs;
  const spanEndMs=endMs<=startMs?startMs+86400000:endMs;
  const spanMs=Math.max(86400000,spanEndMs-spanStartMs);

  const track=make('div','hit-timeline-track');
  track.setAttribute('role','group');
  track.setAttribute('aria-label','일치 날짜 분포');
  for(const d of displayDates){
    const dMs=Date.parse(d.date+'T00:00:00Z');
    if(!Number.isFinite(dMs))continue;
    const pct=Math.max(1.5,Math.min(98.5,((dMs-spanStartMs)/spanMs)*100));
    const isPinned=d.date===pinnedHitDate;
    const marker=make('button','hit-timeline-marker'+(d.recordCount>0?' is-record':'')+(isPinned?' is-pinned':''));
    marker.type='button';
    marker.dataset.date=d.date;
    marker.setAttribute('aria-pressed',String(isPinned));
    marker.style.left=pct.toFixed(2)+'%';
    const label=`${d.date.replaceAll('-','.')} · ${d.count}건${d.sampleTitle?' · '+d.sampleTitle:''}`;
    marker.setAttribute('aria-label',label);
    marker.title=label;
    const bar=make('span','hit-timeline-bar');
    bar.style.height=Math.round(Math.min(100,36+Math.log2((d.count||1)+1)*24))+'%';
    marker.append(bar);
    const updateReadout=()=>{readout.textContent=label;};
    const resetReadout=()=>{
      const curPinned=pinnedHitDate?displayDates.find(x=>x.date===pinnedHitDate):null;
      readout.textContent=curPinned?`${curPinned.date.replaceAll('-','.')} · ${curPinned.count}건${curPinned.sampleTitle?' · '+curPinned.sampleTitle:''}`:defaultReadout;
    };
    marker.addEventListener('pointerenter',updateReadout);
    marker.addEventListener('focus',updateReadout);
    marker.addEventListener('pointerleave',resetReadout);
    marker.addEventListener('blur',resetReadout);
    marker.onclick=()=>{
      const targetCard=[...results.querySelectorAll('.archive-result')].find(el=>
        el.dataset.resultDate===d.date||(el.dataset.resultDates||'').split('|').includes(d.date)
      );
      if(targetCard){
        pinnedHitDate=d.date;
        for(const m of track.querySelectorAll('.hit-timeline-marker')){
          const active=m===marker;
          m.classList.toggle('is-pinned',active);
          m.setAttribute('aria-pressed',String(active));
        }
        readout.textContent=label;
        if(activeTimelineTarget&&activeTimelineTarget!==targetCard)activeTimelineTarget.classList.remove('is-timeline-target');
        activeTimelineTarget=targetCard;
        targetCard.classList.add('is-timeline-target');
        targetCard.scrollIntoView({behavior:motionReduced()?'instant':'smooth',block:'center'});
        targetCard.querySelector('a,button')?.focus({preventScroll:true});
        return;
      }
      if(!savedPeriodBeforePin){
        savedPeriodBeforePin={mode:periodMode.value,year:year.value,month:month.value,from:from.value,to:to.value,appliedFrom:appliedPeriod?.from||'',appliedTo:appliedPeriod?.to||''};
        savedMatchedDatesBeforePin=displayDates;
      }
      pinnedHitDate=d.date;
      periodMode.value='range';from.value=d.date;to.value=d.date;
      periodChanged();
      void runSearch();
    };
    track.append(marker);
  }

  const axis=make('div','hit-timeline-axis');
  axis.setAttribute('aria-hidden','true');
  const spanDays=spanMs/86400000;
  let renderedTicks=0;
  if(spanDays>45){
    const startCursor=new Date(Date.UTC(Number(rawStartStr.slice(0,4)),Number(rawStartStr.slice(5,7))-1,1));
    const endLimit=Date.parse(rawEndStr.slice(0,7)+'-01T00:00:00Z');
    let lastPct=-18;
    for(let cur=startCursor;cur.getTime()<=endLimit;cur.setUTCMonth(cur.getUTCMonth()+1)){
      const tMs=cur.getTime();
      if(tMs<spanStartMs)continue;
      const pct=((tMs-spanStartMs)/spanMs)*100;
      if(pct-lastPct<14||pct>96)continue;
      const mNum=cur.getUTCMonth()+1;
      const tickLabel=(mNum===1||lastPct<0)?`${String(cur.getUTCFullYear()).slice(2)}.${mNum}월`:`${mNum}월`;
      const tick=make('span','hit-axis-tick',tickLabel);
      tick.style.left=pct.toFixed(2)+'%';
      axis.append(tick);
      lastPct=pct;
      renderedTicks+=1;
    }
  }
  if(renderedTicks<2){
    const startTick=make('span','hit-axis-tick',rawStartStr.slice(5).replace('-','.'));
    startTick.style.left=rawEndStr===rawStartStr?'50%':'0%';
    axis.append(startTick);
    if(rawEndStr!==rawStartStr){
      const endTick=make('span','hit-axis-tick',rawEndStr.slice(5).replace('-','.'));
      endTick.style.left='100%';
      axis.append(endTick);
    }
  }
  hitTimeline.append(track,axis);
  attachDayLens(track,displayDates,startMs,endMs,readout);
}
function syncSearchUrl(active){
  try{
    const u=new URL(location.href);
    const managed=['view','q','category','activity','videoKind','kind','period','from','to','sort','keyOnly','hasScenes','playableOnly','excludeShort','broadcast','video'];
    for(const k of managed)u.searchParams.delete(k);
    if(active){
      u.searchParams.set('view','search');
      if(appliedQuery)u.searchParams.set('q',appliedQuery);
      if(appliedCategory)u.searchParams.set('category',appliedCategory);
      if(appliedActivity)u.searchParams.set('activity',appliedActivity);
      if(appliedVideoKind)u.searchParams.set('videoKind',appliedVideoKind);
      if(selected&&selected!=='all')u.searchParams.set('kind',selected);
      if(appliedPeriodMode==='all')u.searchParams.set('period','all');
      else if(appliedPeriodMode!=='recent'&&appliedPeriod?.from&&appliedPeriod?.to){
        u.searchParams.set('from',appliedPeriod.from);
        u.searchParams.set('to',appliedPeriod.to);
      }
      if(appliedSort&&appliedSort!=='newest')u.searchParams.set('sort',appliedSort);
      if(keyOnly)u.searchParams.set('keyOnly','1');
      if(hasScenes)u.searchParams.set('hasScenes','1');
      if(playableOnly)u.searchParams.set('playableOnly','1');
      if(!excludeShort)u.searchParams.set('excludeShort','0');
      if(requestedBroadcastRef)u.searchParams.set('broadcast',requestedBroadcastRef);
      if(requestedVideoRef)u.searchParams.set('video',requestedVideoRef);
    }
    history.replaceState(history.state,'',u);
  }catch{}
}
function navState(finding){calendarNav.classList.toggle('current',!finding);archiveNav.classList.toggle('current',finding);calendarNav.setAttribute('aria-pressed',String(!finding));archiveNav.setAttribute('aria-pressed',String(finding));}
showCalendar=function(){++navigationIntent;controller?.abort();search.hidden=true;appliedScope.hidden=true;document.querySelector('#calendar-section').hidden=false;stage.classList.remove('is-searching');navState(false);syncSearchUrl(false);return navigationIntent;};
function showSearch(load=true){++navigationIntent;search.hidden=false;appliedScope.hidden=false;document.querySelector('#calendar-section').hidden=true;stage.classList.add('is-searching');navState(true);if(load)void runSearch();}
calendarNav.onclick=showCalendar;archiveNav.onclick=()=>{requestedBroadcastRef='';requestedVideoRef='';pendingBroadcastLocate=false;showSearch();query.focus();};form.onsubmit=event=>{event.preventDefault();clearPinnedTimeline();requestedBroadcastRef='';requestedVideoRef='';pendingBroadcastLocate=false;showSearch();};query.oninput=()=>{clear.hidden=!query.value;};clear.onclick=()=>{query.value='';clear.hidden=true;clearPinnedTimeline();query.focus();if(!search.hidden)void runSearch();};more.onclick=()=>runSearch(true);retry.onclick=()=>runSearch(Boolean(nextCursor),true);
form.inert=false;
function appendActionArrow(action,arrow){
  const icon=make('span','archive-action-arrow',arrow);
  icon.setAttribute('aria-hidden','true');
  action.append(icon);
}
function formatClockSec(sec){
  if(!Number.isFinite(sec)||sec<0)return '';
  const n=Math.round(sec),h=Math.floor(n/3600),m=Math.floor((n%3600)/60),s=n%60;
  return h?`${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`:`${m}:${String(s).padStart(2,'0')}`;
}
const isPlaceholderRecordTitle=t=>/^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보)$/.test(String(t||'').trim());
function resultCard(item){
  const article=make('article','archive-result'),media=make('div','archive-result-media'),copy=make('div','archive-result-copy');let heading,url,platform,detail='',replay=null;
  article.dataset.resultDate=item.date||'';
  article.dataset.kind=item.kind;
  const relDates=[item.date,...(item.kind==='video'?(item.video?.broadcastDates||[]):[])].filter(Boolean);
  article.dataset.resultDates=[...new Set(relDates)].join('|');
  if(item.kind==='video'){
    const video=item.video;
    remember(video);
    const unavailable=isUnavailableChzzkReplay(video);
    heading=video.title;
    url=unavailable?null:video.url;
    platform=video.platform;
    const relation=video.relations.find(relation=>relation.date===item.date);
    // The search date can be the upload day. The thumbnail belongs to the linked video.
    thumbnail(media,video.thumbnailUrl);
    const length=durationLabel(video.durationSeconds);
    if(length)media.append(make('span','archive-result-duration',length));
    const fallbackKind=videoKindLabels.get(video.videoKind)||'등록 영상';
    if(unavailable)detail=video.playbackStatus==='restricted'?'치지직 다시보기 재생 제한됨':'치지직 다시보기 재생 미확인';
    else detail=(video.agentStandaloneLocked||video.matchStatus==='standalone')?'단독 영상':relation?.relation==='upload'?'업로드 영상':relation?.relation==='broadcast_edit'?'방송 편집본':relation?.relation==='broadcast_replay'?'방송 다시보기':fallbackKind;
  }
  else if(item.kind==='record'){
    const visual=visualFor(item);
    article.classList.add('archive-result-record');
    const linked=item.videos||[];
    const chzzkLinked=linked.filter(v=>v.platform==='chzzk').slice().sort((a,b)=>(Number(b.durationSeconds)||0)-(Number(a.durationSeconds)||0));
    const ytReplayLinked=linked.filter(v=>v.relations.some(relation=>relation.date===item.date&&relation.relation==='broadcast_replay')).slice().sort((a,b)=>(Number(b.durationSeconds)||0)-(Number(a.durationSeconds)||0));
    replay=chzzkLinked[0]||ytReplayLinked[0]||null;
    heading=visual.displayName||(!isPlaceholderRecordTitle(item.title)&&item.title)||(!isPlaceholderRecordTitle(item.curation?.displayTitle)&&item.curation?.displayTitle)||(item.changes||[]).map(c=>c?.title?.trim()).find(t=>t&&!isPlaceholderRecordTitle(t))||replay?.title||visual.label;
    const ytReplayThumb=linked.find(video=>video.platform==='youtube'&&video.thumbnailUrl&&isDedicatedReplayVideo(video)&&video.relations.some(relation=>relation.date===item.date&&relation.relation==='broadcast_replay'))?.thumbnailUrl||
      exactRecordReplays(item,Object.values(videos)).find(video=>video.platform==='youtube'&&isDedicatedReplayVideo(video))?.thumbnailUrl;
    const chzzkThumb=chzzkLinked.find(video=>video.thumbnailUrl)?.thumbnailUrl||
      exactRecordReplays(item,Object.values(videos)).find(video=>video.platform==='chzzk')?.thumbnailUrl;
    const primaryReplayThumb=ytReplayThumb||chzzkThumb||replay?.thumbnailUrl;
    const secondaryReplayThumb=(ytReplayThumb&&chzzkThumb)?chzzkThumb:replay?.thumbnailUrl;
    const primaryArt=archiveRecordArtwork(item,primaryReplayThumb,visual);
    const fallbackArt=secondaryReplayThumb?archiveRecordArtwork(item,secondaryReplayThumb,visual):null;
    thumbnail(media,primaryArt,fallbackArt!==primaryArt?fallbackArt:null);
    if(replay?.durationSeconds!=null)media.append(make('span','archive-result-duration',durationLabel(replay.durationSeconds)));
    platform='record';
    detail=visual.label;
    for(const video of linked)remember(video);
  }
  else{heading=item.summary.title;url=item.summary.url;platform='summary';
    const symbol=make('img','archive-cva-symbol');
    symbol.src='./assets/cva-color.svg';symbol.alt='';
    const stamp=make('span','summary-result-mark','CVA');
    stamp.prepend(symbol);
    media.append(stamp);detail='';}
  const meta=make('p','archive-result-meta');meta.append(platformBadge(platform,platform==='record'?'방송':null),document.createTextNode(' · '+(item.date?item.date.replaceAll('-','.'): '날짜 확인 전')+(item.kind==='record'?' · '+recordStartLabel(item,' 시작'):'')));
  if(item.kind==='record'&&item.curation?.isKey)meta.append(make('span','archive-key-badge','DAYLINE 추천'));
  const headingNode=make('h3','',heading);headingNode.title=heading;
  const excerpt=make('p','archive-result-content');
  const headingAt=appliedQuery?heading.toLocaleLowerCase('ko').indexOf(appliedQuery.toLocaleLowerCase('ko')):-1;
  if(headingAt>=0)headingNode.replaceChildren(document.createTextNode(heading.slice(0,headingAt)),make('mark','',heading.slice(headingAt,headingAt+appliedQuery.length)),document.createTextNode(heading.slice(headingAt+appliedQuery.length)));
  if(item.kind==='record'&&headingAt>=0){excerpt.append(make('span','archive-match-source','방송 제목 일치'),document.createTextNode(detail));}
  else if(item.kind==='video' && headingAt>=0 && item.match?.matchedField!=='searchText')excerpt.textContent=detail;
  else if(item.match&&appliedQuery){
    const text=item.match.source==='summary'?item.match.text.replace(/(^|\s)#{1,6}\s+/g,'$1'):item.match.text,at=text.toLocaleLowerCase('ko').indexOf(appliedQuery.toLocaleLowerCase('ko'));
    const videoMatchLabel=item.match.matchedField==='searchText'?'영상 설명·정보':'영상 제목';
    const source=make('span','archive-match-source',item.match.source==='summary'?'공개 요약':item.match.source==='video'?videoMatchLabel:'방송 내용');
    if(item.date&&item.clockKnown!==false&&item.match.source==='record'&&Number.isFinite(Date.parse(item.match.at))){
      const instant=new Date(item.match.at),date=kstDate(instant);
      const offsetDays=(Date.parse(date)-Date.parse(item.date))/86400000;
      const dayLabel=offsetDays===0?'':offsetDays===1?'다음날 ':date.slice(5).replace('-','/')+' ';
      const clock=make('time','',dayLabel+(item.startApproximate&&item.match.at===item.startAt?'약 ':'')+matchClock.format(instant));
      clock.dateTime=item.match.at;
      source.append(' · ',clock);
    }
    excerpt.append(source);
    if(at>=0)excerpt.append(document.createTextNode(text.slice(0,at)),make('mark','',text.slice(at,at+appliedQuery.length)),document.createTextNode(text.slice(at+appliedQuery.length)));
    else excerpt.append(document.createTextNode(text));
  }else excerpt.textContent=detail;
  if(item.kind==='record')withGlyph(meta.querySelector('.platform-badge'),'sound');
  if(!excerpt.children.length&&(!excerpt.textContent||excerpt.textContent===headingNode.textContent))excerpt.hidden=true;
  if(item.kind==='video' && excerpt.textContent==='업로드 영상'){
    meta.append(make('span','archive-upload-tag','업로드'));
    excerpt.hidden=true;
  }
  copy.append(meta,headingNode,excerpt);
  if(item.kind==='record'&&hasRecordRange(item)){
    const startMs=Date.parse(item.startAt),endMs=Date.parse(item.endAt);
    const totalSec=Number.isFinite(replay?.durationSeconds)&&replay.durationSeconds>60
      ? replay.durationSeconds
      : (Number.isFinite(startMs)&&Number.isFinite(endMs)&&endMs>startMs+60000?(endMs-startMs)/1000:null);
    const visibleChips=Array.isArray(item.inlineTimeline)?item.inlineTimeline.slice(0,4):[];
    const timeline=make('ul','archive-inline-timeline');
    timeline.setAttribute('aria-label','방송 구간 타임라인');
    const barPins=[];
    for(const chip of visibleChips){
      const li=make('li');
      const offsetSec=Number.isFinite(chip.startSeconds)?chip.startSeconds:(chip.at&&Number.isFinite(Date.parse(chip.at))&&Number.isFinite(startMs)?(Date.parse(chip.at)-startMs)/1000:null);
      if(chip.kind==='vodmatch_interval'&&chip.verifiedSeek){
        const span=make('span','inline-timeline-chip is-transition');
        const srcClock=formatClockSec(chip.sourceSeekSec??chip.startSeconds);
        const editClock=formatClockSec(chip.editSeekSec??chip.editStartSec);
        const timeText=[srcClock?`원본 ${srcClock}`:'',editClock?`편집본 ${editClock}`:''].filter(Boolean).join(' · ');
        if(timeText)span.append(make('span','inline-chip-time',timeText));
        if(chip.label)span.append(make('span','inline-chip-label',chip.label));
        li.append(span);
        if(totalSec&&offsetSec!=null&&offsetSec>=0&&offsetSec<=totalSec*1.1)barPins.push({offsetSec,endSeconds:chip.endSeconds,label:`${srcClock||''} ${chip.label||''}`.trim()});
      }else if(chip.verifiedSeek){
        const span=make('span','inline-timeline-chip is-transition');
        const clockText=formatClockSec(chip.startSeconds);
        if(clockText)span.append(make('span','inline-chip-time',clockText));
        span.append(make('span','inline-chip-label',chip.label));
        li.append(span);
        if(totalSec&&offsetSec!=null&&offsetSec>=0&&offsetSec<=totalSec*1.1)barPins.push({offsetSec,endSeconds:chip.endSeconds,label:`${clockText} ${chip.label}`.trim()});
      }else if(chip.label&&chip.label!=='콘텐츠 전환 감지'){
        const span=make('span','inline-timeline-chip is-transition');
        let clockStr='';
        if(chip.at&&Number.isFinite(Date.parse(chip.at))){
          clockStr=(item.startApproximate&&chip.at===item.startAt?'약 ':'')+matchClock.format(new Date(chip.at));
          const clock=make('time','inline-chip-time',`${clockStr} 전환 관측`);
          clock.dateTime=chip.at;
          span.append(clock);
        }
        span.append(make('span','inline-chip-label',chip.label));
        li.append(span);
        if(totalSec&&offsetSec!=null&&offsetSec>=0&&offsetSec<=totalSec*1.1)barPins.push({offsetSec,label:`${clockStr?clockStr+' 전환 관측 · ':''}${chip.label}`});
      }else continue;
      timeline.append(li);
    }
    if(totalSec&&item.match?.source==='record'&&item.match.at&&Number.isFinite(Date.parse(item.match.at))&&Number.isFinite(startMs)){
      const matchOffsetSec=(Date.parse(item.match.at)-startMs)/1000;
      if(matchOffsetSec>=0&&matchOffsetSec<=totalSec*1.1){
        const already=barPins.some(p=>Math.abs(p.offsetSec-matchOffsetSec)<120);
        if(!already)barPins.push({offsetSec:matchOffsetSec,label:`검색 일치 ${matchClock.format(new Date(item.match.at))}`,isMatch:true});
      }
    }
    if(timeline.childElementCount||(totalSec&&barPins.length)){
      const cardTimeline=make('div','archive-card-timeline');
      if(totalSec&&barPins.length){
        const miniBar=make('div','broadcast-mini-bar');
        miniBar.setAttribute('aria-label','방송 내 구간 위치');
        const startEdge=make('span','mini-bar-edge',recordStartLabel(item));
        const track=make('div','mini-bar-track');
        for(const pin of barPins){
          const pct=Math.max(2,Math.min(98,(pin.offsetSec/totalSec)*100));
          if(Number.isFinite(pin.endSeconds)&&pin.endSeconds>pin.offsetSec){
            const endPct=Math.max(pct+1.5,Math.min(99,(pin.endSeconds/totalSec)*100));
            const spanBar=make('span','mini-bar-span');
            spanBar.style.left=pct.toFixed(1)+'%';
            spanBar.style.width=(endPct-pct).toFixed(1)+'%';
            track.append(spanBar);
          }
          const pinSpan=make('span','mini-bar-pin '+(pin.isMatch?'is-query-match':'is-transition'));
          pinSpan.style.left=pct.toFixed(1)+'%';
          pinSpan.title=pin.label;
          track.append(pinSpan);
        }
        const endClock=Number.isFinite(endMs)?item.endAt.slice(11,16):formatClockSec(totalSec);
        const overnight=Number.isFinite(endMs)&&item.endAt.slice(0,10)>item.startAt.slice(0,10);
        const endEdge=make('span','mini-bar-edge',(overnight?'다음 날 ':'')+endClock);
        miniBar.append(startEdge,track,endEdge);
        cardTimeline.append(miniBar);
      }
      if(timeline.childElementCount)cardTimeline.append(timeline);
      copy.append(cardTimeline);
    }
  }
  const footer=make('footer','archive-actions');
  const viewing=make('div','archive-watch-actions');
  const secondaryActions=make('div','archive-result-secondary-actions');
  const edits=make('div','archive-linked-edits');
  const summariesBox=make('div','archive-linked-summaries');
  function appendExplorers(navOpts){
    for(const [href,label,glyph,cls] of [
      [buildPeriodHref(navOpts),'기간 탐색','chart',' archive-period-card-link'],
      [buildTimelineHref(navOpts),'타임라인','pulse','']
    ]){
      const link=withGlyph(make('a','archive-result-secondary'+cls,label),glyph);
      link.target='_blank';link.rel='noopener';
      link.href=href;
      link.setAttribute('aria-label',label+(glyph==='chart'?'에서 보기':' 보기')+' · 새 탭');
      appendActionArrow(link,'↗');
      secondaryActions.append(link);
    }
  }
  const seenVideoUrls=new Set();
  let primaryVideoLabel='',fragDetails=null;
  if(item.kind==='video'){
    const v=item.video;
    article.dataset.videoKey=v.videoId||'';
    if(v.platform==='chzzk'&&v.videoId)article.dataset.broadcastKey='chzzk:'+v.videoId;
    if(requestedVideoRef&&v.videoId===requestedVideoRef){
      article.classList.add('is-timeline-target','search-selected-record');
    }
    const kindText=videoKindLabels.get(v.videoKind)||'등록 영상';
    if(url)primaryVideoLabel=kindText;
    if(!url&&detail&&detail!==kindText)secondaryActions.append(make('span','archive-result-secondary is-badge',kindText));
    const navOpts={
      ...appliedExplorerFilters(),
      broadcast:v.platform==='chzzk'?'chzzk:'+v.videoId:'',
      video:v.videoId||''
    };
    appendExplorers(navOpts);
  }
  if(item.kind==='record'){
    const linked=new Map();
    const recordVideoDurByUrl=new Map();
    for(const video of item.videos||[]){
      if(video?.url&&Number.isFinite(Number(video.durationSeconds)))recordVideoDurByUrl.set(video.url,Number(video.durationSeconds));
    }
    for(const link of item.links||[]){
      if(isUnavailableArchiveLink(link))continue;
      if(link.kind==='chzzk'||link.kind==='youtube'&&link.relation==='broadcast_replay')linked.set(link.url,{...link,durationSeconds:recordVideoDurByUrl.get(link.url)??videos[link.url]?.durationSeconds??null,kindLabel:link.kind==='youtube'?'YouTube 풀 다시보기':'치지직 다시보기'});
    }
    for(const video of item.videos||[]){
      if(isUnavailableChzzkReplay(video))continue;
      if(video.platform==='chzzk'||video.relations.some(relation=>relation.date===item.date&&relation.relation==='broadcast_replay'))linked.set(video.url,{kind:video.platform,url:video.url,label:video.title,durationSeconds:video.durationSeconds??null,kindLabel:video.platform==='youtube'?'YouTube 풀 다시보기':'치지직 다시보기'});
    }
    for(const replay of item.broadcastReplays||[])if(replay?.url)linked.set(replay.url,{kind:'youtube',url:replay.url,label:replay.title,durationSeconds:replay.durationSeconds??null,kindLabel:(replay.exactClockVerified||replay.relationScope!=='same_day_shared')?'YouTube 풀 다시보기':'YouTube 다시보기 · 같은 날'});
    const chzzkDurs=[...linked.values()].filter(l=>l.kind==='chzzk').map(l=>Number(l.durationSeconds)||0).filter(d=>d>0);
    const maxChzzkDur=chzzkDurs.length?Math.max(...chzzkDurs):0;
    const ordered=[...linked.values()].map(l=>({
      ...l,
      isFrag:Boolean(l.isRestartFragment)||(l.kind==='chzzk'&&isShortRestartFragmentVideo(l,maxChzzkDur))
    })).sort((a,b)=>
      ((a.isFrag?1:0)-(b.isFrag?1:0))||
      ((a.kind==='youtube'?0:1)-(b.kind==='youtube'?0:1))||
      ((Number(b.durationSeconds)||0)-(Number(a.durationSeconds)||0))
    );
    const fragmentLinks=[];
    for(const link of ordered){
      if(!link.url||seenVideoUrls.has(link.url))continue;
      const label=link.kindLabel||((link.kind==='youtube'?'YouTube 풀 ':'치지직 ')+'다시보기');
      if(url&&link.url===url){
        primaryVideoLabel=label;
        seenVideoUrls.add(link.url);
        continue;
      }
      seenVideoUrls.add(link.url);
      if(link.isFrag && ordered.some(o=>!o.isFrag)){
        fragmentLinks.push({...link,label});
        continue;
      }
      const watch=make('a','archive-result-secondary archive-replay');
      watch.href=link.url;
      watch.target='_blank';
      watch.rel='noopener noreferrer';
      watch.setAttribute('aria-label',label+' · 새 탭');
      watch.append(platformBadge(link.kind,label));
      appendActionArrow(watch,'↗');
      watch.title=link.label||label;
      viewing.append(watch);
    }
    if(fragmentLinks.length){
      fragDetails=make('details','archive-fragment-replays');
      const fragmentList=make('div','archive-fragment-list');
      fragDetails.append(make('summary','',`짧은 재시작 다시보기 ${fragmentLinks.length}편`));
      for(const link of fragmentLinks){
        const durTxt=durationLabel(link.durationSeconds);
        const fragLabel=durTxt?`${link.label} (${durTxt})`:link.label;
        const watch=make('a','archive-result-secondary archive-replay');
        watch.href=link.url;
        watch.target='_blank';
        watch.rel='noopener noreferrer';
        watch.setAttribute('aria-label',fragLabel+' · 새 탭');
        watch.append(platformBadge(link.kind,fragLabel));
        appendActionArrow(watch,'↗');
        watch.title=link.label||fragLabel;
        fragmentList.append(watch);
      }
      fragDetails.append(fragmentList);
    }
    const sortedEdits=(item.broadcastEdits||[]).filter(e=>e?.url&&!seenVideoUrls.has(e.url)).slice().sort((a,b)=>
      ((b.intervals?.length>0?1:0)-(a.intervals?.length>0?1:0)) ||
      ((a.relationScope==='multi_broadcast'||a.relationScope==='inferred_episode_multi'?1:0)-(b.relationScope==='multi_broadcast'||b.relationScope==='inferred_episode_multi'?1:0))
    );
    const buildEditAnchor=edit=>{
      const editLink=make('a','archive-result-secondary archive-result-edit');
      editLink.href=edit.url;editLink.target='_blank';editLink.rel='noopener noreferrer';
      editLink.setAttribute('aria-label',`${edit.title} · YouTube 편집본 (새 탭)`);
      editLink.append(platformBadge('youtube','YouTube 편집본'),make('span','archive-edit-title',edit.title));
      appendActionArrow(editLink,'↗');
      return editLink;
    };
    const uniqueEdits=[];
    for(const edit of sortedEdits){
      if(seenVideoUrls.has(edit.url))continue;
      seenVideoUrls.add(edit.url);
      uniqueEdits.push(edit);
    }
    const maxInlineEdits=2;
    for(const edit of uniqueEdits.slice(0,maxInlineEdits))edits.append(buildEditAnchor(edit));
    if(uniqueEdits.length>maxInlineEdits){
      const extraEdits=uniqueEdits.slice(maxInlineEdits);
      const expandEditsBtn=make('button','archive-result-secondary',`편집본 +${extraEdits.length}편 더보기`);
      expandEditsBtn.type='button';
      expandEditsBtn.onclick=()=>{
        const frag=document.createDocumentFragment();
        for(const edit of extraEdits)frag.append(buildEditAnchor(edit));
        expandEditsBtn.replaceWith(frag);
      };
      edits.append(expandEditsBtn);
    }
    for(const summary of item.summaries||[]){
      const anchor=make('a','archive-result-secondary','공개 요약');
      anchor.href=summary.url;
      appendActionArrow(anchor,'→');
      const mark=make('img','archive-summary-icon');
      mark.src='./assets/cva-color.svg';mark.alt='';
      anchor.prepend(mark);
      anchor.title=summary.title||'공개 요약';
      summariesBox.append(anchor);
    }
    const chzzkBestVid=(item.videos||[]).filter(v=>v.platform==='chzzk').slice().sort((a,b)=>(Number(b.durationSeconds)||0)-(Number(a.durationSeconds)||0))[0];
    const chzzkLink=chzzkBestVid||(item.links||[]).find(l=>l.kind==='chzzk'&&!l.isRestartFragment)||(item.links||[]).find(l=>l.kind==='chzzk');
    const vodId=chzzkLink?.videoId||(/^https:\/\/chzzk\.naver\.com\/video\/([1-9]\d*)$/.exec(chzzkLink?.url||'')?.[1]);
    const broadcastRef=vodId?'chzzk:'+vodId:item.key;
    const matchedVideoUrl=item.match?.source==='video'?item.match.sourceUrl:'';
    const matchedVidId=matchedVideoUrl?(/(?:[?&]v=|youtu\.be\/|\/video\/)([A-Za-z0-9_-]+)/.exec(matchedVideoUrl)?.[1]||''):'';
    article.dataset.broadcastKey=broadcastRef;
    if(item.key)article.dataset.recordKey=item.key;
    if((requestedBroadcastRef&&(broadcastRef===requestedBroadcastRef||item.key===requestedBroadcastRef))||(requestedVideoRef&&matchedVidId===requestedVideoRef)){
      article.classList.add('is-timeline-target','search-selected-record');
    }
    const navOpts={
      ...appliedExplorerFilters(),
      broadcast:broadcastRef,
      video:matchedVidId
    };
    appendExplorers(navOpts);
  }
  if(url){
    const label=item.kind==='summary'?'요약 보기':(primaryVideoLabel||'영상 보기');
    const watch=make('a','archive-result-primary archive-replay');
    if(item.kind==='video')watch.append(platformBadge(platform,label));
    else watch.append(label);
    watch.href=url;
    watch.target='_blank';
    watch.rel='noopener noreferrer';
    watch.setAttribute('aria-label',label+' · 새 탭');
    appendActionArrow(watch,'↗');
    viewing.append(watch);
  }
  if(item.date){
    const exact=item.kind==='record'&&Boolean(item.source&&(
      item.broadcastId&&item.broadcastStartAt || item.key?.startsWith('record:'+item.source+':')));
    const day=make('button','archive-result-day','해당 날짜 보기');
    day.classList.add(url?'archive-result-secondary':'archive-result-primary');
    withGlyph(day,'week');
    day.type='button';
    day.onclick=async()=>{
      const intent=++navigationIntent;
      const isCurrent=()=>intent===navigationIntent&&!search.hidden&&day.isConnected;
      let opened;
      day.disabled=true;
      try{
        opened=await openSearchDay(item,day,isCurrent,exact);
      }finally{day.disabled=false;}
      if(opened===false&&isCurrent()){
        error.textContent='날짜 정보를 불러오지 못했습니다. 다시 시도해 주세요.';
        day.focus({preventScroll:true});
      }
    };
    viewing.append(day);
  }
  // Preserve the original destinations and date opener. Only group their presentation.
  const firstWatch=viewing.querySelector('a');
  if(firstWatch){
    const play=withGlyph(make('a','archive-cover-play'),item.kind==='summary'?'archive':'video');
    play.href=firstWatch.href;play.target='_blank';play.rel='noopener noreferrer';
    play.tabIndex=-1;
    play.setAttribute('aria-label',heading+' · '+(item.kind==='summary'?'요약 보기':'영상 보기')+' · 새 탭');
    play.title=firstWatch.title||firstWatch.textContent;
    media.append(play);
  }
  for(const group of [viewing,summariesBox,secondaryActions])if(group.childElementCount)footer.append(group);
  if(fragDetails)footer.append(fragDetails);
  if(footer.childElementCount)copy.append(footer);
  if(edits.childElementCount)copy.append(edits);
  article.append(media,copy);
  return article;
}
async function runSearch(append=false,reuseApplied=false){
  if(!append&&!reuseApplied&&!form.reportValidity())return;
  controller?.abort();controller=new AbortController();const request=++searchRequest;
  if(!append){
    options.open=false;
    if(!reuseApplied){
      appliedPeriodMode=periodMode.value;
      appliedQuery=query.value.trim();appliedPeriod=searchPeriod(appliedPeriodMode,periodMode.value==='year'?year.value:periodMode.value==='range'?{from:from.value,to:to.value}:month.value);
      appliedPeriodLabel=periodLabelText(appliedPeriod);appliedScope.textContent=appliedPeriodLabel;
    }
    appliedCategory=currentCategoryValue();
    appliedActivity=selectedActivity;
    appliedVideoKind=selectedVideoKind;
    syncFilterResetVisibility();
    revisionNotice.hidden=true;
    for(const [value,button]of sortButtons){button.setAttribute('aria-pressed',String(value===appliedSort));button.lastElementChild.hidden=value!==appliedSort;}currentSort.textContent=sortShortText(appliedSort);displayToggle.setAttribute('aria-label','표시 옵션 더보기 · '+sortLabelText(appliedSort));
    syncExplorerLinks();
    shown=0;nextCursor=null;activeTimelineTarget=null;results.replaceChildren();title.textContent=appliedQuery?'‘'+appliedQuery+'’ 검색 결과':appliedCategory?categoryDisplayLabel(appliedCategory)+' 기록':'기록 찾기';
  }
  more.hidden=true;retry.hidden=true;error.textContent='';results.setAttribute('aria-busy','true');count.textContent=append?'결과를 더 불러오는 중…':'기록을 찾는 중…';
  try{
    const searchArgs={
      q:appliedQuery,kind:selected,...appliedPeriod,sort:appliedSort,view:'broadcast',
      category:appliedCategory,activity:appliedActivity,videoKind:appliedVideoKind,
      keyOnly,hasScenes,playableOnly,excludeShort,
      cursor:append?nextCursor:null,signal:controller.signal
    };
    const buildSearchCacheKey=(rev)=>JSON.stringify({
      rev,q:searchArgs.q,kind:searchArgs.kind,from:searchArgs.from,to:searchArgs.to,
      sort:searchArgs.sort,view:searchArgs.view,category:searchArgs.category,
      activity:searchArgs.activity,videoKind:searchArgs.videoKind,
      keyOnly:searchArgs.keyOnly,hasScenes:searchArgs.hasScenes,playableOnly:searchArgs.playableOnly,excludeShort:searchArgs.excludeShort,
      cursor:searchArgs.cursor
    });
    const prevRev=latestCorpusRevision;
    const hitKey=prevRev?buildSearchCacheKey(prevRev):'';
    const cachedPage=hitKey?searchPageCache.get(hitKey):null;
    if(cachedPage){searchPageCache.delete(hitKey);searchPageCache.set(hitKey,cachedPage);}
    const artworkBase = (document.querySelector('meta[name="dayline-base-path"]')?.getAttribute('content') || '').replace(/\/+$/, '');
    const [page]=await Promise.all([
      cachedPage?Promise.resolve(cachedPage):api.search(searchArgs),
      ...(selected==='video' || selected==='summary' ? [] : [loadPublishedGameArtwork({base:artworkBase})])
    ]);
    if(request!==searchRequest||search.hidden)return;
    if(page.corpusRevision){
      if(prevRev&&prevRev!==page.corpusRevision){
        searchPageCache.clear();
        if(append)revisionNotice.hidden=false;
      }
      latestCorpusRevision=page.corpusRevision;
      syncExplorerLinks();
    }
    if(!cachedPage&&page&&page.corpusRevision){
      const storeKey=buildSearchCacheKey(page.corpusRevision);
      if(searchPageCache.size>=MAX_SEARCH_CACHE)searchPageCache.delete(searchPageCache.keys().next().value);
      searchPageCache.set(storeKey,page);
    }
    if(Array.isArray(page.facets?.categories)&&page.facets.categories.length){
      const aliasMap=new Map(CATEGORY_ALIAS_GROUPS);
      const countMap=new Map(page.facets.categories.map(c=>[c.id,c.count]));
      const seen=new Set();
      const merged=[];
      for(const c of page.facets.categories){
        seen.add(c.id);
        const aliases=aliasMap.get(c.id)||[c.label];
        merged.push({value:c.id,label:c.label||categoryDisplayLabel(c.id),keywords:[c.id,...aliases].join(' ').toLowerCase(),meta:`${c.count}편`});
      }
      for(const [canonical,aliases]of CATEGORY_ALIAS_GROUPS){
        if(seen.has(canonical))continue;
        merged.push({value:canonical,label:categoryDisplayLabel(canonical),keywords:[canonical,...aliases].join(' ').toLowerCase(),meta:countMap.has(canonical)?`${countMap.get(canonical)}편`:''});
      }
      categoryFacetItems=merged;
      if(selectedCategory){
        const matchedCat=merged.find(i=>i.value===selectedCategory||i.value===canonicalCategory(selectedCategory));
        if(matchedCat)categoryCombo.setValue(matchedCat.value,matchedCat.label);
      }
      categoryCombo.refresh();
    }
    if(Array.isArray(page.facets?.activities)&&page.facets.activities.length){
      activityFacetItems=page.facets.activities.map(act=>({
        value:act.id,
        label:act.title,
        kind:act.kind||act.activityType||'event',
        keywords:`${act.title} ${ACTIVITY_KIND_LABELS[act.kind||act.activityType]||''}`.toLowerCase(),
        meta:[ACTIVITY_KIND_LABELS[act.kind||act.activityType],Number.isFinite(act.count)&&act.count>0?`${act.count}편`:''].filter(Boolean).join(' · ')
      }));
      if(selectedActivity){
        const matchedAct=activityFacetItems.find(i=>i.value===selectedActivity);
        if(matchedAct)activityCombo.setValue(matchedAct.value,matchedAct.label);
      }
      activityCombo.refresh();
    }
    syncFilterResetVisibility();
    for (const item of page.items) {
      if (item.kind === 'video' && item.video) remember(item.video);
      else if (item.kind === 'record') { for (const v of item.videos || []) remember(v); }
    }
    for(const item of page.items)results.append(resultCard(item));shown+=page.items.length;nextCursor=page.nextCursor;more.hidden=!nextCursor;count.textContent=shown+'개 표시'+(nextCursor?' · 더 많은 결과가 있어요':'');
    syncSearchUrl(true);
    if(!append){
      renderHitTimeline(page.facets?.matchedDates || []);
      if(shown) appear(results);
    }
    if(!shown){
      const bounded=Boolean(appliedPeriod.from||appliedPeriod.to);
      const empty=make('div','archive-search-empty');
      const track=make('button','chick-track');
      track.type='button';
      track.setAttribute('aria-label','병아리 달리기 일시 정지');
      track.setAttribute('aria-pressed','false');
      track.title='병아리 멈추기';
      track.append(make('span','chick-run'));
      track.onclick=()=>{
        const paused=track.getAttribute('aria-pressed')==='true';
        track.setAttribute('aria-pressed',String(!paused));
        track.title=paused?'병아리 멈추기':'병아리 다시 달리기';
      };
      empty.append(track,make('strong','',bounded?'이 기간에는 검색 결과가 없어요.':'검색 결과가 없습니다.'),
        make('p','','기간을 넓히거나 필터·검색어를 바꿔 보세요.'));
      if(bounded){
        const expand=make('button','archive-expand-search','전체 기간에서 다시 검색');
        expand.type='button';
        expand.onclick=()=>{query.value=appliedQuery;clear.hidden=!query.value;clearPinnedTimeline();periodMode.value='all';periodChanged();void runSearch();};
        empty.append(expand);
      }
      results.append(empty);
    }
    if(pendingBroadcastLocate&&(requestedBroadcastRef||requestedVideoRef)){
      const matchEl=[...results.querySelectorAll('.archive-result')].find(n=>(requestedBroadcastRef&&(n.dataset.broadcastKey===requestedBroadcastRef||n.dataset.recordKey===requestedBroadcastRef))||(requestedVideoRef&&n.dataset.videoKey===requestedVideoRef));
      if(matchEl){
        pendingBroadcastLocate=false;
        autoPageBudget=0;
        if(activeTimelineTarget&&activeTimelineTarget!==matchEl)activeTimelineTarget.classList.remove('is-timeline-target');
        activeTimelineTarget=matchEl;
        matchEl.classList.add('is-timeline-target','search-selected-record');
        matchEl.scrollIntoView({behavior:motionReduced()?'instant':'smooth',block:'center'});
      }else if(nextCursor&&autoPageBudget>0){
        autoPageBudget-=1;
        void runSearch(true);
      }else{
        pendingBroadcastLocate=false;
      }
    }
  }
  catch(failure){if(failure.name==='AbortError'||request!==searchRequest)return;count.textContent=shown?shown+'개 표시':'';error.textContent='기록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.';retry.hidden=false;}
  finally{if(request===searchRequest)results.setAttribute('aria-busy','false');}
}

const initParams=new URLSearchParams(location.search);
const hasSearchInit=initParams.get('view')==='search'||['q','kind','category','activity','videoKind','from','to','period','keyOnly','hasScenes','playableOnly','excludeShort','sort','broadcast','video'].some(k=>initParams.has(k));
if(hasSearchInit){
  const qVal=initParams.get('q')||'';
  if(qVal){query.value=qVal;clear.hidden=false;appliedQuery=qVal;}
  const catVal=canonicalCategory(initParams.get('category')||'');
  if(catVal){selectedCategory=catVal;categoryCombo.setValue(catVal,categoryDisplayLabel(catVal));}
  const actVal=initParams.get('activity')||'';
  if(actVal){selectedActivity=actVal;activityCombo.setValue(actVal,actVal);}
  const vkVal=initParams.get('videoKind')||'';
  if(vkVal){
    selectedVideoKind=vkVal;
    const vkLabel=videoKindLabels.get(vkVal)||vkVal;
    videoKindCombo.setValue(vkVal,vkLabel);
  }
  const kVal=initParams.get('kind');
  if(['all','record','video','summary'].includes(kVal)){
    selected=kVal;
    filters.querySelectorAll('button').forEach((btn,idx)=>btn.setAttribute('aria-pressed',String(['all','record','video','summary'][idx]===kVal)));
  }
  if(initParams.get('sort')==='oldest'||initParams.get('sort')==='date')appliedSort='oldest';
  if(initParams.get('keyOnly')==='1'){keyOnly=true;keyToggle.setAttribute('aria-pressed','true');}
  if(initParams.get('hasScenes')==='1'){hasScenes=true;scenesToggle.setAttribute('aria-pressed','true');}
  if(initParams.get('playableOnly')==='1'){playableOnly=true;playableToggle.setAttribute('aria-pressed','true');}
  if(initParams.get('excludeShort')==='0'){excludeShort=false;shortToggle.setAttribute('aria-pressed','false');}
  else{excludeShort=true;shortToggle.setAttribute('aria-pressed','true');}
  const pFrom=initParams.get('from'),pTo=initParams.get('to'),pMode=initParams.get('period');
  if(pMode==='all'){
    periodMode.value='all';periodChanged();
    appliedPeriodMode='all';appliedPeriod=searchPeriod(appliedPeriodMode);appliedPeriodLabel=periodLabelText(appliedPeriod);appliedScope.textContent=appliedPeriodLabel;
  }else if(/^\d{4}-\d{2}-\d{2}$/.test(pFrom||'')&&/^\d{4}-\d{2}-\d{2}$/.test(pTo||'')&&pFrom<=pTo){
    periodMode.value='range';from.value=pFrom;to.value=pTo;periodChanged();
    appliedPeriodMode='range';appliedPeriod=searchPeriod(appliedPeriodMode,{from:pFrom,to:pTo});appliedPeriodLabel=periodLabelText(appliedPeriod);appliedScope.textContent=appliedPeriodLabel;
  }
  const bVal=initParams.get('broadcast')||'', vVal=initParams.get('video')||'';
  if(bVal||vVal){requestedBroadcastRef=bVal;requestedVideoRef=vVal;pendingBroadcastLocate=true;autoPageBudget=3;}
  syncFilterResetVisibility();
  showSearch(false);
  void runSearch(false,true);
}
if(typeof window!=='undefined'&&'caches'in window&&navigator.connection?.saveData!==true&&!periodSnapshot?.length&&!document.body?.classList?.contains('cafe')&&document.documentElement?.dataset?.widget!=='1'&&(document.querySelector('meta[name="dayline-data-mode"]')?.getAttribute('content')||'').trim()!=='static-json'){
  const warmPeriodCache=async()=>{
    try{
      const cache=await caches.open('dayline-client-v4');
      const warmUrl=new URL('./api/period?months=12',import.meta.url).href;
      const existing=await cache.match(warmUrl);
      if(existing){
        try{
          const exJson=await existing.json();
          if(exJson&&exJson._pv===12)return;
        }catch{}
      }
      const res=await fetch(warmUrl,{credentials:'same-origin'});
      if(!res.ok)return;
      const text=await res.text();
      if(!text)return;
      const rev=res.headers.get('X-Corpus-Revision')||'';
      const etag=res.headers.get('ETag')||'';
      await cache.put(warmUrl,new Response(text,{status:200,headers:{'Content-Type':'application/json','X-Dayline-Stored-At':String(Date.now()),...(rev?{'X-Corpus-Revision':rev}:{}),...(etag?{'X-Dayline-ETag':etag}:{})}}));
    }catch{}
  };
  const scheduleWarm=()=>setTimeout(()=>{
    if('requestIdleCallback'in window)requestIdleCallback(()=>{void warmPeriodCache();},{timeout:3000});
    else void warmPeriodCache();
  },1800);
  if(document.readyState==='complete')scheduleWarm();
  else window.addEventListener('load',scheduleWarm,{once:true});
}

}

export function decorateDayPanel(panel,{date,records,links,events,contents}){
const header=panel.querySelector('.dialog-heading'),h2=header.querySelector('h2'),copy=make('div','archive-day-heading-copy');
const allLinks=[...links,...records.flatMap(r=>r.links||[])],mediaCount=new Set(allLinks.filter(l=>l.kind==='youtube'||l.kind==='chzzk').map(l=>l.url)).size;
const counts=[records.length?'방송 '+records.length+'회':null,mediaCount?'영상 '+mediaCount+'개':null].filter(Boolean).join(' · ');
copy.append(h2);if(counts)copy.append(make('p','archive-day-count',counts));header.prepend(copy);
const content=panel.querySelector('.day-panel-content');
content.querySelectorAll('.record-card').forEach((card,index)=>decorateRecordCard(card,records[index],{index,count:records.length}));
const dateSummaries=content.querySelector(':scope > .day-summary-links');if(dateSummaries){const groupedUrls=new Set(records.flatMap(summariesForRecord).map(summary=>summary.url));dateSummaries.querySelectorAll('a').forEach(anchor=>{if(groupedUrls.has(anchor.href))anchor.remove();});if(!dateSummaries.querySelector('a'))dateSummaries.remove();}
}

export function decorateRecordCard(card,record,{index=0,count=1,expanded=true}={}){
card.classList.add('archive-record-card');
const body=card.querySelector('.record-card-body'),session=make('div','archive-session-heading');if(count>1){session.append(make('span','','방송 '+(index+1)));body.prepend(session);}let title=body.querySelector('.record-content-title');
const heading=make(expanded?'h3':'h4','record-content-title',title.textContent);title.replaceWith(heading);title=heading;
const time=body.querySelector('.record-time');
if(!hasRecordRange(record)){
  time.textContent=recordStartLabel(record);
}else{
const minutes=Math.floor((Date.parse(record.endAt)-Date.parse(record.startAt))/60000);
const clock=make('div','archive-broadcast-clock'),range=make('div','archive-clock-range');
for(const [endpoint,stamp] of [['시작',record.startAt],['종료',record.endAt]]){
  const point=make('span','archive-clock-point'),value=make('span','archive-clock-value'),mark=make('time','',endpoint==='시작'?recordStartLabel(record):stamp.slice(11,16));mark.dateTime=stamp;
  if(endpoint==='종료'&&stamp.slice(0,10)!==record.startAt.slice(0,10)){const days=Math.round((Date.parse(stamp.slice(0,10))-Date.parse(record.startAt.slice(0,10)))/86400000);value.append(make('span','archive-clock-day',days===1?'다음날':stamp.slice(5,10).replace('-','/')));}
  value.append(mark);point.append(value);range.append(point);if(endpoint==='시작'){const arrow=make('span','archive-clock-arrow','–');arrow.setAttribute('aria-hidden','true');range.append(arrow);}
}
clock.append(range);if(Number.isFinite(minutes)&&minutes>=0)clock.append(make('span','archive-session-duration','총 '+(minutes>=60?Math.floor(minutes/60)+'시간 ':'')+(minutes%60)+'분'));time.replaceWith(clock);
}
body.querySelector('.content-label')?.remove();
const ownSummaries=summariesForRecord(record);if(ownSummaries.length){
  body.append(summaryGroup(ownSummaries));
  linkSummary(card,replayFor(record));
}
}
