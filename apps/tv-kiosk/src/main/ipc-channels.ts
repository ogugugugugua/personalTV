import { z } from 'zod';
import type {
  ReportObservation,
  SnapshotPayload,
  StartMode,
} from '@laodou/contracts';

export const IPC_CHANNELS = {
  GET_INITIAL_STATE: 'kiosk:get-initial-state',
  SELECT: 'kiosk:select',
  REPORT: 'kiosk:report',
  REQUEST_RESTART: 'kiosk:request-restart',
  SNAPSHOT: 'kiosk:snapshot',
  CONNECTION_STATE: 'kiosk:connection-state',
} as const;

export type DaemonConnectionState = 'disconnected' | 'connecting' | 'connected';

export const StartModeInputSchema = z.enum(['resume', 'fromStart']) satisfies z.ZodType<StartMode>;

export const KioskSelectInputSchema = z
  .object({
    commandId: z.string().min(1).max(128),
    daemonEpoch: z.string().min(1).max(128),
    revision: z.number().int().positive(),
    itemId: z.string().min(1).max(128),
    startMode: StartModeInputSchema,
  })
  .strict();

export type KioskSelectInput = z.infer<typeof KioskSelectInputSchema>;

const CheckpointPlayIntentSchema = z.enum(['playing', 'paused']);

export const ReportObservationInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('checkpoint'),
      positionMs: z.number().int().nonnegative(),
      playIntent: CheckpointPlayIntentSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('ended'),
      positionMs: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('failed'),
      positionMs: z.number().int().nonnegative(),
      errorCode: z.string().min(1).max(128),
      errorMessage: z.string().min(1).max(500).optional(),
    })
    .strict(),
]) satisfies z.ZodType<ReportObservation>;

export const KioskReportInputSchema = z
  .object({
    playbackId: z.string().min(1).max(128),
    observation: ReportObservationInputSchema,
  })
  .strict();

export type KioskReportInput = z.infer<typeof KioskReportInputSchema>;

export interface KioskSnapshotPush {
  connectionSeq: number;
  snapshot: SnapshotPayload;
  isAttachResponse: boolean;
}

export interface KioskConnectionStatePush {
  state: DaemonConnectionState;
  connectionSeq: number;
  errorMessage?: string;
}

export interface KioskInitialState {
  snapshot: KioskSnapshotPush | null;
  connectionState: DaemonConnectionState;
  connectionSeq: number;
}

export interface KioskSelectResult {
  ok: boolean;
  playbackId?: string;
  deduplicated?: boolean;
  code?: string;
  message?: string;
}

export interface KioskReportResult {
  ok: boolean;
  accepted: boolean;
  stalePlayback: boolean;
}

export interface KioskBridgeApi {
  getInitialState: () => Promise<KioskInitialState>;
  select: (input: KioskSelectInput) => Promise<KioskSelectResult>;
  report: (input: KioskReportInput) => Promise<KioskReportResult>;
  requestRestart: () => void;
  onSnapshot: (listener: (payload: KioskSnapshotPush) => void) => () => void;
  onConnectionState: (listener: (payload: KioskConnectionStatePush) => void) => () => void;
}
