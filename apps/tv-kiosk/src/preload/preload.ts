import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import {
  IPC_CHANNELS,
  type KioskBridgeApi,
  type KioskConnectionStatePush,
  type KioskReportInput,
  type KioskSelectInput,
  type KioskSnapshotPush,
} from '../main/ipc-channels.js';

const kioskBridge: KioskBridgeApi = {
  getInitialState: () => ipcRenderer.invoke(IPC_CHANNELS.GET_INITIAL_STATE),
  select: (input: KioskSelectInput) => ipcRenderer.invoke(IPC_CHANNELS.SELECT, input),
  report: (input: KioskReportInput) => ipcRenderer.invoke(IPC_CHANNELS.REPORT, input),
  requestRestart: () => {
    ipcRenderer.send(IPC_CHANNELS.REQUEST_RESTART);
  },
  onSnapshot: (listener: (payload: KioskSnapshotPush) => void) => {
    const handler = (_event: IpcRendererEvent, payload: KioskSnapshotPush) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.SNAPSHOT, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.SNAPSHOT, handler);
    };
  },
  onConnectionState: (listener: (payload: KioskConnectionStatePush) => void) => {
    const handler = (_event: IpcRendererEvent, payload: KioskConnectionStatePush) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.CONNECTION_STATE, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.CONNECTION_STATE, handler);
    };
  },
};

contextBridge.exposeInMainWorld('kioskBridge', kioskBridge);
