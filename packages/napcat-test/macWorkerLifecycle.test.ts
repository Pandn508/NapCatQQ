import { describe, expect, test } from 'vitest';
import { assertMacRole, MAC_HOST_EXIT, mayExitShell, workerExitAction } from '../napcat-shell/worker-lifecycle';

const desktop = { platform: 'darwin', type: 'browser', execPath: '/app/QQ', versions: { electron: '40.0.0' } } as const;
const utility = { ...desktop, type: 'utility', execPath: '/app/QQ Helper', parentPort: {} };
const workerEnv = { NAPCAT_WORKER_PROCESS: '1' };

describe('macOS Worker startup policy', () => {
  test.each([null, undefined, -11, 1, 134, 139])('does not retry before native-ready, exit %s', code => {
    expect(workerExitAction('darwin', false, false, code)).toBe('stop');
  });

  test('retains runtime recovery, but a replacement must signal its own readiness', () => {
    expect(workerExitAction('darwin', false, true, null)).toBe('retry');
    expect(workerExitAction('darwin', false, false, null)).toBe('stop');
    expect(workerExitAction('darwin', false, true, MAC_HOST_EXIT)).toBe('stop');
  });

  test('an intentional shutdown or user restart does not trigger independent recovery', () => {
    expect(workerExitAction('darwin', true, true, null)).toBe('ignore');
    expect(workerExitAction('darwin', true, false, MAC_HOST_EXIT)).toBe('ignore');
    expect(workerExitAction('darwin', false, false, 0)).toBe('ignore');
    expect(workerExitAction('darwin', false, true, 0)).toBe('ignore');
  });

  test.each(['linux', 'win32'] as const)('preserves existing %s recovery', platform => {
    expect(workerExitAction(platform, false, false, null)).toBe('retry');
    expect(workerExitAction(platform, false, false, MAC_HOST_EXIT)).toBe('retry');
    expect(workerExitAction(platform, false, true, 0)).toBe('retry');
  });

  test.each(['NAPCAT_DISABLE_MULTI_PROCESS', 'NAPCAT_DISABLE_MULTIPROCESSING', 'NAPCAT_FORCE_NODE_PROCESS', 'ELECTRON_RUN_AS_NODE'])(
    'rejects %s even on a valid macOS desktop', flag => {
      expect(() => assertMacRole(desktop, { [flag]: '1' })).toThrow('unsafe-process-mode');
      expect(() => assertMacRole(utility, { ...workerEnv, [flag]: '1' })).toThrow('unsafe-process-mode');
    }
  );

  test('only accepts the matching browser or utility role', () => {
    expect(() => assertMacRole(desktop, {})).not.toThrow();
    expect(() => assertMacRole(utility, workerEnv)).not.toThrow();
    expect(() => assertMacRole(desktop, workerEnv)).toThrow('invalid-process-role');
    expect(() => assertMacRole(utility, {})).toThrow('invalid-process-role');
    expect(() => assertMacRole({ ...utility, parentPort: undefined }, workerEnv)).toThrow('invalid-process-role');
    expect(() => assertMacRole({ ...utility, execPath: '/app/QQ' }, workerEnv)).toThrow('invalid-process-role');
    expect(() => assertMacRole({ ...utility, type: 'browser' }, workerEnv)).toThrow('invalid-process-role');
  });

  test('does not exit the host on errors, even if the worker environment flag is inherited', () => {
    expect(mayExitShell(desktop, false)).toBe(false);
    expect(mayExitShell(desktop, true)).toBe(false);
    expect(mayExitShell({ ...desktop, versions: {} }, false)).toBe(false);
    expect(mayExitShell({ ...desktop, parentPort: {} }, true)).toBe(false);
    expect(mayExitShell(utility, false)).toBe(false);
    expect(mayExitShell(utility, true)).toBe(true);
    expect(mayExitShell({ ...utility, parentPort: undefined }, true)).toBe(false);
    expect(mayExitShell({ ...desktop, execPath: '/bin/node', versions: {} }, false)).toBe(false);
    expect(mayExitShell({ platform: 'darwin', execPath: '/bin/node', versions: {} }, false)).toBe(true);
  });
});
