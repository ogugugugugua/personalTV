import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { app } from 'electron';
import {
  prepareElectronApp,
  startKioskApp,
} from '../../../apps/tv-kiosk/dist/main/main.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg || !arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      result[arg.slice(2, eq)] = arg.slice(eq + 1);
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

function sendJsonLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const args = parseArgs(process.argv.slice(2));
const controlSocketPath = args['control-socket'];
const objectsDir = args['objects-dir'];
const userDataDir = args['user-data-dir'];
const showWindow = args['show-window'] === 'true';

if (!controlSocketPath || !objectsDir || !userDataDir) {
  console.error('Missing required --control-socket, --objects-dir, or --user-data-dir');
  app.exit(2);
}

prepareElectronApp({ userDataDir });

const mediaResponses = [];

app.on('window-all-closed', () => {
  // Keep quit controlled by stdin driver command
});

let runtime;

startKioskApp({
  controlSocketPath,
  objectsDir,
  userDataDir,
  rendererDir: path.join(REPO_ROOT, 'apps/tv-kiosk/dist/renderer'),
  preloadPath: path.join(REPO_ROOT, 'apps/tv-kiosk/dist/preload.cjs'),
  showWindow,
  fullscreen: false,
  reconnectMinDelayMs: 80,
  reconnectMaxDelayMs: 250,
  onMediaResponse: (info) => {
    mediaResponses.push(info);
  },
  onRestartRequested: () => {
    sendJsonLine({ type: 'restart_requested' });
  },
})
  .then((started) => {
    runtime = started;
    sendJsonLine({ type: 'ready' });
  })
  .catch((err) => {
    sendJsonLine({
      type: 'fatal',
      error: err instanceof Error ? err.stack ?? err.message : String(err),
    });
    app.exit(1);
  });

async function readRendererSnapshot() {
  const domState = await runtime.window.webContents.executeJavaScript(`(() => {
    const appEl = document.getElementById('app');
    const videoEl = document.getElementById('player-video');
    const curtainEl = document.getElementById('curtain');
    const shelfCards = [...document.querySelectorAll('#shelf-list .shelf-card')].map((el) => ({
      focusId: el.dataset.focusId || '',
      focused: el.classList.contains('is-focused'),
    }));
    const curtainOpacity = curtainEl ? window.getComputedStyle(curtainEl).opacity : null;
    const revealedMediaTimeSec =
      curtainEl?.dataset.revealedMediaTimeSec !== undefined
        ? Number(curtainEl.dataset.revealedMediaTimeSec)
        : null;
    return {
      dataset: appEl ? { ...appEl.dataset } : {},
      curtainOpacity,
      revealedMediaTimeSec,
      sandbox: {
        hasRequire: typeof window.require !== 'undefined',
        hasProcess: typeof window.process !== 'undefined',
        hasModule: typeof window.module !== 'undefined',
        hasKioskBridge: typeof window.kioskBridge === 'object' && window.kioskBridge !== null,
      },
      video: videoEl
        ? {
            src: videoEl.currentSrc || videoEl.src || '',
            currentTime: videoEl.currentTime,
            duration: Number.isFinite(videoEl.duration) ? videoEl.duration : null,
            paused: videoEl.paused,
            ended: videoEl.ended,
            readyState: videoEl.readyState,
            networkState: videoEl.networkState,
            errorCode: videoEl.error ? videoEl.error.code : null,
          }
        : null,
      shelfCards,
    };
  })()`);

  return {
    ...domState,
    whitelist: runtime.whitelist.snapshot(),
    mediaResponses: [...mediaResponses],
    protocolMetrics: runtime.protocolHandler.getMetrics(),
  };
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let cmd;
  try {
    cmd = JSON.parse(trimmed);
  } catch (err) {
    sendJsonLine({ type: 'reply', id: null, ok: false, error: String(err) });
    return;
  }

  try {
    if (cmd.cmd === 'status') {
      const data = await readRendererSnapshot();
      sendJsonLine({ type: 'reply', id: cmd.id, ok: true, data });
      return;
    }

    if (cmd.cmd === 'waitForFrames') {
      const targetFrames = Number(cmd.count ?? 4);
      const data = await runtime.window.webContents.executeJavaScript(`(async () => {
        const video = document.getElementById('player-video');
        if (!video || typeof video.requestVideoFrameCallback !== 'function') {
          throw new Error('Missing requestVideoFrameCallback support');
        }
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for RVFC frames')), 5000);
          let count = 0;
          let firstTime = null;
          const step = (_now, metadata) => {
            if (firstTime === null) firstTime = metadata.mediaTime;
            count += 1;
            if (count >= ${JSON.stringify(targetFrames)}) {
              clearTimeout(timer);
              resolve({ frames: count, firstTime, lastTime: metadata.mediaTime });
              return;
            }
            video.requestVideoFrameCallback(step);
          };
          video.requestVideoFrameCallback(step);
        });
      })()`);
      sendJsonLine({ type: 'reply', id: cmd.id, ok: true, data });
      return;
    }

    if (cmd.cmd === 'key') {
      const key = String(cmd.key);
      await runtime.window.webContents.executeJavaScript(`(() => {
        const key = ${JSON.stringify(key)};
        window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true }));
      })()`);
      const data = await readRendererSnapshot();
      sendJsonLine({ type: 'reply', id: cmd.id, ok: true, data });
      return;
    }

    if (cmd.cmd === 'quit') {
      await runtime.close();
      sendJsonLine({ type: 'reply', id: cmd.id, ok: true, data: { closed: true } });
      app.exit(0);
      return;
    }

    sendJsonLine({ type: 'reply', id: cmd.id, ok: false, error: `Unknown cmd: ${cmd.cmd}` });
  } catch (err) {
    sendJsonLine({
      type: 'reply',
      id: cmd.id,
      ok: false,
      error: err instanceof Error ? err.stack ?? err.message : String(err),
    });
  }
});
