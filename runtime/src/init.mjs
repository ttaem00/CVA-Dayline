import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { challenge } from './youtube-archive.mjs';
import { loadSharedEngine } from './deps.mjs';
import { openDaylineStore, readEnvLocalFile, resolveWorkspacePaths } from './store.mjs';
import { ensureWorkspaceGitignore, readYoutubeApiKeyFile, writeWorkspaceEnvLocal } from './youtube-key-setup.mjs';

const DEFAULT_TEMPLATE_ID = '00000000000000000000000000000000';
const DEFAULT_TEMPLATE_NAME = 'Creator';
const DEFAULT_TEMPLATE_SHORT = 'Creator';

// Only the host and path identify a channel. A query or fragment can point
// at an entirely different channel, including on a replay URL.
function channelAddress(raw) {
  if (!/^https?:\/\/[^/@\\]/i.test(raw) || /[\t\r\n\\]/.test(raw)) return null;
  const url = URL.parse(raw);
  return url && !url.username && !url.password && !url.port ? url : null;
}

function chzzkSource(raw) {
  if (/^[0-9a-f]{32}$/i.test(raw)) return {channelId:raw.toLowerCase()};
  const url = channelAddress(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
  if (!url || !/^(?:(?:www|m)\.)?chzzk\.naver\.com$/.test(url.hostname)) return {};
  const id = url.pathname.match(/^\/(?:(?:live|channels)\/)?([0-9a-f]{32})(?:\/|$)/i);
  if (id) return {channelId:id[1].toLowerCase()};
  return {videoNo:url.pathname.match(/^\/video\/([1-9]\d{0,19})(?:\/|$)/i)?.[1]};
}

export function parseChzzkChannelId(input = '') {
  return chzzkSource(String(input || '').trim()).channelId || '';
}

function youtubeAddress(raw) {
  const url = channelAddress(raw);
  if (!url) return null;
  return url.hostname === 'youtu.be' || /^(?:[a-z0-9-]+\.)*youtube\.com$/.test(url.hostname) ? url : null;
}

export function parseYoutubeChannelId(input = '') {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (/^UC[A-Za-z0-9_-]{22}$/.test(raw)) return raw;
  const url = youtubeAddress(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
  if (!url || url.hostname === 'youtu.be') return '';
  return url.pathname.match(/^\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/|$)/)?.[1] || '';
}

export async function resolveChzzkChannelIdentity(input = '', { fetchFn = fetch, lookupName = false, lookupProfile = false } = {}) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('CHZZK_CHANNEL_ID_REQUIRED');

  let {channelId, videoNo} = chzzkSource(raw);
  let channelName = '';
  let channelImageUrl = '';
  let channelDescription = '';

  if (!channelId) {
    if (!videoNo) throw new Error(`CHZZK_CHANNEL_RESOLVE_FAILED:${raw}`);
    const res = await fetchFn(`https://api.chzzk.naver.com/service/v2/videos/${videoNo}`, {
      headers: { 'User-Agent': 'CVA-Dayline/1.1', Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`CHZZK_VIDEO_LOOKUP_HTTP_${res.status}`);
    const body = await res.json();
    const resolvedId = String(body?.content?.channel?.channelId || '').trim().toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(resolvedId)) {
      throw new Error(`CHZZK_CHANNEL_RESOLVE_FAILED:${raw}`);
    }
    channelId = resolvedId;
    channelName = String(body?.content?.channel?.channelName || '').trim();
    channelImageUrl = String(body?.content?.channel?.channelImageUrl || '').trim();
  }

  if (lookupProfile || (lookupName && !channelName)) {
    try {
      const chRes = await fetchFn(`https://api.chzzk.naver.com/service/v1/channels/${channelId}`, {
        headers: { 'User-Agent': 'CVA-Dayline/1.1', Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (chRes.ok) {
        const chBody = await chRes.json();
        const ch = chBody?.content || {};
        if (!channelName) channelName = String(ch.channelName || '').trim();
        if (!channelImageUrl) channelImageUrl = String(ch.channelImageUrl || '').trim();
        channelDescription = String(ch.channelDescription || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      }
    } catch {
      // Optional channel profile enrichment should not block an explicit 32-hex ID.
    }
  }

  return { channelId, channelName, channelImageUrl, channelDescription };
}

const TRUSTED_AVATAR_HOST_RE = /^(?:(?:[a-z0-9-]+\.)*pstatic\.net|(?:[a-z0-9-]+\.)*ytimg\.com|yt3\.ggpht\.com|yt3\.googleusercontent\.com)$/i;

export async function downloadChannelAvatarToWorkspace(avatarUrl, webImagesDir, { fetchFn = fetch } = {}) {
  const raw = String(avatarUrl || '').trim();
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' || !TRUSTED_AVATAR_HOST_RE.test(parsed.hostname)) return '';
  try {
    const res = await fetchFn(parsed.href, {
      headers: { 'User-Agent': 'CVA-Dayline/1.1', Accept: 'image/webp,image/png,image/jpeg' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return '';
    const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
    const ext = ct.includes('image/webp') ? 'webp'
      : ct.includes('image/png') ? 'png'
      : (ct.includes('image/jpeg') || ct.includes('image/jpg')) ? 'jpg'
      : '';
    if (!ext) return '';
    const arr = new Uint8Array(await res.arrayBuffer());
    if (!arr.byteLength || arr.byteLength > 2_000_000) return '';
    await mkdir(webImagesDir, { recursive: true });
    const fileName = `channel-avatar.${ext}`;
    await writeFile(join(webImagesDir, fileName), arr);
    return `./images/${fileName}`;
  } catch {
    return '';
  }
}

function normalizeYoutubeLookupUrl(rawInput) {
  let raw = String(rawInput || '').trim();
  if (!raw) return { url: '', isWatch: false };
  if (raw.startsWith('@')) raw = `https://www.youtube.com/${raw}`;
  const parsed = youtubeAddress(raw);
  if (!parsed) throw new Error(`YOUTUBE_CHANNEL_RESOLVE_FAILED:${rawInput}`);
  if (parsed.hostname === 'youtu.be') {
    const vid = parsed.pathname.replace(/^\/+/, '').split('/')[0];
    if (!/^[A-Za-z0-9_-]{11}$/.test(vid)) throw new Error(`YOUTUBE_CHANNEL_RESOLVE_FAILED:${rawInput}`);
    return { url: `https://www.youtube.com/watch?v=${vid}`, isWatch: true };
  }
  if (parsed.pathname === '/watch') {
    const vid = parsed.searchParams.get('v') || '';
    if (!/^[A-Za-z0-9_-]{11}$/.test(vid)) throw new Error(`YOUTUBE_CHANNEL_RESOLVE_FAILED:${rawInput}`);
    return { url: `https://www.youtube.com/watch?v=${vid}`, isWatch: true };
  }
  const handleMatch = parsed.pathname.match(/^\/(@[^/]+)/);
  if (handleMatch) {
    return { url: `https://www.youtube.com/${handleMatch[1]}`, isWatch: false };
  }
  const legacyMatch = parsed.pathname.match(/^\/(?:c|user)\/([^/]+)/);
  if (legacyMatch) {
    return { url: `https://www.youtube.com${parsed.pathname.replace(/\/(?:videos|streams|shorts|featured|about|community).*$/i, '')}`, isWatch: false };
  }
  const customMatch = parsed.pathname.match(/^\/([^/@][^/]*)$/);
  if (customMatch && !['channel', 'playlist', 'feed', 'results', 'shorts', 'live'].includes(customMatch[1].toLowerCase())) {
    return { url: `https://www.youtube.com/${customMatch[1]}`, isWatch: false };
  }
  throw new Error(`YOUTUBE_CHANNEL_RESOLVE_FAILED:${rawInput}`);
}

export function extractYoutubeChannelOwnerFromHtml(html, { isWatch = false } = {}) {
  const src = String(html || '');
  const patterns = isWatch
    ? [
        /"videoDetails":\{[^}]*"channelId":"(UC[A-Za-z0-9_-]{22})"/,
        /"externalChannelId":"(UC[A-Za-z0-9_-]{22})"/,
        /<link\s+rel="canonical"\s+href="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})"/i,
      ]
    : [
        /<link\s+rel="canonical"\s+href="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})"/i,
        /<link\s+rel="alternate"\s+type="application\/rss\+xml"[^>]*channel_id=(UC[A-Za-z0-9_-]{22})/i,
        /<meta\s+itemprop="(?:channelId|identifier)"\s+content="(UC[A-Za-z0-9_-]{22})"/i,
        /"channelMetadataRenderer":\{[^}]*"externalId":"(UC[A-Za-z0-9_-]{22})"/,
      ];
  let channelId = '';
  for (const re of patterns) {
    const m = src.match(re);
    if (m && /^UC[A-Za-z0-9_-]{22}$/.test(m[1])) {
      channelId = m[1];
      break;
    }
  }
  const titleMatch = src.match(/"channelMetadataRenderer":\{[^}]*"title":"([^"\\]*(?:\\.[^"\\]*)*)"/);
  let channelName = '';
  if (titleMatch) {
    try { channelName = JSON.parse(`"${titleMatch[1]}"`); } catch { channelName = titleMatch[1]; }
  }
  const ogImgMatch = src.match(/<meta\s+property="og:image"\s+content="(https:\/\/[^"]+)"/i);
  const avatarUrl = ogImgMatch ? ogImgMatch[1] : '';
  const handleCanonMatch = src.match(/<link\s+rel="alternate"\s+href="(https:\/\/www\.youtube\.com\/@[^"]+)"/i);
  const canonicalUrl = handleCanonMatch ? handleCanonMatch[1] : (channelId ? `https://www.youtube.com/channel/${channelId}` : '');
  return { channelId, channelName, avatarUrl, canonicalUrl };
}

export async function resolveYoutubeChannelIdentity(input = '', { fetchFn = fetch, onBlocked } = {}) {
  const raw = String(input || '').trim();
  if (!raw) return { channelId: '', channelName: '' };
  const direct = parseYoutubeChannelId(raw);
  if (direct) return { channelId: direct, channelName: '' };

  const target = normalizeYoutubeLookupUrl(raw);
  // Only transient transport failures should keep an automatic handle lookup alive.
  // A missing channel, malformed URL or unrecognised owner needs a corrected input.
  const temporary = cause => Object.assign(new Error('유튜브 채널에 일시적으로 연결할 수 없습니다.', { cause }),
    { code: 'YOUTUBE_IDENTITY_TEMPORARY' });
  let res, html;
  try {
    res = await fetchFn(target.url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) html = await res.text();
  } catch (error) {
    if (['AbortError','TimeoutError'].includes(error?.name) || error?.cause?.code ||
        /^(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND)$/.test(error?.code) ||
        (error instanceof TypeError && /fetch failed|terminated|network/i.test(error.message))) throw temporary(error);
    throw error;
  }
  const busy = res.status === 408 || res.status >= 500;
  if (!res.ok) await res.body?.cancel().catch(() => {});
  if ([401,403,429].includes(res.status) || (busy && res.headers?.has('retry-after')) ||
      (res.ok && challenge.test(html))) {
    await onBlocked?.(res.headers);
    throw new Error('YOUTUBE_CHANNEL_RESOLVE_FAILED:' + (res.ok ? ' 유튜브 채널 확인이 제한되었습니다.' : 'HTTP_' + res.status));
  }
  if (busy) throw temporary();
  if (!res.ok) throw new Error(`YOUTUBE_CHANNEL_RESOLVE_FAILED:${raw}:HTTP_${res.status}`);
  const resolved = extractYoutubeChannelOwnerFromHtml(html, { isWatch: target.isWatch });
  if (!resolved.channelId) {
    throw new Error(`YOUTUBE_CHANNEL_RESOLVE_FAILED:${raw}`);
  }
  return resolved;
}

const REPLAY_HINT_RE = /다시\s*보기|풀\s*버전|풀\s*영상|\b(?:vod|replay|full(?:\s*ver(?:sion)?)?)\b/i;

export function extractRelatedReplayChannelsFromHtml(html, { mainChannelId = '', streamerName = '' } = {}) {
  const src = String(html || '');
  const found = new Map();
  const addCandidate = (cid, title, source) => {
    if (!/^UC[A-Za-z0-9_-]{22}$/.test(String(cid || ''))) return;
    if (mainChannelId && cid === mainChannelId) return;
    const cleanTitle = String(title || '').trim();
    const isLikelyReplay = REPLAY_HINT_RE.test(cleanTitle);
    const prev = found.get(cid);
    if (!prev || (!prev.likelyReplay && isLikelyReplay) || (!prev.title && cleanTitle)) {
      found.set(cid, {
        channelId: cid,
        url: `https://www.youtube.com/channel/${cid}`,
        title: cleanTitle || prev?.title || '',
        likelyReplay: isLikelyReplay || Boolean(prev?.likelyReplay),
        detectedFrom: source,
      });
    }
  };

  for (const m of src.matchAll(/"gridChannelRenderer":\{[^}]*"channelId":"(UC[A-Za-z0-9_-]{22})"[\s\S]{0,2000}?"title":\{"simpleText":"([^"\\]*(?:\\.[^"\\]*)*)"/g)) {
    let title = m[2];
    try { title = JSON.parse(`"${m[2]}"`); } catch { title = m[2]; }
    addCandidate(m[1], title, 'featured_channels');
  }
  for (const m of src.matchAll(/"channelRenderer":\{[^}]*"channelId":"(UC[A-Za-z0-9_-]{22})"[\s\S]{0,2000}?"title":\{"simpleText":"([^"\\]*(?:\\.[^"\\]*)*)"/g)) {
    let title = m[2];
    try { title = JSON.parse(`"${m[2]}"`); } catch { title = m[2]; }
    addCandidate(m[1], title, 'featured_channels');
  }
  for (const m of src.matchAll(/https?:\/\/(?:www\.)?youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})/gi)) {
    addCandidate(m[1], '', 'page_link');
  }

  return [...found.values()].sort((a, b) =>
    (b.likelyReplay ? 1 : 0) - (a.likelyReplay ? 1 : 0) ||
    ((streamerName && b.title.includes(streamerName) ? 1 : 0) - (streamerName && a.title.includes(streamerName) ? 1 : 0)) ||
    a.channelId.localeCompare(b.channelId),
  );
}

async function scanYoutubeReplayCandidates(mainChannelId, streamerName = '', { fetchFn = fetch } = {}) {
  if (!mainChannelId) return [];
  for (const tab of ['', 'channels', 'about']) {
    try {
      const targetUrl = tab
        ? `https://www.youtube.com/channel/${mainChannelId}/${tab}`
        : `https://www.youtube.com/channel/${mainChannelId}`;
      const res = await fetchFn(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        const html = await res.text();
        const detected = extractRelatedReplayChannelsFromHtml(html, {
          mainChannelId,
          streamerName,
        });
        if (detected.length > 0) return detected;
      }
    } catch {
      // Non-fatal: continue with next tab or return empty list.
    }
  }
  return [];
}

export async function discoverStreamerChannels({
  chzzkInput = '',
  youtubeInput = '',
  youtubeVodInput = '',
  name = '',
  fetchFn = fetch,
} = {}) {
  const chzzk = chzzkInput ? await resolveChzzkChannelIdentity(chzzkInput, { fetchFn, lookupName: true }) : { channelId: '', channelName: '' };
  const youtubeMain = youtubeInput ? await resolveYoutubeChannelIdentity(youtubeInput, { fetchFn }) : { channelId: '', channelName: '' };
  const explicitReplay = youtubeVodInput ? await resolveYoutubeChannelIdentity(youtubeVodInput, { fetchFn }) : { channelId: '', channelName: '' };
  const resolvedName = String(name || chzzk.channelName || youtubeMain.channelName || '').trim();

  let replayCandidates = [];
  if (explicitReplay.channelId) {
    replayCandidates = [{
      channelId: explicitReplay.channelId,
      url: `https://www.youtube.com/channel/${explicitReplay.channelId}`,
      title: explicitReplay.channelName || `${resolvedName || 'Streamer'} Replay`,
      likelyReplay: true,
      detectedFrom: 'user_provided',
    }];
  } else if (youtubeMain.channelId) {
    replayCandidates = await scanYoutubeReplayCandidates(youtubeMain.channelId, resolvedName, { fetchFn });
  }

  const hasYoutubeReplayChannel = replayCandidates.some((c) => c.likelyReplay);
  return {
    ok: true,
    name: resolvedName,
    chzzk,
    youtubeMain,
    replayCandidates,
    detectedReplayChannel: replayCandidates.find((c) => c.likelyReplay) || null,
    hasReplayChannel: hasYoutubeReplayChannel,
    hasYoutubeReplayChannel,
    ...(!hasYoutubeReplayChannel && chzzk.channelId && youtubeMain.channelId ? {
      chzzkOnlyMatchChoice: {
        recommended: 'record_ai',
        defaultMode: 'record_ai',
        requiresConfirmationForWhisper: true,
        confirmFlag: '--confirm-heavy-stt',
        warningSummaryKo: '이 채널은 유튜브 풀 다시보기 채널이 없고 치지직 다시보기만 확인됩니다. 로컬 Whisper(STT)를 실행하면 방송 분량·PC 사양에 따라 어마어마한 시간(GPU 수~수십 시간, CPU 수십 시간~수일)과 높은 점유율이 들 수 있습니다. 권장 기본값은 방송기록·AI 문맥 매칭(--chzzk-match-mode record_ai)입니다.',
        options: [
          {
            id: 'record_ai',
            recommended: true,
            estimatedDurationKo: '약 3~10분',
            flag: '--chzzk-match-mode record_ai',
            summary: '방송기록·제목·설명란 AI 문맥 매칭 + 최근 60일 AI 지목 후보 1~3개 경량 8kHz 오디오 대조 (권장 기본값)',
          },
          {
            id: 'whisper_nominated',
            recommended: false,
            estimatedDurationKo: '수 시간~수십 시간 (후보 우선)',
            flag: '--chzzk-match-mode whisper --stt-scope nominated --confirm-heavy-stt',
            summary: '유력 치지직 VOD 후보만 골라 144p 고속 추출 후 로컬 Whisper 전사 및 VTT 정밀 대조 (명시 승인 필수)',
          },
          {
            id: 'whisper_all',
            recommended: false,
            estimatedDurationKo: '수십 시간~수일 (전체 전수)',
            flag: '--chzzk-match-mode whisper --stt-scope all --confirm-heavy-stt',
            summary: '재생 가능한 전체 치지직 VOD(60일 만료·19+ 제외) 전수 로컬 Whisper 전사 (명시 승인 필수)',
          },
        ],
      },
    } : {}),
    vodmatchChoices: [
      {
        id: 'llm_inferred',
        recommended: true,
        summary: '자막/제목 추론 연결(inferred): YouTube 다시보기 채널 없이도 편집본과 방송일을 안전하게 연결합니다.',
      },
      {
        id: 'local_stt',
        recommended: false,
        summary: '로컬 STT 정밀 정렬: CHZZK 다시보기 음성/자막과 대조해 구간 검증을 수행합니다(--confirm-heavy-stt 확인 및 시간/디스크 안내).',
      },
      {
        id: 'skip',
        recommended: false,
        summary: 'VODMatch 생략: 날짜·통계만 수집하고 편집본-방송 자동 매칭을 건너뜁니다.',
      },
    ],
    providerChoices: [
      {
        id: 'youtube_api',
        recommended: true,
        summary: 'YouTube Data API v3 키 발급 등록(권장): 공식 API 쿼터 내에서 안정적·차단 위험 없음(yt-dlp 미혼용, 30일 주기 갱신 준수).',
      },
      {
        id: 'keyless',
        recommended: false,
        summary: '무키(yt-dlp + RSS): 즉시 시작 가능하나 yt-dlp는 비공식 스크래핑 경로로 유튜브 구조 변경·속도 제한·일시 차단에 의해 불안정하거나 중단될 수 있음.',
      },
    ],
  };
}

function escapeHtml(text) {
  return String(text || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function slugify(value, fallback = 'streamer') {
  const cleaned = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

export function setOrInsertMetaTag(html, name, content) {
  const escaped = escapeHtml(content);
  const tag = `<meta name="${name}" content="${escaped}">`;
  const re = new RegExp(`<meta\\s+name=["']${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>`, 'i');
  if (re.test(html)) {
    return html.replace(re, tag);
  }
  // Insert immediately after <head> so synchronous <script> tags like boot-fetch.js see it!
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}\n  ${tag}`);
  }
  return html.replace(/<\/head>/i, `  ${tag}\n</head>`);
}

export function rewriteViewerHtmlForPack(html, { pack, dataMode = 'local-api', basePath = '', isRootIndex = false, isCafePage = false, skinPalette = null, skinCssHash = '' } = {}) {
  const streamer = pack?.streamer || {};
  const name = String(streamer.name || 'Creator');
  const shortName = String(streamer.shortName || name);
  const appTitle = String(streamer.appTitle || `${shortName} 일정`);
  const description = String(streamer.description || `${name} 방송 일정과 기록 탐색`);
  const chzzkChannelId = String(streamer.channelId || '');
  const liveHref = /^[0-9a-f]{32}$/i.test(chzzkChannelId)
    ? `https://chzzk.naver.com/live/${chzzkChannelId}`
    : '';

  let out = String(html || '');
  const headBootScripts = [];
  out = out.replace(/<script\b[^>]*\bid=(["'])dayline-head-boot\1[^>]*>[\s\S]*?<\/script>/gi, (block) => {
    const idx = headBootScripts.length;
    headBootScripts.push(block);
    return `__DAYLINE_HEAD_BOOT_PLACEHOLDER_${idx}__`;
  });
  // Replace default-specific page identity safely with configured streamer pack.
  out = out
    .replace(/<script\b[^>]*src="\/assets\/cva-analytics\.js[^"]*"[^>]*><\/script>\s*/gi, '')
    .replace(new RegExp(DEFAULT_TEMPLATE_NAME + '|' + DEFAULT_TEMPLATE_SHORT, 'g'),
      value => escapeHtml(value === DEFAULT_TEMPLATE_NAME ? name : shortName))
    .replaceAll(DEFAULT_TEMPLATE_NAME, escapeHtml(name))
    .replaceAll(DEFAULT_TEMPLATE_SHORT, escapeHtml(shortName))
    .replaceAll('cva-dayline-theme', escapeHtml(streamer.themeStorageKey || `${streamer.slug || 'creator'}-theme`))
    .replaceAll('cva-dayline-theme', escapeHtml(streamer.themeStorageKey || `${streamer.slug || 'creator'}-theme`))
    .replaceAll('__DAYLINE_TEMPLATE_SLUG__', escapeHtml(streamer.slug || 'creator'))
    .replaceAll('__DAYLINE_TEMPLATE_SLUG__', escapeHtml(streamer.slug || 'creator'))
    .replace(/creator-(?:sticker|hero|app-\d+)\.png/gi, 'cva-logo.svg');
  if (DEFAULT_TEMPLATE_ID) {
    out = out.replaceAll(DEFAULT_TEMPLATE_ID, escapeHtml(chzzkChannelId || 'streamer-channel'));
  }
  if (DEFAULT_TEMPLATE_ID) {
    out = out.replaceAll(DEFAULT_TEMPLATE_ID, escapeHtml(chzzkChannelId || 'streamer-channel'));
  }

  if (isRootIndex || isCafePage) {
    out = out
      .replace(/<link\s+rel="icon"\s+href="[^"]*creator-sticker\.png"[^>]*>/i, '<link rel="icon" href="./assets/cva-micro.svg" type="image/svg+xml">')
      .replace(/<img\s+class="hero-art"[^>]*creator-sticker\.png[^>]*>/i, '<img class="hero-art" src="./assets/cva-logo.svg" width="96" height="96" alt="">')
      .replace(/<img\s+class="app-install-offer-icon"[^>]*creator-app-128\.png[^>]*>/gi, '<img class="app-install-offer-icon" src="./assets/cva-logo.svg" width="48" height="48" alt="" aria-hidden="true">')
      .replace(/<img\s+src="\.\/assets\/creator-app-128\.png"[^>]*>/gi, '<img src="./assets/cva-logo.svg" width="40" height="40" alt="" aria-hidden="true">')
      .replace(/<a\s+class="calendar-live"[^>]*>[\s\S]*?<\/a>/i, anchor =>
        liveHref ? anchor.replace(/href="[^"]*"/, `href="${liveHref}"`) : '')
      .replace(/<a[^>]*href="\.\/admin\/"[^>]*>.*?<\/a>\s*/gi, '')
      .replace(/<meta\s+name="description"\s+content="[^"]*">/i, `<meta name="description" content="${escapeHtml(description)}">`)
      .replace(/<title>[^<]*<\/title>/i, isCafePage
        ? `<title>카페 대문 · ${escapeHtml(name)} 방송 달력 · CVA DAYLINE</title>`
        : `<title>${escapeHtml(name)} 방송 달력 · CVA DAYLINE</title>`);
    if (!streamer?.heroSkin?.titleImage) {
      const neutralBill = `<div class="bill">\n            <div class="hero-copy"><p class="hero-eyebrow">CVA DAYLINE</p><h1 id="hero-title" class="hero-heading">${escapeHtml(name)}<span>방송 달력</span></h1><p class="hero-desc">${escapeHtml(description)}</p></div>\n          </div>\n          `;
      out = out.replace(/<div class="bill">[\s\S]*?(?=<div class="ticket">)/i, () => neutralBill);
    }
  }

  out = setOrInsertMetaTag(out, 'dayline-data-mode', dataMode);
  out = setOrInsertMetaTag(out, 'dayline-base-path', basePath);
  const packVer = createHash('sha256').update(JSON.stringify(pack || {})).digest('hex').slice(0, 10);
  out = out.replace(/browser-pack\.js(?:\?v=[0-9a-f]+)?/gi, `browser-pack.js?v=${packVer}`);
  if (skinCssHash) {
    out = out.replace(/skin-tokens\.css(?:\?v=[0-9a-f]+)?/gi, `skin-tokens.css?v=${skinCssHash}`);
  } else {
    out = out.replace(/skin-tokens\.css(?:\?v=[0-9a-f]+)?/gi, `skin-tokens.css?v=${packVer}`);
  }
  if (skinPalette?.active && skinPalette?.skin) {
    const sk = skinPalette.skin;
    const initTheme = sk.defaultTheme === 'dark' ? 'dark' : 'light';
    const metaTheme = initTheme === 'dark' ? skinPalette.dark.themeColor : skinPalette.light.themeColor;
    out = out.replace(/<html\b([^>]*)>/i, (_m, attrs) => {
      let a = String(attrs || '')
        .replace(/\sdata-skin-[a-z-]+="[^"]*"/gi, '')
        .replace(/\sdata-default-theme="[^"]*"/gi, '')
        .replace(/\sdata-theme-color-(?:light|dark)="[^"]*"/gi, '')
        .replace(/\sdata-theme="[^"]*"/gi, '');
      a += ` data-theme="${initTheme}" data-skin-active="true" data-default-theme="${escapeHtml(sk.defaultTheme)}" data-theme-color-light="${escapeHtml(skinPalette.light.themeColor)}" data-theme-color-dark="${escapeHtml(skinPalette.dark.themeColor)}" data-skin-intensity="${escapeHtml(sk.intensity || 'subtle')}" data-skin-radius="${escapeHtml(sk.radius)}" data-skin-density="${escapeHtml(sk.density)}" data-skin-icon="${escapeHtml(sk.iconStyle)}" data-skin-hero="${escapeHtml(sk.heroPattern)}"`;
      return `<html${a}>`;
    });
    out = out.replace(/<meta\s+name=["']theme-color["'][^>]*>/i, `<meta name="theme-color" content="${escapeHtml(metaTheme)}">`);
  }
  if (appTitle && !isRootIndex && !isCafePage) {
    out = out.replace(/<title>[^<]*<\/title>/i, (m) => m.replace(DEFAULT_TEMPLATE_NAME, escapeHtml(name)));
  }
  for (let idx = 0; idx < headBootScripts.length; idx += 1) {
    out = out.replace(`__DAYLINE_HEAD_BOOT_PLACEHOLDER_${idx}__`, () => headBootScripts[idx]);
  }
  return out;
}

export const TEMPLATE_ONLY_ASSET_FILES = new Set([
  'PretendardVariable.woff2',
  'title.svg',
  'creator-chzzk.png',
  'creator-sticker.png',
  'creator-hero.png',
  'creator-app-128.png',
  'creator-app-192.png',
  'creator-app-512.png',
]);

export function buildWebManifestForPack(pack, { basePath = '', skinPalette = null } = {}) {
  const streamer = pack?.streamer || {};
  const name = String(streamer.name || 'Creator').trim() || 'Creator';
  const shortName = String(streamer.shortName || name).trim() || name;
  const appTitle = String(streamer.appTitle || `${shortName} 일정`).trim() || `${shortName} 일정`;
  const cleanBase = String(basePath || streamer.basePath || '').trim().replace(/^\/+|\/+$/g, '');
  const scopeUrl = cleanBase ? `/${cleanBase}/` : './';
  const isDark = Boolean(skinPalette?.active && skinPalette.skin?.defaultTheme === 'dark');
  const themeColor = skinPalette?.active
    ? ((isDark ? skinPalette.dark?.themeColor : skinPalette.light?.themeColor) || '#ffb44b')
    : '#ffb44b';
  const backgroundColor = skinPalette?.active
    ? ((isDark ? skinPalette.dark?.pageBg : skinPalette.light?.pageBg) || '#fff9f0')
    : '#fff9f0';
  const prefix = cleanBase ? `/${cleanBase}/` : './';
  const icons = [];
  const rawAvatar = typeof streamer.brandAvatar === 'string' ? streamer.brandAvatar.trim() : '';
  const avatarRel = rawAvatar.replace(/^\.\//, '');
  if (
    avatarRel
    && !avatarRel.includes('..')
    && /^(?:images|assets)\/[\w.-]+$/i.test(avatarRel)
  ) {
    const baseName = avatarRel.split('/').pop();
    if (baseName && baseName !== 'cva-logo.svg' && !TEMPLATE_ONLY_ASSET_FILES.has(baseName)) {
      const ext = baseName.split('.').pop().toLowerCase();
      const mimeType = ext === 'svg'
        ? 'image/svg+xml'
        : ext === 'webp'
          ? 'image/webp'
          : (ext === 'jpg' || ext === 'jpeg')
            ? 'image/jpeg'
            : 'image/png';
      icons.push({
        src: `${prefix}${avatarRel}`,
        sizes: ext === 'svg' ? 'any' : '192x192',
        type: mimeType,
        purpose: 'any',
      });
    }
  }
  icons.push({
    src: `${prefix}assets/cva-logo.svg`,
    sizes: 'any',
    type: 'image/svg+xml',
    purpose: 'any',
  });
  return JSON.stringify({
    name: `${name} 일정표`,
    short_name: appTitle,
    start_url: scopeUrl,
    scope: scopeUrl,
    display: 'standalone',
    background_color: backgroundColor,
    theme_color: themeColor,
    icons,
  }, null, 2) + '\n';
}

export function rewriteViewerScriptForPack(relPosix, sourceText, pack, { basePath = '', skinPalette = null } = {}) {
  const streamer = pack?.streamer || {};
  const name = streamer.name || 'Creator';
  const shortName = streamer.shortName || name;
  const chzzkChannelId = streamer.channelId || 'streamer-channel';
  const slug = streamer.slug || 'creator';
  const themeKey = streamer.themeStorageKey || `${slug}-theme`;
  const storyPrefixRe = new RegExp('https://ttaem\\.com/' + 'storytimeline/[^"\'\\s]+', 'g');
  let out = String(sourceText || '');

  if (relPosix === 'period/display-copy.js') {
    out = out.replace(/const FALLBACK_PACK = \{[\s\S]*?\};/, 'const FALLBACK_PACK = null;');
  } else if (relPosix === 'category-aliases.js') {
    out = out
      .replace(`pack.streamer.channelId === '${DEFAULT_TEMPLATE_ID}'`, 'false')
      .replace(/\[\/[^/\r\n]+\/,\s*'(?:picta2|bongfarm)'\],?\r?\n?/g, '');
  } else if (relPosix === 'operations.js') {
    out = out
      .replace(/export const CHANNEL = '[^']*';/, `export const CHANNEL = ${JSON.stringify(chzzkChannelId)};`)
      .replace(/export const BASE = '[^']*';/, `export const BASE = '';`)
      .replace(
        /(if\(raw\?\.schema!==SCHEMA\s*\|\|\s*)(?:if\(raw\?\.schema!==SCHEMA\s*\|\|\s*)?(?:raw\.streamer!==(?:'[^']*'|"[^"]*")|false)/,
        `$1raw.streamer!==${JSON.stringify(name)}`,
      )
      .replace("location.origin==='https://ttaem.com'", 'false')
      .replaceAll('', '');
  } else if (relPosix === 'schedule-model.js') {
    out = out.replace(/\|\|\s*"Creator"/g, `|| ${JSON.stringify(name)}`);
  } else if (relPosix === 'links.js') {
    out = out.replace("path.match(/^\\/2__DAYLINE_TEMPLATE_SLUG__\\/(\\d+)$/)?.[1] ||", '');
  } else if (relPosix === 'render.js') {
    out = out.replaceAll("'./assets/'", "'./assets/'");
  } else if (relPosix === 'dayline.js') {
    out = out
      .replaceAll("base:''", "base:''");
  } else if (relPosix === 'archive-client.js') {
    out = out.replace("return '';", "return '';");
  } else if (relPosix === 'dayline-data-source.js') {
    out = out
      .replace('metaBase != null ? cleanBasePath(metaBase) : ""', 'metaBase != null ? cleanBasePath(metaBase) : ""')
      .replaceAll('', '');
  } else if (relPosix === 'period/boot-fetch.js') {
    out = out
      .replace('p.startsWith("") ? ""', 'false ? ""')
      .replaceAll('', '');
  } else if (relPosix === 'calendar.bundle.min.js' || relPosix === 'cafe.bundle.min.js') {
    out = out
      .replace(/,?\s*artwork:\{imageId:["'][^"']+["'][\s\S]*?sourceUrl:["'][^"']+["']\}/g, '')
      .replaceAll('https://ttaem.com./images/', './images/')
      .replaceAll('https://ttaem.com./assets/', './assets/')
      .replaceAll('https://ttaem.com./', './')
      .replaceAll('', '')
      .replaceAll('./assets/', './assets/')
      .replace('g.startsWith("")?""', 'false?""')
      .replaceAll('"./"', '"./"')
      .replaceAll("'./'", "'./'")
      .replaceAll('./', './')
      .replaceAll('', '')
      .replaceAll(`"${DEFAULT_TEMPLATE_ID}"`, JSON.stringify(chzzkChannelId || 'streamer-channel'))
      .replace(/\[\/(?:reserved1|reserved2)\/,\s*["'](?:picta2|bongfarm)["']\],?/g, '')
      .replaceAll('creator-hero.png', 'cva-logo.svg')
      .replaceAll('creator-sticker.png', 'cva-logo.svg')
      .replaceAll('creator-notification-test', `${slug}-notification-test`)
      .replaceAll('creator-notification-test', `${slug}-notification-test`)
      .replaceAll('Creator', shortName);
  } else if (relPosix === 'viewer-shared.bundle.min.js' || relPosix === 'period/period.bundle.min.js' || relPosix === 'timeline/timeline.bundle.min.js') {
    out = out
      .replace(/if\([A-Za-z_$][\w$]*\.startsWith\(["']\/schedule\/__DAYLINE_TEMPLATE_SLUG__["']\)\)return["']\/schedule\/__DAYLINE_TEMPLATE_SLUG__["'];?/g, '')
      .replace(/[A-Za-z_$][\w$]*\.startsWith\(["']\/schedule\/__DAYLINE_TEMPLATE_SLUG__["']\)\?["']\/schedule\/__DAYLINE_TEMPLATE_SLUG__["']/g, 'false?""')
      .replaceAll('', '')
      .replace(storyPrefixRe, '')
      .replaceAll('"cva-dayline-theme"', JSON.stringify(themeKey))
      .replaceAll('"cva-dayline-theme"', JSON.stringify(themeKey))
      .replaceAll('^【\\s*Creator', '^【\\s*[^】]+')
      .replaceAll('Creator', shortName);
  } else if (relPosix === 'period/app.js') {
    out = out
      .replace(
        'replace(/^【\\s*Creator\\s*[\\/／]\\s*([^】]+?)\\s*】(?:\\s*[-–—]\\s*.*?(?:주간핫클립|월간핫클립)!?)?$/i, "$1")',
        'trim()',
      )
      .replace('.replace(/^【\\s*Creator\\s*】\\s*[-–—]?\\s*/g, "")', '.replace(/^【\\s*[^】]+\\s*】\\s*[-–—]?\\s*/g, "")')
      .replace('.replace(/^【\\s*Creator\\s*】\\s*[-–—]?\\s*/, "")', '.replace(/^【\\s*[^】]+\\s*】\\s*[-–—]?\\s*/, "")')
      .replace(storyPrefixRe, '')
      .replaceAll('"cva-dayline-theme"', JSON.stringify(themeKey))
      .replaceAll('"cva-dayline-theme"', JSON.stringify(themeKey));
  } else if (relPosix === 'timeline/timeline.js') {
    out = out
      .replace(storyPrefixRe, '')
      .replaceAll('"cva-dayline-theme"', JSON.stringify(themeKey))
      .replaceAll('"cva-dayline-theme"', JSON.stringify(themeKey));
  } else if (relPosix === 'theme.js') {
    out = out
      .replaceAll("'cva-dayline-theme'", JSON.stringify(themeKey))
      .replaceAll("'cva-dayline-theme'", JSON.stringify(themeKey));
  } else if (relPosix === 'period/theme-init.js') {
    out = out
      .replaceAll('"cva-dayline-theme"', JSON.stringify(themeKey))
      .replaceAll('"cva-dayline-theme"', JSON.stringify(themeKey));
  } else if (relPosix === 'style.css') {
    out = out
      .replaceAll('./assets/creator-hero.png', './assets/cva-logo.svg')
      .replaceAll('./assets/creator-sticker.png', './assets/cva-logo.svg');
  } else if (relPosix === 'sw.js') {
    out = out
      .replaceAll("'./'", "'./'")
      .replaceAll('./assets/', './assets/')
      .replaceAll('creator-sticker.png', 'cva-logo.svg')
      .replaceAll('creator-hero.png', 'cva-logo.svg')
      .replaceAll(`https://chzzk.naver.com/live/${DEFAULT_TEMPLATE_ID}`, chzzkChannelId ? `https://chzzk.naver.com/live/${chzzkChannelId}` : 'https://chzzk.naver.com/')
      .replaceAll('"Creator 일정"', JSON.stringify(`${shortName} 일정`))
      .replaceAll('"Creator 일정"', JSON.stringify(`${shortName} 일정`))
      .replaceAll('./assets/creator-hero.png', './assets/cva-logo.svg');
  } else if (relPosix === 'app.js') {
    out = out
      .replace('!rawPackBase ? ""', '!rawPackBase ? ""')
      .replace(
        /const BASE\s*=\s*pack\.basePath\s*\|\|\s*["']\/schedule\/__DAYLINE_TEMPLATE_SLUG__["'];/,
        'const BASE = (pack.basePath && pack.basePath !== "/" ? pack.basePath : "").replace(/\\/+$/, "");',
      )
      .replaceAll("'Creator 일정 · 알림 테스트'", "((pack.shortName || pack.name || 'Creator') + ' 일정 · 알림 테스트')")
      .replaceAll("'/assets/creator-hero.png'", "'/assets/cva-logo.svg'")
      .replaceAll("'creator-notification-test'", "((pack.slug || 'creator') + '-notification-test')");
  } else if (relPosix === 'content.js') {
    out = out
      .replaceAll(
        "const ASSETS = './assets/';",
        "const ASSETS = (typeof location !== 'undefined' && /\\/(?:admin|studio|period|timeline|meet|collab)(?:\\/|$)/.test(location.pathname || '')) ? '../assets/' : './assets/';",
      )
      .replaceAll('creator-hero.png', 'cva-logo.svg')
      .replace(/,\s*artwork:\{imageId:'[^']+',[\s\S]*?sourceUrl:'[^']+'\}/g, '')
      .replaceAll('', '')
      .replaceAll(
        "'./' + (privateImages ? 'admin/api/images/' : 'images/')",
        "((typeof location !== 'undefined' && /\\/(?:admin|studio|period|timeline|meet|collab)(?:\\/|$)/.test(location.pathname || '')) ? '../' : './') + (privateImages ? 'admin/api/images/' : 'images/')",
      )
      .replaceAll("'./'", "'./'");
  } else if (relPosix === 'manifest.webmanifest') {
    out = buildWebManifestForPack(pack, { basePath, skinPalette });
  }
  return out;
}

async function copyFilteredViewerTree({ viewerTemplateDir: srcDir, cvaLogoPath, channelPackLib }, dstDir, pack, { basePath = '', dataMode = 'local-api' } = {}) {
  const SKIP_DIRS = new Set(['admin', 'collab', 'channel-pack', 'masks']);
  const SKIP_FILES = TEMPLATE_ONLY_ASSET_FILES;
  const skinPalette = channelPackLib?.resolveAccessibleSkinPalette ? channelPackLib.resolveAccessibleSkinPalette(pack?.skin || null) : null;
  const skinCssHash = channelPackLib?.buildSkinTokensCss
    ? createHash('sha256').update(channelPackLib.buildSkinTokensCss(pack?.skin || null)).digest('hex').slice(0, 10)
    : '';

  async function walk(curSrc) {
    const entries = await readdir(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      const fullSrc = join(curSrc, entry.name);
      const rel = relative(srcDir, fullSrc).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await mkdir(join(dstDir, rel), { recursive: true });
        await walk(fullSrc);
        continue;
      }
      if (SKIP_FILES.has(entry.name)) continue;
      const target = join(dstDir, rel);
      await mkdir(dirname(target), { recursive: true });

      if (rel === 'assets/cva-logo.svg' || rel === 'period/assets/cva-logo.svg') {
        await copyFile(cvaLogoPath, target);
      } else if (entry.name.endsWith('.html')) {
        const html = await readFile(fullSrc, 'utf8');
        const rewritten = rewriteViewerHtmlForPack(html, {
          pack,
          dataMode,
          basePath,
          isRootIndex: rel === 'index.html',
          isCafePage: rel === 'cafe.html',
          skinPalette,
          skinCssHash,
        });
        await writeFile(target, rewritten, 'utf8');
      } else if (
        entry.name.endsWith('.js') ||
        entry.name.endsWith('.mjs') ||
        entry.name.endsWith('.css') ||
        entry.name === 'manifest.webmanifest'
      ) {
        const code = await readFile(fullSrc, 'utf8');
        const rewritten = rewriteViewerScriptForPack(rel, code, pack, { basePath, skinPalette });
        await writeFile(target, rewritten, 'utf8');
      } else {
        await copyFile(fullSrc, target);
      }
    }
  }

  await mkdir(dstDir, { recursive: true });
  const existingEntries = await readdir(dstDir, { withFileTypes: true }).catch(() => []);
  for (const entry of existingEntries) {
    if (entry.name === 'images' || entry.name === 'cafe-merch') continue;
    await rm(join(dstDir, entry.name), { recursive: true, force: true });
  }
  await walk(srcDir);
  const favicon = join(dstDir, 'assets/cva-micro.svg');
  const microSrc = join(dirname(cvaLogoPath), 'cva-micro.svg');
  if (!existsSync(favicon) && existsSync(microSrc)) await copyFile(microSrc, favicon);
}

export async function syncWorkspaceViewerAssets(workspaceDir, { rootDir } = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  if (!existsSync(paths.configPath)) return { synced: false, reason: 'no_config' };
  const engine = await loadSharedEngine(rootDir);
  const srcDir = engine.layout.viewerTemplateDir;
  if (!existsSync(srcDir)) return { synced: false, reason: 'no_template' };
  const sigFiles = [
    'smart-schedule-parser.js', 'kst-date.js', 'studio-client.js',
    'index.html', 'cafe.html', 'skin.css', 'calendar.bundle.min.js', 'cafe.bundle.min.js', 'viewer-shared.bundle.min.js',
    'period/index.html', 'period/period.bundle.min.js', 'period/styles.css', 'period/watch-focus.css', 'period/atlas.css',
    'timeline/index.html', 'timeline/timeline.bundle.min.js', 'timeline/timeline.css',
    'meet/index.html',
  ];
  const sigParts = [];
  for (const rel of sigFiles) {
    const p = join(srcDir, rel);
    if (!existsSync(p)) continue;
    const st = await stat(p);
    sigParts.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
  }
  const sig = `v2|${sigParts.join('|')}`;
  const sigPath = join(paths.webDir, '.dayline-template-sig');
  try {
    const curSig = (await readFile(sigPath, 'utf8')).trim();
    const rootHtmlPath = join(paths.webDir, 'index.html');
    if (curSig === sig && existsSync(rootHtmlPath)
        && existsSync(join(paths.webDir, 'channel-pack', 'skin-tokens.css'))
        && existsSync(join(paths.channelPackDir, 'skin-tokens.css'))) {
      const rootHtml = await readFile(rootHtmlPath, 'utf8');
      if (rootHtml.includes('content="local-api"')) {
        return { synced: false, reason: 'up_to_date' };
      }
    }
  } catch {}
  const packRaw = await (async () => {
    const scPath = join(paths.channelPackDir, 'streamer.config.json');
    if (!existsSync(scPath)) return null;
    const streamer = JSON.parse(await readFile(scPath, 'utf8'));
    const taxPath = join(paths.channelPackDir, 'taxonomy.json');
    const curPath = join(paths.channelPackDir, 'curation-overrides.json');
    const spPath = join(paths.channelPackDir, 'scoring-profile.json');
    const skPath = join(paths.channelPackDir, 'skin.json');
    const taxonomy = existsSync(taxPath) ? JSON.parse(await readFile(taxPath, 'utf8')) : { schemaVersion: 1 };
    const curation = existsSync(curPath) ? JSON.parse(await readFile(curPath, 'utf8')) : { schemaVersion: 1 };
    const scoringProfile = existsSync(spPath) ? JSON.parse(await readFile(spPath, 'utf8')) : undefined;
    const skin = existsSync(skPath) ? JSON.parse(await readFile(skPath, 'utf8')) : undefined;
    return { schemaVersion: 1, streamer, taxonomy, curation, ...(scoringProfile ? { scoringProfile } : {}), ...(skin ? { skin } : {}) };
  })();
  if (!packRaw) return { synced: false, reason: 'no_pack' };
  const pack = engine.channelPackLib.normalizeChannelPack(packRaw);
  const skinPalette = engine.channelPackLib.resolveAccessibleSkinPalette ? engine.channelPackLib.resolveAccessibleSkinPalette(pack.skin || null) : null;
  const skinCss = engine.channelPackLib.buildSkinTokensCss ? engine.channelPackLib.buildSkinTokensCss(pack.skin || null) : '/* Default DAYLINE skin: no overrides applied. */\n';
  const skinCssHash = createHash('sha256').update(skinCss).digest('hex').slice(0, 10);
  const preserveSkipDirs = new Set(['admin', 'collab', 'channel-pack', 'images', 'cafe-merch', 'data', 'masks']);
  const SKIP_FILES = TEMPLATE_ONLY_ASSET_FILES;
  const cvaLogoPath = engine.layout.cvaLogoPath;
  const copyInPlace = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullSrc = join(dir, entry.name);
      const rel = fullSrc.slice(srcDir.length + 1).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        if (preserveSkipDirs.has(rel) || preserveSkipDirs.has(entry.name)) continue;
        await copyInPlace(fullSrc);
        continue;
      }
      if (SKIP_FILES.has(entry.name)) continue;
      const target = join(paths.webDir, rel);
      await mkdir(dirname(target), { recursive: true });
      if (rel === 'assets/cva-logo.svg' || rel === 'period/assets/cva-logo.svg') {
        await copyFile(cvaLogoPath, target);
      } else if (entry.name.endsWith('.html')) {
        const html = await readFile(fullSrc, 'utf8');
        await writeFile(target, rewriteViewerHtmlForPack(html, { pack, dataMode: 'local-api', basePath: '', isRootIndex: rel === 'index.html', isCafePage: rel === 'cafe.html', skinPalette, skinCssHash }), 'utf8');
      } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs') || entry.name.endsWith('.css') || entry.name === 'manifest.webmanifest') {
        const code = await readFile(fullSrc, 'utf8');
        await writeFile(target, rewriteViewerScriptForPack(rel, code, pack, { basePath: '', skinPalette }), 'utf8');
      } else {
        await copyFile(fullSrc, target);
      }
    }
  };
  await mkdir(paths.webDir, { recursive: true });
  await copyInPlace(srcDir);
  await writeChannelPackFiles(
    [paths.channelPackDir, join(paths.webDir, 'channel-pack')],
    pack,
    { channelPackLib: engine.channelPackLib },
  );
  if (existsSync(engine.layout.channelPackIndexPath)) {
    await mkdir(paths.channelPackDir, { recursive: true });
    await mkdir(join(paths.webDir, 'channel-pack'), { recursive: true });
    await copyFile(engine.layout.channelPackIndexPath, join(paths.channelPackDir, 'index.js'));
    await copyFile(engine.layout.channelPackIndexPath, join(paths.webDir, 'channel-pack', 'index.js'));
  }
  await writeFile(sigPath, sig + '\n', 'utf8');
  return { synced: true };
}

export async function writeChannelPackFiles(targetDirs, pack, { channelPackLib = null, preserveExistingSkin = true } = {}) {
  let cpLib = channelPackLib;
  if (!cpLib) {
    try { cpLib = (await loadSharedEngine()).channelPackLib; } catch {}
  }
  const hasExplicitSkin = Object.hasOwn(pack || {}, 'skin');
  let resolvedSkin = hasExplicitSkin ? (pack.skin || null) : null;
  if (!hasExplicitSkin && preserveExistingSkin) {
    for (const dir of targetDirs) {
      const skPath = join(dir, 'skin.json');
      if (existsSync(skPath)) {
        try { resolvedSkin = JSON.parse(await readFile(skPath, 'utf8')); break; } catch {}
      }
    }
  }
  const effectivePack = resolvedSkin && !hasExplicitSkin
    ? (cpLib?.normalizeChannelPack ? cpLib.normalizeChannelPack({ ...pack, skin: resolvedSkin }) : { ...pack, skin: resolvedSkin })
    : pack;
  const streamerJson = JSON.stringify(effectivePack.streamer, null, 2) + '\n';
  const taxonomyJson = JSON.stringify(effectivePack.taxonomy, null, 2) + '\n';
  const curationJson = JSON.stringify(effectivePack.curation, null, 2) + '\n';
  const scoringJson = effectivePack.scoringProfile ? JSON.stringify(effectivePack.scoringProfile, null, 2) + '\n' : '';
  const skinActive = Boolean(effectivePack.skin && !(cpLib?.isDefaultPackSkin ? cpLib.isDefaultPackSkin(effectivePack.skin) : false));
  const skinJson = skinActive ? JSON.stringify(effectivePack.skin, null, 2) + '\n' : '';
  const skinCss = cpLib?.buildSkinTokensCss
    ? cpLib.buildSkinTokensCss(effectivePack.skin || null)
    : '/* Default DAYLINE skin: no overrides applied. */\n';
  const browserPackJs = `/* Generated by cva-dayline init */
(function (root) {
  const pack = ${JSON.stringify(effectivePack)};
  root.DAYLINE_CHANNEL_PACK = pack;
})(typeof window !== 'undefined' ? window : globalThis);
`;
  const packDataJs = `/* Generated by cva-dayline init */
export const RAW_CHANNEL_PACK = ${JSON.stringify(effectivePack, null, 2)};
export default RAW_CHANNEL_PACK;
`;

  for (const dir of targetDirs) {
    await mkdir(dir, { recursive: true });
    await Promise.all([
      writeFile(join(dir, 'streamer.config.json'), streamerJson, 'utf8'),
      writeFile(join(dir, 'taxonomy.json'), taxonomyJson, 'utf8'),
      writeFile(join(dir, 'curation-overrides.json'), curationJson, 'utf8'),
      ...(scoringJson ? [writeFile(join(dir, 'scoring-profile.json'), scoringJson, 'utf8')] : []),
      ...(skinJson
        ? [writeFile(join(dir, 'skin.json'), skinJson, 'utf8')]
        : [rm(join(dir, 'skin.json'), { force: true }).catch(() => {})]),
      writeFile(join(dir, 'skin-tokens.css'), skinCss, 'utf8'),
      writeFile(join(dir, 'browser-pack.js'), browserPackJs, 'utf8'),
      writeFile(join(dir, 'pack-data.js'), packDataJs, 'utf8'),
    ]);
  }
}

export async function initWorkspace(workspaceDir, options = {}) {
  const engine = await loadSharedEngine(options.rootDir);
  const { normalizeChannelPack } = engine.channelPackLib;
  const { validateCollectorProviderConfig } = engine.collectorProvider;
  const fetchFn = options.fetch || globalThis.fetch;

  const paths = resolveWorkspacePaths(workspaceDir);
  const chzzkInput = options.chzzkChannelId || options.chzzkUrl || '';
  const chzzkResolved = options.recordsOnly && !chzzkInput ? { channelId: '', channelName: '', channelImageUrl: '', channelDescription: '' } : await resolveChzzkChannelIdentity(chzzkInput, {
    fetchFn,
    lookupName: !String(options.name || '').trim(),
    lookupProfile: true,
  });
  const chzzkChannelId = chzzkResolved.channelId;

  const ytMainInput = options.youtubeChannelId || options.youtubeUrl || '';
  const lookup = { fetchFn:options.youtubeIdentity || fetchFn, onBlocked:options.onYoutubeBlocked };
  const ytMainResolved = await resolveYoutubeChannelIdentity(ytMainInput, lookup);
  const youtubeChannelId = ytMainResolved.channelId;

  const ytVodInput = options.youtubeVodChannelId || options.youtubeVodUrl || '';
  let ytVodResolved = await resolveYoutubeChannelIdentity(ytVodInput, lookup);
  if (!ytVodInput && !ytVodResolved.channelId && youtubeChannelId && options.autoDiscoverReplay !== false) {
    const existingCfgPath = join(paths.channelPackDir, 'streamer.config.json');
    let hasExistingVodId = false;
    try {
      if (existsSync(existingCfgPath)) {
        const prevCfg = JSON.parse(await readFile(existingCfgPath, 'utf8'));
        hasExistingVodId = Boolean(prevCfg?.youtubeVodChannelId);
      }
    } catch {
      hasExistingVodId = false;
    }
    if (!hasExistingVodId) {
      const baseNameHint = String(options.name || chzzkResolved.channelName || ytMainResolved.channelName || '')
        .replace(/[【\[][^】\]]*[】\]]/g, '')
        .trim()
        .split(/\s+/)[0] || '';
      const candidates = await scanYoutubeReplayCandidates(youtubeChannelId, baseNameHint, { fetchFn: lookup.fetchFn });
      const likely = candidates.filter((c) => c.likelyReplay && c.channelId && c.channelId !== youtubeChannelId);
      const named = baseNameHint ? likely.find((c) => c.title.includes(baseNameHint)) : null;
      const autoReplay = named || (likely.length === 1 && likely[0].detectedFrom === 'featured_channels' ? likely[0] : null);
      if (autoReplay) {
        ytVodResolved = {
          channelId: autoReplay.channelId,
          channelName: autoReplay.title || '',
          avatarUrl: '',
          canonicalUrl: autoReplay.url,
        };
      }
    }
  }
  const youtubeVodChannelId = ytVodResolved.channelId;
  if (options.publicOnly && youtubeChannelId && youtubeChannelId === youtubeVodChannelId) {
    throw new Error('RECAP_SAME_YOUTUBE_CHANNEL: 편집본과 다시보기가 같은 채널이면 --youtube 주소만 입력하세요.');
  }

  const name = String(options.name || chzzkResolved.channelName || ytMainResolved.channelName || '').trim();
  if (!name) throw new Error('STREAMER_NAME_REQUIRED');

  const handleMatch = String(ytMainInput || '').match(/@([A-Za-z0-9_.-]+)/);
  const fallbackSlug = slugify(handleMatch?.[1] || '', '')
    || (chzzkChannelId ? `ch-${chzzkChannelId.slice(0, 8)}` : (youtubeChannelId ? `yt-${youtubeChannelId.slice(2, 10).toLowerCase()}` : 'creator'));
  const slug = slugify(options.slug || name, fallbackSlug);
  const shortName = String(options.shortName || name).trim() || name;

  const envFromFile = options.publicOnly ? {} : await readEnvLocalFile(paths.envLocalPath);
  const youtubeApiKeyFile = String(
    options.youtubeApiKeyFile !== undefined
      ? options.youtubeApiKeyFile
      : (envFromFile.YOUTUBE_API_KEY_FILE || process.env.YOUTUBE_API_KEY_FILE || ''),
  ).trim();
  const keyFromFile = youtubeApiKeyFile ? await readYoutubeApiKeyFile(youtubeApiKeyFile) : '';
  const youtubeApiKey = String(
    options.youtubeApiKey !== undefined
      ? options.youtubeApiKey
      : (keyFromFile || process.env.YOUTUBE_API_KEY || envFromFile.YOUTUBE_API_KEY || ''),
  ).trim();
  const rawProvider = String(options.provider || '').trim();
  const isKeylessAlias = rawProvider === 'keyless';
  const normalizedProvider = isKeylessAlias ? 'rss_public' : rawProvider;
  let fallbackReason = '';
  let provider = normalizedProvider === 'youtube_api'
    ? 'youtube_api'
    : ((!normalizedProvider || normalizedProvider === 'auto') && youtubeApiKey ? 'youtube_api' : (normalizedProvider && normalizedProvider !== 'auto' ? normalizedProvider : 'rss_public'));
  if (provider === 'youtube_api' && !youtubeApiKey && options.requireApiKey !== true) {
    provider = 'rss_public';
    fallbackReason = 'youtube_api_key_missing';
  }
  const ytdlpSlowEnrich = provider === 'youtube_api'
    ? false
    : (options.ytdlpSlowEnrich !== undefined
        ? Boolean(options.ytdlpSlowEnrich)
        : (rawProvider === 'rss_public' ? false : true));

  const collectorValidation = validateCollectorProviderConfig({
    mode: provider,
    apiKey: youtubeApiKey,
    ytdlpSlowEnrich: ytdlpSlowEnrich
      ? { enabled: true, userConsented: true }
      : null,
  });
  const validatedProvider = collectorValidation.mode;
  const validatedYtdlpEnabled = Boolean(collectorValidation.ytdlpSlowEnrich?.enabled);

  let existingWsCfg = null;
  let existingStreamer = null;
  let existingTaxonomy = null;
  let existingCuration = null;
  let existingScoringProfile = null;
  let existingSkin = null;
  try {
    if (existsSync(paths.configPath)) {
      const parsedCfg = JSON.parse(await readFile(paths.configPath, 'utf8'));
      const priorChannel = String(parsedCfg?.streamer?.channelId || '').trim();
      if (!priorChannel || !chzzkChannelId || priorChannel === chzzkChannelId) {
        existingWsCfg = parsedCfg;
      }
    }
    if (existingWsCfg || !existsSync(paths.configPath)) {
      const scPath = join(paths.channelPackDir, 'streamer.config.json');
      if (existsSync(scPath)) {
        const parsedSt = JSON.parse(await readFile(scPath, 'utf8'));
        const priorChannel = String(parsedSt?.channelId || '').trim();
        if (!priorChannel || !chzzkChannelId || priorChannel === chzzkChannelId) {
          existingStreamer = parsedSt;
          const taxPath = join(paths.channelPackDir, 'taxonomy.json');
          const curPath = join(paths.channelPackDir, 'curation-overrides.json');
          const spPath = join(paths.channelPackDir, 'scoring-profile.json');
          const skPath = join(paths.channelPackDir, 'skin.json');
          if (existsSync(taxPath)) existingTaxonomy = JSON.parse(await readFile(taxPath, 'utf8'));
          if (existsSync(curPath)) existingCuration = JSON.parse(await readFile(curPath, 'utf8'));
          if (existsSync(spPath)) existingScoringProfile = JSON.parse(await readFile(spPath, 'utf8'));
          if (existsSync(skPath)) existingSkin = JSON.parse(await readFile(skPath, 'utf8'));
        }
      }
    }
  } catch {
    // Ignore unreadable prior metadata; proceed with clean normalization.
  }

  const escName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const existingAvatarRel = String(existingStreamer?.brandAvatar || '').trim();
  const hasExistingAvatar = Boolean(existingAvatarRel && /^\.\/images\/[\w.-]+$/i.test(existingAvatarRel) && existsSync(join(paths.webDir, existingAvatarRel.slice(2))));
  let resolvedBrandAvatar = hasExistingAvatar ? existingAvatarRel : '';
  if (!resolvedBrandAvatar) {
    const candidateAvatar = chzzkResolved.channelImageUrl || ytMainResolved.avatarUrl || '';
    if (candidateAvatar) {
      resolvedBrandAvatar = await downloadChannelAvatarToWorkspace(candidateAvatar, join(paths.webDir, 'images'), { fetchFn });
    }
  }
  const defaultChzzkUrl = chzzkChannelId ? `https://chzzk.naver.com/live/${chzzkChannelId}` : '';
  const defaultYoutubeUrl = ytMainResolved.canonicalUrl || (youtubeChannelId ? `https://www.youtube.com/channel/${youtubeChannelId}` : '');
  const defaultReplayUrl = ytVodResolved.canonicalUrl || (youtubeVodChannelId ? `https://www.youtube.com/channel/${youtubeVodChannelId}` : '');
  const defaultDescription = chzzkResolved.channelDescription
    ? chzzkResolved.channelDescription
    : `${name}의 방송 일정과 다시보기·편집본 기록을 한눈에 확인하세요.`;

  const normalizedPack = normalizeChannelPack({
    schemaVersion: 1,
    streamer: {
      schemaVersion: 1,
      slug,
      ...((options.includeShorts !== undefined ? options.includeShorts === true : (existingStreamer?.includeShorts ?? true))
        ? { includeShorts: true }
        : {}),
      channelId: chzzkChannelId,
      youtubeChannelId,
      youtubeVodChannelId,
      name,
      shortName,
      appTitle: `${shortName} 일정`,
      basePath: '',
      themeStorageKey: `${slug}-theme`,
      channelPrefixPatterns: Array.isArray(existingStreamer?.channelPrefixPatterns) && existingStreamer.channelPrefixPatterns.length
        ? existingStreamer.channelPrefixPatterns
        : [
            `^【\\s*${escName}\\s*】\\s*[-–—]?\\s*`,
            `^\\[\\s*${escName}\\s*\\]\\s*[-–—]?\\s*`,
          ],
      replayChannelTitlePatterns: Array.isArray(existingStreamer?.replayChannelTitlePatterns) && existingStreamer.replayChannelTitlePatterns.length
        ? existingStreamer.replayChannelTitlePatterns
        : [`${escName}\\s*(?:다시보기|풀영상)`],
      publicOrigin: String(options.publicOrigin ?? existingStreamer?.publicOrigin ?? ''),
      meetServiceUrl: String(options.meetServiceUrl ?? existingStreamer?.meetServiceUrl ?? 'https://meet.ttaem.com/'),
      cvaHomeUrl: String(options.cvaHomeUrl || existingStreamer?.cvaHomeUrl || 'https://ttaem.com'),
      storyHubUrl: String(options.storyHubUrl ?? existingStreamer?.storyHubUrl ?? ''),
      editScoringBounds: options.editScoringBounds ?? existingStreamer?.editScoringBounds ?? null,
      daylineRepoUrl: String(options.daylineRepoUrl || existingStreamer?.daylineRepoUrl || 'https://github.com/ttaem00/CVA-Dayline'),
      lokiRepoUrl: String(options.lokiRepoUrl || existingStreamer?.lokiRepoUrl || 'https://github.com/ttaem00/CVA-Loki'),
      heroSticker: existingStreamer?.heroSticker !== undefined && existingStreamer.heroSticker !== './assets/cva-logo.svg'
        ? String(existingStreamer.heroSticker || '')
        : '',
      heroAlt: String(existingStreamer?.heroAlt || `${name} 채널`),
      brandAvatar: resolvedBrandAvatar,
      links: {
        chzzkUrl: String(existingStreamer?.links?.chzzkUrl || defaultChzzkUrl),
        youtubeUrl: String(existingStreamer?.links?.youtubeUrl || defaultYoutubeUrl),
        youtubeLabel: String(existingStreamer?.links?.youtubeLabel || `${shortName} 유튜브`),
        replayUrl: String(existingStreamer?.links?.replayUrl || defaultReplayUrl),
        replayLabel: String(existingStreamer?.links?.replayLabel || '풀 다시보기'),
        cafeUrl: String(existingStreamer?.links?.cafeUrl || ''),
        cafeLabel: String(existingStreamer?.links?.cafeLabel || '팬카페'),
      },
      heroSkin: existingStreamer?.heroSkin || { variant: 'default', titleImage: '', actors: [] },
      cafe: existingStreamer?.cafe || {
        showGoods: false,
        merchUrl: '',
        videoTabLabels: { edited: '편집 영상', replays: '풀 다시보기', chzzk: '치지직' },
      },
      description: String(options.description || existingStreamer?.description || defaultDescription),
      fixtureSubjectName: name,
      searchHintExamples: [],
      attribution: {
        poweredBy: 'Powered by TTaem CVA · ttaem.com',
        cvaHomeUrl: String(options.cvaHomeUrl || 'https://ttaem.com'),
        daylineRepoUrl: String(options.daylineRepoUrl || 'https://github.com/ttaem00/CVA-Dayline'),
        lokiRepoUrl: String(options.lokiRepoUrl || 'https://github.com/ttaem00/CVA-Loki'),
      },
    },
    taxonomy: {
      schemaVersion: 1,
      ...(existingTaxonomy || {}),
      ...(options.taxonomy || {}),
    },
    curation: {
      schemaVersion: 1,
      ...(existingCuration || {}),
      ...(options.curation || {}),
    },
    ...(options.scoringProfile || existingScoringProfile
      ? { scoringProfile: options.scoringProfile || existingScoringProfile }
      : {}),
    ...(options.skin || existingSkin
      ? { skin: options.skin || existingSkin }
      : {}),
  });

  await mkdir(paths.root, { recursive: true });
  await copyFilteredViewerTree({ ...engine.layout, channelPackLib: engine.channelPackLib }, paths.webDir, normalizedPack, {
    basePath: '',
    dataMode: 'local-api',
  });
  await writeChannelPackFiles(
    [paths.channelPackDir, join(paths.webDir, 'channel-pack')],
    normalizedPack,
    { channelPackLib: engine.channelPackLib },
  );
  // Copy shared channel-pack/index.js alongside generated pack modules.
  if (existsSync(engine.layout.channelPackIndexPath)) {
    await copyFile(engine.layout.channelPackIndexPath, join(paths.channelPackDir, 'index.js'));
    await copyFile(engine.layout.channelPackIndexPath, join(paths.webDir, 'channel-pack', 'index.js'));
  }

  // Keep .env.local and state/dayline.sqlite outside web/, protected by .gitignore.
  await writeWorkspaceEnvLocal(paths.root, {
    DAYLINE_PROVIDER: validatedProvider,
    DAYLINE_YTDLP_SLOW_ENRICH: validatedYtdlpEnabled ? '1' : '0',
    YOUTUBE_API_KEY: youtubeApiKey,
    ...(youtubeApiKeyFile ? { YOUTUBE_API_KEY_FILE: resolve(youtubeApiKeyFile) } : {}),
    CVA_LOKI_REPORTS_DIR: String(options.lokiReportsDir || ''),
  });
  await ensureWorkspaceGitignore(paths.root);

  const rawVodmatchMode = String(options.vodmatchMode || 'auto').trim().toLowerCase();
  const validatedVodmatchMode = ['auto', 'llm_inferred', 'local_stt', 'skip'].includes(rawVodmatchMode)
    ? rawVodmatchMode
    : 'auto';

  const workspaceConfig = {
    schema: 'cva-dayline.workspace.v1',
    createdAt: existingWsCfg?.createdAt || new Date().toISOString(),
    streamer: normalizedPack.streamer,
    collector: {
      provider: validatedProvider,
      ytdlpSlowEnrich: validatedYtdlpEnabled,
      vodmatchMode: validatedVodmatchMode,
      syncIntervalMs: Number(options.syncIntervalMs || existingWsCfg?.collector?.syncIntervalMs || 3_600_000),
      lokiReportsDir: String(options.lokiReportsDir ?? existingWsCfg?.collector?.lokiReportsDir ?? ''),
    },
    ...(existingWsCfg?.cafe ? { cafe: existingWsCfg.cafe } : {}),
    paths: {
      webRoot: 'web',
      stateDb: 'state/dayline.sqlite',
      envLocal: '.env.local',
      channelPack: 'channel-pack',
    },
  };
  await writeFile(paths.configPath, JSON.stringify(workspaceConfig, null, 2) + '\n', 'utf8');

  const store = await openDaylineStore(paths.root, { rootDir: options.rootDir });
  try {
    await store.saveDaemonState({
      provider: validatedProvider,
      ytdlp_slow_enrich: validatedYtdlpEnabled,
      interval_ms: workspaceConfig.collector.syncIntervalMs,
      last_sync_ms: 0,
      next_due_ms: Date.now() + workspaceConfig.collector.syncIntervalMs,
      last_status: 'initialized',
    });
  } finally {
    store.close();
  }

  let avatarPalette = [];
  if (resolvedBrandAvatar && /^\.\/images\/[\w.-]+$/i.test(resolvedBrandAvatar)) {
    const localAvatarFile = join(paths.webDir, resolvedBrandAvatar.slice(2));
    if (existsSync(localAvatarFile)) {
      const { extractAvatarPalette } = await import('./skin.mjs');
      avatarPalette = await extractAvatarPalette(localAvatarFile).catch(() => []);
    }
  }

  let appliedSkin = null;
  const skinOpt = typeof options.skin === 'string' ? options.skin.trim().toLowerCase() : '';
  if (skinOpt) {
    const { applyWorkspaceSkin } = await import('./skin.mjs');
    if (skinOpt === 'default' || skinOpt === 'reset') {
      appliedSkin = await applyWorkspaceSkin(paths.root, { reset: true }, { rootDir: options.rootDir });
    } else if (skinOpt === 'auto') {
      appliedSkin = await applyWorkspaceSkin(paths.root, { auto: true }, { rootDir: options.rootDir, respectLock: true });
    } else {
      appliedSkin = await applyWorkspaceSkin(paths.root, { preset: skinOpt, intensity: 'subtle' }, { rootDir: options.rootDir, respectLock: true });
    }
  }

  return {
    ok: true,
    workspace: paths.root,
    paths,
    streamer: normalizedPack.streamer,
    collector: {
      ...workspaceConfig.collector,
      ...(fallbackReason ? { fallbackReason } : {}),
    },
    ...(appliedSkin ? { skin: appliedSkin.skin } : {}),
    skinHints: {
      avatarPalette,
      recommendedDefaultIntensity: 'subtle',
    },
  };
}
