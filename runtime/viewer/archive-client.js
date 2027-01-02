import './dayline-data-source.mjs';
import { kstDate } from './plan-view.js';

function resolveDefaultBase() {
  const metaBase = typeof document !== 'undefined'
    ? document.querySelector('meta[name="dayline-base-path"]')?.getAttribute('content')
    : null;
  if (metaBase != null) {
    const trimmed = metaBase.trim();
    return (!trimmed || trimmed === '/') ? '' : '/' + trimmed.replace(/^\/+|\/+$/g, '');
  }
  const rawBasePath = globalThis.DAYLINE_CHANNEL_PACK?.streamer?.basePath;
  if (typeof rawBasePath === 'string') {
    return rawBasePath === '/' ? '' : rawBasePath.replace(/\/+$/, '');
  }
  return '';
}

const BASE = resolveDefaultBase();

export function thumbnailSource(src){
  if(!src)return src;
  const url=new URL(src, 'https://ttaem.com');
  if(url.hostname==='video-phinf.pstatic.net'&&!url.search){url.searchParams.set('type','w480');return url.href;}
  return src;
}

export function setYouTubeThumbnailSources(image, src, sizes, unavailable) {
  const small = /^https:\/\/i\.ytimg\.com\/vi\/[A-Za-z0-9_-]{11}\/hqdefault\.jpg$/.test(src)
    ? src.replace(/hqdefault\.jpg$/, 'mqdefault.jpg')
    : null;
  if (small) {
    image.width = 480;
    image.height = 360;
    image.sizes = sizes;
    image.srcset = `${small} 320w, ${src} 480w`;
  }
  image.addEventListener('error', () => {
    if (small && image.currentSrc === small) {
      image.removeAttribute('srcset');
      image.removeAttribute('sizes');
      image.src = src;
      return;
    }
    unavailable();
  });
  image.src = src;
}

export function searchPeriod(mode,value,now=new Date()){
  if(mode==='all')return {};
  if(mode==='recent'){
    const to=kstDate(now),[year,month,day]=to.split('-').map(Number);
    const start=new Date(Date.UTC(year,month-4,1));
    const last=new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()+1,0)).getUTCDate();
    start.setUTCDate(Math.min(day,last));
    return {from:start.toISOString().slice(0,10),to};
  }
  if(mode==='range')return {from:value.from,to:value.to};
  if(mode==='year')return {from:Number(value)+'-01-01',to:Number(value)+'-12-31'};
  const [year,month]=value.split('-').map(Number),last=new Date(Date.UTC(year,month,0)).getUTCDate();
  return {from:value+'-01',to:value+'-'+last};
}

export function parseYoutubeVideoId(rawUrl){
  const text=String(rawUrl||'').trim();
  if(!text)return '';
  if(/^[A-Za-z0-9_-]{11}$/.test(text))return text;
  let url;
  try{url=new URL(text,'https://www.youtube.com');}catch{return '';}
  const host=url.hostname.toLowerCase();
  const segs=url.pathname.split('/').filter(Boolean);
  let id='';
  if(host==='youtu.be'||host.endsWith('.youtu.be')){
    id=segs[0]||'';
  }else if(host==='youtube.com'||host.endsWith('.youtube.com')||host==='youtube-nocookie.com'||host.endsWith('.youtube-nocookie.com')){
    if(segs[0]==='watch'||url.searchParams.has('v'))id=url.searchParams.get('v')||'';
    if(!id&&segs.length>=2&&['shorts','live','embed','v'].includes(segs[0]))id=segs[1]||'';
  }else if(host==='ytimg.com'||host.endsWith('.ytimg.com')){
    const m=url.pathname.match(/\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\//);
    if(m)id=m[1];
  }
  return /^[A-Za-z0-9_-]{11}$/.test(id)?id:'';
}

export function videoKey(link){
  if(!link)return null;
  if(link.kind==='chzzk')return /^https:\/\/chzzk\.naver\.com\/video\/([1-9]\d*)$/.exec(String(link.url||''))?.[1]?'chzzk:'+String(link.url).split('/').at(-1):null;
  if(link.kind!=='youtube')return null;
  const id=parseYoutubeVideoId(link.url);
  return id?'youtube:'+id:null;
}

function hasArchiveItems(page){
  return Array.isArray(page?.items) && !page.partial && !page.truncated && page.complete!==false;
}

export function createArchiveClient(options = {}){
  const {request=fetch}=options;
  const hasExplicitBase=Object.prototype.hasOwnProperty.call(options,'base');
  const base=hasExplicitBase?options.base:resolveDefaultBase();
  const ds = globalThis.DaylineDataSource?.createDataSource
    ? globalThis.DaylineDataSource.createDataSource({
        fetch: request,
        ...(hasExplicitBase || base ? { basePath: base } : {}),
        relativeUrls: true
      })
    : null;
  async function read(path,params,signal){
    const response=await request(base+path+'?'+new URLSearchParams(params),{cache:'no-store',signal});
    if(!response.ok)throw new Error('ARCHIVE_UNAVAILABLE');
    return response.json();
  }
  return {
    search({q='',kind='all',from,to,sort='newest',view='flat',category='',activity='',videoKind='',keyOnly=false,hasScenes=false,playableOnly=false,excludeShort=false,cursor,signal}={}){
      const params={q,kind,limit:'30'};
      if(sort!=='newest')params.sort=sort;
      if(view!=='flat')params.view=view;
      if(from)params.from=from;if(to)params.to=to;
      if(category)params.category=category;
      if(activity)params.activity=activity;
      if(videoKind)params.videoKind=videoKind;
      if(keyOnly)params.keyOnly='1';
      if(hasScenes)params.hasScenes='1';
      if(playableOnly)params.playableOnly='1';
      if(excludeShort)params.excludeShort='1';
      if(cursor)params.cursor=cursor;
      if(ds)return ds.fetchArchive(params,signal);
      return read('/api/archive',params,signal);
    },
    async calendarMonth(month,signal){
      if(ds && typeof ds.fetchArchiveMonth==='function'){
        try{
          const fast=await ds.fetchArchiveMonth(month,signal);
          if(hasArchiveItems(fast) && !fast.nextCursor && (!fast.month || fast.month===month))return fast.items;
        }catch(err){
          if(signal?.aborted)throw err;
        }
      }else{
        try{
          const fast=await read('/api/archive/month',{month},signal);
          if(hasArchiveItems(fast) && !fast.nextCursor && (!fast.month || fast.month===month))return fast.items;
        }catch(err){
          if(signal?.aborted)throw err;
        }
      }
      return this.month(month,signal);
    },
    async month(month,signal){
      const [year,number]=month.split('-').map(Number),last=new Date(Date.UTC(year,number,0)).getUTCDate();
      const params={from:month+'-01',to:month+'-'+last,limit:'50',kind:'all'},items=[];
      const followedCursors=new Set();
      do{
        const page=ds ? await ds.fetchArchive(params,signal) : await read('/api/archive',params,signal);
        if(!hasArchiveItems(page))throw new Error('ARCHIVE_UNAVAILABLE');
        items.push(...page.items);
        if(!page.nextCursor)break;
        const cursor=String(page.nextCursor);
        if(followedCursors.has(cursor))throw new Error('ARCHIVE_UNAVAILABLE');
        followedCursors.add(cursor);
        params.cursor=cursor;
      }while(true);
      return items;
    },
    async videos(ids,signal){
      if(ds)return ds.fetchArchiveVideos(ids,signal);
      const unique=[...new Set(ids)],videos=[];
      for(let index=0;index<unique.length;index+=50){
        const page=await read('/api/archive/videos',{ids:unique.slice(index,index+50).join(',')},signal);videos.push(...page.videos);
      }
      return videos;
    }
  };
}

export function calendarVideoRelations(video) {
  const { platform, publishedAt, publishedOn, relations } = video;
  if (platform !== 'youtube' || !publishedAt || !publishedOn ||
      relations.some(item => item.relation === 'upload') ||
      !relations.some(item => item.relation === 'broadcast_replay')) return relations;

  // Partial archive refreshes can retain a date from an older timestamp.
  const publication = Date.parse(publishedAt);
  if (!Number.isFinite(publication) || new Date(publication + 9 * 3_600_000).toISOString().slice(0, 10) !== publishedOn) return relations;
  return [...relations, { date: publishedOn, relation: 'upload' }];
}

export function archiveVideoLink(video,relation){
  return {kind:video.platform,url:video.url,label:video.title,...(video.platform==='youtube'?{
    relation:relation.relation,
    ...(relation.relation==='broadcast_edit' && video.matchStatus==='inferred' && {matchStatus:'inferred'}),
    ...(video.channelId && {channelId:video.channelId}),
    ...(video.videoKind && {videoKind:video.videoKind})
  }:{}),...(relation.relation==='upload'&&video.publishedOn?{publishedOn:video.publishedOn}:{})};
}

export function durationLabel(seconds){
  if(!Number.isFinite(seconds)||seconds<0)return '';
  const value=Math.floor(seconds),hours=Math.floor(value/3600),minutes=Math.floor(value%3600/60),rest=value%60;
  return [hours?hours+'시간':null,minutes?minutes+'분':null,!hours&&rest?rest+'초':null].filter(Boolean).join(' ')||'0초';
}
