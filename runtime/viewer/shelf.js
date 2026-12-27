import { icon, text, offset, month } from './mast.js';
import { boardMonth } from './board-data.js';
import { kstDate } from './plan-view.js';
import { turnPage } from './gate.js';

const $ = selector => document.querySelector(selector);
const pack = globalThis.DAYLINE_CHANNEL_PACK?.streamer || {};
const kinds = { edited: 'youtube_edit', replays: 'youtube_full_replay', chzzk: 'chzzk_vod' };
const compact = matchMedia('(max-width:600px)');
const pageSize = () => compact.matches ? 2 : 3;
const external = 'target="_blank" rel="noopener noreferrer"';
const tabs = [...document.querySelectorAll('.screening [data-channel]')];
let selected = 'edited', products = [], byChannel = {}, generation = 0;
let archiveFailed = false;

// Apply channel-pack video tab labels without hardcoded creator names.
const tabLabels = pack.cafe?.videoTabLabels || {};
for (const tab of tabs) {
  const key = tab.dataset.channel;
  const label = tabLabels[key] || (key === 'edited' ? '편집 영상' : key === 'replays' ? '풀 다시보기' : '치지직');
  const existingImg = tab.querySelector('img');
  tab.replaceChildren(...(existingImg ? [existingImg] : []), document.createTextNode(label));
}

function stripChannelPrefix(rawTitle) {
  let title = String(rawTitle || '');
  const patterns = Array.isArray(pack.channelPrefixPatterns) ? pack.channelPrefixPatterns : [];
  for (const pat of patterns) {
    try {
      const stripped = title.replace(new RegExp(pat), '').trim();
      if (stripped) { title = stripped; break; }
    } catch {}
  }
  return title;
}

function safeHttpsUrl(raw) {
  try {
    const parsed = new URL(String(raw || ''));
    return parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
}

async function read(path) {
  const response = await fetch(path, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw Error(path);
  return response.json();
}

// Keep the actual buttons in place while switching pages to retain keyboard focus.
function pager(target, label, panel, draw) {
  if (!target || !panel) return { set() {}, get page() { return 0; } };
  target.innerHTML = '<span aria-live="polite"></span>' +
    '<button class="icon" type="button" aria-label="이전 ' + label + '">' + icon('prev') + '</button>' +
    '<button class="icon" type="button" aria-label="다음 ' + label + '">' + icon('next') + '</button>';
  const [counter, prev, next] = target.children;
  let page = 0, total = 0;
  prev.setAttribute('aria-controls', panel.id);
  next.setAttribute('aria-controls', panel.id);
  function set(index, count = total) {
    total = count;
    page = total ? (index + total) % total : 0;
    const progress = (total ? page + 1 : 0) + ' / ' + total;
    if (counter.textContent !== progress) counter.textContent = progress;
    prev.disabled = next.disabled = total < 2;
    draw(page);
  }
  function move(step) {
    set(page + step);
    turnPage(panel, step);
  }
  prev.onclick = () => move(-1);
  next.onclick = () => move(1);
  return { set, get page() { return page; } };
}

const merch = pager($('#merch-turn'), '굿즈', $('#merch-item'), page => {
  const product = products[page];
  const itemEl = $('#merch-item');
  if (!itemEl || !product) return;
  const storeLabel = product.storeLabel || (() => {
    try { return new URL(product.url).hostname.replace(/^www\./, ''); } catch { return '스토어'; }
  })();
  itemEl.innerHTML = `<a href="${text(product.url)}" ${external} aria-label="${text(product.name)} · ${text(storeLabel)} 새 탭">
    <span class="keepsake"><img src="${text(product.thumbnail)}" alt=""></span>
    <span><strong>${text(product.name)}</strong><small>${text(storeLabel)} ${icon('go')}</small></span></a>`;
});

async function loadGoods() {
  const goodsSection = $('.goods');
  if (!goodsSection) return;
  const merchUrl = typeof pack.cafe?.merchUrl === 'string' ? pack.cafe.merchUrl.trim() : '';
  if (!merchUrl) {
    goodsSection.hidden = true;
    return;
  }
  const list = await read(merchUrl).catch(() => []);
  if (!Array.isArray(list)) {
    goodsSection.hidden = true;
    return;
  }
  products = list
    .map(p => ({ ...p, url: safeHttpsUrl(p?.url) }))
    .filter(p => p.name && p.thumbnail && p.url);
  if (!products.length) {
    goodsSection.hidden = true;
    return;
  }
  merch.set(0, products.length);
  goodsSection.hidden = false;
}

function duration(value) {
  if (!Number.isFinite(value) || value < 1) return '';
  const seconds = Math.floor(value), hours = Math.floor(seconds / 3600);
  const pad = n => String(n).padStart(2, '0');
  const minutes = Math.floor(seconds / 60) % 60;
  return (hours ? hours + ':' + pad(minutes) : minutes) + ':' + pad(seconds % 60);
}

function film(video) {
  const length = duration(video.durationSeconds);
  const title = stripChannelPrefix(video.title);
  const date = video.publishedOn;
  return `<a class="shelf-film" href="${text(video.url)}" ${external} title="${text(video.title)}" aria-label="${text(video.title)} · ${text(date)} 게시 · 새 탭">
    <span class="shelf-thumb">
      <img src="${text(video.thumbnailUrl)}" referrerpolicy="no-referrer" alt="">
      ${length ? '<span>' + length + '</span>' : ''}
    </span>
    <strong>${text(title)}</strong>
    <time datetime="${text(date)}">${text(date.replaceAll('-', '.'))}</time>
  </a>`;
}

const films = $('#films');
const reel = pager($('#film-turn'), '영상', films, page => {
  if (!films) return;
  const count = pageSize();
  const rows = (byChannel[selected] || []).slice(page * count, (page + 1) * count);
  if (!rows.length) {
    films.innerHTML = '<p role="status">' + (archiveFailed ? '영상을 불러오지 못했어요.' : '최근 두 달에 공개된 영상이 없어요.') + '</p>';
    return;
  }
  const focused = films.querySelector('a:focus')?.href;
  films.innerHTML = rows.map(film).join('');
  if (focused) [...films.querySelectorAll('a')].find(a => a.href === focused)?.focus({ preventScroll: true });
  films.querySelectorAll('img').forEach(img => {
    img.onerror = () => {
      img.onerror = null;
      img.className = 'shelf-missing';
      img.src = './assets/' + (selected === 'chzzk' ? 'chzzk' : 'youtube') + '-icon.png';
    };
  });
});

function display(page) {
  if (!byChannel[selected]) return;
  const pages = Math.ceil(byChannel[selected].length / pageSize());
  reel.set(Math.max(0, Math.min(page, pages - 1)), pages);
}

for (const tab of tabs) {
  tab.setAttribute('aria-controls', 'films');
  tab.onclick = () => {
    if (tab.dataset.channel === selected) return;
    const step = tabs.indexOf(tab) - tabs.findIndex(btn => btn.dataset.channel === selected);
    selected = tab.dataset.channel;
    tabs.forEach(node => node.setAttribute('aria-pressed', String(node === tab)));
    display(0);
    if (byChannel[selected]) turnPage(films, step);
  };
}
compact.addEventListener('change', () => display(0));

async function loadFilms(today, refresh = false) {
  const screening = $('.screening');
  if (!screening) return;
  const request = ++generation;
  const current = month(today);
  const previous = month(offset(current + '-01', -1));
  const [now, prior] = await Promise.all([
    boardMonth(current, { today }),
    boardMonth(previous, { today, refresh })
  ]);
  if (request !== generation) return;
  const failed = [now, prior].some(data => data.failures.includes('archive'));
  const vodChId = String(pack.youtubeVodChannelId || '').trim();
  const mainChId = String(pack.youtubeChannelId || '').trim();
  const videos = [...now.videos, ...prior.videos]
    .filter(v => {
      if (!v.publishedOn || v.publishedOn > today || v.playbackStatus !== 'playable') return false;
      if (!/^https:\/\/(?:www\.youtube\.com\/watch\?v=|chzzk\.naver\.com\/video\/)/.test(v.url)) return false;
      if (v.videoKind === 'youtube_full_replay') {
        if (v.membershipOnly === true || v.playbackStatus === 'members_only') return false;
        if (vodChId && vodChId !== mainChId && v.channelId && String(v.channelId).trim() !== vodChId) return false;
      }
      return true;
    })
    .sort((a, b) => b.publishedOn.localeCompare(a.publishedOn) || Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  const channels = {};
  for (const [key, kind] of Object.entries(kinds)) {
    const matches = videos.filter(v => v.videoKind === kind);
    channels[key] = [...new Map(matches.map(v => [v.videoId, v])).values()].slice(0, 6);
  }
  const hasAny = Object.values(channels).some(list => list.length > 0);
  if (failed === archiveFailed && JSON.stringify(byChannel) === JSON.stringify(channels)) return;
  archiveFailed = failed;
  byChannel = channels;
  if (!hasAny && !failed) {
    screening.hidden = true;
    return;
  }
  display(reel.page);
  screening.hidden = false;
}

loadGoods();
loadFilms(kstDate());
document.addEventListener('dayline-week', event => {
  if (event.detail.refresh) loadFilms(event.detail.today || kstDate(), true);
});
