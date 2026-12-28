import { basename } from 'node:path';
import { MacHostError } from '@/napcat-core/helper/mac-resources';

// EX_CONFIG. This startup error cannot be repaired by re-spawning the same worker.
export const MAC_HOST_EXIT = 78;

export function workerExitAction (platform: NodeJS.Platform, intentional: boolean, nativeReady: boolean, code: unknown) {
  if (intentional || (platform === 'darwin' && code === 0)) return 'ignore';
  // A Node signal gives a null code, while Electron can report just a number.
  // Only a positive native-ready message permits normal crash recovery on Mac.
  if (platform === 'darwin' && (!nativeReady || code === MAC_HOST_EXIT)) return 'stop';
  return 'retry';
}

interface Runtime {
  platform: NodeJS.Platform;
  type?: string;
  execPath: string;
  versions: { [key: string]: string | undefined; };
  parentPort?: unknown;
}

function isUtilityWorker (runtime: Runtime) {
  return !!runtime.versions['electron'] && runtime.type === 'utility' &&
    basename(runtime.execPath) === 'QQ Helper' && !!runtime.parentPort;
}

// These flags may come from the inherited environment or the local .env.
export function assertMacRole (runtime: Runtime, env: NodeJS.ProcessEnv) {
  if (env['NAPCAT_DISABLE_MULTI_PROCESS'] === '1' || env['NAPCAT_DISABLE_MULTIPROCESSING'] === '1' ||
      env['NAPCAT_FORCE_NODE_PROCESS'] === '1' || env['ELECTRON_RUN_AS_NODE'] !== undefined) {
    throw new MacHostError('unsafe-process-mode');
  }
  const worker = env['NAPCAT_WORKER_PROCESS'] === '1';
  const browser = runtime.type === 'browser' && basename(runtime.execPath) === 'QQ' && !runtime.parentPort;
  if (worker ? !isUtilityWorker(runtime) : !browser) throw new MacHostError('invalid-process-role');
}

export function mayExitShell (runtime: Runtime, worker: boolean) {
  if (runtime.platform !== 'darwin') return true;
  if (worker && isUtilityWorker(runtime)) return true;
  // Never terminate an embedding desktop application on startup failure.
  return !runtime.type && !runtime.parentPort && !runtime.versions['electron'] &&
    ['node', 'nodejs'].includes(basename(runtime.execPath));
}
