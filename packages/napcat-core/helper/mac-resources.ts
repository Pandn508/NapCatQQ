import fs from 'node:fs';
import path from 'node:path';
import type { QQPackageInfoType, QQVersionConfigType } from 'napcat-common/src/types';

export class MacHostError extends Error {
  readonly code = 'ERR_NAPCAT_MAC_HOST';
  constructor (readonly reason: string) {
    super('[Mac QQ] ' + reason);
  }
}

export interface MacResources {
  host: string;
  bundle: string;
  packagePath: string;
  packageInfo: QQPackageInfoType;
  wrapper: string;
  major: string;
  config?: QQVersionConfigType;
  configPath?: string;
  identity: string;
}

function metadata (file: string) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Never include paths or file contents in startup errors. */ }
  throw new MacHostError('invalid-metadata');
}

function canonical (file: string) {
  try {
    return fs.realpathSync(file);
  } catch {
    throw new MacHostError('missing-resource');
  }
}

function fileIdentity (file: string) {
  try {
    const st = fs.statSync(file, { bigint: true });
    return [st.dev, st.ino, st.size, st.ctimeNs].join(':');
  } catch {
    throw new MacHostError('missing-resource');
  }
}

export function macUpdateManifest (home: string, existing?: string) {
  // Depending on how QQ is packaged, HOME can already be the container root.
  if (existing) return existing;
  const file = path.join(home, 'Library/Containers/com.tencent.qq/Data/Library/Application Support/QQ/versions/config.json');
  return fs.existsSync(file) ? file : undefined;
}

function assertFile (file: string, override?: string) {
  const real = canonical(file);
  try {
    if (real === file && fs.statSync(real).isFile()) {
      if (override === undefined || (path.isAbsolute(override) && canonical(override) === real)) return;
      throw new MacHostError('resource-conflict');
    }
  } catch (error) {
    if (error instanceof MacHostError) throw error;
  }
  throw new MacHostError('noncanonical-resource');
}

// Resolve a single snapshot. An explicit override is a consistency check, never
// permission to combine a different package or native module with this host.
export function resolveMacResources (
  executable: string, configPath: string | undefined, overrides: NodeJS.ProcessEnv
): MacResources {
  if (!path.isAbsolute(executable) || path.basename(executable) !== 'QQ') throw new MacHostError('unsupported-executable');
  const main = canonical(executable);
  const host = path.resolve(main, '../../..');
  if (main !== path.join(host, 'Contents/MacOS/QQ') || !host.endsWith('.app')) throw new MacHostError('invalid-host-layout');
  const config: QQVersionConfigType | undefined = configPath ? metadata(configPath) : undefined;
  const valid = /^\d+\.\d+\.\d+-\d+$/;
  if (config && (typeof config.curVersion !== 'string' || !valid.test(config.curVersion))) {
    throw new MacHostError('invalid-update-version');
  }

  let bundle = host;
  if (config && configPath) {
    const baseInfo = metadata(path.join(host, 'Contents/Resources/app/package.json'));
    const update = path.join(path.dirname(canonical(configPath)), config.curVersion, 'QQUpdate.app');
    if (baseInfo.version !== config.curVersion || fs.existsSync(update)) {
      if (canonical(update) !== update) throw new MacHostError('noncanonical-update');
      bundle = update;
    }
  }
  const resources = path.join(bundle, 'Contents/Resources/app');
  const packagePath = path.join(resources, 'package.json');
  const wrapper = path.join(resources, 'wrapper.node');
  const major = path.join(resources, 'major.node');
  assertFile(packagePath, overrides['NAPCAT_QQ_PACKAGE_INFO_PATH']);
  assertFile(wrapper, overrides['NAPCAT_WRAPPER_PATH']);
  if (fs.existsSync(major)) assertFile(major);
  const packageInfo: QQPackageInfoType = metadata(packagePath);
  const version = packageInfo.version;
  // Mac QQ universal bundles can advertise x64 even with arm64 executables.
  if (packageInfo.platform !== 'darwin' || typeof version !== 'string' || !valid.test(version) ||
      (typeof packageInfo.buildVersion !== 'string' && !Number.isSafeInteger(packageInfo.buildVersion)) ||
      String(packageInfo.buildVersion) !== version.split('-')[1] || (config && config.curVersion !== version)) {
    throw new MacHostError('version-mismatch');
  }
  const identity = [main, packagePath, wrapper].map(fileIdentity).join('|');
  return { host, bundle, packagePath, packageInfo, wrapper, major, config, configPath, identity };
}
