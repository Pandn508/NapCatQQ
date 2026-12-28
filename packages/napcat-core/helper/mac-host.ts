import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { getQQVersionConfigPath } from 'napcat-common/src/helper';
import { MacHostError, macUpdateManifest, resolveMacResources, type MacResources } from './mac-resources';

interface Runtime {
  execPath: string;
  type?: string;
  parentPort?: unknown;
  versions: { [key: string]: string | undefined; };
  env: NodeJS.ProcessEnv;
  argv: string[];
}

export function assertMacRuntime (runtime: Runtime = process) {
  if (!runtime.versions['electron'] || runtime.env['ELECTRON_RUN_AS_NODE'] !== undefined ||
      !((runtime.type === 'browser' && path.basename(runtime.execPath) === 'QQ') ||
        (runtime.type === 'utility' && path.basename(runtime.execPath) === 'QQ Helper'))) {
    throw new MacHostError('unsupported-runtime');
  }
  if (runtime.argv.includes('--no-sandbox')) throw new MacHostError('unsafe-host');
}

// Host validation is deliberately separate from worker validation. The main
// application may supervise a worker, but must never run a native probe itself.
export function assertMacWorker (runtime: Runtime = process) {
  assertMacRuntime(runtime);
  if (runtime.type !== 'utility' || !runtime.parentPort) throw new MacHostError('worker-required');
}

export function macMainExecutable (exec: string) {
  const host = path.resolve(path.dirname(exec), '../../../../MacOS/QQ');
  if (exec !== path.resolve(path.dirname(host), '../Frameworks/QQ Helper.app/Contents/MacOS/QQ Helper')) {
    throw new MacHostError('invalid-helper-layout');
  }
  return host;
}

function verifyBundle (bundle: string, identifier: string) {
  // Package and updater must both be intact Tencent-signed bundles.
  const requirement = 'anchor apple generic and certificate leaf[subject.OU] = "FN2V63AD2J" and identifier "' + identifier + '"';
  try {
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, bundle],
      { stdio: 'ignore', timeout: 15000, env: {} });
  } catch {
    throw new MacHostError('unverified-bundle');
  }
}

export function assertMacImages (bundle: string, images: readonly string[]) {
  // A second registration is unsafe even when both files claim the same version.
  const frameworks = new Set(images.filter(p => path.basename(p) === 'QQNT'));
  if (frameworks.size !== 1 ||
      ![...frameworks][0]?.startsWith(path.join(bundle, 'Contents/Frameworks/QQNT.framework/'))) {
    throw new MacHostError('framework-mismatch');
  }
  if (images.some(p => path.basename(p) === 'wrapper.node')) throw new MacHostError('component-already-loaded');
}

function currentImages (): string[] {
  // Limit the query to mapped executable files in this process. Never log paths.
  try {
    const names = execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(process.pid), '-d', 'txt', '-Fn'],
      { encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: {} });
    return names.split('\n').filter(line => line.startsWith('n/')).map(line => line.slice(1));
  } catch {
    throw new MacHostError('cannot-check-host');
  }
}

function verifyMacHost (info: MacResources) {
  assertMacWorker();
  verifyBundle(info.host, 'com.tencent.qq');
  if (info.bundle !== info.host) verifyBundle(info.bundle, 'com.tencent.qq.qqupdate');
  assertMacImages(info.bundle, currentImages());
}

let attempted = false;

export function loadInMacHost<T> (original: MacResources, load: (file: string) => T): T {
  assertMacWorker();
  if (attempted) throw new MacHostError('repeat-initialization');
  // Re-resolve at the load boundary: updates can change during asynchronous startup.
  const exec = macMainExecutable(process.execPath);
  const resolve = () => resolveMacResources(exec, macUpdateManifest(os.homedir(), getQQVersionConfigPath(exec)), process.env);
  const check = (next: MacResources) => {
    if (next.identity !== original.identity || next.host !== original.host || next.bundle !== original.bundle ||
        next.wrapper !== original.wrapper || next.packageInfo.version !== original.packageInfo.version) {
      throw new MacHostError('resources-changed');
    }
    return next;
  };
  const current = check(resolve());
  verifyMacHost(current);
  check(resolve());
  attempted = true;
  try {
    return load(current.wrapper);
  } catch {
    throw new MacHostError('native-load-failed');
  }
}
