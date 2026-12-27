import '../napcat-onebot/action/stream/StreamBasic';
import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import { ChatType, NTMsgType } from '../napcat-core/types/msg';
import { DeliveryHealth } from '../napcat-core/helper/delivery-health';
import { NapCatOneBot11Adapter } from '../napcat-onebot/index';
import { OB11WebSocketServerAdapter } from '../napcat-onebot/network/websocket-server';

// Exercise the adapter prototypes without opening a listener or creating a QQ session.
vi.mock('../napcat-webui-backend/index', () => ({ pendingTokenToSend: undefined }));
vi.mock('../napcat-webui-backend/src/helper/Data', () => ({ WebUiDataRuntime: {} }));
vi.mock('@/napcat-onebot/network', () => ({}));
vi.mock('@/napcat-onebot/network/http-server-sse', () => ({}));
vi.mock('@/napcat-onebot/network/plugin-manger', () => ({}));
vi.mock('@/napcat-onebot/api', () => ({}));
vi.mock('@/napcat-onebot/action', () => ({}));
vi.mock('napcat-core/packet/transformer/proto', () => ({}));

function inbound (failFirst: boolean, failedDispatch = false) {
  const counts = { parse: 0, notices: 0, dispatch: 0 };
  const msg = { msgId: '21', peerUid: '80001', senderUid: 'u_test', chatType: ChatType.KCHATTYPEGROUP, msgType: NTMsgType.KMSGTYPEMIX };
  const adapter = Object.assign(Object.create(NapCatOneBot11Adapter.prototype), {
    received: new Map(),
    core: { selfInfo: { uin: '90001' } },
    context: { logger: { logDebug () {}, logError () {} } },
    configLoader: { configData: {} },
    apis: { MsgApi: {
      async parseMessageV2 () {
        if (++counts.parse === 1 && failFirst) throw new Error('synthetic conversion failure');
        return { stringMsg: { user_id: 90002 }, arrayMsg: { user_id: 90002 } };
      },
    } },
    async handleGroupEvent () { counts.notices++; },
    networkManager: {
      adapters: new Map([['test', { isActive: true, config: {}, name: 'test' }]]),
      async emitEventByNames () {
        counts.dispatch++;
        if (failedDispatch) throw new Error('ambiguous dispatch');
      },
    },
  });
  return { counts, emit: () => adapter.emitMsg(msg) };
}

describe('inbound conversion and connection scope', () => {
  it('admits a fresh copy after parse failure without duplicating a notice', async () => {
    const { counts, emit } = inbound(true);
    await emit();
    assert.equal(counts.dispatch, 0);
    await emit();
    await emit();
    assert.deepEqual(counts, { parse: 2, notices: 1, dispatch: 1 });
  });

  it('allows only one waiting copy through when the first parse fails', async () => {
    const { counts, emit } = inbound(true);
    await Promise.all([emit(), emit(), emit()]);
    assert.deepEqual(counts, { parse: 2, notices: 1, dispatch: 1 });
  });

  it('never replays an event that may have reached one of several consumers', async () => {
    const { counts, emit } = inbound(false, true);
    await Promise.all([emit(), emit()]);
    await emit();
    assert.deepEqual(counts, { parse: 1, notices: 1, dispatch: 1 });
  });

  it('a WS-only reconnect cancels old preflight, keeping the new client usable', async () => {
    const delivery = new DeliveryHealth();
    let release!: () => void;
    let attempts = 0;
    let submits = 0;
    const action = {
      async websocketHandle () {
        const ticket = delivery.enter();
        if (++attempts === 1) await delivery.prepare(ticket, () => new Promise<void>(resolve => { release = resolve; }));
        delivery.check(ticket);
        submits++;
        return { status: 'ok' };
      },
    };
    const server = Object.assign(Object.create(OB11WebSocketServerAdapter.prototype), {
      core: { apis: { MsgApi: { delivery } } },
      actions: new Map([['send_group_msg', action]]),
    });
    const old = { readyState: 1, send () { assert.fail('reply on closed connection'); } };
    let replies = 0;
    const next = { readyState: 1, send () { replies++; } };
    const raw = JSON.stringify({ action: 'send_group_msg', params: {} });
    const pending = server.handleMessage(old, raw);
    old.readyState = 3;
    await server.handleMessage(next, raw);
    release();
    await assert.rejects(pending, /失效/);
    assert.equal(submits, 1);
    assert.equal(replies, 1);
  });
});
