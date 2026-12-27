// Evaluate the stream base first to break its import cycle with OneBotAction.
import '../napcat-onebot/action/stream/StreamBasic';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { MessageUnique } from '../napcat-common/src/message-unique';
import { DeliveryHealth } from '../napcat-core/helper/delivery-health';
import { ChatType, type Peer } from '../napcat-core/types/msg';
import { ContextMode, createContext, targetId } from '../napcat-onebot/helper/message-target';
import { ForwardFriendSingleMsg, ForwardGroupSingleMsg } from '../napcat-onebot/action/msg/ForwardSingleMsg';
import { SendFlashMsg } from '../napcat-onebot/action/file/flash/SendFlashMsg';
import { FriendPoke, GroupPoke, SendPoke } from '../napcat-onebot/action/packet/SendPoke';
import { GoCQHTTPHandleQuickAction } from '../napcat-onebot/action/go-cqhttp/QuickAction';

function routes () {
  const calls: Peer[] = [];
  const pokes: unknown[][] = [];
  const delivery = new DeliveryHealth();
  const core = { selfInfo: { online: true }, apis: {
    UserApi: { getUidByUinV2: async () => 'u_test' },
    FriendApi: { isBuddy: async () => true },
    MsgApi: {
      delivery,
      forwardMsg: async (_src: Peer, dest: Peer) => { calls.push(dest); return { result: 0 }; },
    },
    FlashApi: { sendFlashMessage: async (_id: string, dest: Peer) => { calls.push(dest); } },
    PacketApi: { pkt: { operation: { SendPoke: async (...args: unknown[]) => { pokes.push(args); } } } },
  } };
  return { calls, pokes, core, args: [undefined as never, core as never] as const };
}

describe('alternate delivery routes', () => {
  it('refuses missing, opposite and ambiguous destinations even with a valid forward reference', async () => {
    const { args, calls } = routes();
    const friend = new ForwardFriendSingleMsg(...args);
    const group = new ForwardGroupSingleMsg(...args);
    const message_id = MessageUnique.createUniqueMsgId({ chatType: ChatType.KCHATTYPEGROUP, peerUid: '80001' }, '5211');
    const both = { message_id, user_id: '90002', group_id: '80002' };
    await assert.rejects(friend._handle({ message_id, group_id: both.group_id }));
    await assert.rejects(group._handle({ message_id, user_id: both.user_id }));
    await assert.rejects(friend._handle(both));
    await assert.rejects(group._handle(both));
    await assert.rejects(new SendFlashMsg(...args)._handle({ ...both, fileset_id: 'sample' }));
    assert.equal(calls.length, 0);
    await friend._handle({ message_id, user_id: both.user_id });
    await group._handle({ message_id, group_id: both.group_id });
    assert.deepEqual(calls.map(p => [p.chatType, p.peerUid]), [
      [ChatType.KCHATTYPEC2C, 'u_test'], [ChatType.KCHATTYPEGROUP, '80002'],
    ]);
  });

  it('does not send after a connection change while looking up a flash recipient', async () => {
    const { args, calls, core } = routes();
    core.apis.UserApi.getUidByUinV2 = async () => {
      core.apis.MsgApi.delivery.invalidate();
      return 'u_test';
    };
    await assert.rejects(new SendFlashMsg(...args)._handle({ user_id: '90002', fileset_id: 'sample' }));
    assert.equal(calls.length, 0);
  });

  it('blocks SDK operations outside the normal sender while offline', async () => {
    const { args, calls, pokes, core } = routes();
    core.selfInfo.online = false;
    await assert.rejects(new SendFlashMsg(...args)._handle({ group_id: '80002', fileset_id: 'sample' }));
    await assert.rejects(new GroupPoke(...args)._handle({ group_id: '80002', user_id: '90002' }));
    assert.equal(calls.length + pokes.length, 0);
  });

  it('requires the flash receipt to confirm the intended target', async () => {
    const { args, core } = routes();
    const flash = new SendFlashMsg(...args);
    const payload = { group_id: '80002', fileset_id: 'sample' };
    const target = { destUid: '80003', destType: ChatType.KCHATTYPEGROUP };
    const result = { errCode: 0, rsp: { sendStatus: [{ result: 0, target }] } };
    Object.assign(core.apis.FlashApi, { sendFlashMessage: async () => result });
    await assert.rejects(flash._handle(payload), /超时/);
    target.destUid = payload.group_id;
    assert.equal(await flash._handle(payload), result);
  });

  it('keeps group and private poke endpoints distinct', async () => {
    const { args, pokes } = routes();
    const both = { user_id: '90002', group_id: '80002' };
    await assert.rejects(new FriendPoke(...args)._handle(both));
    await assert.rejects(new GroupPoke(...args)._handle({ user_id: both.user_id }));
    await assert.rejects(new SendPoke(...args)._handle({ ...both, target_id: '90003' }));
    await new SendPoke(...args)._handle(both);
    await new FriendPoke(...args)._handle({ user_id: both.user_id });
    assert.deepEqual(pokes, [[true, 80002, 90002], [false, 90002, 90002]]);
  });

  it('rejects lossy or non-canonical numeric targets before doing a lookup', () => {
    for (const id of [0, '0', '-1', '12.0', ' 12', '12 ', '012', '9e3', '9007199254740993', [12], null]) {
      assert.throws(() => targetId(id));
    }
  });

  it('requires a verified source for a non-friend without an explicit source group', async () => {
    const resolve = (result: number, groupCode: string, peerUid: string) => createContext({ apis: {
      UserApi: { getUidByUinV2: async () => 'u_test' },
      FriendApi: { isBuddy: async () => false },
      MsgApi: { getTempChatInfo: async () => ({ result, tmpChatInfo: { groupCode, peerUid } }) },
    } } as never, { user_id: '90002' }, ContextMode.Private);
    await assert.rejects(resolve(1, '80002', 'u_test'));
    await assert.rejects(resolve(0, '80002', 'u_other'));
    await assert.rejects(resolve(0, '0', 'u_test'));
    const peer = await resolve(0, '80002', 'u_test');
    assert.deepEqual(peer, { chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP, peerUid: 'u_test', guildId: '80002' });
  });

  it('does not acknowledge a quick reply before its actual operation completes', async () => {
    const adapter = { apis: { QuickActionApi: {
      handleQuickOperation: async () => { await Promise.resolve(); throw new Error('synthetic rejection'); },
    } } };
    const action = new GoCQHTTPHandleQuickAction(adapter as never, undefined as never);
    await assert.rejects(action._handle({ context: {}, operation: {} } as never), /synthetic rejection/);
  });
});
