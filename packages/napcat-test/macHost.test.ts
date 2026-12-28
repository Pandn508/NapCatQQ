import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { assertMacImages, assertMacRuntime, assertMacWorker, macMainExecutable } from '../napcat-core/helper/mac-host';
import { macUpdateManifest } from '../napcat-core/helper/mac-resources';
import fs from 'node:fs';

const host = path.resolve('fixture/QQ.app');
const update = path.resolve('fixture/versions/7.0.1-52892/QQUpdate.app');
const main = path.join(host, 'Contents/MacOS/QQ');
const helper = path.join(host, 'Contents/Frameworks/QQ Helper.app/Contents/MacOS/QQ Helper');
const app = { type: 'browser', execPath: main, versions: { electron: '40.0.0' }, env: {}, argv: [] };
const worker = { ...app, execPath: helper, type: 'utility', parentPort: {} };
const image = (bundle: string) => path.join(bundle, 'Contents/Frameworks/QQNT.framework/Versions/A/QQNT');
afterEach(() => vi.restoreAllMocks());

describe('Mac host safety', () => {
  it('identifies a helper in the base app while using the active update framework', () => {
    expect(macMainExecutable(helper)).toBe(main);
    expect(() => assertMacRuntime(app)).not.toThrow();
    expect(() => assertMacWorker(worker)).not.toThrow();
    expect(() => assertMacImages(update, [image(update)])).not.toThrow();
  });

  it('rejects a helper outside the application layout', () => {
    expect(() => macMainExecutable(path.join(host, 'QQ Helper'))).toThrow('invalid-helper-layout');
  });

  it('never enters native initialization on the desktop, even with an inherited port', () => {
    expect(() => assertMacWorker(app)).toThrow('worker-required');
    expect(() => assertMacWorker({ ...app, parentPort: {} })).toThrow('worker-required');
    expect(() => assertMacWorker({ ...worker, parentPort: undefined })).toThrow('worker-required');
  });

  it.each([
    { execPath: '/bin/node', versions: {} },
    { execPath: '/bin/Electron' },
    { type: 'renderer' },
    { env: { ELECTRON_RUN_AS_NODE: '1' } },
    { versions: {} },
  ])('blocks unsupported runtime %j', overrides => {
    expect(() => assertMacRuntime({ ...app, ...overrides })).toThrow('unsupported-runtime');
  });

  it('refuses the historical unsafe launch mode', () => {
    expect(() => assertMacRuntime({ ...app, argv: ['--no-sandbox'] })).toThrow('unsafe-host');
  });

  it('rejects missing, mixed and mismatched frameworks', () => {
    for (const list of [[], [image(host)], [image(host), image(update)], [image(update + '.other')]]) {
      expect(() => assertMacImages(update, list)).toThrow('framework-mismatch');
    }
  });

  it.each([host, update])('refuses even one already mapped component from %s', (bundle) => {
    expect(() => assertMacImages(update, [image(update), path.join(bundle, 'Contents/Resources/app/wrapper.node')]))
      .toThrow('component-already-loaded');
  });

  it('uses a container manifest only when the normal version lookup is empty', () => {
    const exists = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    expect(macUpdateManifest(host, 'existing')).toBe('existing');
    expect(exists).not.toHaveBeenCalled();
    expect(macUpdateManifest(host)).toBe(path.join(host, 'Library/Containers/com.tencent.qq/Data/Library/Application Support/QQ/versions/config.json'));
    exists.mockReturnValue(false);
    expect(macUpdateManifest(host)).toBeUndefined();
  });
});
