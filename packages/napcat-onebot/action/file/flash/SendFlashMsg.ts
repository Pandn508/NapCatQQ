import { OneBotAction } from '@/napcat-onebot/action/OneBotAction';
import { ActionName } from '@/napcat-onebot/action/router';
import { Static, Type } from '@sinclair/typebox';
import { checkDirectDelivery, exclusiveTarget } from '@/napcat-onebot/helper/message-target';
import { NTEventError } from '@/napcat-core/helper/event';

export const SendFlashMsgPayloadSchema = Type.Object({
  fileset_id: Type.String({ description: '文件集 ID' }),
  user_id: Type.Optional(Type.String({ description: '用户 QQ' })),
  group_id: Type.Optional(Type.String({ description: '群号' })),
});

export type SendFlashMsgPayload = Static<typeof SendFlashMsgPayloadSchema>;

export class SendFlashMsg extends OneBotAction<SendFlashMsgPayload, any> {
  override actionName = ActionName.SendFlashMsg;
  override payloadSchema = SendFlashMsgPayloadSchema;
  override returnSchema = Type.Any({ description: '发送结果' });
  override actionSummary = '发送闪传消息';
  override actionTags = ['文件扩展'];
  override payloadExample = {
    fileset_id: 'set_123',
    user_id: '123456789',
  };

  override returnExample = {
    message_id: 123456,
  };

  async _handle (payload: SendFlashMsgPayload) {
    const delivery = this.core.apis.MsgApi.delivery;
    const ticket = delivery.enter();
    const peer = await delivery.prepare(ticket, () => exclusiveTarget(this.core, payload));
    checkDirectDelivery(this.core, ticket, peer);
    const result = await this.core.apis.FlashApi.sendFlashMessage(payload.fileset_id, peer)
      .catch(() => { throw new NTEventError('timeout', '闪传结果未确认，按超时处理'); });
    const statuses = result?.rsp?.sendStatus;
    const status = statuses?.[0];
    if (result?.errCode !== 0 || statuses?.length !== 1 || status?.result !== 0 ||
        status.target?.destUid !== peer.peerUid || status.target?.destType !== peer.chatType) {
      throw new NTEventError('conflict', '无法确认闪传目标和结果，按超时处理');
    }
    return result;
  }
}
