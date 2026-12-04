import type { CampaignState, NightId } from '@laodou/contracts';

export const BUSINESS_NIGHT_START_LOCAL_MINUTES = 12 * 60;
export const CAMPAIGN_RELEASE_LOCAL_MINUTES = 19 * 60 + 30;
export const CAMPAIGN_CATCHUP_DAYS = 7;

/**
 * Whether `localMinutes` (`0..1439`) inside the current business night `[12:00, next 12:00)`
 * has reached or passed the 19:30 release gate (`19:30..23:59` or post-midnight `00:00..11:59`).
 */
export function hasPassedTonightReleaseGate(localMinutes: number): boolean {
  if (!Number.isFinite(localMinutes) || localMinutes < 0 || localMinutes >= 1440) {
    throw new RangeError(
      `Expected currentLocalMinutes in [0, 1440), got ${String(localMinutes)}`,
    );
  }
  return (
    localMinutes >= CAMPAIGN_RELEASE_LOCAL_MINUTES ||
    localMinutes < BUSINESS_NIGHT_START_LOCAL_MINUTES
  );
}

export interface ShelfQuota {
  familiarSlots: number;
  bridgeSlots: number;
  noveltySlots: number;
  campaignSlots: number;
}

export interface CampaignEpisodeScheduleInput {
  episodeNo: number;
  itemId: string | null;
  shortTitle: string;
  questionText: string;
  playable: boolean;
}

export type ResolvedEpisodeStatus = 'available' | 'unavailable' | 'upcoming';

export interface ResolvedCampaignEpisodeView {
  episodeNo: number;
  itemId: string | null;
  shortTitle: string;
  questionText: string;
  releaseNightId: NightId;
  status: ResolvedEpisodeStatus;
}

export interface CampaignNightView {
  isActive: boolean;
  inCatchUpWindow: boolean;
  shelfQuota: ShelfQuota;
  catchUpEndsNightId: NightId;
  tonightEpisode: ResolvedCampaignEpisodeView | null;
  episodes: ResolvedCampaignEpisodeView[];
}

const MS_PER_DAY = 86_400_000;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function parseNightIdToEpochDay(nightId: NightId): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(nightId);
  if (!match) {
    throw new RangeError(`Invalid nightId "${nightId}": expected YYYY-MM-DD`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcMs = Date.UTC(year, month - 1, day);
  const verify = new Date(utcMs);
  if (
    verify.getUTCFullYear() !== year ||
    verify.getUTCMonth() !== month - 1 ||
    verify.getUTCDate() !== day
  ) {
    throw new RangeError(`Non-existent calendar date for nightId "${nightId}"`);
  }
  return Math.floor(utcMs / MS_PER_DAY);
}

export function epochDayToNightId(epochDay: number): NightId {
  const d = new Date(epochDay * MS_PER_DAY);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function addDaysToNightId(nightId: NightId, offsetDays: number): NightId {
  return epochDayToNightId(parseNightIdToEpochDay(nightId) + offsetDays);
}

export function diffNightDays(fromNightId: NightId, toNightId: NightId): number {
  return parseNightIdToEpochDay(toNightId) - parseNightIdToEpochDay(fromNightId);
}

export function computeCampaignPrimaryEndNightId(
  firstNightId: NightId,
  episodeCount: number,
): NightId {
  return addDaysToNightId(firstNightId, Math.max(0, episodeCount - 1));
}

export function computeCampaignCatchUpEndNightId(
  firstNightId: NightId,
  episodeCount: number,
): NightId {
  return addDaysToNightId(firstNightId, Math.max(0, episodeCount - 1) + CAMPAIGN_CATCHUP_DAYS);
}

const BASELINE_SHELF_QUOTA: ShelfQuota = {
  familiarSlots: 3,
  bridgeSlots: 2,
  noveltySlots: 1,
  campaignSlots: 0,
};

const CAMPAIGN_ACTIVE_SHELF_QUOTA: ShelfQuota = {
  familiarSlots: 3,
  bridgeSlots: 1,
  noveltySlots: 1,
  campaignSlots: 1,
};

/**
 * Pure calendar release resolver for Mini-Series campaigns:
 * - Releases episode `k` on `firstNightId + (k - 1)` days starting at 19:30 local time.
 * - Retains full catch-up access for 7 nights after the final episode release.
 * - Never substitutes a broken/deleted episode `k` with `k + 1` (marks it `'unavailable'`).
 * - Shifts shelf quota (`3熟+1桥+1新+1专题`) only while active, restoring `3+2+1+0` otherwise.
 */
export function resolveCampaignNightView(params: {
  campaignState: CampaignState;
  firstNightId: NightId;
  episodes: readonly CampaignEpisodeScheduleInput[];
  currentNightId: NightId;
  currentLocalMinutes: number;
}): CampaignNightView {
  const passedTonightGate = hasPassedTonightReleaseGate(params.currentLocalMinutes);
  const sorted = [...params.episodes].sort((a, b) => a.episodeNo - b.episodeNo);
  const catchUpEndsNightId = computeCampaignCatchUpEndNightId(params.firstNightId, sorted.length);

  if (params.campaignState !== 'published' || sorted.length === 0) {
    return {
      isActive: false,
      inCatchUpWindow: false,
      shelfQuota: BASELINE_SHELF_QUOTA,
      catchUpEndsNightId,
      tonightEpisode: null,
      episodes: sorted.map((ep) => ({
        episodeNo: ep.episodeNo,
        itemId: ep.itemId,
        shortTitle: ep.shortTitle,
        questionText: ep.questionText,
        releaseNightId: addDaysToNightId(params.firstNightId, ep.episodeNo - 1),
        status: 'upcoming',
      })),
    };
  }

  const dayOffset = diffNightDays(params.firstNightId, params.currentNightId);
  const maxDayOffset = sorted.length - 1 + CAMPAIGN_CATCHUP_DAYS;

  let releasedCount = 0;
  let isActive = false;
  let inCatchUpWindow = false;

  if (dayOffset >= 0 && dayOffset <= maxDayOffset) {
    if (dayOffset === 0) {
      releasedCount = passedTonightGate ? 1 : 0;
    } else if (dayOffset < sorted.length) {
      releasedCount = Math.min(sorted.length, dayOffset + (passedTonightGate ? 1 : 0));
    } else {
      releasedCount = sorted.length;
      inCatchUpWindow = true;
    }
    isActive = releasedCount > 0;
  }

  const resolvedEpisodes: ResolvedCampaignEpisodeView[] = sorted.map((ep) => {
    const releaseNightId = addDaysToNightId(params.firstNightId, ep.episodeNo - 1);
    const isReleased = ep.episodeNo <= releasedCount;
    const status: ResolvedEpisodeStatus = !isReleased
      ? 'upcoming'
      : ep.playable && ep.itemId !== null
        ? 'available'
        : 'unavailable';

    return {
      episodeNo: ep.episodeNo,
      itemId: ep.itemId,
      shortTitle: ep.shortTitle,
      questionText: ep.questionText,
      releaseNightId,
      status,
    };
  });

  const tonightEpisode =
    isActive && releasedCount >= 1 ? (resolvedEpisodes[releasedCount - 1] ?? null) : null;

  return {
    isActive,
    inCatchUpWindow,
    shelfQuota: isActive ? CAMPAIGN_ACTIVE_SHELF_QUOTA : BASELINE_SHELF_QUOTA,
    catchUpEndsNightId,
    tonightEpisode,
    episodes: resolvedEpisodes,
  };
}
