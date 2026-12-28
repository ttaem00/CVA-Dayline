/* Scores describe a reviewed complete-case cohort, never the whole channel. */
(function (root, factory) {
  const api = factory(typeof module === "object" && module.exports ? require("./core.js") : root.DAYLINE_CORE);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DAYLINE_SCORE = api;
})(typeof window !== "undefined" ? window : globalThis, function (D) {
  "use strict";
  const version = "response-percentile-v2";
  const weights = Object.freeze({ peakViewers: .4, chatPeak: .3, editViews: .2, editLikes: .1 });
  const keys = Object.keys(weights);
  const extendedWeights = Object.freeze({ peakViewers: .30, chatPeak: .25, editViews: .15, editLikes: .10, vodViews: .12, vodLikes: .08 });
  const normalizationVersion = "dayline-score-normalization-v2";
  const v3Version = "response-percentile-v3";
  const sixKeys = Object.freeze(["peakViewers", "chatPeak", "vodViews", "vodLikes", "editViews", "editLikes"]);
  const minimum = 20;
  const label = "확정 편집본을 가진 공통 표본 안의 상대 점수";
  const nonempty = v => typeof v === "string" && v.trim().length > 0;
  const numeric = v => Number.isFinite(v) && v >= 0;
  const unique = list => [...new Set(list)];
  const idsOf = record => unique([...(Array.isArray(record?.sourceIds) ? record.sourceIds : []), record?.sourceId].filter(Boolean));
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
  const sameIds = (a, b) => Array.isArray(a) && a.length === new Set(a).size && same([...a].sort(), [...b].sort());
  const validWeights = (w, dimensions = keys) => w && dimensions.every(k => numeric(w[k])) && Object.keys(w).length === dimensions.length &&
    Math.abs(dimensions.reduce((s, k) => s + w[k], 0) - 1) < 1e-9;
  const normalized = (w, dimensions = keys) => { const total = dimensions.reduce((s, k) => s + w[k], 0); return Object.fromEntries(dimensions.map(k => [k, w[k] / total])); };

  function referenceIds(record, sourceMap) {
    const ids = idsOf(record);
    return ids.length > 0 && ids.every(id => nonempty(id) && sourceMap.has(id));
  }

  function indexRecords(records) {
    const map = new Map(), duplicates = [];
    if (records != null && !Array.isArray(records)) return { map, duplicates: ["(not-an-array)"] };
    for (const record of records || []) {
      if (!record || !nonempty(record.id) || map.has(record.id)) duplicates.push(record?.id || "(missing)");
      else map.set(record.id, record);
    }
    return { map, duplicates };
  }

  /* URLs verify a stored media identity; fetching or guessing a match is not scoring. */
  function videoIdentity(value, platform) {
    if (!nonempty(value)) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
      if (platform === "CHZZK" && url.hostname === "chzzk.naver.com") {
        return /^\/video\/(\d+)\/?$/.exec(url.pathname)?.[1] || null;
      }
      if (platform !== "YouTube") return null;
      let id = null;
      if (["youtu.be", "www.youtu.be"].includes(url.hostname)) id = /^\/([^/]+)\/?$/.exec(url.pathname)?.[1];
      else if (["youtube.com", "www.youtube.com", "m.youtube.com"].includes(url.hostname)) {
        if (url.pathname === "/watch" && url.searchParams.getAll("v").length === 1) id = url.searchParams.get("v");
        else id = /^\/(?:live|embed|shorts)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
      }
      return typeof id === "string" && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    } catch { return null; }
  }

  function inspectBroadcast(b, config, context, dimensions = keys) {
    const reasons = [], values = {}, profiles = {}, observationIds = [];
    const observationFields = ["comparisonGroup", "platform", "provider", "metricType", "unit", "coverage", "clock",
      "zeroConfirmed", "samplingIntervalSeconds", "offsetSeconds", "windowSeconds", "strideSeconds", "aggregation",
      "timestampMeaning", "attribution", "snapshotId"];
    const { sourceMap, observationMap, snapshotAt } = context;
    const add = reason => reasons.push(reason);
    if (b.identityStatus !== "verified" || !nonempty(b.originalBroadcastId) ||
        !referenceIds({ sourceIds: b.identitySourceIds }, sourceMap) || !D.validTimestamp(b.startedAt)) add("original-identity-unverified");
    if (!numeric(b.durationSeconds) || b.durationSeconds <= 0) add("broadcast-duration-unverified");
    const metrics = b.metrics || {};
    for (const key of dimensions) {
      const m = metrics[key];
      if (!m || !numeric(m.value)) { add(key + ":missing"); continue; }
      values[key] = m.value;
      if (m.scoreEligible !== true || m.comparisonGroup !== config.groups[key]) add(key + ":ineligible-group");
      if (!dimensions.every(k => nonempty(config.groups[k]))) add("invalid-comparison-groups");
      if (!D.validTimestamp(m.observedAt) || Date.parse(m.observedAt) > snapshotAt) add(key + ":observation-time-invalid");
      if (!referenceIds(m, sourceMap)) add(key + ":source-unresolved");
      if (![m.platform, m.provider, m.metricType, m.unit].every(nonempty)) add(key + ":definition-incomplete");
      if (m.coverage?.status !== "complete") add(key + ":coverage-incomplete");
      const observation = observationMap.get(m.observationId);
      if (!observation || observation.broadcastId !== b.id || observation.metricKey !== key ||
          observation.targetId !== m.targetId || observation.value !== m.value ||
          !D.validTimestamp(observation.observedAt) || Date.parse(observation.observedAt) !== Date.parse(m.observedAt) ||
          !referenceIds(observation, sourceMap) || !sameIds(idsOf(observation), idsOf(m)) ||
          !observationFields.every(field => same(observation[field], m[field]))) {
        add(key + ":observation-unresolved-or-conflicting");
      } else observationIds.push(observation.id);
      const profile = [m.platform, m.provider, m.metricType, m.unit, m.coverage?.status, m.coverage?.scope];
      if (key === "peakViewers" || key === "chatPeak") {
        if (m.targetId !== b.originalBroadcastId || m.clock !== "broadcast-offset") add(key + ":original-target-or-clock-mismatch");
        if (m.coverage?.scope !== "full-broadcast" || m.coverage?.startOffsetSeconds !== 0 ||
            m.coverage?.endOffsetSeconds !== b.durationSeconds) add(key + ":coverage-not-full-broadcast");
        if (m.value === 0 && m.zeroConfirmed !== true) add(key + ":zero-unconfirmed");
        if (key === "peakViewers") {
          if (!numeric(m.samplingIntervalSeconds) || m.samplingIntervalSeconds <= 0) add(key + ":sampling-unknown");
          profile.push(m.samplingIntervalSeconds, m.clock);
        } else {
          if (!numeric(m.offsetSeconds) || !numeric(m.windowSeconds) || m.windowSeconds <= 0 ||
              m.offsetSeconds + m.windowSeconds > b.durationSeconds || m.timestampMeaning !== "window-start") add(key + ":window-unverified");
          if (!numeric(m.strideSeconds) || m.strideSeconds <= 0 || !nonempty(m.aggregation)) add(key + ":aggregation-unknown");
          profile.push(m.windowSeconds, m.strideSeconds, m.aggregation, m.clock, m.timestampMeaning);
        }
      } else if (key === "vodViews" || key === "vodLikes") {
        const replay = [b.links?.vod, ...(Array.isArray(b.links?.replays) ? b.links.replays : [])].find(link =>
          link && link.platform === m.platform && String(link.videoId) === String(m.targetId));
        if (!replay || replay.matchStatus !== "verified" || replay.relation !== "broadcast_replay" ||
            replay.attribution !== "single-broadcast-verified" || !sameIds(replay.originalBroadcastIds, [b.originalBroadcastId]) ||
            !referenceIds(replay, sourceMap) || videoIdentity(replay.url, m.platform) !== String(m.targetId)) add(key + ":replay-attribution-unverified");
        if (m.platform === "CHZZK" && String(b.originalVodId) !== String(m.targetId)) add(key + ":original-vod-target-mismatch");
        if (!["CHZZK", "YouTube"].includes(m.platform) || m.attribution !== "single-broadcast-verified" ||
            m.coverage?.scope !== "since-publication" || !nonempty(m.snapshotId)) add(key + ":replay-snapshot-incomplete");
        const age = D.validTimestamp(replay?.publishedAt) && D.validTimestamp(m.observedAt)
          ? (Date.parse(m.observedAt) - Date.parse(replay.publishedAt)) / 1000 : NaN;
        const range = config.vodAgeWindowSeconds;
        if (!numeric(age) || !Array.isArray(range) || age < range[0] || age > range[1] || m.coverage?.ageSeconds !== age) add(key + ":vod-age-mismatch");
        profile.push(config.vodAgeWindowSeconds, replay?.relation);
      } else {
        const edit = (Array.isArray(b.links?.edits) ? b.links.edits : []).find(e => e.videoId === m.targetId && e.matchStatus === "verified");
        if (m.attribution !== "single-broadcast-verified" || !edit || edit.attribution !== "single-broadcast-verified" ||
            !sameIds(edit.originalBroadcastIds, [b.originalBroadcastId]) || !referenceIds(edit, sourceMap)) add(key + ":edit-attribution-unverified");
        if (m.platform !== "YouTube" || m.coverage?.scope !== "since-publication" || !nonempty(m.snapshotId)) add(key + ":edit-snapshot-incomplete");
        if (config.version === v3Version && videoIdentity(edit?.url, "YouTube") !== m.targetId) add(key + ":exact-edit-url-unverified");
        const age = D.validTimestamp(edit?.publishedAt) && D.validTimestamp(m.observedAt)
          ? (Date.parse(m.observedAt) - Date.parse(edit.publishedAt)) / 1000 : NaN;
        const range = config.editAgeWindowSeconds;
        if (!numeric(age) || !Array.isArray(range) || age < range[0] || age > range[1] || m.coverage?.ageSeconds !== age) add(key + ":edit-age-mismatch");
        profile.push(config.editAgeWindowSeconds);
      }
      profiles[key] = profile;
    }
    const views = metrics.editViews, likes = metrics.editLikes;
    if (views && likes && (views.targetId !== likes.targetId || views.snapshotId !== likes.snapshotId ||
        Date.parse(views.observedAt) !== Date.parse(likes.observedAt) || views.provider !== likes.provider ||
        views.coverage?.ageSeconds !== likes.coverage?.ageSeconds)) add("edit-pair-not-same-snapshot");
    const vodViews = metrics.vodViews, vodLikes = metrics.vodLikes;
    if (dimensions.includes("vodViews") && vodViews && vodLikes && (vodViews.targetId !== vodLikes.targetId ||
        vodViews.platform !== vodLikes.platform || vodViews.provider !== vodLikes.provider ||
        vodViews.snapshotId !== vodLikes.snapshotId || Date.parse(vodViews.observedAt) !== Date.parse(vodLikes.observedAt) ||
        vodViews.coverage?.ageSeconds !== vodLikes.coverage?.ageSeconds)) add("vod-pair-not-same-snapshot");
    return { id: b.id, values, profiles, observationIds, reasons: unique(reasons), originalBroadcastId: b.originalBroadcastId,
      editId: views?.targetId, targets: Object.fromEntries(dimensions.map(key => [key, metrics[key]?.targetId])) };
  }

  /* Midranks include ties; a uniform cohort has percentile 50, not 0 or 100. */
  function ranks(entries, valueOf, descending = false) {
    const ordered = [...entries].sort((a, b) => (valueOf(a) - valueOf(b)) * (descending ? -1 : 1));
    const result = new Map();
    for (let first = 0; first < ordered.length;) {
      let next = first + 1;
      while (next < ordered.length && valueOf(ordered[next]) === valueOf(ordered[first])) next++;
      const value = descending ? (first + next + 1) / 2 : (first + next - 1) * 50 / (ordered.length - 1);
      for (let i = first; i < next; i++) result.set(ordered[i].id, value);
      first = next;
    }
    return result;
  }

  function sensitivity(entries, components, baseWeights, supplied = [], dimensions = keys, includeDefault = true) {
    const scenarios = [{ id: "configured", weights: baseWeights }];
    if (includeDefault && !same(baseWeights, weights)) scenarios.push({ id: "default", weights });
    for (const key of dimensions) for (const multiplier of [.8, 1.2]) {
      scenarios.push({ id: key + "-" + multiplier, weights: normalized({ ...baseWeights, [key]: baseWeights[key] * multiplier }, dimensions) });
    }
    for (const [i, w] of supplied.entries()) scenarios.push({ id: "supplied-" + (i + 1), weights: w });
    const rows = new Map(entries.map(e => [e.id, { rank: null, minRank: Infinity, maxRank: -Infinity,
      minScore: Infinity, maxScore: -Infinity, rankSpread: 0, scenarioCount: scenarios.length }]));
    const score = (id, w) => dimensions.reduce((total, key) => total + components.get(id)[key] * w[key], 0);
    for (const [i, scenario] of scenarios.entries()) {
      const ranking = ranks(entries, e => score(e.id, scenario.weights), true);
      for (const e of entries) {
        const row = rows.get(e.id), rank = ranking.get(e.id), value = score(e.id, scenario.weights);
        if (i === 0) row.rank = rank;
        row.minRank = Math.min(row.minRank, rank); row.maxRank = Math.max(row.maxRank, rank);
        row.minScore = Math.min(row.minScore, value); row.maxScore = Math.max(row.maxScore, value);
      }
    }
    for (const row of rows.values()) {
      row.rankSpread = row.maxRank - row.minRank;
      row.minScore = Math.round(row.minScore * 10) / 10; row.maxScore = Math.round(row.maxScore * 10) / 10;
    }
    return { rows, scenarios };
  }

  function median(values) {
    if (!values.length) return null;
    const ordered = [...values].sort((a, b) => a - b), middle = Math.floor(ordered.length / 2);
    return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
  }

  function biasSignals(inspected, entries) {
    const eligibleIds = new Set(entries.map(e => e.id));
    const comparisons = {};
    for (const key of ["peakViewers", "chatPeak"]) {
      const profile = entries[0]?.profiles[key];
      const comparable = inspected.filter(row => profile && numeric(row.values[key]) && same(row.profiles[key], profile) &&
        !row.reasons.some(r => r.startsWith(key + ":") || r === "original-identity-unverified" || r === "broadcast-duration-unverified"));
      const included = comparable.filter(row => eligibleIds.has(row.id)).map(row => row.values[key]);
      const excluded = comparable.filter(row => !eligibleIds.has(row.id)).map(row => row.values[key]);
      comparisons[key] = { includedCount: included.length, excludedCount: excluded.length,
        includedMedian: median(included), excludedMedian: median(excluded),
        incomparableOrMissing: inspected.length - comparable.length };
    }
    return comparisons;
  }

  function componentReasons(row, key) {
    return row.reasons.filter(reason => reason.startsWith(key + ":") ||
      ["original-identity-unverified", "broadcast-duration-unverified", "invalid-comparison-groups"].includes(reason) ||
      (key.startsWith("edit") && reason === "edit-pair-not-same-snapshot") ||
      (key.startsWith("vod") && reason === "vod-pair-not-same-snapshot"));
  }

  function profileSummary(inspected, dimensions) {
    return Object.fromEntries(dimensions.map(key => {
      const grouped = new Map();
      const valid = inspected.filter(row => !componentReasons(row, key).length && numeric(row.values[key]));
      for (const row of valid) {
        const id = JSON.stringify(canonical(row.profiles[key]));
        if (!grouped.has(id)) grouped.set(id, { contract: canonical(row.profiles[key]), broadcastIds: [] });
        grouped.get(id).broadcastIds.push(row.id);
      }
      const profiles = [...grouped.values()].map(p => ({ ...p, count: p.broadcastIds.length }));
      return [key, { validCount: valid.length, heldCount: inspected.length - valid.length,
        missingCount: inspected.filter(row => row.reasons.includes(key + ":missing")).length,
        status: profiles.length > 1 ? "mixed-contracts" : profiles.length ? "one-contract" : "no-valid-observation", profiles }];
    }));
  }

  function mediaConflicts(inspected) {
    const media = new Map();
    for (const row of inspected) for (const key of ["editViews", "editLikes", "vodViews", "vodLikes"]) {
      const kind = key.startsWith("edit") ? "edit" : "replay", platform = row.profiles[key]?.[0], targetId = row.targets[key];
      if (!nonempty(String(targetId ?? "")) || componentReasons(row, key).length || !numeric(row.values[key])) continue;
      const mediaId = platform + ":" + targetId;
      if (!media.has(mediaId)) media.set(mediaId, []);
      media.get(mediaId).push({ broadcastId: row.id, metricKey: key, kind });
    }
    const conflicts = [];
    for (const [mediaId, uses] of media) {
      const broadcastIds = unique(uses.map(u => u.broadcastId)), kinds = unique(uses.map(u => u.kind));
      if (kinds.length > 1) conflicts.push({ reason: "replay-edit-double-count", mediaId, broadcastIds, uses });
      if (broadcastIds.length > 1) conflicts.push({ reason: kinds.length > 1 ? "video-reused-across-broadcasts"
        : kinds[0] === "edit" ? "edit-reused-across-broadcasts" : "replay-reused-across-broadcasts", mediaId, broadcastIds, uses });
    }
    return conflicts;
  }

  function correlationSummary(entries, components, dimensions) {
    const correlations = [];
    for (let i = 0; i < dimensions.length; i++) for (let j = i + 1; j < dimensions.length; j++) {
      const first = dimensions[i], second = dimensions[j];
      const x = entries.map(e => components.get(e.id)[first]), y = entries.map(e => components.get(e.id)[second]);
      const meanX = x.reduce((a, b) => a + b, 0) / x.length, meanY = y.reduce((a, b) => a + b, 0) / y.length;
      const varianceX = x.reduce((sum, value) => sum + (value - meanX) ** 2, 0);
      const varianceY = y.reduce((sum, value) => sum + (value - meanY) ** 2, 0);
      const covariance = x.reduce((sum, value, index) => sum + (value - meanX) * (y[index] - meanY), 0);
      const coefficient = varianceX > 0 && varianceY > 0 ? Math.max(-1, Math.min(1, covariance / Math.sqrt(varianceX * varianceY))) : null;
      correlations.push({ keys: [first, second], method: "spearman-on-fixed-common-cohort", cohortSize: entries.length,
        coefficient: coefficient === null ? null : Math.round(coefficient * 10000) / 10000,
        warning: coefficient === null ? "constant-component" : Math.abs(coefficient) >= .9 ? "strong-rank-association" : null });
    }
    return correlations;
  }

  function quantile(ordered, fraction) {
    const index = (ordered.length - 1) * fraction, lower = Math.floor(index), upper = Math.ceil(index);
    return ordered[lower] + (ordered[upper] - ordered[lower]) * (index - lower);
  }

  /* An unusual observation is a review flag, never an instruction to edit its value. */
  function extremeFlags(broadcastMap, inspected, componentProfiles) {
    const rows = new Map(inspected.map(row => [row.id, row])), flags = new Map(inspected.map(row => [row.id, []]));
    for (const key of sixKeys) for (const group of componentProfiles[key].profiles) {
      if (group.count < minimum) continue;
      const values = group.broadcastIds.map(id => rows.get(id).values[key]);
      const transformed = values.map(value => Math.log1p(value)).sort((a, b) => a - b);
      const q1 = quantile(transformed, .25), q3 = quantile(transformed, .75), iqr = q3 - q1;
      const referenceMedian = median(values);
      const threshold = iqr > 1e-12 ? q3 + 3 * iqr : Math.log1p(referenceMedian) + Math.log(10);
      for (const id of group.broadcastIds) if (Math.log1p(rows.get(id).values[key]) > threshold + 1e-12) {
        const metric = broadcastMap.get(id).metrics[key];
        flags.get(id).push({ code: "extreme-high-observation", metricKey: key, rawValue: metric.value,
          observationId: metric.observationId, sourceIds: idsOf(metric),
          method: iqr > 1e-12 ? "log1p-q3-plus-3-iqr" : "log1p-degenerate-iqr-tenfold",
          cohortSize: group.count, cohortKind: "same-metric-contract", referenceMedian,
          thresholdValue: Math.expm1(threshold), action: "retain-raw-review-source" });
      }
    }
    return flags;
  }

  function selectionProposals(broadcasts, events, results, diagnostics, observationMap) {
    const eventIds = new Set((Array.isArray(events) ? events : []).map(event => event.id));
    const roleFor = b => nonempty(b.roleId) ? b.roleId : nonempty(b.role) && !["unverified", "unknown"].includes(b.role) ? b.role : null;
    const eventIdsFor = b => unique((Array.isArray(b.eventIds) ? b.eventIds : []).filter(id => eventIds.has(id)));
    const selectionIds = b => unique([...(Array.isArray(b.selectionObservationIds) ? b.selectionObservationIds : []),
      ...(Array.isArray(b.selectionReview?.observationIds) ? b.selectionReview.observationIds : [])]);
    const narrative = broadcasts.filter(b => b.isKey === true || roleFor(b)).map(b => {
      const ids = selectionIds(b);
      return { broadcastId: b.id, isKey: b.isKey === true, role: b.role || null, roleId: b.roleId || null,
        eventIds: [...(b.eventIds || [])], selectionObservationIds: ids,
        unresolvedSelectionObservationIds: ids.filter(id => observationMap.get(id)?.broadcastId !== b.id),
        reviewStatus: b.selectionReview?.status || null,
        status: b.isKey === true ? "preserved-existing-key" : "preserved-role-candidate",
        score: results.get(b.id)?.value ?? null, holdReasons: [...(diagnostics.get(b.id)?.holdReasons || [])] };
    });
    const exactScore = score => sixKeys.reduce((sum, key) => sum + score.components[key] * score.weights[key], 0);
    const ranked = [], uncompared = [];
    for (const b of broadcasts) {
      const score = results.get(b.id);
      if (!score) continue;
      const role = roleFor(b), activityIds = eventIdsFor(b);
      if (!role || !activityIds.length) {
        uncompared.push({ broadcastId: b.id, score: score.value, observationIds: [...score.observationIds],
          reason: "same-activity-role-context-missing" });
        continue;
      }
      const comparisons = activityIds.map(eventId => {
        const candidates = broadcasts.filter(other => roleFor(other) === role && eventIdsFor(other).includes(eventId));
        const scored = candidates.filter(other => results.has(other.id));
        const ranksInRole = ranks(scored, other => exactScore(results.get(other.id)), true);
        return { eventId, role, candidateIds: candidates.map(other => other.id),
          scoredCandidateIds: scored.map(other => other.id), unscoredCandidateIds: candidates.filter(other => !results.has(other.id)).map(other => other.id),
          comparisonComplete: scored.length === candidates.length, rankAmongScored: ranksInRole.get(b.id),
          candidates: candidates.map(other => ({ broadcastId: other.id, score: results.get(other.id)?.value ?? null,
            observationIds: [...(results.get(other.id)?.observationIds || [])] })) };
      });
      ranked.push({ broadcastId: b.id, score: score.value, cohortId: score.cohortId,
        role: b.role || null, roleId: b.roleId || null, eventIds: activityIds, observationIds: [...score.observationIds],
        comparisons, status: "proposal", requiresReview: true, existingIsKey: b.isKey === true });
    }
    ranked.sort((a, b) => exactScore(results.get(b.broadcastId)) - exactScore(results.get(a.broadcastId)) ||
      String(a.broadcastId).localeCompare(String(b.broadcastId)));
    return { ranked, narrative, uncompared };
  }

  function evaluateV3(data) {
    const results = new Map(), diagnostics = new Map(), config = data.responseScoreConfig;
    const broadcasts = Array.isArray(data.broadcasts) ? data.broadcasts : [], broadcastMap = new Map(broadcasts.map(b => [b.id, b]));
    const sourceIndex = indexRecords(data.sources), observationIndex = indexRecords(data.observations);
    const snapshotClock = data.evaluationAsOf || data.generatedAt;
    const context = { sourceMap: sourceIndex.map, observationMap: observationIndex.map, snapshotAt: Date.parse(snapshotClock) };
    const globalReasons = [], addGlobal = reason => { if (!globalReasons.includes(reason)) globalReasons.push(reason); };
    const baseWeights = config.weights, weightPolicyValid = validWeights(baseWeights, sixKeys);
    if (!nonempty(config.cohortId) || !sixKeys.every(key => nonempty(config.groups?.[key]))) addGlobal("cohort-not-configured");
    if (config.scope !== "verified-six-metric-complete-cases") addGlobal("comparison-scope-not-acknowledged");
    if (!weightPolicyValid || (config.sensitivityWeights && (!Array.isArray(config.sensitivityWeights) ||
        !config.sensitivityWeights.every(w => validWeights(w, sixKeys))))) addGlobal("invalid-weight-policy");
    for (const kind of ["edit", "vod"]) {
      const ageWindow = config[kind + "AgeWindowSeconds"];
      if (!Array.isArray(ageWindow) || ageWindow.length !== 2 || !ageWindow.every(numeric) || ageWindow[1] < ageWindow[0] ||
          !nonempty(config[kind + "AgeWindowReason"])) addGlobal(kind + "-age-policy-not-configured");
    }
    if (sourceIndex.duplicates.length || observationIndex.duplicates.length) addGlobal("duplicate-or-missing-evidence-id");
    if (!D.validTimestamp(snapshotClock)) addGlobal("snapshot-time-unverified");
    const review = config.review;
    const validReview = review?.selectionBiasAcknowledged === true && D.validTimestamp(review.reviewedAt) &&
      Date.parse(review.reviewedAt) <= context.snapshotAt && referenceIds(review, context.sourceMap);
    if (!validReview) addGlobal("selection-bias-review-required");
    const broadcastIds = broadcasts.map(b => b.id), originalIds = broadcasts.map(b => b.originalBroadcastId).filter(nonempty);
    if (!broadcastIds.every(nonempty) || unique(broadcastIds).length !== broadcasts.length || unique(originalIds).length !== originalIds.length) {
      addGlobal("duplicate-broadcast-identity");
    }
    const inspected = broadcasts.map(b => inspectBroadcast(b, { ...config, groups: config.groups || {} }, context, sixKeys));
    const entries = inspected.filter(row => !row.reasons.length);
    const conflicts = mediaConflicts(inspected);
    for (const conflict of conflicts) addGlobal(conflict.reason);
    if (entries.length < minimum) addGlobal("insufficient-complete-cohort");
    if (validReview && (!sameIds(review.populationIds, broadcastIds) || !sameIds(review.eligibleIds, entries.map(e => e.id)))) addGlobal("cohort-review-stale");
    if (validReview && entries.some(e => e.observationIds.some(id => Date.parse(context.observationMap.get(id).observedAt) > Date.parse(review.reviewedAt)))) {
      addGlobal("cohort-review-predates-observation");
    }
    const profileConflicts = sixKeys.filter(key => entries.some(e => !same(e.profiles[key], entries[0].profiles[key])));
    if (profileConflicts.length) addGlobal("incomparable-metric-contracts");
    const componentProfiles = profileSummary(inspected, sixKeys), flags = extremeFlags(broadcastMap, inspected, componentProfiles);
    const observedEdits = broadcasts.filter(b => b.identityStatus === "verified" &&
      (Array.isArray(b.links?.edits) ? b.links.edits : []).some(e => e.matchStatus === "verified" &&
        e.attribution === "single-broadcast-verified" && referenceIds(e, context.sourceMap) &&
        videoIdentity(e.url, "YouTube") === e.videoId && sameIds(e.originalBroadcastIds, [b.originalBroadcastId]))).length;
    const observedReplays = broadcasts.filter(b => b.identityStatus === "verified" &&
      [b.links?.vod, ...(Array.isArray(b.links?.replays) ? b.links.replays : [])].some(link => link &&
        link.relation === "broadcast_replay" && link.matchStatus === "verified" && link.attribution === "single-broadcast-verified" &&
        referenceIds(link, context.sourceMap) && videoIdentity(link.url, link.platform) === String(link.videoId) &&
        sameIds(link.originalBroadcastIds, [b.originalBroadcastId]))).length;
    const v3Label = "확정 다시보기·편집본과 여섯 지표 공통 표본 안의 상대 점수";
    const bias = { population: broadcasts.length, completeCases: entries.length, withVerifiedEdit: observedEdits,
      withoutVerifiedEdit: broadcasts.length - observedEdits, withVerifiedReplay: observedReplays,
      withoutVerifiedReplay: broadcasts.length - observedReplays, completionRate: broadcasts.length ? entries.length / broadcasts.length : 0,
      label: v3Label, signalComparisons: biasSignals(inspected, entries) };
    let sensitivityScenarios = [], correlations = [];
    if (!globalReasons.length) {
      const percentiles = Object.fromEntries(sixKeys.map(key => [key, ranks(entries, entry => entry.values[key])]));
      const componentMap = new Map(entries.map(e => [e.id, Object.fromEntries(sixKeys.map(key => [key, percentiles[key].get(e.id)]))]));
      const tested = sensitivity(entries, componentMap, baseWeights, config.sensitivityWeights || [], sixKeys, false);
      sensitivityScenarios = tested.scenarios;
      correlations = correlationSummary(entries, componentMap, sixKeys);
      for (const { id, values, observationIds } of entries) {
        const components = componentMap.get(id), value = sixKeys.reduce((sum, key) => sum + components[key] * baseWeights[key], 0);
        results.set(id, { value: Math.round(value * 10) / 10, components, values, cohortId: config.cohortId,
          cohortSize: entries.length, version: v3Version, weights: { ...baseWeights }, observationIds, label: v3Label,
          sensitivity: tested.rows.get(id), flags: flags.get(id) });
      }
    }
    for (const row of inspected) {
      const b = broadcastMap.get(row.id), score = results.get(row.id);
      const components = Object.fromEntries(sixKeys.map(key => {
        const metric = b.metrics?.[key], reasons = componentReasons(row, key), percentile = score?.components[key] ?? null;
        return [key, { rawValue: metric?.value ?? null, observationId: metric?.observationId || null, sourceIds: idsOf(metric),
          status: reasons.length ? "held" : "valid", reasons, profile: row.profiles[key] || null,
          percentile, weight: weightPolicyValid ? baseWeights[key] : null,
          contribution: percentile === null ? null : percentile * baseWeights[key] }];
      }));
      diagnostics.set(row.id, { status: score ? "scored" : "held", value: score?.value ?? null,
        holdReasons: unique([...row.reasons, ...globalReasons]), components, flags: flags.get(row.id) });
    }
    const proposals = selectionProposals(broadcasts, data.events, results, diagnostics, context.observationMap);
    return { results, diagnostics, eligible: entries.length, minimum, reason: globalReasons[0] || null, globalReasons,
      reasons: inspected.filter(row => row.reasons.length).map(row => ({ broadcastId: row.id, reasons: row.reasons })),
      bias, version: v3Version, comparisonScope: "fixed-snapshot", componentProfiles, conflicts, profileConflicts,
      sensitivityScenarios, correlations, correlationPolicy: { absoluteWarningThreshold: .9, action: "diagnostic-only" },
      weightFamilies: weightPolicyValid ? { live: baseWeights.peakViewers + baseWeights.chatPeak,
        replay: baseWeights.vodViews + baseWeights.vodLikes, edit: baseWeights.editViews + baseWeights.editLikes } : null,
      proposals };
  }

  function evaluateCore(data) {
    if (data?.responseScoreConfig?.version === v3Version) return evaluateV3(data);
    const results = new Map(), config = data?.responseScoreConfig, broadcasts = Array.isArray(data?.broadcasts) ? data.broadcasts : [];
    const knownSources = indexRecords(data?.sources).map;
    const observedEdits = broadcasts.filter(b => b.identityStatus === "verified" &&
      (Array.isArray(b.links?.edits) ? b.links.edits : []).some(e => e.matchStatus === "verified" &&
      e.attribution === "single-broadcast-verified" && nonempty(e.videoId) && referenceIds(e, knownSources) &&
      sameIds(e.originalBroadcastIds, [b.originalBroadcastId]))).length;
    const bias = { population: broadcasts.length, completeCases: 0, withVerifiedEdit: observedEdits,
      withoutVerifiedEdit: broadcasts.length - observedEdits, completionRate: 0, label };
    const reasons = [];
    const output = (reason, eligible = 0, extra = {}) => ({ results, eligible, minimum, reason, reasons, bias,
      version, comparisonScope: "fixed-snapshot", ...extra });
    if (config?.version === "response-percentile-v1") return output("legacy-config-requires-v2-review");
    if (config?.version !== version || !nonempty(config.cohortId) ||
        !keys.every(key => nonempty(config.groups?.[key]))) return output("cohort-not-configured");
    if (config.scope !== "verified-edit-complete-cases") return output("comparison-scope-not-acknowledged");
    const baseWeights = config.weights || weights;
    if (!validWeights(baseWeights) || (config.sensitivityWeights && (!Array.isArray(config.sensitivityWeights) ||
        !config.sensitivityWeights.every(w => validWeights(w))))) return output("invalid-weight-policy");
    const ageWindow = config.editAgeWindowSeconds;
    if (!Array.isArray(ageWindow) || ageWindow.length !== 2 || !ageWindow.every(numeric) || ageWindow[1] < ageWindow[0] ||
        !nonempty(config.editAgeWindowReason)) return output("edit-age-policy-not-configured");
    const sourceIndex = indexRecords(data.sources), observationIndex = indexRecords(data.observations);
    if (sourceIndex.duplicates.length || observationIndex.duplicates.length) return output("duplicate-or-missing-evidence-id");
    if (!D.validTimestamp(data.generatedAt)) return output("snapshot-time-unverified");
    const context = { sourceMap: sourceIndex.map, observationMap: observationIndex.map, snapshotAt: Date.parse(data.generatedAt) };
    const review = config.review;
    if (review?.selectionBiasAcknowledged !== true || !D.validTimestamp(review.reviewedAt) ||
        Date.parse(review.reviewedAt) > context.snapshotAt || !referenceIds(review, context.sourceMap)) return output("selection-bias-review-required");
    const broadcastIds = broadcasts.map(b => b.id), originalIds = broadcasts.map(b => b.originalBroadcastId).filter(nonempty);
    if (!broadcastIds.every(nonempty) || unique(broadcastIds).length !== broadcasts.length || unique(originalIds).length !== originalIds.length) {
      return output("duplicate-broadcast-identity");
    }
    const inspected = broadcasts.map(b => inspectBroadcast(b, config, context));
    for (const row of inspected) if (row.reasons.length) reasons.push({ broadcastId: row.id, reasons: row.reasons });
    const entries = inspected.filter(row => !row.reasons.length);
    bias.completeCases = entries.length;
    bias.completionRate = broadcasts.length ? entries.length / broadcasts.length : 0;
    bias.signalComparisons = biasSignals(inspected, entries);
    if (entries.length < minimum) return output("insufficient-complete-cohort", entries.length);
    if (!sameIds(review.populationIds, broadcastIds) || !sameIds(review.eligibleIds, entries.map(e => e.id))) {
      return output("cohort-review-stale", entries.length);
    }
    if (entries.some(e => e.observationIds.some(id => Date.parse(context.observationMap.get(id).observedAt) > Date.parse(review.reviewedAt)))) {
      return output("cohort-review-predates-observation", entries.length);
    }
    const duplicateEdits = entries.filter(e => entries.some(other => other.id !== e.id && other.editId === e.editId)).map(e => e.id);
    if (duplicateEdits.length) return output("edit-reused-across-broadcasts", entries.length, { conflicts: duplicateEdits });
    const profileConflicts = keys.filter(key => entries.some(e => !same(e.profiles[key], entries[0].profiles[key])));
    if (profileConflicts.length) return output("incomparable-metric-contracts", entries.length, { conflicts: profileConflicts });
    const percentiles = Object.fromEntries(keys.map(key => [key, ranks(entries, entry => entry.values[key])]));
    const componentMap = new Map(entries.map(e => [e.id, Object.fromEntries(keys.map(key => [key, percentiles[key].get(e.id)]))]));
    const tested = sensitivity(entries, componentMap, baseWeights, config.sensitivityWeights || []);
    for (const { id, values, observationIds } of entries) {
      const components = componentMap.get(id);
      const value = keys.reduce((sum, key) => sum + components[key] * baseWeights[key], 0);
      results.set(id, { value: Math.round(value * 10) / 10, components, values, cohortId: config.cohortId,
        cohortSize: entries.length, version, weights: { ...baseWeights }, observationIds, label,
        sensitivity: tested.rows.get(id) });
    }
    return output(null, entries.length, { sensitivityScenarios: tested.scenarios });
  }

  /* Synchronous SHA-256 keeps the browser and CLI bound to the same semantic input. */
  function sha256(value) {
    const bytes = new TextEncoder().encode(String(value)), size = Math.ceil((bytes.length + 9) / 64) * 64;
    const padded = new Uint8Array(size); padded.set(bytes); padded[bytes.length] = 128;
    const view = new DataView(padded.buffer);
    view.setUint32(size - 8, Math.floor(bytes.length / 0x20000000)); view.setUint32(size - 4, bytes.length * 8 >>> 0);
    const constants = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
      0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
      0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
      0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
      0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    const state = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    const rotate = (x, n) => x >>> n | x << 32 - n, words = new Uint32Array(64);
    for (let offset = 0; offset < size; offset += 64) {
      for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4);
      for (let i = 16; i < 64; i++) {
        const x = words[i - 15], y = words[i - 2];
        words[i] = words[i - 16] + (rotate(x,7) ^ rotate(x,18) ^ x >>> 3) + words[i - 7] + (rotate(y,17) ^ rotate(y,19) ^ y >>> 10);
      }
      let [a,b,c,d,e,f,g,h] = state;
      for (let i = 0; i < 64; i++) {
        const first = h + (rotate(e,6) ^ rotate(e,11) ^ rotate(e,25)) + (e & f ^ ~e & g) + constants[i] + words[i];
        const second = (rotate(a,2) ^ rotate(a,13) ^ rotate(a,22)) + (a & b ^ a & c ^ b & c);
        h = g; g = f; f = e; e = d + first | 0; d = c; c = b; b = a; a = first + second | 0;
      }
      [a,b,c,d,e,f,g,h].forEach((value, index) => { state[index] = state[index] + value | 0; });
    }
    return state.map(value => (value >>> 0).toString(16).padStart(8,"0")).join("");
  }

  function sourceFingerprint(data) {
    const selected = (object, fields) => Object.fromEntries(fields.filter(key => object?.[key] !== undefined).map(key => [key, object[key]]));
    const broadcasts = (data.broadcasts || []).map(b => ({
      ...selected(b, ["id","channelId","broadcastDate","originalBroadcastId","originalVodId","originalVideoId","startedAt",
        "publishedAt","durationSeconds","identityStatus","identitySourceIds","providerRecordIds","providerSessionIds",
        "providerStartedAt","providerLastObservedAt","metrics","discoverySignals","cvaViewerObservation"]),
      archiveIdentities: (b.cvaArchiveRecords || []).map(row => selected(row,
        ["key","date","startAt","endAt","broadcastId","verifiedBroadcastStartAt","verifiedReplayIds","evidence"])),
      media: selected(b.links || {}, ["vod","edits","youtubeReplays","replays"])
    })).sort((a,b) => String(a.id).localeCompare(String(b.id)));
    const material = { channelId: data.channel?.id, defaultEndDate: data.defaultEndDate, broadcasts,
      observations: [...(data.observations || [])].sort((a,b) => String(a.id).localeCompare(String(b.id))),
      discoveryScoreConfig: data.discoveryScoreConfig || null,
      editCandidates: data.editCandidates || [], youtubeReplayCandidates: data.youtubeReplayCandidates || [] };
    const referenced = new Set();
    const visit = value => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) {
        if (key === "sourceId" && nonempty(child)) referenced.add(child);
        if (key === "sourceIds" && Array.isArray(child)) child.forEach(id => referenced.add(id));
        visit(child);
      }
    };
    visit(material);
    material.sources = (data.sources || []).filter(source => referenced.has(source.id)).sort((a,b) => String(a.id).localeCompare(String(b.id)));
    return sha256(JSON.stringify(canonical(material)));
  }

  function evaluate(data) {
    const packet = data?.scoreInput;
    if (packet) {
      const actual = sourceFingerprint(data), errors = [];
      if (packet.schema !== "dayline-normalized-score-input-v1" || packet.normalizationVersion !== normalizationVersion || packet.scoreVersion !== v3Version) errors.push("normalized-input-version-mismatch");
      if (packet.channelId !== data.channel?.id) errors.push("normalized-input-channel-mismatch");
      if (packet.input?.channel?.id !== packet.channelId) errors.push("normalized-payload-channel-mismatch");
      if (!D.validTimestamp(packet.asOf) || !D.validTimestamp(packet.input?.evaluationAsOf) || Date.parse(packet.asOf) !== Date.parse(packet.input.evaluationAsOf)) errors.push("normalized-payload-cutoff-mismatch");
      if (data.asOf && Date.parse(data.asOf) !== Date.parse(packet.asOf)) errors.push("normalized-input-cutoff-mismatch");
      if (packet.sourceSemanticSha256 !== actual) errors.push("normalized-input-source-stale");
      if (packet.payloadSha256 !== sha256(JSON.stringify(canonical(packet.input)))) errors.push("normalized-input-payload-conflict");
      if (errors.length) return { results: new Map(), diagnostics: new Map((data.broadcasts || []).map(b => [b.id,
        {status:"held",value:null,holdReasons:errors,components:{},flags:[]} ])), eligible:0, minimum, version:v3Version,
        reason:errors[0], globalReasons:errors, comparisonScope:"fixed-snapshot", sourceBinding:{valid:false,expected:packet.sourceSemanticSha256,actual},
        proposals:{ranked:[],narrative:[],uncompared:[]} };
      const originals = new Map((data.broadcasts || []).map(b => [b.id,b]));
      const input = { ...packet.input, events:data.events || [], broadcasts:(packet.input.broadcasts || []).map(b => {
        const original = originals.get(b.id) || {};
        return {...b,role:original.role,roleId:original.roleId,eventIds:original.eventIds || [],isKey:original.isKey,
          selectionObservationIds:original.selectionObservationIds,selectionReview:original.selectionReview};
      }) };
      const audit = evaluateCore(input);
      audit.sourceBinding = {valid:true,sourceSemanticSha256:actual,payloadSha256:packet.payloadSha256,normalizationVersion};
      audit.inputScope = packet.scope;
      return audit;
    }
    if (data?.responseScoreConfig?.version === version && data.responseScoreConfig.includeVodMetrics === true) {
      const old = data.responseScoreConfig;
      const audit = evaluateV3({...data,responseScoreConfig:{...old,version:v3Version,
        scope:old.scope === "verified-edit-complete-cases" ? "verified-six-metric-complete-cases" : old.scope,
        weights:old.weights || extendedWeights}});
      audit.configurationCompatibility = {sourceVersion:version,validationVersion:v3Version,
        weightsSource:old.weights ? "explicit-legacy-six-metric-weights" : "existing-six-metric-initial-weights"};
      return audit;
    }
    return evaluateCore(data);
  }

  function discover(data) {
    const config = data?.discoveryScoreConfig, results = new Map(), reasons = [], fields = ["peakViewers","vodViews"];
    const partialWeights = {peakViewers:.5,vodViews:.5}, partialVersion = "provider-observed-two-metric-v2";
    const cutoff = data?.asOf || data?.scoreInput?.asOf || (data?.defaultEndDate ? data.defaultEndDate + "T23:59:59.999+09:00" : null);
    const output = (reason, entries = [], extra = {}) => ({results,reason,reasons,status:reason ? "held" : "partial",
      version:partialVersion,fields,weights:partialWeights,minimum,eligible:entries.length,label:"동접·다시보기 비교",
      scope:"provider-observed-two-metric",comparisonScope:"fixed-snapshot",asOf:cutoff,
      ageDays:config?.ageDays,minimumDurationSeconds:config?.minimumDurationSeconds,
      limitations:["제공자 관측 범위의 완전성과 표본 간격은 미확인", "15–45일 범위의 현재 누적값 비교이며 동일 게시 후 시점의 성과가 아님",
        "1·7·30일 과거 성과를 복원하지 않음", "여섯 지표 종합점수와 비교하거나 합산하지 않음"], ...extra});
    if (!config || !nonempty(config.peakGroup) || !nonempty(config.vodGroup) ||
        !Array.isArray(config.ageDays) || config.ageDays.length !== 2 || !config.ageDays.every(numeric) ||
        config.ageDays[1] <= config.ageDays[0] || !numeric(config.minimumDurationSeconds)) return output("partial-cohort-not-configured");
    if (!D.validTimestamp(cutoff)) return output("partial-cutoff-unverified");
    const range = D.periodRange(D.iso(D.kstDay(cutoff)),12);
    const sources = indexRecords(data.sources), observations = indexRecords(data.observations);
    if (sources.duplicates.length || observations.duplicates.length) return output("duplicate-or-missing-evidence-id");
    const entries = [], vods = new Set(), sessions = new Set();
    const comparisonFields = ["targetId","value","observedAt","comparisonGroup","provider","platform","metricType","unit",
      "coverage","scope","publishedAt","ageSeconds","durationSeconds","samplingIntervalSeconds","zeroConfirmed"];
    for (const b of data.broadcasts || []) {
      const date = D.broadcastDay(b);
      if (!Number.isFinite(date) || date < range.start || date > range.end || (D.validTimestamp(b.startedAt) && Date.parse(b.startedAt) > Date.parse(cutoff))) continue;
      const live = b.discoverySignals?.peakViewers, vod = b.discoverySignals?.vodViews;
      if (!live && !vod) continue;
      const local = [], peak = b.metrics?.peakViewers, link = b.links?.vod, id = String(b.originalVodId);
      const checkObservation = (metric,key) => {
        const observation = observations.map.get(metric?.observationId);
        return metric && numeric(metric.value) && referenceIds(metric,sources.map) && observation?.broadcastId === b.id &&
          observation.metricKey === key && sameIds(idsOf(observation),idsOf(metric)) &&
          comparisonFields.every(field => same(observation[field],metric[field])) && D.validTimestamp(metric.observedAt) &&
          Date.parse(metric.observedAt) <= Date.parse(cutoff);
      };
      if (!checkObservation(live,"peakViewers")) local.push("peakViewers:observation-unresolved-or-conflicting");
      if (!checkObservation(vod,"vodViews")) local.push("vodViews:observation-unresolved-or-conflicting");
      if (!live || !vod) { reasons.push({broadcastId:b.id,reasons:local}); continue; }
      if (String(vod.targetId) !== "chzzk:" + id || link?.matchStatus !== "verified" ||
          videoIdentity(link?.url,"CHZZK") !== id || !referenceIds(link,sources.map)) local.push("vodViews:exact-vod-unverified");
      if (!peak || !["targetId","value","observedAt","provider","metricType","unit","coverage","zeroConfirmed"].every(key => same(live[key],peak[key])) ||
          !b.providerRecordIds?.includes(live.targetId)) local.push("peakViewers:provider-session-conflict");
      if (live.value === 0 && live.zeroConfirmed !== true) local.push("peakViewers:zero-unconfirmed");
      if (live.comparisonGroup !== config.peakGroup || vod.comparisonGroup !== config.vodGroup) local.push("partial-group-conflict");
      const measuredAge = D.validTimestamp(vod.publishedAt) ? Math.floor((Date.parse(vod.observedAt) - Date.parse(vod.publishedAt)) / 1000) : NaN;
      if (!numeric(vod.ageSeconds) || measuredAge !== vod.ageSeconds || vod.ageSeconds < config.ageDays[0] * 86400 ||
          vod.ageSeconds >= config.ageDays[1] * 86400) local.push("vodViews:current-age-bin-conflict");
      const duration = vod.durationSeconds ?? b.durationSeconds;
      if (!numeric(duration) || duration < config.minimumDurationSeconds) local.push("vodViews:duration-ineligible");
      if (local.length) { reasons.push({broadcastId:b.id,reasons:local}); continue; }
      if (vods.has(id) || sessions.has(live.targetId)) return output("partial-identity-reused");
      vods.add(id); sessions.add(live.targetId);
      const profile = metric => [metric.platform,metric.provider,metric.metricType,metric.unit,metric.comparisonGroup,
        metric.coverage,metric.scope,metric.samplingIntervalSeconds,metric.observedAt];
      entries.push({id:b.id,live,vod,profile:[profile(live),profile(vod)]});
    }
    if (entries.some(row => !same(row.profile,entries[0].profile))) return output("partial-metric-contract-conflict",entries);
    if (entries.length < minimum) return output("insufficient-partial-cohort",entries);
    const cohortId = "partial-two:" + sha256(JSON.stringify(canonical({groups:[config.peakGroup,config.vodGroup],ageDays:config.ageDays,
      ids:entries.map(e => e.id).sort(),observations:entries.flatMap(e => [e.live.observationId,e.vod.observationId]).sort()}))).slice(0,24);
    const liveRanks = ranks(entries,row => row.live.value), vodRanks = ranks(entries,row => row.vod.value);
    const componentMap = new Map(entries.map(e => [e.id,{peakViewers:liveRanks.get(e.id),vodViews:vodRanks.get(e.id)}]));
    const tested = sensitivity(entries,componentMap,partialWeights,[],fields,false);
    for (const {id,live,vod} of entries) {
      const components = componentMap.get(id), value = Math.round((components.peakViewers + components.vodViews) * 5) / 10;
      results.set(id,{value,status:"partial",version:partialVersion,cohortId,label:"동접·다시보기 비교",scope:"provider-observed-two-metric",
        comparisonScope:"fixed-snapshot",weights:{...partialWeights},components,values:{peakViewers:live.value,vodViews:vod.value},
        observationIds:[live.observationId,vod.observationId],cohortSize:entries.length,ageDays:[...config.ageDays],
        ageBasis:"current-cumulative-15-to-45-day-bin-not-equal-post-publication-age",asOf:cutoff,
        nominated:value >= 75 && components.peakViewers >= 60 && components.vodViews >= 60,
        nominationUse:"candidate-only-never-approval",sensitivity:tested.rows.get(id)});
    }
    return output(null,entries,{cohortId,sensitivityScenarios:tested.scenarios});
  }

  const platformCapabilities = Object.freeze({
    CHZZK: Object.freeze({ vodLikes: "not_exposed", note: "치지직 VOD 좋아요는 공개 미제공으로 비적용" }),
    YouTube: Object.freeze({ vodLikes: "public_count" })
  });

  function symlog(value, threshold = 100) {
    if (!Number.isFinite(value)) return null;
    const scale = Number.isFinite(threshold) && threshold > 0 ? threshold : 100;
    return Math.sign(value) * Math.log1p(Math.abs(value) / scale);
  }

  function ageBucketOf(ageDays) {
    if (!Number.isFinite(ageDays) || ageDays < 0) return "unknown";
    if (ageDays < 7) return "[0,7)d";
    if (ageDays < 30) return "[7,30)d";
    return "[30,∞)d";
  }

  function coverageGaps(intervals, durationSeconds, gapThresholdSeconds = 60) {
    if (!Array.isArray(intervals) || !intervals.length) {
      return { intervalsProvided: 0, measuredSeconds: 0, coverageRatio: null, gapCount: 0, completenessProven: false, gaps: [] };
    }
    const clean = intervals
      .map(iv => [Math.max(0, Number(iv.startSeconds ?? iv.startSec ?? iv[0])), Number(iv.endSeconds ?? iv.endSec ?? iv[1])])
      .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
      .sort((a, b) => a[0] - b[0]);
    if (!clean.length) {
      return { intervalsProvided: 0, measuredSeconds: 0, coverageRatio: null, gapCount: 0, completenessProven: false, gaps: [] };
    }
    const merged = [];
    for (const [s, e] of clean) {
      if (!merged.length || s > merged.at(-1)[1]) merged.push([s, e]);
      else merged.at(-1)[1] = Math.max(merged.at(-1)[1], e);
    }
    const measuredSeconds = merged.reduce((sum, [s, e]) => sum + (e - s), 0);
    const gaps = [];
    for (let i = 1; i < merged.length; i++) {
      const gap = merged[i][0] - merged[i - 1][1];
      if (gap > gapThresholdSeconds) gaps.push({ startSeconds: merged[i - 1][1], endSeconds: merged[i][0], gapSeconds: Math.round(gap * 10) / 10 });
    }
    const dur = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : null;
    const coverageRatio = dur ? Math.min(1, Math.round((measuredSeconds / dur) * 10000) / 10000) : null;
    return {
      intervalsProvided: intervals.length,
      measuredSeconds: Math.round(measuredSeconds * 10) / 10,
      coverageRatio,
      gapCount: gaps.length,
      completenessProven: Boolean(dur && coverageRatio >= 0.95 && gaps.length === 0),
      gaps
    };
  }

  function evaluateBucketedCohort(entries, dimWeights, bucketFn) {
    const dimKeys = Object.keys(dimWeights);
    const groups = new Map();
    for (const entry of entries) {
      const bucket = bucketFn(entry);
      if (!groups.has(bucket)) groups.set(bucket, []);
      groups.get(bucket).push(entry);
    }
    const scoredById = new Map();
    const cohortSummary = [];
    const ablationDelta = { cohortCount: 0, maxRankShift: 0, rankChangedCount: 0, perBucket: {} };

    for (const [bucket, items] of groups.entries()) {
      const eligible = items.filter(e => dimKeys.every(k => numeric(e.values?.[k])));
      if (!eligible.length) continue;
      const underMinimum = eligible.length < minimum;
      const pctByDim = Object.fromEntries(dimKeys.map(k => [
        k,
        eligible.length === 1
          ? new Map([[eligible[0].id, 50]])
          : ranks(eligible, e => e.values[k], false)
      ]));
      const scores = new Map();
      for (const e of eligible) {
        const comps = Object.fromEntries(dimKeys.map(k => [k, Math.round(pctByDim[k].get(e.id) * 10) / 10]));
        const score = Math.round(dimKeys.reduce((acc, k) => acc + comps[k] * dimWeights[k], 0) * 10) / 10;
        const rawSymlog = Object.fromEntries(dimKeys.map(k => [k, symlog(e.values[k])]));
        scores.set(e.id, score);
        scoredById.set(e.id, {
          id: e.id,
          bucket,
          score,
          cohortSize: eligible.length,
          status: underMinimum ? "partial_under_minimum" : "complete",
          components: comps,
          rawValues: { ...e.values },
          symlogValues: rawSymlog
        });
      }
      // Dimension ablation audit (e.g. drop likes or drop YT views/likes) when >= 2 items exist
      if (eligible.length >= 2 && dimKeys.length >= 2) {
        ablationDelta.cohortCount += 1;
        const baseRanks = ranks(eligible, e => scores.get(e.id), true);
        const dropLastKey = dimKeys[dimKeys.length - 1];
        const reducedKeys = dimKeys.filter(k => k !== dropLastKey);
        const reducedWeights = normalized(Object.fromEntries(reducedKeys.map(k => [k, dimWeights[k]])), reducedKeys);
        const ablatedRanks = ranks(eligible, e => reducedKeys.reduce((acc, k) => acc + pctByDim[k].get(e.id) * reducedWeights[k], 0), true);
        let maxShift = 0, changed = 0;
        for (const e of eligible) {
          const shift = Math.abs((baseRanks.get(e.id) || 0) - (ablatedRanks.get(e.id) || 0));
          if (shift > 0) changed += 1;
          if (shift > maxShift) maxShift = shift;
        }
        ablationDelta.maxRankShift = Math.max(ablationDelta.maxRankShift, maxShift);
        ablationDelta.rankChangedCount += changed;
        ablationDelta.perBucket[bucket] = { droppedDimension: dropLastKey, cohortSize: eligible.length, maxRankShift: maxShift, rankChangedCount: changed };
      }
      cohortSummary.push({ bucket, count: eligible.length, status: underMinimum ? "partial_under_minimum" : "complete" });
    }
    return { results: scoredById, cohorts: cohortSummary, ablation: ablationDelta };
  }

  function evaluateCohorts(data) {
    const broadcasts = Array.isArray(data?.broadcasts) ? data.broadcasts : [];
    const baseEntries = [];
    const ytReplayEntries = [];
    const ytEditEntries = [];
    const excludedNonPrimaryEdits = [];

    for (const b of broadcasts) {
      const m = b.metrics || {};
      const livePeak = numeric(m.peakViewers?.value) ? m.peakViewers.value
        : numeric(b.discoverySignals?.peakViewers?.value) ? b.discoverySignals.peakViewers.value : null;
      const vodViews = numeric(m.chzzkVodViews?.value) ? m.chzzkVodViews.value
        : numeric(m.vodViews?.value) ? m.vodViews.value
        : numeric(b.links?.vod?.viewCount) ? b.links.vod.viewCount : null;
      const chatPeak = numeric(m.chatPeak?.value) ? m.chatPeak.value : null;
      const coverage = coverageGaps(b.coverageIntervals || m.peakViewers?.coverage?.intervals, b.durationSeconds);

      if (numeric(livePeak) || numeric(vodViews)) {
        const baseValues = {};
        if (numeric(livePeak)) baseValues.peakViewers = livePeak;
        if (numeric(vodViews)) baseValues.chzzkVodViews = vodViews;
        if (numeric(chatPeak)) baseValues.chatPeak = chatPeak;
        baseEntries.push({
          id: b.id,
          hasEdit: Array.isArray(b.links?.edits) && b.links.edits.length > 0,
          coverage,
          values: baseValues
        });
      }

      for (const rep of (Array.isArray(b.links?.youtubeReplays) ? b.links.youtubeReplays : [])) {
        const rm = rep.metrics || {};
        const v = rm.views?.value ?? rep.viewCount;
        const l = rm.likes?.value ?? rep.likeCount;
        if (numeric(v) && numeric(l)) {
          ytReplayEntries.push({
            id: `${b.id}::${rep.videoId || rep.id}`,
            broadcastId: b.id,
            videoId: rep.videoId,
            ageDays: Number.isFinite(rep.ageDays) ? rep.ageDays : rm.views?.ageDays,
            values: { vodViews: v, vodLikes: l }
          });
        }
      }

      for (const ed of (Array.isArray(b.links?.edits) ? b.links.edits : [])) {
        const intervals = Array.isArray(ed.verifiedIntervals) ? ed.verifiedIntervals : [];
        const tier = ed.attributionTier || intervals[0]?.attributionTier || (ed.attribution === "single-broadcast-verified" ? "single_broadcast_primary" : "unknown");
        if (tier !== "single_broadcast_primary") {
          excludedNonPrimaryEdits.push({ broadcastId: b.id, videoId: ed.videoId, attributionTier: tier, reason: "non_primary_edit_metrics_not_broadcast_attributed" });
          continue;
        }
        const em = ed.metrics || {};
        const v = em.views?.value ?? ed.viewCount;
        const l = em.likes?.value ?? ed.likeCount;
        if (numeric(v) && numeric(l)) {
          ytEditEntries.push({
            id: `${b.id}::${ed.videoId}`,
            broadcastId: b.id,
            videoId: ed.videoId,
            ageDays: Number.isFinite(ed.ageDays) ? ed.ageDays : em.views?.ageDays,
            values: { editViews: v, editLikes: l }
          });
        }
      }
    }

    const baseCohort = evaluateBucketedCohort(
      baseEntries.filter(e => numeric(e.values.peakViewers)),
      { peakViewers: 0.7, chzzkVodViews: 0.3 },
      e => numeric(e.values.chzzkVodViews) ? "live+vod_views" : "live_only"
    );
    const replayCohort = evaluateBucketedCohort(ytReplayEntries, { vodViews: 0.65, vodLikes: 0.35 }, e => ageBucketOf(e.ageDays));
    const editCohort = evaluateBucketedCohort(ytEditEntries, { editViews: 0.65, editLikes: 0.35 }, e => ageBucketOf(e.ageDays));

    return {
      version: "response-cohorts-v1",
      platformCapabilities,
      uneditedIncludedCount: baseEntries.filter(e => !e.hasEdit).length,
      baseBroadcastCohort: baseCohort,
      youtubeFullReplayCohort: replayCohort,
      youtubeSingleBroadcastEditCohort: editCohort,
      excludedNonPrimaryEdits
    };
  }

// <OPEN_TAIL_KERNEL:START>
function otSortedQuantile(sortedArr, q) {
  if (!sortedArr || !sortedArr.length) return 0;
  const pos = Math.max(0, Math.min(1, Number(q) || 0)) * (sortedArr.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sortedArr[lo];
  return sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * (pos - lo);
}

function otHasMeasuredLikes(likesMetric) {
  if (!likesMetric || typeof likesMetric !== 'object') return false;
  const mv = likesMetric.matureValue;
  if (mv !== null && mv !== undefined && mv !== '' && Number.isFinite(Number(mv)) && Number(mv) >= 0) return true;
  const v = likesMetric.value;
  if (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0) return true;
  return false;
}

function otIsStandaloneVideo(v) {
  return Boolean(v && (v.agentStandaloneLocked === true || v.matchStatus === 'standalone'));
}

function otComputeLogStats(values, { sigmaMin = 0.35, allowZero = false } = {}) {
  const valid = [];
  for (const raw of values || []) {
    if (raw === null || raw === undefined || raw === '') continue;
    const v = Number(raw);
    if (Number.isFinite(v) && (allowZero ? v >= 0 : v > 0)) valid.push(v);
  }
  if (!valid.length) return null;
  const logs = valid.map((v) => Math.log1p(v)).sort((a, b) => a - b);
  const medianLog = otSortedQuantile(logs, 0.5);
  const devs = logs.map((x) => Math.abs(x - medianLog)).sort((a, b) => a - b);
  const mad = otSortedQuantile(devs, 0.5);
  const iqrSigma = (otSortedQuantile(logs, 0.75) - otSortedQuantile(logs, 0.25)) / 1.349;
  const sigma = Math.max(mad * 1.4826, iqrSigma * 0.85, sigmaMin);
  return {
    count: logs.length,
    medianLog,
    medianValue: Math.expm1(medianLog),
    mad,
    sigma,
    minLog: logs[0],
    maxLog: logs[logs.length - 1],
  };
}

function otEvalLogZ(value, stats) {
  if (!stats || value === null || value === undefined || value === '') return null;
  const v = Number(value);
  if (!Number.isFinite(v) || v < 0) return null;
  return (Math.log1p(v) - stats.medianLog) / stats.sigma;
}

function otPiecewiseCalibrate(val, anchors) {
  const x = Number(val);
  if (!Number.isFinite(x) || !anchors?.length) return 0;
  if (x <= anchors[0][0]) return anchors[0][1];
  for (let i = 0; i < anchors.length - 1; i += 1) {
    const [x0, y0] = anchors[i];
    const [x1, y1] = anchors[i + 1];
    if (x <= x1) {
      if (x1 <= x0) return y1;
      return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
    }
  }
  return anchors[anchors.length - 1][1];
}

function otCalibrateOpenTail(val, anchors, { zTop = null, zMax = null, yTop = 96.5, yCap = 99.0 } = {}) {
  const x = Number(val);
  if (!Number.isFinite(x) || !anchors?.length) return 0;
  if (zTop != null && zMax != null && zMax > zTop && x > zTop) {
    const d = x - zTop;
    const span = Math.max(0.1, zMax - zTop);
    const tail = (yCap - yTop - 0.2) * Math.tanh(d / 1.6) + 0.2 * Math.min(1, d / span);
    return Math.min(yCap, yTop + tail);
  }
  return otPiecewiseCalibrate(x, anchors);
}

function otMatureVal(metric) {
  if (!metric || typeof metric !== 'object') return null;
  const mv = metric.matureValue;
  if (mv !== null && mv !== undefined && mv !== '' && Number.isFinite(Number(mv)) && Number(mv) >= 0) return Number(mv);
  const v = metric.value;
  if (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0) return Number(v);
  return null;
}

function otWilsonLowerBound(likes, views, z = 1.96) {
  if (!(views > 0) || !(likes > 0)) return 0;
  const p = Math.min(1, likes / views);
  const z2 = z * z;
  return Math.max(0, (p + z2 / (2 * views) - z * Math.sqrt((p * (1 - p) + z2 / (4 * views)) / views)) / (1 + z2 / views));
}

function otConcaveAnnualKeyBudget(editCount = 0, replayCount = 0, sp = {}) {
  const rawTarget = Number(sp?.targetAnnualKeyCount);
  const target = Number.isFinite(rawTarget) ? Math.min(80, Math.max(36, Math.round(rawTarget))) : 56;
  const ne = Math.max(0, Math.round(Number(editCount) || 0));
  const nr = Math.max(0, Math.round(Number(replayCount) || 0));
  const totalPlayable = ne + nr;
  const scale = target / 56;
  const fallbackRatio = Number.isFinite(Number(sp?.keyQuotaRatio)) ? Math.min(0.45, Math.max(0.15, Number(sp.keyQuotaRatio))) : 0.28;
  if (totalPlayable <= 0) {
    return { totalPlayable: 0, budget: 0, editCount: 0, replayCount: 0, editTarget: 0, replayTarget: 0, editKeyRatio: fallbackRatio, replayKeyRatio: fallbackRatio };
  }
  const minB = Math.round(18 * scale);
  const maxB = Math.min(80, Math.round(64 * scale));
  const rawB = Math.round(Math.min(maxB, Math.max(minB, scale * 3.85 * Math.pow(totalPlayable, 0.435))));
  const cap45 = Math.max(1, Math.round(totalPlayable * 0.45));
  const budget = Math.min(totalPlayable, cap45, rawB);
  let editTarget = 0;
  let replayTarget = 0;
  if (ne === 0) {
    replayTarget = budget;
  } else if (nr === 0) {
    editTarget = budget;
  } else {
    const we = Math.pow(ne, 0.65);
    const wr = Math.pow(nr, 0.65);
    const maxE = Math.max(1, Math.round(ne * 0.45));
    const maxR = Math.max(1, Math.round(nr * 0.45));
    editTarget = Math.min(ne, maxE, Math.max(1, Math.round((budget * we) / (we + wr))));
    replayTarget = Math.min(nr, maxR, Math.max(0, budget - editTarget));
    if (editTarget + replayTarget < budget) {
      editTarget = Math.min(ne, maxE, budget - replayTarget);
    }
  }
  const r4 = (v) => Math.round(v * 10000) / 10000;
  return {
    totalPlayable,
    budget: editTarget + replayTarget,
    editCount: ne,
    replayCount: nr,
    editTarget,
    replayTarget,
    editKeyRatio: ne > 0 ? r4(Math.min(0.45, Math.max(0.04, editTarget / ne))) : fallbackRatio,
    replayKeyRatio: nr > 0 ? r4(Math.min(0.45, Math.max(0.04, replayTarget / nr))) : fallbackRatio,
  };
}

function otScoreVideoOpenTailCohort(videos = [], {
  replayPoolCount = 0,
  scoringProfile = null,
  defaultMedRate = 0.012,
  hitAnchor = 60,
  keyAnchor = 80,
  megaAnchor = 86,
  useWeeklyDamping = true,
  useContextBonus = true,
} = {}) {
  const sp = scoringProfile || {};
  const allValid = (Array.isArray(videos) ? videos : []).filter((e) => e && e.playbackStatus !== 'withdrawn' && e.matchStatus !== 'held');
  const highlightList = allValid.filter((e) => !otIsStandaloneVideo(e));
  const standaloneList = allValid.filter((e) => otIsStandaloneVideo(e));

  const matViews = [];
  const matLikes = [];
  const likeRates = [];
  const readMeta = (e) => {
    const mvRaw = otMatureVal(e.metrics?.views);
    const isZeroViews = mvRaw === 0;
    const mv = mvRaw != null && mvRaw > 0 ? mvRaw : null;
    const hasLikes = otHasMeasuredLikes(e.metrics?.likes);
    const ml = hasLikes ? (otMatureVal(e.metrics?.likes) ?? 0) : null;
    const rvRaw = e.metrics?.views?.value;
    const rv = rvRaw != null && rvRaw !== '' && Number.isFinite(Number(rvRaw)) && Number(rvRaw) > 0 ? Number(rvRaw) : mv;
    const rlRaw = e.metrics?.likes?.value;
    const rl = hasLikes ? (rlRaw != null && rlRaw !== '' && Number.isFinite(Number(rlRaw)) && Number(rlRaw) >= 0 ? Number(rlRaw) : ml) : null;
    return { mv, ml, rv, rl, isZeroViews, hasLikes, adjRatio: null };
  };

  const itemMeta = new Map();
  for (const e of highlightList) {
    const m = readMeta(e);
    if (m.mv != null && m.mv > 0) matViews.push(m.mv);
    if (!m.isZeroViews && m.hasLikes && m.ml != null && m.ml >= 0) matLikes.push(m.ml);
    if (m.hasLikes && m.rv != null && m.rv > 0 && m.rl != null && m.rl >= 0) likeRates.push(m.rl / m.rv);
    itemMeta.set(e, m);
  }
  const viewStats = otComputeLogStats(matViews, { sigmaMin: 0.38, allowZero: false });
  const refViews = viewStats?.medianValue && viewStats.medianValue > 0 ? viewStats.medianValue : 200;
  likeRates.sort((a, b) => a - b);
  const medRate = likeRates.length >= 2 ? Math.max(0.002, otSortedQuantile(likeRates, 0.5)) : defaultMedRate;
  const priorLikes = Math.max(2, refViews * medRate * 0.25);
  const smoothedMatLikes = matLikes.map((ml) => ml + priorLikes);
  const likeStats = otComputeLogStats(smoothedMatLikes, { sigmaMin: 0.38, allowZero: true });
  const viewedCount = matViews.length;
  const measuredLikeCount = matLikes.length;
  let missingLikeCount = 0;
  for (const e of highlightList) {
    const m = itemMeta.get(e);
    if (m.mv != null && !m.hasLikes) missingLikeCount += 1;
  }
  const sparseLikeCohort = measuredLikeCount < 2
    || (missingLikeCount > 0 && (measuredLikeCount < 6 || (viewedCount > 0 && (measuredLikeCount / viewedCount) < 0.5)));
  const softFloorZ = (z, floor = -1.15, tail = 0.30) => (z < floor ? floor - tail * Math.tanh((floor - z) / 1.8) : z);
  const minRefFloor = Math.max(25, Math.round(refViews * 0.25));
  const bayesScale = Math.max(25, Math.round(refViews * 0.25));
  const wilsonScale = Math.max(12, Math.round(bayesScale * 0.5));

  const computeAdjRatio = (m) => {
    if (!m.hasLikes || !(m.rv > 0) || m.rl == null) return null;
    const expRate = Math.min(medRate * 1.45, Math.max(medRate * 0.55, medRate * Math.pow(refViews / Math.max(m.rv, minRefFloor), 0.25)));
    const bayes = (m.rl + bayesScale * expRate) / (m.rv + bayesScale);
    const wilson = otWilsonLowerBound(m.rl, m.rv + wilsonScale);
    return bayes * 0.65 + wilson * 0.35;
  };

  const adjRatios = [];
  for (const e of highlightList) {
    const m = itemMeta.get(e);
    m.adjRatio = computeAdjRatio(m);
    if (m.adjRatio != null) adjRatios.push(m.adjRatio);
  }
  const sortedRatios = [...adjRatios].sort((a, b) => a - b);
  const ratioMed = sortedRatios.length ? otSortedQuantile(sortedRatios, 0.5) : medRate;
  const ratioDevs = sortedRatios.map((r) => Math.abs(r - ratioMed)).sort((a, b) => a - b);
  const ratioSigma = Math.max((sortedRatios.length ? otSortedQuantile(ratioDevs, 0.5) : 0) * 1.4826, ratioMed * 0.25, 0.002);

  const evalRow = (e, m) => {
    if (m.isZeroViews) {
      const zZero = viewStats ? otEvalLogZ(0, viewStats) : null;
      return { edit: e, totalZ: zZero ?? -2.5, zView: zZero ?? 0, zLike: 0, zRatio: 0, hasSignal: false, isZeroViews: true };
    }
    const zView = m.mv != null ? otEvalLogZ(m.mv, viewStats) : null;
    const zLikeRaw = m.hasLikes && m.ml != null ? otEvalLogZ(m.ml + priorLikes, likeStats) : null;
    const zLike = zLikeRaw != null ? softFloorZ(zLikeRaw, -1.15, 0.30) : null;
    const zRatioRaw = m.adjRatio != null ? (m.adjRatio - ratioMed) / ratioSigma : null;
    const zRatio = zRatioRaw != null ? softFloorZ(zRatioRaw, -1.15, 0.30) : null;
    const isWeekly = useWeeklyDamping && /하이라이트|핫클립/.test(e.title || '');
    const contextZ = !useContextBonus
      ? 0
      : (isWeekly ? -0.22 : (((e.verifiedIntervals?.length || 0) > 0 || (e.topicActivityIds?.length || 0) > 0) ? 0.06 : 0));
    let coreZ = null;
    if (sparseLikeCohort && zView != null) {
      const posRatioLift = (m.hasLikes && zRatio != null && zRatio > 0) ? Math.min(0.20, 0.10 * zRatio) : 0;
      coreZ = zView + posRatioLift + contextZ;
    } else if (zView != null && zLike != null && zRatio != null) {
      const rawBlend = 0.58 * zView + 0.28 * zLike + 0.14 * zRatio;
      const floorZ = zView - 0.45;
      let baseZ = rawBlend >= floorZ
        ? rawBlend
        : (floorZ + 0.02 * (1 + Math.tanh((rawBlend - floorZ) / 0.8)));
      if (!isWeekly && zView >= 1.15) {
        const effZLike = Math.max(zLike, zView * 0.60);
        baseZ = Math.max(baseZ, 0.88 * zView + 0.12 * effZLike);
      }
      coreZ = baseZ + contextZ;
    } else if (zView != null) {
      coreZ = zView + contextZ;
    } else if (zLike != null && m.ml != null && m.ml > 0) {
      coreZ = zLike + contextZ;
    }
    return { edit: e, totalZ: coreZ ?? -2.5, zView: zView ?? 0, zLike: zLike ?? 0, zRatio: zRatio ?? 0, hasSignal: coreZ != null, isZeroViews: false };
  };

  const zEntries = [];
  for (const e of highlightList) {
    const m = itemMeta.get(e);
    const row = evalRow(e, m);
    m.row = row;
    if (row.hasSignal && !row.isZeroViews) zEntries.push(row);
  }

  const budget = otConcaveAnnualKeyBudget(highlightList.length, replayPoolCount, sp);
  const megaQ = Number.isFinite(Number(sp.megaQuotaRatio)) ? Math.min(0.18, Math.max(0.10, Number(sp.megaQuotaRatio))) : 0.14;
  const hitQ = Number.isFinite(Number(sp.hitQuotaRatio)) ? Math.min(0.44, Math.max(0.34, Number(sp.hitQuotaRatio))) : 0.40;
  const megaPlusHit = Math.min(0.58, Math.max(0.50, megaQ + hitQ));
  const keyQ = budget.editKeyRatio;
  const effMegaQ = Math.min(megaQ, Math.max(0.04, keyQ * 0.58));

  const results = new Map();
  const sortedZ = zEntries.map((r) => r.totalZ).sort((a, b) => a - b);
  const hasPositiveViewSample = Boolean(viewStats && matViews.length > 0 && sortedZ.length >= 1);
  let zeroFloorZ = null;
  let anchors = [[-2, 10], [-0.1, hitAnchor], [0.5, keyAnchor], [1.0, megaAnchor], [2.5, 99.0]];
  let zTop = null;
  let zMax = null;
  if (sortedZ.length >= 2) {
    const qHit = otSortedQuantile(sortedZ, 1 - megaPlusHit);
    const qKey = Math.max(qHit + 0.05, otSortedQuantile(sortedZ, 1 - keyQ));
    const qMega = Math.max(qKey + 0.05, otSortedQuantile(sortedZ, 1 - effMegaQ));
    zeroFloorZ = Math.min(sortedZ[0] - 0.25, qHit - 0.45);
    const rawZeroZ = viewStats ? (otEvalLogZ(0, viewStats) ?? zeroFloorZ) : zeroFloorZ;
    const effectiveZeroZ = Math.min(rawZeroZ, zeroFloorZ);
    const hasZeroRows = highlightList.some((e) => itemMeta.get(e).row.isZeroViews);
    const zMin = Math.min(sortedZ[0] - 0.1, qHit - 0.45, ...(hasZeroRows ? [effectiveZeroZ - 0.05] : []));
    zMax = Math.max(sortedZ[sortedZ.length - 1], qMega + 0.25);
    const extremeTop = zMax > qMega + 2.2;
    zTop = extremeTop ? (qMega + 2.2) : zMax;
    anchors = [[zMin, 10], [qHit, hitAnchor], [qKey, keyAnchor], [qMega, megaAnchor], [zTop, extremeTop ? 96.5 : 99.0]];
  } else if (sortedZ.length === 1) {
    const singleZ = sortedZ[0];
    zeroFloorZ = singleZ - 1.4;
    const rawZeroZ = viewStats ? (otEvalLogZ(0, viewStats) ?? zeroFloorZ) : zeroFloorZ;
    const effectiveZeroZ = Math.min(rawZeroZ, zeroFloorZ);
    const hasZeroRows = highlightList.some((e) => itemMeta.get(e).row.isZeroViews);
    const zMin = Math.min(singleZ - 1.5, ...(hasZeroRows ? [effectiveZeroZ - 0.05] : []));
    anchors = [[zMin, 10], [singleZ - 0.5, hitAnchor], [singleZ - 0.05, keyAnchor], [singleZ + 0.3, megaAnchor], [singleZ + 1.0, 99.0]];
  }
  const hasCohortSignal = sortedZ.length >= 1 && Boolean(viewStats || likeStats);
  for (const e of highlightList) {
    const row = itemMeta.get(e).row;
    if (row.isZeroViews) {
      if (hasPositiveViewSample && zeroFloorZ != null) {
        row.totalZ = Math.min(row.zView, zeroFloorZ);
        row.hasSignal = true;
      } else {
        row.hasSignal = false;
      }
    }
    const itemHasSignal = Boolean(row.hasSignal && hasCohortSignal);
    const score = itemHasSignal
      ? Math.round(otCalibrateOpenTail(row.totalZ, anchors, { zTop, zMax, yTop: 96.5, yCap: 99.0 }) * 10) / 10
      : 10;
    const entry = {
      score,
      hasSignal: itemHasSignal,
      totalZ: Math.round(row.totalZ * 1000) / 1000,
      zView: Math.round(row.zView * 1000) / 1000,
      zLike: Math.round(row.zLike * 1000) / 1000,
      zRatio: Math.round(row.zRatio * 1000) / 1000,
      hitAnchor,
      keyAnchor,
      megaAnchor,
      budget,
    };
    results.set(e, entry);
    if (e.videoId) results.set(e.videoId, entry);
  }
  // Standalone covers/MVs receive display-only scores capped below keyAnchor so they never cannibalize broadcast highlights.
  for (const e of standaloneList) {
    const m = readMeta(e);
    m.adjRatio = computeAdjRatio(m);
    const row = evalRow(e, m);
    if (row.isZeroViews) {
      if (hasPositiveViewSample && zeroFloorZ != null) {
        row.totalZ = Math.min(row.zView, zeroFloorZ);
        row.hasSignal = true;
      } else {
        row.hasSignal = false;
      }
    }
    const itemHasSignal = Boolean(row.hasSignal && hasCohortSignal);
    const rawScore = itemHasSignal
      ? Math.round(otCalibrateOpenTail(row.totalZ, anchors, { zTop, zMax, yTop: 96.5, yCap: 99.0 }) * 10) / 10
      : 10;
    const entry = {
      score: Math.min(75, rawScore),
      hasSignal: itemHasSignal,
      isStandalone: true,
      totalZ: Math.round(row.totalZ * 1000) / 1000,
      zView: Math.round(row.zView * 1000) / 1000,
      zLike: Math.round(row.zLike * 1000) / 1000,
      zRatio: Math.round(row.zRatio * 1000) / 1000,
      hitAnchor,
      keyAnchor,
      megaAnchor,
      budget,
    };
    results.set(e, entry);
    if (e.videoId) results.set(e.videoId, entry);
  }
  return { results, viewStats, likeStats, budget, anchors };
}

function scoreEditOpenTailCohort(edits = [], { replayPoolCount = 0, scoringProfile = null } = {}) {
  const list = (Array.isArray(edits) ? edits : []).filter((e) => e && e.videoKind !== 'youtube_short' && !e.isShort);
  return otScoreVideoOpenTailCohort(list, {
    replayPoolCount,
    scoringProfile,
    defaultMedRate: 0.012,
    hitAnchor: 60,
    keyAnchor: 80,
    megaAnchor: 86,
    useWeeklyDamping: true,
    useContextBonus: true,
  });
}

function scoreShortOpenTailCohort(shorts = [], { scoringProfile = null } = {}) {
  const list = Array.isArray(shorts) ? shorts : [];
  return otScoreVideoOpenTailCohort(list, {
    replayPoolCount: 0,
    scoringProfile,
    defaultMedRate: 0.024,
    hitAnchor: 68,
    keyAnchor: 78,
    megaAnchor: 85,
    useWeeklyDamping: false,
    useContextBonus: false,
  });
}

function otExtractBroadcastReplayMetrics(b) {
  const readMf = (metric) => {
    const raw = metric?.maturityFactor;
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const chzMetrics = [b?.metrics?.chzzkVodViews, b?.metrics?.vodViews]
    .filter((m) => {
      const mv = otMatureVal(m);
      return mv != null && mv >= 0;
    });
  const chzVals = chzMetrics.map((m) => otMatureVal(m));
  const chzzkMatureViews = chzVals.length ? Math.max(...chzVals) : null;
  const chzMfs = chzMetrics.map(readMf).filter((v) => v != null);
  const chzzkMaturityFactor = chzMfs.length ? Math.max(...chzMfs) : null;
  const chzRawVals = [b?.metrics?.vodViews?.value, b?.metrics?.chzzkVodViews?.value]
    .filter((v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0)
    .map(Number);
  const chzzkRawViews = chzRawVals.length ? Math.max(...chzRawVals) : null;

  let ytReplayMatureViews = null;
  let ytReplayMaturityFactor = null;
  const eligibleYtReplays = (b?.links?.youtubeReplays || [])
    .filter((r) => r && r.matchStatus !== 'held' && r.relationScope !== 'same_day_shared' && r.relationScope !== 'combined_day_broadcast' && r.attribution !== 'same-day-unattributed');
  for (const r of eligibleYtReplays) {
    const mv = otMatureVal(r.metrics?.views);
    if (mv == null || mv < 0) continue;
    const splitDiv = Array.isArray(r.broadcastDates) && r.broadcastDates.length > 1 ? r.broadcastDates.length : 1;
    const adj = mv / splitDiv;
    if (ytReplayMatureViews == null || adj > ytReplayMatureViews) {
      ytReplayMatureViews = adj;
      ytReplayMaturityFactor = readMf(r.metrics?.views);
    }
  }
  const ytRawVals = eligibleYtReplays
    .map((r) => r.metrics?.views?.value)
    .filter((v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0)
    .map(Number);
  const ytReplayRawViews = ytRawVals.length ? Math.max(...ytRawVals) : null;
  let vodMaturityFactor = null;
  if (chzzkMatureViews != null && ytReplayMatureViews != null) {
    vodMaturityFactor = (chzzkMaturityFactor == null || ytReplayMaturityFactor == null)
      ? null
      : Math.max(chzzkMaturityFactor, ytReplayMaturityFactor);
  } else if (chzzkMatureViews != null) {
    vodMaturityFactor = chzzkMaturityFactor;
  } else if (ytReplayMatureViews != null) {
    vodMaturityFactor = ytReplayMaturityFactor;
  }
  const peak = Math.max(0, Number(b?.metrics?.peakViewers?.value) || 0, Number(b?.metrics?.concurrentPeak?.value) || 0);
  return {
    chzzkMatureViews,
    chzzkRawViews,
    chzzkMaturityFactor,
    ytReplayMatureViews,
    ytReplayRawViews,
    ytReplayMaturityFactor,
    vodMaturityFactor,
    peakViewers: peak > 0 ? peak : null,
  };
}

function scoreBroadcastOpenTailCohort(broadcasts = [], { editResults = null, shortResults = null, totalEditCount = 0, scoringProfile = null } = {}) {
  const sp = scoringProfile || {};
  const list = Array.isArray(broadcasts) ? broadcasts : [];
  const isPlayable = (b) => Boolean(
    (b?.links?.vod?.matchStatus === 'verified' && b?.links?.vod?.playbackStatus !== 'restricted')
    || (b?.links?.youtubeReplays || []).some((r) => r && r.matchStatus !== 'held'),
  );
  const hasPlayableLinkedHighlight = (b) => Boolean(
    (b?.links?.edits || []).some((e) => e && !otIsStandaloneVideo(e) && e.matchStatus !== 'held' && e.playbackStatus !== 'restricted' && e.playbackStatus !== 'withdrawn')
    || b?._hasPlayableLinkedShort
    || (b?._linkedShorts || []).some((sh) => sh && !otIsStandaloneVideo(sh) && sh.matchStatus !== 'held' && sh.playbackStatus !== 'restricted' && sh.playbackStatus !== 'withdrawn'),
  );
  const sigs = new Map();
  const chzzkMats = [];
  const ytMats = [];
  const peaks = [];
  const playableItems = [];
  const anySignalItems = [];
  for (const b of list) {
    if (!b) continue;
    const s = otExtractBroadcastReplayMetrics(b);
    sigs.set(b, s);
    const hasAny = s.chzzkMatureViews != null || s.ytReplayMatureViews != null || s.peakViewers != null;
    if (hasAny) anySignalItems.push(b);
    if (isPlayable(b) && hasAny) playableItems.push(b);
  }
  const statPool = playableItems.length >= 2 ? playableItems : anySignalItems;
  for (const b of statPool) {
    const s = sigs.get(b);
    if (s.chzzkMatureViews != null) chzzkMats.push(s.chzzkMatureViews);
    if (s.ytReplayMatureViews != null) ytMats.push(s.ytReplayMatureViews);
    if (s.peakViewers != null) peaks.push(s.peakViewers);
  }
  const chzzkPosMats = chzzkMats.filter((v) => v > 0);
  const ytPosMats = ytMats.filter((v) => v > 0);
  const chzzkRawStats = chzzkPosMats.length >= 2
    ? otComputeLogStats(chzzkPosMats, { sigmaMin: 0.35 })
    : (chzzkMats.length >= 2 ? otComputeLogStats(chzzkMats, { sigmaMin: 0.55, allowZero: true }) : null);
  const ytRawStats = ytPosMats.length >= 2
    ? otComputeLogStats(ytPosMats, { sigmaMin: 0.55 })
    : (ytMats.length >= 2 ? otComputeLogStats(ytMats, { sigmaMin: 0.55, allowZero: true }) : null);
  const pooledPosMats = [...chzzkPosMats, ...ytPosMats];
  const pooledVodStats = pooledPosMats.length >= 2
    ? otComputeLogStats(pooledPosMats, { sigmaMin: 0.35 })
    : otComputeLogStats([...chzzkMats, ...ytMats], { sigmaMin: 0.55, allowZero: true });
  const shrinkVodStats = (stats, minSigma = 0.35) => {
    if (!stats) return null;
    if (stats.count >= 6 || !pooledVodStats) {
      return { ...stats, sigma: Math.max(minSigma, stats.sigma) };
    }
    const w = Math.max(0, (stats.count - 1) / 5);
    // Keep each platform's own median once it has >= 2 observations so higher Chzzk VOD views
    // do not crush small-sample (2..5) YouTube replay cohorts on >60d expired windows,
    // while shrinking only small-sample dispersion toward pooledVodStats.sigma.
    const medianLog = stats.count >= 2
      ? stats.medianLog
      : (w * stats.medianLog + (1 - w) * pooledVodStats.medianLog);
    const sigma = Math.max(minSigma, w * stats.sigma + (1 - w) * pooledVodStats.sigma);
    return { ...stats, medianLog, medianValue: Math.expm1(medianLog), sigma };
  };
  const chzzkStats = shrinkVodStats(chzzkRawStats, 0.35);
  const ytStats = shrinkVodStats(ytRawStats, 0.55);
  const liveStats = otComputeLogStats(peaks, { sigmaMin: 0.30 });
  const otDampNegativeVodZ = (z) => (z == null ? null : (z < -1.6 ? -1.6 - 0.55 * Math.log1p(-1.6 - z) : z));

  const isVodMature = (s) =>
    (s.vodMaturityFactor == null || s.vodMaturityFactor >= 0.65)
    && (s.chzzkMaturityFactor == null || s.chzzkMaturityFactor >= 0.65);

  const chzConvRatios = [];
  for (const b of playableItems) {
    const s = sigs.get(b);
    if (isVodMature(s) && s.chzzkMatureViews > 0 && s.peakViewers > 0) chzConvRatios.push(s.chzzkMatureViews / s.peakViewers);
  }
  chzConvRatios.sort((a, b) => a - b);
  const medConvChzzk = chzConvRatios.length >= 4 ? otSortedQuantile(chzConvRatios, 0.5) : null;

  const normalizeTokText = (txt) => String(txt || '').toLowerCase().replace(/\s+/g, '');

  const rows = [];
  const playableZ = [];
  const fallbackZ = [];
  let eligiblePoolCount = 0;
  for (const b of list) {
    if (!b) continue;
    const s = sigs.get(b);
    const zChz = otDampNegativeVodZ(otEvalLogZ(s.chzzkMatureViews, chzzkStats));
    const zYt = otDampNegativeVodZ(otEvalLogZ(s.ytReplayMatureViews, ytStats));
    const zVodRaw = (zChz != null && zYt != null)
      ? Math.max(zChz, zYt - 0.12) + 0.10 * Math.max(0, Math.min(zChz, zYt))
      : (zChz ?? zYt);
    const zLiveRaw = otEvalLogZ(s.peakViewers, liveStats);

    // Evaluate linked edits & shorts (excluding standalone covers/MVs) & partial multi-game segment damping
    const bCats = (Array.isArray(b.categories) ? b.categories : []).filter((c) => c && c !== 'talk' && c !== '소통' && c !== '종합 게임');
    const bSegCats = new Set((Array.isArray(b.contentSegments) ? b.contentSegments : []).map((sg) => sg?.category).filter((c) => c && c !== 'talk' && c !== '소통'));
    const bChgCats = new Set((Array.isArray(b.contentChanges) ? b.contentChanges : []).map((ch) => ch?.category).filter((c) => c && c !== 'talk' && c !== '소통'));
    const isMultiSegment = bCats.length >= 2 || bSegCats.size >= 2 || bChgCats.size >= 2;
    const normTitle = normalizeTokText(b.displayTitle || b.title || '');

    const isWatchparty = Boolean(b.isWatchparty);
    let bestEditZ = -Infinity;
    let bestDirectSingleEditZ = -Infinity;
    let bestBreakoutOriginalEditZ = -Infinity;
    let bestEditWeightedLift = 0;
    let hasPopularDirectEdit = false;
    for (const e of b.links?.edits || []) {
      if (!e || otIsStandaloneVideo(e) || e.matchStatus === 'held' || /하이라이트|핫클립/.test(e.title || '')) continue;
      const editInfo = editResults ? (editResults.get(e) || editResults.get(e.videoId)) : null;
      const zEdit = Number.isFinite(editInfo?.zView)
        ? editInfo.zView
        : (Number.isFinite(editInfo?.totalZ)
          ? editInfo.totalZ
          : (Number.isFinite(e.editRecommendationScore) ? (e.editRecommendationScore - 55) / 22 : -1));
      if (zEdit > bestEditZ) bestEditZ = zEdit;
      const isDirectAttr = e.attribution === 'single-broadcast-verified' || e.attributionTier === 'single_broadcast_primary';
      if (isDirectAttr && zEdit > bestDirectSingleEditZ) bestDirectSingleEditZ = zEdit;
      if ((isDirectAttr || e.attribution === 'same-day-unattributed') && zEdit > bestBreakoutOriginalEditZ) {
        bestBreakoutOriginalEditZ = zEdit;
      }
      if (isDirectAttr && zEdit >= 0.0) hasPopularDirectEdit = true;
      const attrW = isDirectAttr ? 1.0 : (e.attribution === 'same-day-unattributed' ? 0.65 : 0.40);
      let segDamp = 1.0;
      if (isMultiSegment) {
        const ivDur = (e.verifiedIntervals || [])
          .filter((iv) => !iv.broadcastId || iv.broadcastId === b.id)
          .reduce((acc, iv) => acc + Math.max(0, (Number(iv.sourceEnd) || 0) - (Number(iv.sourceStart) || 0)), 0);
        const lowCoverage = Number(b.durationSeconds) >= 3600 && ivDur > 0 && (ivDur / Number(b.durationSeconds)) < 0.45;
        const eCats = (Array.isArray(e.categories) ? e.categories : []).filter((c) => c && c !== 'talk' && c !== '소통' && c !== '종합 게임');
        const primaryCat = bCats[0] || '';
        const secondaryCatOnly = eCats.length > 0 && primaryCat && !eCats.includes(primaryCat) && !normTitle.includes(normalizeTokText(eCats[0]));
        if (lowCoverage || secondaryCatOnly) segDamp = 0.4;
      }
      if (zEdit > 0.35) {
        const lift = Math.min(0.28, (zEdit - 0.35) * 0.12) * attrW * segDamp;
        if (lift > bestEditWeightedLift) bestEditWeightedLift = lift;
      }
    }
    for (const sh of b._linkedShorts || []) {
      if (!sh || otIsStandaloneVideo(sh) || sh.matchStatus === 'held' || sh.playbackStatus === 'withdrawn') continue;
      const shInfo = (shortResults ? (shortResults.get(sh) || shortResults.get(sh.videoId)) : null)
        || (editResults ? (editResults.get(sh) || editResults.get(sh.videoId)) : null);
      const zShort = Number.isFinite(shInfo?.zView)
        ? shInfo.zView
        : (Number.isFinite(shInfo?.totalZ)
          ? shInfo.totalZ
          : (Number.isFinite(sh.shortRecommendationScore) ? (sh.shortRecommendationScore - 55) / 22 : (Number.isFinite(sh.editRecommendationScore) ? (sh.editRecommendationScore - 55) / 22 : -0.5)));
      if (zShort > bestEditZ) bestEditZ = zShort;
      if (zShort > 0.35) {
        const lift = Math.min(0.22, (zShort - 0.35) * 0.10) * 0.85;
        if (lift > bestEditWeightedLift) bestEditWeightedLift = lift;
      }
    }

    const isBreakoutMixedOriginal = isWatchparty && isMultiSegment && bestBreakoutOriginalEditZ >= 0.85;
    const isWatchpartyDamped = isWatchparty && !isBreakoutMixedOriginal && bestDirectSingleEditZ < 0.90;

    // Data-driven retention damping on zLive; all watchparties ignore external match peak boosts.
    // Only apply retention damping against mature VODs (maturityFactor >= 0.65 or legacy null).
    let zLiveEff = isWatchparty ? ((zLiveRaw != null && zLiveRaw < 0) ? zLiveRaw : null) : zLiveRaw;
    let isLowRetention = false;
    if (!isWatchparty && isVodMature(s) && zLiveRaw != null && medConvChzzk != null && s.chzzkMatureViews > 0 && s.peakViewers > 0) {
      const relConv = (s.chzzkMatureViews / s.peakViewers) / medConvChzzk;
      if (!hasPopularDirectEdit && relConv < 0.42) {
        const rho = Math.min(1.0, Math.max(0.18, (relConv - 0.12) / (0.42 - 0.12)));
        zLiveEff = zLiveRaw > 0 ? zLiveRaw * rho : zLiveRaw;
        if (relConv < 0.25 && zVodRaw != null && zVodRaw < -0.1) isLowRetention = true;
      }
    }
    // For freshly ended immature VODs (maturityFactor < 0.65), blend zVodRaw toward a conservative
    // live-peak expectation so early post-stream VOD lag does not crush high-peak broadcasts.
    let zVod = zVodRaw;
    if (
      !isWatchparty
      && zVodRaw != null
      && s.vodMaturityFactor != null
      && s.vodMaturityFactor < 0.65
      && zLiveEff != null
      && zVodRaw < zLiveEff
    ) {
      const zLiveExp = Math.min(zLiveEff * 0.75, 0.85);
      if (zVodRaw < zLiveExp) {
        const wMat = Math.min(1, Math.max(0.15, s.vodMaturityFactor / 0.65));
        zVod = wMat * zVodRaw + (1 - wMat) * zLiveExp;
      }
    }

    const playable = isPlayable(b);
    const hasHighlight = hasPlayableLinkedHighlight(b);
    const isLandmarkLead = Boolean(!isWatchparty && (b.isLandmark || (Number.isFinite(b._arcRank) && b._arcRank <= 2)));

    // Primary axis = Replay Log-Z (zVod). On Chzzk-only channels with expired 60d VODs,
    // allow historical broadcasts with linked playable highlights or major arc landmarks
    // to qualify using highlight reaction / live peak / landmark evidence.
    let zCore = null;
    let isNoSignalPlayableFallback = false;
    const hasPositiveVodView = (s.chzzkMatureViews != null && s.chzzkMatureViews > 0)
      || (s.ytReplayMatureViews != null && s.ytReplayMatureViews > 0);
    const hasMeasuredZeroVod = (s.chzzkMatureViews === 0 || s.ytReplayMatureViews === 0) && !hasPositiveVodView;
    const isZeroViewOnly = hasMeasuredZeroVod && zLiveEff == null && bestEditWeightedLift === 0;
    if (zVod != null) {
      zCore = zVod;
    } else if (!playable && (hasHighlight || isLandmarkLead)) {
      if (bestEditZ > -Infinity) {
        const editProxyZ = Math.max(-0.45, Math.min(2.4, bestEditZ * 0.78));
        zCore = zLiveEff != null ? (0.68 * editProxyZ + 0.32 * zLiveEff) : editProxyZ;
      } else if (zLiveEff != null) {
        zCore = zLiveEff;
      } else {
        zCore = (b.isLandmark || b._arcRank === 1) ? 0.40 : 0.22;
      }
    } else if (zLiveEff != null || bestEditWeightedLift > 0) {
      zCore = zLiveEff != null && zLiveEff < 0 ? Math.max(-0.45, 0.35 * zLiveEff) : 0;
    } else if (playable) {
      // Never promote unmeasured or 0-view playable VODs to median (zCore=0 -> ~88pt isKey).
      // Keep strict monotonicity: unmeasured null < measured 0 < measured 1 < measured 40.
      isNoSignalPlayableFallback = true;
      const refVodStats = chzzkStats || ytStats || pooledVodStats;
      if (hasMeasuredZeroVod) {
        zCore = refVodStats ? otDampNegativeVodZ(otEvalLogZ(0, refVodStats)) : -1.95;
      } else if (hasPositiveVodView) {
        const posMax = Math.max(s.chzzkMatureViews || 0, s.ytReplayMatureViews || 0);
        zCore = -0.35 + 0.08 * Math.min(8, Math.log1p(posMax));
      } else {
        zCore = refVodStats ? (otDampNegativeVodZ(otEvalLogZ(0, refVodStats)) - 0.15) : -2.15;
      }
    }
    if (isWatchpartyDamped && zCore != null) {
      zCore -= 1.05;
    }

    const isSpectatingRole = typeof b.role === 'string' && /^(?:spectating|.*(?:입중계|같이\s*보기|관전|응원방).*)$/i.test(b.role.trim());
    const hasCuratedRole = Boolean(
      !isSpectatingRole && (
        b.curationSource === 'hybrid' || b.curationSource === 'manager' || b.curationSource === 'llm_blind'
        || Number(b?.scoreSnapshot?.tier1MomentScore) >= 40
        || (typeof b.role === 'string' && b.role.trim() && b.role !== '일반 방송')
      ),
    );
    const livePeakBoostZ = (!isWatchparty && zLiveEff != null && zLiveEff > 0)
      ? Math.min(0.42, 0.28 * zLiveEff)
      : 0;
    const landmarkArcLift = (zCore != null && zCore >= -0.25 && !isLowRetention && !isWatchpartyDamped)
      ? (
        (b.isLandmark && (b._arcRank === 1 || hasCuratedRole))
          ? 0.16
          : (b.isLandmark || b._arcRank === 1)
            ? 0.12
            : (b._arcRank === 2 ? 0.06 : 0)
      )
      : 0;
    const bonusZ = (zCore != null && !isWatchpartyDamped)
      ? Math.min(0.55, livePeakBoostZ + bestEditWeightedLift + landmarkArcLift)
      : 0;
    const totalZ = zCore != null ? (zCore + bonusZ) : null;
    const eligibleForPool = playable || hasHighlight || isLandmarkLead;
    if (eligibleForPool) eligiblePoolCount += 1;
    const excludeFromQuantiles = isNoSignalPlayableFallback || isZeroViewOnly;
    const row = {
      b,
      hasSignal: totalZ != null,
      zVod,
      zLiveRaw,
      zLiveEff,
      zCore,
      bonusZ,
      totalZ: totalZ ?? -3.0,
      isLowRetention,
      isWatchparty,
      isWatchpartyDamped,
      eligibleForPool,
      isNoSignalPlayableFallback,
      isZeroViewOnly,
    };
    rows.push(row);
    if ((eligibleForPool || statPool.length < 6) && totalZ != null) {
      if (excludeFromQuantiles) fallbackZ.push(totalZ);
      else playableZ.push(totalZ);
    }
  }

  const budget = otConcaveAnnualKeyBudget(totalEditCount, eligiblePoolCount || playableItems.length || statPool.length, sp);
  const megaQ = Number.isFinite(Number(sp.megaQuotaRatio)) ? Math.min(0.18, Math.max(0.10, Number(sp.megaQuotaRatio))) : 0.14;
  const hitQ = Number.isFinite(Number(sp.hitQuotaRatio)) ? Math.min(0.44, Math.max(0.34, Number(sp.hitQuotaRatio))) : 0.40;
  const megaPlusHit = Math.min(0.58, Math.max(0.50, megaQ + hitQ));
  const keyQ = budget.replayKeyRatio;
  const effMegaQ = Math.min(megaQ, Math.max(0.04, keyQ * 0.58));

  const sortedZ = (playableZ.length >= 2 ? [...playableZ] : [...playableZ, ...fallbackZ]).sort((a, b) => a - b);
  const allMinZ = [...playableZ, ...fallbackZ].reduce((m, z) => Math.min(m, z), Infinity);
  let anchors = [[-2.4, 10], [-0.7, 50], [-0.15, 76], [0.55, 88], [1.1, 94], [2.8, 99.0]];
  let zTop = null;
  let zMax = null;
  if (sortedZ.length >= 2) {
    const q25 = otSortedQuantile(sortedZ, 0.25);
    const qHit = Math.max(q25 + 0.04, otSortedQuantile(sortedZ, 1 - megaPlusHit));
    const qKey = Math.max(qHit + 0.04, otSortedQuantile(sortedZ, 1 - keyQ));
    const qMega = Math.max(qKey + 0.04, otSortedQuantile(sortedZ, 1 - effMegaQ));
    const zMin = Math.min(sortedZ[0] - 0.1, Number.isFinite(allMinZ) ? allMinZ - 0.1 : sortedZ[0] - 0.1, q25 - 0.35);
    zMax = Math.max(sortedZ[sortedZ.length - 1], qMega + 0.25);
    const extremeTop = zMax > qMega + 2.2;
    zTop = extremeTop ? (qMega + 2.2) : zMax;
    anchors = [[zMin, 10], [q25, 50], [qHit, 76], [qKey, 88], [qMega, 94], [zTop, extremeTop ? 96.5 : 99.0]];
  }

  const results = new Map();
  for (const r of rows) {
    const cal = r.hasSignal
      ? Math.round(otCalibrateOpenTail(r.totalZ, anchors, { zTop, zMax, yTop: 96.5, yCap: 99.0 }) * 10) / 10
      : 0;
    const score = r.isLowRetention ? Math.min(48, cal) : cal;
    results.set(r.b, {
      score,
      hasSignal: r.hasSignal,
      totalZ: Math.round(r.totalZ * 1000) / 1000,
      zVod: r.zVod != null ? Math.round(r.zVod * 1000) / 1000 : null,
      zLive: r.zLiveEff != null ? Math.round(r.zLiveEff * 1000) / 1000 : null,
      zCore: r.zCore != null ? Math.round(r.zCore * 1000) / 1000 : null,
      bonusZ: Math.round(r.bonusZ * 1000) / 1000,
      isLowRetention: r.isLowRetention,
      isWatchparty: r.isWatchparty,
      isWatchpartyDamped: r.isWatchpartyDamped,
      hitAnchor: 76,
      keyAnchor: 88,
      megaAnchor: 94,
    });
  }
  return { results, chzzkStats, ytStats, liveStats, budget, anchors };
}
// <OPEN_TAIL_KERNEL:END>

  const openTail = {
    otSortedQuantile,
    otHasMeasuredLikes,
    otIsStandaloneVideo,
    otComputeLogStats,
    otEvalLogZ,
    otPiecewiseCalibrate,
    otCalibrateOpenTail,
    otMatureVal,
    otWilsonLowerBound,
    otConcaveAnnualKeyBudget,
    otScoreVideoOpenTailCohort,
    scoreEditOpenTailCohort,
    scoreShortOpenTailCohort,
    otExtractBroadcastReplayMetrics,
    scoreBroadcastOpenTailCohort
  };

  return {
    evaluate, discover, evaluateCohorts, platformCapabilities, symlog, coverageGaps, ageBucketOf, openTail,
    version, v3Version, sixKeys, weights, extendedWeights, minimum, normalizationVersion, sourceFingerprint, canonical, sha256
  };
});
