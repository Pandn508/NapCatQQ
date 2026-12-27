import { OneBotAction } from '@/napcat-onebot/action/OneBotAction';
import { ActionName } from '@/napcat-onebot/action/router';
import { ElementType } from 'napcat-core/types';
import { privateUploadTarget } from '@/napcat-onebot/helper/message-target';
import { Static, Type } from '@sinclair/typebox';
import { GoCQHTTPActionsExamples } from '../example/GoCQHTTPActionsExamples';

export const GoCQHTTPUploadPrivateFilePayloadSchema = Type.Object({
  user_id: Type.String({ description: '用户 QQ' }),
  source_group_id: Type.Optional(Type.Union([Type.String(), Type.Number()], { description: '临时会话来源群' })),
  file: Type.String({ description: '资源路径或URL' }),
  name: Type.String({ description: '文件名' }),
  upload_file: Type.Boolean({ default: true, description: '是否执行上传' }),
  timeout: Type.Optional(Type.Number({ minimum: 1, description: '文件准备和发送总超时（毫秒）' })),
});

export type GoCQHTTPUploadPrivateFilePayload = Static<typeof GoCQHTTPUploadPrivateFilePayloadSchema>;

export const GoCQHTTPUploadPrivateFileReturnSchema = Type.Object({
  file_id: Type.Union([Type.String(), Type.Null()], { description: '文件 ID' }),
});

export type GoCQHTTPUploadPrivateFileResponse = Static<typeof GoCQHTTPUploadPrivateFileReturnSchema>;

export default class GoCQHTTPUploadPrivateFile extends OneBotAction<GoCQHTTPUploadPrivateFilePayload, GoCQHTTPUploadPrivateFileResponse> {
  override actionName = ActionName.GOCQHTTP_UploadPrivateFile;
  override payloadSchema = GoCQHTTPUploadPrivateFilePayloadSchema;
  override returnSchema = GoCQHTTPUploadPrivateFileReturnSchema;
  override actionSummary = '上传私聊文件';
  override actionDescription = '上传本地文件到指定私聊会话中';
  override actionTags = ['Go-CQHTTP'];
  override payloadExample = GoCQHTTPActionsExamples.UploadPrivateFile.payload;
  override returnExample = GoCQHTTPActionsExamples.UploadPrivateFile.response;

  async _handle (payload: GoCQHTTPUploadPrivateFilePayload): Promise<GoCQHTTPUploadPrivateFileResponse> {
    const delivery = this.core.apis.MsgApi.delivery;
    const ticket = delivery.enter(payload.timeout ?? 115_000);
    const peer = await delivery.prepare(ticket, () => privateUploadTarget(this.core, payload));
    delivery.check(ticket, peer);
    const returnMsg = await this.obContext.apis.MsgApi.sendUploadFile(ticket, peer, payload);

    const fileElement = returnMsg.elements.find(ele => ele.elementType === ElementType.FILE);
    return {
      file_id: fileElement?.fileElement?.fileUuid || null,
    };
  }
}
