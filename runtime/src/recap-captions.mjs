import { retryDelay } from './youtube-retry.mjs';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { extractBalancedJsonAfter } from './ytdlp-bootstrap.mjs';
import { challenge, playerMarker, playerRestriction } from './youtube-archive.mjs';

const WATCH = 'https://www.youtube.com';
const MAX_BYTES = 4 * 1024 * 1024;

async function publicText(url, fetchFn, signal) {
  const response = await fetchFn(url.href, {
    credentials: 'omit', redirect: 'manual', signal, headers: { 'Accept-Language': 'ko-KR,ko;q=0.9' },
  });
  if (!response.ok || Number(response.headers.get('content-length')) > MAX_BYTES) {
    try { await response.body?.cancel(); } catch { /* Preserve the HTTP status. */ }
    if ([401, 403, 429].includes(response.status) || (response.status >= 300 && response.status < 400) ||
        (response.status >= 500 && response.headers.has('retry-after'))) {
      throw Object.assign(new Error('CAPTIONS_RESTRICTED'), {retryAfterMs:retryDelay(response.headers, Date.now())});
    }
    if (response.status >= 500) throw new Error('CAPTIONS_UNAVAILABLE');
    return '';
  }
  if (!response.body) return '';
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) return '';
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

// Only a Korean track explicitly advertised by this video's public player.
// Signed URLs never enter the database, the attempt ledger or user-facing errors.
export async function readPublicCaption(video, fetchFn, signal) {
  const { videoId, channelId } = video;
  if (!/^[\w-]{11}$/.test(videoId)) return '';
  const html = await publicText(new URL(`/watch?v=${videoId}&hl=ko`, WATCH), fetchFn, signal);
  if (challenge.test(html)) throw new Error('CAPTIONS_RESTRICTED');
  const marker = html.match(playerMarker);
  const player = marker && extractBalancedJsonAfter(html.slice(marker.index), marker[0]);
  if (!player?.playabilityStatus?.status) throw new Error('CAPTIONS_UNAVAILABLE');
  const status = player?.playabilityStatus?.status;
  const restriction = playerRestriction(player.playabilityStatus);
  if (restriction === 'provider') throw new Error('CAPTIONS_RESTRICTED');
  if (restriction === 'video') return '';
  if (restriction === 'retry') throw new Error('CAPTIONS_UNAVAILABLE');
  const details = player?.videoDetails;
  if (status !== 'OK' || details?.videoId !== videoId || (channelId && details.channelId !== channelId)
      || details.isPrivate || details.isLive || details.isUpcoming || player?.microformat?.playerMicroformatRenderer?.isUnlisted) return '';

  const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!Array.isArray(tracks)) return '';
  const korean = tracks.filter(track => /^ko(?:-KR|-orig)?$/i.test(track?.languageCode));
  const track = korean.find(t => t.kind !== 'asr') || korean[0];
  if (!track?.baseUrl || !URL.canParse(track.baseUrl)) return '';
  const url = new URL(track.baseUrl);
  if (url.origin !== WATCH || url.username || url.password || url.pathname !== '/api/timedtext'
      || url.searchParams.get('v') !== videoId || url.searchParams.getAll('v').length !== 1) return '';
  url.searchParams.set('fmt', 'vtt');
  const text = await publicText(url, fetchFn, signal);
  // An advertised track returning zero bytes is not evidence of a missing track.
  if (challenge.test(text)) throw new Error('CAPTIONS_RESTRICTED');
  if (!/^WEBVTT\b/.test(text.trimStart())) throw new Error('CAPTIONS_UNAVAILABLE');
  return text;
}

// Use the same public, isolated runner selected for the channel listing.
// Keep the temporary files private until the channel and visibility agree.
export async function acquireKoreanCaption(video, { runner, cacheDir, signal, decodeJson, usable = text => text.includes('-->') }) {
  const { videoId, channelId } = video;
  if (!runner || !/^[\w-]{11}$/.test(videoId) || !/^UC[\w-]{22}$/.test(channelId)) return { status: 'ineligible' };
  const dir = await mkdtemp(join(cacheDir, '.sub-'));
  try {
    const { stdout, stderr, partial } = await runner.execFileFn(runner.binaryPath, [
      '--ignore-config', '--no-plugin-dirs', '--no-cookies', '--no-cache-dir', '--no-playlist',
      '--no-cookies-from-browser', '--no-js-runtimes', '--no-remote-components', '--skip-download',
      ...(Number(process.versions.node.split('.')[0]) >= 22 ? ['--js-runtimes', 'node:' + process.execPath] : []),
      '--socket-timeout', '8', '--retries', '0', '--extractor-retries', '0',
      '--write-subs', '--write-auto-subs', '--sub-langs', 'ko-orig,ko,ko-KR', '--sub-format', 'vtt/srt/json3',
      '--ignore-no-formats-error',
      '--no-simulate', '--print', 'video:%(id)s|%(channel_id)s|%(availability)s|%(language)s|%(subtitles.ko.0.ext)s|%(subtitles.ko-KR.0.ext)s',
      '-o', 'track.%(ext)s', '--', WATCH + '/watch?v=' + videoId,
    ], { cwd: dir, signal, timeout: 25000, maxBuffer: 256 * 1024 }).catch(error => {
      // VODMatch can use a complete subtitle even if another requested track failed.
      // Only a normal yt-dlp error exit can supply an identity for this check.
      if (error.code !== 1 || error.killed || error.signal || captionDenial(error.message)) throw error;
      return { stdout: error.stdout, stderr: error.stderr, partial: true };
    });
    const denial = captionDenial(stderr);
    if (denial) return { status: denial };
    if (signal?.aborted || !stdout) return { status: 'unavailable' };
    const identity = stdout.trim();
    const fields = identity.split('|');
    if (/[\r\n]/.test(identity) || ![4, 6].includes(fields.length)) return { status: 'ineligible' };
    const [id, owner, access, language, nativeKo, nativeKr] = fields;
    if (id !== videoId || owner !== channelId || access !== 'public') return { status: 'ineligible' };
    if (language && !/^(ko(-KR)?|NA)$/.test(language)) return { status: 'unsupported_language' };
    let status = partial ? 'unavailable' : 'no_track';
    // yt-dlp resolves manual before automatic within each language. Prefer
    // actual native Korean over ko-orig (ASR), without another watch request.
    const native = (ext, lang) => ext && ext !== 'NA' ? [lang] : [];
    const languages = new Set([...native(nativeKo, 'ko'), ...native(nativeKr, 'ko-KR'), 'ko-orig', 'ko', 'ko-KR']);
    for (const lang of languages) for (const format of ['vtt', 'srt', 'json3']) {
      const file = join(dir, 'track.' + lang + '.' + format);
      const info = await lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
      if (!info?.isFile()) continue;
      status = 'insufficient';
      if (info.size > 16 * 1024 * 1024 || !info.size) continue;
      let text = await readFile(file, 'utf8');
      if (format === 'json3') {
        if (!decodeJson) continue;
        try { text = decodeJson(text); }
        catch (error) { if (error instanceof SyntaxError) continue; throw error; }
      }
      if (usable(text)) return { status: 'received', format: format === 'json3' ? 'vtt' : format, text };
    }
    return { status };
  } catch (error) {
    return { status: captionDenial([error.stderr, error.message].join(' ')) || 'unavailable' };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {});
  }
}

function captionDenial(reason = '') {
  const scope = playerRestriction({reason});
  if (scope === 'provider' || /HTTP (?:Error )?(?:401|403|429)|retry-after/i.test(reason)) return 'restricted';
  if (scope === 'video') return 'ineligible';
  return /sign in|requires authentication/i.test(reason) ? 'restricted' : '';
}

// Public transcripts show cue starts, not exact word boundaries. As in
// VODMatch, only use a cue bounded by the following timestamp.
export function transcriptVtt(rows, duration) {
  if (!Number.isSafeInteger(duration) || duration < 1 || !Array.isArray(rows) || rows.length > 60000) return '';
  const parts = ['WEBVTT'];
  const clock = sec => [Math.floor(sec / 3600), Math.floor(sec / 60) % 60, sec % 60]
    .map(n => String(n).padStart(2, '0')).join(':') + '.000';
  let previous;
  let bytes = parts[0].length;
  for (const row of rows) {
    if (!Array.isArray(row)) return '';
    const [stamp, text] = row;
    if (typeof stamp !== 'string' || typeof text !== 'string' || text.length > 2048 || !text.trim()) return '';
    const match = /^(?:(\d{1,2}):)?(\d{1,2}):([0-5]\d)$/.exec(stamp);
    if (!match || Number(match[2]) >= 60) return '';
    const start = Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    if (start > duration || start < previous?.start) return '';
    if (previous && start > previous.start) {
      const cue = clock(previous.start) + ' --> ' + clock(start) + '\n' + previous.text;
      bytes += 2 + Buffer.byteLength(cue);
      if (bytes > MAX_BYTES) return '';
      parts.push(cue);
    }
    previous = {start, text:text.replace(/\s+/gu, ' ').replaceAll('-->', '→').trim()};
  }
  const result = parts.join('\n\n');
  return /[가-힣]/u.test(result) ? result : '';
}

export async function readBrowserTranscript(browser, video, signal) {
  const { videoId, channelId } = video ?? {};
  if (typeof videoId !== 'string' || !/^[\w-]{11}$/.test(videoId) ||
      typeof channelId !== 'string' || !/^UC[\w-]{22}$/.test(channelId)) return {status:'ineligible'};
  if (signal?.aborted) return {status:'unavailable'};
  let page, closing;
  const stop = () => closing ??= Promise.resolve().then(() => page?.close()).catch(() => {});
  let limited = false;
  const restrictionResult = {status:'restricted'};
  try {
    page = await browser.newPage({locale:'ko-KR', acceptDownloads:false, serviceWorkers:'block'});
    signal?.addEventListener('abort', stop, {once:true});
    if (signal?.aborted) return {status:'unavailable'};
    const url = WATCH + '/watch?v=' + videoId + '&hl=ko';
    const denied = response => {
      const status = response?.status();
      const after = response?.headers?.()?.['retry-after'];
      if (![401,403,429].includes(status) && !(status >= 500 && after != null)) return false;
      if (after) {
        const delay = retryDelay(new Headers({'retry-after':after}), Date.now());
        if (delay > (restrictionResult.retryAfterMs || 0)) restrictionResult.retryAfterMs = delay;
      }
      return true;
    };
    page.on('response', response => {
      const resource = new URL(response.url());
      if (resource.origin === WATCH && (resource.pathname.endsWith('/get_transcript') || resource.pathname === '/api/timedtext') &&
          denied(response)) {
        limited = true;
        void stop();
      }
    });
    const sameVideo = () => {
      const here = new URL(page.url());
      return here.origin === WATCH && here.pathname === '/watch' && here.searchParams.get('v') === videoId &&
        here.searchParams.getAll('v').length === 1;
    };
    const res = await page.goto(url, {waitUntil:'domcontentloaded',timeout:14000});
    if (denied(res) || limited || res?.request().redirectedFrom()) return restrictionResult;
    if (!res?.ok() || !sameVideo()) return {status:'unavailable'};
    const info = await page.evaluate(() => {
      document.querySelector('video')?.pause();
      const player = window.ytInitialPlayerResponse;
      const details = player?.videoDetails;
      const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      return {
        challenge: Boolean(document.querySelector('form#captcha-form,form[action*="/sorry/"]')),
        status:player?.playabilityStatus?.status, reason:player?.playabilityStatus?.reason,
        messages:player?.playabilityStatus?.messages, id:details?.videoId, channel:details?.channelId,
        duration:Number(details?.lengthSeconds),
        excluded:!!(details?.isPrivate || details?.isLive || details?.isUpcoming || player?.microformat?.playerMicroformatRenderer?.isUnlisted),
        korean:Array.isArray(tracks) && tracks.some(t => /^ko(?:-KR|-orig)?$/i.test(t?.languageCode)),
      };
    });
    const restriction = playerRestriction(info);
    if (limited || info.challenge || restriction === 'provider') return restrictionResult;
    if (restriction === 'video') return {status:'ineligible'};
    if (!info.status || restriction === 'retry') return {status:'unavailable'};
    if (info.status !== 'OK' || info.id !== videoId || info.channel !== channelId || info.excluded) return {status:'ineligible'};
    if (!Number.isSafeInteger(info.duration) || info.duration < 1) return {status:'unavailable'};
    if (!info.korean) return {status:'no_track'};
    // Use YouTube's own transcript control, never signed track URLs or user sessions.
    const expand = page.locator('#description-inline-expander #expand:visible, #description #expand:visible').first();
    const button = page.getByRole('button', {name:/스크립트 표시|show transcript/i}).first();
    await expand.or(button.filter({visible:true})).first().waitFor({state:'visible', timeout:7500});
    if (await expand.isVisible() && !limited) await expand.click({timeout:2000});
    if (limited) return restrictionResult;
    await button.click({timeout:5300});
    const segments = page.locator('transcript-segment-view-model, ytd-transcript-segment-renderer');
    await segments.first().waitFor({state:'visible', timeout:7000});
    const rows = await segments.evaluateAll(nodes => nodes.slice(0,60001).map(node => [
      node.querySelector('.ytwTranscriptSegmentViewModelTimestamp,.segment-timestamp')?.textContent.trim(),
      node.querySelector('span.ytAttributedStringHost,.segment-text')?.textContent.trim(),
    ]));
    if (limited) return restrictionResult;
    if (signal?.aborted) return {status:'unavailable'};
    if (!sameVideo()) return {status:'ineligible'};
    const text = transcriptVtt(rows, info.duration);
    return text ? {status:'received',text,format:'vtt'} : {status:'insufficient'};
  } catch {
    return limited ? restrictionResult : {status:'unavailable'};
  } finally {
    signal?.removeEventListener('abort',stop);
    await stop();
  }
}
