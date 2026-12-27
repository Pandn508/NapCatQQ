import type { NapCatCore } from '@/napcat-core/index';
import { ChatType, type Peer } from '@/napcat-core/types/msg';
import type { OB11PostContext } from '@/napcat-onebot/types/message';

export enum ContextMode {
  Normal = 0,
  Private = 1,
  Group = 2,
}

export async function createContext (core: NapCatCore, payload: OB11PostContext | undefined, contextMode: ContextMode = ContextMode.Normal): Promise<Peer> {
  if (!payload) {
    throw new Error('请传递请求内容');
  }
  // An explicit endpoint must never be redirected by a conflicting payload.
  if (payload.message_type !== undefined) {
    if (payload.message_type !== 'private' && payload.message_type !== 'group') {
      throw new Error('无效的消息类型');
    }
    const requested = payload.message_type === 'private' ? ContextMode.Private : ContextMode.Group;
    if (contextMode !== ContextMode.Normal && contextMode !== requested) {
      throw new Error('发送接口与消息类型不一致');
    }
    contextMode = requested;
  }
  if (contextMode === ContextMode.Normal && payload.user_id != null && payload.group_id != null) {
    throw new Error('同时指定用户和群时必须明确消息类型');
  }
  if ((contextMode === ContextMode.Group || contextMode === ContextMode.Normal) && payload.group_id) {
    return {
      chatType: ChatType.KCHATTYPEGROUP,
      peerUid: payload.group_id.toString(),
    };
  }
  if ((contextMode === ContextMode.Private || contextMode === ContextMode.Normal) && payload.user_id) {
    const Uid = await core.apis.UserApi.getUidByUinV2(payload.user_id.toString());
    // For temporary private chats group_id is a source, never a fallback recipient.
    if (!Uid || Uid === '0' || !Uid.trim()) throw new Error('无法获取用户信息，已取消私聊发送');
    const isBuddy = await core.apis.FriendApi.isBuddy(Uid);
    if (!isBuddy) {
      if (payload.group_id) {
        return {
          chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP,
          peerUid: Uid,
          guildId: payload.group_id.toString(),
        };
      }
      const ret = await core.apis.MsgApi.getTempChatInfo(ChatType.KCHATTYPETEMPC2CFROMGROUP, Uid);
      if (ret.tmpChatInfo?.groupCode) {
        return {
          chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP,
          peerUid: Uid,
          guildId: '',
        };
      }
      return {
        chatType: ChatType.KCHATTYPEC2C,
        peerUid: Uid,
        guildId: '',
      };
    }
    return {
      chatType: ChatType.KCHATTYPEC2C,
      peerUid: Uid,
      guildId: '',
    };
  }
  if (contextMode === ContextMode.Private && payload.group_id) {
    throw new Error('当前私聊发送,请指定 user_id 而不是 group_id');
  }
  if (contextMode === ContextMode.Group && payload.user_id) {
    throw new Error('当前群聊发送,请指定 group_id 而不是 user_id');
  }
  throw new Error('请指定正确的 group_id 或 user_id');
}
