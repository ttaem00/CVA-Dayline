import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadSharedEngine } from './deps.mjs';
import { rewriteViewerHtmlForPack, writeChannelPackFiles } from './init.mjs';
import { resolveWorkspacePaths } from './store.mjs';

const VIEWER_HTML_TARGETS = [
  { rel: 'index.html', isRootIndex: true, isCafePage: false },
  { rel: 'cafe.html', isRootIndex: false, isCafePage: true },
  { rel: 'period/index.html', isRootIndex: false, isCafePage: false },
  { rel: 'timeline/index.html', isRootIndex: false, isCafePage: false },
  { rel: 'meet/index.html', isRootIndex: false, isCafePage: false },
];

export async function listSkinPresets({ rootDir } = {}) {
  const engine = await loadSharedEngine(rootDir);
  const { SKIN_PRESETS, resolveAccessibleSkinPalette } = engine.channelPackLib;
  return Object.values(SKIN_PRESETS).map((preset) => {
    const pal = resolveAccessibleSkinPalette(preset);
    return {
      ...preset,
      lightAccentText: pal.light.accentText,
      darkAccentText: pal.dark.accentText,
      lightContrast: pal.light.contrast.paper,
      darkContrast: pal.dark.contrast.paper,
    };
  });
}

async function readWorkspacePackRaw(paths) {
  const scPath = join(paths.channelPackDir, 'streamer.config.json');
  const taxPath = join(paths.channelPackDir, 'taxonomy.json');
  const curPath = join(paths.channelPackDir, 'curation-overrides.json');
  const spPath = join(paths.channelPackDir, 'scoring-profile.json');
  const skinPath = join(paths.channelPackDir, 'skin.json');
  const streamer = existsSync(scPath) ? JSON.parse(await readFile(scPath, 'utf8')) : {};
  const taxonomy = existsSync(taxPath) ? JSON.parse(await readFile(taxPath, 'utf8')) : { schemaVersion: 1 };
  const curation = existsSync(curPath) ? JSON.parse(await readFile(curPath, 'utf8')) : { schemaVersion: 1 };
  const scoringProfile = existsSync(spPath) ? JSON.parse(await readFile(spPath, 'utf8')) : undefined;
  const skin = existsSync(skinPath) ? JSON.parse(await readFile(skinPath, 'utf8')) : undefined;
  return {
    schemaVersion: 1,
    streamer,
    taxonomy,
    curation,
    ...(scoringProfile ? { scoringProfile } : {}),
    ...(skin ? { skin } : {}),
  };
}

export async function getWorkspaceSkin(workspaceDir, { rootDir } = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  if (!existsSync(paths.configPath)) throw new Error('WORKSPACE_CONFIG_NOT_FOUND');
  const engine = await loadSharedEngine(rootDir);
  const { normalizeChannelPack, resolveAccessibleSkinPalette } = engine.channelPackLib;
  const pack = normalizeChannelPack(await readWorkspacePackRaw(paths));
  const palette = resolveAccessibleSkinPalette(pack.skin || null);
  return {
    ok: true,
    workspace: paths.root,
    active: palette.active,
    skin: palette.skin,
    contrast: {
      light: palette.light.contrast,
      dark: palette.dark.contrast,
    },
    themeColors: {
      light: palette.light.themeColor,
      dark: palette.dark.themeColor,
    },
  };
}

export async function applyWorkspaceSkin(workspaceDir, patch = {}, { rootDir } = {}) {
  const paths = resolveWorkspacePaths(workspaceDir);
  if (!existsSync(paths.configPath)) throw new Error('WORKSPACE_CONFIG_NOT_FOUND');
  const engine = await loadSharedEngine(rootDir);
  const {
    SKIN_PRESETS,
    isDefaultPackSkin,
    normalizeChannelPack,
    normalizePackSkin,
    resolveAccessibleSkinPalette,
  } = engine.channelPackLib;

  const rawPack = await readWorkspacePackRaw(paths);
  const wsCfg = JSON.parse(await readFile(paths.configPath, 'utf8'));

  let nextSkin;
  if (patch.reset) {
    nextSkin = normalizePackSkin({ preset: 'default' });
  } else {
    const base = normalizePackSkin(rawPack.skin || wsCfg.skin || null);
    const presetKey = patch.preset !== undefined ? String(patch.preset || '').trim().toLowerCase() : base.preset;
    if (patch.preset !== undefined && !Object.hasOwn(SKIN_PRESETS, presetKey)) {
      throw new Error(`INVALID_SKIN_PRESET:${presetKey}`);
    }
    const seed = patch.preset !== undefined && patch.preset !== base.preset
      ? normalizePackSkin({ preset: presetKey })
      : base;
    if (patch.accentColor !== undefined) {
      const a = String(patch.accentColor || '').trim();
      if (a && !/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(a)) {
        throw new Error(`INVALID_SKIN_ACCENT_COLOR:${a}`);
      }
    }
    if (patch.surfaceTint !== undefined) {
      const t = String(patch.surfaceTint || '').trim().toLowerCase();
      if (t && t !== 'none' && t !== 'auto' && !/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(t)) {
        throw new Error(`INVALID_SKIN_SURFACE_TINT:${t}`);
      }
    }
    nextSkin = normalizePackSkin({
      ...seed,
      ...(patch.accentColor !== undefined ? { accentColor: patch.accentColor } : {}),
      ...(patch.surfaceTint !== undefined ? { surfaceTint: patch.surfaceTint } : {}),
      ...(patch.defaultTheme !== undefined ? { defaultTheme: patch.defaultTheme } : {}),
      ...(patch.radius !== undefined ? { radius: patch.radius } : {}),
      ...(patch.density !== undefined ? { density: patch.density } : {}),
      ...(patch.iconStyle !== undefined ? { iconStyle: patch.iconStyle } : {}),
      ...(patch.heroPattern !== undefined ? { heroPattern: patch.heroPattern } : {}),
    });
  }

  const nextPack = normalizeChannelPack({
    ...rawPack,
    ...(isDefaultPackSkin(nextSkin) ? { skin: undefined } : { skin: nextSkin }),
  });

  await writeChannelPackFiles(
    [paths.channelPackDir, join(paths.webDir, 'channel-pack')],
    nextPack,
    { channelPackLib: engine.channelPackLib, preserveExistingSkin: false },
  );

  const nextCfg = { ...wsCfg };
  if (isDefaultPackSkin(nextSkin)) delete nextCfg.skin;
  else nextCfg.skin = nextSkin;
  await writeFile(paths.configPath, JSON.stringify(nextCfg, null, 2) + '\n', 'utf8');

  const palette = resolveAccessibleSkinPalette(nextSkin);
  const skinCssHash = createHash('sha256').update(engine.channelPackLib.buildSkinTokensCss(nextSkin)).digest('hex').slice(0, 10);
  const tplDir = engine.layout.viewerTemplateDir;
  const updatedHtml = [];
  for (const target of VIEWER_HTML_TARGETS) {
    const srcHtml = join(tplDir, target.rel);
    const dstHtml = join(paths.webDir, target.rel);
    if (!existsSync(srcHtml)) continue;
    await mkdir(join(dstHtml, '..'), { recursive: true });
    const rawHtml = await readFile(srcHtml, 'utf8');
    const rewritten = rewriteViewerHtmlForPack(rawHtml, {
      pack: nextPack,
      dataMode: 'local-api',
      basePath: '',
      isRootIndex: target.isRootIndex,
      isCafePage: target.isCafePage,
      skinPalette: palette,
      skinCssHash,
    });
    await writeFile(dstHtml, rewritten, 'utf8');
    updatedHtml.push(target.rel);
  }
  return {
    ok: true,
    workspace: paths.root,
    active: palette.active,
    skin: palette.skin,
    contrast: {
      light: palette.light.contrast,
      dark: palette.dark.contrast,
    },
    themeColors: {
      light: palette.light.themeColor,
      dark: palette.dark.themeColor,
    },
    updatedHtml,
    skinTokensPath: join(paths.webDir, 'channel-pack', 'skin-tokens.css'),
  };
}
