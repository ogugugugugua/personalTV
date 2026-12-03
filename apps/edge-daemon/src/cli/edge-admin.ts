import { randomUUID } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { LicenseStateSchema, MAX_NDJSON_LINE_BYTES } from '@laodou/contracts';
import {
  AdminResponseSchema,
  attachBoundedNdjsonReader,
  type AdminRequest,
} from '../rpc/unix-rpc-server.js';

export function resolveDefaultAdminSocketPath(): string {
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/tmp/laodou-tv-${process.getuid?.() ?? 0}`;
  return path.join(runtimeDir, 'laodou-tv', 'admin.sock');
}

export async function sendAdminRequest(
  socketPath: string,
  request: AdminRequest,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error(`Admin RPC timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    const finish = (err: Error | null, res?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(res ?? {});
    };

    socket.on('error', (err) => finish(err));
    socket.on('close', () => finish(new Error('Admin socket closed before response arrived')));

    attachBoundedNdjsonReader(
      socket,
      async (line) => {
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        const parsed = AdminResponseSchema.safeParse(raw);
        if (!parsed.success) {
          finish(new Error('Invalid admin response payload'));
          return;
        }
        if (!parsed.data.ok) {
          finish(new Error(parsed.data.error));
          return;
        }
        finish(null, parsed.data.result);
      },
      () => {
        finish(new Error(`Admin response exceeded ${MAX_NDJSON_LINE_BYTES} bytes`));
      },
    );

    socket.on('connect', () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
  });
}

async function runCli(): Promise<void> {
  const [, , command, ...args] = process.argv;
  const adminSocketPath = process.env.LAODOU_ADMIN_SOCKET ?? resolveDefaultAdminSocketPath();

  if (command === 'authorize-source' && args.length >= 4) {
    const [sourceKey, displayName, rawLicenseState, ...noteParts] = args;
    const parsedLicense = LicenseStateSchema.safeParse(rawLicenseState);
    if (!parsedLicense.success) {
      throw new Error(`Invalid licenseState "${rawLicenseState}"`);
    }
    const res = await sendAdminRequest(adminSocketPath, {
      method: 'authorize_source',
      requestId: randomUUID(),
      sourceKey: sourceKey!,
      displayName: displayName!,
      licenseState: parsedLicense.data,
      permissionNote: noteParts.join(' '),
    });
    console.log(JSON.stringify(res));
    return;
  }

  if (command === 'import' && args[0]) {
    const res = await sendAdminRequest(adminSocketPath, {
      method: 'import_batch',
      requestId: randomUUID(),
      batchId: args[0],
    });
    console.log(JSON.stringify(res));
    return;
  }

  if (command === 'backup' && args[0]) {
    const res = await sendAdminRequest(adminSocketPath, {
      method: 'backup_db',
      requestId: randomUUID(),
      destPath: args[0],
    });
    console.log(JSON.stringify(res));
    return;
  }

  console.error(
    'Usage: edge-admin <authorize-source <sourceKey> <displayName> <licenseState> <permissionNote> | import <batchId> | backup <destPath>>',
  );
  process.exit(2);
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('edge-admin.js') || process.argv[1].endsWith('edge-admin.ts'));

if (isEntrypoint) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
