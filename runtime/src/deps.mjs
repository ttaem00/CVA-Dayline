import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
export const CVA_DAYLINE_ROOT = resolve(SRC_DIR, '..');

function resolveFirstExisting(candidates, label) {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`CVA_DAYLINE_DEPENDENCY_MISSING:${label}:${candidates.join('|')}`);
}

export function resolveRuntimeLayout(rootDir = CVA_DAYLINE_ROOT) {
    return {
    rootDir,
    migrationsDir: resolveFirstExisting([
      join(rootDir, 'migrations'),
    ], 'migrations'),
    viewerTemplateDir: resolveFirstExisting([
      join(rootDir, 'viewer'),
    ], 'viewerTemplateDir'),
    periodApiPath: resolveFirstExisting([
      join(rootDir, 'engine/period-api.mjs'),
    ], 'period-api.mjs'),
    adaptiveScoringPath: resolveFirstExisting([
      join(rootDir, 'engine/adaptive-scoring.mjs'),
    ], 'adaptive-scoring.mjs'),
    archiveApiPath: resolveFirstExisting([
      join(rootDir, 'engine/archive.mjs'),
    ], 'archive.mjs'),
    collectorProviderPath: resolveFirstExisting([
      join(rootDir, 'engine/dayline-collector-provider.mjs'),
    ], 'dayline-collector-provider.mjs'),
    discoveryStorePath: resolveFirstExisting([
      join(rootDir, 'engine/discovery-store.mjs'),
    ], 'discovery-store.mjs'),
    modelPath: resolveFirstExisting([
      join(rootDir, 'engine/model.mjs'),
    ], 'model.mjs'),
    studioApiPath: resolveFirstExisting([
      join(rootDir, 'engine/studio-api.mjs'),
    ], 'studio-api.mjs'),
    publicScheduleFeedPath: resolveFirstExisting([
      join(rootDir, 'engine/public-schedule-feed.mjs'),
    ], 'public-schedule-feed.mjs'),
    channelPackIndexPath: resolveFirstExisting([
      join(rootDir, 'viewer/channel-pack/index.js'),
    ], 'channel-pack/index.js'),
    categoryAliasesPath: resolveFirstExisting([
      join(rootDir, 'viewer/category-aliases.js'),
    ], 'category-aliases.js'),
    cvaLogoPath: resolveFirstExisting([
      join(rootDir, 'viewer/assets/cva-logo.svg'),
    ], 'assets/cva-logo.svg'),
    studioDir: existsSync(join(rootDir, 'studio')) ? join(rootDir, 'studio') : null,
    desktopWidgetDir: existsSync(join(rootDir, 'desktop-widget')) ? join(rootDir, 'desktop-widget') : null,
  };
}

let cachedPromise = null;

export async function loadSharedEngine(rootDir = CVA_DAYLINE_ROOT) {
  if (rootDir === CVA_DAYLINE_ROOT && cachedPromise) return cachedPromise;
  const loader = async () => {
    const layout = resolveRuntimeLayout(rootDir);
    const [periodApi, adaptiveScoring, archiveApi, collectorProvider, discoveryStore, model, studioApi, publicScheduleFeed, channelPackLib, categoryAliases, { toKstIso }] = await Promise.all([
      import(pathToFileURL(layout.periodApiPath).href),
      import(pathToFileURL(layout.adaptiveScoringPath).href),
      import(pathToFileURL(layout.archiveApiPath).href),
      import(pathToFileURL(layout.collectorProviderPath).href),
      import(pathToFileURL(layout.discoveryStorePath).href),
      import(pathToFileURL(layout.modelPath).href),
      import(pathToFileURL(layout.studioApiPath).href),
      import(pathToFileURL(layout.publicScheduleFeedPath).href),
      import(pathToFileURL(layout.channelPackIndexPath).href),
      import(pathToFileURL(layout.categoryAliasesPath).href),
      import('./chzzk-sync.mjs'),
    ]);
    return {
      layout,
      periodApi: {
        ...periodApi,
        async publicPeriod(db, params, now, meta, options) {
          const period = await periodApi.publicPeriod(db, params, now, meta, { ...options, requireReplayClock: true });
          // Restart coalescing emits UTC. The calendar, timeline and exports read KST clock fields.
          for (const row of period.broadcasts || []) {
            for (const key of ['startedAt', 'endedAt']) {
              const stamp = row[key];
              if (!stamp?.endsWith('Z')) continue;
              const kst = toKstIso(stamp);
              if (kst) row[key] = kst.replace('+09:00', (stamp.match(/\.\d+(?=Z$)/)?.[0] || '') + '+09:00');
            }
          }
          return period;
        },
      },
      adaptiveScoring,
      archiveApi,
      collectorProvider,
      discoveryStore,
      model,
      studioApi,
      publicScheduleFeed,
      channelPackLib,
      categoryAliases,
    };
  };
  const promise = loader();
  if (rootDir === CVA_DAYLINE_ROOT) cachedPromise = promise;
  return promise;
}
