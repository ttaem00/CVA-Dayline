import {archiveVideoLink,calendarVideoRelations,createArchiveClient,durationLabel,parseYoutubeVideoId,videoKey,searchPeriod,thumbnailSource} from './archive-client.js';
import {CATEGORY_ALIAS_GROUPS,canonicalCategory,categoryDisplayLabel} from './category-aliases.js';
import {recordContents,recordHistoryFor,recordSegmentVisual,usesGenericGameArtwork,visualFor} from './content.js';
import {kstDate} from './plan-view.js';
const make=(tag,className='',text='')=>{const n=document.createElement(tag);n.className=className;if(text)n.textContent=text;return n;};
const api=createArchiveClient(),videos=Object.create(null),summaries=new Map(),months=new Map();
const matchClock=new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
let openCalendarDate,openSearchDay,navigationIntent=0,showCalendar,metadataStatus;
// The archive's rolling default is not an explicit explorer filter.
export function explorerPeriod(mode, period) {
  if (mode === 'recent' || mode === 'all') return {months:'12'};
  return {from:period.from, to:period.to, month:mode === 'month' ? period.from.slice(0,7) : ''};
}
export function registerCalendarDateOpener(opener){openCalendarDate=opener;}
export function registerSearchDayOpener(opener){openSearchDay=opener;}
export function cancelCalendarDateOpening(){++navigationIntent;}
export async function requestCalendarDate(date){const intent=showCalendar();return openCalendarDate?.(date,()=>navigationIntent===intent);}
function remember(video){videos[video.url]={...video,start:video.broadcastStartAt,thumbnail:video.thumbnailUrl,duration:durationLabel(video.durationSeconds)};}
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
  image.src = activeDisplay;
  media.append(image);
}
function findChzzkReplayThumbnailFor({ startAt = null, date = '' } = {}, extraCandidates = []) {
  const pool = [...Object.values(videos), ...(date ? (months.get(date.slice(0, 7))?.videos || []) : []), ...extraCandidates];
  const chzzkVideos = pool.filter(v => v && v.platform === 'chzzk' && v.thumbnailUrl);
  if (!chzzkVideos.length) return null;
  const targetStart = startAt ? Date.parse(startAt) : NaN;
  if (Number.isFinite(targetStart)) {
    const exact = chzzkVideos.find(v => Number.isFinite(Date.parse(v.broadcastStartAt || '')) && Date.parse(v.broadcastStartAt) === targetStart);
    if (exact) return exact.thumbnailUrl;
  }
  if (date) {
    const dayMatches = [...new Map(
      chzzkVideos
        .filter(v => calendarVideoRelations(v).some(r => r.date === date && r.relation === 'broadcast_replay' && !isMismatchedChzzkReplayDate(v, r.date)))
        .map(v => [v.url || v.thumbnailUrl, v])
    ).values()];
    if (dayMatches.length === 1) return dayMatches[0].thumbnailUrl;
  }
  return null;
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
function findYoutubeReplayThumbnailFor({ startAt = null, date = '' } = {}, extraCandidates = []) {
  const pool = [...Object.values(videos), ...(date ? (months.get(date.slice(0, 7))?.videos || []) : []), ...extraCandidates];
  const ytVideos = pool.filter(v => v && v.platform === 'youtube' && v.thumbnailUrl && isDedicatedReplayVideo(v));
  if (!ytVideos.length) return null;
  const targetStart = startAt ? Date.parse(startAt) : NaN;
  if (Number.isFinite(targetStart)) {
    const exact = ytVideos.find(v => Number.isFinite(Date.parse(v.broadcastStartAt || v.start || '')) && Date.parse(v.broadcastStartAt || v.start) === targetStart);
    if (exact) return exact.thumbnailUrl;
  }
  if (date) {
    const replay = ytVideos.find(v => calendarVideoRelations(v).some(r => r.date === date && r.relation === 'broadcast_replay'));
    if (replay) return replay.thumbnailUrl;
  }
  return null;
}
export function enhanceVideoLink(anchor,link){
  let meta=videos[link.url];
  if(!meta&&link.kind==='youtube'){
    const key=videoKey(link);if(!key)return;
    meta={platform:'youtube',title:link.label||anchor.querySelector('.related-link-title').textContent,
      thumbnail:'https://i.ytimg.com/vi/'+key.slice('youtube:'.length)+'/hqdefault.jpg',publishedOn:link.publishedOn};
  }
  if(!meta)return;
  const linkDate = link.date || (meta.start && Number.isFinite(Date.parse(meta.start)) ? kstDate(new Date(meta.start)) : '');
  const visualFallback = (meta.platform === 'chzzk' && !meta.thumbnail)
    ? (visualFor({ category: meta.category || '', title: meta.title || anchor.querySelector('.related-link-title')?.textContent || link.label || '' })?.image || null)
    : null;
  const preferredThumb = (meta.platform === 'youtube' && link.relation === 'broadcast_replay')
    ? (findChzzkReplayThumbnailFor({ startAt: meta.start, date: linkDate }) || meta.thumbnail)
    : (meta.platform === 'chzzk' && !meta.thumbnail)
      ? (findYoutubeReplayThumbnailFor({ startAt: meta.start, date: linkDate }) || visualFallback)
      : meta.thumbnail;
  const fallbackThumb = preferredThumb !== meta.thumbnail
    ? (meta.thumbnail || visualFallback)
    : visualFallback;
  anchor.classList.add('enhanced-video');const media=make('span','related-link-media');thumbnail(media,preferredThumb,fallbackThumb);if(meta.duration){const duration=make('span','related-link-duration',meta.duration);duration.setAttribute('aria-label','영상 길이 '+meta.duration);media.append(duration);}anchor.querySelector('.related-link-icon')?.replaceWith(media);anchor.querySelector('.related-link-title').textContent=meta.title;const source=anchor.querySelector('.related-link-source');source.replaceChildren(platformBadge(meta.platform,meta.platform==='chzzk' && meta.playbackStatus!=='restricted'?'치지직 · 다시보기':videoSource(link)+(link.publishedOn && ['broadcast_edit','broadcast_replay'].includes(link.relation)?' · 당일 업로드':'')));anchor.setAttribute('aria-label',meta.title+' · '+(meta.platform==='youtube'?'YouTube':'치지직')+' · 새 탭');
}
function recordStartMsSet(record) {
  const out = new Set();
  if (!record || typeof record !== 'object') return out;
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
  const key=link=>(videoKey(link)||link.url)+'|'+(link.relation||'');
  const consumed=new Set();
  const groupedRecords=records.map(record=>{
    const startSet=recordStartMsSet(record);
    const fragSet=new Set(Array.isArray(record.fragmentStartMsList)?record.fragmentStartMsList.filter(Number.isFinite):[]);
    const own=links.filter(link=>link.relation!=='upload' && videos[link.url]?.start &&
      startSet.has(Date.parse(videos[link.url].start)));
    // Older workspaces may contain an untyped copy of the same day's verified replay.
    const direct=(record.links||[]).map(link=>{
      if(link.relation || link.kind!=='youtube' || record.source!=='youtube_replay' ||
         record.standaloneOffStream || videos[link.url]?.matchStatus==='held' ||
         videoKey(link)!=='youtube:'+record.id)return link;
      return links.find(item=>item.url===link.url && item.relation==='broadcast_replay') || link;
    });
    const grouped=[...new Map([...direct,...own].map(link=>[key(link),link])).values()];
    for(const link of grouped)consumed.add(key(link));
    const chzzkDurs=grouped.filter(l=>l.kind==='chzzk').map(l=>Number(videos[l.url]?.durationSeconds)||0).filter(d=>d>0);
    const maxChzzkDur=chzzkDurs.length?Math.max(...chzzkDurs):0;
    const tagged=grouped.map(link=>{
      if(link.kind!=='chzzk')return link;
      const vid=videos[link.url];
      const vStart=vid?.start?Date.parse(vid.start):NaN;
      const isFrag=Boolean(link.isRestartFragment)||(Number.isFinite(vStart)&&fragSet.has(vStart))||isShortRestartFragmentVideo(vid,maxChzzkDur);
      return isFrag?{...link,isRestartFragment:true}:link;
    });
    const replay=link=>link.kind==='youtube' && link.relation==='broadcast_replay';
    tagged.sort((a,b)=>
      ((a.isRestartFragment?1:0)-(b.isRestartFragment?1:0))||
      (Number(replay(b))-Number(replay(a)))||
      ((Number(videos[b.url]?.durationSeconds)||0)-(Number(videos[a.url]?.durationSeconds)||0))
    );
    return {...record,links:tagged};
  });
  return {records:groupedRecords,links:links.filter(link=>!consumed.has(key(link)))};
}
export async function loadCalendarArchive(month,schedule,records){
  let pending=months.get(month);
  try{
    if(!pending||Date.now()-pending.at>=60000){
      const refresh={at:Date.now(),videos:pending?.videos||[]};
      refresh.task=(api.calendarMonth ? api.calendarMonth(month) : api.month(month)).then(items=>{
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
function shortsEnabledInPack(){
  return Boolean(globalThis.DAYLINE_CHANNEL_PACK?.streamer?.includeShorts);
}
export function calendarArchiveLinks(existing,month){
  const includeShorts=shortsEnabledInPack();
  const isExcludedShort=item=>!includeShorts&&(item?.videoKind==='youtube_short'||item?.isShort||/\/shorts\//i.test(String(item?.url||'')));
  const output=Object.fromEntries(Object.entries(existing).map(([date,links])=>[
    date,
    links.filter(link => !isExcludedShort(link) && !(link.kind === 'chzzk' && (
      (videos[link.url] && isMismatchedChzzkReplayDate(videos[link.url], date))
      || ((link.broadcastStartAt || link.archiveBroadcastStartAt) && isMismatchedChzzkReplayDate({ platform: 'chzzk', broadcastStartAt: link.broadcastStartAt || link.archiveBroadcastStartAt }, date))
    )))
  ]));
  for(const video of months.get(month)?.videos||[]){
    if(isExcludedShort(video))continue;
    // Keep a dated but unpaired replay visible without assigning it to a broadcast.
    if(video.videoKind==='youtube_full_replay' && youtubeChannel(video)==='다시보기' &&
       ['unmatched','unverified_candidate'].includes(video.matchStatus) &&
       !video.relations.some(r=>r.relation==='broadcast_replay')){
      const match=/^\s*[【[(]?\s*(20\d\d)[.\/-](\d{1,2})[.\/-](\d{1,2})(?=\s|[\]】)])/u.exec(video.title);
      if(match){
        const date=match[1]+'-'+match[2].padStart(2,'0')+'-'+match[3].padStart(2,'0');
        if(date.startsWith(month+'-') && date<video.publishedOn){
          (output[date]||=[]).push(archiveVideoLink(video,{relation:'replay_hint'}));
        }
      }
    }
    for(const relation of calendarVideoRelations(video)){
      if(!relation.date.startsWith(month))continue;
      if(relation.relation==='broadcast_replay' && isMismatchedChzzkReplayDate(video, relation.date))continue;
      const links=output[relation.date]||=[];
      const link=archiveVideoLink(video,relation);
      if(relation.relation==='broadcast_replay' && video.broadcastStartAt){
        link.archiveBroadcastStartAt=video.broadcastStartAt;
      }
      const linkKey=videoKey(link)||link.url;
      const index=links.findIndex(item=>(videoKey(item)||item.url)===linkKey && (item.relation||'')===(link.relation||''));
      if(index<0)links.push(link);else links[index]={...links[index],...link};
    }
  }
  if(packagedArchive()){
    for(const [date,links] of Object.entries(output)){
      const keyOf=item=>videoKey(item)||item.url;
      const matched=new Set(links.filter(item=>item.kind==='youtube' &&
        (item.relation==='broadcast_edit'||item.relation==='broadcast_replay')).map(keyOf));
      if(!matched.size)continue;
      const sameDay=new Set(links.filter(item=>item.kind==='youtube' && item.relation==='upload' &&
        item.publishedOn===date && matched.has(keyOf(item))).map(keyOf));
      if(!sameDay.size)continue;
      output[date]=links.filter(item=>!sameDay.has(keyOf(item))||item.relation!=='upload')
        .map(item=>sameDay.has(keyOf(item))?{...item,publishedOn:date}:item);
    }
  }
  return output;
}
// A channel identifies the publisher. Shorts and replays can be on either channel.
export function youtubeChannel(video,streamer=globalThis.DAYLINE_CHANNEL_PACK?.streamer){
  if(video.channelId && video.channelId===streamer?.youtubeVodChannelId)return '다시보기';
  if(video.channelId && video.channelId===streamer?.youtubeChannelId)return '본채널';
  return '';
}
function packagedArchive() {
  const mode=globalThis.document?.querySelector?.('meta[name="dayline-data-mode"]')?.content;
  return mode==='local-api' || mode==='static-json';
}
export function videoSource(link,packaged=packagedArchive()){
  if(link.kind==='chzzk')return videos[link.url]?.playbackStatus==='restricted' ? '치지직 · 재생 제한' : '치지직';
  if(link.kind==='cafe')return '네이버 카페';
  const channel=youtubeChannel(videos[link.url] || link);
  const publisher=channel ? 'YouTube '+channel+(channel==='다시보기'?' 채널':'') : 'YouTube';
  const estimated=packaged && ['broadcast_edit','broadcast_replay'].includes(link.relation) && (link.matchStatus || videos[link.url]?.matchStatus)==='inferred';
  return publisher+(estimated?' · 원방송 추정':'');
}

export function archiveUploadPreview(date,links=[]){
  // calendarArchiveLinks already joined this month's uploads. Read only this date.
  const uploads=new Map();
  for(const link of links){
    if(link.kind!=='youtube')continue;
    const isUpload=link.relation==='upload'||(['broadcast_edit','broadcast_replay'].includes(link.relation)&&link.publishedOn===date);
    if(!isUpload)continue;
    const id=videoKey(link)?.slice('youtube:'.length);
    if(!id||uploads.has(id))continue;
    const video=videos[link.url] || link;
    if(video.publishedOn && video.publishedOn!==date)continue;
    uploads.set(id,{channel:youtubeChannel(video),publishedAt:video.publishedAt||'',
      videoKind:video.videoKind||link.videoKind||'',
      image:video.thumbnailUrl||'https://i.ytimg.com/vi/'+id+'/hqdefault.jpg',
      title:video.title||link.label||'유튜브 업로드'});
  }
  if(!uploads.size)return null;
  const list=[...uploads.values()].sort((a,b)=>Number(b.channel==='본채널')-Number(a.channel==='본채널')||
    b.publishedAt.localeCompare(a.publishedAt));
  const counts=new Map();
  for(const item of list){
    const name=item.channel||'업로드';
    counts.set(name,(counts.get(name)||0)+1);
  }
  const sources=[...counts].map(([label,count])=>({label,count}));
  const summary=sources.map(s=>s.label+' '+s.count+'개').join(' · ');
  return {...list[0],sources,summary};
}
export function archiveRecordThumbnail(records, category, candidates, key = 'game') {
  for (const record of records) {
    if (!recordContents(record).some(item => item.key === key && (key !== 'game' || item.category === category))) continue;
    const available = candidates ?? months.get(record.date.slice(0,7))?.videos ?? [];
    for (const link of record.links || []) {
      if (!(link.kind === 'youtube' && link.relation === 'broadcast_replay')) continue;
      const linkedVid = videos[link.url] || available.find(video => video.url === link.url);
      if (linkedVid && !isDedicatedReplayVideo(linkedVid)) continue;
      const source = linkedVid?.thumbnailUrl;
      if (source) return thumbnailSource(source);
    }
    const startSet = recordStartMsSet(record);
    const matches = available.filter(video => video.thumbnailUrl && startSet.has(Date.parse(video.broadcastStartAt)) &&
      (video.relations || []).some(relation => relation.date === record.date && relation.relation === 'broadcast_replay'))
      .sort((a, b) => (Number(b.durationSeconds) || 0) - (Number(a.durationSeconds) || 0));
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
    const video=ytReplays.find(v=>chzzkStarts.has(Date.parse(v.broadcastStartAt)))||ytReplays[0]||chzzkThumbs[0]||sortedMatches.find(v=>v.thumbnailUrl)||sortedMatches[0];
    const relation=calendarVideoRelations(video).find(item=>item.date===date && !(item.relation==='broadcast_replay' && isMismatchedChzzkReplayDate(video, item.date))) || calendarVideoRelations(video)[0] || { relation: 'broadcast_replay' };
    const image=(video.platform==='chzzk'&&relation.relation==='broadcast_replay')
      ? (findYoutubeReplayThumbnailFor({startAt:video.broadcastStartAt,date},matches)||video.thumbnailUrl)
      : (video.thumbnailUrl || findYoutubeReplayThumbnailFor({startAt:video.broadcastStartAt,date},matches) || findChzzkReplayThumbnailFor({startAt:video.broadcastStartAt,date},matches));
    return {title:video.title,image,label:relation.relation==='upload'?'영상 업로드':'방송 영상',count:matches.length};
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
// An abandoned date range must not silently narrow the next search.
const periodFields=[periodMode,year,month,from,to];
const periodValues=()=>periodFields.map(field=>field.value);
let committedPeriod=periodValues();
function discardPeriodDraft(){
  periodFields.forEach((field,i)=>{field.value=committedPeriod[i];});
  periodChanged();
}
function cancelPeriodEdit(){
  if(!options.open)return;
  options.open=false;
  discardPeriodDraft();
}
toggle.addEventListener('click',()=>{if(options.open)discardPeriodDraft();});
options.ontoggle=()=>{
  toggle.setAttribute('aria-expanded',String(options.open));
  fitOptions(options,optionPanel);
};
const optionPanel=make('div','archive-options-panel'),apply=make('button','archive-options-apply','적용하고 검색');optionPanel.id='archive-options-panel';apply.type='submit';
const sorting=make('div','archive-sort-choices'),sortButtons=new Map();sorting.setAttribute('role','group');sorting.setAttribute('aria-label','검색 결과 정렬');
for(const [value,text]of [['newest','최근 날짜순'],['oldest','오래된 날짜순']]){const button=make('button','archive-sort-choice'),check=make('span','','✓');button.type='button';check.setAttribute('aria-hidden','true');check.hidden=value!=='newest';button.append(make('span','',text),check);button.setAttribute('aria-pressed',String(value==='newest'));button.onclick=()=>{appliedSort=value;displayOptions.open=false;void runSearch(false,true);displayToggle.focus();};sorting.append(button);sortButtons.set(value,button);}
period.append(periodLabel,periodMode,yearLabel,monthLabel,range);optionPanel.append(make('strong','','검색 옵션'),period,apply);options.append(optionPanel);
function periodLabelText(period){return periodMode.value==='recent'?'최근 3개월 · '+period.from.replaceAll('-','.')+' – '+period.to.replaceAll('-','.'):periodMode.value==='year'?Number(year.value)+'년':periodMode.value==='month'?month.value.replace('-','년 ')+'월':periodMode.value==='range'?period.from.replaceAll('-','.')+' – '+period.to.replaceAll('-','.'):'전체 기간';}
const initParams=new URLSearchParams(location.search);
const dataMode=document.querySelector('meta[name="dayline-data-mode"]')?.content;
const inWorkspace=dataMode==='local-api';
const packagedViewer=inWorkspace||dataMode==='static-json';
const archiveWindow=globalThis.DaylineDataSource?.calendarWindow?.(location.search);
function resetSearchPeriod(){
  periodMode.value=archiveWindow?'range':'recent';
  if(archiveWindow){from.value=archiveWindow.from;to.value=archiveWindow.to;}
  periodChanged();
}
if(archiveWindow){
  resetSearchPeriod();
  committedPeriod=periodValues();
}
let appliedPeriodMode=archiveWindow?'range':'recent';
const initialPeriod=archiveWindow||searchPeriod(appliedPeriodMode);
const sortLabelText=value=>value==='oldest'?'오래된 날짜순':'최근 날짜순';
const sortShortText=value=>value==='oldest'?'오래된순':'최근순';
const appliedScope=make('p','archive-applied-period',periodLabelText(initialPeriod));appliedScope.hidden=true;appliedScope.setAttribute('aria-label','적용된 검색 기간');
function fitOptions(details,panel){if(details.open)panel.style.maxHeight=Math.max(0,Math.min(innerHeight*.65,innerHeight-panel.getBoundingClientRect().top-16))+'px';}
function periodChanged(){yearLabel.hidden=periodMode.value!=='year';monthLabel.hidden=periodMode.value!=='month';range.hidden=periodMode.value!=='range';for(const [field,hidden]of [[year,yearLabel.hidden],[month,monthLabel.hidden],[from,range.hidden],[to,range.hidden]]){field.disabled=hidden;field.required=!hidden;}to.setCustomValidity(!range.hidden&&from.value&&to.value&&from.value>to.value?'종료일은 시작일과 같거나 이후여야 합니다.':'');fitOptions(options,optionPanel);}
periodMode.onchange=year.onchange=month.onchange=from.onchange=to.onchange=periodChanged;
form.addEventListener('invalid',event=>{if(period.contains(event.target))options.open=true;},true);
document.addEventListener('click',event=>{if(!options.contains(event.target))cancelPeriodEdit();if(!displayOptions.contains(event.target))displayOptions.open=false;if(!categoryCombo.contains(event.target))categoryCombo.close();if(!activityCombo.contains(event.target))activityCombo.close();if(!videoKindCombo.contains(event.target))videoKindCombo.close();});
options.addEventListener('keydown',event=>{if(event.key==='Escape'){cancelPeriodEdit();toggle.focus();event.stopPropagation();}});
const search=make('section','archive-workspace');search.hidden=true;search.setAttribute('aria-labelledby','archive-results-title');
const head=make('header','archive-results-heading'),title=make('h1','','기록 찾기');title.id='archive-results-title';const count=make('p','archive-result-count');count.setAttribute('role','status');
const scopeRow=make('div','archive-period-row'),changePeriod=make('button','archive-change-period','기간 변경');changePeriod.type='button';changePeriod.onclick=event=>{event.stopPropagation();options.open=true;periodMode.focus();};scopeRow.append(appliedScope,changePeriod,count);
const back=make('button','archive-back','← 달력');
back.type='button';
back.onclick=returnToCalendar;
head.append(title,back,scopeRow);
const filters=make('div','archive-search-filters');filters.setAttribute('role','group');filters.setAttribute('aria-label','자료 종류');let selected='all';
for(const [key,text]of [['all','전체'],['record','방송'],['video','영상'],['summary','요약']]){const button=make('button','',text);button.type='button';button.setAttribute('aria-label',key==='record'?'방송 기록':key==='summary'?'공개 요약':text);button.setAttribute('aria-pressed',String(key=== 'all'));button.onclick=()=>{selected=key;filters.querySelectorAll('button').forEach(item=>item.setAttribute('aria-pressed',String(item===button)));void runSearch(false,true);};filters.append(button);}
const displayOptions=make('details','archive-display-options'),displayToggle=make('summary','archive-display-more'),currentSort=make('span','','최근순');const sortChevron=make('span','archive-display-chevron');sortChevron.setAttribute('aria-hidden','true');displayToggle.append(currentSort,sortChevron);displayToggle.setAttribute('role','button');displayToggle.setAttribute('aria-label','표시 옵션 더보기 · 최근 날짜순');displayToggle.setAttribute('aria-expanded','false');displayToggle.setAttribute('aria-controls','archive-display-panel');
const displayForm=make('div','archive-options-panel archive-display-panel');displayForm.id='archive-display-panel';displayForm.setAttribute('aria-label','표시 옵션');displayForm.append(make('strong','','표시 옵션'),sorting,make('p','archive-options-note','카드에 표시된 날짜 기준 · 날짜 미확인은 마지막'));displayOptions.append(displayToggle,displayForm);
displayOptions.ontoggle=()=>{displayToggle.setAttribute('aria-expanded',String(displayOptions.open));fitOptions(displayOptions,displayForm);};displayOptions.addEventListener('keydown',event=>{if(event.key==='Escape'){displayOptions.open=false;displayToggle.focus();event.stopPropagation();}});
window.addEventListener('resize',()=>{fitOptions(options,optionPanel);fitOptions(displayOptions,displayForm);});

const discoveryFilters=make('div','archive-discovery-filters');
discoveryFilters.id='archive-facet-fields';
const facetTrigger=make('button','archive-facet-trigger','상세 필터');
facetTrigger.type='button';
facetTrigger.setAttribute('aria-controls',discoveryFilters.id);
facetTrigger.setAttribute('aria-expanded','false');
facetTrigger.onclick=()=>{
  const open=facetTrigger.getAttribute('aria-expanded')==='true';
  facetTrigger.setAttribute('aria-expanded',String(!open));
};
discoveryFilters.setAttribute('role','group');
discoveryFilters.setAttribute('aria-label','세부 검색 필터');

const ACTIVITY_KIND_LABELS={server:'서버',tournament:'대회',collab:'합방',story:packagedViewer?'스토리 게임':'스토리',watchparty:'같이보기',event:'활동'};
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
const activityTabs=[['','전체'],['server','서버'],['tournament','대회'],['collab','합방']];
const activityKinds=new Map();
if(packagedViewer){
  const taxonomy=globalThis.DAYLINE_CHANNEL_PACK?.taxonomy;
  for(const [kind,ids] of [['story',taxonomy?.timelineStoryEventIds],['watchparty',taxonomy?.watchpartyActivityIds]]){
    if(!ids?.length)continue;
    activityTabs.push([kind,ACTIVITY_KIND_LABELS[kind]]);
    for(const id of ids)activityKinds.set(id,kind);
  }
}
const activityCombo=createSearchableFilter({
  id:'archive-activity-filter',label:'활동',emptyLabel:'모든 활동',placeholder:'서버, 대회, 합방 등 검색',
  kindTabs:activityTabs,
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
const videoKindCombo=createSearchableFilter({
  id:'archive-video-kind-filter',label:'영상 형태',emptyLabel:'모든 영상 형태',searchable:false,
  getItems:()=>[
    {value:'chzzk_vod',label:'치지직 다시보기'},
    {value:'youtube_full_replay',label:'YouTube 풀 다시보기'},
    {value:'youtube_edit',label:'YouTube 편집본'},
    ...(shortsEnabledInPack()?[{value:'youtube_short',label:'YouTube 쇼츠'}]:[])
  ],
  onSelect:val=>{selectedVideoKind=val;syncFilterResetVisibility();void runSearch(false,true);}
});

const toggleGroup=make('div','archive-filter-toggles');
toggleGroup.setAttribute('role','group');
toggleGroup.setAttribute('aria-label','조건 좁히기');
let keyOnly=false,hasScenes=false,playableOnly=false,excludeShort=true;
function makeFilterToggle(label,getState,setState){
  const btn=make('button','archive-filter-toggle',label);
  btn.type='button';
  btn.setAttribute('aria-pressed','false');
  btn.onclick=()=>{
    const next=!getState();
    setState(next);
    btn.setAttribute('aria-pressed',String(next));
    void runSearch(false,true);
  };
  return btn;
}
const keyToggle=makeFilterToggle('핵심만',()=>keyOnly,v=>{keyOnly=v;});
const scenesToggle=makeFilterToggle('장면 있음',()=>hasScenes,v=>{hasScenes=v;});
const playableToggle=makeFilterToggle('재생 가능',()=>playableOnly,v=>{playableOnly=v;});
const shortToggle=makeFilterToggle('10분 미만 제외',()=>excludeShort,v=>{excludeShort=v;});
shortToggle.title='10분 미만 짧은 방송과 재시작 파편 다시보기를 숨겨요. 검색어가 직접 일치하는 방송이나 편집본·쇼츠는 그대로 표시돼요.';
shortToggle.setAttribute('aria-pressed','true');
const resetFiltersBtn=make('button','archive-filter-reset','필터 초기화');
resetFiltersBtn.type='button';
resetFiltersBtn.hidden=true;
toggleGroup.append(keyToggle,scenesToggle,playableToggle,shortToggle,resetFiltersBtn);

discoveryFilters.append(categoryCombo.el,activityCombo.el,videoKindCombo.el,toggleGroup);

const toolbar=make('div','archive-results-toolbar');toolbar.append(filters,displayOptions);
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

const results=make('div','archive-search-results'),more=make('button','archive-load-more','결과 더 보기'),error=make('p','archive-search-error'),retry=make('button','archive-retry','다시 시도');more.type=retry.type='button';error.setAttribute('role','status');more.hidden=retry.hidden=true;search.append(head,facetTrigger,discoveryFilters,toolbar,revisionNotice,hitTimeline,results,error,more,retry);stage.append(search);
const calendarNav=document.querySelector('#preview-calendar-nav'),archiveNav=document.querySelector('#preview-archive-nav'),periodNav=document.querySelector('#preview-period-nav'),timelineNav=document.querySelector('#preview-timeline-nav');let controller,searchRequest=0,nextCursor=null,shown=0,appliedQuery='',appliedPeriod=initialPeriod,appliedPeriodLabel=periodLabelText(initialPeriod),appliedSort='newest',appliedCategory='',appliedActivity='',appliedVideoKind='',latestCorpusRevision='',savedPeriodBeforePin=null,savedMatchedDatesBeforePin=null,pinnedHitDate='',activeTimelineTarget=null,requestedBroadcastRef='',requestedVideoRef='',pendingBroadcastLocate=false,autoPageBudget=0;
const searchPageCache=new Map(),MAX_SEARCH_CACHE=24;
function clearPinnedTimeline(){savedPeriodBeforePin=null;savedMatchedDatesBeforePin=null;pinnedHitDate='';}

const periodSnapshot=document.querySelector('meta[name="dayline-period-snapshot"]')?.content.split(' ');
function buildExplorerHref(baseRel, {from='',to='',month='',months='',q='',category='',activity='',videoKind='',kind='',sort='',broadcast='',video='',tab='',playable=false,scenes=false,includeAll=false,rev=''}={}){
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
      if(inWorkspace)url.searchParams.set('end',to);
    }else if(months){
      url.searchParams.set('months',String(months));
    }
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
  if(typeof location!=='undefined' && new URLSearchParams(location.search).get('viewer')==='1'){
    url.searchParams.set('viewer','1');
  }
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
  if(search.hidden) return {...(archiveWindow||{months:'12'}),rev:latestCorpusRevision};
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
  attachPeriodLinkSync(calendarPeriodLink,()=>({...(archiveWindow||{months:'12'}),rev:latestCorpusRevision}));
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
toolbar.append(toolbarPeriodLink);

function currentCategoryValue(){
  return canonicalCategory(selectedCategory||'');
}
function syncFilterResetVisibility(){
  const count=[currentCategoryValue(),selectedActivity,selectedVideoKind,keyOnly,hasScenes,playableOnly,!excludeShort].filter(Boolean).length;
  resetFiltersBtn.hidden=count===0;
  facetTrigger.textContent=count ? `상세 필터 · ${count}개 적용` : '상세 필터';
}
function resetDetailFilters(){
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
}
resetFiltersBtn.onclick=()=>{
  resetDetailFilters();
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
  summaryEl.append(make('strong','','검색 결과 타임라인'),make('span','hit-timeline-meta',displayDates.length?`${displayDates.length}일 · ${totalHits}건`:'선택한 날짜 결과 없음'));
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
        targetCard.scrollIntoView({behavior:'smooth',block:'center'});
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
}
function syncSearchUrl(active,push=false){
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
    if(push)history.pushState({...history.state,daylineArchive:true},'',u);
    else history.replaceState(history.state,'',u);
  }catch{}
}
function navState(finding){calendarNav.classList.toggle('current',!finding);archiveNav.classList.toggle('current',finding);calendarNav.setAttribute('aria-pressed',String(!finding));archiveNav.setAttribute('aria-pressed',String(finding));}
showCalendar=function(){++navigationIntent;controller?.abort();search.hidden=true;appliedScope.hidden=true;document.querySelector('#calendar-section').hidden=false;stage.classList.remove('is-searching');navState(false);syncSearchUrl(false);return navigationIntent;};
function showSearch(load=true){
  ++navigationIntent;
  const entering=search.hidden;
  search.hidden=false;
  appliedScope.hidden=false;
  document.querySelector('#calendar-section').hidden=true;
  stage.classList.add('is-searching');
  navState(true);
  if(load)void runSearch(false,false,entering);
}
function returnToCalendar(){
  if(!search.hidden&&history.state?.daylineArchive){
    history.back();
    return;
  }
  showCalendar();
  calendarNav.focus();
}
window.addEventListener('popstate',event=>{
  const finding=new URL(location.href).searchParams.get('view')==='search';
  if(finding&&event.state?.daylineArchive&&search.hidden){
    query.value=appliedQuery;
    clear.hidden=!query.value;
    showSearch(false);
    void runSearch(false,true);
    archiveNav.focus({preventScroll:true});
  }else if(!search.hidden&&!finding){
    document.querySelector('#day-details-dialog[open]')?.close();
    showCalendar();
    calendarNav.focus({preventScroll:true});
  }
});
function startSearch(){
  requestedBroadcastRef='';
  requestedVideoRef='';
  pendingBroadcastLocate=false;
  showSearch();
}
calendarNav.onclick=returnToCalendar;
archiveNav.onclick=()=>{
  cancelPeriodEdit();
  startSearch();
  if(matchMedia('(hover: hover) and (pointer: fine)').matches)query.focus();
  else archiveNav.focus({preventScroll:true});
};
form.onsubmit=event=>{
  event.preventDefault();
  if(search.hidden){
    // The calendar exposes only the query and the optional period, never the archive's facets.
    resetDetailFilters();
    appliedSort='newest';
    selected='all';
    for(const button of filters.children)button.setAttribute('aria-pressed',String(button===filters.firstElementChild));
    // Enter can target the first submit button even inside collapsed details.
    if(!options.open||event.submitter!==apply){
      resetSearchPeriod();
    }
  }else clearPinnedTimeline();
  startSearch();
  if(form.contains(document.activeElement))archiveNav.focus({preventScroll:true});
};
query.oninput=()=>{clear.hidden=!query.value;};clear.onclick=()=>{query.value='';clear.hidden=true;clearPinnedTimeline();query.focus();if(!search.hidden)void runSearch();};more.onclick=()=>runSearch(true);retry.onclick=()=>runSearch(Boolean(nextCursor),true);
form.inert=false;
function appendActionArrow(action,arrow){
  const icon=make('span','',arrow);
  icon.setAttribute('aria-hidden','true');
  action.append(icon);
}
function formatClockSec(sec){
  if(!Number.isFinite(sec)||sec<0)return '';
  const n=Math.round(sec),h=Math.floor(n/3600),m=Math.floor((n%3600)/60),s=n%60;
  return h?`${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`:`${m}:${String(s).padStart(2,'0')}`;
}
const isPlaceholderRecordTitle=t=>{const s=String(t||'').normalize('NFKC').replace(/^【[^】]{1,40}】\s*[-–—]?\s*/,'').trim();if(!s||/^(?:초반\s*방송\s*내용\s*미확인|방송\s*정보|방송\s*기록|방제\s*미정)$/.test(s))return true;if(/^(?:ㅎㅇ|하이|하이하이|안녕(?:하세요|하세기|하세욤)?|안뇽|왔어요|켰어요|노방종|잠시만요|곧\s*시작|테스트|몇시.*|[!?.,~\s]+)$/i.test(s))return true;const core=s.match(/[\uAC00-\uD7A3\u3040-\u30FF\u4E00-\u9FFFA-Za-z0-9]/gu)||[];return core.length<2;};
function sceneTimeLink(platform,id,seconds,url,text,title){
  // Older static exports can have the edit ID on both sides. Never open
  // a timestamp unless it belongs to the corresponding media asset.
  const validId=platform==='youtube'?/^[\w-]{11}$/.test(id):platform==='chzzk'&&/^[1-9]\d*$/.test(id);
  const expected=platform==='youtube'?`https://www.youtube.com/watch?v=${id}&t=${seconds}s`
    :`https://chzzk.naver.com/video/${id}?currentTime=${seconds}`;
  if(!validId||!Number.isSafeInteger(seconds)||seconds<0||url!==expected)return make('span','inline-chip-time',text);
  const link=make('a','inline-chip-time',text);
  link.href=url;
  link.target='_blank';
  link.rel='noopener noreferrer';
  link.setAttribute('aria-label',[text,title,'새 탭'].filter(Boolean).join(' · '));
  return link;
}
function resultCard(item){
  const article=make('article','archive-result'),media=make('div','archive-result-media'),copy=make('div','archive-result-copy');let heading,url,platform,detail='',replay=null;
  article.dataset.resultDate=item.date||'';
  const relDates=[item.date,...(item.kind==='video'?(item.video?.broadcastDates||[]):[])].filter(Boolean);
  article.dataset.resultDates=[...new Set(relDates)].join('|');
  if(item.kind==='video'){const video=item.video;remember(video);heading=video.title;url=video.url;platform=video.platform;const relation=video.relations.find(relation=>relation.date===item.date);const isYtReplayCard=video.platform==='youtube'&&(video.videoKind==='youtube_full_replay'||relation?.relation==='broadcast_replay');const fallbackChzzkThumb=isYtReplayCard?findChzzkReplayThumbnailFor({startAt:video.broadcastStartAt,date:item.date}):null;thumbnail(media,video.thumbnailUrl,fallbackChzzkThumb!==video.thumbnailUrl?fallbackChzzkThumb:null);const length=durationLabel(video.durationSeconds);if(length)media.append(make('span','archive-result-duration',length));const fallbackKind=video.videoKind==='youtube_full_replay'?'YouTube 풀 다시보기':video.videoKind==='youtube_edit'?'YouTube 편집본':video.videoKind==='chzzk_vod'?'치지직 다시보기':'등록 영상';detail=(video.agentStandaloneLocked||video.matchStatus==='standalone')?'단독 영상':relation?.relation==='upload'?'업로드 영상':relation?.relation==='broadcast_edit'?(packagedArchive() && video.matchStatus==='inferred'?'편집본 · 원방송 추정':'방송 편집본'):relation?.relation==='broadcast_replay'?'방송 다시보기':fallbackKind;}
  else if(item.kind==='record'){const visual=visualFor(item);article.classList.add('archive-result-record');const sortedReplays=(item.videos||[]).filter(video=>video.platform==='chzzk'||video.relations.some(relation=>relation.date===item.date&&relation.relation==='broadcast_replay')).slice().sort((a,b)=>((a.platform==='chzzk'?0:1)-(b.platform==='chzzk'?0:1))||((Number(b.durationSeconds)||0)-(Number(a.durationSeconds)||0)));replay=sortedReplays[0]||null;heading=visual.displayName||(!isPlaceholderRecordTitle(item.title)&&item.title)||(!isPlaceholderRecordTitle(item.curation?.displayTitle)&&item.curation?.displayTitle)||(item.changes||[]).map(c=>c?.title?.trim()).find(t=>t&&!isPlaceholderRecordTitle(t))||(!isPlaceholderRecordTitle(replay?.title)&&replay?.title)||(/^(?:talk|just\s*chatting)$/i.test(item.category||'')?'저챗 · 소통':visual.label);const ytReplayThumb=(item.videos||[]).filter(v=>v.platform==='youtube'&&v.thumbnailUrl&&isDedicatedReplayVideo(v)&&v.relations.some(r=>r.date===item.date&&r.relation==='broadcast_replay')).sort((a,b)=>(Number(b.durationSeconds)||0)-(Number(a.durationSeconds)||0))[0]?.thumbnailUrl||findYoutubeReplayThumbnailFor({startAt:item.broadcastStartAt||item.startAt,date:item.date},item.videos||[]);const chzzkReplayThumb=(item.videos||[]).filter(v=>v.platform==='chzzk'&&v.thumbnailUrl).sort((a,b)=>(Number(b.durationSeconds)||0)-(Number(a.durationSeconds)||0))[0]?.thumbnailUrl||findChzzkReplayThumbnailFor({startAt:item.broadcastStartAt||item.startAt,date:item.date},item.videos||[])||replay?.thumbnailUrl;const primaryReplayThumb=ytReplayThumb||chzzkReplayThumb||replay?.thumbnailUrl;const secondaryReplayThumb=(ytReplayThumb&&chzzkReplayThumb)?chzzkReplayThumb:replay?.thumbnailUrl;const primaryArt=archiveRecordArtwork(item,primaryReplayThumb,visual);const fallbackArt=secondaryReplayThumb?archiveRecordArtwork(item,secondaryReplayThumb,visual):null;thumbnail(media,primaryArt,fallbackArt!==primaryArt?fallbackArt:null);if(replay?.durationSeconds!=null)media.append(make('span','archive-result-duration',durationLabel(replay.durationSeconds)));platform='record';detail=visual.label;for(const video of item.videos||[])remember(video);}
  else{heading=item.summary.title;url=item.summary.url;platform='summary';media.append(make('span','summary-result-mark','DAYLINE'));detail='공개된 방송 요약';}
  const meta=make('p','archive-result-meta');const videoPubDate=item.kind==='video'?(item.video?.publishedOn||''):'';const videoRel=item.kind==='video'?(item.video?.relations||[]).find(r=>r.relation!=='upload'&&r.date===item.date):null;const dateMetaText=(item.kind==='video'&&videoRel&&videoPubDate&&videoPubDate!==item.date)?('업로드 '+videoPubDate.replaceAll('-','.')+' · '+(item.video?.matchStatus==='inferred'?'추정 방송 ':'원방송 ')+item.date.replaceAll('-','.')):(item.date?item.date.replaceAll('-','.'):'날짜 확인 전');meta.append(platformBadge(platform,platform==='record'?'방송':platform==='youtube'?videoSource(item.video):null),document.createTextNode(' · '+dateMetaText+(item.kind==='record'?(item.clockKnown===false?' · 시작 시각 미상':' · '+item.startAt.slice(11,16)+' 시작'):'')));
  if(item.kind==='record'&&item.curation?.isKey)meta.append(make('span','archive-key-badge','핵심 방송'));
  const headingNode=make('h3','',heading);headingNode.title=heading;
  const excerpt=make('p','archive-result-content');
  const headingAt=appliedQuery?heading.toLocaleLowerCase('ko').indexOf(appliedQuery.toLocaleLowerCase('ko')):-1;
  if(headingAt>=0)headingNode.replaceChildren(document.createTextNode(heading.slice(0,headingAt)),make('mark','',heading.slice(headingAt,headingAt+appliedQuery.length)),document.createTextNode(heading.slice(headingAt+appliedQuery.length)));
  if(item.kind==='record'&&headingAt>=0){excerpt.append(make('span','archive-match-source','방송 제목 일치'),document.createTextNode(detail));}
  else if(item.match&&appliedQuery){
    const text=item.match.source==='summary'?item.match.text.replace(/(^|\s)#{1,6}\s+/g,'$1'):item.match.text,at=text.toLocaleLowerCase('ko').indexOf(appliedQuery.toLocaleLowerCase('ko'));
    const videoMatchLabel=item.match.matchedField==='searchText'?'영상 설명·정보':'영상 제목';
    const source=make('span','archive-match-source',item.match.source==='summary'?'공개 요약':item.match.source==='video'?videoMatchLabel:'방송 내용');
    if(item.date&&item.match.source==='record'&&Number.isFinite(Date.parse(item.match.at))){
      const instant=new Date(item.match.at),date=kstDate(instant);
      const offsetDays=(Date.parse(date)-Date.parse(item.date))/86400000;
      const dayLabel=offsetDays===0?'':offsetDays===1?'다음날 ':date.slice(5).replace('-','/')+' ';
      const clock=make('time','',dayLabel+matchClock.format(instant));
      clock.dateTime=item.match.at;
      source.append(' · ',clock);
    }
    excerpt.append(source);
    if(at>=0)excerpt.append(document.createTextNode(text.slice(0,at)),make('mark','',text.slice(at,at+appliedQuery.length)),document.createTextNode(text.slice(at+appliedQuery.length)));
    else excerpt.append(document.createTextNode(text));
  }else excerpt.textContent=detail;
  copy.append(meta,headingNode);
  const repeatedTitle=packagedViewer && item.kind==='video' && headingAt>=0 &&
    item.match?.source==='video' && item.match.matchedField!=='searchText';
  if(!repeatedTitle)copy.append(excerpt);
  if(item.kind==='record'){
    const startMs=Date.parse(item.startAt),endMs=Date.parse(item.endAt);
    const totalSec=replay?.platform==='chzzk'&&Number.isFinite(replay.durationSeconds)&&replay.durationSeconds>60
      ? replay.durationSeconds
      : (item.clockKnown===false ? null : (Number.isFinite(startMs)&&Number.isFinite(endMs)&&endMs>startMs+60000?(endMs-startMs)/1000:null));
    const visibleChips=Array.isArray(item.inlineTimeline)?item.inlineTimeline.slice(0,4):[];
    const timeline=make('ul','archive-inline-timeline');
    timeline.setAttribute('aria-label','방송 구간 타임라인');
    const barPins=[];
    for(const chip of visibleChips){
      const li=make('li');
      const offsetSec=Number.isFinite(chip.startSeconds)?chip.startSeconds:(chip.at&&Number.isFinite(Date.parse(chip.at))&&Number.isFinite(startMs)?(Date.parse(chip.at)-startMs)/1000:null);
      if(chip.kind==='vodmatch_interval'&&chip.verifiedSeek){
        const span=make('span','inline-timeline-chip is-edit-pair');
        const srcClock=formatClockSec(chip.sourceSeekSec??chip.startSeconds);
        const editClock=formatClockSec(chip.editSeekSec??chip.editStartSec);
        const source=chip.sourcePlatform==='youtube'?'YouTube 다시보기':chip.sourcePlatform==='chzzk'?'치지직':'원본';
        if(srcClock)span.append(sceneTimeLink(chip.sourcePlatform,chip.sourceVideoId,chip.sourceSeekSec,chip.seekUrl,`${source} ${srcClock}`,chip.label));
        if(srcClock&&editClock)span.append('·');
        if(editClock)span.append(sceneTimeLink('youtube',chip.editVideoId,chip.editSeekSec,chip.editSeekUrl,`편집본 ${editClock}`,chip.label));
        if(chip.label)span.title=chip.label;
        li.append(span);
        const onBar=chip.sourcePlatform==='chzzk'&&replay?.platform==='chzzk'&&String(chip.sourceVideoId)===String(replay.videoId);
        if(onBar&&totalSec&&offsetSec!=null&&offsetSec>=0&&offsetSec<=totalSec)barPins.push({offsetSec,endSeconds:chip.endSeconds,label:`${srcClock||''} ${chip.label||''}`.trim()});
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
          clockStr=matchClock.format(new Date(chip.at));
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
        const startEdge=make('span','mini-bar-edge',(item.clockKnown!==false&&item.startAt)?item.startAt.slice(11,16):'');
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
        const endEdge=make('span','mini-bar-edge',endClock);
        miniBar.append(startEdge,track,endEdge);
        cardTimeline.append(miniBar);
      }
      if(timeline.childElementCount)cardTimeline.append(timeline);
      copy.append(cardTimeline);
    }
  }
  const footer=make('footer'),secondaryActions=make('div','archive-result-secondary-actions');
  const seenVideoUrls=new Set();
  let primaryVideoLabel='';
  if(item.kind==='video'){
    const v=item.video;
    article.dataset.videoKey=v.videoId||'';
    if(v.platform==='chzzk'&&v.videoId)article.dataset.broadcastKey='chzzk:'+v.videoId;
    if(requestedVideoRef&&v.videoId===requestedVideoRef){
      article.classList.add('is-timeline-target','search-selected-record');
    }
    const kindText=v.videoKind==='youtube_full_replay'?'YouTube 풀 다시보기':v.videoKind==='youtube_edit'?'YouTube 편집본':v.videoKind==='chzzk_vod'?'치지직 다시보기':'등록 영상';
    if(url)primaryVideoLabel=kindText;
    if(detail&&detail!==kindText&&!(packagedViewer&&url))secondaryActions.append(make('span','archive-result-secondary is-badge',kindText));
    const navOpts={
      ...appliedExplorerFilters(),
      broadcast:v.platform==='chzzk'?'chzzk:'+v.videoId:'',
      video:v.videoId||''
    };
    const periodLink=make('a','archive-result-secondary archive-period-card-link','기간 탐색에서 보기');
    periodLink.target='_blank';periodLink.rel='noopener';
    periodLink.href=buildPeriodHref(navOpts);
    appendActionArrow(periodLink,'↗');
    secondaryActions.append(periodLink);
    const tlLink=make('a','archive-result-secondary','타임라인 보기');
    tlLink.target='_blank';tlLink.rel='noopener';
    tlLink.href=buildTimelineHref(navOpts);
    appendActionArrow(tlLink,'↗');
    secondaryActions.append(tlLink);
  }
  if(item.kind==='record'){
    const linked=new Map();
    const recordVideoDurByUrl=new Map();
    for(const video of item.videos||[]){
      if(video?.url&&Number.isFinite(Number(video.durationSeconds)))recordVideoDurByUrl.set(video.url,Number(video.durationSeconds));
    }
    for(const link of item.links||[])if(link.kind==='chzzk'||link.kind==='youtube'&&link.relation==='broadcast_replay')linked.set(link.url,{...link,durationSeconds:recordVideoDurByUrl.get(link.url)??videos[link.url]?.durationSeconds??null,kindLabel:link.kind==='youtube'?'YouTube 풀 다시보기':'치지직 다시보기'});
    for(const video of item.videos||[])if(video.platform==='chzzk'||video.relations.some(relation=>relation.date===item.date&&relation.relation==='broadcast_replay'))linked.set(video.url,{kind:video.platform,url:video.url,label:video.title,durationSeconds:video.durationSeconds??null,kindLabel:video.platform==='youtube'?'YouTube 풀 다시보기':'치지직 다시보기'});
    for(const replay of item.broadcastReplays||[])if(replay?.url)linked.set(replay.url,{kind:'youtube',url:replay.url,label:replay.title,durationSeconds:replay.durationSeconds??null,kindLabel:replay.matchStatus==='inferred'?'YouTube 다시보기 · 추정':(replay.exactClockVerified||replay.relationScope!=='same_day_shared')?'YouTube 풀 다시보기':'YouTube 다시보기 · 같은 날'});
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
      const watch=make('a','archive-result-secondary');
      watch.href=link.url;
      watch.target='_blank';
      watch.rel='noopener noreferrer';
      watch.setAttribute('aria-label',label+' · 새 탭');
      watch.append(platformBadge(link.kind,label));
      appendActionArrow(watch,'↗');
      watch.title=link.label||label;
      secondaryActions.append(watch);
    }
    if(fragmentLinks.length){
      const fragDetails=make('details','archive-fragment-replays');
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
        fragDetails.append(watch);
      }
      secondaryActions.append(fragDetails);
    }
    const sortedEdits=(item.broadcastEdits||[]).filter(e=>e?.url&&!seenVideoUrls.has(e.url)).slice().sort((a,b)=>
      ((b.intervals?.length>0?1:0)-(a.intervals?.length>0?1:0)) ||
      ((a.relationScope==='multi_broadcast'||a.relationScope==='inferred_episode_multi'?1:0)-(b.relationScope==='multi_broadcast'||b.relationScope==='inferred_episode_multi'?1:0))
    );
    const uniqueEdits=[];
    for(const edit of sortedEdits){
      if(seenVideoUrls.has(edit.url))continue;
      seenVideoUrls.add(edit.url);
      uniqueEdits.push(edit);
    }
    let editList;
    if(uniqueEdits.length>1){
      const details=make('details','archive-edit-choices');
      const summary=make('summary','archive-result-secondary');
      summary.append(platformBadge('youtube',`유튜브 편집본 ${uniqueEdits.length}편`));
      editList=make('ol');
      details.append(summary,editList);
      secondaryActions.append(details);
    }
    for(const [index,edit] of uniqueEdits.entries()){
      const editLink=make('a','archive-result-secondary archive-result-edit');
      const title=edit.title||`편집본 ${index+1}`;
      editLink.href=edit.url;editLink.target='_blank';editLink.rel='noopener noreferrer';
      const estimated=packagedArchive() && edit.matchStatus==='inferred';
      const label=estimated?'유튜브 편집본 · 원방송 추정':'유튜브 편집본';
      editLink.title=title;
      editLink.setAttribute('aria-label',`${label} · ${title} (새 탭)`);
      if(editList){
        editLink.append(make('span','archive-edit-title',(estimated?'원방송 추정 · ':'')+title));
        const li=make('li');
        li.append(editLink);
        editList.append(li);
      }else{
        editLink.append(platformBadge('youtube',label));
        secondaryActions.append(editLink);
      }
      appendActionArrow(editLink,'↗');
    }
    for(const summary of item.summaries||[]){
      const anchor=make('a','archive-result-secondary','공개 요약');
      anchor.href=summary.url;
      appendActionArrow(anchor,'→');
      secondaryActions.append(anchor);
    }
    const chzzkBestVid=(item.videos||[]).filter(v=>v.platform==='chzzk').slice().sort((a,b)=>(Number(b.durationSeconds)||0)-(Number(a.durationSeconds)||0))[0];
    const chzzkLink=chzzkBestVid||(item.links||[]).find(l=>l.kind==='chzzk'&&!l.isRestartFragment)||(item.links||[]).find(l=>l.kind==='chzzk');
    const vodId=chzzkLink?.videoId||(/^https:\/\/chzzk\.naver\.com\/video\/([1-9]\d*)$/.exec(chzzkLink?.url||'')?.[1]);
    const broadcastRef=vodId?'chzzk:'+vodId:item.key;
    const matchedVideoUrl=item.match?.source==='video'?item.match.sourceUrl:'';
    const matchedVidId=matchedVideoUrl?(parseYoutubeVideoId(matchedVideoUrl)||(/\/video\/([1-9]\d*)/.exec(matchedVideoUrl)?.[1]||'')):'';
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
    const periodLink=make('a','archive-result-secondary archive-period-card-link','기간 탐색에서 보기');
    periodLink.target='_blank';periodLink.rel='noopener';
    periodLink.href=buildPeriodHref(navOpts);
    appendActionArrow(periodLink,'↗');
    secondaryActions.append(periodLink);
    const tlLink=make('a','archive-result-secondary','타임라인 보기');
    tlLink.target='_blank';tlLink.rel='noopener';
    tlLink.href=buildTimelineHref(navOpts);
    appendActionArrow(tlLink,'↗');
    secondaryActions.append(tlLink);
  }
  if(url){
    const label=item.kind==='summary'?'요약 보기':(primaryVideoLabel||'영상 보기');
    const watch=make('a','archive-result-primary',label);
    watch.href=url;
    watch.target='_blank';
    watch.rel='noopener noreferrer';
    watch.setAttribute('aria-label',label+' · 새 탭');
    appendActionArrow(watch,'↗');
    footer.append(watch);
  }
  if(item.date){
    const exact=item.kind==='record'&&Boolean(item.source&&(
      item.broadcastId&&item.broadcastStartAt || item.key?.startsWith('record:'+item.source+':')));
    const day=make('button','archive-result-day','해당 날짜 보기');
    day.classList.add(url?'archive-result-secondary':'archive-result-primary');
    appendActionArrow(day,'→');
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
    (url?secondaryActions:footer).append(day);
  }
  if(secondaryActions.childElementCount)footer.append(secondaryActions);
  if(footer.childElementCount)copy.append(footer);
  article.append(media,copy);
  return article;
}
async function runSearch(append=false,reuseApplied=false,push=false){
  if(!append&&!reuseApplied&&!form.reportValidity())return;
  controller?.abort();controller=new AbortController();const request=++searchRequest;
  if(!append){
    if(reuseApplied)cancelPeriodEdit();
    options.open=false;
    committedPeriod=periodValues();
    if(!reuseApplied){
      appliedPeriodMode=periodMode.value;
      appliedQuery=query.value.trim();appliedPeriod=searchPeriod(appliedPeriodMode,periodMode.value==='year'?year.value:periodMode.value==='range'?{from:from.value,to:to.value}:month.value);
      appliedPeriodLabel=periodLabelText(appliedPeriod);appliedScope.textContent=appliedPeriodLabel;
    }
    appliedCategory=currentCategoryValue();
    appliedActivity=selectedActivity;
    appliedVideoKind=selectedVideoKind;
    syncFilterResetVisibility();
    syncSearchUrl(true,push);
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
    // app.js refreshes the artwork catalogue with the schedule, including Studio updates.
    const page = cachedPage || await api.search(searchArgs);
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
      activityFacetItems=page.facets.activities.map(act=>{
        const kind=activityKinds.get(act.id)||act.kind||act.activityType||'event';
        const label=ACTIVITY_KIND_LABELS[kind]||'';
        return {
          value:act.id, label:act.title, kind,
          keywords:`${act.title} ${label}`.toLowerCase(),
          meta:[label,Number.isFinite(act.count)&&act.count>0?`${act.count}편`:''].filter(Boolean).join(' · ')
        };
      });
      if(selectedActivity){
        const matchedAct=activityFacetItems.find(i=>i.value===selectedActivity);
        if(matchedAct)activityCombo.setValue(matchedAct.value,matchedAct.label);
      }
      activityCombo.refresh();
    }
    for (const item of page.items) {
      if (item.kind === 'video' && item.video) remember(item.video);
      else if (item.kind === 'record') { for (const v of item.videos || []) remember(v); }
    }
    for(const item of page.items)results.append(resultCard(item));shown+=page.items.length;nextCursor=page.nextCursor;more.hidden=!nextCursor;count.textContent=shown+'개 표시'+(nextCursor?' · 더 많은 결과가 있어요':'');
    if(!append&&page.facets?.matchedDates!==undefined)renderHitTimeline(page.facets.matchedDates);
    if(!shown){const bounded=Boolean(appliedPeriod.from||appliedPeriod.to),empty=make('div','archive-search-empty');empty.append(make('strong','',bounded?'이 기간에는 검색 결과가 없어요.':'검색 결과가 없습니다.'),make('p','','기간을 넓히거나 필터·검색어를 바꿔 보세요.'));if(bounded){const expand=make('button','archive-expand-search','전체 기간에서 다시 검색');expand.type='button';expand.onclick=()=>{query.value=appliedQuery;clear.hidden=!query.value;clearPinnedTimeline();periodMode.value='all';periodChanged();void runSearch();};empty.append(expand);}results.append(empty);}
    if(pendingBroadcastLocate&&(requestedBroadcastRef||requestedVideoRef)){
      const matchEl=[...results.querySelectorAll('.archive-result')].find(n=>(requestedBroadcastRef&&(n.dataset.broadcastKey===requestedBroadcastRef||n.dataset.recordKey===requestedBroadcastRef))||(requestedVideoRef&&n.dataset.videoKey===requestedVideoRef));
      if(matchEl){
        pendingBroadcastLocate=false;
        autoPageBudget=0;
        if(activeTimelineTarget&&activeTimelineTarget!==matchEl)activeTimelineTarget.classList.remove('is-timeline-target');
        activeTimelineTarget=matchEl;
        matchEl.classList.add('is-timeline-target','search-selected-record');
        matchEl.scrollIntoView({behavior:'smooth',block:'center'});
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

const hasSearchInit=initParams.get('view')==='search'||['q','category','activity','videoKind','from','to','period','keyOnly','hasScenes','playableOnly','excludeShort','sort','broadcast','video'].some(k=>initParams.has(k));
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
    const vkLabel=vkVal==='chzzk_vod'?'치지직 다시보기':vkVal==='youtube_full_replay'?'YouTube 풀 다시보기':vkVal==='youtube_edit'?'YouTube 편집본':vkVal;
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
const time=body.querySelector('.record-time'),minutes=Math.floor((Date.parse(record.endAt)-Date.parse(record.startAt))/60000);
const clock=make('div','archive-broadcast-clock');
if(record.clockKnown===false){
  clock.append(make('span','archive-clock-unknown','시작 시각 미상 · 다시보기 복원'));
}else{
  const range=make('div','archive-clock-range');
  for(const [endpoint,stamp] of [['시작',record.startAt],['종료',record.endAt]]){
    const point=make('span','archive-clock-point'),value=make('span','archive-clock-value'),mark=make('time','',stamp.slice(11,16));mark.dateTime=stamp;
    if(endpoint==='종료'&&stamp.slice(0,10)!==record.startAt.slice(0,10)){const days=Math.round((Date.parse(stamp.slice(0,10))-Date.parse(record.startAt.slice(0,10)))/86400000);value.append(make('span','archive-clock-day',days===1?'다음날':stamp.slice(5,10).replace('-','/')));}
    value.append(mark);point.append(value);range.append(point);if(endpoint==='시작'){const arrow=make('span','archive-clock-arrow','–');arrow.setAttribute('aria-hidden','true');range.append(arrow);}
  }
  clock.append(range);
  if(record.reconstructed===true||record.source==='youtube_replay'||record.recoveredFromDeletedChzzk===true){
    clock.append(make('span','archive-clock-unknown','다시보기 복원'));
  }
}
if(record.durationKnown!==false&&Number.isFinite(minutes)&&(minutes>0||record.clockKnown!==false))clock.append(make('span','archive-session-duration','총 '+(minutes>=60?Math.floor(minutes/60)+'시간 ':'')+(minutes%60)+'분'));time.replaceWith(clock);
body.querySelector('.content-label')?.remove();
const ownSummaries=summariesForRecord(record);if(ownSummaries.length)body.append(summaryGroup(ownSummaries));
}
