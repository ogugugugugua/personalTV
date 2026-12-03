import type { ReportObservation, SnapshotPayload, StartMode } from '@laodou/contracts';

export type DaemonConnectionState = 'disconnected' | 'connecting' | 'connected';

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

export interface KioskSelectInput {
  commandId: string;
  daemonEpoch: string;
  revision: number;
  itemId: string;
  startMode: StartMode;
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
  report: (input: { playbackId: string; observation: ReportObservation }) => Promise<KioskReportResult>;
  requestRestart: () => void;
  onSnapshot: (listener: (payload: KioskSnapshotPush) => void) => () => void;
  onConnectionState: (listener: (payload: KioskConnectionStatePush) => void) => () => void;
}

declare global {
  interface Window {
    kioskBridge: KioskBridgeApi;
  }
}

export {};
