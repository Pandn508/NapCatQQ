import { OneBotAction } from '@/napcat-onebot/action/OneBotAction';
import { ActionName } from '@/napcat-onebot/action/router';
import { Static, Type } from '@sinclair/typebox';
import { ChatType } from 'napcat-core/types';
import { checkDirectDelivery, resolveUserUid } from '@/napcat-onebot/helper/message-target';
import { NTEventError } from '@/napcat-core/helper/event';

export const SendOnlineFolderPayloadSchema = Type.Object({
  user_id: Type.String({ description: '用户 QQ' }),
  folder_path: Type.String({ description: '本地文件夹路径' }),
  folder_name: Type.Optional(Type.String({ description: '文件夹名称 (可选)' })),
});

export type SendOnlineFolderPayload = Static<typeof SendOnlineFolderPayloadSchema>;

export class SendOnlineFolder extends OneBotAction<SendOnlineFolderPayload, any> {
  override actionName = ActionName.SendOnlineFolder;
  override payloadSchema = SendOnlineFolderPayloadSchema;
  override returnSchema = Type.Any({ description: '发送结果' });
  override actionSummary = '发送在线文件夹';
  override actionTags = ['文件扩展'];
  override payloadExample = {
    user_id: '123456789',
    folder_path: 'C:\\path\\to\\folder',
  };

  override returnExample = null;

  async _handle (payload: SendOnlineFolderPayload) {
    const delivery = this.core.apis.MsgApi.delivery;
    const ticket = delivery.enter();
    const uid = await delivery.prepare(ticket, () => resolveUserUid(this.core, payload.user_id));

    const peer = { chatType: ChatType.KCHATTYPEC2C, peerUid: uid };
    checkDirectDelivery(this.core, ticket, peer);

    const result = await this.core.apis.OnlineApi.sendOnlineFolder(peer, payload.folder_path, payload.folder_name)
      .catch(() => { throw new NTEventError('timeout', '在线文件夹发送结果未确认，按超时处理'); });
    if (result?.result !== 0 || !result.msgId || result.msgId === '0') {
      throw new NTEventError('timeout', '在线文件夹发送结果未确认，按超时处理');
    }
    return result;
  }
}
