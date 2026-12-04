import { z } from 'zod';
import {
  NightIdSchema,
  NonEmptyIdSchema,
  NonNegativeIntSchema,
  PlayIntentSchema,
  PositiveIntSchema,
  Sha256Schema,
  StartModeSchema,
} from './domain-types.js';

export const PROTOCOL_VERSION = 1 as const;
export const SUPPORTED_PROTOCOL_RANGE = {
  min: 1,
  max: 1,
} as const;

/** Maximum length (bytes) of a single NDJSON frame on the control socket. */
export const MAX_NDJSON_LINE_BYTES = 1024 * 1024;

const utf8Encoder = new TextEncoder();

export const CatalogItemSnapshotSchema = z
  .object({
    itemId: NonEmptyIdSchema,
    sourceKey: NonEmptyIdSchema,
    externalKey: NonEmptyIdSchema,
    title: z.string().min(1).max(200),
    series: z.string().min(1).max(200).nullable(),
    seriesOrder: NonNegativeIntSchema.nullable(),
    assetSha256: Sha256Schema,
    bytes: PositiveIntSchema,
    durationMs: PositiveIntSchema,
    resumePositionMs: NonNegativeIntSchema,
    readyState: z.literal('ready'),
  })
  .strict();
export type CatalogItemSnapshot = z.infer<typeof CatalogItemSnapshotSchema>;

export const ContinueWatchingEntrySchema = z
  .object({
    itemId: NonEmptyIdSchema,
    title: z.string().min(1).max(200),
    series: z.string().min(1).max(200).nullable(),
    assetSha256: Sha256Schema,
    positionMs: NonNegativeIntSchema,
    durationMs: PositiveIntSchema,
    updatedAtMs: NonNegativeIntSchema,
  })
  .strict();
export type ContinueWatchingEntry = z.infer<typeof ContinueWatchingEntrySchema>;

export const CurrentPlaybackSnapshotSchema = z
  .object({
    playbackId: NonEmptyIdSchema,
    itemId: NonEmptyIdSchema,
    assetSha256: Sha256Schema,
    resumePositionMs: NonNegativeIntSchema,
    playIntent: PlayIntentSchema,
    manualOwnership: z.boolean(),
  })
  .strict();
export type CurrentPlaybackSnapshot = z.infer<typeof CurrentPlaybackSnapshotSchema>;

export const SnapshotShelfQuotaSchema = z
  .object({
    familiarSlots: NonNegativeIntSchema,
    bridgeSlots: NonNegativeIntSchema,
    noveltySlots: NonNegativeIntSchema,
    campaignSlots: NonNegativeIntSchema,
  })
  .strict();
export type SnapshotShelfQuota = z.infer<typeof SnapshotShelfQuotaSchema>;

export const SnapshotCampaignEpisodeStatusSchema = z.enum([
  'available',
  'unavailable',
  'upcoming',
]);
export type SnapshotCampaignEpisodeStatus = z.infer<
  typeof SnapshotCampaignEpisodeStatusSchema
>;

export const SnapshotCampaignEpisodeSchema = z
  .object({
    episodeNo: PositiveIntSchema,
    itemId: NonEmptyIdSchema.nullable(),
    shortTitle: z.string().min(1).max(200),
    questionText: z.string().min(1).max(200),
    releaseNightId: NightIdSchema,
    status: SnapshotCampaignEpisodeStatusSchema,
  })
  .strict();
export type SnapshotCampaignEpisode = z.infer<typeof SnapshotCampaignEpisodeSchema>;

export const SnapshotCampaignShelfSchema = z
  .object({
    campaignId: NonEmptyIdSchema,
    revision: PositiveIntSchema,
    title: z.string().min(1).max(200),
    firstNightId: NightIdSchema,
    inCatchUpWindow: z.boolean(),
    catchUpEndsNightId: NightIdSchema,
    shelfQuota: SnapshotShelfQuotaSchema,
    tonightEpisode: SnapshotCampaignEpisodeSchema,
    episodes: z.array(SnapshotCampaignEpisodeSchema).min(1).max(5),
  })
  .strict();
export type SnapshotCampaignShelf = z.infer<typeof SnapshotCampaignShelfSchema>;

export const SnapshotPayloadSchema = z
  .object({
    protocolVersion: z.literal(PROTOCOL_VERSION),
    daemonEpoch: NonEmptyIdSchema,
    revision: NonNegativeIntSchema,
    generatedAtMs: NonNegativeIntSchema,
    catalog: z.array(CatalogItemSnapshotSchema),
    continueWatching: ContinueWatchingEntrySchema.nullable(),
    playback: CurrentPlaybackSnapshotSchema.nullable(),
    shelfQuota: SnapshotShelfQuotaSchema.optional(),
    campaignShelf: SnapshotCampaignShelfSchema.nullable().optional(),
  })
  .strict();
export type SnapshotPayload = z.infer<typeof SnapshotPayloadSchema>;

export const AttachRequestSchema = z
  .object({
    method: z.literal('attach'),
    requestId: NonEmptyIdSchema,
    protocolVersion: PositiveIntSchema,
  })
  .strict();
export type AttachRequest = z.infer<typeof AttachRequestSchema>;

export const SelectRequestSchema = z
  .object({
    method: z.literal('select'),
    requestId: NonEmptyIdSchema,
    commandId: NonEmptyIdSchema,
    daemonEpoch: NonEmptyIdSchema,
    revision: NonNegativeIntSchema,
    itemId: NonEmptyIdSchema,
    startMode: StartModeSchema,
  })
  .strict();
export type SelectRequest = z.infer<typeof SelectRequestSchema>;

export const CheckpointObservationSchema = z
  .object({
    kind: z.literal('checkpoint'),
    positionMs: NonNegativeIntSchema,
    playIntent: z.enum(['playing', 'paused']),
  })
  .strict();

export const EndedObservationSchema = z
  .object({
    kind: z.literal('ended'),
    positionMs: NonNegativeIntSchema,
  })
  .strict();

export const FailedObservationSchema = z
  .object({
    kind: z.literal('failed'),
    positionMs: NonNegativeIntSchema,
    errorCode: NonEmptyIdSchema,
    errorMessage: z.string().min(1).max(500).optional(),
  })
  .strict();

export const ReportObservationSchema = z.discriminatedUnion('kind', [
  CheckpointObservationSchema,
  EndedObservationSchema,
  FailedObservationSchema,
]);
export type ReportObservation = z.infer<typeof ReportObservationSchema>;

export const ReportRequestSchema = z
  .object({
    method: z.literal('report'),
    requestId: NonEmptyIdSchema,
    playbackId: NonEmptyIdSchema,
    seq: PositiveIntSchema,
    observation: ReportObservationSchema,
  })
  .strict();
export type ReportRequest = z.infer<typeof ReportRequestSchema>;

/** Strictly 3 client -> daemon RPC methods. */
export const ClientMessageSchema = z.discriminatedUnion('method', [
  AttachRequestSchema,
  SelectRequestSchema,
  ReportRequestSchema,
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

export const RpcErrorCodeSchema = z.enum([
  'INVALID_MESSAGE',
  'UNSUPPORTED_PROTOCOL',
  'NOT_ATTACHED',
  'STALE_EPOCH',
  'STALE_REVISION',
  'COMMAND_ID_CONFLICT',
  'ITEM_NOT_PLAYABLE',
  'ITEM_NOT_FOUND',
  'NON_MONOTONIC_SEQ',
  'INTERNAL_ERROR',
]);
export type RpcErrorCode = z.infer<typeof RpcErrorCodeSchema>;

export const AttachAckResponseSchema = z
  .object({
    type: z.literal('attach_ack'),
    requestId: NonEmptyIdSchema,
    ok: z.literal(true),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    snapshot: SnapshotPayloadSchema,
  })
  .strict();
export type AttachAckResponse = z.infer<typeof AttachAckResponseSchema>;

export const SelectAckResponseSchema = z
  .object({
    type: z.literal('select_ack'),
    requestId: NonEmptyIdSchema,
    ok: z.literal(true),
    commandId: NonEmptyIdSchema,
    playbackId: NonEmptyIdSchema,
    daemonEpoch: NonEmptyIdSchema,
    revision: NonNegativeIntSchema,
    deduplicated: z.boolean(),
  })
  .strict();
export type SelectAckResponse = z.infer<typeof SelectAckResponseSchema>;

export const ReportAckResponseSchema = z
  .object({
    type: z.literal('report_ack'),
    requestId: NonEmptyIdSchema,
    ok: z.literal(true),
    accepted: z.boolean(),
    stalePlayback: z.boolean(),
    playbackId: NonEmptyIdSchema,
    seq: PositiveIntSchema,
  })
  .strict();
export type ReportAckResponse = z.infer<typeof ReportAckResponseSchema>;

export const RpcErrorResponseSchema = z
  .object({
    type: z.literal('error'),
    requestId: NonEmptyIdSchema.nullable(),
    ok: z.literal(false),
    error: z
      .object({
        code: RpcErrorCodeSchema,
        message: z.string().min(1).max(500),
      })
      .strict(),
  })
  .strict();
export type RpcErrorResponse = z.infer<typeof RpcErrorResponseSchema>;

export const SnapshotPushMessageSchema = z
  .object({
    type: z.literal('snapshot'),
    snapshot: SnapshotPayloadSchema,
  })
  .strict();
export type SnapshotPushMessage = z.infer<typeof SnapshotPushMessageSchema>;

export const DaemonMessageSchema = z.discriminatedUnion('type', [
  AttachAckResponseSchema,
  SelectAckResponseSchema,
  ReportAckResponseSchema,
  RpcErrorResponseSchema,
  SnapshotPushMessageSchema,
]);
export type DaemonMessage = z.infer<typeof DaemonMessageSchema>;

export type ParseMessageResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

function parseNdjsonLine<T>(
  rawLine: string,
  schema: z.ZodType<T>,
): ParseMessageResult<T> {
  if (rawLine.includes('\n') || rawLine.includes('\r')) {
    return { ok: false, error: 'NDJSON line must not contain embedded CR/LF' };
  }
  const byteLength = utf8Encoder.encode(rawLine).byteLength;
  if (byteLength === 0) {
    return { ok: false, error: 'NDJSON line must not be empty' };
  }
  if (byteLength > MAX_NDJSON_LINE_BYTES) {
    return {
      ok: false,
      error: `NDJSON line exceeds MAX_NDJSON_LINE_BYTES (${MAX_NDJSON_LINE_BYTES})`,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawLine);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid JSON';
    return { ok: false, error: `Invalid JSON: ${message}` };
  }

  const result = schema.safeParse(parsedJson);
  if (!result.success) {
    return { ok: false, error: result.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ') };
  }
  return { ok: true, value: result.data };
}

/** Parse and validate a single NDJSON line sent from Kiosk to edge-daemon. */
export function parseClientMessage(rawLine: string): ParseMessageResult<ClientMessage> {
  return parseNdjsonLine(rawLine, ClientMessageSchema);
}

/** Parse and validate a single NDJSON line sent from edge-daemon to Kiosk. */
export function parseDaemonMessage(rawLine: string): ParseMessageResult<DaemonMessage> {
  return parseNdjsonLine(rawLine, DaemonMessageSchema);
}

/** Serialize an RPC message into a length-checked NDJSON line terminated by `\n`. */
export function serializeNdjsonMessage(message: ClientMessage | DaemonMessage): string {
  const json = JSON.stringify(message);
  const byteLength = utf8Encoder.encode(json).byteLength;
  if (byteLength > MAX_NDJSON_LINE_BYTES) {
    throw new Error(`Serialized NDJSON line (${byteLength} bytes) exceeds MAX_NDJSON_LINE_BYTES (${MAX_NDJSON_LINE_BYTES})`);
  }
  return `${json}\n`;
}

export interface SnapshotVersionCursor {
  connectionSeq: number;
  daemonEpoch: string;
  revision: number;
}

/**
 * Enforce strict snapshot ordering across connection generations, daemon epochs,
 * and revisions.
 * - Rejects any message from an older connectionSeq.
 * - Rejects epoch switches without a newer connection's attach_ack.
 * - Never allows revision rollback within the same daemonEpoch.
 */
export function shouldAcceptSnapshot(
  current: SnapshotVersionCursor | null,
  incoming: SnapshotVersionCursor,
  opts?: { isAttachResponse?: boolean },
): boolean {
  if (!Number.isInteger(incoming.connectionSeq) || incoming.connectionSeq < 0) {
    return false;
  }
  const isAttach = opts?.isAttachResponse === true;
  if (current === null) {
    return true;
  }
  if (incoming.connectionSeq < current.connectionSeq) {
    return false;
  }
  if (incoming.connectionSeq > current.connectionSeq) {
    if (!isAttach) {
      return false;
    }
    if (incoming.daemonEpoch === current.daemonEpoch) {
      return incoming.revision >= current.revision;
    }
    return true;
  }

  // Same connectionSeq: epoch cannot mutate mid-connection and attach cannot roll back
  if (isAttach || incoming.daemonEpoch !== current.daemonEpoch) {
    return false;
  }
  return incoming.revision > current.revision;
}
