import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { NTQQMsgApi } from '../napcat-core/apis/msg';
import { DeliveryHealth } from '../napcat-core/helper/delivery-health';
import { NTEventWrapper } from '../napcat-core/helper/event';
import { ChatType, SendStatusType, type Peer } from '../napcat-core/types/msg';
import { ContextMode, createContext } from '../napcat-onebot/helper/message-target';

const source = '80001';
const user = '90002';
const group: Peer = { chatType: ChatType.KCHATTYPEGROUP, peerUid: source };
const eventName = 'NodeIKernelMsgListener/onMsgInfoListUpdate';

function testApi (send: (notify: (status: SendStatusType, key?: string) => void) => unknown) {
  let listener: { onMsgInfoListUpdate: (records: unknown[]) => void; };
  let seq = 0;
  const service = {
    addKernelMsgListener (value: typeof listener) { listener = value; },
    generateMsgUniqueId: () => String(++seq),
    sendMsg (_: string, peer: Peer) {
      return send((status, key = peer.guildId) =>
        listener.onMsgInfoListUpdate([{ guildId: key, sendStatus: status, msgId: '42' }]));
    },
  };
  const session = {
    getMsgService: () => service,
    getMSFService: () => ({ getServerTime: () => '0' }),
  };
  const eventWrapper = new NTEventWrapper(session as never);
  const api = new NTQQMsgApi({ session, logger: { logWarn () {} } } as never, { eventWrapper } as never);
  const pending = () => (eventWrapper as unknown as { EventTask: Map<string, unknown>; }).EventTask.size;
  return { api, eventWrapper, pending };
}

describe('send receipts', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('waits for the API response, does not mutate the supplied peer, and cleans up', async () => {
    const { api, pending } = testApi(notify => {
      notify(SendStatusType.KSEND_STATUS_SUCCESS);
      return new Promise(resolve => setTimeout(() => resolve({ result: 0 }), 5));
    });
    const response = api.sendMsg(group, [], 50);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(pending(), 1);
    await vi.advanceTimersByTimeAsync(4);
    assert.equal((await response).msgId, '42');
    assert.equal(group.guildId, undefined);
    assert.equal(pending(), 0);
    assert.equal(vi.getTimerCount(), 0);
  });

  it('never reports success if an early success event conflicts with the service result', async () => {
    const { api, pending } = testApi(notify => {
      notify(SendStatusType.KSEND_STATUS_SUCCESS);
      return Promise.resolve({ result: 1 });
    });
    await assert.rejects(api.sendMsg(group, []), /冲突/);
    assert.equal(api.delivery.snapshot().last_result, 'conflict');
    assert.equal(pending(), 0);
  });

  it('does not accept two different final message IDs for the same request', async () => {
    const { api, eventWrapper, pending } = testApi(notify => {
      notify(SendStatusType.KSEND_STATUS_SUCCESS);
      void eventWrapper.dispatcherListener('NodeIKernelMsgListener', 'onMsgInfoListUpdate', [
        { guildId: '1', sendStatus: SendStatusType.KSEND_STATUS_SUCCESS, msgId: '43' },
      ]);
      return { result: 0 };
    });
    await assert.rejects(api.sendMsg(group, []), /冲突/);
    assert.equal(pending(), 0);
  });

  it('times out a stuck recovery lookup and never sends when it resolves late', async () => {
    let calls = 0;
    const { api, pending } = testApi(() => {
      calls++;
      return { result: 1 };
    });
    for (let i = 0; i < 3; i++) await assert.rejects(api.sendMsg(group, []));
    await vi.advanceTimersByTimeAsync(60_000);
    let release!: (id: string) => void;
    api.generateMsgUniqueId = () => new Promise<string>(resolve => { release = resolve; });
    const check = assert.rejects(api.sendMsg(group, [], 20), /准备超时/);
    await vi.advanceTimersByTimeAsync(20);
    await check;
    release('4');
    await vi.advanceTimersByTimeAsync(100);
    assert.equal(api.delivery.snapshot().state, 'paused');
    assert.equal(calls, 3);
    assert.equal(pending(), 0);
    assert.equal(vi.getTimerCount(), 0);
  });

  it('recognizes explicit failure without waiting for the timeout', async () => {
    const { api, pending } = testApi(notify => {
      notify(SendStatusType.KSEND_STATUS_FAILED);
      return { result: 0 };
    });
    await assert.rejects(api.sendMsg(group, []), /发送失败/);
    assert.equal(api.delivery.snapshot().last_result, 'failed');
    assert.equal(pending(), 0);
    assert.equal(vi.getTimerCount(), 0);
  });

  it('ignores unrelated receipts and waits for final confirmation after NOSEQ', async () => {
    const { api, pending } = testApi(notify => {
      notify(SendStatusType.KSEND_STATUS_FAILED, 'unrelated');
      notify(SendStatusType.KSEND_STATUS_SUCCESS_NOSEQ);
      setTimeout(() => notify(SendStatusType.KSEND_STATUS_SUCCESS), 5);
      return { result: 0 };
    });
    const result = api.sendMsg(group, [], 10);
    await vi.advanceTimersByTimeAsync(5);
    assert.equal((await result).msgId, '42');
    assert.equal(pending(), 0);
  });

  it('cleans up without a subsequent event, including an unconfirmed sequence', async () => {
    const { api, pending } = testApi(notify => {
      notify(SendStatusType.KSEND_STATUS_SUCCESS_NOSEQ);
      return { result: 0 };
    });
    const check = assert.rejects(api.sendMsg(group, [], 10), /超时/);
    await vi.advanceTimersByTimeAsync(10);
    await check;
    assert.equal(api.delivery.snapshot().last_result, 'no_sequence');
    assert.equal(pending(), 0);
    assert.equal(vi.getTimerCount(), 0);
  });

  it('reclaims requests on sync and async errors', async () => {
    for (const fail of [() => { throw new Error('sync'); }, () => Promise.reject(new Error('async'))]) {
      const { api, pending } = testApi(fail);
      await assert.rejects(api.sendMsg(group, []), /sync/);
      assert.equal(pending(), 0);
      assert.equal(vi.getTimerCount(), 0);
    }
  });

  it('isolates failing listeners and retains legacy partial-batch behavior', async () => {
    const { eventWrapper, pending } = testApi(() => null);
    const error = assert.rejects(eventWrapper.registerListen(eventName, () => { throw new Error('check'); }), /check/);
    const partial = eventWrapper.registerListen(eventName, () => true, 2, 10);
    await eventWrapper.dispatcherListener('NodeIKernelMsgListener', 'onMsgInfoListUpdate', []);
    await error;
    assert.equal(pending(), 1);
    await vi.advanceTimersByTimeAsync(10);
    assert.deepEqual(await partial, [[]]);
    assert.equal(pending(), 0);
  });
});

describe('delivery pause', () => {
  it('admits just one fresh probe and ignores stale in-flight completions', async () => {
    vi.useFakeTimers();
    try {
      const health = new DeliveryHealth();
      let warnCount = 0;
      const warn = () => { warnCount++; };
      let complete!: () => void;
      const delayed = () => new Promise<void>(resolve => { complete = resolve; });
      const stale = health.track(delayed, warn);
      for (let i = 0; i < 3; i++) {
        await assert.rejects(health.track(async () => { throw new Error('no ack'); }, warn), /no ack/);
      }
      complete();
      await stale;
      assert.equal(warnCount, 1);
      assert.equal(health.snapshot().state, 'paused');
      assert.equal(health.good, false);
      await vi.advanceTimersByTimeAsync(59_999);
      await assert.rejects(health.track(async () => 0, warn), /暂停/);
      await vi.advanceTimersByTimeAsync(1);
      assert.equal(health.snapshot().state, 'awaiting_probe');
      const probe = health.track(delayed, warn);
      await assert.rejects(health.track(async () => 0, warn), /暂停/);
      complete();
      await probe;
      assert.equal(health.snapshot().state, 'healthy');
      assert.equal(health.good, true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('private destination safety', () => {
  function targetCore (uid: string, buddy: boolean) {
    return { apis: {
      UserApi: { getUidByUinV2: async () => uid },
      FriendApi: { isBuddy: async () => buddy },
    } } as never;
  }
  const both = { user_id: user, group_id: source };

  it('never uses the source group as a fallback for an unresolved user', async () => {
    for (const invalid of ['', '0', ' ']) {
      await assert.rejects(createContext(targetCore(invalid, false), both, ContextMode.Private), /取消/);
    }
  });

  it('rejects conflicting, ambiguous or missing destinations', async () => {
    const core = targetCore('u_example', false);
    await assert.rejects(createContext(core, both), /明确/);
    await assert.rejects(createContext(core, { ...both, message_type: 'group' }, ContextMode.Private), /不一致/);
    await assert.rejects(createContext(core, { group_id: source }, ContextMode.Private), /user_id/);
  });

  it('preserves group replies and separates friend and temporary destinations', async () => {
    const core = targetCore('u_example', false);
    assert.deepEqual(await createContext(core, both, ContextMode.Group), group);
    assert.deepEqual(await createContext(core, { ...both, message_type: 'private' }), {
      chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP, peerUid: 'u_example', guildId: source,
    });
    const friend = await createContext(targetCore('u_friend', true), both, ContextMode.Private);
    assert.equal(friend.chatType, ChatType.KCHATTYPEC2C);
    assert.equal(friend.peerUid, 'u_friend');
  });
});
