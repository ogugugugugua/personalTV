import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, ipcMain, protocol, session } from 'electron';
import { DaemonClient } from './daemon-client.js';
import {
  IPC_CHANNELS,
  KioskReportInputSchema,
  KioskSelectInputSchema,
} from './ipc-channels.js';
import {
  createKioskProtocolHandler,
  KIOSK_APP_ORIGIN,
  MediaWhitelist,
  type KioskProtocolHandler,
} from './media-protocol.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DIST_DIR = path.resolve(__dirname, '..');

export interface KioskAppConfig {
  controlSocketPath: string;
  objectsDir: string;
  rendererDir?: string;
  preloadPath?: string;
  userDataDir?: string;
  showWindow?: boolean;
  fullscreen?: boolean;
  openDevTools?: boolean;
  reconnectMinDelayMs?: number;
  reconnectMaxDelayMs?: number;
  onMediaResponse?: (info: {
    sha256: string;
    status: number;
    method: string;
    rangeHeader: string | null;
  }) => void;
  onRestartRequested?: () => void;
}

export interface KioskAppRuntime {
  window: BrowserWindow;
  daemonClient: DaemonClient;
  protocolHandler: KioskProtocolHandler;
  whitelist: MediaWhitelist;
  close: () => Promise<void>;
}

let schemeRegistered = false;
let switchesApplied = false;

export function prepareElectronApp(options?: { userDataDir?: string }): void {
  if (!schemeRegistered) {
    schemeRegistered = true;
    protocol.registerSchemesAsPrivileged([
      {
        scheme: 'app',
        privileges: {
          standard: true,
          secure: true,
          supportFetchAPI: true,
          stream: true,
        },
      },
    ]);
  }

  if (!switchesApplied) {
    switchesApplied = true;
    app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  }

  if (options?.userDataDir) {
    fs.mkdirSync(options.userDataDir, { recursive: true });
    app.setPath('userData', options.userDataDir);
  }
}

function isTrustedKioskIpcEvent(
  event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  win: BrowserWindow,
): boolean {
  if (win.isDestroyed()) return false;
  if (event.sender !== win.webContents) return false;
  const senderFrame = event.senderFrame;
  if (!senderFrame || senderFrame !== win.webContents.mainFrame) return false;
  return senderFrame.url.startsWith(`${KIOSK_APP_ORIGIN}/`);
}

export async function startKioskApp(config: KioskAppConfig): Promise<KioskAppRuntime> {
  prepareElectronApp(
    config.userDataDir !== undefined ? { userDataDir: config.userDataDir } : undefined,
  );

  await app.whenReady();

  const rendererDir = config.rendererDir ?? path.join(DEFAULT_DIST_DIR, 'renderer');
  const preloadPath = config.preloadPath ?? path.join(DEFAULT_DIST_DIR, 'preload.cjs');

  const whitelist = new MediaWhitelist();
  const protocolHandler = createKioskProtocolHandler({
    objectsDir: config.objectsDir,
    rendererDir,
    whitelist,
    ...(config.onMediaResponse !== undefined ? { onMediaResponse: config.onMediaResponse } : {}),
  });

  // Deny all browser permissions (camera, mic, geolocation, notifications, etc.)
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  ses.setPermissionCheckHandler(() => false);

  // Register app:// custom protocol stream/Range handler
  protocol.handle('app', (request) => protocolHandler.handleRequest(request));

  const showWindow = config.showWindow ?? true;
  const fullscreen = config.fullscreen ?? showWindow;

  const win = new BrowserWindow({
    width: 1920,
    height: 1080,
    show: showWindow,
    fullscreen,
    kiosk: false,
    autoHideMenuBar: true,
    backgroundColor: '#141820',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      backgroundThrottling: false,
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!targetUrl.startsWith(`${KIOSK_APP_ORIGIN}/`)) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  const daemonClient = new DaemonClient({
    controlSocketPath: config.controlSocketPath,
    whitelist,
    ...(config.reconnectMinDelayMs !== undefined
      ? { reconnectMinDelayMs: config.reconnectMinDelayMs }
      : {}),
    ...(config.reconnectMaxDelayMs !== undefined
      ? { reconnectMaxDelayMs: config.reconnectMaxDelayMs }
      : {}),
    onSnapshot: (payload) => {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.SNAPSHOT, payload);
      }
    },
    onConnectionStateChange: (payload) => {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.CONNECTION_STATE, payload);
      }
    },
  });

  const handleGetInitialState = (event: Electron.IpcMainInvokeEvent) => {
    if (!isTrustedKioskIpcEvent(event, win)) {
      throw new Error('Unauthorized IPC sender');
    }
    return daemonClient.getInitialState();
  };

  const handleSelect = async (event: Electron.IpcMainInvokeEvent, rawInput: unknown) => {
    if (!isTrustedKioskIpcEvent(event, win)) {
      return {
        ok: false,
        code: 'UNAUTHORIZED_IPC_SENDER',
        message: 'Unauthorized IPC sender',
      };
    }
    const parsed = KioskSelectInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        code: 'INVALID_IPC_PAYLOAD',
        message: parsed.error.message,
      };
    }
    return daemonClient.select(parsed.data);
  };

  const handleReport = async (event: Electron.IpcMainInvokeEvent, rawInput: unknown) => {
    if (!isTrustedKioskIpcEvent(event, win)) {
      return { ok: false, accepted: false, stalePlayback: false };
    }
    const parsed = KioskReportInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, accepted: false, stalePlayback: false };
    }
    return daemonClient.report(parsed.data);
  };

  const handleRequestRestart = (event: Electron.IpcMainEvent) => {
    if (!isTrustedKioskIpcEvent(event, win)) {
      return;
    }
    if (config.onRestartRequested) {
      config.onRestartRequested();
      return;
    }
    app.relaunch();
    app.exit(0);
  };

  ipcMain.handle(IPC_CHANNELS.GET_INITIAL_STATE, handleGetInitialState);
  ipcMain.handle(IPC_CHANNELS.SELECT, handleSelect);
  ipcMain.handle(IPC_CHANNELS.REPORT, handleReport);
  ipcMain.on(IPC_CHANNELS.REQUEST_RESTART, handleRequestRestart);

  daemonClient.start();
  await win.loadURL(`${KIOSK_APP_ORIGIN}/index.html`);

  if (config.openDevTools) {
    win.webContents.openDevTools({ mode: 'detach' });
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    ipcMain.removeHandler(IPC_CHANNELS.GET_INITIAL_STATE);
    ipcMain.removeHandler(IPC_CHANNELS.SELECT);
    ipcMain.removeHandler(IPC_CHANNELS.REPORT);
    ipcMain.removeListener(IPC_CHANNELS.REQUEST_RESTART, handleRequestRestart);
    daemonClient.stop();
    protocolHandler.closeAllStreams();
    protocol.unhandle('app');
    if (!win.isDestroyed()) {
      win.destroy();
    }
  };

  win.once('closed', () => {
    void close();
  });

  return {
    window: win,
    daemonClient,
    protocolHandler,
    whitelist,
    close,
  };
}

function parseCliArgs(argv: readonly string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg || !arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      result[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      result[arg.slice(2)] = next;
      i += 1;
    } else {
      result[arg.slice(2)] = 'true';
    }
  }
  return result;
}

export function resolveDefaultKioskConfig(args: Readonly<Record<string, string>> = {}): KioskAppConfig {
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/tmp/laodou-tv-${process.getuid?.() ?? 0}`;
  const mediaRoot = process.env.LAODOU_MEDIA_ROOT || '/srv/tv-media';
  const controlSocketPath =
    args['control-socket'] ??
    process.env.LAODOU_CONTROL_SOCKET ??
    path.join(runtimeDir, 'laodou-tv', 'control.sock');
  const objectsDir =
    args['objects-dir'] ??
    process.env.LAODOU_OBJECTS_DIR ??
    path.join(mediaRoot, 'objects');
  const userDataDir =
    args['user-data-dir'] ?? process.env.LAODOU_KIOSK_USER_DATA_DIR;
  const showWindow =
    args['headless'] === 'true' || process.env.LAODOU_KIOSK_HEADLESS === '1'
      ? false
      : true;
  const fullscreen =
    args['fullscreen'] === 'false' || !showWindow ? false : true;

  return {
    controlSocketPath,
    objectsDir,
    showWindow,
    fullscreen,
    ...(userDataDir !== undefined ? { userDataDir } : {}),
  };
}

const isDirectEntrypoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntrypoint) {
  const args = parseCliArgs(process.argv.slice(2));
  const config = resolveDefaultKioskConfig(args);

  prepareElectronApp(config.userDataDir !== undefined ? { userDataDir: config.userDataDir } : undefined);

  let runtime: KioskAppRuntime | null = null;
  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    if (runtime) {
      void runtime.close();
    }
  });

  startKioskApp(config)
    .then((started) => {
      runtime = started;
    })
    .catch((err) => {
      console.error('Failed to start tv-kiosk:', err);
      app.exit(1);
    });
}
