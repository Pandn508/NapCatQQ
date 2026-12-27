import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { NTQQMsgApi } from '../napcat-core/apis/msg';
import { DeliveryHealth } from '../napcat-core/helper/delivery-health';
import { NTEventError, NTEventWrapper } from '../napcat-core/helper/event';
import { ChatType, SendStatusType, type Peer } from '../napcat-core/types/msg';
import { ContextMode, createContext, privateUploadTarget } from '../napcat-onebot/helper/message-target';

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

  it('cancels the disconnected caller at the final native boundary only', async () => {
    let open = true;
    let submitted = 0;
    const { api } = testApi(notify => {
      submitted++;
      notify(SendStatusType.KSEND_STATUS_SUCCESS);
      return { result: 0 };
    });
    const old = api.delivery.withConnection(() => open, () => api.sendMsg(group, []));
    open = false;
    const fresh = api.delivery.withConnection(() => true, () => api.sendMsg(group, []));
    await assert.rejects(old, /取消/);
    assert.equal((await fresh).msgId, '42');
    assert.equal(submitted, 1);
  });

  it('keeps a matching receipt if the connection closed after native submission', async () => {
    let open = true;
    const { api } = testApi(notify => {
      open = false;
      notify(SendStatusType.KSEND_STATUS_SUCCESS);
      return { result: 0 };
    });
    await api.delivery.withConnection(() => open, () => api.sendMsg(group, []));
    assert.equal(api.delivery.snapshot().last_result, 'confirmed');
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
    assert.equal(api.delivery.snapshot().paused_targets, 1);
    assert.equal(api.delivery.snapshot().awaiting_probe_targets, 1);
    assert.equal(api.delivery.snapshot().state, 'degraded');
    assert.equal(api.delivery.good, true);
    assert.equal(calls, 3);
    assert.equal(pending(), 0);
    assert.equal(vi.getTimerCount(), 0);
  });

  it('does not invite fallback after NOSEQ followed by failure or a late success', async () => {
    const { api, pending } = testApi(notify => {
      notify(SendStatusType.KSEND_STATUS_SUCCESS_NOSEQ);
      notify(SendStatusType.KSEND_STATUS_FAILED);
      notify(SendStatusType.KSEND_STATUS_SUCCESS);
      return { result: 0 };
    });
    await assert.rejects(api.sendMsg(group, []), (error: NTEventError) =>
      error.kind === 'conflict' && error.delivery === 'uncertain');
    assert.equal(pending(), 0);
  });

  it('does not accept a matching token for a different destination', async () => {
    const { api, eventWrapper } = testApi(() => {
      void eventWrapper.dispatcherListener('NodeIKernelMsgListener', 'onMsgInfoListUpdate', [
        { guildId: '1', peerUid: '80002', sendStatus: SendStatusType.KSEND_STATUS_SUCCESS, msgId: '42' },
      ]);
      return { result: 0 };
    });
    await assert.rejects(api.sendMsg(group, []), /冲突/);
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
      await assert.rejects(api.sendMsg(group, []), (error: NTEventError) => error.delivery === 'uncertain');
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
      assert.equal(health.good, false);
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

  it('requires the original source group for an upload to a non-friend', async () => {
    const stranger = targetCore('u_example', false);
    await assert.rejects(privateUploadTarget(stranger, both), /source_group_id/);
    await assert.rejects(privateUploadTarget(stranger, { user_id: user }), /缺少/);
    const upload = { user_id: user, source_group_id: Number(source) };
    await assert.rejects(privateUploadTarget(targetCore('u_example', true), upload), /变化/);
    assert.deepEqual(await privateUploadTarget(stranger, upload), {
      chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP, peerUid: 'u_example', guildId: source,
    });
  });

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

describe('scoped delivery', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const quiet = () => {};
  const fail = async () => { throw new NTEventError('rejected', 'denied'); };
  const timeout = async () => { throw new NTEventError('timeout', 'timeout'); };

  it('reports every gate even between cooldown and the next confirmed ordinary send', async () => {
    const health = new DeliveryHealth();
    const key = group.chatType + ':' + group.peerUid;
    for (let i = 0; i < 3; i++) await assert.rejects(health.track(fail, quiet, key));
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(health.snapshot().state, 'degraded');
    assert.equal(health.snapshot().paused_targets, 1);
    assert.equal(health.snapshot().awaiting_probe_targets, 1);
    assert.throws(() => health.checkDirect(health.enter(), group), /普通消息/);
    await health.track(async () => 1, quiet, 'other');
    assert.equal(health.snapshot().state, 'degraded');
    await health.track(async () => {
      assert.equal(health.snapshot().probing_targets, 1);
      return 1;
    }, quiet, key);
    assert.equal(health.snapshot().state, 'healthy');
    health.checkDirect(health.enter(), group);
  });

  it('does not bind later listener callbacks to an old request or let issued tickets switch sockets', async () => {
    const health = new DeliveryHealth();
    let open = true;
    let callback!: Promise<ReturnType<DeliveryHealth['enter']>>;
    const old = await health.withConnection(() => open, async () => {
      callback = new Promise(resolve => setTimeout(() => resolve(health.enter()), 2));
      return health.enter();
    });
    open = false;
    await vi.advanceTimersByTimeAsync(3);
    assert.throws(() => health.check(old));
    health.check(await callback);
  });

  it('does not overlap two temporary group preparations for the same user', async () => {
    const health = new DeliveryHealth();
    let complete!: () => void;
    const first = health.track(() => new Promise<void>(resolve => { complete = resolve; }), quiet, 'temp', health.enter(), true);
    await assert.rejects(health.track(async () => 1, quiet, 'temp', health.enter(), true), /并发/);
    complete();
    await first;
    await health.track(async () => 1, quiet, 'temp', health.enter(), true);
  });

  it('isolates one chat and blocks old lookups even after a successful fresh probe', async () => {
    const health = new DeliveryHealth();
    const old = health.enter(120_000);
    for (let i = 0; i < 3; i++) await assert.rejects(health.track(fail, quiet, 'A'));
    const during = health.enter(120_000);
    assert.equal(health.snapshot().paused_targets, 1);
    assert.equal(health.good, true);
    await assert.rejects(health.track(async () => 1, quiet, 'A'), /暂停/);
    assert.equal(await health.track(async () => 2, quiet, 'B'), 2);
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(await health.track(async () => 3, quiet, 'A'), 3);
    for (const ticket of [old, during]) await assert.rejects(health.track(async () => 0, quiet, 'A', ticket), /暂停/);
  });

  it('only pauses the account after failures on independent destinations', async () => {
    const health = new DeliveryHealth();
    const old = health.enter(120_000);
    for (const key of ['A', 'A', 'B']) await assert.rejects(health.track(timeout, quiet, key));
    assert.equal(health.snapshot().state, 'paused');
    assert.throws(() => health.enter(), /暂停/);
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(health.snapshot().state, 'awaiting_probe');
    assert.throws(() => health.check(old));
    assert.equal(await health.track(async () => 1, quiet, 'C'), 1);
    assert.equal(health.snapshot().state, 'healthy');
  });

  it('bounds pre-core preparation, including resolving late after a disconnect', async () => {
    const health = new DeliveryHealth();
    let resolve!: () => void;
    const blocked = () => new Promise<void>(ok => { resolve = ok; });
    const before = health.enter();
    const task = assert.rejects(health.prepare(health.enter(5), blocked), /超时/);
    await vi.advanceTimersByTimeAsync(5);
    await task;
    health.invalidate();
    resolve();
    assert.throws(() => health.check(before));
    assert.equal(vi.getTimerCount(), 0);
  });

  it('bounds in-flight sends without queuing the excess', async () => {
    const health = new DeliveryHealth();
    const done: Array<() => void> = [];
    const requests = Array.from({ length: 17 }, () => health.track(() => new Promise<void>(resolve => done.push(resolve)), quiet, 'A'));
    assert.equal(done.length, 4);
    for (const resolve of done) resolve();
    const results = await Promise.allSettled(requests);
    assert.equal(results.filter(item => item.status === 'rejected').length, 13);
    assert.equal(health.snapshot().state, 'healthy');
  });
});

describe('merged forward correlation', () => {
  it('supports void and zero returns only when the SDK echoes a matching final card', async () => {
    vi.useFakeTimers();
    try {
      let id = 0;
      let listener!: { onMsgInfoListUpdate: (batch: unknown[]) => void };
      const service = {
        addKernelMsgListener (value: typeof listener) { listener = value; },
        generateMsgUniqueId: () => String(++id),
        multiForwardMsgWithComment: () => id === 2 ? 0 : undefined,
      };
      const session = { getMsgService: () => service, getMSFService: () => ({ getServerTime: () => '0' }) };
      const api = new NTQQMsgApi({ session, logger: { logWarn () {} } } as never, {
        eventWrapper: new NTEventWrapper(session as never), selfInfo: { online: true, uid: 'u_self' },
      } as never);
      for (const token of ['1', '2']) {
        const sent = api.multiForwardMsg(group, group, ['1']);
        await vi.advanceTimersByTimeAsync(1);
        listener.onMsgInfoListUpdate([{
          ...group, senderUid: 'u_self', guildId: token, msgId: '88' + token, sendStatus: SendStatusType.KSEND_STATUS_SUCCESS,
          elements: [{ arkElement: { bytesData: '{"app":"com.tencent.multimsg"}' } }],
        }]);
        assert.equal((await sent).msgId, '88' + token);
      }
      const missing = assert.rejects(api.multiForwardMsg(group, group, ['1']), /Timeout/);
      await vi.advanceTimersByTimeAsync(5_001);
      await missing;
    } finally {
      vi.useRealTimers();
    }
  });

  it('never applies a different request’s receipt or ignores a native rejection', async () => {
    vi.useFakeTimers();
    try {
      let id = 0;
      let listener!: { onMsgInfoListUpdate: (batch: unknown[]) => void };
      const service = {
        addKernelMsgListener (value: typeof listener) { listener = value; },
        generateMsgUniqueId: () => String(++id),
        multiForwardMsgWithComment: () => ({ result: id === 3 ? 1 : 0 }),
      };
      const session = { getMsgService: () => service, getMSFService: () => ({ getServerTime: () => '0' }) };
      const eventWrapper = new NTEventWrapper(session as never);
      const api = new NTQQMsgApi({ session, logger: { logWarn () {} } } as never, {
        eventWrapper, selfInfo: { online: true, uid: 'u_self' },
      } as never);
      const forward = () => api.multiForwardMsg(group, group, ['1']);
      const first = forward();
      const second = assert.rejects(forward(), /Timeout/);
      await vi.advanceTimersByTimeAsync(1);
      const receipt = {
        ...group, senderUid: 'u_self', msgId: '891', sendStatus: SendStatusType.KSEND_STATUS_SUCCESS,
        elements: [{ arkElement: { bytesData: '{"app":"com.tencent.multimsg"}' } }],
      };
      listener.onMsgInfoListUpdate([{ ...receipt, guildId: '1' }]);
      assert.equal((await first).msgId, '891');
      await vi.advanceTimersByTimeAsync(5_000);
      await second;
      await assert.rejects(forward(), (error: NTEventError) => error.kind === 'rejected');
      assert.equal(vi.getTimerCount(), 0);
    } finally {
      vi.useRealTimers();
    }
  });
});
