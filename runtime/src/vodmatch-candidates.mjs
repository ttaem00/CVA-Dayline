// Only the caller resolves public CHZZK links. A linked collaborator's clock
// narrows the search, never becomes a broadcast key or a verified interval.
const unrelated = /(?:광고|쿠폰|이벤트\s*기간|발매|출시|할인|협찬|프로모션|음원|배경음|노래|작곡|편곡|저작권|🎵|🎶|music|soundtrack|sponsor|copyright|\bbgm\b|license)/iu;
const dateContext = /방송|다시보기|녹화|생방|원본|촬영|stream|recorded|replay|vod/i;
const popular = /^(?:방송|원본|다시보기|하이라이트|편집본|합방|주간|모음|생방송|오늘|영상|게임|공식|치지직|유튜브|youtube|talk|just|chatting)$/i;
// Labelled stages are different from dates, scores and episode numbers.
const stageNumbers = text => [...String(text || '').matchAll(/(?:메인(?:스(?:토리)?)?|스테이지|챕터|stage|chapter)\s*(\d{1,3})\s*[-–]\s*(\d{1,3})(?![\d-])/giu)]
  .map(([,chapter,stage]) => Number(chapter) + '-' + Number(stage));
const episodeNo = text => String(text).match(/(?:\bep(?:isode)?\.?\s*|#)(\d{1,3})(?!\d)|(?<!\d)(\d{1,3})\s*(?:화|회차|편)(?![가-힣])/i)?.slice(1).find(Boolean);
const compact = text => String(text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const tokens = text => [...new Set(String(text).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu))]
  .filter(t => !popular.test(t) && !/^\d/.test(t));
const timeMs = text => /(?:Z|[+-]\d{2}:\d{2})$/i.test(text) ? Date.parse(text) : NaN;

export function broadcastInfo(row, curation = new Map()) {
  let details;
  try { details = JSON.parse(row.details_json || '{}') || {}; } catch { details = {}; }
  const vodId = details.originalVodId || (/^[1-9]\d*$/.test(row.record_id) ? row.record_id : '');
  const broadcastKey = details.broadcastId || (vodId ? 'chzzk:' + vodId : 'record:' + row.source + ':' + row.record_id);
  const cur = curation.get(broadcastKey);
  const clockKnown = details.clockKnown !== false && details.startApproximate !== true;
  const durationKnown = details.durationKnown !== false && (clockKnown || Number(details.knownDurationSeconds) > 0 || Date.parse(row.end_at) > Date.parse(row.start_at));
  const changes = Array.isArray(details.changes)
    ? details.changes.map(c => ({ at: c?.at, category: c?.category || '', title: String(c?.title || '').slice(0, 180) }))
    : [];
  return {
    broadcastKey, date: row.local_date, startAt: row.start_at, endAt: row.end_at,
    clockKnown, durationKnown,
    ...(Number(details.knownDurationSeconds) > 0 ? { knownDurationSeconds: Number(details.knownDurationSeconds) } : {}),
    title: row.title || '', displayTitle: cur?.display_title || '', category: row.category || '',
    whatHappened: String(cur?.what_happened || '').slice(0, 200),
    ...(changes.length ? { changes } : {}),
  };
}

// Ignore inline soundtrack credits only. A bare URL or any source label
// on that same line remains evidence that must be resolved.
export function withoutMusicCredits(description) {
  return String(description || '').split(/\r?\n/).filter(line =>
    !/^\s*(?:[🎵🎶]\s*)?(?:track|bgm|배경\s*음악|음원|music)\s*[:：]/iu.test(line) ||
    /(?:풀\s*영상|원본|원방송|다시\s*보기|방송분|replay|vod|chzzk\.naver\.com\/video)/iu.test(line) ||
    (line.match(/https?:\/\//gi) || []).length !== 1).join('\n');
}

export function editClues(title, description, peers, broadcasts, publishedOn) {
  const ids = new Set();
  const lines = [];
  const namedFeatures = [];
  for (const line of withoutMusicCredits(description).split('\n')) {
    if (unrelated.test(line)) {
      // Disclaimers can follow an explicit build/test phase. Keep the
      // quoted phase alone. Release/advertisement dates remain excluded.
      const build = line.match(/^\s*(?:[가-힣]{1,5}\s*)?(\[[^\]\n]{2,50}\][^.!?\n]{0,32}?\b(?:CBT|OBT|alpha|beta)\b[^,.\n]{0,10})/iu)?.[1];
      if (build && !unrelated.test(build)) lines.push(build.trim());
      // A quoted map or chapter is a clue. Promotional dates never are.
      const feature = line.match(/(?:지역|챕터|맵|스테이지)\s*[‘“「'"]([\p{L}]{2,24})[’”」'"]/u);
      const label = title.match(/^\s*[\[【]([^\]】]{2,60})[\]】]/u)?.[1];
      if (feature && label && namesSubject(line,label)) namedFeatures.push(quote(feature[1]));
      continue;
    }
    for (const link of line.matchAll(/(?:^|[\s:([<\-])https?:\/\/(?:www\.)?chzzk\.naver\.com\/video\/([1-9]\d{0,19})(?=$|[\s?#/),>])/gi)) {
      ids.add(link[1]);
      const tail = line.slice(link.index + link[0].length).match(/^(?:\s+\/\s+\d{5,15})+/)?.[0];
      for (const id of tail?.match(/\d+/g) || []) ids.add(id);
    }
    const text = line.replace(/https?:\/\/\S+/gi, '').trim();
    if (text && !/@|구독|링크|문의|좋아요|^\d{1,2}:\d\d/.test(text)) lines.push(text);
  }
  const sourceIds = new Set(broadcasts.filter(b => b.broadcastKey.startsWith('chzzk:')).map(b => b.broadcastKey.slice(6)));
  const peerReferences = [...ids].filter(id => !sourceIds.has(id));
  const ownKeys = [...ids].filter(id => sourceIds.has(id)).map(id => 'chzzk:' + id);
  const peerVods = [];
  for (const id of peerReferences) {
    const peer = peers.find(p => String(p.videoId) === id);
    if (!peer?.channelId) continue;
    const start = timeMs(peer.startAt);
    const end = peer.endAt ? timeMs(peer.endAt) : start + Number(peer.durationSeconds) * 1000;
    if (!(end > start && end - start <= 7 * 86400000 && start < Date.parse(publishedOn + 'T23:59:59.999+09:00'))) continue;
    peerVods.push({
      videoId: id, channelName: String(peer.channelName || '').slice(0, 60),
      title: String(peer.title || '').slice(0, 200), category: String(peer.category || '').slice(0, 100),
      startAt: peer.startAt, endAt: new Date(end).toISOString(),
    });
  }
  const dateText = [unrelated.test(title) ? '' : title, ...lines.filter(l => dateContext.test(l) && /\d/.test(l))].join(' ');
  const descriptionExcerpt = lines.filter(l => !/썸네일|팬\s*카페|치지직\s*-|Live Broadcasting|^【\s*】$/i.test(l)).join('\n').slice(0, 500);
  const terms = tokens([String(title).replace(/^\s*【[^】]+】\s*[-–—]/, ''), ...lines.filter(l => /합방|참여|출연|게스트|with|w\.|#/.test(l))].join(' ')).slice(0, 40);
  return { title, dateText, descriptionExcerpt, ...(namedFeatures.length ? {namedFeatures} : {}), peerReferences, peerVods, ownKeys, terms, stages: stageNumbers(title), episode: episodeNo(title) };
}

export function compareClues(b, clues) {
  const parts = [b, ...(b.changes || [])];
  const text = [b.displayTitle, b.whatHappened, ...parts.flatMap(c => [c.title, c.category])].join(' ').normalize('NFKC').toLowerCase();
  const replayTerms = (b.replays || []).map(r => r.title.normalize('NFKC').toLowerCase());
  const sharedTerms = clues.terms.filter(term => text.includes(term));
  const replayTermsMatched = clues.terms.filter(term => replayTerms.some(line => line.includes(term)));
  const peerOverlap = [];
  for (const peer of clues.peerVods) {
    const common = Math.min(timeMs(b.endAt), timeMs(peer.endAt)) - Math.max(timeMs(b.startAt), timeMs(peer.startAt));
    if (!(common >= 60000)) continue;
    const category = compact(peer.category);
    const party = compact(peer.channelName);
    const sameCategory = Boolean(category && !/^(talk|justchatting|소통|저챗|기타|unknown)$/.test(category) &&
      parts.some(c => compact(c.category) === category));
    const participantNamed = party.length >= 2 && compact(text).includes(party);
    peerOverlap.push({ videoId: peer.videoId, minutes: Math.floor(common / 60000), sameCategory, participantNamed });
  }
  const episode = episodeNo(b.title);
  const episodes = [...new Set(parts.map(r => episodeNo(r?.title)).filter(Boolean))];
  const stages = clues.stages?.length ? parts.flatMap(r => stageNumbers(r.title)) : [];
  return {
    ...b, sharedTerms, peerOverlap,
    ...(replayTermsMatched.length ? { replayTermsMatched } : {}),
    ...(episode ? { episode } : {}),
    ...(episodes.length ? { episodes } : {}),
    ...(stages.length && !clues.stages.some(s => stages.includes(s)) ? { stageConflict:true } : {}),
    ...(clues.ownKeys.includes(b.broadcastKey) ? { ownReference: true } : {}),
  };
}

// A localized name and its parenthesized alternate title can look like
// independent clues. Check the original chapter, not a generated summary.
function repeatsTitleLabel(candidate, title, subject, event) {
  const pair = /^\s*[\[【]([^\]】]+)[\]】].*\(([^()]+)\)\s*$/u.exec(String(title).normalize('NFKC'));
  if (!pair) return false;
  const primary = compact(pair[1]), alternate = compact(pair[2]);
  const labels = [compact(subject), compact(event)];
  if (!primary || !alternate || primary === alternate || !labels.includes(primary) || !labels.includes(alternate)) return false;
  return [candidate, ...(candidate.changes || [])].some(row => {
    const text = compact(row.title);
    return labels.includes(compact(row.category)) &&
      (text.includes(primary + alternate) || text.includes(alternate + primary));
  });
}

// A pair of rare words found somewhere in a category or generated summary
// is still weak. For title-only inferences require the same quoted phrase in
// the public edit title, original broadcast title and reviewer's rationale.
function citedTitlePhrase(candidate, clues, unique, rationale) {
  const edit = compact(clues.title);
  const review = compact(rationale);
  const words = String(candidate.title || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  return words.some((word, i) => {
    const next = words[i + 1];
    if (!unique.includes(word) || !unique.includes(next)) return false;
    const phrase = word + next;
    return phrase.length >= 8 && edit.includes(phrase) && review.includes(phrase) &&
      !repeatsTitleLabel(candidate, clues.title, word, next);
  });
}

// Ranking is not proof. Reconstruct support from current records when applying
// a review. Neither model confidence nor the shortlist length is evidence.
export function checkSupport(candidates, clues, targets, dates, rationale, compilation) {
  if (rationale.length < 12) return 'insufficient_rationale';
  for (const target of targets) {
    const pool = candidates.filter(b => b.date === target.broadcastDate && (!target.broadcastKey || b.broadcastKey === target.broadcastKey));
    if (pool.length !== 1) return 'ambiguous_broadcast';
    const b = pool[0];
    if (b.ownReference && !clues.peerReferences.length) continue;
    if (b.stageConflict || (clues.episode && b.episode && b.episode !== clues.episode && !(b.episodes || []).includes(clues.episode))) return 'episode_conflict';
    if (dates.size && !dates.has(b.date) && !compilation) return 'date_conflict';
    const corroborated = c => c.peerOverlap.some(p => p.minutes >= 10 && (p.sameCategory || p.participantNamed));
    if (corroborated(b)) {
      const peers = candidates.filter(c => corroborated(c) && c.peerOverlap.some(p => b.peerOverlap.some(q => p.videoId === q.videoId)));
      if (peers.length === 1 || dates.has(b.date) || b.sharedTerms.some(t => peers.filter(c => c.sharedTerms.includes(t)).length === 1)) continue;
      return 'ambiguous_peer_overlap';
    }
    if (clues.peerReferences.length && !compilation) return 'uncorroborated_peer_link';
    const unique = b.sharedTerms.filter(t => t.length >= 3 && candidates.filter(c => c.sharedTerms.includes(t)).length === 1);
    if (dates.has(b.date) && b.sharedTerms.length) continue;
    if (unique.length && clues.episode && clues.episode === b.episode && unique.some(t => compact(rationale).includes(t))) continue;
    if (unique.length >= 2 && citedTitlePhrase(b, clues, unique, rationale)) continue;
    return 'insufficient_source_evidence';
  }
  return '';
}

// A review may quote a concrete event plus a game, programme or publisher's
// explicit broadcast date. Check the actual text, not generated descriptions,
// adjusted titles, scores, or merely the short list supplied to the reviewer.
const quote = value => typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '') : '';
export const genericSubject = /^(?:talk|unknown|justchatting|게임|소통|저챗|기타|종합게임|미분류|잡담|방송|라이브|토크쇼|일상|다시보기|하이라이트|편집영상|시청자|종합|생방송|업로드)$/i;
const hasQuote = (text, term) => quote(text).includes(term);

function namesSubject(title,subject) {
  const label = String(title || '').normalize('NFKC').toLowerCase();
  const topic = subject.normalize('NFKC').toLowerCase();
  const pos = label.indexOf(topic);
  return pos >= 0 && !/[\p{L}\p{N}]/u.test((label[pos-1] || '') + (label[pos+topic.length] || '')) &&
    !/^\s*(?:말고|아니|대신|제외|\d)/u.test(label.slice(pos+topic.length));
}

// Never use fuzzy substring matching for a series. The short title must be a
// whole label before a subtitle, or both localized names must occur together
// in a timed title for an otherwise unclassified chapter.
function runLabel(row, key, alternate) {
  const label = String(row.category || '').trim();
  const category = compact(label);
  if (category === key) return label;
  const subtitle = /^([^:：]+)[:：]\s*(.+)$/u.exec(label);
  if (subtitle && compact(subtitle[1]) === key && !/\d|\b(?:dlc|edition|part|episode)\b|확장팩|외전|시즌/iu.test(subtitle[2])) return label;
  if (alternate && genericSubject.test(category) && compact(row.title) === key + alternate) return row.title;
}

// For an individual long edit, only take a literal publisher label. A
// description alone also needs a separate action in both titles.
function chapterLabel(title, meta) {
  if (meta.publishedAtApproximate || meta.isApproximate || meta.isShort || meta.actualStartTime ||
      meta.broadcastStartAt || meta.isPrivate || meta.isUnlisted) return;
  const description = String(meta.description || '').trim();
  const text = title + '\n' + description;
  if (unrelated.test(text) || /제공받|리뷰|모음|요약|편집본|체험판|\breview\b|다이제스트|합본|총집편|홍보|#\s*\d/iu.test(text) ||
      /\d\s*(?:년|월|[./~-])\s*\d|방송\s*(?:일자?|날짜)|youtu\.be\/|youtube\.com\/(?:watch|live\/|shorts\/)|chzzk\.naver\.com\/video\//iu.test(text) ||
      /https?:\/\/(?!(?:www\.)?(?:youtube\.com\/playlist\?list=|chzzk\.naver\.com\/live\/))/iu.test(text)) return;
  const episode = /^([^\[\]【】()\n]{4,70})\s+([1-9]\d?)\s*(?:화|편|회)(?:\s*\((?:끝|완결|최종화)\))?$/u.exec(title);
  const tail = /^[^\[\]【】\n]+\s+(?:\[([^\[\]【】\n]{4,70})\]|【([^\[\]【】\n]{4,70})】)$/u.exec(title);
  const declaration = /라는\s*게임|게임\s*(?:명|이름|제목)?\s*[:：]/u;
  if (episode || tail) {
    if (declaration.test(description) || conflictingPart(episode ? episode[1] : title, '')) return;
    if (episode) return {subject:episode[1].trim(), episode:Number(episode[2])};
    return {subject:(tail[1] || tail[2]).trim()};
  }
  if (/[\[\]【】]/u.test(title) || conflictingPart(title, '')) return;
  const named = /^게임\s*(?:명|이름|제목)?\s*[:：]\s*(.+)$/u.exec(description) ||
    /^(.+?)\s*이?라는\s*게임(?:입니다|이에요|을\s*했습니다)[^\n가-힣a-z0-9]*$/iu.exec(description);
  const subject = named?.[1].replace(/\s*\([A-Za-z][A-Za-z0-9 ':-]{2,70}\)$/u,'').trim();
  if (!subject || !/^[\p{L}\p{N} ]{4,70}$/u.test(subject)) return;
  // Preserve the whole object and the first syllable of the action.
  const phrase = /^([가-힣]{2,})(?:을|를)\s+([가-힣])/u.exec(title);
  if (!phrase) return;
  const action = phrase[1] + phrase[2];
  if (compact(subject).includes(action)) return;
  return {subject,action};
}

export const separateRecording = /방송\s*외\s*(?:녹화|촬영|플레이)|(?:비방(?:에서|으로)?|별도(?:로)?|따로)\s*(?:따로\s*)?(?:녹화|촬영|플레이)|\boff[- ]stream\b/iu;

// Count only clocked segments of one unambiguous label. Reject any plausible
// shorter set of sessions, even if another upload has a similar title.
export function categoryRunEvidence(broadcasts, title, meta) {
  const leading = String(title).match(/^\s*[\[【]([^\]】]{2,70})[\]】]/u)?.[1]?.trim();
  if (leading && /[\[【].*[\[【]/u.test(title)) return;
  const chapter = leading ? null : chapterLabel(String(title).trim(), meta);
  // A publisher's episode can be assembled from multiple days. Its number
  // alone says nothing about which days or which version was broadcast.
  const episode = leading && /^\s*[\[【][^\]】]+[\]】]\s*(?:제?\d+\s*(?:화|편)|ep\.?\s*\d+)\s+(.+)$/iu.exec(title);
  const subject = leading || chapter?.subject;
  const key = compact(subject);
  const published = timeMs(meta.publishedAt);
  const seconds = Number(meta.durationSeconds);
  if (separateRecording.test(title+'\n'+(meta.description || ''))) return;
  if (!key || key.length < 4 || genericSubject.test(key) || popular.test(key) || !/\p{L}/u.test(key) ||
      !Number.isFinite(published) || !Number.isSafeInteger(seconds) || seconds < 9000 ||
      (!chapter && conflictingPart(episode ? episode[1] : title, '')) || /#\s*\d|리뷰|하이라이트|다시보기|몰아보기|모음집|비방|녹화본|방송\s*외|오프라인/iu.test(title)) return;
  const alias = String(title).match(/\(([A-Za-z][A-Za-z0-9 ':-]{3,70})\)\s*$/u)?.[1];
  const alternate = alias && compact(alias) !== key && !popular.test(compact(alias)) ? compact(alias) : '';
  const sessions = [];
  let label;
  for (const b of broadcasts) {
    const start = timeMs(b.startAt), end = timeMs(b.endAt);
    if (start > published || end < published - 31 * 86400000) continue;
    const changes = b.changes || [];
    const labels = changes.map(c => runLabel(c,key,alternate));
    if (!labels.some(Boolean)) {
      if (runLabel(b,key,alternate)) return;
      continue;
    }
    if (!(start < end && end <= published) || b.stageConflict || b.managerLocked || b.withdrawn) return;
    if (chapter && (!/^chzzk:[1-9]\d*$/.test(b.broadcastKey) || new Date(start + 9*3600000).toISOString().slice(0,10) !== b.date ||
        (chapter.action && !changes.some((c,i) => labels[i] && compact(c.title).startsWith(chapter.action))))) return;
    let length = 0, last = start - 1;
    for (const [i,c] of changes.entries()) {
      const at = timeMs(c.at);
      if (!(at >= start && at > last && at < end)) return;
      last = at;
      if (!labels[i]) continue;
      if ((chapter || episode) && (compact(c.category) !== key || (length && !labels[i-1]) ||
          ((episode || chapter.episode) && conflictingPart(c.title, '')))) return;
      if (label && compact(label) !== compact(labels[i])) return;
      label = labels[i];
      length += (i+1 < changes.length ? timeMs(changes[i+1].at) : end) - at;
    }
    if (length < 1800000) return;
    sessions.push({broadcastKey:b.broadcastKey,date:b.date,seconds:Math.round(length/1000),start,end,changes});
  }
  sessions.sort((a,b) => a.start - b.start);
  if (!sessions.length || sessions.length > 6 || published - sessions.at(-1).end > 16 * 86400000 ||
      sessions.at(-1).end - sessions[0].start > 8 * 86400000 ||
      sessions.some((s,i) => i && (s.start < sessions[i-1].end || s.date === sessions[i-1].date))) return;
  if (chapter) {
    const last = sessions.at(-1);
    if (published - last.end > 48 * 3600000 || seconds > last.seconds || seconds < last.seconds * .90) return;
    if (chapter.episode) {
      // The upload number and the duration must independently identify the
      // same episode. A missing day, repeat-length rival or split is ambiguous.
      if (sessions.length < 3 || sessions.length !== chapter.episode ||
          sessions.some((s,i) => i && Date.parse(s.date) - Date.parse(sessions[i-1].date) !== 86400000) ||
          sessions.slice(0,-1).some(s => seconds >= s.seconds * .90 && seconds <= s.seconds + 60)) return;
    } else if (sessions.length !== 1) return;
    const {broadcastKey,date} = last;
    return {subject, editSeconds:seconds, categorySeconds:last.seconds, sessions:[{broadcastKey,date,seconds:last.seconds}]};
  }
  const total = sessions.reduce((sum,b)=>sum+b.seconds,0);
  if (episode) {
    // Reject unordered game updates, competing chapter labels and partial runs.
    if (sessions.length < 2 || compact(label) !== key || !namesSubject(meta.description,subject) ||
        meta.isShort || meta.isApproximate || meta.publishedAtApproximate || meta.actualStartTime ||
        meta.broadcastStartAt || meta.isPrivate || meta.isUnlisted ||
        published - sessions.at(-1).end > 7*86400000 || seconds < total*.85) return;
    const versions = [];
    for (const [i,session] of sessions.entries()) {
      if (new Date(session.start + 9*3600000).toISOString().slice(0,10) !== session.date ||
          (i && Date.parse(session.date)-Date.parse(sessions[i-1].date) !== 86400000)) return;
      for (const row of session.changes) {
        if (compact(row.category) !== key) continue;
        const text = String(row.title || '').normalize('NFKC');
        if (!compact(text).includes(key)) continue;
        for (const [,major,minor] of text.matchAll(/(?:^|\s)v?(\d{1,2})\.(\d{1,2})(?=\s|$)/giu)) {
          versions.push({id:session.broadcastKey,value:Number(major)*100+Number(minor)});
        }
      }
    }
    if (new Set(versions.map(v=>v.id)).size < 2 || new Set(versions.map(v=>v.value)).size < 3 ||
        versions.some((v,i)=>i && v.value < versions[i-1].value)) return;
    const publisher = (title+'\n'+meta.description).normalize('NFKC');
    for (const m of publisher.matchAll(/(?:\bv(?:ersion)?|버전)\s*(\d{1,2})\.(\d{1,2})(?!\d)|\b(\d{1,2})\.(\d{1,2})\s*버전/giu)) {
      const value = Number(m[1] || m[3])*100+Number(m[2] || m[4]);
      if (!versions.some(v=>v.value === value)) return;
    }
  }
  if (seconds > total + 60 || seconds < total * (sessions.length === 1 ? .90 : .80) ||
      seconds <= total - Math.min(...sessions.map(s=>s.seconds)) + 180) return;
  return { subject, editSeconds:seconds, categorySeconds:total,
    ...(compact(label) !== key ? {recordedLabel:label} : {}),
    sessions:sessions.map(({broadcastKey,date,seconds})=>({broadcastKey,date,seconds})) };
}

// Resolve every fixture on a publisher's single round line. A pair of team
// names alone cannot distinguish a pre-show, a rematch or a split stream.
export function fixtureEvidence(broadcasts, meta) {
  const lines = withoutMusicCredits(meta.description).normalize('NFKC').split(/\r?\n/).filter(s=>/\s+vs\.?\s+/i.test(s));
  if (lines.length !== 1 || meta.publishedAtApproximate || meta.isApproximate) return;
  const line = lines[0].trim().replace(/^\[(.+)\]$/u,'$1');
  const m = /^(.{3,50}?)\s+(\d{1,3}강|준결승|결승|결승전|준결승전|조별리그|준준결승)\s+(?:[-–]\s*)?(.{5,180})$/iu.exec(line);
  if (!m || unrelated.test(line)) return;
  const event = compact(m[1].replace(/^\d{4}\s+/u,''));
  const published = timeMs(meta.publishedAt);
  const games = m[3].split(/\s*[,，]\s*/u);
  if (!Number.isFinite(published) || !(meta.durationSeconds > 0) || games.length > 4 ||
      event.length < 3 || genericSubject.test(event) || popular.test(event)) return;
  const sessions = [];
  for (const game of games) {
    const pair = /^([\p{L}\p{N}]{2,18})\s+vs\.?\s+([\p{L}\p{N}]{2,18})$/iu.exec(game);
    if (!pair || compact(pair[1]) === compact(pair[2])) return;
    const titles = [pair[1]+'vs'+pair[2],pair[2]+'vs'+pair[1]].map(t=>compact(m[1]+m[2]+t));
    let found;
    for (const b of broadcasts) {
      const start=timeMs(b.startAt), end=timeMs(b.endAt);
      if (start > published || end < published-31*86400000) continue;
      const changes = b.changes || [];
      if (!changes.length && titles.some(t=>compact(b.title).includes(t))) return;
      for (const [i,row] of changes.entries()) {
        if (!titles.some(t=>compact(row.title).includes(t))) continue;
        const category = compact(row.category);
        if (/^(?:talk|justchatting|소통|저챗)$/u.test(category)) continue;
        const at=timeMs(row.at), until=i+1<changes.length ? timeMs(changes[i+1].at) : end;
        if (found || !titles.includes(compact(row.title)) || !category.includes(event) ||
            !(start<=at && at<until && until<=end && end<=published) ||
            /예고|대기|예상|리뷰|하이라이트|다시보기/u.test(row.title) || b.managerLocked || b.withdrawn) return;
        found = {broadcastKey:b.broadcastKey,date:b.date,at,seconds:(until-at)/1000};
      }
    }
    if (!found || sessions.some(s=>s.broadcastKey===found.broadcastKey)) return;
    sessions.push(found);
  }
  if (new Set(sessions.map(s=>s.date)).size!==games.length ||
      sessions.reduce((n,s)=>n+s.seconds,0) < meta.durationSeconds) return;
  sessions.sort((a,b)=>a.at-b.at);
  return {line, sessions:sessions.map(({broadcastKey,date})=>({broadcastKey,date}))};
}

// Two publisher-labelled dates can describe a single overnight stream.
// Offer both only when the dates have independent, unambiguous sessions.
export function datedPairEvidence(broadcasts, title, meta) {
  const lines = String(meta.description || '').normalize('NFKC').split(/\r?\n/)
    .map(s => s.trim()).filter(s => /^(?:원\s*)?방송\s*(?:일자?|날짜)/u.test(s));
  if (lines.length !== 1) return;
  const match = lines[0].match(/^(?:원\s*)?방송\s*(?:일자?|날짜)\s*:{1,2}\s*((?:20)?\d\d)[-./](\d\d?)[-./](\d\d?)\s*[~–]\s*(?:(\d\d?)[-./])?(\d\d?)$/u);
  if (!match) return;
  const [,year,month,day,lastMonth=month,lastDay] = match;
  const date = (m,d) => [2000+Number(year.slice(-2)),m.padStart(2,'0'),d.padStart(2,'0')].join('-');
  const days = [date(month,day),date(lastMonth,lastDay)];
  if (days.some(d => !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0,10) !== d) ||
      Date.parse(days[1])-Date.parse(days[0]) !== 86400000) return;
  const subjects = [...String(title).matchAll(/\[([^\]\n]{3,60})\]/gu)];
  if (subjects.length !== 1) return;
  const subject = subjects[0][1].replace(/\s*#\d+$/,'').trim();
  const key = compact(subject);
  if (key.length < 3 || genericSubject.test(key) || popular.test(key) || !/\p{L}/u.test(key)) return;
  const sessions = [];
  for (const d of days) {
    const start = timeMs(d+'T00:00:00+09:00');
    const relevant = broadcasts.filter(b => b.date === d || (timeMs(b.startAt)<start && timeMs(b.endAt)>start));
    const [b] = relevant;
    if (relevant.length !== 1 || b.date !== d || !b.broadcastKey.startsWith('chzzk:') ||
        !(start <= timeMs(b.startAt) && timeMs(b.startAt) < start+86400000 &&
          timeMs(b.startAt) < timeMs(b.endAt) && timeMs(b.endAt) <= timeMs(meta.publishedAt)) ||
        b.stageConflict || !b.changes?.length) return;
    if (!namesSubject(b.title,subject)) return;
    const categories = [...new Set(b.changes.filter(c =>
      c.category && !genericSubject.test(compact(c.category)) &&
      (compact(c.category) === key || compact(c.title).includes(key))).map(c => c.category))];
    sessions.push({date:d,broadcastKey:b.broadcastKey,categories});
  }
  const common = sessions[0].categories.filter(c => sessions[1].categories.includes(c));
  if (common.length !== 1) return;
  return {subject,category:common[0],days,keys:sessions.map(s=>s.broadcastKey)};
}

// A chronological long edit may span several streams. Durations can rule
// sessions out, but cannot prove a source or supply a playback offset.
export function seriesEvidence(broadcasts, title, meta, publishedOn, cues) {
  const subject = title?.match(/^\s*\[([^\]\n]{2,60})\]/u)?.[1]?.trim();
  const key = compact(subject);
  const duration = meta.durationSeconds;
  if (key.length < 4 || genericSubject.test(key) || popular.test(key) || !/\p{L}/u.test(key) ||
      !Number.isSafeInteger(duration) || duration < 3600 || !cues.length ||
      !(cues.at(-1).endSec >= duration * .9 && cues.at(-1).endSec <= duration + 60) ||
      conflictingPart(title, '')) return;
  const published = timeMs(meta.publishedAt);
  if (!Number.isFinite(published)) return;
  const mentions = c => {
    const category = compact(c.category);
    if (category && !genericSubject.test(category)) return category === key;
    return namesSubject(c.title,subject);
  };
  const sessions = [];
  for (const b of broadcasts) {
    if (b.date > publishedOn || startsAfterPublication(b, meta)) continue;
    const changes = b.changes || [];
    const hits = changes.filter(mentions);
    if (!hits.length && !mentions(b)) continue;
    // Do not silently discard a competing episode with an uncertain duration.
    if (hits.length !== 1 || changes.at(-1) !== hits[0] || b.stageConflict) return;
    const start = timeMs(hits[0].at), end = timeMs(b.endAt);
    if (!(timeMs(b.startAt) <= start && start < end && end <= published)) return;
    sessions.push({ broadcastKey:b.broadcastKey, date:b.date, title:hits[0].title, start, end,
      seconds:Math.floor((end - start) / 1000) });
  }
  sessions.sort((a,b) => a.date.localeCompare(b.date));
  const day = date => Date.parse(date) / 86400000;
  if (sessions.length < 2 || sessions.length > 7 || day(publishedOn) - day(sessions.at(-1).date) > 7 ||
      sessions.some((s,i) => i && (s.start < sessions[i-1].end || day(s.date) !== day(sessions[i-1].date) + 1))) return;
  const total = sessions.reduce((sum,s) => sum + s.seconds, 0);
  const cut = total - duration;
  if (cut < 0 || duration < total * .8 || sessions.some(s => s.seconds <= cut)) return;
  // Only show quotes inside a segment even if all cuts came before or after it.
  // An LLM must still assess continuity and name a distinct event.
  let prefix = 0;
  for (const session of sessions) {
    const end = prefix + session.seconds - cut;
    session.quotes = cues.filter(c => c.startSec >= prefix && c.endSec <= end &&
      /어제|전날|지난\s*방송|이어서|yesterday|previous stream/iu.test(c.text))
      .map(c => ({at:c.startSec, text:c.text.slice(0,180)})).slice(0,16);
    prefix += session.seconds;
  }
  return {subject, sessions};
}

export function seriesSupport(series, targets, evidence, rationale) {
  const event = quote(evidence?.event);
  if (!series || series.sessions.length !== targets.length ||
      series.sessions.some((s,i) => targets[i].broadcastKey !== s.broadcastKey) ||
      quote(series.subject) !== quote(evidence?.subject) ||
      compact(event).length < 4 || !/\p{L}/u.test(event) || genericSubject.test(compact(event)) ||
      /어제|전날|지난방송|이어서|yesterday|previousstream/iu.test(event) ||
      compact(event).includes(compact(series.subject)) || compact(series.subject).includes(compact(event)) || !hasQuote(rationale, event) || !hasQuote(rationale, quote(series.subject))) return false;
  const hits = series.sessions.filter(s => hasQuote(s.title,event));
  return hits.length === 1 && hits[0] !== series.sessions[0] &&
    hits[0].quotes.some(c => c.at === evidence.at && hasQuote(c.text,event));
}

// A numbered part on the upload cannot be attributed to a different part.
function conflictingPart(upload, broadcast) {
  const parts = text => [...String(text).normalize('NFKC').matchAll(
    /(?:\b(part|day|episode|ep)\s*[.#]?\s*(\d{1,4})\b|(?<!\d)(\d{1,4})\s*(일차|일째|회차|회|화|부|편)(?![가-힣]))/giu)]
    .map(([,prefix,n,m,suffix]) => (prefix || suffix).toLowerCase() + Number(n || m));
  const source = parts(broadcast);
  return parts(upload).some(part => !source.includes(part));
}

// Keep unknown clocks in the comparison. Only a timestamp from the publisher's
// feed can rule out another session that began later on the same calendar day.
export function startsAfterPublication(row, video) {
  if (video.publicationFromFeed !== true) return false;
  if (row.clockKnown === false) {
    const pubMs = timeMs(video.publishedAt);
    if (!Number.isFinite(pubMs) || !row.date) return false;
    const pubDateKst = new Date(pubMs + 9 * 3600000).toISOString().slice(0, 10);
    return row.date > pubDateKst;
  }
  return timeMs(row.startAt) > timeMs(video.publishedAt);
}

// Require two independent publisher clues in the same recorded chapter.
// Publication only rules out impossible timings. It never ranks candidates.
export function chapterContextOrigin(broadcasts, video, replay) {
  const bracket = /^\s*\[([^\[\]]{2,60})\]\s*(.+)$/u.exec(video.title);
  const published = timeMs(video.publishedAt);
  if (!bracket || !Number.isFinite(published) || !video.durationSeconds ||
      /(?:합본|모음|총집편|하이라이트|몰아보기|편집본|다이제스트|compilation)/iu.test(video.title)) return null;
  const subject = compact(bracket[1]);
  if (subject.length < 2 || genericSubject.test(subject) || popular.test(subject) || !/\p{L}/u.test(subject)) return null;
  const words = text => String(text).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const [head = '', second = ''] = words(bracket[2]);
  const tags = new Set(withoutMusicCredits(video.description).split(/\s+/u)
    .filter(t => /^#[\p{L}\p{N}]{2,}$/u.test(t)).map(compact));
  const specific = (term, game = subject) => term.length >= 2 && /^\p{L}/u.test(term) &&
    !game.includes(term) && !term.includes(game) && !popular.test(term) &&
    !genericSubject.test(term) && !unrelated.test(term) &&
    !/^(?:[월화수목금토일]요일|주말|저녁|오후|오전|아침|새벽|점심|밤샘|주간|낮방|밤방)$/u.test(term) &&
    !/^(?:신작|플레이|처음|시작|스토리|도전|엔딩|첫인상|마지막|드디어|이벤트|업데이트|라이브|시청자|오늘은|게임방송|다시|시즌|공략|스테이지|챕터|이벤스|무편집|풀버전|part|episode|live|gameplay)$/iu.test(term);
  const phrase = head.length >= 3 ? [head] : [head, second];
  const eventTags = [...tags].filter(term => specific(term));
  const hasPhrase = phrase.every(word => specific(word));
  if (!replay && (subject.length < 6 || !eventTags.length)) return null;
  // Some publishers put both the game and the chapter inside the brackets.
  // The last word must be a distinct event, with the entire preceding category.
  const bracketWords = words(bracket[1]);
  const event = bracketWords.pop() || '';
  const game = bracketWords.join('');
  const combined = replay && video.publicationFromFeed === true && game.length >= 4 &&
    !genericSubject.test(game) && /^(?:\p{L}){3,}$/u.test(event) && specific(event, game);
  if (replay && !hasPhrase && !combined) return null;

  let origin;
  for (const b of broadcasts) {
    const changes = b.details?.changes;
    if (!Array.isArray(changes) || startsAfterPublication(b, video)) continue;
    for (const [i, change] of changes.entries()) {
      if (!change?.category || !change.title) continue;
      const category = compact(change.category);
      const bracketMatch = combined && category === game && words(change.title).includes(event);
      if (!bracketMatch && category !== subject && !(replay && (
          compact(String(change?.category).split(/[:：]/).at(-1)) === subject ||
          (subject.length >= 3 && !/\d/u.test(category) && words(change.category)[0] === subject)))) continue;
      const title = words(change.title);
      const phraseMatch = hasPhrase && title.some((_, j) =>
        phrase.every((word, k) => title[j + k] === word && !category.includes(word)));
      if (replay) {
        if (!phraseMatch && !bracketMatch) continue;
      } else {
        // An isolated hashtag (weekday, mood, time of day) is not an event.
        const hits = eventTags.filter(tag => !category.includes(tag) && title.includes(tag));
        if (!hits.some(tag => (phraseMatch && !phrase.includes(tag)) ||
            hits.some(other => !other.includes(tag) && !tag.includes(other)))) continue;
      }
      // Even an otherwise ineligible earlier rival makes this ambiguous.
      if (origin || b.source !== 'chzzk_vod' || b.details.historySource !== 'chhez' ||
          b.withdrawn || b.managerLocked || b.targetKey !== 'chzzk:' + b.id ||
          conflictingPart(video.title, change.title) || episodeNo(video.title) !== episodeNo(change.title) ||
          stageNumbers(video.title).join() !== stageNumbers(change.title).join()) return null;
      const start = timeMs(change.at);
      const end = timeMs(changes[i + 1]?.at || b.endAt);
      const lag = published - timeMs(b.endAt);
      if (!(start >= timeMs(b.startAt) && end <= timeMs(b.endAt) &&
          (end - start) / 1000 >= video.durationSeconds && lag >= 0 && lag <= 72 * 3600_000)) return null;
      origin = b;
    }
  }
  return origin;
}

// Some publishers cite the event channel's recording of a simulcast. Only link
// the host's own broadcasts. A title collision or overlapping game alone is weak.
export function simulcastKeys(candidates, clues, owner, duration, publishedAt, dates) {
  const name = compact(owner);
  const peers = clues.peerVods;
  if (name.length < 2 || !peers.length || clues.peerReferences.length !== peers.length ||
      clues.ownKeys.length || !(duration > 0) || !Number.isFinite(timeMs(publishedAt))) return null;
  // A channel can be titled with a possessive (e.g. "…의 방송"). Require both
  // a separate author hashtag and an explicit date before accepting the short name.
  const short = String(owner).match(/^([\p{L}\p{N}]{2,})의\s/u)?.[1];
  const signed = short && [...clues.descriptionExcerpt.matchAll(/(?:^|\s)#([\p{L}\p{N}]+)/gu)].some(m=>m[1]===short);
  const keys = [];
  let seconds = 0;
  for (const peer of peers) {
    const title = compact(peer.title);
    const names = peer.title.split(/[^\p{L}\p{N}]+/u).map(compact);
    const byline = names.includes(name) ? name : signed && names.includes(compact(short)) && dates.size === 1 ? compact(short) : '';
    const start = timeMs(peer.startAt);
    const end = timeMs(peer.endAt);
    if (!byline || title.length < byline.length + 6 ||
        peer.title.length >= 200 || end > timeMs(publishedAt) || end - start < 600_000) return null;
    const matches = candidates.filter(b => {
      const open = timeMs(b.startAt), close = timeMs(b.endAt);
      return /^chzzk:[1-9][0-9]*$/.test(b.broadcastKey) && close <= timeMs(publishedAt) &&
        Math.abs(open - start) <= 120_000 && Math.abs(close - end) <= 120_000 &&
        Math.min(end,close) - Math.max(start,open) >= .95 * Math.max(end-start,close-open) &&
        [b,...(b.changes || [])].some(c => compact(c.title) === title);
    });
    if (matches.length !== 1 || matches[0].stageConflict || keys.includes(matches[0].broadcastKey)) return null;
    keys.push(matches[0].broadcastKey);
    seconds += (end-start)/1000;
  }
  return duration <= seconds ? keys : null;
}

// A collaborator's upload is never the target. Require reciprocal credit,
// a second named contributor and a single common clock across every citation.
function peerSession(candidates, b, clues, rationale, evidence, owner) {
  const party = quote(evidence.participant);
  const name = quote(owner);
  const peer = clues.peerVods.find(p => p.videoId === evidence.peerId);
  if (!peer || name.length < 2 || party.length < 2 || name === party ||
      genericSubject.test(party) || popular.test(party) || !hasQuote(peer.title, name) ||
      !hasQuote(peer.title, party) || !hasQuote(b.title, party) || !hasQuote(rationale, party) ||
      !rationale.includes(evidence.peerId) || !rationale.includes(b.date) ||
      !clues.peerVods.some(p => p.channelName !== peer.channelName && quote(p.channelName) !== name &&
        p.channelName.split(/\s+/).some(word => quote(word) === party)) ||
      clues.peerReferences.length !== clues.peerVods.length ||
      b.peerOverlap.length !== clues.peerReferences.length || b.peerOverlap.some(p => p.minutes < 10)) {
    return 'uncorroborated_peer_link';
  }
  return candidates.some(c => c !== b && c.peerOverlap.length) ? 'ambiguous_peer_overlap' : '';
}

// A publisher can name a game in the description while the spoken introduction
// and the scheduled title use the same informal name. Verify both sources on
// one timed segment. Never use the edit's speech as a replay timestamp.
function openingSupport(b, clues, evidence, rationale, local) {
  const {meta,cues} = local;
  if (separateRecording.test(clues.title+'\n'+(meta.description || clues.descriptionExcerpt))) return false;
  const intro = quote(evidence.openingQuote);
  const subject = evidence.game ?? evidence.subject;
  const event = quote(evidence.event);
  const seconds = meta.durationSeconds;
  const published = timeMs(meta.publishedAt);
  if (meta.isShort || meta.isApproximate || meta.publishedAtApproximate ||
      !Number.isSafeInteger(seconds) || seconds < 1800 ||
      !(published >= timeMs(b.endAt) && published - timeMs(b.endAt) <= 7*86400000) ||
      compact(subject).length < 4 || intro.length < 8 || intro.length > 130 ||
      !hasQuote(rationale,intro) ||
      !clues.descriptionExcerpt.split('\n').some(line => namesSubject(line,subject)) ||
      !(cues.at(-1)?.endSec >= seconds*.9 && cues.at(-1).endSec <= seconds+60) ||
      !cues.some(c => c.startSec >= 0 && c.startSec < c.endSec && c.endSec <= 90 && hasQuote(c.text,intro))) return false;
  const changes = b.changes || [];
  const hits = changes.filter(row => namesSubject(row.category,subject));
  const broad = !hits.length;
  if (broad) {
    // The spoken introduction can identify the subject instead of the
    // event. A generic category contributes no corroborating evidence.
    const label = /^\s*[\[【]([^\]】]+)[\]】](.+)$/u.exec(clues.title);
    if (!label || !namesSubject(label[1],subject) || !intro.includes(quote(subject)) ||
        hasQuote(label[1],event) || !tokens(label[2]).some(t=>t===event || t===event+'류') ||
        conflictingPart(clues.title,'') || seconds < 3600) return false;
    hits.push(...changes.filter(row => genericSubject.test(compact(row.category)) &&
      namesSubject(row.title,subject) && namesSubject(row.title,event)));
  } else if (compact(event).length < 4 || !intro.includes(event)) return false;
  if (hits.length !== 1 || !hasQuote(hits[0].title,event)) return false;
  const start = timeMs(hits[0].at);
  const end = timeMs(changes[changes.indexOf(hits[0])+1]?.at || b.endAt);
  const span = (end-start)/1000;
  return changes.every((row,i) => timeMs(row.at) >= timeMs(b.startAt) && timeMs(row.at) < timeMs(b.endAt) &&
    (!i || timeMs(changes[i-1].at) < timeMs(row.at))) && seconds <= span+5 && seconds >= span*(broad ? .9 : .8);
}

// Preserve word boundaries, allowing a space before a sequel number.
function containsCategory(title, category) {
  const words = text => (' ' + text.normalize('NFKC').toLowerCase()
    .replace(/(\p{L})\s+(?=\d)/gu,'$1').replace(/[^\p{L}\p{N}]+/gu,' ').trim() + ' ');
  return words(title).includes(words(category));
}

// A publisher can split a late show after midnight, then start a new show
// the same evening. Only distinguish these when both recorded dates and the
// full replay's running time independently identify the later session.
function citedSession(candidates, target, file, clues, evidence, subject, event, rationale) {
  const category = compact(evidence.category);
  const seconds = evidence.categorySeconds;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(file.date) || !Number.isFinite(Date.parse(file.date)) ||
      !category || genericSubject.test(category) || !Number.isSafeInteger(seconds) ||
      !Number.isSafeInteger(file.durationSeconds) || file.durationSeconds < seconds * .8 ||
      file.durationSeconds > seconds || subject.length < 4 || event.length < 3 ||
      ![file.videoId,file.date,String(seconds),String(file.durationSeconds)].every(s=>rationale.includes(s)) ||
      !compact(rationale).includes(category) || ![subject,event].every(term=>hasQuote(file.title,term) && hasQuote(clues.title,term))) return false;

  const midnight = timeMs(file.date+'T00:00:00+09:00');
  const sameDay = candidates.filter(b=>b.date===file.date || (b.date<file.date && timeMs(b.endAt)>midnight));
  const rivals = sameDay.filter(b=>b!==target).sort((a,b)=>timeMs(a.startAt)-timeMs(b.startAt));
  if (!rivals.length || rivals.at(-1).date!==file.date ||
      !(timeMs(rivals.at(-1).endAt)<timeMs(target.startAt))) return false;
  const label = row => String(row.title).normalize('NFKC')
    .match(/^(?:[^\d\n]{0,30}\]\s*)?(\d\d)[./-](\d\d)(?=\s|$|\()/u)?.slice(1).join('-');
  const previousDate = new Date(Date.parse(file.date)-86400000).toISOString().slice(0,10);
  const nextDate = new Date(Date.parse(file.date)+86400000).toISOString().slice(0,10);
  if (candidates.some(row =>
    (row.date===previousDate && !Number.isFinite(timeMs(row.endAt))) ||
    (row.date===nextDate && (label(row)===file.date.slice(5) ||
      (timeMs(row.startAt)-timeMs(target.endAt)<=180000 && row.changes?.some(c=>compact(c.category)===category)))))) return false;
  if (label(target)!==file.date.slice(5) || !hasQuote(target.title,event)) return false;
  // Count every part of an interrupted overnight show, including the
  // pre-midnight portion and any recording gaps, against the alternative.
  let rivalSeconds=0;
  for (const [i,row] of rivals.entries()) {
    if (label(row)!==previousDate.slice(5) || !hasQuote(row.title,subject)) return false;
    if (i) {
      const gap=(timeMs(row.startAt)-timeMs(rivals[i-1].endAt))/1000;
      if (!(gap>=0 && gap<=180) || row.title!==rivals[i-1].title) return false;
      rivalSeconds+=gap;
    }
  }
  for (const row of sameDay) {
    const changes=row.changes || [];
    const start=timeMs(row.startAt), end=timeMs(row.endAt);
    if (!/^chzzk:[1-9]\d*$/.test(row.broadcastKey) || !changes.length ||
        !(start>=(row.date===file.date ? midnight : midnight-86400000) && start<midnight+86400000 && start<end) ||
        !changes.every((c,i)=>quote(c.category) && timeMs(c.at)>=start && timeMs(c.at)<end &&
          (i ? timeMs(changes[i-1].at)<timeMs(c.at) : timeMs(c.at)-start<=180000))) return false;
    const segments=changes.filter(c=>compact(c.category)===category);
    if (segments.length!==1 || !hasQuote(segments[0].title,event)) return false;
    const next=changes[changes.indexOf(segments[0])+1];
    const duration=((next ? timeMs(next.at) : end)-timeMs(segments[0].at))/1000;
    if (row===target && duration!==seconds) return false;
    if (row!==target) rivalSeconds+=duration+(timeMs(changes[0].at)-start)/1000;
  }
  return rivalSeconds+180 < file.durationSeconds;
}

// A timestamped link into a trimmed replay bounds where the edit could have
// started. It does not prove a frame-level alignment. Require two independent
// title changes, one quoted by the editor and one by the replay publisher.
function citedTransition(candidates, b, file, clues, evidence, subject, event, rationale, duration) {
  const offset = evidence.sourcePosition;
  const open = timeMs(b.startAt), close = timeMs(b.endAt);
  const omitted = (close-open)/1000 - file.durationSeconds;
  if (!Number.isSafeInteger(offset) || offset <= 0 || !Number.isSafeInteger(duration) || duration <= 0 ||
      offset+duration > file.durationSeconds || !(omitted >= 0 && omitted <= file.durationSeconds / 4) ||
      file.date !== b.date || ![file.date,file.videoId,String(offset)].every(s=>rationale.includes(s)) ||
      subject.length < 4 || event.length < 6 || !hasQuote(file.title,event) ||
      !clues.descriptionExcerpt.split(/\s+/u).some(t=>quote(t)==='#'+subject) ||
      ![clues.title,...clues.descriptionExcerpt.split('\n').filter(t=>!t.includes('#'))].some(t=>hasQuote(t,subject))) return false;
  const titles = b.changes || [];
  const midnight = timeMs(b.date+'T00:00:00+09:00');
  if (candidates.some(c=>c!==b && (c.date===b.date || (timeMs(c.startAt)<midnight && timeMs(c.endAt)>midnight) ||
      [c,...(c.changes || [])].some(r=>hasQuote(r.title,subject) || hasQuote(r.title,event))))) return false;
  const matches = titles.filter(row=>hasQuote(row.title,subject));
  if (matches.length !== 1) return false;
  const first = matches[0], at = timeMs(first.at);
  const end = timeMs(titles[titles.indexOf(first)+1]?.at);
  const earliest = open + offset*1000, latest = earliest + omitted*1000;
  return at>=open && end<=close && (end-at)>=duration*1000 &&
    earliest<end && latest+duration*1000>at &&
    titles.some(row=>timeMs(row.at)>=end && timeMs(row.at)<close && hasQuote(row.title,event));
}

export function matchesPublisherPart(candidates, b, part) {
  if (!part) return true;
  const sameDay = candidates.filter(c => c.date === b.date).sort((a,b) => timeMs(a.startAt) - timeMs(b.startAt));
  return sameDay.length <= 1 || (sameDay[part-1]?.broadcastKey === b.broadcastKey &&
    sameDay.every((row,i) => timeMs(row.startAt) < timeMs(row.endAt) &&
      (!i || timeMs(sameDay[i-1].endAt) <= timeMs(row.startAt))));
}

export function contextSupport(candidates, clues, targets, dates, rationale, evidence, source, owner, recordedChapter = false, local = null, editDuration) {
  const subject = quote(evidence?.game ?? evidence?.subject);
  const event = quote(evidence?.event);
  const replayId = evidence?.replayId;
  const dated = source?.labelledDate;
  if (targets.length !== 1 || !targets[0].broadcastKey || !evidence || typeof evidence !== 'object' ||
      (evidence.game != null && evidence.subject != null) || rationale.length < 12 ||
      (replayId != null && (typeof replayId !== 'string' || !/^[\w-]{11}$/.test(replayId)))) return 'invalid_context_evidence';
  if (evidence.peerId != null) {
    const choices = candidates.filter(c => c.broadcastKey === targets[0].broadcastKey && c.date === targets[0].broadcastDate);
    if (choices.length !== 1 || source?.invalid || source?.youtube.size || subject || event ||
        (dates.size && (dates.size !== 1 || !dates.has(choices[0].date))) ||
        source?.dates.some(d => d !== choices[0].date) || clues.ownKeys.some(k => k !== choices[0].broadcastKey)) {
      return 'context_source_conflict';
    }
    return peerSession(candidates, choices[0], clues, rationale, evidence, owner);
  }
  const translation = evidence.editQuote != null || evidence.broadcastQuote != null;
  const editQuote = quote(evidence.editQuote);
  const broadcastQuote = quote(evidence.broadcastQuote);
  const terms = translation ? [editQuote,broadcastQuote] : subject ? [subject, event] : [event];
  // Short tags are usable only as independent publisher evidence for a specific category.
  const shortTag = /^[가-힣]{2}$/u.test(event) && subject.length >= 6 && !translation && !replayId &&
    hasQuote(clues.title, subject) && clues.descriptionExcerpt.split(/\s+/u).includes('#' + event);
  // A pair of short words only counts if the edit puts them together and
  // the observed title and a bounded game label independently corroborate it.
  const brief = !translation && !replayId && !dated && /^[가-힣]{2}$/u.test(event) &&
    !/^(?:새벽|오후|오전|아침|점심|저녁|주말|주간|게임|숙제|후기|일정|예고|오늘|내일|합방|시작|종료)$/u.test(event) &&
    /^[가-힣]{2,}$/u.test(subject);
  const paired = brief && (hasQuote(clues.title, event+subject) || hasQuote(clues.title, subject+event));
  const spoken = evidence.openingQuote !== undefined;
  // A numeric string alone is not a topic. Accept a publisher's explicit
  // hashtag only when the same code is in the referenced replay and a
  // time-stamped title for that exact game. Never treat it as a date.
  const hasCode = text => String(text || '').normalize('NFKC').split(/[^\p{L}\p{N}]+/u).includes(event);
  const tagged = subject.length >= 4 && !translation && replayId && source?.listing?.videoId === replayId &&
    source.listing.date === dated && source.youtube?.has(replayId) && /^\d{6,12}$/.test(event) &&
    !/^(?:19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(event) &&
    hasQuote(clues.title,subject) && clues.descriptionExcerpt.split(/\s+/u).includes('#'+event) &&
    hasCode(source.listing.title) && hasQuote(source.listing.title,subject);
  const namedFeature = !translation && !source && !replayId && !dates.size && subject &&
    clues.namedFeatures?.length === 1 && clues.namedFeatures[0] === event &&
    quote(clues.title.match(/^\s*[\[【]([^\]】]+)[\]】]/u)?.[1]) === subject &&
    !/^(?:신규|게임|업데이트|추가|지역|확장|신작|챕터|스토리|시즌|이벤트)$/u.test(event);
  const citedDetail = source?.listing?.dateOrigin === 'description';
  if (citedDetail && (!replayId || !dated || source.listing.videoId !== replayId || source.listing.date !== dated ||
    !source.youtube?.has(replayId) || !subject || translation)) return 'context_source_conflict';
  if ((translation ? (!dated || !!subject || !!event || !!replayId || editQuote.length < 2 ||
          broadcastQuote.length < 2 || (editQuote !== broadcastQuote && Math.max(editQuote.length,broadcastQuote.length)<4) ||
          !rationale.includes(dated) || rationale.length < 28) :
        ((!subject && !dated) || (subject && (subject.length < 2 || event.includes(subject) || subject.includes(event))) ||
          (!shortTag && !paired && !(brief && spoken) && !namedFeature && event.length < (citedDetail && subject.length >= 4 ? 2 : (subject || dated ? 3 : 5))))) || /^(?:\d+(?:회차?|판|편|화|부)|ep\d+)$/i.test(event) ||
      terms.some(term => term.length > 80 || (!(tagged && term === event) && !/\p{L}/u.test(term)) ||
        genericSubject.test(term) || popular.test(term) || unrelated.test(term) || !hasQuote(rationale, term))) {
    return 'insufficient_context_evidence';
  }
  const target = targets[0];
  const matches = candidates.filter(c => c.broadcastKey === target.broadcastKey && c.date === target.broadcastDate);
  if (matches.length !== 1) return 'ambiguous_broadcast';
  const b = matches[0];
  const part = source?.datedReplay?.part;
  if (!matchesPublisherPart(candidates,b,part)) return 'part_conflict';
  if ((dates.size && (dates.size !== 1 || !dates.has(b.date))) ||
      (dated && dated !== b.date) || source?.dates?.some(d => d !== b.date)) return 'date_conflict';
  if (b.stageConflict || (clues.episode && b.episode && clues.episode !== b.episode)) return 'episode_conflict';
  if (source?.invalid || clues.peerReferences.length || clues.ownKeys.some(key => key !== b.broadcastKey) ||
      [...(source?.ids ?? [])].some(id => 'chzzk:' + id !== b.broadcastKey) ||
      [...(source?.listed?.values() ?? [])].some(day => day && day !== b.date.slice(-2)) ||
      [...(source?.youtube ?? [])].some(id => id !== replayId)) return 'context_source_conflict';
  if (shortTag && ![b, ...(b.changes || [])].some(row => quote(row.category) === subject &&
      String(row.title || '').split(/[^\p{L}\p{N}]+/u).includes(event))) return 'insufficient_context_evidence';
  if (tagged && !b.changes?.some(row => timeMs(row.at) >= timeMs(b.startAt) &&
      timeMs(row.at) < timeMs(b.endAt) && quote(row.category) === subject &&
      hasCode(row.title))) return 'insufficient_context_evidence';
  if (paired && !b.changes?.some(row => timeMs(row.at) >= timeMs(b.startAt) &&
      timeMs(row.at) < timeMs(b.endAt) && tokens(row.category || '').includes(subject) &&
      terms.every(term => hasQuote(row.title, term)))) return 'insufficient_context_evidence';
  if (namedFeature) {
    const matches = row => quote(row.category) === subject;
    if (!b.changes?.some(row => matches(row) && timeMs(row.at) >= timeMs(b.startAt) &&
        timeMs(row.at) < timeMs(b.endAt) && tokens(row.title).includes(event) &&
        hasQuote(row.title,subject))) return 'insufficient_context_evidence';
    if (candidates.some(c => c !== b && [c,...(c.changes || [])].some(matches))) return 'ambiguous_context';
  }
  if (evidence.sourcePosition !== undefined) {
    return !recordedChapter && !translation && !citedDetail && source?.listing?.videoId === replayId && replayId &&
      !source.ids.size && source.youtube.size === 1 && source.positions.get(replayId) === evidence.sourcePosition &&
      Object.keys(evidence).length === 4 && !dates.size && !source.dates.length &&
      citedTransition(candidates,b,source.listing,clues,evidence,subject,event,rationale,editDuration)
      ? '' : 'context_transition_unproven';
  }
  if (evidence.categorySeconds !== undefined) {
    return citedDetail && !recordedChapter && !source.ids.size && source.youtube.size===1 &&
      source.positions.get(replayId)===0 && !source.dates.length &&
      citedSession(candidates,b,source.listing,clues,evidence,subject,event,rationale)
      ? '' : 'context_session_unproven';
  }
  const description = clues.descriptionExcerpt.split('\n');
  // A localized name can differ completely from the catalogue title.
  // Require an independent publisher date, exactly one session on that date
  // and verbatim quotes from both originals. Never certify a scene or timestamp.
  if (translation) {
    if (candidates.filter(c => c.date === dated).length !== 1) return 'ambiguous_context';
    if (editQuote.length < 4 && editQuote === broadcastQuote &&
        !hasQuote(clues.title, '['+editQuote+']')) return 'insufficient_context_evidence';
    if (!hasQuote(clues.title, editQuote)) return 'missing_edit_quote';
    if (![b, ...(b.changes || [])].some(row => hasQuote(row.title,broadcastQuote) ||
        quote(row.category) === broadcastQuote)) return 'missing_broadcast_quote';
    return '';
  }
  // A specifically credited replay may name the event only in its own title.
  // Require the edited subject and official event to meet in one timed segment,
  // never across two games in the same broadcast.
  const linkedEvent = replayId && dated && source.listing?.videoId === replayId && !citedDetail &&
    source.listing.date === dated && source.youtube?.has(replayId) && subject.length >= 4 && event.length >= 4 &&
    rationale.includes(replayId) && rationale.includes(dated) && hasQuote(source.listing.title,event) &&
    (b.changes?.length ? b.changes.some(row => timeMs(row.at) >= timeMs(b.startAt) && timeMs(row.at) < timeMs(b.endAt) &&
      hasQuote(row.title,event) && (quote(row.category) === subject ||
        (subject.length >= 5 && namesSubject(row.category,evidence.game ?? evidence.subject)))) :
      // Older single-category records have no change log. An alias alone
      // cannot replace the full category and event on the official replay.
      /^chzzk:[1-9]\d*$/.test(b.broadcastKey) && compact(b.category).length >= 5 &&
      !genericSubject.test(compact(b.category)) && containsCategory(source.listing.title,b.category) &&
      tokens(b.title).includes(subject) && hasQuote(b.title,event) &&
      clues.descriptionExcerpt.split(/\s+/u).includes('#'+subject) &&
      !conflictingPart(clues.title,b.title));
  if (spoken && (!local || recordedChapter || replayId || dated || !subject ||
      !openingSupport(b,clues,evidence,rationale,local))) return 'insufficient_opening_evidence';
  if (terms.some(term => !(term === event && (linkedEvent || spoken || namedFeature)) &&
      ![clues.title, ...description].some(text => hasQuote(text, term)))) return 'missing_edit_quote';
  if (!dated && !replayId && subject && repeatsTitleLabel(b, clues.title, subject, event)) return 'insufficient_context_evidence';
  const includes = (candidate, exact) => {
    const replays = (candidate.replays || []).filter(r => !exact || r.videoId === replayId);
    const listing = exact && source?.listing;
    if (exact && replayId && !listing && !replays.length) return false;
    const parts = [candidate, ...(candidate.changes || [])];
    const titles = [...parts.map(r => r.title), ...replays.map(r => r.title)];
    if (listing) {
      // A direct reference to an official, dated upload plus independent
      // evidence in the session. Never let the listing corroborate itself.
      if (citedDetail) {
        // Independent agreement in the edit, the cited upload and one recorded
        // title, not fragments assembled across unrelated games on the same day.
        return terms.every(t => hasQuote(clues.title,t) && hasQuote(listing.title,t)) &&
          parts.some(row => terms.every(t => hasQuote(row.title,t))) &&
          !repeatsTitleLabel(candidate, clues.title, subject, event);
      }
      const session = parts.flatMap(row => [row.title, row.category]);
      return !!subject && terms.some(term => hasQuote(listing.title, term)) &&
        terms.some(term => session.some(line => hasQuote(line, term))) &&
        terms.every(term => [listing.title, ...session].some(line => hasQuote(line, term)));
    }
    if (!titles.some(title => hasQuote(title, event))) return false;
    if (subject && ![...titles, ...parts.map(r => r.category)].some(line => hasQuote(line, subject))) return false;
    if (!exact) return true;
    // Two titles alone, even with multiple shared words, cannot certify a pair.
    return (recordedChapter || dated === b.date || terms.some(term => description.some(line => hasQuote(line, term))) ||
      (subject && parts.some(row => quote(row.category) === subject)) || paired || replayId) &&
      (!replayId || terms.some(term => hasQuote(replays[0].title, term)));
  };
  if (!includes(b, true)) return 'missing_broadcast_quote';
  if (candidates.some(c => c !== b && (!dated || c.date === dated ||
      (c.date < dated && timeMs(c.endAt) > timeMs(dated + 'T00:00:00+09:00'))) && includes(c, false))) return 'ambiguous_context';
  return '';
}

export const VALID_YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const YOUTUBE_ID_IN_TEXT_RE = /(?:^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/g;
export const BROADCAST_KEY_RE = /^(?:chzzk:[1-9][0-9]*|record:(?:collector:history_[0-9]+|youtube_replay:[A-Za-z0-9_-]{11}(?:_p[0-9]+)?))$/;
export const VALID_CANDIDATE_ROLES = new Set([
  'primary',
  'secondary',
  'comparison_control',
  'excluded',
  'insufficient_evidence',
]);

export function extractYoutubeIdsFromText(text) {
  const ids = [];
  const seen = new Set();
  for (const m of String(text || '').matchAll(YOUTUBE_ID_IN_TEXT_RE)) {
    const id = m[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export function dedupeCleanStrings(list, predicate = null) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = String(item || '').trim();
    if (!clean || seen.has(clean)) continue;
    if (predicate && !predicate(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function normalizeHoldCandidateRoles(raw = {}, { validReplayIds = null } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const filterReplay = (id) => VALID_YT_ID_RE.test(id) && (!validReplayIds || validReplayIds.has(id));
  const nomBk = dedupeCleanStrings([
    ...(Array.isArray(src.nominatedBroadcastKeys) ? src.nominatedBroadcastKeys : []),
    ...(Array.isArray(src.primaryBroadcastKeys) ? src.primaryBroadcastKeys : []),
  ]);
  const secBk = dedupeCleanStrings(src.secondaryBroadcastKeys);
  const ctrlBk = dedupeCleanStrings(src.comparisonControlBroadcastKeys);
  const exclBk = dedupeCleanStrings(src.excludedBroadcastKeys);
  const insuffBk = dedupeCleanStrings([
    ...(Array.isArray(src.insufficientBroadcastKeys) ? src.insufficientBroadcastKeys : []),
    ...(Array.isArray(src.insufficientEvidenceBroadcastKeys) ? src.insufficientEvidenceBroadcastKeys : []),
  ]);

  const nomRep = dedupeCleanStrings([
    ...(Array.isArray(src.nominatedReplayIds) ? src.nominatedReplayIds : []),
    ...(Array.isArray(src.primaryReplayIds) ? src.primaryReplayIds : []),
  ], filterReplay);
  const secRep = dedupeCleanStrings(src.secondaryReplayIds, filterReplay);
  const ctrlIds = dedupeCleanStrings(src.comparisonControlIds);
  const exclIds = dedupeCleanStrings(src.excludedCandidateIds);
  const insuffIds = dedupeCleanStrings([
    ...(Array.isArray(src.insufficientCandidateIds) ? src.insufficientCandidateIds : []),
    ...(Array.isArray(src.insufficientEvidenceCandidateIds) ? src.insufficientEvidenceCandidateIds : []),
  ]);

  const normRoles = [];
  if (Array.isArray(src.candidateRoles)) {
    const seenRole = new Set();
    for (const entry of src.candidateRoles) {
      if (!entry || typeof entry !== 'object') continue;
      const id = String(entry.id || entry.candidateId || '').trim();
      const role = String(entry.role || '').trim();
      if (!id || !VALID_CANDIDATE_ROLES.has(role)) continue;
      const sig = `${role}\0${id}`;
      if (seenRole.has(sig)) continue;
      seenRole.add(sig);
      const note = typeof entry.note === 'string' && entry.note.trim() ? entry.note.trim().slice(0, 180) : undefined;
      normRoles.push({ id, role, ...(entry.kind ? { kind: String(entry.kind).trim() } : {}), ...(note ? { note } : {}) });
      const isBk = BROADCAST_KEY_RE.test(id);
      if (role === 'excluded') {
        if (isBk) exclBk.push(id);
        else exclIds.push(id);
      } else if (role === 'comparison_control') {
        if (isBk) ctrlBk.push(id);
        else ctrlIds.push(id);
      } else if (role === 'insufficient_evidence') {
        if (isBk) insuffBk.push(id);
        else insuffIds.push(id);
      } else if (role === 'secondary') {
        if (isBk) secBk.push(id);
        else if (filterReplay(id)) secRep.push(id);
      } else if (role === 'primary') {
        if (isBk) nomBk.push(id);
        else if (filterReplay(id)) nomRep.push(id);
      }
    }
  }

  // Enforce strict role precedence: excluded > comparison_control > insufficient_evidence > secondary > primary.
  const exclBkSet = new Set(dedupeCleanStrings(exclBk));
  const exclIdSet = new Set(dedupeCleanStrings(exclIds));
  const ctrlBkSet = new Set(dedupeCleanStrings(ctrlBk).filter((k) => !exclBkSet.has(k)));
  const ctrlIdSet = new Set(dedupeCleanStrings(ctrlIds).filter((k) => !exclIdSet.has(k) && !exclBkSet.has(k)));
  const insuffBkSet = new Set(dedupeCleanStrings(insuffBk).filter((k) => !exclBkSet.has(k) && !ctrlBkSet.has(k)));
  const insuffIdSet = new Set(dedupeCleanStrings(insuffIds).filter((k) => !exclIdSet.has(k) && !ctrlIdSet.has(k)));
  const secBkList = dedupeCleanStrings(secBk).filter((k) => !exclBkSet.has(k) && !ctrlBkSet.has(k) && !insuffBkSet.has(k));
  const secBkSet = new Set(secBkList);
  const secRepList = dedupeCleanStrings(secRep, filterReplay).filter((k) => !exclIdSet.has(k) && !ctrlIdSet.has(k) && !insuffIdSet.has(k));
  const secRepSet = new Set(secRepList);

  const nomBkList = dedupeCleanStrings(nomBk).filter((k) => !exclBkSet.has(k) && !ctrlBkSet.has(k) && !insuffBkSet.has(k) && !secBkSet.has(k));
  const nomRepList = dedupeCleanStrings(nomRep, filterReplay).filter((k) => !exclIdSet.has(k) && !ctrlIdSet.has(k) && !insuffIdSet.has(k) && !secRepSet.has(k));
  const boundaryReason = typeof src.boundaryReason === 'string' && src.boundaryReason.trim() ? src.boundaryReason.trim().slice(0, 120) : '';

  return {
    nominatedBroadcastKeys: nomBkList,
    nominatedReplayIds: nomRepList,
    secondaryBroadcastKeys: secBkList,
    secondaryReplayIds: secRepList,
    comparisonControlBroadcastKeys: [...ctrlBkSet],
    comparisonControlIds: [...ctrlIdSet],
    excludedBroadcastKeys: [...exclBkSet],
    excludedCandidateIds: [...exclIdSet],
    insufficientBroadcastKeys: [...insuffBkSet],
    insufficientCandidateIds: [...insuffIdSet],
    ...(normRoles.length ? { candidateRoles: normRoles } : {}),
    ...(boundaryReason ? { boundaryReason } : {}),
  };
}

export function buildHostHintFromAudit(editVideoId, audit = {}, entry = {}, validReplayIds = null) {
  const roles = normalizeHoldCandidateRoles({
    ...(audit && typeof audit === 'object' ? audit : {}),
    ...(entry?.boundaryReason && !audit?.boundaryReason ? { boundaryReason: entry.boundaryReason } : {}),
  }, { validReplayIds });
  const reviewedAtMs = Date.parse(entry?.appliedAt || audit?.auditedAt || '') || 0;
  return {
    editVideoId,
    ...roles,
    observedClues: Array.isArray(audit?.observedClues) ? audit.observedClues : [],
    matchingPoints: String(audit?.matchingPoints || ''),
    conflictingOrAmbiguousPoints: String(audit?.conflictingOrAmbiguousPoints || ''),
    neededEvidence: String(audit?.neededEvidence || ''),
    reason: String(entry?.reason || audit?.reason || ''),
    reviewedAtMs,
  };
}

const NON_RETRYABLE_VTT_STATUSES = new Set(['no_track', 'no_captions', 'insufficient', 'unsupported_language', 'ineligible']);
const INCREMENTAL_WAIT_MS = 3 * 3_600_000;

export function hasIncrementalVttDelta({
  editId,
  meta = {},
  compEntry = null,
  hostHint = null,
  resolvedBroadcastReplayIds = [],
  vttIndex = null,
  allowOnlineFetch = false,
  attemptLedger = {},
  nowMs = Date.now(),
  hasEpisodeRelation = false,
  isManagerProtected = false,
} = {}) {
  if (!editId || !meta || isManagerProtected || meta.managerLocked || meta.withdrawn || meta.agentStandaloneLocked) {
    return { needed: false, pendingDeltaSources: [], reason: 'protected_or_locked' };
  }
  const proof = String(meta.matchProof || '');
  const isIncrementalEligible = Boolean(
    proof === 'vtt_8gram_replay_verified_session_inferred'
    || proof === 'vtt_interval_only_needs_episode_review'
    || meta.vodmatchIntervalOnly === true
    || (!hasEpisodeRelation && Number(compEntry?.intervalsCount || 0) > 0),
  );
  if (!isIncrementalEligible || !compEntry || typeof compEntry !== 'object') {
    return { needed: false, pendingDeltaSources: [], reason: 'not_eligible_or_uncompared' };
  }

  const excludedSources = new Set([
    ...(Array.isArray(hostHint?.excludedCandidateIds) ? hostHint.excludedCandidateIds.map((id) => (VALID_YT_ID_RE.test(id) ? `youtube:${id}` : id)) : []),
    ...(Array.isArray(hostHint?.excludedBroadcastKeys) ? hostHint.excludedBroadcastKeys : []),
  ]);
  const comparedSet = new Set(Array.isArray(compEntry.comparedSourceIds) ? compEntry.comparedSourceIds : []);
  const prevControlSids = new Set([
    ...(Array.isArray(compEntry.comparisonControlSourceIds) ? compEntry.comparisonControlSourceIds : []),
    ...(Array.isArray(compEntry.alignedIntervalEvidence)
      ? compEntry.alignedIntervalEvidence
          .filter((ev) => ev?.candidateRole === 'comparison_control' && ev?.sourceKey)
          .map((ev) => ev.sourceKey)
      : []),
  ]);
  const hintSids = [
    ...(Array.isArray(hostHint?.nominatedReplayIds) ? hostHint.nominatedReplayIds.map((id) => `youtube:${id}`) : []),
    ...(Array.isArray(hostHint?.secondaryReplayIds) ? hostHint.secondaryReplayIds.map((id) => `youtube:${id}`) : []),
    ...(Array.isArray(resolvedBroadcastReplayIds) ? resolvedBroadcastReplayIds.map((id) => `youtube:${id}`) : []),
    ...(Array.isArray(hostHint?.nominatedBroadcastKeys) ? hostHint.nominatedBroadcastKeys.filter((k) => k.startsWith('chzzk:')) : []),
    ...(Array.isArray(hostHint?.secondaryBroadcastKeys) ? hostHint.secondaryBroadcastKeys.filter((k) => k.startsWith('chzzk:')) : []),
  ];
  const promotedSids = [...new Set(hintSids)].filter((sid) => sid && !excludedSources.has(sid) && prevControlSids.has(sid));
  const candidateSids = [...new Set([
    ...(Array.isArray(compEntry.pendingNominatedSourceIds) ? compEntry.pendingNominatedSourceIds : []),
    ...(Array.isArray(compEntry.nominatedSourceIds) ? compEntry.nominatedSourceIds : []),
    ...hintSids,
  ])].filter((sid) => sid && !excludedSources.has(sid) && (!comparedSet.has(sid) || promotedSids.includes(sid)));

  if (!candidateSids.length) {
    return { needed: false, pendingDeltaSources: [], promotedSourceIds: [], reason: 'no_uncompared_candidates' };
  }

  const actionable = [];
  let cachedDelta = false;
  let onlineDelta = false;
  for (const sid of candidateSids) {
    const colon = sid.indexOf(':');
    const rawId = colon > 0 ? sid.slice(colon + 1) : sid;
    if (promotedSids.includes(sid) && (vttIndex?.has(rawId) || comparedSet.has(sid))) {
      cachedDelta = true;
      actionable.push(sid);
      continue;
    }
    if (vttIndex?.has(rawId)) {
      cachedDelta = true;
      actionable.push(sid);
      continue;
    }
    if (allowOnlineFetch && sid.startsWith('youtube:') && VALID_YT_ID_RE.test(rawId)) {
      const att = attemptLedger?.[rawId];
      if (att && att.hasVtt === false) {
        if (NON_RETRYABLE_VTT_STATUSES.has(String(att.status || ''))) continue;
        if (Number.isFinite(Number(att.attemptedAtMs)) && (nowMs - Number(att.attemptedAtMs)) < INCREMENTAL_WAIT_MS) continue;
      }
      onlineDelta = true;
      actionable.push(sid);
    }
  }
  if (!actionable.length) {
    return { needed: false, pendingDeltaSources: [], promotedSourceIds: [], reason: 'no_available_delta_vtt' };
  }
  const promotedActionable = promotedSids.filter((sid) => actionable.includes(sid));
  return {
    needed: true,
    pendingDeltaSources: actionable,
    promotedSourceIds: promotedActionable,
    reason: promotedActionable.length
      ? 'host_control_promoted'
      : (cachedDelta ? 'new_cached_source_vtt' : (onlineDelta ? 'pending_nominated_online' : 'incremental_pending')),
  };
}


