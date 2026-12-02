import type { EventOrigin, NightId } from '@laodou/contracts';
import { computeNightId } from './night-id.js';

export interface TelemetryEventInput {
  occurredAtMs: number;
  kind: string;
  origin: EventOrigin;
  itemId?: string;
  topicKey?: string;
  payload?: Record<string, unknown>;
}

export interface TelemetryEvent extends TelemetryEventInput {
  eventId: string;
}

export type TelemetryClassification = 'strong_intent' | 'unknown';

/**
 * Only the 4 deduplicated strong-intent user actions count toward preference credit.
 * Everything else (auto-playout, natural completion, synthetic healthchecks, idle, errors)
 * is strictly classified as `unknown` with 0 preference credit.
 */
export const STRONG_INTENT_EVENT_KINDS: ReadonlySet<string> = new Set([
  'select_item',
  'select_from_start',
  'open_branch',
  'rewind_segment',
  'bookmark_item',
  'open_prompt_capsule',
  'voice_question',
]);

export function classifyTelemetryEvent(event: TelemetryEventInput): TelemetryClassification {
  if (event.origin !== 'user_app_key') {
    return 'unknown';
  }
  return STRONG_INTENT_EVENT_KINDS.has(event.kind) ? 'strong_intent' : 'unknown';
}

export interface SummarizeTelemetryOptions {
  /**
   * Authoritative subtopic resolver from itemId.
   * When provided, takes precedence over any event-level topicKey so items across
   * different series within the same subtopic deduplicate to 1 credit per business night.
   */
  resolveTopicKey?: (itemId: string, event: TelemetryEventInput) => string | null | undefined;
}

export interface HonestTelemetrySummary {
  totalEvents: number;
  strongIntentEventCount: number;
  unknownEventCount: number;
  /** Sum of deduplicated (topicKey, nightId) strong-intent nights. */
  totalPreferenceCredit: number;
  distinctStrongIntentNights: readonly NightId[];
  activeNightsByTopic: Readonly<Record<string, readonly NightId[]>>;
  /** Strong-intent events preserved without credit when subtopic attribution is not yet known. */
  unresolvedStrongIntentEvents: readonly TelemetryEventInput[];
}

/**
 * Aggregate local telemetry under the Honest Telemetry Contract:
 * - auto_playout & synthetic_healthcheck yield 0 preference credit
 * - multiple strong-intent clicks on the same subtopic in the same business night count as 1 night
 * - events lacking subtopic attribution are preserved in unresolvedStrongIntentEvents rather than
 *   falling back to episode itemId or series name
 */
export function summarizeHonestTelemetry(
  events: readonly TelemetryEventInput[],
  options?: SummarizeTelemetryOptions,
): HonestTelemetrySummary {
  let strongIntentEventCount = 0;
  let unknownEventCount = 0;
  const distinctNights = new Set<NightId>();
  const topicNightMap = new Map<string, Set<NightId>>();
  const unresolvedStrongIntentEvents: TelemetryEventInput[] = [];

  for (const event of events) {
    if (classifyTelemetryEvent(event) !== 'strong_intent') {
      unknownEventCount += 1;
      continue;
    }

    strongIntentEventCount += 1;
    const nightId = computeNightId(event.occurredAtMs);
    distinctNights.add(nightId);

    const resolvedFromCatalog =
      event.itemId !== undefined && options?.resolveTopicKey !== undefined
        ? options.resolveTopicKey(event.itemId, event)
        : undefined;
    const rawTopic = resolvedFromCatalog ?? event.topicKey;
    const topic = typeof rawTopic === 'string' && rawTopic.trim().length > 0 ? rawTopic : null;

    if (topic === null) {
      unresolvedStrongIntentEvents.push(event);
      continue;
    }

    let nightsForTopic = topicNightMap.get(topic);
    if (!nightsForTopic) {
      nightsForTopic = new Set<NightId>();
      topicNightMap.set(topic, nightsForTopic);
    }
    nightsForTopic.add(nightId);
  }

  let totalPreferenceCredit = 0;
  const activeNightsByTopic: Record<string, readonly NightId[]> = {};
  for (const [topic, nights] of topicNightMap.entries()) {
    const sortedNights = [...nights].sort();
    activeNightsByTopic[topic] = sortedNights;
    totalPreferenceCredit += sortedNights.length;
  }

  return {
    totalEvents: events.length,
    strongIntentEventCount,
    unknownEventCount,
    totalPreferenceCredit,
    distinctStrongIntentNights: [...distinctNights].sort(),
    activeNightsByTopic,
    unresolvedStrongIntentEvents,
  };
}
