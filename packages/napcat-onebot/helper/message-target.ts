import type { NapCatCore } from '@/napcat-core/index';
import { ChatType, type Peer } from '@/napcat-core/types/msg';
import type { OB11PostContext } from '@/napcat-onebot/types/message';

export enum ContextMode {
  Normal = 0,
  Private = 1,
  Group = 2,
}

export function targetId (value: unknown): string {
  if ((typeof value !== 'string' && typeof value !== 'number') ||
      !/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) {
    throw new Error('无效的用户或群号，已取消发送');
  }
  return String(value);
}

export async function resolveUserUid (core: NapCatCore, userId: unknown): Promise<string> {
  const uid = await core.apis.UserApi.getUidByUinV2(targetId(userId));
  if (typeof uid !== 'string' || !uid || uid === '0' || /\s/.test(uid)) {
    throw new Error('无法获取用户信息，已取消私聊发送');
  }
  return uid;
}

// These SDK calls bypass NTQQMsgApi.sendMsg. Check immediately before submitting them.
export function checkDirectDelivery (core: NapCatCore, ticket: import('@/napcat-core/helper/delivery-health').DeliveryTicket, peer: Peer) {
  if (core.selfInfo?.online === false) throw new Error('账号离线，已取消发送');
  core.apis.MsgApi.delivery.checkDirect(ticket, peer);
}

// Endpoints without temporary-chat source semantics require exactly one destination.
export async function exclusiveTarget (core: NapCatCore, payload: OB11PostContext, mode = ContextMode.Normal): Promise<Peer> {
  if ((payload.user_id != null) === (payload.group_id != null)) {
    throw new Error('只能指定一个发送目标');
  }
  if (mode === ContextMode.Private && payload.user_id == null) throw new Error('请指定 user_id');
  if (mode === ContextMode.Group && payload.group_id == null) throw new Error('请指定 group_id');
  return createContext(core, payload, mode);
}

// File uploads may outlive the active temp conversation. The most recently
// opened group is not evidence of the conversation that initiated this upload.
export async function privateUploadTarget (core: NapCatCore, payload: OB11PostContext & { source_group_id?: string | number }): Promise<Peer> {
  if (payload.group_id != null || (payload.message_type != null && payload.message_type !== 'private')) {
    throw new Error('私聊文件只能指定用户，临时会话请使用 source_group_id');
  }
  const source = payload.source_group_id == null ? undefined : targetId(payload.source_group_id);
  const peerUid = await resolveUserUid(core, payload.user_id);
  if (await core.apis.FriendApi.isBuddy(peerUid)) {
    if (source) throw new Error('临时会话已变化，已取消文件发送');
    return { chatType: ChatType.KCHATTYPEC2C, peerUid, guildId: '' };
  }
  if (!source) throw new Error('临时会话缺少文件来源群，已取消发送');
  return { chatType: ChatType.KCHATTYPETEMPC2CFROMGROUP, peerUid, guildId: source };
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
  const group = payload.group_id == null ? undefined : targetId(payload.group_id);
  if ((contextMode === ContextMode.Group || contextMode === ContextMode.Normal) && group) {
    return {
      chatType: ChatType.KCHATTYPEGROUP,
      peerUid: group,
    };
  }
  if ((contextMode === ContextMode.Private || contextMode === ContextMode.Normal) && payload.user_id) {
    const peerUid = await resolveUserUid(core, payload.user_id);
    if (await core.apis.FriendApi.isBuddy(peerUid)) {
      return { chatType: ChatType.KCHATTYPEC2C, peerUid, guildId: '' };
    }
    // A temporary chat's group is its source, never a fallback recipient.
    const chatType = ChatType.KCHATTYPETEMPC2CFROMGROUP;
    if (group) return { chatType, peerUid, guildId: group };
    const { result, tmpChatInfo: info } = await core.apis.MsgApi.getTempChatInfo(chatType, peerUid);
    if (result !== 0 || !info || (info.peerUid && info.peerUid !== peerUid) ||
        (info.chatType != null && info.chatType !== chatType)) {
      throw new Error('无法确认临时会话，已取消私聊发送');
    }
    return { chatType, peerUid, guildId: targetId(info.groupCode) };
  }
  if (contextMode === ContextMode.Private && payload.group_id) {
    throw new Error('当前私聊发送,请指定 user_id 而不是 group_id');
  }
  if (contextMode === ContextMode.Group && payload.user_id) {
    throw new Error('当前群聊发送,请指定 group_id 而不是 user_id');
  }
  throw new Error('请指定正确的 group_id 或 user_id');
}
