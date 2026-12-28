/**
 * Shared Adaptive Maturity Scoring & Channel Distribution Diagnostics
 *
 * Pure ESM module used identically by:
 * - ttaem.com Worker (`tools/ttaem-schedule/src/period-api.mjs`)
 * - CVA-Dayline local server, quant curations, and static export
 *
 * Strictly neutral (zero streamer-specific constants or brand bleed).
 * Preserves YouTube API vs CHZZK platform score separation.
 */

export const DEFAULT_SCORING_PROFILE = Object.freeze({
  version: 1,
  tauHours: 12,
  shortTauHours: 12,
  vodTauHours: 24,
  tMinHours: 6,
  refHours: 192,
  maxMaturityCap: 1.0,
  priorK: 0.15,
  vodPriorK: 0.35,
  maxBoostRatio: 1.32,
  tailWeight: 0.35,
  keyQuotaRatio: 0.28,
  megaQuotaRatio: 0.14,
  hitQuotaRatio: 0.40,
  targetAnnualKeyCount: 56,
  durationVsViewWeight: 0.3,
  madFloor: 0.25,
  rationale: '',
  source: 'default',
  updatedAt: null,
});

export const SCORING_PROFILE_BOUNDS = Object.freeze({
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
  targetAnnualKeyCount: [36, 80],
  durationVsViewWeight: [0.1, 0.6],
  madFloor: [0.15, 0.6],
});

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

export function roundMetric(value, decimals = 2) {
  if (!Number.isFinite(Number(value))) return null;
  const factor = 10 ** decimals;
  return Math.round(Number(value) * factor) / factor;
}

export function normalizeScoringProfile(raw = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    version: 1,
    tauHours: roundMetric(
      clampNumber(src.tauHours, ...SCORING_PROFILE_BOUNDS.tauHours, DEFAULT_SCORING_PROFILE.tauHours),
      2,
    ),
    shortTauHours: roundMetric(
      clampNumber(
        src.shortTauHours,
        ...SCORING_PROFILE_BOUNDS.shortTauHours,
        DEFAULT_SCORING_PROFILE.shortTauHours,
      ),
      2,
    ),
    vodTauHours: roundMetric(
      clampNumber(src.vodTauHours, ...SCORING_PROFILE_BOUNDS.vodTauHours, DEFAULT_SCORING_PROFILE.vodTauHours),
      2,
    ),
    tMinHours: roundMetric(
      clampNumber(src.tMinHours, ...SCORING_PROFILE_BOUNDS.tMinHours, DEFAULT_SCORING_PROFILE.tMinHours),
      2,
    ),
    refHours: roundMetric(
      clampNumber(src.refHours, ...SCORING_PROFILE_BOUNDS.refHours, DEFAULT_SCORING_PROFILE.refHours),
      2,
    ),
    maxMaturityCap: roundMetric(
      clampNumber(
        src.maxMaturityCap,
        ...SCORING_PROFILE_BOUNDS.maxMaturityCap,
        DEFAULT_SCORING_PROFILE.maxMaturityCap,
      ),
      3,
    ),
    priorK: roundMetric(
      clampNumber(src.priorK, ...SCORING_PROFILE_BOUNDS.priorK, DEFAULT_SCORING_PROFILE.priorK),
      3,
    ),
    vodPriorK: roundMetric(
      clampNumber(src.vodPriorK, ...SCORING_PROFILE_BOUNDS.vodPriorK, DEFAULT_SCORING_PROFILE.vodPriorK),
      3,
    ),
    maxBoostRatio: roundMetric(
      clampNumber(src.maxBoostRatio, ...SCORING_PROFILE_BOUNDS.maxBoostRatio, DEFAULT_SCORING_PROFILE.maxBoostRatio),
      2,
    ),
    tailWeight: roundMetric(
      clampNumber(src.tailWeight, ...SCORING_PROFILE_BOUNDS.tailWeight, DEFAULT_SCORING_PROFILE.tailWeight),
      3,
    ),
    keyQuotaRatio: roundMetric(
      clampNumber(
        src.keyQuotaRatio,
        ...SCORING_PROFILE_BOUNDS.keyQuotaRatio,
        DEFAULT_SCORING_PROFILE.keyQuotaRatio,
      ),
      3,
    ),
    ...(() => {
      const megaQuotaRatio = roundMetric(
        clampNumber(src.megaQuotaRatio, ...SCORING_PROFILE_BOUNDS.megaQuotaRatio, DEFAULT_SCORING_PROFILE.megaQuotaRatio),
        3,
      );
      const rawHit = clampNumber(src.hitQuotaRatio, ...SCORING_PROFILE_BOUNDS.hitQuotaRatio, DEFAULT_SCORING_PROFILE.hitQuotaRatio);
      const minHit = Math.max(SCORING_PROFILE_BOUNDS.hitQuotaRatio[0], 0.50 - megaQuotaRatio);
      const maxHit = Math.min(SCORING_PROFILE_BOUNDS.hitQuotaRatio[1], 0.58 - megaQuotaRatio);
      const hitQuotaRatio = roundMetric(Math.min(maxHit, Math.max(minHit, rawHit)), 3);
      return { megaQuotaRatio, hitQuotaRatio };
    })(),
    durationVsViewWeight: roundMetric(
      clampNumber(
        src.durationVsViewWeight,
        ...SCORING_PROFILE_BOUNDS.durationVsViewWeight,
        DEFAULT_SCORING_PROFILE.durationVsViewWeight,
      ),
      3,
    ),
    targetAnnualKeyCount: Math.round(
      clampNumber(
        src.targetAnnualKeyCount,
        ...SCORING_PROFILE_BOUNDS.targetAnnualKeyCount,
        DEFAULT_SCORING_PROFILE.targetAnnualKeyCount,
      ),
    ),
    madFloor: roundMetric(
      clampNumber(src.madFloor, ...SCORING_PROFILE_BOUNDS.madFloor, DEFAULT_SCORING_PROFILE.madFloor),
      3,
    ),
    rationale: typeof src.rationale === 'string' ? src.rationale.trim().slice(0, 600) : '',
    source: typeof src.source === 'string' && src.source.trim() ? src.source.trim().slice(0, 64) : 'default',
    updatedAt: typeof src.updatedAt === 'string' && src.updatedAt.trim() ? src.updatedAt.trim() : null,
  };
}

function parseTimestampMs(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const str = String(raw).trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const parsedDate = Date.parse(`${str}T00:00:00+09:00`);
    return Number.isFinite(parsedDate) ? parsedDate : null;
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Computes elapsed hours between publication timestamp/date and observation timestamp (or nowMs).
 * Returns null if no publication timestamp/date is available.
 */
export function elapsedHoursAtObservation({
  publishedAt = null,
  publishedOn = null,
  publishedDate = null,
  broadcastStartAt = null,
  observedAt = null,
  nowMs = Date.now(),
} = {}) {
  const pubMs =
    parseTimestampMs(publishedAt) ??
    parseTimestampMs(broadcastStartAt) ??
    parseTimestampMs(publishedOn) ??
    parseTimestampMs(publishedDate);
  if (pubMs == null) return null;
  const obsMs = parseTimestampMs(observedAt) ?? (Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  return Math.max(0, (obsMs - pubMs) / HOUR_MS);
}

/**
 * Diminishing-returns log maturity factor:
 * M(t) = min(maxCap, ln(1 + max(t, tMin) / tau) / ln(1 + refHours / tau))
 */
export function maturityFactor(elapsedHours, tauHours, profile = DEFAULT_SCORING_PROFILE) {
  const p = normalizeScoringProfile(profile);
  if (elapsedHours == null || !Number.isFinite(Number(elapsedHours))) return 1;
  const t = Math.max(Number(elapsedHours), p.tMinHours);
  const tau = Math.max(1, Number(tauHours) || p.tauHours);
  const ref = Math.max(tau, p.refHours);
  const denom = Math.log(1 + ref / tau);
  if (!Number.isFinite(denom) || denom <= 0) return 1;
  const ratio = Math.log(1 + t / tau) / denom;
  return Math.min(p.maxMaturityCap, Math.max(0.01, ratio));
}

/**
 * Bayesian median-shrunk maturity-adjusted estimate:
 * Mature videos (M >= 1.0) keep measured counts with zero discount; fresh videos
 * receive gentle cutoff-protection lift capped by maxBoostRatio (default 1.32x).
 */
export function bayesianMatureValue(
  rawValue,
  { elapsedHours = null, tauHours = null, cohortMedian = null, profile = DEFAULT_SCORING_PROFILE, priorKOverride = null } = {},
) {
  const p = normalizeScoringProfile(profile);
  const resolvedTau = Number.isFinite(Number(tauHours)) ? Number(tauHours) : p.tauHours;
  const M = Math.min(1.0, maturityFactor(elapsedHours, resolvedTau, p));
  if (rawValue == null || !Number.isFinite(Number(rawValue))) {
    return { value: null, matureValue: null, maturityFactor: M };
  }
  const V = Math.max(0, Number(rawValue));
  if (elapsedHours == null || !Number.isFinite(Number(elapsedHours)) || M >= 1.0 - 1e-9) {
    return { value: V, matureValue: V, maturityFactor: 1 };
  }
  const vMed = cohortMedian != null && Number.isFinite(Number(cohortMedian)) && Number(cohortMedian) > 0
    ? Number(cohortMedian)
    : V;
  const maxRatio = Math.min(2.0, Math.max(1.0, p.maxBoostRatio || 1.32));
  const mFloor = 1 / maxRatio;
  const mEff = Math.min(1.0, Math.max(mFloor, M));
  const rawK = priorKOverride != null && Number.isFinite(Number(priorKOverride)) ? Number(priorKOverride) : p.priorK;
  const kEff = rawK * Math.max(0, 1 - mEff);
  const rawVHat = (V + kEff * vMed * mEff) / Math.max(1e-6, mEff + kEff);
  const vHat = V > 0 ? Math.max(V, Math.min(rawVHat, V * maxRatio)) : 0;
  return {
    value: V,
    matureValue: vHat,
    maturityFactor: M,
  };
}

export function computeMedian(values) {
  const nums = (Array.isArray(values) ? values : [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

export function computePercentileRankMap(items, getVal) {
  const valid = items
    .map((item, idx) => ({ idx, val: getVal(item) }))
    .filter((row) => row.val != null && Number.isFinite(Number(row.val)))
    .map((row) => ({ idx: row.idx, val: Number(row.val) }));
  const map = new Map();
  if (!valid.length) return map;
  if (valid.length === 1) {
    map.set(valid[0].idx, 50);
    return map;
  }
  const sorted = [...valid].sort((a, b) => a.val - b.val);
  const total = sorted.length;
  let pos = 0;
  while (pos < total) {
    let end = pos + 1;
    while (end < total && sorted[end].val === sorted[pos].val) end += 1;
    const avgRank = (pos + (end - 1)) / 2;
    const pct = (avgRank / (total - 1)) * 100;
    for (let k = pos; k < end; k += 1) {
      map.set(sorted[k].idx, pct);
    }
    pos = end;
  }
  return map;
}

function sigmoid(x) {
  const clamped = Math.max(-30, Math.min(30, Number(x) || 0));
  return 1 / (1 + Math.exp(-clamped));
}

/**
 * Scores a metric cohort combining:
 * - within-cohort percentile S_pct (0..100, single-item => 50)
 * - robust log-deviation sigmoid S_mag = sigmoid((ln(V_hat) - ln(V_med)) / max(MAD_ln, madFloor)) * 100
 * combined via channel tailWeight: (1 - tailWeight) * S_pct + tailWeight * S_mag.
 *
 * @param {Array<object>} entries
 * @param {object} [options]
 * @returns {{
 *   scores: Map<any, number>,
 *   matureValues: Map<any, number>,
 *   maturityFactors: Map<any, number>,
 *   rawMedian: number|null,
 *   matureMedian: number|null,
 *   madLn: number|null,
 *   count: number
 * }}
 */
export function scoreAdaptiveMetricCohort(
  entries,
  { tauHours = null, profile = DEFAULT_SCORING_PROFILE, nowMs = Date.now(), disableMaturity = false, priorKOverride = null } = {},
) {
  const p = normalizeScoringProfile(profile);
  const resolvedTau = Number.isFinite(Number(tauHours)) ? Number(tauHours) : p.tauHours;
  const rows = [];
  for (let i = 0; i < (Array.isArray(entries) ? entries.length : 0); i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    const key = entry.key !== undefined ? entry.key : i;
    const raw = entry.value;
    if (raw == null || !Number.isFinite(Number(raw))) continue;
    const value = Math.max(0, Number(raw));
    const elapsedHours = disableMaturity
      ? null
      : elapsedHoursAtObservation({
          publishedAt: entry.publishedAt ?? null,
          publishedOn: entry.publishedOn ?? null,
          publishedDate: entry.publishedDate ?? null,
          broadcastStartAt: entry.broadcastStartAt ?? null,
          observedAt: entry.observedAt ?? null,
          nowMs,
        });
    rows.push({ idx: rows.length, key, value, elapsedHours });
  }

  const scores = new Map();
  const matureValues = new Map();
  const maturityFactors = new Map();

  if (!rows.length) {
    return {
      scores,
      matureValues,
      maturityFactors,
      rawMedian: null,
      matureMedian: null,
      madLn: null,
      count: 0,
    };
  }

  const rawMedian = computeMedian(rows.map((r) => r.value)) ?? 0;

  if (rows.length === 1) {
    const only = rows[0];
    const M = maturityFactor(only.elapsedHours, resolvedTau, p);
    scores.set(only.key, 50);
    matureValues.set(only.key, roundMetric(only.value, 2));
    maturityFactors.set(only.key, roundMetric(M, 4));
    return {
      scores,
      matureValues,
      maturityFactors,
      rawMedian,
      matureMedian: only.value,
      madLn: p.madFloor,
      count: 1,
    };
  }

  for (const row of rows) {
    const adj = bayesianMatureValue(row.value, {
      elapsedHours: row.elapsedHours,
      tauHours: resolvedTau,
      cohortMedian: rawMedian,
      profile: p,
      priorKOverride,
    });
    row.matureValue = adj.matureValue;
    row.maturityFactor = adj.maturityFactor;
    matureValues.set(row.key, roundMetric(adj.matureValue, 2));
    maturityFactors.set(row.key, roundMetric(adj.maturityFactor, 4));
  }

  const pctMap = computePercentileRankMap(rows, (r) => r.matureValue);
  const matureMedian = computeMedian(rows.map((r) => r.matureValue)) ?? rawMedian;
  const logMed = Math.log(Math.max(1, matureMedian));
  const absDevs = rows.map((r) => Math.abs(Math.log(Math.max(1, r.matureValue)) - logMed));
  const rawMad = computeMedian(absDevs) ?? 0;
  const madLn = Math.max(p.madFloor, rawMad);

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const sPct = pctMap.get(i) ?? 50;
    const logVal = Math.log(Math.max(1, row.matureValue));
    const sMag = rawMedian === 0 && row.matureValue === 0 ? 50 : sigmoid((logVal - logMed) / madLn) * 100;
    const combined = (1 - p.tailWeight) * sPct + p.tailWeight * sMag;
    scores.set(row.key, roundMetric(Math.max(0, Math.min(100, combined)), 2));
  }

  return {
    scores,
    matureValues,
    maturityFactors,
    rawMedian,
    matureMedian,
    madLn: roundMetric(madLn, 4),
    count: rows.length,
  };
}

export function blendWeightedMetricScores(pairs, decimals = 1) {
  let num = 0;
  let den = 0;
  for (const [val, weight] of pairs) {
    if (val != null && Number.isFinite(Number(val)) && weight > 0) {
      num += Number(val) * Number(weight);
      den += Number(weight);
    }
  }
  if (!den) return null;
  const factor = 10 ** decimals;
  return Math.round((num / den) * factor) / factor;
}

function percentileFromSorted(sorted, q) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function summarizeNumericCohort(entries, limit = 5) {
  const valid = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && e.value != null && Number.isFinite(Number(e.value)) && Number(e.value) >= 0)
    .map((e) => ({
      ...e,
      value: Number(e.value),
    }));
  if (!valid.length) {
    return {
      count: 0,
      mean: null,
      median: null,
      p25: null,
      p75: null,
      p90: null,
      max: null,
      outlierRatio: null,
      p90ToMedian: null,
      uploadsPerMonth: 0,
      topSamples: [],
      recentSamples: [],
    };
  }
  const sortedVals = valid.map((v) => v.value).sort((a, b) => a - b);
  const sum = sortedVals.reduce((acc, v) => acc + v, 0);
  const med = computeMedian(sortedVals);
  const p25 = percentileFromSorted(sortedVals, 0.25);
  const p75 = percentileFromSorted(sortedVals, 0.75);
  const p90 = percentileFromSorted(sortedVals, 0.9);
  const max = sortedVals[sortedVals.length - 1];
  const dates = valid
    .map((v) => parseTimestampMs(v.publishedAt || v.publishedOn))
    .filter((ms) => ms != null);
  const spanMonths =
    dates.length >= 2
      ? Math.max(1, (Math.max(...dates) - Math.min(...dates)) / (30 * DAY_MS))
      : 1;
  const topSamples = [...valid]
    .sort((a, b) => b.value - a.value)
    .slice(0, limit)
    .map((s) => ({
      id: s.id ?? null,
      title: s.title ?? '',
      publishedOn: s.publishedOn ?? null,
      views: Math.round(s.value),
      durationSeconds: s.durationSeconds ?? null,
    }));
  const recentSamples = [...valid]
    .sort((a, b) => String(b.publishedAt || b.publishedOn || '').localeCompare(String(a.publishedAt || a.publishedOn || '')))
    .slice(0, limit)
    .map((s) => ({
      id: s.id ?? null,
      title: s.title ?? '',
      publishedOn: s.publishedOn ?? null,
      views: Math.round(s.value),
      durationSeconds: s.durationSeconds ?? null,
    }));

  return {
    count: valid.length,
    mean: roundMetric(sum / valid.length, 1),
    median: roundMetric(med, 1),
    p25: roundMetric(p25, 1),
    p75: roundMetric(p75, 1),
    p90: roundMetric(p90, 1),
    max: roundMetric(max, 1),
    outlierRatio: med && med > 0 ? roundMetric(max / med, 2) : null,
    p90ToMedian: med && med > 0 && p90 != null ? roundMetric(p90 / med, 2) : null,
    uploadsPerMonth: roundMetric(valid.length / spanMonths, 2),
    topSamples,
    recentSamples,
  };
}

export function summarizeCorpusDistribution({ edits = [], shorts = [], replays = [], broadcasts = [] } = {}) {
  const editStats = summarizeNumericCohort(edits);
  const shortStats = summarizeNumericCohort(shorts);
  const replayStats = summarizeNumericCohort(replays);
  const chzzkVodStats = summarizeNumericCohort(broadcasts);
  const totalVideos = editStats.count + shortStats.count + replayStats.count;
  return {
    edits: editStats,
    shorts: shortStats,
    replays: replayStats,
    broadcasts: chzzkVodStats,
    mix: {
      totalVideos,
      shortShare: totalVideos ? roundMetric(shortStats.count / totalVideos, 3) : 0,
      replayShare: totalVideos ? roundMetric(replayStats.count / totalVideos, 3) : 0,
      editShare: totalVideos ? roundMetric(editStats.count / totalVideos, 3) : 0,
    },
  };
}

/**
 * Deterministic starting-point scoring profile derived from distribution stats.
 * Safe for headless defaults and serves as the starting proposal for LLM fine-tuning.
 */
export function buildSuggestedScoringProfile(distributionSummary, baseProfile = DEFAULT_SCORING_PROFILE) {
  const base = normalizeScoringProfile(baseProfile);
  const edits = distributionSummary?.edits || {};
  const shorts = distributionSummary?.shorts || {};
  const broadcasts = distributionSummary?.broadcasts || {};

  // High outlier ratio (spiky hit-driven channel) increases tailWeight and priorK smoothing slightly.
  const editSpike = Number(edits.outlierRatio || 2);
  const tailWeight =
    editSpike >= 10 ? 0.48 : editSpike >= 5 ? 0.42 : editSpike <= 2.5 ? 0.25 : base.tailWeight;
  const priorK = editSpike >= 8 ? 0.2 : editSpike <= 2.5 ? 0.12 : base.priorK;

  // High upload cadence reaches early view plateau faster -> shorter tauHours.
  const editCadence = Number(edits.uploadsPerMonth || 8);
  const tauHours = editCadence >= 20 ? 10 : editCadence <= 4 ? 14 : 12;
  const shortCadence = Number(shorts.uploadsPerMonth || 8);
  const shortTauHours = shortCadence >= 25 ? 10 : shortCadence <= 5 ? 14 : 12;

  // Higher channel median (400k+ big channel vs 10k channel) stabilizes fast early signals.
  const editMed = Number(edits.median || 10000);
  const chzzkMed = Number(broadcasts.median || 1000);
  const vodTauHours = chzzkMed >= 30000 ? 20 : chzzkMed <= 3000 ? 30 : 24;

  return normalizeScoringProfile({
    ...base,
    tauHours,
    shortTauHours,
    vodTauHours,
    refHours: 192,
    maxMaturityCap: 1.0,
    maxBoostRatio: 1.32,
    priorK,
    tailWeight,
    source: 'heuristic_distribution',
    rationale: `Auto-calibrated from editMed=${Math.round(editMed)}, outlierRatio=${editSpike}, uploads/mo=${editCadence}, vodMed=${Math.round(chzzkMed)}.`,
    updatedAt: new Date().toISOString(),
  });
}

function sortedQuantileValue(sortedVals, q) {
  if (!sortedVals.length) return 0;
  const pos = Math.max(0, Math.min(1, q)) * (sortedVals.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sortedVals[lo];
  return sortedVals[lo] + (sortedVals[hi] - sortedVals[lo]) * (pos - lo);
}

/**
 * Computes streamer-neutral concave diminishing-returns annual key budget
 * split proportionally by damped cohort weights (N_edits^0.65 : N_replays^0.65).
 */
export function computeConcaveAnnualKeyBudget({ editCount = 0, replayCount = 0 } = {}, profile = DEFAULT_SCORING_PROFILE) {
  const p = normalizeScoringProfile(profile);
  const ne = Math.max(0, Math.round(Number(editCount) || 0));
  const nr = Math.max(0, Math.round(Number(replayCount) || 0));
  const totalPlayable = ne + nr;
  const target = p.targetAnnualKeyCount || 56;
  const scale = target / 56;
  if (totalPlayable <= 0) {
    return {
      totalPlayable: 0,
      budget: 0,
      editCount: 0,
      replayCount: 0,
      editTarget: 0,
      replayTarget: 0,
      editKeyRatio: p.keyQuotaRatio,
      replayKeyRatio: p.keyQuotaRatio,
    };
  }
  const minB = Math.round(18 * scale);
  const maxB = Math.min(80, Math.round(64 * scale));
  const rawB = Math.round(clampNumber(scale * 3.85 * Math.pow(totalPlayable, 0.435), minB, maxB, target));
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
  return {
    totalPlayable,
    budget: editTarget + replayTarget,
    editCount: ne,
    replayCount: nr,
    editTarget,
    replayTarget,
    editKeyRatio: ne > 0 ? roundMetric(Math.min(0.45, Math.max(0.04, editTarget / ne)), 4) : p.keyQuotaRatio,
    replayKeyRatio: nr > 0 ? roundMetric(Math.min(0.45, Math.max(0.04, replayTarget / nr)), 4) : p.keyQuotaRatio,
  };
}

/**
 * Computes streamer-adaptive quantile cutoffs (`mega`, `key`, `hit`) from a cohort's raw scores.
 */
export function computeAdaptiveTierCutoffs(scores = [], profile = DEFAULT_SCORING_PROFILE, options = {}) {
  const p = normalizeScoringProfile(profile);
  const sorted = (scores || [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  const megaRatio = p.megaQuotaRatio;
  const hitRatio = p.hitQuotaRatio;
  const hasOverride = Number.isFinite(Number(options?.keyQuotaRatioOverride));
  const keyRatio = hasOverride
    ? roundMetric(clampNumber(options.keyQuotaRatioOverride, 0.04, 0.45, p.keyQuotaRatio), 4)
    : p.keyQuotaRatio;
  const effMegaRatio = hasOverride
    ? Math.min(megaRatio, Math.max(0.04, roundMetric(keyRatio * 0.58, 4)))
    : megaRatio;
  if (!sorted.length) {
    return {
      count: 0,
      megaQuotaRatio: effMegaRatio,
      hitQuotaRatio: hitRatio,
      keyQuotaRatio: keyRatio,
      megaCutoff: 86,
      keyCutoff: 80,
      hitCutoff: 60,
    };
  }
  const megaPlusHit = Math.min(0.58, Math.max(0.50, megaRatio + hitRatio));
  const keyCutoff = roundMetric(sortedQuantileValue(sorted, 1 - keyRatio), 2);
  const rawMega = sortedQuantileValue(sorted, 1 - effMegaRatio);
  const rawHit = sortedQuantileValue(sorted, 1 - megaPlusHit);
  const megaCutoff = hasOverride ? roundMetric(Math.max(rawMega, keyCutoff), 2) : roundMetric(rawMega, 2);
  const normalizedKeyCutoff = hasOverride ? keyCutoff : roundMetric(Math.min(keyCutoff, megaCutoff), 2);
  const hitCutoff = roundMetric(Math.min(rawHit, normalizedKeyCutoff), 2);
  return {
    count: sorted.length,
    megaQuotaRatio: effMegaRatio,
    hitQuotaRatio: hitRatio,
    keyQuotaRatio: keyRatio,
    megaCutoff,
    keyCutoff: normalizedKeyCutoff,
    hitCutoff,
  };
}

// <OPEN_TAIL_KERNEL:START>
export function otSortedQuantile(sortedArr, q) {
  if (!sortedArr || !sortedArr.length) return 0;
  const pos = Math.max(0, Math.min(1, Number(q) || 0)) * (sortedArr.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sortedArr[lo];
  return sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * (pos - lo);
}

export function otHasMeasuredLikes(likesMetric) {
  if (!likesMetric || typeof likesMetric !== 'object') return false;
  const mv = likesMetric.matureValue;
  if (mv !== null && mv !== undefined && mv !== '' && Number.isFinite(Number(mv)) && Number(mv) >= 0) return true;
  const v = likesMetric.value;
  if (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0) return true;
  return false;
}

export function otIsStandaloneVideo(v) {
  return Boolean(v && (v.agentStandaloneLocked === true || v.matchStatus === 'standalone'));
}

export function otComputeLogStats(values, { sigmaMin = 0.35, allowZero = false } = {}) {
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

export function otEvalLogZ(value, stats) {
  if (!stats || value === null || value === undefined || value === '') return null;
  const v = Number(value);
  if (!Number.isFinite(v) || v < 0) return null;
  return (Math.log1p(v) - stats.medianLog) / stats.sigma;
}

export function otPiecewiseCalibrate(val, anchors) {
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

export function otCalibrateOpenTail(val, anchors, { zTop = null, zMax = null, yTop = 96.5, yCap = 99.0 } = {}) {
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

export function otMatureVal(metric) {
  if (!metric || typeof metric !== 'object') return null;
  const mv = metric.matureValue;
  if (mv !== null && mv !== undefined && mv !== '' && Number.isFinite(Number(mv)) && Number(mv) >= 0) return Number(mv);
  const v = metric.value;
  if (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0) return Number(v);
  return null;
}

export function otWilsonLowerBound(likes, views, z = 1.96) {
  if (!(views > 0) || !(likes > 0)) return 0;
  const p = Math.min(1, likes / views);
  const z2 = z * z;
  return Math.max(0, (p + z2 / (2 * views) - z * Math.sqrt((p * (1 - p) + z2 / (4 * views)) / views)) / (1 + z2 / views));
}

export function otConcaveAnnualKeyBudget(editCount = 0, replayCount = 0, sp = {}) {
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

export function otScoreVideoOpenTailCohort(videos = [], {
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

export function scoreEditOpenTailCohort(edits = [], { replayPoolCount = 0, scoringProfile = null } = {}) {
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

export function scoreShortOpenTailCohort(shorts = [], { scoringProfile = null } = {}) {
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

export function otExtractBroadcastReplayMetrics(b) {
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

export function scoreBroadcastOpenTailCohort(broadcasts = [], { editResults = null, shortResults = null, totalEditCount = 0, scoringProfile = null } = {}) {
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
