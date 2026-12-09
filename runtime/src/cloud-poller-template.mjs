import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { resolveWorkspacePaths } from './store.mjs';

function buildPollerWorkerJs() {
  return `const CHZZK_API_BASE = 'https://api.chzzk.naver.com';

function toKstIso(ms = Date.now()) {
  const kst = new Date(ms + 9 * 3600 * 1000);
  const y = kst.getUTCFullYear();
  const m = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(kst.getUTCDate()).padStart(2, '0');
  const hh = String(kst.getUTCHours()).padStart(2, '0');
  const mm = String(kst.getUTCMinutes()).padStart(2, '0');
  const ss = String(kst.getUTCSeconds()).padStart(2, '0');
  return \`\${y}-\${m}-\${d}T\${hh}:\${mm}:\${ss}+09:00\`;
}

function parseKstClock(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\\d{4}-\\d{2}-\\d{2}\\s+\\d{2}:\\d{2}:\\d{2}$/.test(s)) {
    return s.replace(/\\s+/, 'T') + '+09:00';
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? toKstIso(ms) : '';
}

function corsHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Cache-Control': 'public, max-age=30',
    ...extra,
  };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }), { status: 405, headers: corsHeaders() });
    }
    const url = new URL(request.url);
    if (url.pathname === '/live-now.json') {
      const cur = (await env.POLLER_KV?.get('live_now', 'json')) || { status: 'CLOSE', updatedAt: null };
      return new Response(JSON.stringify(cur, null, 2), { status: 200, headers: corsHeaders() });
    }
    if (url.pathname === '/live-sessions.json') {
      const sessions = (await env.POLLER_KV?.get('sessions', 'json')) || [];
      return new Response(JSON.stringify({ ok: true, sessions }, null, 2), { status: 200, headers: corsHeaders() });
    }
    return new Response(JSON.stringify({ ok: true, service: 'cva-dayline-cloud-poller' }), { status: 200, headers: corsHeaders() });
  },

  async scheduled(_event, env) {
    const channelId = String(env.CHZZK_CHANNEL_ID || '').trim();
    if (!/^[0-9a-f]{32}$/i.test(channelId) || !env.POLLER_KV) return;
    const nowIso = toKstIso(Date.now());
    const res = await fetch(\`\${CHZZK_API_BASE}/service/v3/channels/\${channelId}/live-detail\`, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'CVA-Dayline-Poller/1.2.1',
      },
    });
    if (!res.ok) return;
    const payload = await res.json().catch(() => null);
    const c = payload?.content || null;
    if (!c) return;

    const status = String(c.status || 'CLOSE').toUpperCase();
    const title = String(c.liveTitle || '').trim();
    const category = String(c.liveCategoryValue || c.liveCategory || '').trim();
    const tags = [...new Set((Array.isArray(c.tags) ? c.tags : []).map((t) => String(t || '').trim()).filter(Boolean))].slice(0, 12);
    const viewers = Number.isFinite(Number(c.concurrentUserCount)) ? Number(c.concurrentUserCount) : null;
    const liveId = c.liveId != null ? String(c.liveId) : '';
    const startAt = parseKstClock(c.openDate) || nowIso;

    const prevNow = await env.POLLER_KV.get('live_now', 'json').catch(() => null);
    let activeSession = await env.POLLER_KV.get('active_session', 'json').catch(() => null);

    await env.POLLER_KV.put('live_now', JSON.stringify({
      status,
      liveId,
      title,
      category,
      tags,
      concurrentUserCount: viewers,
      openDate: c.openDate || null,
      updatedAt: nowIso,
    }));

    if (status === 'OPEN') {
      const sameSession = activeSession && (!liveId || !activeSession.liveId || activeSession.liveId === liveId);
      if (!sameSession) {
        activeSession = {
          liveId,
          startAt,
          endAt: nowIso,
          title,
          category,
          tags,
          peakViewers: viewers ?? 0,
          viewersSum: viewers ?? 0,
          sampleCount: viewers != null ? 1 : 0,
          changes: [{ at: startAt, title, category, tags }],
        };
      } else {
        activeSession.endAt = nowIso;
        activeSession.title = title || activeSession.title;
        activeSession.category = category || activeSession.category;
        if (tags.length) activeSession.tags = tags;
        if (viewers != null) {
          activeSession.peakViewers = Math.max(activeSession.peakViewers || 0, viewers);
          activeSession.viewersSum = (activeSession.viewersSum || 0) + viewers;
          activeSession.sampleCount = (activeSession.sampleCount || 0) + 1;
        }
        const lastCh = activeSession.changes.at(-1);
        const tagsChanged = JSON.stringify(lastCh?.tags || []) !== JSON.stringify(tags);
        if (!lastCh || lastCh.title !== title || lastCh.category !== category || tagsChanged) {
          activeSession.changes.push({ at: nowIso, title, category, tags });
        }
      }
      await env.POLLER_KV.put('active_session', JSON.stringify(activeSession));
      return;
    }

    if (status === 'CLOSE' && activeSession) {
      const avg = activeSession.sampleCount > 0 ? Math.round(activeSession.viewersSum / activeSession.sampleCount) : null;
      const closedRecord = {
        liveId: activeSession.liveId,
        startAt: activeSession.startAt,
        endAt: parseKstClock(c.closeDate) || activeSession.endAt || nowIso,
        title: title || activeSession.title,
        category: category || activeSession.category,
        tags: tags.length ? tags : activeSession.tags,
        peakViewers: activeSession.peakViewers || null,
        avgViewers: avg,
        changes: activeSession.changes || [],
      };
      const existing = (await env.POLLER_KV.get('sessions', 'json').catch(() => null)) || [];
      const nextSessions = [
        closedRecord,
        ...existing.filter((s) => s.startAt !== closedRecord.startAt),
      ].slice(0, 120);
      await env.POLLER_KV.put('sessions', JSON.stringify(nextSessions));
      await env.POLLER_KV.delete('active_session');
    } else if (prevNow?.status === 'OPEN' && !activeSession) {
      await env.POLLER_KV.put('live_now', JSON.stringify({ status: 'CLOSE', updatedAt: nowIso }));
    }
  },
};
`;
}

export async function scaffoldCloudflareLivePoller(workspaceDir, { outDir = '' } = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  const wsCfg = existsSync(paths.configPath) ? JSON.parse(await readFile(paths.configPath, 'utf8')) : {};
  const channelId = String(wsCfg?.streamer?.channelId || 'REPLACE_WITH_32_HEX_CHZZK_ID').trim();
  const slug = String(wsCfg?.streamer?.slug || 'creator').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  const resolvedOut = outDir ? resolve(String(outDir)) : join(paths.root, 'cloud-poller');

  await mkdir(join(resolvedOut, 'src'), { recursive: true });

  const wranglerCfg = {
    name: `dayline-poller-${slug || 'creator'}`,
    main: 'src/index.mjs',
    compatibility_date: '2026-11-01',
    triggers: {
      crons: ['*/2 * * * *'],
    },
    vars: {
      CHZZK_CHANNEL_ID: channelId,
    },
    kv_namespaces: [
      {
        binding: 'POLLER_KV',
        id: 'REPLACE_WITH_YOUR_CLOUDFLARE_KV_ID',
      },
    ],
  };

  const readme = `# CVA-Dayline 24/7 상시 생방송 수집 워커 (무료 Cloudflare Worker Cron)

PC를 24시간 켜 두지 않아도 치지직 생방송 **방제 · 게임 카테고리 · 방송 태그(\`tags\`) · 1·2·3부 전환 · 동접**을 2분마다 자동 기록해 Dayline과 합쳐 주는 초경량 워커입니다.

## 설정 방법 (3단계)

1. Cloudflare 대시보드(또는 Wrangler CLI)에서 KV 네임스페이스를 1개 생성합니다:
   \`\`\`bash
   npx wrangler kv namespace create POLLER_KV
   \`\`\`
2. 생성된 \`id\` 값을 \`wrangler.jsonc\`의 \`REPLACE_WITH_YOUR_CLOUDFLARE_KV_ID\` 자리에 넣습니다.
3. 배포 후 출력된 Worker URL(예: \`https://dayline-poller-${slug}.<subdomain>.workers.dev\`)을 내 Dayline \`dayline.config.json\`의 \`collector.livePollerUrl\`에 넣습니다:
   \`\`\`bash
   npx wrangler deploy
   \`\`\`

이후 로컬 \`cva-dayline sync\` 또는 GitHub Actions가 돌 때마다 \`<livePollerUrl>/live-sessions.json\`을 자동으로 병합해 방송 종료 직후 기록과 태그 전환 이력을 빠짐없이 채워 줍니다.
`;

  await writeFile(join(resolvedOut, 'wrangler.jsonc'), JSON.stringify(wranglerCfg, null, 2) + '\n', 'utf8');
  await writeFile(join(resolvedOut, 'src', 'index.mjs'), buildPollerWorkerJs(), 'utf8');
  await writeFile(join(resolvedOut, 'README.md'), readme, 'utf8');

  return {
    ok: true,
    outDir: resolvedOut,
    channelId,
    files: ['wrangler.jsonc', 'src/index.mjs', 'README.md'],
  };
}

export const generateCloudPollerScaffold = scaffoldCloudflareLivePoller;
