import { createHash } from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { syncTaxonomyAndPackFiles } from './activity-extractor.mjs';
import { isKeyWithdrawnByHash, openDaylineStore, resolveWorkspacePaths } from './store.mjs';
import { extractTitleDateCandidates, buildVttDirIndex, isOffStreamReplayTitle, isStandaloneMusicOrOffstream, recordingSession, replayExceedsSource, fetchVideoVttText, parseCompilationCalendarWindow, parseVttCues, runVodMatchVtt } from './vodmatch-vtt.mjs';
import { downloadWithParallelRange, resolveChzzkPublicAudio, streamHlsSegmentsToFfmpeg } from './vodmatch-audio.mjs';
import { gameEvidence } from './game-evidence.mjs';
import { broadcastTimestamp } from './chzzk-sync.mjs';
import { editSourceList, officialReplayHints, replayIsAvailable } from './vodmatch-lite.mjs';
import { broadcastInfo, genericSubject, matchesPublisherPart, simulcastKeys, editClues, compareClues, checkSupport, contextSupport, categoryRunEvidence, fixtureEvidence, datedPairEvidence, seriesEvidence, seriesSupport, startsAfterPublication, withoutMusicCredits, separateRecording } from './vodmatch-candidates.mjs';
import { ensureYtDlpBinary } from './ytdlp-bootstrap.mjs';

const defaultExecFile = promisify(nodeExecFile);
const DAY_MS = 86_400_000;
const DEFAULT_ADAPTIVE_LAG_DAYS = 90;
const MAX_HARD_LOOKBACK_DAYS = 366;
const LONG_LAG_RATIONALE_DAYS = 90;
const MIN_LONG_LAG_RATIONALE_LEN = 12;

function dateDiffDays(laterIso, earlierIso) {
  if (!laterIso || !earlierIso) return null;
  const a = Date.parse(`${laterIso}T00:00:00Z`);
  const b = Date.parse(`${earlierIso}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((a - b) / DAY_MS);
}

export function sampleTranscriptHighlights(cues = [], maxChars = 1200) {
  const list = Array.isArray(cues) ? cues.filter((c) => c && c.text) : [];
  if (!list.length) return '';
  const selected = new Set();
  const n = list.length;
  for (let i = 0; i < Math.min(8, n); i += 1) selected.add(i);
  const midStart = Math.max(0, Math.floor(n / 2) - 3);
  for (let i = midStart; i < Math.min(n, midStart + 6); i += 1) selected.add(i);
  for (let i = Math.max(0, n - 8); i < n; i += 1) selected.add(i);

  const clueRe = /(?:합방|대회|스크림|내전|서버|합동|결승|시즌|라운드|주차|엔딩|참가|[A-Z][a-z]{2,}|[가-힣]{2,}(?:님|랑|이랑|같이|대전|컵))/;
  let clueHits = 0;
  for (let i = 0; i < n && clueHits < 8; i += 1) {
    if (selected.has(i)) continue;
    if (clueRe.test(String(list[i].text || ''))) {
      selected.add(i);
      clueHits += 1;
    }
  }

  // A compilation can switch days long after the opening. Retain the edit's
  // clock and the surrounding words, without assigning a broadcast date.
  const transitions = /방제|오늘(?:은|이)?\s*[월화수목금토일]요일|어제.{0,12}(?:이어서|했던|플레이)|전날|지난\s*방송|\d{1,2}월\s*\d{1,2}일/;
  const markers = list.flatMap((cue, i) => transitions.test(cue.text) ? [i] : []);
  for (let i = 0; i < markers.length; i += Math.max(1, Math.ceil(markers.length / 6))) {
    selected.add(markers[i]);
    if (markers[i] + 1 < n) selected.add(markers[i] + 1);
  }
  const lines = [];
  let prev = -2;
  for (const i of [...selected].sort((a,b) => a-b)) {
    const text = list[i].text.replace(/\s+/g,' ').trim();
    const sec = list[i].startSec;
    if (i !== prev + 1) {
      const clock = Number.isFinite(sec) ? [Math.floor(sec / 3600), Math.floor(sec / 60) % 60, Math.floor(sec % 60)]
        .map(n => String(n).padStart(2,'0')).join(':') : '';
      lines.push(clock ? '[' + clock + '] ' : '');
    }
    // Rolling automatic subtitles repeat the previous line verbatim.
    const line = lines.at(-1);
    let overlap = Math.min(line.length, text.length, 160);
    while (overlap >= 4 && (!line.endsWith(text.slice(0,overlap)) ||
      (overlap < 8 && line.length > overlap && line.at(-overlap-1) !== ' '))) overlap--;
    const tail = text.slice(overlap >= 4 ? overlap : 0).trim();
    if (tail) lines[lines.length - 1] = (line.trimEnd() + ' ' + tail).trim();
    prev = i;
  }
  const cap = Math.max(1, Math.floor((maxChars + 1) / lines.length) - 1);
  return lines.map(line => line.slice(0,cap)).join('\n').slice(0,maxChars);
}

// A link to part one is not a link to later days. Require the complete
// numbered public series, independently timed game sessions and a length
// that no proper subset can explain. Listings never create replay links.
export function numberedReplayEvidence(broadcasts, meta, hints) {
  const clean = s => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/gu,'');
  const description = withoutMusicCredits(meta.description);
  const source = editSourceList(description);
  const published = Date.parse(meta.publishedAt);
  if (!meta.title || !source || source.invalid || source.youtube.size !== 1 || source.ids.size || source.dates.length ||
      meta.isShort || meta.isPrivate || meta.isUnlisted || meta.publishedAtApproximate || meta.isApproximate ||
      !Number.isFinite(published) || !Number.isSafeInteger(meta.durationSeconds) || meta.durationSeconds < 7200 ||
      (description.match(/youtu\.be\/|youtube\.com\/(?:watch|shorts\/|live\/)/gi) || []).length !== 1 ||
      /하이라이트|총집편|모음집|클립|후기|리뷰|#\s*\d|\d+\s*(?:편|화|부|일차)|\b(?:episode|part)\s*\d/iu.test(meta.title)) return;
  const [first] = source.youtube;
  const labels = [...meta.title.matchAll(/[\[【]([^\]】]+)[\]】]/gu)];
  const subject = labels[0]?.[1].trim();
  const game = clean(subject);
  const declarations = [...description.matchAll(/게임\s*[:：]\s*([^\r\n]+)/gu)];
  if (labels.length !== 1 || game.length < 4 || !/\p{L}/u.test(game) ||
      /^(?:종합게임|소통방송|justchatting)$/iu.test(game) ||
      declarations.length !== 1 || clean(declarations[0][1]) !== game) return;

  const parts = [];
  for (const hint of hints.values()) {
    // The initial n편 label is the order within a day. The separate #n
    // suffix is the episode number shared by different dates.
    const part = /^\[20\d\d[./-]\s*\d{1,2}[./-]\s*\d{1,2}\s+\d+편\]\s*(.+?)\s*#(\d+)\s*(\(완(?:결)?\))?(?:\s*\|[^#]+)?$/u.exec(hint.title);
    if (!part || clean(part[1]) !== game) continue;
    if (hint.dateOrigin || !Number.isSafeInteger(hint.durationSeconds) || hint.durationSeconds < 900) return;
    parts.push({...hint, number:Number(part[2]), last:Boolean(part[3])});
  }
  parts.sort((a,b)=>a.number-b.number);
  const total = parts.reduce((sum,p)=>sum+p.durationSeconds,0);
  if (parts.length < 2 || parts.length > 6 || parts[0].videoId !== first ||
      !(source.positions.get(first) <= 60) ||
      parts.some((p,i)=>p.number !== i+1 || p.last !== (i===parts.length-1) ||
        (i && !(p.date > parts[i-1].date))) ||
      dateDiffDays(parts.at(-1).date,parts[0].date)>7 ||
      meta.durationSeconds > total || meta.durationSeconds < total*.95 ||
      parts.some(p=>total-p.durationSeconds+120 >= meta.durationSeconds)) return;

  const sessions = [];
  const inGame = row => clean(String(row.category || '').split(/[:：]/u)[0]) === game;
  let label;
  for (const b of broadcasts) {
    const start = Date.parse(b.startAt), end = Date.parse(b.endAt);
    if (start > published || end < published-45*DAY_MS) continue;
    const changes = b.changes || [];
    if (!changes.some(inGame)) {
      if (inGame(b)) return;
      continue;
    }
    const part = parts.find(p=>p.date===b.date);
    if (!part || !(start < end && end <= published) || !/^chzzk:[1-9]\d*$/.test(b.broadcastKey) ||
        b.stageConflict || b.managerLocked || b.withdrawn) return;
    let seconds=0;
    for (const [i,c] of changes.entries()) {
      const at = Date.parse(c.at);
      const next = i+1 < changes.length ? Date.parse(changes[i+1].at) : end;
      if (!(start <= at && at < next && next <= end)) return;
      if (!inGame(c)) continue;
      if (label && clean(c.category) !== label) return;
      label = clean(c.category);
      seconds += (next-at)/1000;
    }
    // The directly credited opening episode may omit setup or breaks.
    // Other days must be nearly complete and all must fit the logged game.
    if (!seconds || replayExceedsSource(part.durationSeconds,seconds) ||
        part.durationSeconds < seconds*(part.number===1 ? .80 : .90)) return;
    sessions.push({broadcastKey:b.broadcastKey,date:b.date,replayId:part.videoId,seconds:part.durationSeconds});
  }
  sessions.sort((a,b)=>a.date.localeCompare(b.date));
  if (sessions.length !== parts.length || sessions.some((s,i)=>s.date!==parts[i].date)) return;
  return {subject, replaySeconds:total, sessions};
}

function protectedMatch(meta, status) {
  return meta.managerLocked || meta.agentStandaloneLocked || meta.verifiedIntervals?.length ||
    meta.verifiedBroadcastDate || meta.verifiedBroadcastDates?.length ||
    ['held', 'multi_broadcast', 'verified', 'verified_broadcast'].includes(status);
}

// Use the same source checks when preparing and applying the first pass.
export function needsSourceReview(source, description) {
  const withoutPlaylists = String(description || '')
    .split(/\r?\n/)
    .map(line => (/(?:출처|원본|원방송|다시\s*보기|방송분|풀\s*영상|replay|vod)/i.test(line)
      ? line
      : line.replace(/https?:\/\/(?:www\.|m\.)?youtube\.com\/watch\?[^\s]*\blist=(?:PL|UU|OL|RD)[A-Za-z0-9_-]+[^\s]*/gi, '')))
    .join('\n');
  return Boolean(source?.invalid || source?.youtube.size || (!source && /(?:youtu\.be\/|youtube\.com\/(?:watch|live\/)|chzzk\.naver\.com\/video\/)/i.test(withoutPlaylists)));
}

export function publisherSource(source, hints) {
  if (!source || source.invalid || source.youtube.size !== 1) return;
  const [id] = source.youtube;
  const hint = hints.get(id);
  const stated = source.datedReplay;
  if (hint && stated && hint.date !== stated.date) return;
  const replay = hint && stated ? {...stated,...hint} : hint || stated;
  if (!replay) return;
  const sourcePosition = source.positions.get(id);
  return sourcePosition > 0 ? {...replay, sourcePosition} : replay;
}

// An explicit air-date range can identify two original sessions even when
// the referenced replay isn't archived. Never turn that URL into a replay.
export function publisherRange(source, description) {
  if (!source || source.invalid || source.youtube.size !== 1 || source.ids.size || source.dates.length ||
      (description.match(/youtu\.be\/|youtube\.com\/(?:watch|shorts\/|live\/)/gi) || []).length !== 1) return;
  const [id] = source.youtube;
  if (source.positions.get(id)) return;
  const lines = description.split(/\r?\n/).map(l=>l.trim()).filter(l=>/^(?:원\s*)?방송\s*(?:일자?|날짜)\s*:/u.test(l));
  if (lines.length !== 1 || !/^[^:]+:{1,2}\s*[\d./ ~～–-]+$/u.test(lines[0])) return;
  const {dateRanges,dates} = reviewDates(lines[0]);
  if (dateRanges.length === 1 && dates.size === 2) return {...dateRanges[0],sourceId:id,quote:lines[0]};
}

async function citationHidden(store, id) {
  const keys = [id, 'youtube:' + id, 'record:youtube_replay:' + id];
  return store.sqlite.prepare("SELECT 1 FROM cva_dayline_availability_state WHERE availability_status='withdrawn' AND video_key IN (?,?,?)")
    .get(...keys) || await isKeyWithdrawnByHash(store.DB,keys);
}

// Check only the host's proposed group. A source link usually cites the
// opening file. Later sessions must each have a dated official recording.
function citedReplaysMatch(ids, source, description, packet, prior, hints, days, duration, refusals, dateOnly) {
  if (!Array.isArray(ids) || ids.length !== days.length || source?.invalid ||
      source?.ids.size || source?.youtube.size !== 1 || !source.youtube.has(ids[0]) ||
      (description.match(/youtu\.be\/|youtube\.com\/(?:watch|shorts\/|live\/)/gi) || []).length !== 1 ||
      prior.publisherSource?.videoId !== ids[0] || !Number.isSafeInteger(duration) || duration < 1) return false;
  const position = source.positions.get(ids[0]);
  if ((prior.publisherSource.sourcePosition || 0) !== position ||
      (source.datedReplay && source.datedReplay.date !== days[0]) ||
      prior.publisherSource.part !== source.datedReplay?.part) return false;
  // The publisher dates the edit. No claim about the absent recording or its clock.
  if (dateOnly) return ids.length === 1 && position === 0 && !source.datedReplay?.part &&
    source.datedReplay?.date === days[0] && prior.publisherSource.date === days[0] &&
    !prior.publisherSource.title && !packet.replayHints.has(ids[0]);
  let total = 0, shortest = Infinity;
  for (const [i,id] of ids.entries()) {
    const before = i ? packet.replayHints.get(id) : prior.publisherSource;
    const now = hints.get(id);
    if (!now || !before || now.dateOrigin === 'heading' || now.date !== days[i] ||
        now.date !== before.date || now.title !== before.title || now.durationSeconds !== before.durationSeconds ||
        now.actualStartTime !== before.actualStartTime || now.actualEndTime !== before.actualEndTime ||
        now.originalKey !== before.originalKey ||
        refusals?.[id]?.length || (!i && position >= now.durationSeconds)) return false;
    total += now.durationSeconds;
    shortest = Math.min(shortest,now.durationSeconds);
  }
  // Don't add a second day when a shorter subset could explain the entire edit.
  return !replayExceedsSource(duration,total) && (ids.length === 1 || replayExceedsSource(duration,total-shortest));
}

// The host judges meaning. Only check that its citations exist in both
// snapshots and that public provenance or time does not contradict the link.
function checkHostQuotes(packet, item, video, candidates, allBroadcasts, targets, clues, streamer, rejected, hints, refusals, rangeAvailable, dateOnly) {
  const {editQuote, broadcastQuotes, replayIds, rangeQuote} = item.contextEvidence;
  const {meta, title, publishedOn} = video;
  const prior = packet.edits?.get(item.videoId) || packet.replays?.get(item.videoId);
  const qNorm = q => String(q || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, '');
  const cited = (q, texts, minLenOverride = null) => {
    if (typeof q !== 'string' || q.length > 180) return false;
    const minLen = minLenOverride ?? (/[가-힣]{2,}/u.test(q) ? 2 : 4);
    const stripped = q.replace(/[^\p{L}\p{N}]/gu, '');
    if (stripped.length < minLen || !/\p{L}/u.test(q)) return false;
    const nq = qNorm(q);
    if (nq.length < minLen || genericSubject.test(nq)) return false;
    if (texts.some(t => t?.includes(q))) return true;
    return texts.some(t => qNorm(t).includes(nq));
  };
  const citedBroadcastGame = (q, texts) => cited(q, texts);
  const isValidEditTarget = (video.videoKind === 'youtube_edit' || video.videoKind === 'youtube_short') && (!streamer.youtubeChannelId || video.channelId === streamer.youtubeChannelId);
  const isValidReplayTarget = video.videoKind === 'youtube_full_replay' && (
    (streamer.youtubeVodChannelId && video.channelId === streamer.youtubeVodChannelId) ||
    (streamer.youtubeChannelId && video.channelId === streamer.youtubeChannelId)
  );
  if (!prior || prior.title !== title || prior.publishedOn !== publishedOn ||
      (!isValidEditTarget && !isValidReplayTarget) || video.playbackStatus !== 'playable' ||
      (meta.channelId && meta.channelId !== video.channelId) || meta.isPrivate || meta.isUnlisted ||
      meta.agentStandaloneLocked || meta.matchProof || isOffStreamReplayTitle(title) ||
      Object.keys(item.contextEvidence).length !== (replayIds === undefined && rangeQuote === undefined ? 2 : 3) || !Array.isArray(broadcastQuotes) ||
      broadcastQuotes.length !== targets.length || String(item.rationale || '').trim().length < 12 ||
      !cited(editQuote,[prior.title,prior.descriptionExcerpt]) || !cited(editQuote,[title,clues.descriptionExcerpt])) {
    return 'missing_edit_quote';
  }
  const description = withoutMusicCredits(meta.description).normalize('NFKC');
  const source = editSourceList(description);
  const {dates,hasRange,dateRanges} = reviewDates(clues.dateText);
  const days = targets.map(t=>t.broadcastDate);
  let sourceConflict = prior.needsSourceReview || needsSourceReview(source,description);
  if (rangeQuote !== undefined) {
    const range = publisherRange(source,description);
    sourceConflict = !rangeAvailable || !range || range.quote !== rangeQuote ||
      range.sourceId !== prior.publisherRange?.sourceId || prior.publisherRange.quote !== rangeQuote ||
      days.length !== 2 || days[0] !== range.startDate || days[1] !== range.endDate ||
      broadcastQuotes[0] !== broadcastQuotes[1] || !cited(editQuote,[title]);
  } else if (replayIds !== undefined) {
    sourceConflict = !citedReplaysMatch(replayIds,source,description,packet,prior,hints,days,meta.durationSeconds,refusals,dateOnly);
  }
  if (meta.isApproximate || meta.publishedAtApproximate || separateRecording.test(title+'\n'+description) ||
      (prior.sourceVodIds || []).some(id=>!targets.some(t=>t.broadcastKey==='chzzk:'+id)) ||
      (replayIds !== undefined && prior.durationSeconds !== meta.durationSeconds) ||
      clues.peerReferences.length || sourceConflict ||
      [...(source?.ids || [])].some(id=>!targets.some(t=>t.broadcastKey==='chzzk:'+id)) ||
      clues.ownKeys.some(k=>!targets.some(t=>t.broadcastKey===k)) ||
      [...dates,...(source?.dates || [])].some(d=>!days.includes(d)) ||
      (hasRange && (dateRanges.length!==1 || days[0]!==dateRanges[0].startDate || days.at(-1)!==dateRanges[0].endDate)) ||
      days.some((d,i)=>i && d<=days[i-1])) return 'context_source_conflict';
  let seconds = 0, titleEvidence = false, hasUnknownDuration = false;
  const knownDuration = (row) => {
    if (!row || row.durationKnown === false) return null;
    if (Number(row.knownDurationSeconds) > 0 && row.clockKnown === false) return Number(row.knownDurationSeconds);
    const sec = (broadcastTimestamp(row.endAt) - broadcastTimestamp(row.startAt)) / 1000;
    return Number.isFinite(sec) && sec > 0 ? sec : null;
  };
  const targetKeySet = new Set(targets.map(t => t.broadcastKey));
  const targetRows = targets.map(t => candidates.find(row => row.broadcastKey === t.broadcastKey));
  const targetDurs = targetRows.map(knownDuration);
  const allTargetDursKnown = targetDurs.every(d => d !== null);
  const targetSumSeconds = allTargetDursKnown ? targetDurs.reduce((a, d) => a + d, 0) : 0;
  const targetMinSeconds = allTargetDursKnown && targetDurs.length ? Math.min(...targetDurs) : 0;
  const multiDayIndispensable = targets.length === 1 ||
    (allTargetDursKnown && Number(meta.durationSeconds) > 0 && replayExceedsSource(meta.durationSeconds, targetSumSeconds - targetMinSeconds));
  for (const [i,{broadcastKey,broadcastDate}] of targets.entries()) {
    const b = candidates.find(row=>row.broadcastKey===broadcastKey);
    const first = packet.reviewed.get(broadcastKey);
    if (!b || b.managerLocked || b.withdrawn || first?.date!==broadcastDate ||
        rejected.includes(broadcastKey) || rejected.includes(broadcastDate) ||
        b.stageConflict || (clues.episode && b.episode && clues.episode!==b.episode && !(b.episodes || []).includes(clues.episode))) return 'context_source_conflict';
    const quote = broadcastQuotes[i];
    if (rangeQuote !== undefined) {
      const namesEvent = r => cited(quote,[r,...(r.changes || [])].map(row=>row.title));
      if (!namesEvent(b) || !namesEvent(first) || [...packet.reviewed.values()].some(r=>
        r.date === broadcastDate && r.broadcastKey !== broadcastKey && namesEvent(r))) return 'ambiguous_publisher_range';
    }
    const replay = first.gameEvidence?.find(e => (e.kind === 'replay' || e.kind === 'hostReplay') && citedBroadcastGame(quote, [e.title]) &&
      b.replays?.some(r => r.videoId === e.videoId && r.title === e.title));
    const actualStart = prior?.actualStartTime || meta?.actualStartTime || '';
    const actualEnd = prior?.actualEndTime || meta?.actualEndTime || '';
    const matchedSession = actualStart
      ? recordingSession({
          actualStartTime: actualStart,
          ...(actualEnd ? { actualEndTime: actualEnd } : {}),
          durationSeconds: meta.durationSeconds,
        }, allBroadcasts)
      : null;
    const hasDateOrClockAnchor = dates.has(b.date) || (matchedSession && matchedSession.broadcastKey === b.broadcastKey);
    const sameDayRivals = (allBroadcasts || candidates).filter(c =>
      c && !c.withdrawn && !targetKeySet.has(c.broadcastKey) && c.date === b.date);
    const disambiguatedReplaySession = isValidReplayTarget && Number(meta.durationSeconds) >= 600 && hasDateOrClockAnchor && (
      (matchedSession && matchedSession.broadcastKey === b.broadcastKey) ||
      (multiDayIndispensable && sameDayRivals.every(r => {
        const rd = knownDuration(r);
        return rd !== null && replayExceedsSource(meta.durationSeconds, rd);
      }))
    );
    const citesAnchoredReplayTarget = disambiguatedReplaySession && typeof quote === 'string' &&
      quote.trim().length >= 2 && quote.length <= 180 && (
        quote.trim() === b.date ||
        [b, ...(b.changes || [])].some(row => [row?.title, row?.category].some(t =>
          typeof t === 'string' && t.trim() && (t.includes(quote.trim()) || qNorm(t).includes(qNorm(quote)))))
      );
    if (replay || citesAnchoredReplayTarget) titleEvidence = true;
    for (const record of [first,b]) {
      const parts = [record,...(record.changes || [])];
      if (!replay && !citesAnchoredReplayTarget && !citedBroadcastGame(quote, parts.flatMap(row=>[row.title,row.category]))) return 'missing_broadcast_quote';
    }
    if (cited(quote,[b,...(b.changes || [])].map(row=>row.title))) titleEvidence = true;
    else {
      const nq = qNorm(quote);
      const minCatLen = /[가-힣]{2,}/u.test(nq) ? 2 : 4;
      const catMatches = nq.length >= minCatLen && !genericSubject.test(nq) && [b, ...(b.changes || [])].some(row => {
        const nc = qNorm(row?.category || '');
        return nc.length >= minCatLen && !genericSubject.test(nc) && (nc === nq || nc.includes(nq) || nq.includes(nc));
      });
      if (catMatches) {
        const untargetedRivals = (allBroadcasts || candidates).filter(c => {
          if (!c || c.withdrawn || targetKeySet.has(c.broadcastKey)) return false;
          if (!c.date || c.date > publishedOn || dateDiffDays(publishedOn, c.date) > MAX_HARD_LOOKBACK_DAYS) return false;
          if (startsAfterPublication(c, meta)) return false;
          return [c, ...(c.changes || [])].some(row => {
            const nc = qNorm(row?.category || '');
            return nc && (nc === nq || nc.includes(nq) || nq.includes(nc));
          });
        });
        if (dates.has(b.date) || clues.ownKeys.includes(b.broadcastKey) || (clues.episode && b.episode && clues.episode === b.episode) ||
            (untargetedRivals.length === 0 && multiDayIndispensable)) {
          titleEvidence = true;
        }
      }
    }
    const knownDurUnknown = b.durationKnown === false;
    const duration = knownDurUnknown ? 0 : (knownDuration(b) ?? 0);
    if (!knownDurUnknown && !(duration > 0)) return 'context_source_conflict';
    if (dateOnly) {
      const namesEvent = row => cited(quote,[row,...(row.changes || [])].map(r=>r.title));
      const midnight = Date.parse(broadcastDate+'T00:00:00+09:00');
      const ambiguous = row => row.broadcastKey !== broadcastKey && (row.date === broadcastDate ||
        (row.date < broadcastDate && broadcastTimestamp(row.endAt) > midnight));
      if (b.startApproximate || !cited(editQuote,[title]) || !namesEvent(b) || !namesEvent(first) ||
          allBroadcasts.some(ambiguous) || [...packet.reviewed.values()].some(ambiguous)) return 'ambiguous_publisher_date';
    } else if (replayIds) {
      const hint = hints.get(replayIds[i]);
      if ((hint.originalKey && hint.originalKey !== broadcastKey) ||
          (!i && !matchesPublisherPart(allBroadcasts,b,source.datedReplay?.part))) return 'context_source_conflict';
      // Compare clocks against every session, including rivals the host never nominated.
      // compareClues copies the selected broadcast, so match its key and time span.
      const session = recordingSession(hint, allBroadcasts);
      if (session === undefined ? (!knownDurUnknown && replayExceedsSource(hint.durationSeconds, duration))
        : !session || session.broadcastKey !== broadcastKey || session.startAt !== b.startAt || session.endAt !== b.endAt) {
        return 'context_source_conflict';
      }
    }
    if (knownDurUnknown) hasUnknownDuration = true;
    else seconds += duration;
  }
  if (!titleEvidence || (!hasUnknownDuration && replayExceedsSource(meta.durationSeconds,seconds))) return 'insufficient_context_evidence';
  return '';
}

// Publisher ranges identify a window, not proof of an individual broadcast.
// Keep incomplete or backwards windows out of evidence even if the first
// calendar date by itself is valid.
function reviewDates(text) {
  const dates = explicitDates(text);
  const dateRanges = [];
  let hasRange = false;
  const periods = /(?<!\d)((?:20)?\d\d)[-./](\d\d?)[-./](\d\d?)\s*[~～–]\s*(?:(?:((?:20)?\d\d)[-./])?(\d\d?)[-./])?(\d\d?)(?![\d.:/-])/gu;
  for (const [,y,m,d,lastYear=y,lastMonth=m,lastDay] of text.matchAll(periods)) {
    hasRange = true;
    const [startDate] = explicitDates([y,m,d].join('-'));
    const [endDate] = explicitDates([lastYear,lastMonth,lastDay].join('-'));
    if (!startDate || !endDate || startDate >= endDate) continue;
    dates.add(endDate);
    dateRanges.push({startDate,endDate});
  }
  return {dates, dateRanges, hasRange};
}

function explicitDates(videoClueCorpus) {
  const explicitDateClues = new Set();
  const addClueIso = (yr, mo, da) => {
    if (!Number.isInteger(yr) || !Number.isInteger(mo) || !Number.isInteger(da)) return;
    if (yr < 2018 || yr > 2099 || mo < 1 || mo > 12 || da < 1 || da > 31) return;
    const iso = `${yr}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
    const dCheck = new Date(`${iso}T00:00:00Z`);
    if (Number.isFinite(dCheck.getTime()) && dCheck.toISOString().slice(0, 10) === iso) {
      explicitDateClues.add(iso);
    }
  };
  for (const m of videoClueCorpus.matchAll(/(?<!\d)(20\d{2})[.\-/년\s]+(\d{1,2})[.\-/월\s]+(\d{1,2})(?!\d)/g)) {
    addClueIso(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  for (const m of videoClueCorpus.matchAll(/(?<![\d./-])(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\/(20\d{2})(?![\d./-])/g)) {
    addClueIso(Number(m[3]), Number(m[1]), Number(m[2]));
  }
  for (const m of videoClueCorpus.matchAll(/(?<!\d)(\d{2})\s*[.\-/년]\s*(0?[1-9]|1[0-2])\s*[.\-/월]\s*(0?[1-9]|[12]\d|3[01])(?!\d)/g)) {
    const yy = Number(m[1]);
    if (yy >= 18) addClueIso(2000 + yy, Number(m[2]), Number(m[3]));
  }
  for (const m of videoClueCorpus.matchAll(/(?:^|[\[\s(【_#-])(?:20)?(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?=[\]\s)】_#-]|$)/g)) {
    const yy = Number(m[1]);
    if (yy >= 18) addClueIso(2000 + yy, Number(m[2]), Number(m[3]));
  }
  return explicitDateClues;
}

function computeAdaptiveMaxLagDays(relRows = [], editPubById = new Map()) {
  const lags = [];
  for (const rel of relRows || []) {
    if (rel.relation !== 'broadcast_edit' || !rel.local_date) continue;
    const pubOn = editPubById.get(rel.video_id);
    const diff = pubOn ? dateDiffDays(pubOn, rel.local_date) : null;
    if (diff != null && diff >= 0 && diff <= MAX_HARD_LOOKBACK_DAYS) {
      lags.push(diff);
    }
  }
  if (!lags.length) return DEFAULT_ADAPTIVE_LAG_DAYS;
  lags.sort((a, b) => a - b);
  const p95 = lags[Math.min(lags.length - 1, Math.floor((lags.length - 1) * 0.95))];
  return Math.max(120, Math.min(MAX_HARD_LOOKBACK_DAYS, Math.ceil(p95 * 1.5)));
}

// The editor has combined a programme title with a detail found only in one
// timed discussion. Neither the summary nor the category alone counts.
export function discussionEvidence(broadcasts, meta) {
  const title = String(meta.title || '').normalize('NFKC').trim();
  const description = withoutMusicCredits(meta.description);
  const time = s => /(?:Z|[+-]\d{2}:\d{2})$/i.test(s) ? Date.parse(s) : NaN;
  const published = time(meta.publishedAt);
  const reject = /오프라인|비방|녹화|하이라이트|지난\s*방송|전날|어제|다시보기|요약|모음|총집|미리보기|예고|후기|리뷰|재방송|종합\s*게임|라디오|클립|shorts|highlights|recap/iu;
  const clean = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
  const words = title.match(/[\p{L}\p{N}]+/gu) || [];
  const terms = words.map(clean);
  const common = /시청자|방송|유튜브|오늘|게임|소통|일상|저챗|합방|이야기|콘텐츠|컨텐츠|채팅|토크|도전|시작|재미|함께|플레이|^(?:today|live|stream|game|playing|with|chat|show|fun|challenge)$/iu;
  if (new Set(terms).size !== terms.length || terms.some(t=>common.test(t)) ||
      reject.test(title+' '+description) || editSourceList(description) ||
      /youtu\.be\/|youtube\.com\/(?:watch|live\/|shorts\/|embed\/)|chzzk\.naver\.com\/video\/|\d{1,2}\s*(?:월|[./-])\s*\d{1,2}/i.test(description) ||
      explicitDates(description).size || meta.isShort || meta.isPrivate || meta.isUnlisted ||
      meta.matchProof || meta.isApproximate || meta.publishedAtApproximate || !Number.isFinite(published) ||
      !Number.isSafeInteger(meta.durationSeconds) || meta.durationSeconds < 180) return;
  // A quote must be uninterrupted in the original source. Across both
  // quotes, every edit term must be accounted for, in its original order.
  function quote(text) {
    const line = clean(text);
    const cited = terms.map(term=>line.includes(term));
    const joined = terms.filter((_,i)=>cited[i]).join('');
    if (joined.length < 9 || !line.includes(joined) || cited.every(Boolean)) return;
    const extra = line.slice(line.indexOf(joined)+joined.length);
    // At a clipped word boundary, reject replacement by a different action.
    if (!cited.at(-1) && extra && !extra.startsWith(terms.at(-1)[0])) return;
    return {cited, text:words.filter((_,i)=>cited[i]).join(' ')};
  }
  const recent = broadcasts.filter(b=>time(b.startAt)<=published && published-time(b.startAt)<=DAY_MS);
  if (recent.length !== 1) return;
  const [b] = recent;
  const start = time(b.startAt), end = time(b.endAt);
  const changes = b.changes || [];
  if (!/^chzzk:[1-9]\d*$/.test(b.broadcastKey) || !(start < end && end <= published) ||
      b.managerLocked || b.withdrawn || b.stageConflict || reject.test(b.title) ||
      broadcasts.some(c=>c !== b && time(c.startAt) <= published && time(c.endAt) >= start) ||
      !changes.every((c,i)=>time(c.at) >= start && time(c.at) < end && (!i || time(changes[i-1].at)<time(c.at)))) return;
  const main = quote(b.title);
  if (!main) return;
  const matches = changes.filter(c=>quote(c.title));
  if (matches.length !== 1) return;
  const [segment] = matches;
  const next = changes[changes.indexOf(segment)+1];
  if (!next || !/^(?:talk|justchatting|저챗|소통)$/i.test(clean(segment.category)) || reject.test(segment.title)) return;
  const timed = quote(segment.title);
  const exclusive = q=>terms.filter((_,i)=>!q.cited[i]).join('');
  if (!terms.every((_,i)=>main.cited[i] || timed.cited[i]) ||
      ![main,timed].every(q=>/\p{L}{2}/u.test(exclusive(q)))) return;
  const shared = terms.filter((_,i)=>main.cited[i] && timed.cited[i]);
  const anchor = shared.join('');
  if (shared.length < 2 || anchor.length < 7 ||
      ![title,main.text,timed.text].every(text=>clean(text).includes(anchor))) return;
  // Even a partial duplicate in another session may be the source.
  const rivals = broadcasts.flatMap(row=>[row,...(row.changes || []),...(row.replays || [])])
    .map(c=>clean(c.category)+' '+(c!==b && c!==segment ? clean(c.title) : ''));
  if (!shared.some(term=>/\p{L}{4}/u.test(term) && !rivals.some(s=>s.includes(term)))) return;
  const headline = main.text, chapter = timed.text;
  const seconds = (time(next.at)-time(segment.at))/1000;
  if (!(meta.durationSeconds <= seconds && meta.durationSeconds >= seconds*.1)) return;
  return {broadcastKey:b.broadcastKey, date:b.date, headline, chapter, seconds};
}

// A long broadcast may have a separately published replay for each game.
// Compare the publisher's first line to an actual timed category, never to
// the artwork or a user-supplied alias. These links remain broadcast-level.
function datedChapterMatches(replay, edit, all, target, proof, rationale, streamer) {
  const clean = text => String(text || '').normalize('NFKC').toLowerCase().replace(/[\s:·\-]/gu,'');
  const firstLine = m => String(m.description || '').trim().split(/\r?\n/,1)[0].trim();
  const m = replay.meta;
  const header = /^(20\d\d)[./-](\d\d)[./-](\d\d)\s+(.{4,80})$/u.exec(firstLine(m));
  const game = clean(proof.category);
  const at = Date.parse(m.publishedAt), end = Date.parse(target.endAt);
  if (!header || header.slice(1,4).join('-') !== target.date || game.length < 4 ||
      !/\p{L}/u.test(game) || clean(header[4]) !== game || /^(?:justchatting|talk|소통방송)$/iu.test(game) ||
      !rationale.includes(proof.replayId) || !rationale.includes(target.date) ||
      !rationale.includes(String(proof.categorySeconds)) || !clean(rationale).includes(game) ||
      !streamer.youtubeVodChannelId || replay.channelId !== streamer.youtubeVodChannelId ||
      replay.videoKind !== 'youtube_full_replay' || replay.playbackStatus !== 'playable' ||
      replay.matchStatus !== 'unmatched' || protectedMatch(m,replay.matchStatus) ||
      m.videoId !== proof.replayId || m.title !== replay.title || m.channelId !== replay.channelId ||
      m.isShort || m.isPrivate || m.isUnlisted || m.withdrawn || m.matchProof || m.broadcastDates?.length ||
      m.broadcastKeys?.length || m.publishedAtApproximate || m.isApproximate ||
      !(at >= end && at - end <= 7*DAY_MS) || !Number.isSafeInteger(m.durationSeconds) ||
      isOffStreamReplayTitle(m.title) || parseCompilationCalendarWindow(m.title,replay.publishedOn).isCompilation ||
      editSourceList(m.description) || [...explicitDates(m.title + '\n' + m.description)].some(d=>d!==target.date)) return false;

  if (edit && (!streamer.youtubeChannelId || edit.channelId !== streamer.youtubeChannelId ||
      edit.meta.matchProof || edit.meta.broadcastKeys?.length || edit.meta.broadcastDates?.length ||
      edit.meta.isApproximate || edit.meta.publishedAtApproximate ||
      [...edit.title.matchAll(/\[([^\]]+)\]/gu)].some(hit=>clean(hit[1])!==game) ||
      edit.meta.channelId !== edit.channelId || clean(firstLine(edit.meta)) !== game ||
      !(edit.meta.durationSeconds > 0 && edit.meta.durationSeconds <= m.durationSeconds) ||
      !(Date.parse(edit.meta.publishedAt) >= end && Date.parse(edit.meta.publishedAt)-end <= 30*DAY_MS) ||
      edit.meta.isPrivate || edit.meta.isUnlisted || editSourceList(edit.meta.description))) return false;
  const matches = name => clean(name) === game;
  for (const row of all) {
    if (row.broadcastKey === target.broadcastKey || (!edit && row.date !== target.date)) continue;
    if (matches(row.category) || row.changes?.some(c=>matches(c.category))) return false;
  }
  const changes = target.changes || [];
  const first = changes.findIndex(c=>matches(c.category));
  const last = changes.findLastIndex(c=>matches(c.category));
  if (first < 0 || !changes.slice(first,last+1).every(c=>matches(c.category)) ||
      !changes.every((c,i)=>Date.parse(c.at) >= Date.parse(target.startAt) &&
      Date.parse(c.at) < end && (!i || Date.parse(c.at) > Date.parse(changes[i-1].at)))) return false;
  const segment = changes[first];
  const next = changes[last+1];
  const seconds = ((next ? Date.parse(next.at) : end) - Date.parse(segment.at))/1000;
  return seconds >= 1800 && proof.categorySeconds === seconds &&
    Math.abs(m.durationSeconds - seconds) <= Math.min(900,seconds*.05);
}

// A publisher may upload separate game chapters without an air date. Require
// the episode and category in the same recorded segment before comparing rivals.
function officialChapter(video, b, evidence, upload, streamer) {
  if (!b || !streamer.youtubeVodChannelId || video.channelId !== streamer.youtubeVodChannelId ||
      video.meta.channelId !== video.channelId || !/^chzzk:[0-9]+$/.test(b.broadcastKey) ||
      video.meta.isShort || evidence?.replayId || evidence?.peerId || isOffStreamReplayTitle(video.title) ||
      !evidence?.game || !evidence.event || !(video.meta.durationSeconds >= 600)) return false;
  const end = Date.parse(b.endAt);
  const duration = (end - Date.parse(b.startAt)) / 1000;
  if (!(duration > 0 && upload >= end && upload - end <= 3 * 86400000) ||
      replayExceedsSource(video.meta.durationSeconds, duration)) return false;
  const norm = value => String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  const game = norm(evidence.game), event = norm(evidence.event);
  return game.length >= 2 && event.length >= 3 && norm(video.title).includes(game) &&
    norm(video.title).includes(event) && b.changes?.some(row => {
      const name = norm(row.category);
      const named = name === game || name.endsWith(':' + game) ||
        (game.length >= 3 && String(row.category).normalize('NFKC').toLowerCase()
          .startsWith(String(evidence.game).normalize('NFKC').toLowerCase().trim() + ' '));
      return named && norm(row.title).includes(event);
    });
}

// Reuse the official replay identity check; an unverified title-only hint
// cannot become supporting evidence for another video.
async function attachOfficialReplays(store, paths, broadcasts) {
  if (!existsSync(paths.configPath)) return {};
  const { streamer } = JSON.parse(await readFile(paths.configPath, 'utf8'));
  if (!streamer?.youtubeVodChannelId) return streamer || {};
  const { byKey } = await gameEvidence(store, null, streamer, broadcasts);
  for (const b of broadcasts) {
    const replays = [...(byKey.get(b.broadcastKey)?.values() || [])]
      .filter(e => e.kind === 'replay' || e.kind === 'hostReplay').map(({ videoId, title }) => ({ videoId, title }));
    if (replays.length) b.replays = replays;
  }
  return streamer;
}

/**
 * Step 6 Option 1 (`llm_assist`):
 * Export unlinked YouTube edits alongside early/mid/late + clue subtitle excerpts and adaptive-lag broadcasts.
 */
export async function exportVodMatchCandidates(workspaceDir, {
  outPath = '',
  maxEdits = Infinity,
  months = 12,
  rootDir = undefined,
  nowMs = Date.now(),
  vttByVideoId = null,
  execFileFn = defaultExecFile,
  fetchSubtitles = false,
  includeInferred = false,
  peerVods = [],
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const vttCacheDir = join(paths.stateDir, 'vtt-cache');
  const lookbackMonths = Math.max(1, Number(months) || 12);
  const lookbackDays = lookbackMonths === 12 ? 366 : Math.round(lookbackMonths * 30.5);
  const minDate = new Date(nowMs + 9 * 3_600_000 - lookbackDays * DAY_MS).toISOString().slice(0, 10);
  let ytDlpBin = '';
  if (fetchSubtitles && !vttByVideoId) {
    try {
      const binRes = await ensureYtDlpBinary(workspaceDir, { provider: 'subtitle_vtt', execFileFn, nowMs });
      ytDlpBin = binRes.binaryPath || '';
    } catch {
      ytDlpBin = '';
    }
  }

  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const [{ results: editRows }, { results: recordRows }, { results: intervalRows }, { results: curationRows }, { results: relRows }] = await Promise.all([
      store.DB.prepare(
        `SELECT video_id, video_kind, title, published_on, metadata_json, search_text, match_status
         FROM dayline_archive_videos
         WHERE platform = 'youtube' AND video_kind IN ('youtube_edit', 'youtube_short', 'youtube_full_replay')
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
           AND (published_on IS NULL OR published_on >= ?)
         ORDER BY published_on DESC, video_id`
      ).bind(minDate).all(),
      store.DB.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, title, category, details_json
         FROM broadcast_records WHERE ended_ms <= ? ORDER BY local_date DESC, start_at DESC LIMIT 2000`
      ).bind(nowMs).all(),
      store.DB.prepare(`SELECT DISTINCT edit_video_id FROM dayline_vodmatch_intervals WHERE status = 'verified'`).all(),
      store.DB.prepare(`SELECT broadcast_key, display_title, what_happened, scenes_json FROM dayline_curations WHERE withdrawn = 0`).all(),
      store.DB.prepare(`SELECT video_id, local_date, relation FROM dayline_archive_relations WHERE platform = 'youtube' AND relation IN ('broadcast_edit', 'broadcast_replay')`).all(),
    ]);

    const editPubById = new Map((editRows || []).map((r) => [r.video_id, r.published_on || '']));
    const broadcastEditRels = (relRows || []).filter((r) => r.relation === 'broadcast_edit');
    const linkedEdits = new Set(broadcastEditRels.map(r => r.video_id));
    const linkedReplayIds = new Set((relRows || []).filter((r) => r.relation === 'broadcast_replay').map((r) => String(r.video_id)));
    const adaptiveLagDays = computeAdaptiveMaxLagDays(broadcastEditRels, editPubById);

    const verifiedSet = new Set((intervalRows || []).map((r) => String(r.edit_video_id)));
    const curationMap = new Map((curationRows || []).map((c) => [c.broadcast_key, c]));
    const broadcasts = recordRows.map(r => broadcastInfo(r, curationMap));
    const streamer = await attachOfficialReplays(store, paths, broadcasts);
    const hints = await officialReplayHints(store, streamer.youtubeVodChannelId, {includeDetails:true});

    const vttIndex = await buildVttDirIndex(vttCacheDir);
    const editLimit = Number.isFinite(Number(maxEdits)) ? Math.max(0, Number(maxEdits)) : Infinity;
    const includeInferredResolved = Boolean(includeInferred);
    const items = [];
    for (const row of editRows || []) {
      const resolvedStatuses = includeInferredResolved
        ? ['verified', 'verified_broadcast', 'multi_broadcast']
        : ['verified', 'verified_broadcast', 'multi_broadcast', 'inferred'];
      if (resolvedStatuses.includes(row.match_status) || verifiedSet.has(row.video_id)) continue;
      if (row.video_kind === 'youtube_full_replay' && linkedReplayIds.has(row.video_id)) continue;
      if (items.length >= editLimit) break;
      let meta = {};
      try { meta = JSON.parse(row.metadata_json || '{}'); } catch { meta = {}; }
      if (protectedMatch(meta, row.match_status) || (!includeInferredResolved && linkedEdits.has(row.video_id))) continue;
      const pubOn = row.published_on || meta.publishedOn || '';
      const vttText = await fetchVideoVttText(row.video_id, {
        workspaceDir, vttIndex,
        vttCacheDir,
        ytDlpBin,
        execFileFn,
        vttByVideoId,
      });
      const cues = parseVttCues(vttText);
      const transcriptPreview = sampleTranscriptHighlights(cues);
      const series = row.video_kind === 'youtube_edit' && seriesEvidence(broadcasts,row.title,meta,pubOn,cues);
      const compWin = parseCompilationCalendarWindow(row.title || '', pubOn);
      const clues = editClues(row.title, meta.description, peerVods, broadcasts, pubOn);
      const source = editSourceList(withoutMusicCredits(meta.description));
      const pair = row.video_kind === 'youtube_edit' && !source && datedPairEvidence(broadcasts,row.title,meta);
      const datedReplay = publisherSource(source,hints);
      // The sanitized description omits links. Do not let that turn a
      // pending publisher reference into a free-form title-only match.
      const pendingReplayCount = row.video_kind === 'youtube_edit' && source && !source.invalid
        ? [...source.youtube].filter(id => !hints.has(id) && !linkedReplayIds.has(id) &&
          datedReplay?.videoId !== id).length : 0;
      const categoryRun = row.video_kind === 'youtube_edit' && !source && !pair && !compWin.isCompilation &&
        !isOffStreamReplayTitle(row.title) && categoryRunEvidence(broadcasts,row.title,meta);
      const fixtures = row.video_kind === 'youtube_edit' && !source && !pair && !categoryRun &&
        !compWin.isCompilation && !isOffStreamReplayTitle(row.title) && fixtureEvidence(broadcasts,meta);
      const numberedReplays = row.video_kind === 'youtube_edit' && source && !compWin.isCompilation &&
        !isOffStreamReplayTitle(row.title) && numberedReplayEvidence(broadcasts,meta,hints);
      const discussion = row.video_kind === 'youtube_edit' && !source && !compWin.isCompilation &&
        discussionEvidence(broadcasts,meta);
      const timedRun = categoryRun || fixtures || numberedReplays;
      const videoClueCorpus = clues.dateText;
      const {dates:explicitDateClues, dateRanges} = reviewDates(videoClueCorpus);
      const inPublisherRange = date => dateRanges.some(r => r.startDate <= date && date <= r.endDate);
      if (datedReplay) explicitDateClues.add(datedReplay.date);
      const monthDayClues = new Set();
      const addMonthDay = (mo, da) => {
        if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
          monthDayClues.add(`${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`);
        }
      };
      for (const m of videoClueCorpus.matchAll(/(?<![\d년])(\d{1,2})\s*월\s*(\d{1,2})\s*일/g)) {
        addMonthDay(Number(m[1]), Number(m[2]));
      }
      for (const m of videoClueCorpus.matchAll(/(?<![\d./-])(0?[1-9]|1[0-2])\s*[./]\s*(0?[1-9]|[12]\d|3[01])(?![\d./-])/g)) {
        addMonthDay(Number(m[1]), Number(m[2]));
      }
      const inFullLookback = broadcasts.filter((b) => {
        if (!pubOn || !b.date || startsAfterPublication(b, meta)) return false;
        const diff = dateDiffDays(pubOn, b.date);
        return diff != null && diff >= 0 && diff <= MAX_HARD_LOOKBACK_DAYS;
      });
      const compared = inFullLookback.map(b => compareClues(b, clues));
      const inLagWindow = compared.filter((b) => {
        const diff = dateDiffDays(pubOn, b.date);
        return b.ownReference || b.peerOverlap.length || b.sharedTerms.length || b.replayTermsMatched?.length || (diff != null && diff <= adaptiveLagDays)
          || timedRun?.sessions?.some(s=>s.broadcastKey === b.broadcastKey)
          || explicitDateClues.has(b.date) || inPublisherRange(b.date)
          || monthDayClues.has(String(b.date || '').slice(5))
          || (compWin.isCompilation && compWin.startDate && compWin.endDate && b.date >= compWin.startDate && b.date <= compWin.endDate);
      });
      let candidateBroadcasts = inLagWindow.length ? inLagWindow : compared;
      const scoreBroadcastClues = (b) => {
        let s = 0;
        if (compWin.isCompilation && compWin.startDate && compWin.endDate && b.date >= compWin.startDate && b.date <= compWin.endDate) {
          s += 1000;
        }
        if (explicitDateClues.has(b.date) || inPublisherRange(b.date)) s += 500;
        else if (monthDayClues.has(String(b.date || '').slice(5))) s += 250;
        if (timedRun?.sessions?.some(row=>row.broadcastKey === b.broadcastKey)) s += 500;
        if (b.ownReference) s += 5000;
        for (const peer of b.peerOverlap) {
          s += 1200 + Math.min(180, peer.minutes) + (peer.sameCategory ? 250 : 0) + (peer.participantNamed ? 200 : 0);
        }
        s += Math.min(240, (b.sharedTerms.length + (b.replayTermsMatched?.length || 0)) * 60);
        if (b.stageConflict) s -= 300;
        if (b.episode && clues.episode && b.sharedTerms.length) s += b.episode === clues.episode ? 90 : -100;
        const diff = pubOn && b.date ? (dateDiffDays(pubOn, b.date) ?? 366) : 366;
        s += Math.max(0, 30 - Math.min(30, Math.max(0, diff)));
        return s;
      };
      candidateBroadcasts = candidateBroadcasts
        .slice()
        .map(b => ({ candidate: b, score: scoreBroadcastClues(b) }))
        .sort((a, b) => b.score - a.score || String(b.candidate.date).localeCompare(String(a.candidate.date)))
        .map(entry => entry.candidate)
        .slice(0, 35);

      const extractedDateClues = [
        ...[...explicitDateClues].sort(),
        ...[...monthDayClues].sort().map((md) => `MM-DD:${md}`),
      ];
      const numericTokens = [...new Set(
        videoClueCorpus
          .match(/\b\d{1,4}(?:[./:-]\d{1,4}){1,2}\b/g) || [],
      )].slice(0, 12);
      const candidateClues = {
        dates: [...explicitDateClues].sort(),
        ...(dateRanges.length ? {dateRanges} : {}),
        monthDays: [...monthDayClues].sort(),
        numericTokens,
      };
      items.push({
        videoId: row.video_id,
        videoKind: row.video_kind || 'youtube_edit',
        isShort: Boolean(row.video_kind === 'youtube_short' || meta.isShort),
        title: row.title || '',
        publishedOn: pubOn,
        ...(meta.publicationFromFeed ? { publishedAt: meta.publishedAt } : {}),
        durationSeconds: meta.durationSeconds ?? null,
        descriptionExcerpt: String(clues.descriptionExcerpt || meta.description || '').slice(0, 600),
        ...(datedReplay ? {publisherSource:datedReplay} : {}),
        ...(pendingReplayCount ? {pendingReplayCount} : {}),
        peerVods: clues.peerVods,
        peerReferences: clues.peerReferences,
        ...(clues.episode ? { episode: clues.episode } : {}),
        ...(extractedDateClues.length ? { extractedDateClues } : {}),
        ...(candidateClues.dates.length || candidateClues.monthDays.length || candidateClues.numericTokens.length ? { candidateClues } : {}),
        ...(compWin.isCompilation ? { compilationWindow: { startDate: compWin.startDate, endDate: compWin.endDate, kind: compWin.kind } } : {}),
        ...(transcriptPreview ? { transcriptPreview } : {}),
        ...(series ? { seriesEvidence:series } : {}),
        ...(pair ? { datedPair:pair } : {}),
        ...(categoryRun ? {categoryRun} : {}),
        ...(fixtures ? {fixtures} : {}),
        ...(numberedReplays ? {numberedReplays} : {}),
        ...(discussion ? {discussion} : {}),
        candidateBroadcasts,
      });
    }

    const payload = {
      schema: 'cva-dayline.vodmatch-llm-assist.v2',
      generatedAt: new Date(nowMs).toISOString(),
      workspace: paths.root,
      rules: {
        adaptiveLagDays,
        maxLookbackDays: MAX_HARD_LOOKBACK_DAYS,
        longLagRationaleRequiredOverDays: LONG_LAG_RATIONALE_DAYS,
        minLongLagRationaleLength: MIN_LONG_LAG_RATIONALE_LEN,
        requireHighConfidence: true,
        requireSourceEvidence: true,
        contextEvidence: 'Quote game (or subject) and event in both sources and rationale. For a publisher-labelled broadcast date a distinctive event alone can be sufficient. Use replayId only for a verified replay quote. For a spoken event, include openingQuote verbatim from the first 90 seconds, also in the rationale.',
        responseSchema: 'cva-dayline.vodmatch-links.v3',
        forbidFabricatedIntervals: true,
      },
      unlinkedEditCount: items.length,
      items,
    };

    if (outPath) {
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    }
    return payload;
  } finally {
    store.close();
  }
}

async function readCachedCues(workspaceDir, paths, videoId) {
  const vttCacheDir = join(paths.stateDir, 'vtt-cache');
  const vttIndex = await buildVttDirIndex(vttCacheDir, videoId, {includeFragments:false});
  return parseVttCues(await fetchVideoVttText(videoId, {workspaceDir,vttCacheDir,vttIndex}));
}

/**
 * Step 6 Option 1 Apply (`llm_assist`):
 * Persists supported broadcast-level matches within the hard lookback window
 * while strictly rejecting low confidence or fabricated interval timestamps.
 */
export async function applyVodMatchLinks(workspaceDir, inputOrPath, {
  rootDir = undefined,
  peerVods,
  contextPacket,
  blocked = new Set(),
  nowMs = Date.now(),
  verifyPinpoint = true,
  pinpointVerifier = null,
  ytDlpBin = '',
  allowPinpointDownload = true,
} = {}) {
  let raw = inputOrPath;
  if (typeof inputOrPath === 'string') {
    raw = JSON.parse(await readFile(inputOrPath, 'utf8'));
  }
  const links = Array.isArray(raw?.matches) ? raw.matches : (Array.isArray(raw?.links) ? raw.links : []);
  for (const item of links) {
    if (Array.isArray(item?.intervals) && item.intervals.length) {
      throw new Error(`LLM_ASSIST_CANNOT_FABRICATE_INTERVALS:${item.videoId}`);
    }
  }

  const store = await openDaylineStore(workspaceDir, { rootDir });
  try {
    const [{ results: videoRows }, { results: recordRows }, { results: curations }, { results: locked }] = await Promise.all([
      store.DB.prepare(`SELECT video_id, channel_id, title, video_kind, published_on, metadata_json, playback_status, match_status FROM dayline_archive_videos WHERE platform = 'youtube'`).all(),
      store.DB.prepare(`SELECT source, record_id, local_date, title, category, start_at, end_at, details_json FROM broadcast_records`).all(),
      store.DB.prepare(`SELECT broadcast_key, display_title, what_happened, withdrawn, manager_locked FROM dayline_curations`).all(),
      store.DB.prepare(`SELECT edit_video_id AS id, 'verified' AS evidence FROM dayline_vodmatch_intervals WHERE status = 'verified'
        UNION SELECT video_id, evidence FROM dayline_archive_relations WHERE platform='youtube' AND relation IN ('broadcast_replay','broadcast_edit')`).all(),
    ]);

    const saveMatch = async write => store.withTransaction(async () => {
      await write();
      await store.DB.prepare('UPDATE dayline_archive_state SET version = version + 1 WHERE id = 1').run();
    });
    const protectedIds = new Set(locked.filter(r => r.evidence !== 'title').map(r => r.id));
    const linkedIds = new Set(locked.map(r => r.id));
    const videoById = new Map((videoRows || []).map((v) => {
      let meta = {};
      try { meta = JSON.parse(v.metadata_json || '{}'); } catch { meta = {}; }
      return [v.video_id, {
        title: v.title,
        channelId: v.channel_id || meta.channelId,
        videoKind: v.video_kind || meta.videoKind || 'youtube_edit',
        publishedOn: v.published_on || meta.publishedOn || '',
        playbackStatus: v.playback_status || meta.playbackStatus || '',
        matchStatus: v.match_status || meta.matchStatus || '',
        meta,
      }];
    }));
    const curationMap = new Map(curations.map(c => [c.broadcast_key, c]));
    // Protected records are never targets, but still count as rival hypotheses.
    const allBroadcasts = recordRows.map(r => broadcastInfo(r, curationMap));
    const usesContext = links.some(item => item?.contextEvidence !== undefined);
    const paths = resolveWorkspacePaths(workspaceDir);
    const streamer = usesContext ? await attachOfficialReplays(store, paths, allBroadcasts) : {};
    const listedIds = new Set();
    const hints = await officialReplayHints(store, streamer.youtubeVodChannelId,
      {includeDetails:true,reviewHeadings:!!contextPacket,listedIds});
    for (const id of blocked) hints.delete(id);
    if (blocked.size) for (const b of allBroadcasts) {
      if (b.replays) b.replays = b.replays.filter(r=>!blocked.has(r.videoId));
    }
    const overridesFile = join(paths.channelPackDir, 'curation-overrides.json');
    const rejectedDates = usesContext && existsSync(overridesFile)
      ? JSON.parse(await readFile(overridesFile, 'utf8')).rejectedFalseEditRelations : null;
    const broadcasts = recordRows.flatMap((r, index) => {
      const b = allBroadcasts[index];
      const c = curationMap.get(b.broadcastKey);
      const info = JSON.parse(r.details_json || '{}');
      if (info.startAtApproximate || info.isApproximate) b.startApproximate = true;
      if (c?.manager_locked || c?.withdrawn || info.managerLocked || info.withdrawn) {
        b.protected = true;
        return [];
      }
      return [b];
    });
    const validBroadcastDatesByKey = new Map(broadcasts.map(b => [b.broadcastKey, b.date]));
    const validDates = new Set(broadcasts.map(b => b.date));

    let applied = 0;
    let verified = 0;
    let inferred = 0;
    let nullConfirmed = 0;
    let standaloneLocked = 0;
    let curationOverridesUpdated = 0;
    const rejected = [];
    const explicitEditCategoriesPatch = Object.create(null);
    const explicitEditCollabPatch = Object.create(null);
    const rejectedFalseEditRelationsPatch = Object.create(null);
    let runPinpoint = null;
    if (verifyPinpoint !== false) {
      if (typeof pinpointVerifier === 'function') {
        runPinpoint = pinpointVerifier;
      } else {
        try {
          ({ verifyPinpointEditCandidates: runPinpoint } = await import('./vodmatch-vtt.mjs'));
        } catch {
          runPinpoint = null;
        }
      }
    }

    // Check edit evidence against the unchanged replay before writing that
    // replay's own inference. An existing inferred link is not corroboration.
    const isChapter = item => Boolean(item?.videoId && item.contextEvidence?.datedChapter?.replayId === item.videoId);
    for (const item of [...links].sort((a,b)=>Number(isChapter(a))-Number(isChapter(b)))) {
      const videoId = String(item?.videoId || '').trim();
      if (!videoId || !videoById.has(videoId)) {
        rejected.push({ videoId, reason: 'unknown_video' });
        continue;
      }
      const existingVid = videoById.get(videoId);
      if (blocked.has(videoId) || existingVid.playbackStatus === 'withdrawn' || existingVid.meta?.withdrawn === true) {
        rejected.push({ videoId, reason: 'withdrawn_video' });
        continue;
      }

      if (['verified', 'verified_broadcast'].includes(existingVid.matchStatus)) {
        rejected.push({ videoId, reason: 'already_verified' });
        continue;
      }
      // An explicit off-stream review can undo a title-only guess. It must
      // never erase an accepted link, a manager override or verified captions.
      const correctTitle = item.decision === 'standalone_offstream' && existingVid.matchStatus === 'inferred'
        && !existingVid.meta.matchProof && !protectedIds.has(videoId);
      if (protectedMatch(existingVid.meta, existingVid.matchStatus)
        || (!correctTitle && (linkedIds.has(videoId) || existingVid.matchStatus === 'inferred'))) {
        rejected.push({ videoId, reason: 'protected_match' });
        continue;
      }

      const isSeriesOnlyIntent = String(item?.decision || '').trim().toLowerCase() === 'series_activity_only'
        || (item?.seriesOnly === true && (!Array.isArray(item?.broadcastKeys) || item.broadcastKeys.length === 0) && !item?.broadcastKey);
      if (isSeriesOnlyIntent) {
        const seriesActIds = Array.isArray(item?.explicitActivityIds)
          ? [...new Set(item.explicitActivityIds.map((id) => String(id || '').trim()).filter(Boolean))].slice(0, 8)
          : [];
        if (!seriesActIds.length) {
          rejected.push({ videoId, reason: 'missing_series_activity_ids' });
          continue;
        }
        const nextMeta = {
          ...existingVid.meta,
          explicitActivityIds: seriesActIds,
          seriesAttributed: true,
          matchProof: 'series_activity_only',
        };
        await saveMatch(async () => {
          await store.DB.prepare(
            `UPDATE dayline_archive_videos SET metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`,
          ).bind(JSON.stringify(nextMeta), videoId).run();
        });
        existingVid.meta = nextMeta;
        explicitEditCollabPatch[videoId] = seriesActIds;
        if (Array.isArray(item?.explicitCategories) && item.explicitCategories.length) {
          explicitEditCategoriesPatch[videoId] = [...new Set(item.explicitCategories.map((c) => String(c || '').trim()).filter(Boolean))];
        }
        curationOverridesUpdated += 1;
        applied += 1;
        continue;
      }

      const itemExplicitCats = Array.isArray(item?.explicitCategories)
        ? [...new Set(item.explicitCategories.map((c) => String(c || '').trim()).filter(Boolean))]
        : [];
      const itemRejectedDates = [];
      for (const rawD of (Array.isArray(item?.rejectedDates) ? item.rejectedDates : [])) {
        const d = String(rawD || '').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(d)) itemRejectedDates.push(d);
      }
      for (const rawBk of (Array.isArray(item?.rejectedBroadcastKeys) ? item.rejectedBroadcastKeys : [])) {
        const bk = String(rawBk || '').trim();
        const mappedDate = validBroadcastDatesByKey.get(bk) || (/^\d{4}-\d{2}-\d{2}$/.test(bk) ? bk : '');
        if (mappedDate) itemRejectedDates.push(mappedDate);
      }
      const stageCuration = () => {
        if (itemExplicitCats.length) {
          explicitEditCategoriesPatch[videoId] = itemExplicitCats;
          curationOverridesUpdated += 1;
        }
        if (itemRejectedDates.length) {
          rejectedFalseEditRelationsPatch[videoId] = [...new Set([
            ...(rejectedFalseEditRelationsPatch[videoId] || []), ...itemRejectedDates,
          ])];
          curationOverridesUpdated += 1;
        }
      };

      const rawConf = item?.confidence;
      const numConf = typeof rawConf === 'number' ? rawConf : (typeof rawConf === 'string' && /^\d+(?:\.\d+)?$/.test(rawConf.trim()) ? Number(rawConf.trim()) : NaN);
      const confStr = String(rawConf || '').trim().toLowerCase();
      const conf = Number.isFinite(numConf) ? (numConf >= 0.75 ? 'high' : 'low') : confStr;
      const rationaleStr = String(item?.rationale || '').trim();

      const rawKeys = Array.isArray(item?.broadcastKeys) ? item.broadcastKeys.map((k) => String(k || '').trim()).filter(Boolean) : [];
      const rawDates = Array.isArray(item?.broadcastDates) ? item.broadcastDates.map((d) => String(d || '').trim()).filter(Boolean) : [];
      const singleKey = item?.broadcastKey == null ? '' : String(item.broadcastKey).trim();
      const singleDate = item?.broadcastDate == null ? '' : String(item.broadcastDate).trim();
      const decisionStr = String(item?.decision || '').trim().toLowerCase();
      const hasMatchIntent = rawKeys.length > 0 || rawDates.length > 0 || Boolean(singleKey) || Boolean(singleDate)
        || Boolean(decisionStr) || item?.broadcastKey === null || item?.unmatched === true;

      if (!hasMatchIntent && (itemExplicitCats.length || itemRejectedDates.length)) {
        stageCuration();
        continue;
      }


      if (decisionStr === 'standalone_offstream') {
        const lockOk = conf === 'high' || (Number.isFinite(numConf) && numConf >= 0.7);
        if (!lockOk) {
          rejected.push({ videoId, reason: `confidence_${conf || 'missing'}` });
          continue;
        }
        if (rationaleStr.length < 8) {
          rejected.push({ videoId, reason: 'insufficient_standalone_rationale' });
          continue;
        }
        const vidState = videoById.get(videoId);
        const prevMeta = vidState.meta || {};
        const nextMeta = {
          ...prevMeta,
          matchStatus: 'unmatched',
          matchProof: 'llm_standalone_offstream',
          agentStandaloneLocked: true,
          standaloneRationale: rationaleStr.slice(0, 240),
        };
        delete nextMeta.broadcastDates;
        delete nextMeta.broadcastKeys;
        delete nextMeta.verifiedBroadcastDate;
        delete nextMeta.verifiedBroadcastDates;
        await saveMatch(async () => {
          await store.DB.prepare(
            `DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ? AND relation IN ('broadcast_edit', 'broadcast_replay')`
          ).bind(videoId).run();
          await store.DB.prepare(
            `UPDATE dayline_archive_videos SET match_status = 'unmatched', metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
          ).bind(JSON.stringify(nextMeta), videoId).run();
        });
        vidState.meta = nextMeta;
        vidState.matchStatus = 'unmatched';
        stageCuration();
        standaloneLocked += 1;
        continue;
      }

      const isExplicitNull = !rawKeys.length && !rawDates.length && !singleDate
        && ((item?.broadcastKey === null && item?.unmatched !== false) || item?.unmatched === true);

      if (isExplicitNull) {
        if (existingVid.meta.matchProof === 'llm_null_standalone') continue;
        const nullOk = conf === 'high' || (Number.isFinite(numConf) && numConf >= 0.7);
        if (!nullOk) {
          rejected.push({ videoId, reason: `confidence_${conf || 'missing'}` });
          continue;
        }
        const vidState = videoById.get(videoId);
        const prevMeta = vidState.meta || {};
        const nextMeta = {
          ...prevMeta,
          matchStatus: 'unmatched',
          matchProof: 'llm_null_standalone',
        };
        delete nextMeta.broadcastDates;
        delete nextMeta.broadcastKeys;
        delete nextMeta.verifiedBroadcastDate;
        delete nextMeta.verifiedBroadcastDates;
        await saveMatch(async () => {
          await store.DB.prepare(
            `DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ? AND relation IN ('broadcast_edit', 'broadcast_replay')`
          ).bind(videoId).run();
          await store.DB.prepare(
            `UPDATE dayline_archive_videos SET match_status = 'unmatched', metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
          ).bind(JSON.stringify(nextMeta), videoId).run();
        });
        vidState.meta = nextMeta;
        vidState.matchStatus = 'unmatched';
        stageCuration();
        nullConfirmed += 1;
        continue;
      }

      if (conf !== 'high') {
        rejected.push({ videoId, reason: `confidence_${conf || 'missing'}` });
        continue;
      }

      const targetMap = new Map();
      const addTarget = (k, d) => {
        const keyStr = String(k || '').trim();
        const keyKnown = keyStr ? validBroadcastDatesByKey.has(keyStr) : false;
        const resolvedKeyDate = keyKnown ? validBroadcastDatesByKey.get(keyStr) : '';
        const dateStr = String(d || resolvedKeyDate || '').trim();
        const badKey = Boolean(keyStr && (!keyKnown || (dateStr && resolvedKeyDate !== dateStr)));
        if (!dateStr) {
          targetMap.set(`__missing:${keyStr || targetMap.size}`, { broadcastKey: keyStr, broadcastDate: '', badKey });
          return;
        }
        const dedupId = `${dateStr}|${keyStr}`;
        if (!targetMap.has(dedupId)) {
          targetMap.set(dedupId, { broadcastKey: keyStr, broadcastDate: dateStr, badKey });
        }
      };

      if (rawKeys.length || rawDates.length) {
        const count = Math.max(rawKeys.length, rawDates.length);
        for (let idx = 0; idx < count; idx += 1) {
          addTarget(rawKeys[idx] || '', rawDates[idx] || '');
        }
      } else {
        addTarget(singleKey, singleDate);
      }

      const targets = [...targetMap.values()];
      const pubOn = existingVid.publishedOn;
      if (targets.some((t) => t.badKey)) {
        rejected.push({ videoId, reason: 'mismatched_broadcast_key' });
        continue;
      }
      if (!targets.length || targets.some((t) => !t.broadcastDate || !validDates.has(t.broadcastDate))) {
        rejected.push({ videoId, reason: 'missing_broadcast_date' });
        continue;
      }

      if (!item.contextEvidence?.simulcast && new Set(targets.map(t => t.broadcastDate)).size !== targets.length) {
        rejected.push({ videoId, reason: 'ambiguous_same_day' });
        continue;
      }
      let rejectReason = '';
      for (const t of targets) {
        const diff = pubOn ? dateDiffDays(pubOn, t.broadcastDate) : null;
        if (diff == null || diff < 0) {
          rejectReason = 'future_broadcast';
          break;
        }
        if (diff > MAX_HARD_LOOKBACK_DAYS) {
          rejectReason = 'beyond_max_lag_window';
          break;
        }
        if (diff > LONG_LAG_RATIONALE_DAYS && rationaleStr.length < MIN_LONG_LAG_RATIONALE_LEN) {
          rejectReason = 'insufficient_long_lag_rationale';
          break;
        }
      }
      if (rejectReason) {
        rejected.push({ videoId, reason: rejectReason });
        continue;
      }

      const clues = editClues(existingVid.title, existingVid.meta.description, peerVods || [], broadcasts, pubOn);
      // Older saved reviews predate the source-evidence protocol. Never trust a
      // collaborator URL through that compatibility path.
      if (item.contextEvidence !== undefined || peerVods || raw.schema || typeof inputOrPath === 'string' || existingVid.meta.description
        || !rationaleStr || /(?:유일|후보.{0,5}(?:하나|1개)|only candidate|sole candidate|단순 추정)/i.test(rationaleStr)) {
        const hasContext = item.contextEvidence !== undefined;
        const candidates = (hasContext ? allBroadcasts : broadcasts).filter(b =>
          (!contextPacket || targetMap.has(b.date+'|'+b.broadcastKey)) && b.date <= pubOn &&
            dateDiffDays(pubOn, b.date) <= MAX_HARD_LOOKBACK_DAYS && !startsAfterPublication(b, existingVid.meta))
          .map(b => compareClues(b, clues));
        const {dates, hasRange, dateRanges} = reviewDates(clues.dateText);
        // The paired and simultaneous paths verify their sessions independently.
        const checksSessions = contextPacket || item.contextEvidence?.datedPair || (dateRanges.length && item.contextEvidence?.simulcast);
        if (hasRange && !checksSessions && !targets.every(t => clues.ownKeys.includes(t.broadcastKey))) {
          rejected.push({videoId, reason:'date_range_requires_context'});
          continue;
        }
        const comp = parseCompilationCalendarWindow(existingVid.title, pubOn);
        let supported;
        const timedRun = item.contextEvidence?.categoryRun || item.contextEvidence?.fixtures;
        if (contextPacket) {
          const rangeId = item.contextEvidence?.rangeQuote && contextPacket.edits.get(videoId)?.publisherRange?.sourceId;
          const rangeAvailable = rangeId && !blocked.has(rangeId) && !videoById.has(rangeId) && !hints.has(rangeId) &&
            !rejectedDates?.[rangeId]?.length && await replayIsAvailable(store,streamer.channelId,rangeId,targets.map(t=>t.broadcastKey));
          const citedId = item.contextEvidence?.replayIds?.[0];
          const dateOnly = typeof citedId === 'string' && contextPacket.edits.get(videoId)?.publisherSource?.videoId === citedId &&
            !blocked.has(citedId) && !videoById.has(citedId) && !listedIds.has(citedId) && !hints.has(citedId) &&
            !rejectedDates?.[citedId]?.length && !await citationHidden(store,citedId);
          supported = checkHostQuotes(contextPacket,item,existingVid,candidates,allBroadcasts,targets,clues,streamer,
            rejectedDates?.[videoId] || [],hints,rejectedDates,rangeAvailable,dateOnly);
        } else if (item.contextEvidence?.simulcast) {
          const {meta} = existingVid;
          const ids = item.contextEvidence.simulcast;
          const keys = simulcastKeys(candidates,clues,streamer.name,meta.durationSeconds,meta.publishedAt,dates);
          const refused = new Set([...(rejectedDates?.[videoId] || []),...itemRejectedDates]);
          const source = editSourceList(withoutMusicCredits(meta.description));
          if (!keys || Object.keys(item.contextEvidence).length !== 1 || !Array.isArray(ids) ||
              existingVid.videoKind !== 'youtube_edit' || existingVid.playbackStatus !== 'playable' ||
              existingVid.matchStatus !== 'unmatched' || existingVid.channelId !== streamer.youtubeChannelId ||
              !streamer.youtubeChannelId || meta.channelId !== existingVid.channelId ||
              meta.title !== existingVid.title || meta.videoId !== videoId || meta.matchProof ||
              meta.broadcastDates?.length || meta.broadcastKeys?.length || meta.isPrivate || meta.isUnlisted ||
              meta.publishedAtApproximate || meta.isApproximate || comp.isCompilation || source?.invalid || source?.youtube.size ||
              ids.length !== keys.length || targets.length !== keys.length ||
              ids.some((id,i) => id !== clues.peerReferences[i] || !rationaleStr.includes(id)) ||
              targets.some((t,i) => t.broadcastKey !== keys[i] || !rationaleStr.includes(t.broadcastDate) ||
                refused.has(t.broadcastKey) || refused.has(t.broadcastDate) ||
                !store.sqlite.prepare("SELECT 1 FROM dayline_archive_videos WHERE platform='chzzk' AND video_id=? AND playback_status='playable'").get(t.broadcastKey.slice(6))) ||
              [...dates].some(d=>!targets.some(t=>t.broadcastDate===d)) ||
              !await replayIsAvailable(store,streamer.channelId,videoId,keys)) {
            supported = 'context_simulcast_unproven';
          }
        } else if (item.contextEvidence?.discussion) {
          const proof = item.contextEvidence.discussion;
          const {meta} = existingVid;
          const found = discussionEvidence(allBroadcasts,meta);
          const key = targets[0].broadcastKey;
          const rejected = new Set([...(rejectedDates?.[videoId] || []),...itemRejectedDates]);
          if (!found || targets.length !== 1 || key !== found.broadcastKey || Object.keys(item.contextEvidence).length !== 1 ||
              existingVid.videoKind !== 'youtube_edit' || existingVid.playbackStatus !== 'playable' ||
              existingVid.matchStatus !== 'unmatched' || !streamer.youtubeChannelId ||
              existingVid.channelId !== streamer.youtubeChannelId || meta.channelId !== existingVid.channelId ||
              meta.title !== existingVid.title || meta.videoId !== videoId || meta.playbackStatus !== 'playable' ||
              meta.broadcastDates?.length || meta.broadcastKeys?.length || linkedIds.has(videoId) ||
              comp.isCompilation || dates.size || clues.peerReferences.length || clues.ownKeys.length ||
              rejected.has(found.date) || rejected.has(key) || candidates.find(c=>c.broadcastKey===key)?.stageConflict ||
              !['headline','chapter','seconds'].every(k=>proof[k]===found[k] && rationaleStr.includes(String(found[k]))) ||
              !rationaleStr.includes(found.date) || !await replayIsAvailable(store,streamer.channelId,videoId,[key]) ||
              !store.sqlite.prepare("SELECT 1 FROM dayline_archive_videos WHERE platform='chzzk' AND video_id=? AND playback_status='playable'").get(key.slice(6))) {
            supported = 'context_discussion_unproven';
          }
        } else if (item.contextEvidence?.numberedReplays) {
          const proof = item.contextEvidence.numberedReplays;
          const {meta} = existingVid;
          const rejected = new Set([...(rejectedDates?.[videoId] || []),...itemRejectedDates]);
          const run = numberedReplayEvidence(allBroadcasts,meta,hints);
          const keys = targets.map(t=>t.broadcastKey);
          if (!run || Object.keys(item.contextEvidence).length !== 1 || !Array.isArray(proof.replayIds) ||
              existingVid.videoKind !== 'youtube_edit' || existingVid.playbackStatus !== 'playable' ||
              existingVid.matchStatus !== 'unmatched' || !streamer.youtubeChannelId ||
              existingVid.channelId !== streamer.youtubeChannelId || meta.channelId !== existingVid.channelId ||
              meta.title !== existingVid.title || meta.videoId !== videoId || meta.playbackStatus !== 'playable' ||
              meta.matchProof || meta.broadcastDates?.length || meta.broadcastKeys?.length || linkedIds.has(videoId) ||
              comp.isCompilation || dates.size || isOffStreamReplayTitle(meta.title) ||
              proof.replayIds.length !== run.sessions.length || targets.length !== run.sessions.length ||
              !rationaleStr.includes(run.subject) || !rationaleStr.includes(String(run.replaySeconds)) ||
              run.sessions.some((s,i)=>s.broadcastKey!==keys[i] || proof.replayIds[i]!==s.replayId ||
                linkedIds.has(s.replayId) || !rationaleStr.includes(s.date) || rejected.has(s.date) ||
                rejected.has(s.broadcastKey) || candidates.find(c=>c.broadcastKey===s.broadcastKey)?.stageConflict) ||
              !await replayIsAvailable(store,streamer.channelId,videoId,keys) ||
              keys.some(key=>!store.sqlite.prepare("SELECT 1 FROM dayline_archive_videos WHERE platform='chzzk' AND video_id=? AND playback_status='playable'").get(key.slice(6)))) {
            supported = 'context_replay_series_unproven';
          }
        } else if (item.contextEvidence?.datedChapter) {
          const proof = item.contextEvidence.datedChapter;
          const key = targets[0].broadcastKey;
          const target = broadcasts.find(b=>b.broadcastKey===key);
          const replay = videoById.get(proof.replayId);
          const edit = existingVid.videoKind === 'youtube_edit' ? existingVid : null;
          const rejected = [videoId,proof.replayId].flatMap(id=>rejectedDates?.[id] || []).concat(itemRejectedDates);
          if (!target || !replay || targets.length !== 1 || Object.keys(item.contextEvidence).length !== 1 ||
              !/^[\w-]{11}$/.test(proof.replayId) || (!edit && videoId!==proof.replayId) ||
              existingVid.matchStatus !== 'unmatched' || existingVid.playbackStatus !== 'playable' ||
              linkedIds.has(proof.replayId) || linkedIds.has(videoId) || protectedIds.has(proof.replayId) ||
              comp.isCompilation || rejected.includes(key) || rejected.includes(target.date) ||
              [...dates].some(date=>date!==target.date) || clues.peerReferences.length || clues.ownKeys.length ||
              !datedChapterMatches(replay,edit,allBroadcasts,target,proof,rationaleStr,streamer) ||
              !await replayIsAvailable(store,streamer.channelId,proof.replayId,[key]) ||
              (edit && !await replayIsAvailable(store,streamer.channelId,videoId,[key]))) {
            supported = 'context_chapter_unproven';
          }
        } else if (hasContext && (item.contextEvidence?.series || item.contextEvidence?.datedPair || timedRun)) {
          const {meta,channelId,title} = existingVid;
          const rejectedSources = new Set([...(rejectedDates?.[videoId] || []), ...itemRejectedDates]);
          const description = withoutMusicCredits(meta.description);
          if (existingVid.videoKind !== 'youtube_edit' || existingVid.playbackStatus !== 'playable' ||
              !channelId || streamer.youtubeChannelId !== channelId || meta.channelId !== channelId ||
              meta.broadcastDates?.length || meta.broadcastKeys?.length || meta.matchProof ||
              comp.isCompilation || ((item.contextEvidence.series || timedRun) && dates.size) ||
              (timedRun && isOffStreamReplayTitle(title)) || editSourceList(description) ||
              /youtu\.be\/|youtube\.com\/(?:watch|live\/)|chzzk\.naver\.com\/video\//i.test(description) ||
              targets.some(t => rejectedSources.has(t.broadcastDate) || rejectedSources.has(t.broadcastKey))) {
            supported = 'context_source_conflict';
          } else if (timedRun) {
            const fixtures = item.contextEvidence.fixtures;
            const run = fixtures ? fixtureEvidence(allBroadcasts,meta) : categoryRunEvidence(allBroadcasts,title,meta);
            const cites = fields => fields.every(key => run[key] === timedRun[key] && rationaleStr.includes(String(run[key])));
            if (!run || Object.keys(item.contextEvidence).length !== 1 || targets.length !== run.sessions.length ||
                (fixtures ? !cites(['line']) || run.sessions.some(s=>!rationaleStr.includes(s.date))
                  : !cites(['subject','categorySeconds']) || run.recordedLabel !== timedRun.recordedLabel ||
                    (run.recordedLabel && !rationaleStr.includes(run.recordedLabel)) || !rationaleStr.includes(String(run.editSeconds))) ||
                run.sessions.some((s,i) => s.broadcastKey !== targets[i].broadcastKey ||
                  candidates.find(c=>c.broadcastKey===s.broadcastKey)?.stageConflict)) supported = 'context_run_unproven';
          } else if (item.contextEvidence.datedPair) {
            const pair = datedPairEvidence(allBroadcasts,title,meta);
            const citation = item.contextEvidence.datedPair;
            if (!pair || item.contextEvidence.series || candidates.some(b => pair.keys.includes(b.broadcastKey) && b.stageConflict) ||
                pair.subject !== citation.subject ||
                pair.category !== citation.category || targets.length !== 2 ||
                pair.days.some((d,i) => targets[i].broadcastKey !== pair.keys[i] || !rationaleStr.includes(d)) ||
                !rationaleStr.includes(pair.subject) || !rationaleStr.includes(pair.category) ||
                [...dates].some(d => !pair.days.includes(d))) supported = 'context_pair_unproven';
          } else {
            // Re-read the local subtitle, never trust quotes submitted in a packet.
            const series = seriesEvidence(candidates,title,meta,pubOn,await readCachedCues(workspaceDir,paths,videoId));
            if (!seriesSupport(series,targets,item.contextEvidence.series,rationaleStr)) supported = 'context_series_unproven';
          }
        } else if (hasContext) {
          const b = broadcasts.find(b => b.broadcastKey === targets[0].broadcastKey);
          const prior = Array.isArray(rejectedDates?.[videoId]) ? rejectedDates[videoId] : [];
          const upload = Date.parse(existingVid.meta.publishedAt);
          const validChannel = existingVid.videoKind === 'youtube_full_replay'
            ? officialChapter(existingVid, b, item.contextEvidence, upload, streamer) &&
              await replayIsAvailable(store, streamer.channelId, videoId, [b.broadcastKey])
            : (existingVid.videoKind === 'youtube_edit' || existingVid.videoKind === 'youtube_short') &&
              (!streamer.youtubeChannelId || existingVid.channelId === streamer.youtubeChannelId);
          if (!validChannel || existingVid.playbackStatus !== 'playable' || comp.isCompilation ||
              (existingVid.meta.channelId && existingVid.meta.channelId !== existingVid.channelId) ||
              !b || !(Date.parse(b.endAt) <= nowMs) || Date.parse(b.startAt) > upload ||
              (Array.isArray(existingVid.meta.broadcastDates) && existingVid.meta.broadcastDates.some(d => d !== b.date)) ||
              (Array.isArray(existingVid.meta.broadcastKeys) && existingVid.meta.broadcastKeys.some(key => key !== b.broadcastKey)) ||
              itemRejectedDates.includes(b.date) || prior.includes(b.date) || prior.includes(b.broadcastKey)) {
            supported = 'context_source_conflict';
          } else {
            const description = withoutMusicCredits(existingVid.meta.description);
            let source = editSourceList(description);
            // An unavailable replay cannot supply quotes or prove ownership. Only use
            // the publisher's explicit date to corroborate an independently quoted
            // broadcast. A known replay still requires its exact verified identity.
            const cited = source?.datedReplay;
            const id = item.contextEvidence?.replayId;
            const hint = hints.get(id);
            if (hint && (!hint.originalKey || hint.originalKey === b.broadcastKey) &&
                source?.youtube.size === 1 && source.youtube.has(id) && !source.ids.size &&
                !source.invalid && !(source.positions.get(id) >= hint.durationSeconds) &&
                existingVid.meta.durationSeconds > 0 && !replayExceedsSource(existingVid.meta.durationSeconds, hint.durationSeconds) &&
                !replayExceedsSource(hint.durationSeconds, (Date.parse(b.endAt) - Date.parse(b.startAt)) / 1000) &&
                hint.date === b.date && (!cited || cited.date === hint.date)) {
              source = { ...source, labelledDate: hint.date, listing: hint };
            }
            const record = cited && videoById.get(cited.videoId);
            const datedDetail = record && record.channelId === streamer.youtubeVodChannelId &&
              record.videoKind === 'youtube_full_replay' && record.matchStatus === 'unmatched' &&
              !protectedMatch(record.meta,record.matchStatus) && !record.meta.withdrawn &&
              record.playbackStatus === 'playable' && record.publishedOn >= cited.date &&
              !record.meta.matchProof && !record.meta.verifiedBroadcastDate && !record.meta.verifiedIntervals?.length &&
              editSourceList(record.meta.description)?.labelledDate === cited.date &&
              extractTitleDateCandidates(record.title,null).every(date => date === cited.date) &&
              record.meta.durationSeconds > 0 && existingVid.meta.durationSeconds > 0 &&
              !replayExceedsSource(existingVid.meta.durationSeconds, record.meta.durationSeconds) &&
              !replayExceedsSource(record.meta.durationSeconds, (Date.parse(b.endAt)-Date.parse(b.startAt))/1000);
            if (cited && (!record || datedDetail) && !item.contextEvidence?.replayId &&
                !blocked.has(cited.videoId) && !rejectedDates?.[cited.videoId]?.length &&
                (!listedIds.has(cited.videoId) || hints.has(cited.videoId)) &&
                (!hints.get(cited.videoId)?.originalKey || hints.get(cited.videoId).originalKey === b.broadcastKey) &&
                !source.positions.get(cited.videoId) &&
                !await citationHidden(store,cited.videoId)) {
              if (!hints.has(cited.videoId) || hints.get(cited.videoId).date === cited.date) {
                source = { ...source, labelledDate:cited.date, youtube:new Set() };
              }
            }
            const unparsedLink = !source && /(?:youtu\.be\/|youtube\.com\/(?:watch|live\/)|chzzk\.naver\.com\/video\/)/i
              .test(description);
            const local = item.contextEvidence.openingQuote !== undefined && !source && !unparsedLink &&
              (existingVid.videoKind === 'youtube_edit' || existingVid.videoKind === 'youtube_short') && streamer.youtubeChannelId &&
              existingVid.channelId === streamer.youtubeChannelId && existingVid.meta.channelId === streamer.youtubeChannelId
              ? {meta:existingVid.meta, cues:await readCachedCues(workspaceDir,paths,videoId)} : null;
            const position = item.contextEvidence.sourcePosition !== undefined;
            const timed = position || item.contextEvidence.categorySeconds !== undefined;
            const original = videoById.get(id);
            const publishedAfter = v => v && !v.meta.isApproximate && !v.meta.publishedAtApproximate &&
              !v.meta.isPrivate && !v.meta.isUnlisted && !v.meta.withdrawn && broadcastTimestamp(v.meta.publishedAt) >= broadcastTimestamp(b.endAt);
            const conflict = timed && (existingVid.videoKind !== 'youtube_edit' ||
              existingVid.meta.title !== existingVid.title || existingVid.meta.videoId !== videoId ||
              existingVid.meta.channelId !== streamer.youtubeChannelId || !streamer.youtubeChannelId ||
              existingVid.matchStatus !== 'unmatched' || existingVid.meta.matchProof ||
              (description.match(/youtu\.be\/|youtube\.com\/(?:watch|shorts\/|live\/)/gi) || []).length !== 1 ||
              (position ? (!source?.listing || (original && !publishedAfter(original))) :
                (source?.listing?.dateOrigin !== 'description' || !publishedAfter(original))) ||
              !publishedAfter(existingVid) || linkedIds.has(id) || protectedIds.has(id) ||
              rejectedDates?.[id]?.some(d => d === b.date || d === b.broadcastKey) ||
              !await replayIsAvailable(store,streamer.channelId,id,[b.broadcastKey]) ||
              !await replayIsAvailable(store,streamer.channelId,videoId,[b.broadcastKey]));
            supported = unparsedLink || conflict ? 'context_source_conflict'
              : contextSupport(candidates, clues, targets, dates, rationaleStr, item.contextEvidence, source,
                streamer.name, existingVid.videoKind === 'youtube_full_replay', local, existingVid.meta.durationSeconds);
          }
        } else supported = checkSupport(candidates, clues, targets, dates, rationaleStr, comp.isCompilation);
        if (supported) {
          rejected.push({ videoId, reason: supported });
          continue;
        }
      }

      const ytUrl = `https://www.youtube.com/watch?v=${videoId}`;
      const vidState = videoById.get(videoId);
      const prevMeta = vidState.meta;
      const mergedDates = [...new Set([
        ...(Array.isArray(prevMeta?.broadcastDates) ? prevMeta.broadcastDates : []),
        ...targets.map((t) => t.broadcastDate),
      ])].sort();
      const mergedKeys = [...new Set([
        ...(Array.isArray(prevMeta?.broadcastKeys) ? prevMeta.broadcastKeys : []),
        ...targets.map((t) => t.broadcastKey).filter(Boolean),
      ])].sort();
      const relKind = vidState.videoKind === 'youtube_full_replay' ? 'broadcast_replay' : 'broadcast_edit';
      // Layer 2 Pinpoint Verification in Wave 2 (--apply-review / applyVodMatchLinks)
      let pinpointRes = null;
      const canRunPinpoint = relKind === 'broadcast_edit' && runPinpoint && mergedKeys.length >= 1 && mergedKeys.length <= 3;
      if (canRunPinpoint) {
        try {
          pinpointRes = await runPinpoint(workspaceDir, {
            editVideoId: videoId,
            candidateBroadcastKeys: mergedKeys.slice(0, 3),
            rootDir,
            ytDlpBin,
            allowDownload: allowPinpointDownload,
            isShort: vidState.videoKind === 'youtube_short' || Boolean(prevMeta?.isShort),
            maxCandidates: 3,
          });
        } catch {
          pinpointRes = null;
        }
      }
      const verifiedMatches = (pinpointRes?.verified && Array.isArray(pinpointRes.matches) && pinpointRes.matches.length > 0)
        ? pinpointRes.matches.filter((m) => m?.broadcastKey && m?.broadcastDate)
        : [];
      const pinpointDone = Boolean(pinpointRes && !['ffmpeg_unavailable', 'query_audio_unavailable'].includes(pinpointRes.reason));

      let nextMatchStatus;
      let nextMeta;
      if (verifiedMatches.length > 0) {
        const vDates = [...new Set(verifiedMatches.map((m) => m.broadcastDate))].sort();
        const vKeys = [...new Set(verifiedMatches.map((m) => m.broadcastKey))].sort();
        const ppMethod = pinpointRes.method || 'audio';
        const hasIntervals = verifiedMatches.some((m) => Array.isArray(m.intervals) && m.intervals.length > 0);
        nextMatchStatus = (verifiedMatches.length > 1 || vDates.length > 1) ? 'multi_broadcast' : 'verified_broadcast';
        nextMeta = {
          ...prevMeta,
          matchStatus: nextMatchStatus,
          matchProof: `pinpoint_${ppMethod}`,
          broadcastDates: vDates,
          broadcastKeys: vKeys,
          pinpointAttempted: true,
          ...(hasIntervals ? { intervalVerified: true } : {}),
        };
        const nowIso = new Date(nowMs).toISOString();
        await saveMatch(async () => {
          await store.DB.prepare(
            `DELETE FROM dayline_archive_relations WHERE platform = 'youtube' AND video_id = ? AND relation = 'broadcast_edit'`,
          ).bind(videoId).run();
          for (const vm of verifiedMatches) {
            await store.DB.prepare(`
              INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
              VALUES ('youtube', ?, ?, 'broadcast_edit', ?, ?)
              ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET evidence = excluded.evidence
            `).bind(videoId, vm.broadcastDate, ytUrl, `target:${vm.broadcastKey} pinpoint_${ppMethod}:score:${vm.meanScore ?? 0}`).run();
            for (const iv of (Array.isArray(vm.intervals) ? vm.intervals : [])) {
              const ivId = `pp_${createHash('sha1').update(`${videoId}:${vm.sourceVideoId}:${iv.editStartSec}:${iv.sourceStartSec}`).digest('hex').slice(0, 16)}`;
              await store.DB.prepare(`
                INSERT INTO dayline_vodmatch_intervals
                  (interval_id, edit_platform, edit_video_id, source_platform, source_video_id, broadcast_id,
                   source_id, reference_asset_id, edit_start_sec, edit_end_sec, source_start_sec, source_end_sec,
                   attribution_tier, assembly_job_id, assembly_revision, media_signature, status, updated_at)
                VALUES (?, 'youtube', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'cva-dayline-pinpoint', 'v3.0', ?, 'verified', ?)
                ON CONFLICT(interval_id) DO NOTHING
              `).bind(
                ivId,
                videoId,
                vm.sourcePlatform || 'youtube',
                vm.sourceVideoId || '',
                vm.broadcastKey,
                `pinpoint-${ppMethod}`,
                `${vm.sourcePlatform || 'youtube'}:${vm.sourceVideoId || ''}`,
                Number(iv.editStartSec || 0),
                Number(iv.editEndSec || 0),
                Number(iv.sourceStartSec || 0),
                Number(iv.sourceEndSec || 0),
                verifiedMatches.length > 1 ? 'multi_broadcast_segments' : 'single_broadcast_primary',
                `${ppMethod}:score:${vm.meanScore ?? 0}`,
                nowIso,
              ).run();
            }
          }
          await store.DB.prepare(
            `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
          ).bind(nextMatchStatus, JSON.stringify(nextMeta), videoId).run();
        });
        verified += 1;
      } else {
        // The viewer uses status for confidence and the key list for multiplicity.
        nextMatchStatus = !contextPacket && !item.contextEvidence?.simulcast && !item.contextEvidence?.series && !item.contextEvidence?.datedPair && !item.contextEvidence?.categoryRun && !item.contextEvidence?.fixtures && !item.contextEvidence?.numberedReplays && (mergedDates.length > 1 || mergedKeys.length > 1) ? 'multi_broadcast' : 'inferred';
        nextMeta = {
          ...prevMeta,
          matchStatus: nextMatchStatus,
          matchProof: 'llm_assist_high',
          broadcastDates: mergedDates,
          ...(mergedKeys.length ? { broadcastKeys: mergedKeys } : {}),
          ...(pinpointDone ? { pinpointAttempted: true } : {}),
          ...(pinpointRes?.reason ? { pinpointReason: pinpointRes.reason } : {}),
        };
        await saveMatch(async () => {
          for (const t of new Map(targets.map(t=>[t.broadcastDate,t])).values()) {
            const targetPrefix = targets.filter(other=>other.broadcastDate === t.broadcastDate && other.broadcastKey)
              .map(other=>`target:${other.broadcastKey} `).join('');
            const evText = `${targetPrefix}llm_assist:${t.broadcastKey || t.broadcastDate}:${(rationaleStr || 'clue_match').replace(/target:/gi,'').slice(0, 120)}`;
            await store.DB.prepare(`
              INSERT INTO dayline_archive_relations (platform, video_id, local_date, relation, source_url, evidence)
              VALUES ('youtube', ?, ?, ?, ?, ?)
              ON CONFLICT(platform, video_id, local_date, relation) DO UPDATE SET evidence = excluded.evidence
            `).bind(videoId, t.broadcastDate, relKind, ytUrl, evText).run();
          }
          await store.DB.prepare(
            `UPDATE dayline_archive_videos SET match_status = ?, metadata_json = ? WHERE platform = 'youtube' AND video_id = ?`
          ).bind(nextMatchStatus, JSON.stringify(nextMeta), videoId).run();
        });
        inferred += 1;
      }
      vidState.meta = nextMeta;
      vidState.matchStatus = nextMatchStatus;
      linkedIds.add(videoId);
      protectedIds.add(videoId);
      stageCuration();
      applied += 1;
    }

    let packUpdated = false;
    if (Object.keys(explicitEditCategoriesPatch).length > 0 || Object.keys(explicitEditCollabPatch).length > 0 || Object.keys(rejectedFalseEditRelationsPatch).length > 0) {
      const packRes = await syncTaxonomyAndPackFiles(workspaceDir, {
        curationPatch: {
          ...(Object.keys(explicitEditCategoriesPatch).length ? { explicitEditCategories: explicitEditCategoriesPatch } : {}),
          ...(Object.keys(explicitEditCollabPatch).length ? { explicitEditCollabTopics: explicitEditCollabPatch } : {}),
          ...(Object.keys(rejectedFalseEditRelationsPatch).length ? { rejectedFalseEditRelations: rejectedFalseEditRelationsPatch } : {}),
        },
        rootDir,
      });
      packUpdated = Boolean(packRes?.updated);
    }

    return { ok: true, applied, verified, inferred, nullConfirmed, standaloneLocked, curationOverridesUpdated, packUpdated, rejected };
  } finally {
    store.close();
  }
}

/**
 * Build consistent heavy-runtime warning copy for Chzzk-only channels (no YouTube full replay channel).
 */
export function buildChzzkOnlyWarningKo({
  playableCount = 0,
  expiredOrMissingCount = 0,
  adultCount = 0,
  totalHours = 0,
  gpuHoursRange = [0, 0],
  cpuHoursRange = [0, 0],
  sttScope = 'nominated',
} = {}) {
  const scopeLabel = sttScope === 'all' ? '전체 전수' : '유력 후보 우선';
  return [
    `이 채널은 유튜브 풀 다시보기 채널이 없고 치지직 다시보기만 확인됩니다.`,
    `로컬 Whisper(STT · ${scopeLabel})로 재생 가능한 치지직 다시보기 ${playableCount}편(총 ${totalHours}시간)을 전사할 경우`,
    `방송 분량·PC 사양에 따라 어마어마한 시간(GPU: 약 ${gpuHoursRange[0]}~${gpuHoursRange[1]}시간, CPU 단독: 약 ${cpuHoursRange[0]}~${cpuHoursRange[1]}시간~수일)과 높은 CPU/GPU 점유율이 들 수 있습니다.`,
    `(임시 144p 오디오는 편당 약 85MB 병렬 추출·변환 후 즉시 삭제되며 중단 시 체크포인트에서 재개됩니다.`,
    `60일 만료·미보관 ${expiredOrMissingCount}편과 19+ 연령제한 ${adultCount}편은 Whisper로 전사할 수 없어 방송기록·AI 문맥 매칭으로 자동 보완됩니다.)`,
    `권장 기본값은 방송기록·AI 문맥 매칭(--chzzk-match-mode record_ai)이며, Whisper를 실행하려면 --confirm-heavy-stt 를 명시하세요.`,
  ].join(' ');
}

function tokenizeSimpleMatchText(text = '') {
  const toks = String(text || '').normalize('NFKC').toLowerCase().match(/[가-힣a-z0-9]{2,}/g) || [];
  const stop = new Set(['방송', '다시보기', '하이라이트', '편집', '영상', '쇼츠', 'shorts', '클립', '오늘', '진짜', '레전드']);
  return new Set(toks.filter((t) => !/^\d+$/.test(t) && !stop.has(t)));
}

/**
 * Step 6 Option 2 Preflight (`vodmatch-stt-plan`):
 * Counts ONLY playable & non-adult Chzzk VODs, separates expired/adult exclusions,
 * splits GPU vs CPU runtime estimates, and supports `sttScope: 'nominated' | 'all'`.
 */
export async function planLocalSttVodMatch(workspaceDir, {
  months = 3,
  maxBroadcasts = 0,
  sttScope = 'all',
  includeInferred = false,
  rootDir = undefined,
  store: externalStore = null,
  nowMs = Date.now(),
} = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const vttCacheDir = join(paths.stateDir, 'vtt-cache');
  const cachedVtts = existsSync(vttCacheDir)
    ? new Set((await readdir(vttCacheDir)).filter((f) => f.endsWith('.vtt')).map((f) => f.split('.')[0]))
    : new Set();

  const normScope = String(sttScope || 'all').trim().toLowerCase() === 'nominated' ? 'nominated' : 'all';
  const lookbackMonths = Math.max(1, Number(months) || 3);
  const lookbackDays = lookbackMonths === 12 ? 366 : Math.round(lookbackMonths * 30.5);
  const cutoffDate = new Date(nowMs + 9 * 3_600_000 - lookbackDays * DAY_MS).toISOString().slice(0, 10);
  const chzzkExpiryCutoffDate = new Date(nowMs + 9 * 3_600_000 - 60 * DAY_MS).toISOString().slice(0, 10);
  const ownedStore = externalStore ? null : await openDaylineStore(workspaceDir, { rootDir });
  const store = externalStore || ownedStore;
  try {
    const [{ results: records }, { results: edits }, { results: chzzkVods }] = await Promise.all([
      store.DB.prepare(
        `SELECT source, record_id, local_date, start_at, end_at, title, category, details_json
         FROM broadcast_records WHERE local_date >= ? AND ended_ms <= ? AND NOT COALESCE(json_extract(details_json, '$.withdrawn'), 0)
         ORDER BY local_date DESC, start_at DESC`
      ).bind(cutoffDate, nowMs).all(),
      store.DB.prepare(
        `SELECT video_id, title, video_kind, published_on, metadata_json FROM dayline_archive_videos
         WHERE platform = 'youtube' AND video_kind IN ('youtube_edit', 'youtube_short')
           AND COALESCE(playback_status, '') <> 'withdrawn'
           AND COALESCE(json_extract(metadata_json, '$.withdrawn'), 0) <> 1
           AND COALESCE(match_status, 'unmatched') NOT IN (${includeInferred ? `'verified', 'verified_broadcast', 'multi_broadcast'` : `'verified', 'verified_broadcast', 'multi_broadcast', 'inferred'`})`
      ).all(),
      store.DB.prepare(
        `SELECT video_id, playback_status, metadata_json FROM dayline_archive_videos WHERE platform = 'chzzk'`
      ).all(),
    ]);

    const chzzkStatusMap = new Map();
    for (const cv of chzzkVods || []) {
      let cm = {};
      try { cm = JSON.parse(cv.metadata_json || '{}'); } catch { cm = {}; }
      chzzkStatusMap.set(String(cv.video_id), {
        playable: cv.playback_status === 'playable',
        adult: Boolean(cv.playback_status === 'restricted' || cm.adult === true || Number(cm.ageLimit || 0) > 0),
        expired: Boolean(cm.expired === true || cv.playback_status === 'unavailable' || cv.playback_status === 'deleted'),
      });
    }

    const activeEdits = (edits || []).filter((e) => !isStandaloneMusicOrOffstream(e.title || ''));
    const editSignals = activeEdits.map((e) => {
      let m = {};
      try { m = JSON.parse(e.metadata_json || '{}'); } catch { m = {}; }
      return {
        videoId: e.video_id,
        publishedOn: String(e.published_on || m.publishedOn || '').slice(0, 10),
        tokens: tokenizeSimpleMatchText(`${e.title || ''} ${String(m.description || '').slice(0, 240)}`),
      };
    });

    const targets = [];
    const allPlayableTargets = [];
    let expiredOrMissingVodCount = 0;
    let adultVodCount = 0;
    let alreadyCachedVttCount = 0;

    for (const r of records || []) {
      let details = {};
      try { details = JSON.parse(r.details_json || '{}'); } catch { details = {}; }
      const vodId = String(details.originalVodId || (/^[1-9]\d{0,19}$/.test(String(r.record_id)) ? r.record_id : '') || '').trim();
      if (!vodId) {
        expiredOrMissingVodCount += 1;
        continue;
      }
      const cvStatus = chzzkStatusMap.get(vodId);
      const isAdult = Boolean(details.adult === true || Number(details.ageLimit || 0) > 0 || cvStatus?.adult);
      if (isAdult) {
        adultVodCount += 1;
        continue;
      }
      const isExpiredOrUnplayable = Boolean(
        (chzzkVods && chzzkVods.length > 0)
          ? (!cvStatus || !cvStatus.playable || cvStatus.expired)
          : (r.local_date < chzzkExpiryCutoffDate)
      );
      if (isExpiredOrUnplayable) {
        expiredOrMissingVodCount += 1;
        continue;
      }
      if (cachedVtts.has(vodId)) {
        alreadyCachedVttCount += 1;
        continue;
      }
      const sMs = Date.parse(r.start_at);
      const eMs = Date.parse(r.end_at);
      const durationSec = (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) ? Math.round((eMs - sMs) / 1000) : 10_800;
      const bTokens = tokenizeSimpleMatchText(`${r.title || ''} ${r.category || ''} ${(Array.isArray(details.changes) ? details.changes.map((c) => `${c?.title || ''} ${c?.category || ''}`).join(' ') : '')}`);
      let nominationScore = 0;
      for (const ed of editSignals) {
        if (!ed.publishedOn || !r.local_date) continue;
        const lag = dateDiffDays(ed.publishedOn, r.local_date);
        if (lag == null || lag < 0 || lag > 30) continue;
        let overlap = 0;
        for (const t of ed.tokens) if (bTokens.has(t)) overlap += 1;
        if (overlap > 0 || lag <= 7) {
          nominationScore += overlap * 10 + (lag <= 7 ? (8 - lag) : 0);
        }
      }
      const item = { vodId, date: r.local_date, title: r.title || '', durationSec, nominationScore };
      allPlayableTargets.push(item);
      if (normScope === 'all' || nominationScore > 0) {
        targets.push(item);
      }
    }

    if (normScope === 'nominated') {
      targets.sort((a, b) => (b.nominationScore - a.nominationScore) || String(b.date).localeCompare(String(a.date)));
    }
    const nominatedTargets = allPlayableTargets.filter((item) => item.nominationScore > 0);
    const nominatedPlayableHours = Number((nominatedTargets.reduce((acc, t) => acc + t.durationSec, 0) / 3600).toFixed(1));
    const bounded = maxBroadcasts > 0 ? targets.slice(0, maxBroadcasts) : targets;
    const totalHours = Number((bounded.reduce((acc, t) => acc + t.durationSec, 0) / 3600).toFixed(1));
    const gpuLow = totalHours > 0 ? Number(Math.max(0.1, totalHours * 0.08).toFixed(1)) : 0;
    const gpuHigh = totalHours > 0 ? Number(Math.max(0.2, totalHours * 0.18).toFixed(1)) : 0;
    const cpuLow = totalHours > 0 ? Number(Math.max(0.3, totalHours * 0.9).toFixed(1)) : 0;
    const cpuHigh = totalHours > 0 ? Number(Math.max(0.8, totalHours * 2.2).toFixed(1)) : 0;
    const tempAudioMbPerVod = 85;
    const warningKo = buildChzzkOnlyWarningKo({
      playableCount: bounded.length,
      expiredOrMissingCount: expiredOrMissingVodCount,
      adultCount: adultVodCount,
      totalHours,
      gpuHoursRange: [gpuLow, gpuHigh],
      cpuHoursRange: [cpuLow, cpuHigh],
      sttScope: normScope,
    });

    return {
      ok: true,
      requiresConfirmation: true,
      confirmFlag: '--confirm-heavy-stt',
      sttScope: normScope,
      months: lookbackMonths,
      unmatchedEditCount: activeEdits.length,
      playableChzzkVodCount: allPlayableTargets.length,
      nominatedPlayableCount: nominatedTargets.length,
      nominatedPlayableHours,
      expiredOrMissingVodCount,
      adultVodCount,
      alreadyCachedVttCount,
      candidateBroadcastCount: bounded.length,
      totalCandidateCountBeforeCap: targets.length,
      totalAudioHours: totalHours,
      totalPlayableHours: totalHours,
      estimatedWhisperGpuHours: [gpuLow, gpuHigh],
      estimatedWhisperCpuHours: [cpuLow, cpuHigh],
      estimatedRuntimeHoursRange: [gpuLow, cpuHigh],
      estimatedTempAudioMbPerVod: tempAudioMbPerVod,
      warningKo,
      targets: bounded,
      sampleTargets: bounded.slice(0, 10),
    };
  } finally {
    if (ownedStore) ownedStore.close();
  }
}

/**
 * Fast Chzzk 144p MP4 parallel range download -> 16 kHz mono WAV extraction via ffmpeg.
 * Always deletes intermediate MP4 immediately; caller deletes WAV in `finally`.
 */
export async function extractChzzkMonoWav16k(vodId, destWavPath, {
  tempDir = '',
  fetchFn = globalThis.fetch,
  execFileFn = defaultExecFile,
  ffmpegBin = 'ffmpeg',
  maxBytes = 256 * 1024 * 1024,
} = {}) {
  const resolved = await resolveChzzkPublicAudio(vodId, { fetchFn });
  if (!resolved?.ok || (!resolved.url && resolved.transport !== 'hls')) {
    return { ok: false, reason: resolved?.reason || 'resolve_failed', metaRejected: Boolean(resolved?.metaRejected) };
  }
  const workDir = tempDir || dirname(destWavPath);
  await mkdir(workDir, { recursive: true });
  await mkdir(dirname(destWavPath), { recursive: true });
  if (resolved.transport === 'hls') {
    const res = await streamHlsSegmentsToFfmpeg({
      initUrl: resolved.initUrl,
      segments: resolved.segments,
      ffmpegBin,
      captureStdout: false,
      outputArgs: ['-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-y', destWavPath],
      timeoutMs: 600_000,
      fetchFn,
    });
    if (!res.ok) {
      await rm(destWavPath, { force: true }).catch(() => {});
      return { ok: false, reason: res.reason || 'hls_extract_failed' };
    }
    const { size = 0 } = await import('node:fs/promises').then((fs) => fs.stat(destWavPath).catch(() => ({ size: 0 })));
    if (size < 1024) {
      await rm(destWavPath, { force: true }).catch(() => {});
      return { ok: false, reason: 'wav_too_small' };
    }
    return { ok: true, durationSec: resolved.durationSec || 0, contentLength: size, transport: 'hls', wavPath: destWavPath };
  }
  const tmpMp4 = join(workDir, `${vodId}.144p.tmp.mp4`);
  try {
    await downloadWithParallelRange(resolved.url, tmpMp4, {
      maxBytes,
      timeoutMs: 300_000,
      chunkTimeoutMs: 45_000,
      fetchFn,
    });
    await execFileFn(
      ffmpegBin,
      ['-y', '-loglevel', 'error', '-i', tmpMp4, '-vn', '-ac', '1', '-ar', '16000', destWavPath],
      { timeout: 600_000, windowsHide: true },
    );
    return { ok: true, durationSec: resolved.durationSec || 0, contentLength: resolved.contentLength || 0, transport: 'dash', wavPath: destWavPath };
  } catch (err) {
    await rm(destWavPath, { force: true }).catch(() => {});
    return { ok: false, reason: String(err?.message || 'extract_failed').slice(0, 160) };
  } finally {
    await rm(tmpMp4, { force: true }).catch(() => {});
  }
}

/**
 * Step 6 Option 2 Execution (`vodmatch-stt --confirm-heavy-stt`):
 * Refuses unless `confirmHeavyStt === true`. Checkpoints every processed VOD and cleans up temp audio immediately.
 */
async function detectLocalSttBackend(execFileFn) {
  for (const cli of [
    { exe: 'faster-whisper', testArgs: ['--help'], kind: 'faster-whisper-cli' },
    { exe: 'whisper', testArgs: ['--help'], kind: 'whisper-cli' },
  ]) {
    try {
      await execFileFn(cli.exe, cli.testArgs, { timeout: 10_000, windowsHide: true });
      return cli;
    } catch {
      // Probe next backend.
    }
  }
  for (const py of (process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'])) {
    try {
      const { stdout } = await execFileFn(
        py,
        [
          '-c',
          'import importlib.util,sys;print("faster_whisper" if importlib.util.find_spec("faster_whisper") else ("whisper" if importlib.util.find_spec("whisper") else ""))',
        ],
        { timeout: 10_000, windowsHide: true },
      );
      const pkg = String(stdout || '').trim();
      if (pkg === 'faster_whisper' || pkg === 'whisper') {
        return { exe: py, kind: 'python-module', moduleName: pkg };
      }
    } catch {
      // Probe next python interpreter.
    }
  }
  return null;
}

export async function runLocalSttVodMatch(workspaceDir, {
  confirmHeavyStt = false,
  months = 3,
  maxBroadcasts = 10,
  sttScope = 'all',
  rootDir = undefined,
  nowMs = Date.now(),
  transcribeFn = null,
  downloadAndExtractFn = null,
  sttCommand = '',
  autoDetectStt = true,
  execFileFn = defaultExecFile,
  fetchFn = globalThis.fetch,
} = {}) {
  if (confirmHeavyStt !== true) {
    throw new Error('HEAVY_STT_CONFIRMATION_REQUIRED: run `vodmatch-stt-plan` first and pass --confirm-heavy-stt');
  }
  const paths = resolveWorkspacePaths(workspaceDir);
  const vttCacheDir = join(paths.stateDir, 'vtt-cache');
  const tmpAudioDir = join(paths.stateDir, 'stt-audio-tmp');
  const checkpointPath = join(paths.stateDir, 'stt-checkpoint.json');
  await mkdir(vttCacheDir, { recursive: true });
  await mkdir(tmpAudioDir, { recursive: true });

  const plan = await planLocalSttVodMatch(workspaceDir, { months, maxBroadcasts, sttScope, rootDir, nowMs });
  let checkpoint = { completedVodIds: [] };
  if (existsSync(checkpointPath)) {
    try { checkpoint = JSON.parse(await readFile(checkpointPath, 'utf8')); } catch { checkpoint = { completedVodIds: [] }; }
  }
  const doneSet = new Set(checkpoint.completedVodIds || []);
  let transcribed = 0;

  const acquireMonoWav = async (vodId, wavPath) => {
    if (typeof downloadAndExtractFn === 'function') {
      return downloadAndExtractFn({ vodId, destWavPath: wavPath, tempDir: tmpAudioDir });
    }
    return extractChzzkMonoWav16k(vodId, wavPath, { tempDir: tmpAudioDir, fetchFn, execFileFn });
  };

  let effectiveTranscribeFn = typeof transcribeFn === 'function' ? transcribeFn : null;
  const trimmedSttCmd = String(sttCommand || process.env.CVA_DAYLINE_STT_CMD || '').trim();
  let detectedBackend = null;
  if (!effectiveTranscribeFn && trimmedSttCmd) {
    const cmdTokens = trimmedSttCmd.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((t) => t.replace(/^"|"$/g, '')) || [];
    const cmdExe = cmdTokens[0] || '';
    const cmdArgsTemplate = cmdTokens.slice(1);
    if (cmdExe) {
      detectedBackend = { kind: 'custom-cmd', exe: cmdExe };
      effectiveTranscribeFn = async ({ vodId, tempAudioPath }) => {
        const extRes = await acquireMonoWav(vodId, tempAudioPath);
        if (!extRes?.ok) return '';
        const hasPlaceholders = cmdArgsTemplate.some((a) => /\{(?:audio|vttDir|vodId)\}/.test(a));
        const finalArgs = hasPlaceholders
          ? cmdArgsTemplate.map((a) => a.replace(/\{audio\}/g, tempAudioPath).replace(/\{vttDir\}/g, vttCacheDir).replace(/\{vodId\}/g, vodId))
          : [...cmdArgsTemplate, tempAudioPath, vttCacheDir];
        await execFileFn(cmdExe, finalArgs, { timeout: 3_600_000 });
        const generated = (await readdir(vttCacheDir)).filter((f) => f.startsWith(`${vodId}.`) && f.endsWith('.vtt'));
        return generated.length ? readFile(join(vttCacheDir, generated[0]), 'utf8') : '';
      };
    }
  } else if (!effectiveTranscribeFn && autoDetectStt) {
    detectedBackend = await detectLocalSttBackend(execFileFn);
    if (detectedBackend) {
      effectiveTranscribeFn = async ({ vodId, tempAudioPath }) => {
        const extRes = await acquireMonoWav(vodId, tempAudioPath);
        if (!extRes?.ok) return '';
        const outVttPath = join(vttCacheDir, `${vodId}.ko.vtt`);
        if (detectedBackend.kind === 'faster-whisper-cli' || detectedBackend.kind === 'whisper-cli') {
          await execFileFn(detectedBackend.exe, [tempAudioPath, '--language', 'ko', '--output_format', 'vtt', '--output_dir', vttCacheDir], { timeout: 3_600_000 });
        } else if (detectedBackend.moduleName === 'faster_whisper') {
          const pyCode = `import sys; from faster_whisper import WhisperModel; m = WhisperModel("small", compute_type="int8"); segs, _ = m.transcribe(sys.argv[1], language="ko"); fmt=lambda t: f"{int(t//3600):02d}:{int((t%3600)//60):02d}:{t%60:06.3f}"; open(sys.argv[2],"w",encoding="utf-8").write("WEBVTT\\n\\n"+"\\n".join(f"{fmt(s.start)} --> {fmt(s.end)}\\n{s.text.strip()}\\n" for s in segs if s.text.strip()))`;
          await execFileFn(detectedBackend.exe, ['-c', pyCode, tempAudioPath, outVttPath], { timeout: 3_600_000 });
        } else if (detectedBackend.moduleName === 'whisper') {
          await execFileFn(detectedBackend.exe, ['-m', 'whisper', tempAudioPath, '--language', 'ko', '--output_format', 'vtt', '--output_dir', vttCacheDir], { timeout: 3_600_000 });
        }
        const generated = (await readdir(vttCacheDir)).filter((f) => f.startsWith(`${vodId}.`) && f.endsWith('.vtt'));
        return generated.length ? readFile(join(vttCacheDir, generated[0]), 'utf8') : '';
      };
    }
  }

  const targets = Array.isArray(plan.targets) ? plan.targets : (plan.sampleTargets || []);
  const pendingTargets = targets.filter((t) => !doneSet.has(t.vodId));
  const targetVodIds = new Set(targets.map((t) => String(t.vodId)));
  const hasAnyCachedChzzkVtt = existsSync(vttCacheDir)
    && (await readdir(vttCacheDir)).some((f) => f.endsWith('.vtt') && targetVodIds.has(f.split('.')[0]));
  if (typeof effectiveTranscribeFn !== 'function' && pendingTargets.length > 0 && !hasAnyCachedChzzkVtt) {
    throw new Error(
      'LOCAL_STT_TRANSCRIBER_REQUIRED: 로컬 Whisper가 설치되어 있지 않습니다. `pip install faster-whisper` (NVIDIA GPU 권장) 또는 `pip install openai-whisper` 설치 후 다시 실행하거나, `--stt-cmd` (또는 `CVA_DAYLINE_STT_CMD`)를 지정하세요. Whisper 없이 진행하려면 기본 권장 `--chzzk-match-mode record_ai`를 사용하세요.',
    );
  }

  try {
    if (typeof effectiveTranscribeFn === 'function') {
      for (const target of targets) {
        if (doneSet.has(target.vodId)) continue;
        const audioPath = join(tmpAudioDir, `${target.vodId}.16k.wav`);
        try {
          const vttText = await effectiveTranscribeFn({ ...target, tempAudioPath: audioPath, vttCacheDir });
          if (vttText) {
            await writeFile(join(vttCacheDir, `${target.vodId}.ko.vtt`), String(vttText), 'utf8');
            transcribed += 1;
          }
          doneSet.add(target.vodId);
          await writeFile(checkpointPath, JSON.stringify({
            updatedAt: new Date().toISOString(),
            sttScope: plan.sttScope,
            completedVodIds: [...doneSet],
          }, null, 2) + '\n', 'utf8');
        } finally {
          await rm(audioPath, { force: true }).catch(() => {});
        }
      }
    }
  } finally {
    await rm(tmpAudioDir, { recursive: true, force: true }).catch(() => {});
  }

  const alignResult = await runVodMatchVtt(workspaceDir, {
    months,
    rootDir,
    nowMs,
    enableAudio: false,
    skipReplayDownload: true,
    skipEditDownload: false,
  });
  return {
    ok: true,
    confirmed: true,
    sttScope: plan.sttScope,
    detectedSttBackend: detectedBackend?.kind || (transcribeFn ? 'injected' : 'cached-only'),
    plannedBroadcasts: plan.candidateBroadcastCount,
    transcribedCount: transcribed,
    checkpointPath,
    alignResult,
  };
}
