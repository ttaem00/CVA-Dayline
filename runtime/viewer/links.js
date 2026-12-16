const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const RELATIONS = {upload:'업로드',broadcast_edit:'방송 편집본',broadcast_replay:'방송 다시보기'};
function validPublishedDate(value) {
  if(typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000'))return false;
  const date=new Date(value+'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10)===value;
}

// Only direct, public videos and this calendar's source Cafe articles belong here.
export function normalizeLink(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.url !== 'string' || raw.url.length > 2000) throw new Error('INVALID_LINK');
  let parsed;
  try { parsed = new URL(raw.url.trim()); } catch { throw new Error('INVALID_LINK'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) throw new Error('INVALID_LINK');
  const host = parsed.hostname, path = parsed.pathname;
  let kind, url;
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(host)) {
    const id = host === 'youtu.be' ? path.slice(1) : path === '/watch' ? parsed.searchParams.get('v') : (path.match(/^\/(?:live|shorts)\/([A-Za-z0-9_-]{11})$/)?.[1]);
    if (!VIDEO_ID.test(id || '')) throw new Error('INVALID_LINK');
    kind = 'youtube'; url = 'https://www.youtube.com/watch?v=' + id;
  } else if (host === 'chzzk.naver.com' && /^\/video\/\d+$/.test(path)) {
    kind = 'chzzk'; url = 'https://chzzk.naver.com' + path;
  } else if (host === 'cafe.naver.com') {
    const m = path.match(/^\/(?:f-e|ca-fe)\/cafes\/(\d+)\/articles\/(\d+)$/);
    const club = m?.[1] || (path === '/ArticleRead.nhn' ? parsed.searchParams.get('clubid') : null);
    const article = m?.[2] || (path === '/ArticleRead.nhn' ? parsed.searchParams.get('articleid') : null);
    if (!/^\d+$/.test(club || '') || !/^\d+$/.test(article || '')) throw new Error('INVALID_LINK');
    kind = 'cafe'; url = 'https://cafe.naver.com/f-e/cafes/' + club + '/articles/' + article;
  } else throw new Error('INVALID_LINK');
  if (raw.kind !== undefined && raw.kind !== kind) throw new Error('INVALID_LINK_KIND');
  if (raw.label !== undefined && (typeof raw.label !== 'string' || raw.label.length > 80)) throw new Error('INVALID_LINK_LABEL');
  if(raw.relation!==undefined && (kind!=='youtube' || typeof raw.relation!=='string' || !Object.hasOwn(RELATIONS,raw.relation)))throw new Error('INVALID_LINK_RELATION');
  if(raw.publishedOn!==undefined && (kind!=='youtube' || !validPublishedDate(raw.publishedOn)))throw new Error('INVALID_LINK_PUBLISHED_ON');
  const label = raw.label?.replace(/[\r\n]+/g,' ').trim();
  return {kind, url, ...(label ? {label} : {}),
    ...(raw.relation===undefined?{}:{relation:raw.relation}),...(raw.publishedOn===undefined?{}:{publishedOn:raw.publishedOn})};
}

export function normalizeLinks(links) {
  if (!Array.isArray(links) || links.length > 20) throw new Error('INVALID_LINKS');
  const seen = new Map(),result=[];
  for(const raw of links) {
    const link=normalizeLink(raw);
    const key=link.url+'|'+(link.relation || '');
    if(seen.has(key)) {
      const index=seen.get(key),previous=result[index];
      if(previous.publishedOn!==undefined && link.publishedOn!==undefined && previous.publishedOn!==link.publishedOn)throw new Error('INVALID_LINK_PUBLISHED_ON');
      // Earlier explicit metadata wins; later input only fills missing fields.
      result[index]=normalizeLink({...link,...previous});
    } else {seen.set(key,result.length);result.push(link);}
  }
  return result;
}

export function linksForDate(links,date) {
  const checked=normalizeLinks(links);
  if(checked.some(link=>link.relation==='upload' && link.publishedOn!==undefined && link.publishedOn!==date))throw new Error('LINK_UPLOAD_DATE_MISMATCH');
  return checked;
}

export function linksFromText(value) {
  return normalizeLinks(value.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
    const separator = line.indexOf(' | ');
    if(separator<0)return {url:line};
    const link={url:line.slice(0,separator)},rest=line.slice(separator+3);
    const quoted=rest.match(/^("(?:[^"\\]|\\.)*")(?= \| |$)/);
    const parts=(quoted?rest.slice(quoted[0].length).replace(/^ \| /,''):rest).split(' | ');
    if(quoted)link.label=JSON.parse(quoted[0]);
    while(parts.length) {
      const tail=parts[parts.length-1];
      if(tail.startsWith('용도=')) {
        if(link.relation!==undefined)throw new Error('INVALID_LINK_RELATION');
        link.relation=Object.keys(RELATIONS).find(key=>RELATIONS[key]===tail.slice(3));
        if(!link.relation)throw new Error('INVALID_LINK_RELATION');
      } else if(tail.startsWith('업로드일=')) {
        if(link.publishedOn!==undefined)throw new Error('INVALID_LINK_PUBLISHED_ON');
        link.publishedOn=tail.slice(5);
      } else break;
      parts.pop();
    }
    if(quoted) { if(parts.join(' | '))throw new Error('INVALID_LINK_LABEL'); }
    else if(parts.length)link.label=parts.join(' | ');
    return link;
  }));
}

export function linksToText(links = []) {
  return normalizeLinks(links).map(link => {
    const label=link.label && (link.label.includes(' | ') || link.label.startsWith('"') || /^(용도|업로드일)=/.test(link.label) ? JSON.stringify(link.label) : link.label);
    return link.url+(label?' | '+label:'')+(link.relation?' | 용도='+RELATIONS[link.relation]:'')+
      (link.publishedOn?' | 업로드일='+link.publishedOn:'');
  }).join('\n');
}
