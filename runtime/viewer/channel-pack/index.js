const RAW_CHANNEL_PACK = globalThis.DAYLINE_CHANNEL_PACK ?? (await import('./pack-data.js')).default;

const SCORING_PROFILE_BOUNDS = {
  tauHours: [6, 72],
  shortTauHours: [6, 72],
  vodTauHours: [12, 120],
  tMinHours: [1, 24],
  refHours: [168, 240],
  maxMaturityCap: [1.0, 1.0],
  priorK: [0.05, 0.5],
  vodPriorK: [0.1, 0.8],
  maxBoostRatio: [1.0, 1.35],
  tailWeight: [0.1, 0.75],
  keyQuotaRatio: [0.15, 0.45],
  megaQuotaRatio: [0.10, 0.18],
  hitQuotaRatio: [0.34, 0.44],
  durationVsViewWeight: [0.1, 0.6],
  madFloor: [0.15, 0.6],
};

function clampProfileNum(value, min, max, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.min(max, Math.max(min, num)) : fallback;
}

export function normalizePackScoringProfile(raw = null) {
  if (!raw || typeof raw !== 'object') return null;
  const megaQuotaRatio = Math.round(clampProfileNum(raw.megaQuotaRatio, ...SCORING_PROFILE_BOUNDS.megaQuotaRatio, 0.14) * 1000) / 1000;
  const rawHit = clampProfileNum(raw.hitQuotaRatio, ...SCORING_PROFILE_BOUNDS.hitQuotaRatio, 0.40);
  const minHit = Math.max(SCORING_PROFILE_BOUNDS.hitQuotaRatio[0], 0.50 - megaQuotaRatio);
  const maxHit = Math.min(SCORING_PROFILE_BOUNDS.hitQuotaRatio[1], 0.58 - megaQuotaRatio);
  const hitQuotaRatio = Math.round(Math.min(maxHit, Math.max(minHit, rawHit)) * 1000) / 1000;
  return {
    version: 1,
    tauHours: clampProfileNum(raw.tauHours, ...SCORING_PROFILE_BOUNDS.tauHours, 12),
    shortTauHours: clampProfileNum(raw.shortTauHours, ...SCORING_PROFILE_BOUNDS.shortTauHours, 12),
    vodTauHours: clampProfileNum(raw.vodTauHours, ...SCORING_PROFILE_BOUNDS.vodTauHours, 24),
    tMinHours: clampProfileNum(raw.tMinHours, ...SCORING_PROFILE_BOUNDS.tMinHours, 6),
    refHours: clampProfileNum(raw.refHours, ...SCORING_PROFILE_BOUNDS.refHours, 192),
    maxMaturityCap: clampProfileNum(raw.maxMaturityCap, ...SCORING_PROFILE_BOUNDS.maxMaturityCap, 1.0),
    priorK: clampProfileNum(raw.priorK, ...SCORING_PROFILE_BOUNDS.priorK, 0.15),
    vodPriorK: clampProfileNum(raw.vodPriorK, ...SCORING_PROFILE_BOUNDS.vodPriorK, 0.35),
    maxBoostRatio: clampProfileNum(raw.maxBoostRatio, ...SCORING_PROFILE_BOUNDS.maxBoostRatio, 1.32),
    tailWeight: clampProfileNum(raw.tailWeight, ...SCORING_PROFILE_BOUNDS.tailWeight, 0.35),
    keyQuotaRatio: clampProfileNum(raw.keyQuotaRatio, ...SCORING_PROFILE_BOUNDS.keyQuotaRatio, 0.28),
    megaQuotaRatio,
    hitQuotaRatio,
    durationVsViewWeight: clampProfileNum(raw.durationVsViewWeight, ...SCORING_PROFILE_BOUNDS.durationVsViewWeight, 0.3),
    madFloor: clampProfileNum(raw.madFloor, ...SCORING_PROFILE_BOUNDS.madFloor, 0.25),
    rationale: typeof raw.rationale === 'string' ? raw.rationale.trim().slice(0, 600) : '',
    source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim().slice(0, 64) : 'custom',
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : null,
  };
}

export function createEmptyChannelPack(overrides = {}) {
  const streamerIn = overrides?.streamer || {};
  const taxonomyIn = overrides?.taxonomy || {};
  const curationIn = overrides?.curation || {};
  const scoringProfileIn = overrides?.scoringProfile ?? streamerIn?.scoringProfile ?? null;
  const slug = String(streamerIn.slug || 'streamer').trim() || 'streamer';
  const basePath = String(streamerIn.basePath || '/').trim() || '/';
  return {
    schemaVersion: 1,
    ...(scoringProfileIn ? { scoringProfile: normalizePackScoringProfile(scoringProfileIn) } : {}),
    streamer: {
      schemaVersion: 1,
      slug,
      ...(typeof streamerIn.includeShorts === 'boolean' ? { includeShorts: streamerIn.includeShorts } : {}),
      channelId: String(streamerIn.channelId || '').trim(),
      youtubeChannelId: String(streamerIn.youtubeChannelId || '').trim(),
      youtubeVodChannelId: String(streamerIn.youtubeVodChannelId || '').trim(),
      name: String(streamerIn.name || 'DAYLINE').trim(),
      shortName: String(streamerIn.shortName || streamerIn.name || 'DAYLINE').trim(),
      appTitle: String(streamerIn.appTitle || `${streamerIn.name || 'DAYLINE'} 일정`).trim(),
      basePath,
      themeStorageKey: String(streamerIn.themeStorageKey || `${slug}-dayline-theme`).trim(),
      channelPrefixPatterns: Array.isArray(streamerIn.channelPrefixPatterns) ? [...streamerIn.channelPrefixPatterns] : [],
      replayChannelTitlePatterns: Array.isArray(streamerIn.replayChannelTitlePatterns) ? [...streamerIn.replayChannelTitlePatterns] : [],
      publicOrigin: String(streamerIn.publicOrigin || '').trim(),
      ...(typeof streamerIn.meetServiceUrl === 'string' ? { meetServiceUrl: streamerIn.meetServiceUrl.trim() } : {}),
      cvaHomeUrl: String(streamerIn.cvaHomeUrl || 'https://ttaem.com').trim(),
      storyHubUrl: String(streamerIn.storyHubUrl || '').trim(),
      editScoringBounds: (streamerIn.editScoringBounds && typeof streamerIn.editScoringBounds === 'object')
        ? {
            viewLogMin: Number(streamerIn.editScoringBounds.viewLogMin),
            viewLogMax: Number(streamerIn.editScoringBounds.viewLogMax),
            likeLogMin: Number(streamerIn.editScoringBounds.likeLogMin),
            likeLogMax: Number(streamerIn.editScoringBounds.likeLogMax)
          }
        : null,
      daylineRepoUrl: String(streamerIn.daylineRepoUrl || 'https://github.com/ttaem00/CVA-Dayline').trim(),
      lokiRepoUrl: String(streamerIn.lokiRepoUrl || 'https://github.com/ttaem00/CVA-Loki').trim(),
      heroSticker: String(streamerIn.heroSticker || '').trim(),
      heroAlt: String(streamerIn.heroAlt || '').trim(),
      brandAvatar: String(streamerIn.brandAvatar || '').trim(),
      links: {
        chzzkUrl: String(streamerIn.links?.chzzkUrl || '').trim(),
        youtubeUrl: String(streamerIn.links?.youtubeUrl || '').trim(),
        youtubeLabel: String(streamerIn.links?.youtubeLabel || 'YouTube').trim() || 'YouTube',
        replayUrl: String(streamerIn.links?.replayUrl || '').trim(),
        replayLabel: String(streamerIn.links?.replayLabel || '다시보기').trim() || '다시보기',
        cafeUrl: String(streamerIn.links?.cafeUrl || '').trim(),
        cafeLabel: String(streamerIn.links?.cafeLabel || '팬카페').trim() || '팬카페',
      },
      heroSkin: {
        variant: streamerIn.heroSkin?.variant === 'illustrated' ? 'illustrated' : 'default',
        titleImage: String(streamerIn.heroSkin?.titleImage || '').trim(),
        actors: Array.isArray(streamerIn.heroSkin?.actors)
          ? streamerIn.heroSkin.actors
              .filter((a) => a && typeof a === 'object' && typeof a.src === 'string' && a.src.trim())
              .slice(0, 6)
              .map((a) => ({
                src: String(a.src).trim(),
                className: String(a.className || '').trim(),
                alt: String(a.alt || '').trim(),
              }))
          : [],
      },
      cafe: {
        showGoods: Boolean(streamerIn.cafe?.showGoods),
        merchUrl: String(streamerIn.cafe?.merchUrl || '').trim(),
        videoTabLabels: {
          edited: String(streamerIn.cafe?.videoTabLabels?.edited || '편집 영상').trim() || '편집 영상',
          replays: String(streamerIn.cafe?.videoTabLabels?.replays || '풀 다시보기').trim() || '풀 다시보기',
          chzzk: String(streamerIn.cafe?.videoTabLabels?.chzzk || '치지직').trim() || '치지직',
        },
      },
      description: String(streamerIn.description || '방송 일정과 다시보기 탐색 뷰어.').trim(),
      fixtureSubjectName: String(streamerIn.fixtureSubjectName || streamerIn.name || '스트리머').trim(),
      searchHintExamples: Array.isArray(streamerIn.searchHintExamples) ? [...streamerIn.searchHintExamples] : [],
      attribution: {
        homeUrl: 'https://ttaem.com',
        daylineRepoUrl: 'https://github.com/ttaem00/CVA-Dayline',
        lokiRepoUrl: 'https://github.com/ttaem00/CVA-Loki',
        poweredByLabel: 'Powered by TTaem CVA · ttaem.com',
        daylineLabel: 'CVA-Dayline',
        lokiLabel: 'CVA-Loki',
        disclaimer: '치지직·유튜브 공개 기록 기반 비공식 일정·탐색 뷰어이며 방송 플랫폼·게임사의 공식 서비스가 아닙니다.',
        ...(streamerIn.attribution || {})
      }
    },
    taxonomy: {
      schemaVersion: 1,
      sharedEventHeaderPatterns: Array.isArray(taxonomyIn.sharedEventHeaderPatterns) ? [...taxonomyIn.sharedEventHeaderPatterns] : [],
      canonicalCollabIds: Array.isArray(taxonomyIn.canonicalCollabIds) ? [...taxonomyIn.canonicalCollabIds] : [],
      suppressedMicroCollabIds: Array.isArray(taxonomyIn.suppressedMicroCollabIds) ? [...taxonomyIn.suppressedMicroCollabIds] : [],
      derivedCollabIds: Array.isArray(taxonomyIn.derivedCollabIds) ? [...taxonomyIn.derivedCollabIds] : [],
      collabEventFoldMap: taxonomyIn.collabEventFoldMap && typeof taxonomyIn.collabEventFoldMap === 'object' ? { ...taxonomyIn.collabEventFoldMap } : {},
      varietyGameCollabCats: Array.isArray(taxonomyIn.varietyGameCollabCats) ? [...taxonomyIn.varietyGameCollabCats] : [],
      gonggemdongCats: Array.isArray(taxonomyIn.gonggemdongCats) ? [...taxonomyIn.gonggemdongCats] : [],
      lolTournamentEvents: Array.isArray(taxonomyIn.lolTournamentEvents) ? [...taxonomyIn.lolTournamentEvents] : [],
      nonVarietyServerIds: Array.isArray(taxonomyIn.nonVarietyServerIds) ? [...taxonomyIn.nonVarietyServerIds] : [],
      nonMcServerIds: Array.isArray(taxonomyIn.nonMcServerIds) ? [...taxonomyIn.nonMcServerIds] : [],
      timelineServerEventIds: Array.isArray(taxonomyIn.timelineServerEventIds) ? [...taxonomyIn.timelineServerEventIds] : [],
      timelineStoryEventIds: Array.isArray(taxonomyIn.timelineStoryEventIds) ? [...taxonomyIn.timelineStoryEventIds] : [],
      timelineCollabEventIds: Array.isArray(taxonomyIn.timelineCollabEventIds) ? [...taxonomyIn.timelineCollabEventIds] : [],
      timelineTournamentEventIds: Array.isArray(taxonomyIn.timelineTournamentEventIds) ? [...taxonomyIn.timelineTournamentEventIds] : [],
      derivedCollabSpecs: Array.isArray(taxonomyIn.derivedCollabSpecs) ? structuredClone(taxonomyIn.derivedCollabSpecs) : [],
      specialEventCategoryGuards: taxonomyIn.specialEventCategoryGuards && typeof taxonomyIn.specialEventCategoryGuards === 'object'
        ? { ...taxonomyIn.specialEventCategoryGuards } : {},
      editCollabCompatRules: taxonomyIn.editCollabCompatRules && typeof taxonomyIn.editCollabCompatRules === 'object'
        ? structuredClone(taxonomyIn.editCollabCompatRules) : {},
      keywordCollabTextMatchers: taxonomyIn.keywordCollabTextMatchers && typeof taxonomyIn.keywordCollabTextMatchers === 'object'
        ? { ...taxonomyIn.keywordCollabTextMatchers } : {},
      timelineMatchers: taxonomyIn.timelineMatchers && typeof taxonomyIn.timelineMatchers === 'object'
        ? { ...taxonomyIn.timelineMatchers } : {},
      storyActivityRules: taxonomyIn.storyActivityRules && typeof taxonomyIn.storyActivityRules === 'object'
        ? structuredClone(taxonomyIn.storyActivityRules) : {},
      suppressedBroadcastEventIds: Array.isArray(taxonomyIn.suppressedBroadcastEventIds)
        ? [...taxonomyIn.suppressedBroadcastEventIds] : [],
      categoryAliasAdditions: Array.isArray(taxonomyIn.categoryAliasAdditions)
        ? structuredClone(taxonomyIn.categoryAliasAdditions) : [],
      customTextCategoryRules: Array.isArray(taxonomyIn.customTextCategoryRules)
        ? structuredClone(taxonomyIn.customTextCategoryRules) : [],
      extraTalkFallbackPattern: typeof taxonomyIn.extraTalkFallbackPattern === 'string'
        ? taxonomyIn.extraTalkFallbackPattern : '',
      clauseEventMatchers: Array.isArray(taxonomyIn.clauseEventMatchers)
        ? structuredClone(taxonomyIn.clauseEventMatchers) : [],
      clauseCategoryRules: Array.isArray(taxonomyIn.clauseCategoryRules)
        ? structuredClone(taxonomyIn.clauseCategoryRules) : [],
      segmentEventRules: taxonomyIn.segmentEventRules && typeof taxonomyIn.segmentEventRules === 'object'
        ? structuredClone(taxonomyIn.segmentEventRules) : {},
      displayLabels: taxonomyIn.displayLabels && typeof taxonomyIn.displayLabels === 'object'
        ? { ...taxonomyIn.displayLabels } : { talk: '소통' },
      watchpartyActivityIds: Array.isArray(taxonomyIn.watchpartyActivityIds) ? [...taxonomyIn.watchpartyActivityIds] : [],
      watchpartyCategories: Array.isArray(taxonomyIn.watchpartyCategories) ? [...taxonomyIn.watchpartyCategories] : [],
      nonGameCategories: Array.isArray(taxonomyIn.nonGameCategories) ? [...taxonomyIn.nonGameCategories] : [],
      watchpartyTitlePatterns: Array.isArray(taxonomyIn.watchpartyTitlePatterns) ? [...taxonomyIn.watchpartyTitlePatterns] : [],
      watchpartyExcludeActivityIds: Array.isArray(taxonomyIn.watchpartyExcludeActivityIds) ? [...taxonomyIn.watchpartyExcludeActivityIds] : []
    },
    curation: {
      schemaVersion: 1,
      explicitEditCategories: curationIn.explicitEditCategories && typeof curationIn.explicitEditCategories === 'object'
        ? structuredClone(curationIn.explicitEditCategories) : {},
      excludedEditCategories: curationIn.excludedEditCategories && typeof curationIn.excludedEditCategories === 'object'
        ? structuredClone(curationIn.excludedEditCategories) : {},
      explicitEditCollabTopics: curationIn.explicitEditCollabTopics && typeof curationIn.explicitEditCollabTopics === 'object'
        ? structuredClone(curationIn.explicitEditCollabTopics) : {},
      excludedEditCollabTopics: curationIn.excludedEditCollabTopics && typeof curationIn.excludedEditCollabTopics === 'object'
        ? structuredClone(curationIn.excludedEditCollabTopics) : {},
      rejectedFalseEditRelations: curationIn.rejectedFalseEditRelations && typeof curationIn.rejectedFalseEditRelations === 'object'
        ? structuredClone(curationIn.rejectedFalseEditRelations) : {},
      inferredEpisodeVodTargets: curationIn.inferredEpisodeVodTargets && typeof curationIn.inferredEpisodeVodTargets === 'object'
        ? structuredClone(curationIn.inferredEpisodeVodTargets) : {},
      inferredPrecatalogReplayTargets: curationIn.inferredPrecatalogReplayTargets && typeof curationIn.inferredPrecatalogReplayTargets === 'object'
        ? structuredClone(curationIn.inferredPrecatalogReplayTargets) : {},
      prePlayExploreVodIds: Array.isArray(curationIn.prePlayExploreVodIds)
        ? [...new Set(curationIn.prePlayExploreVodIds.map(v => String(v || '').trim()).filter(Boolean))] : [],
      explicitVodCategories: curationIn.explicitVodCategories && typeof curationIn.explicitVodCategories === 'object'
        ? structuredClone(curationIn.explicitVodCategories) : {},
      timelineLandmarkVodIds: Array.isArray(curationIn.timelineLandmarkVodIds) ? [...curationIn.timelineLandmarkVodIds] : [],
      watchpartyVodIds: Array.isArray(curationIn.watchpartyVodIds) ? [...curationIn.watchpartyVodIds] : [],
      originalOverrideVodIds: Array.isArray(curationIn.originalOverrideVodIds) ? [...curationIn.originalOverrideVodIds] : [],
      specialBroadcastEventRules: {
        removeEventIdsByVod: {},
        addEventIdsByVod: {},
        extraEventDates: {},
        forceIgnoreTitleVodIds: [],
        ...(curationIn.specialBroadcastEventRules || {})
      },
      displayCopy: {
        storyTimelineBaseUrl: '',
        storyBoardUrl: '',
        storyPrimaryLabelFallback: '',
        storyDefaultTag: '',
        publishedStoryUnits: {},
        wutheringEpisodes: {},
        activityEpisodes: {},
        broadcasts: {},
        edits: {},
        scenes: {},
        ...(curationIn.displayCopy || {})
      },
      contextualBroadcastOverrides: curationIn.contextualBroadcastOverrides && typeof curationIn.contextualBroadcastOverrides === 'object'
        ? structuredClone(curationIn.contextualBroadcastOverrides) : {}
    }
  };
}

export function normalizeChannelPack(pack) {
  if (!pack || typeof pack !== 'object') return createEmptyChannelPack();
  return createEmptyChannelPack(pack);
}

export const DEFAULT_CHANNEL_PACK = Object.freeze(normalizeChannelPack(RAW_CHANNEL_PACK));

export function publicChannelPack(pack = DEFAULT_CHANNEL_PACK) {
  const normalized = normalizeChannelPack(pack);
  // The static exporter adds a validated HTTPS origin. Never expose local preview settings.
  delete normalized.streamer.meetServiceUrl;
  return {
    schemaVersion: normalized.schemaVersion,
    streamer: normalized.streamer,
    taxonomy: normalized.taxonomy,
    curation: {
      timelineLandmarkVodIds: normalized.curation.timelineLandmarkVodIds,
      watchpartyVodIds: normalized.curation.watchpartyVodIds,
      originalOverrideVodIds: normalized.curation.originalOverrideVodIds,
      prePlayExploreVodIds: normalized.curation.prePlayExploreVodIds,
      explicitVodCategories: normalized.curation.explicitVodCategories,
      specialBroadcastEventRules: normalized.curation.specialBroadcastEventRules,
      excludedEditCollabTopics: normalized.curation.excludedEditCollabTopics,
      explicitEditCollabTopics: normalized.curation.explicitEditCollabTopics,
      explicitEditCategories: normalized.curation.explicitEditCategories,
      excludedEditCategories: normalized.curation.excludedEditCategories,
      contextualBroadcastOverrides: normalized.curation.contextualBroadcastOverrides
    }
  };
}

export function compileRegexList(patterns, flags = '') {
  if (!Array.isArray(patterns)) return [];
  const out = [];
  for (const p of patterns) {
    if (typeof p !== 'string' || !p) continue;
    try { out.push(new RegExp(p, flags)); } catch {}
  }
  return out;
}
