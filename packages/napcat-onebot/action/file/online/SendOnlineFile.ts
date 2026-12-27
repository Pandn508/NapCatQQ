import { OneBotAction } from '@/napcat-onebot/action/OneBotAction';
import { ActionName } from '@/napcat-onebot/action/router';
import { Static, Type } from '@sinclair/typebox';
import { ChatType } from 'napcat-core/types';
import { checkDirectDelivery, resolveUserUid } from '@/napcat-onebot/helper/message-target';
import { NTEventError } from '@/napcat-core/helper/event';

export const SendOnlineFilePayloadSchema = Type.Object({
  user_id: Type.String({ description: '用户 QQ' }),
  file_path: Type.String({ description: '本地文件路径' }),
  file_name: Type.Optional(Type.String({ description: '文件名 (可选)' })),
});

export type SendOnlineFilePayload = Static<typeof SendOnlineFilePayloadSchema>;

export class SendOnlineFile extends OneBotAction<SendOnlineFilePayload, any> {
  override actionName = ActionName.SendOnlineFile;
  override payloadSchema = SendOnlineFilePayloadSchema;
  override returnSchema = Type.Any({ description: '发送结果' });
  override actionSummary = '发送在线文件';
  override actionTags = ['文件扩展'];
  override payloadExample = {
    user_id: '123456789',
    file_path: 'C:\\path\\to\\file.txt',
    file_name: 'test.txt',
  };

  override returnExample = null;

  async _handle (payload: SendOnlineFilePayload) {
    const delivery = this.core.apis.MsgApi.delivery;
    const ticket = delivery.enter();
    const uid = await delivery.prepare(ticket, () => resolveUserUid(this.core, payload.user_id));

    // 仅私聊
    const peer = { chatType: ChatType.KCHATTYPEC2C, peerUid: uid };
    checkDirectDelivery(this.core, ticket, peer);
    const fileName = payload.file_name || '';

    const result = await this.core.apis.OnlineApi.sendOnlineFile(peer, payload.file_path, fileName)
      .catch(() => { throw new NTEventError('timeout', '在线文件发送结果未确认，按超时处理'); });
    if (result?.result !== 0 || !result.msgId || result.msgId === '0') {
      throw new NTEventError('timeout', '在线文件发送结果未确认，按超时处理');
    }
    return result;
  }
}
