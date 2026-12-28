import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MacHostError, resolveMacResources } from '../napcat-core/helper/mac-resources';

const baseVersion = '6.9.98-51102';
const activeVersion = '7.0.1-52892';

function resources (bundle: string) {
  const dir = path.join(bundle, 'Contents', 'Resources', 'app');
  return {
    bundle,
    packagePath: path.join(dir, 'package.json'),
    wrapper: path.join(dir, 'wrapper.node'),
    major: path.join(dir, 'major.node'),
  };
}

function writeBundle (bundle: string, version: string) {
  const files = resources(bundle);
  fs.mkdirSync(path.dirname(files.packagePath), { recursive: true });
  fs.writeFileSync(files.packagePath, JSON.stringify({
    platform: 'darwin', version, buildVersion: version.split('-')[1], arch: 'x64',
  }));
  fs.writeFileSync(files.wrapper, 'fixture only');
  return files;
}

function expectHostError (run: () => unknown, reason: string) {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(MacHostError);
    // A failure surfaced to the launcher must not disclose paths or file contents.
    expect(err).toMatchObject({ code: 'ERR_NAPCAT_MAC_HOST', reason, message: '[Mac QQ] ' + reason });
    return;
  }
  throw new Error('Expected a MacHostError for ' + reason);
}

describe('Mac QQ resource snapshot', () => {
  let root: string;
  let base: ReturnType<typeof resources>;
  let update: ReturnType<typeof resources>;
  let executable: string;
  let manifest: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'napcat-mac-resources-')));
    base = writeBundle(path.join(root, 'QQ.app'), baseVersion);
    executable = path.join(base.bundle, 'Contents', 'MacOS', 'QQ');
    fs.mkdirSync(path.dirname(executable));
    fs.writeFileSync(executable, 'fixture only');
    manifest = path.join(root, 'versions', 'config.json');
    fs.mkdirSync(path.dirname(manifest));
    fs.writeFileSync(manifest, JSON.stringify({ curVersion: activeVersion }));
    update = resources(path.join(root, 'versions', activeVersion, 'QQUpdate.app'));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('selects the complete active update, ignoring newer inactive bundles and base resources', () => {
    writeBundle(update.bundle, activeVersion);
    writeBundle(path.join(root, 'versions', '7.0.6-55723', 'QQUpdate.app'), '7.0.6-55723');
    fs.writeFileSync(base.major, 'base only');
    const result = resolveMacResources(executable, manifest, {});
    expect(result).toMatchObject({
      ...update,
      host: base.bundle,
      configPath: manifest,
      config: { curVersion: activeVersion },
      packageInfo: { version: activeVersion, buildVersion: '52892' },
    });
    expect(fs.existsSync(result.major)).toBe(false);
  });

  it('keeps a standalone app self-contained when no manifest is provided', () => {
    writeBundle(update.bundle, activeVersion);
    const result = resolveMacResources(executable, undefined, {});
    expect(result).toMatchObject({ ...base, host: base.bundle, packageInfo: { version: baseVersion } });
    expect(result.config).toBeUndefined();
    expect(result.configPath).toBeUndefined();
  });

  it('uses the matching base only when the selected update is absent', () => {
    writeBundle(base.bundle, activeVersion);
    expect(resolveMacResources(executable, manifest, {})).toMatchObject(base);
    writeBundle(update.bundle, activeVersion);
    expect(resolveMacResources(executable, manifest, {})).toMatchObject(update);
  });

  it('accepts numeric build metadata and matching explicit paths', () => {
    writeBundle(update.bundle, activeVersion);
    fs.writeFileSync(update.packagePath, JSON.stringify({ platform: 'darwin', version: activeVersion, buildVersion: 52892 }));
    fs.writeFileSync(update.major, 'fixture only');
    expect(resolveMacResources(executable, manifest, {
      NAPCAT_QQ_PACKAGE_INFO_PATH: update.packagePath,
      NAPCAT_WRAPPER_PATH: update.wrapper,
    })).toMatchObject(update);
  });

  it('rejects mixing either path with a second bundle even at the same version', () => {
    writeBundle(base.bundle, activeVersion);
    writeBundle(update.bundle, activeVersion);
    for (const overrides of [
      { NAPCAT_QQ_PACKAGE_INFO_PATH: base.packagePath },
      { NAPCAT_WRAPPER_PATH: base.wrapper },
      { NAPCAT_WRAPPER_PATH: 'wrapper.node' },
    ]) {
      expectHostError(() => resolveMacResources(executable, manifest, overrides), 'resource-conflict');
    }
  });

  it.each(['not-json-private-marker', 'null', '[]', 'false'])('rejects invalid metadata %s', (raw) => {
    fs.writeFileSync(manifest, raw);
    expectHostError(() => resolveMacResources(executable, manifest, {}), 'invalid-metadata');
    fs.writeFileSync(base.packagePath, raw);
    expectHostError(() => resolveMacResources(executable, undefined, {}), 'invalid-metadata');
  });

  it.each([undefined, null, 52892, '../7.0.1-52892', '7.0.1', '7x0x1-52892', '7.0.1-52892/other'])(
    'rejects an invalid update selector %s before resolving files',
    (curVersion) => {
      fs.writeFileSync(manifest, JSON.stringify({ curVersion }));
      expectHostError(() => resolveMacResources(executable, manifest, {}), 'invalid-update-version');
    }
  );

  it.each([
    { platform: 'linux', version: activeVersion, buildVersion: '52892' },
    { platform: 'darwin', version: activeVersion, buildVersion: '51102' },
    { platform: 'darwin', version: activeVersion, buildVersion: ['52892'] },
    { platform: 'darwin', version: baseVersion, buildVersion: '51102' },
    { platform: 'darwin', version: activeVersion },
  ])('rejects conflicting update metadata %j', (info) => {
    writeBundle(update.bundle, activeVersion);
    fs.writeFileSync(update.packagePath, JSON.stringify(info));
    expectHostError(() => resolveMacResources(executable, manifest, {}), 'version-mismatch');
  });

  it('never falls back to the wrong base when the selected update is absent or incomplete', () => {
    expectHostError(() => resolveMacResources(executable, manifest, {}), 'missing-resource');
    for (const file of [update.packagePath, update.wrapper]) {
      writeBundle(update.bundle, activeVersion);
      fs.unlinkSync(file);
      expectHostError(() => resolveMacResources(executable, manifest, {}), 'missing-resource');
    }
  });

  it('rejects a directory in place of a native file', () => {
    writeBundle(update.bundle, activeVersion);
    fs.mkdirSync(update.major);
    expectHostError(() => resolveMacResources(executable, manifest, {}), 'noncanonical-resource');
  });

  it('rejects a selected update redirected to another bundle', () => {
    const other = writeBundle(path.join(root, 'other.app'), activeVersion);
    fs.mkdirSync(path.dirname(update.bundle), { recursive: true });
    fs.symlinkSync(other.bundle, update.bundle, 'junction');
    expectHostError(() => resolveMacResources(executable, manifest, {}), 'noncanonical-update');
  });

  it('rejects relative executables, unrelated runtimes and malformed bundle layouts', () => {
    for (const exe of ['QQ', path.join(root, 'Electron')]) {
      expectHostError(() => resolveMacResources(exe, undefined, {}), 'unsupported-executable');
    }
    const misplaced = path.join(root, 'QQ');
    fs.writeFileSync(misplaced, 'fixture only');
    expectHostError(() => resolveMacResources(misplaced, undefined, {}), 'invalid-host-layout');
  });
});
