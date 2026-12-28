import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const system = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync: system }));

let temp: string;
let main: string;
let update: string;
let config: string;
let wrapper: string;
let images: string;
const env: NodeJS.ProcessEnv = {};

beforeEach(() => {
  vi.resetModules();
  temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-load-')));
  const host = path.join(temp, 'QQ.app');
  const helper = path.join(host, 'Contents/Frameworks/QQ Helper.app/Contents/MacOS/QQ Helper');
  main = path.join(host, 'Contents/MacOS/QQ');
  config = path.join(temp, 'versions/config.json');
  update = path.join(temp, 'versions/7.0.1-52892/QQUpdate.app');
  wrapper = path.join(update, 'Contents/Resources/app/wrapper.node');
  images = 'n' + path.join(update, 'Contents/Frameworks/QQNT.framework/Versions/A/QQNT') + '\n';
  const put = (file: string, value: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  put(main, 'fixture');
  put(helper, 'fixture');
  put(config, JSON.stringify({ curVersion: '7.0.1-52892' }));
  put(path.join(host, 'Contents/Resources/app/package.json'), JSON.stringify({ version: '6.9.98-51102' }));
  put(path.join(update, 'Contents/Resources/app/package.json'), JSON.stringify({
    version: '7.0.1-52892', buildVersion: '52892', platform: 'darwin',
  }));
  put(wrapper, 'plain text');
  env['NAPCAT_QQ_VERSION_CONFIG_PATH'] = config;
  system.mockReset().mockImplementation((file: string) => file === '/usr/sbin/lsof' ? images : '');
  const mockProcess = Object.create(process, {
    versions: { value: { electron: '40.0.0' } },
    type: { value: 'utility' },
    execPath: { value: helper },
    env: { value: env },
    parentPort: { value: {} },
    argv: { value: [] },
  });
  vi.stubGlobal('process', mockProcess);
});

afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(temp, { recursive: true, force: true });
});

async function setup () {
  const { loadInMacHost } = await import('../napcat-core/helper/mac-host');
  const { resolveMacResources } = await import('../napcat-core/helper/mac-resources');
  const snapshot = resolveMacResources(main, config, env);
  const load = vi.fn((file: string) => file);
  return { load, run: () => loadInMacHost(snapshot, load) };
}

it('requires both signature checks and the matching in-process image before calling the loader once', async () => {
  const { load, run } = await setup();
  expect(run()).toBe(wrapper);
  expect(system.mock.calls.map(args => args[0])).toEqual(['/usr/bin/codesign', '/usr/bin/codesign', '/usr/sbin/lsof']);
  expect(system.mock.calls[1]![1].at(-1)).toBe(update);
  expect(() => run()).toThrow('repeat-initialization');
  expect(load).toHaveBeenCalledTimes(1);
});

it('refuses a replaced component while verifying the host', async () => {
  const { load, run } = await setup();
  system.mockImplementationOnce(() => fs.appendFileSync(wrapper, 'changed'));
  expect(run).toThrow('resources-changed');
  expect(load).not.toHaveBeenCalled();
});

it('does not proceed if signatures fail or a previous component is already loaded', async () => {
  const { load, run } = await setup();
  system.mockImplementationOnce(() => { throw new Error('private-path'); });
  expect(run).toThrow('unverified-bundle');
  images += 'n' + wrapper + '\n';
  expect(run).toThrow('component-already-loaded');
  expect(load).not.toHaveBeenCalled();
});

it('does not retry a failed native load or print its arguments', async () => {
  const { load, run } = await setup();
  load.mockImplementationOnce(() => { throw new Error('private-path'); });
  expect(run).toThrow(/^\[Mac QQ\] native-load-failed$/);
  expect(run).toThrow('repeat-initialization');
  expect(load).toHaveBeenCalledTimes(1);
});
