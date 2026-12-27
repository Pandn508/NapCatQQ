import { OneBotAction } from '@/napcat-onebot/action/OneBotAction';
import { ContextMode, exclusiveTarget } from '@/napcat-onebot/helper/message-target';
import { NTEventError } from '@/napcat-core/helper/event';
import { DeliveryBlocked } from '@/napcat-core/helper/delivery-health';
import { ActionName } from '@/napcat-onebot/action/router';
import { MessageUnique } from 'napcat-common/src/message-unique';
import { Static, Type } from '@sinclair/typebox';

const PayloadSchema = Type.Object({
  message_id: Type.Union([Type.Number(), Type.String()], { description: '消息ID' }),
  group_id: Type.Optional(Type.String({ description: '目标群号' })),
  user_id: Type.Optional(Type.String({ description: '目标用户QQ' })),
});

type PayloadType = Static<typeof PayloadSchema>;

const ReturnSchema = Type.Null({ description: '操作结果' });

type ReturnType = Static<typeof ReturnSchema>;

class ForwardSingleMsg extends OneBotAction<PayloadType, ReturnType> {
  override actionSummary = '转发单条消息';
  override actionDescription = '转发单条消息';
  override actionTags = ['消息接口'];
  override returnExample = null;

  async _handle (payload: PayloadType): Promise<null> {
    const delivery = this.core.apis.MsgApi.delivery;
    const ticket = delivery.enter();
    const mode = this.actionName === ActionName.ForwardFriendSingleMsg ? ContextMode.Private : ContextMode.Group;
    if (!/^-?[1-9]\d*$/.test(String(payload.message_id)) || (+payload.message_id < -2147483648 || +payload.message_id > 2147483647)) {
      throw new Error('无效的转发消息编号');
    }
    const msg = MessageUnique.getMsgIdAndPeerByShortId(+payload.message_id);
    if (!msg) {
      throw new Error(`无法找到消息${payload.message_id}`);
    }
    const peer = await delivery.prepare(ticket, () => exclusiveTarget(this.core, payload, mode));
    const ret = await this.core.apis.MsgApi.forwardMsg(msg.Peer, peer, [msg.MsgId], ticket)
      .catch((error: unknown) => {
        if (error instanceof DeliveryBlocked) throw error;
        throw new NTEventError('timeout', '转发结果未确认，按超时处理');
      });
    if (ret?.result !== 0) {
      throw new NTEventError('rejected', '转发未获确认，按超时处理');
    }
    return null;
  }
}

export class ForwardFriendSingleMsg extends ForwardSingleMsg {
  override payloadExample = { message_id: 12345, user_id: '123456' };
  override payloadSchema = PayloadSchema;
  override returnSchema = ReturnSchema;
  override actionName = ActionName.ForwardFriendSingleMsg;
}

export class ForwardGroupSingleMsg extends ForwardSingleMsg {
  override payloadExample = { message_id: 12345, group_id: '123456' };
  override payloadSchema = PayloadSchema;
  override returnSchema = ReturnSchema;
  override actionName = ActionName.ForwardGroupSingleMsg;
}
