import { ActionName } from '@/napcat-onebot/action/router';
import { PacketSendAvailableDepends } from '@/napcat-onebot/action/packet/GetPacketStatus';
import { Static, Type } from '@sinclair/typebox';

import { PacketActionsExamples } from '../example/PacketActionsExamples';
import { checkDirectDelivery, resolveUserUid, targetId } from '@/napcat-onebot/helper/message-target';
import { ChatType } from '@/napcat-core/types/msg';

export const SendPokePayloadSchema = Type.Object({
  group_id: Type.Optional(Type.String({ description: '群号' })),
  user_id: Type.String({ description: '用户QQ' }),
  target_id: Type.Optional(Type.String({ description: '目标QQ' })),
  timeout: Type.Optional(Type.Number({ minimum: 1, description: '提交前准备超时（毫秒）' })),
});

export type SendPokePayload = Static<typeof SendPokePayloadSchema>;
export class SendPokeBase extends PacketSendAvailableDepends<SendPokePayload, void> {
  override payloadSchema = SendPokePayloadSchema;
  override returnSchema = Type.Null();
  override actionSummary = '发送戳一戳';
  override actionDescription = '在群聊或私聊中发送戳一戳动作';
  override actionTags = ['核心接口'];
  override payloadExample = PacketActionsExamples.SendPoke.payload;
  override returnExample = PacketActionsExamples.SendPoke.response;

  async _handle (payload: SendPokePayload) {
    const delivery = this.core.apis.MsgApi.delivery;
    const ticket = delivery.enter(payload.timeout ?? 8_000);
    const group = payload.group_id == null ? undefined : targetId(payload.group_id);
    if (this.actionName === ActionName.FriendPoke && group) throw new Error('私聊戳一戳不接受群号');
    if (this.actionName === ActionName.GroupPoke && !group) throw new Error('群戳一戳缺少群号');
    const user = targetId(payload.user_id);
    if (payload.target_id && targetId(payload.target_id) !== user) {
      throw new Error('戳一戳目标不一致');
    }
    const peer = group
      ? { chatType: ChatType.KCHATTYPEGROUP, peerUid: group }
      : { chatType: ChatType.KCHATTYPEC2C, peerUid: await delivery.prepare(ticket, () => resolveUserUid(this.core, user)) };
    checkDirectDelivery(this.core, ticket, peer);
    await this.core.apis.PacketApi.pkt.operation.SendPoke(!!group, Number(group ?? user), Number(user));
  }
}

export class SendPoke extends SendPokeBase {
  override actionName = ActionName.SendPoke;
}
export class GroupPoke extends SendPokeBase {
  override actionName = ActionName.GroupPoke;
  override payloadExample = { group_id: '123456', user_id: '123456789' };
}
export class FriendPoke extends SendPokeBase {
  override actionName = ActionName.FriendPoke;
}
