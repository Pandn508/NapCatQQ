import type {
  NapCatOneBot11Adapter,
  OB11Message,
  OB11MessageAt,
  OB11MessageData,
  OB11MessageReply,
  QuickAction,
  QuickActionEvent,
  QuickActionFriendRequest,
  QuickActionGroupMessage,
  QuickActionGroupRequest,
} from '@/napcat-onebot/index';
import { NTGroupRequestOperateTypes, type NapCatCore, type Peer } from 'napcat-core';
import type { OB11FriendRequestEvent } from '@/napcat-onebot/event/request/OB11FriendRequest';
import type { OB11GroupRequestEvent } from '@/napcat-onebot/event/request/OB11GroupRequest';

import { ContextMode, createContext, normalize } from '@/napcat-onebot/action/msg/SendMsg';
import { isNull } from 'napcat-common/src/helper';

export class OneBotQuickActionApi {
  obContext: NapCatOneBot11Adapter;
  core: NapCatCore;
  constructor (obContext: NapCatOneBot11Adapter, core: NapCatCore) {
    this.obContext = obContext;
    this.core = core;
  }

  async handleQuickOperation (eventContext: QuickActionEvent, quickAction: QuickAction) {
    if (eventContext.post_type === 'message') {
      await this.handleMsg(eventContext as OB11Message, quickAction);
    }
    if (eventContext.post_type === 'request') {
      const friendRequest = eventContext as unknown as OB11FriendRequestEvent;
      const groupRequest = eventContext as unknown as OB11GroupRequestEvent;
      if ((friendRequest).request_type === 'friend') {
        await this.handleFriendRequest(friendRequest, quickAction)
          .catch(e => this.core.context.logger.logError(e));
      } else if (groupRequest.request_type === 'group') {
        await this.handleGroupRequest(groupRequest, quickAction)
          .catch(e => this.core.context.logger.logError(e));
      }
    }
  }

  async handleMsg (msg: OB11Message, quickAction: QuickAction) {
    const reply = quickAction.reply;
    if (!reply) return;
    const delivery = this.core.apis.MsgApi.delivery;
    const ticket = delivery.enter();
    if (String(msg.self_id) !== String(this.core.selfInfo.uin)) throw new Error('快捷回复账号不一致');
    if (msg.sender?.user_id != null && String(msg.user_id) !== String(msg.sender.user_id)) {
      throw new Error('快捷回复发送者不一致');
    }
    if (msg.message_type !== 'private' && msg.message_type !== 'group') throw new Error('缺少有效的消息类型');
    const source = msg.message_type === 'private' && msg.sub_type === 'group' ? msg.sender?.group_id : undefined;
    if (source != null && msg.group_id != null && String(source) !== String(msg.group_id)) {
      throw new Error('快捷回复临时会话来源不一致');
    }
    const peerContextMode = msg.message_type === 'private' ? ContextMode.Private : ContextMode.Group;
    const peer: Peer = await delivery.prepare(ticket, () => createContext(this.core, {
      group_id: (msg.group_id ?? source)?.toString(),
      user_id: msg.user_id?.toString(),
    }, peerContextMode));

    const replyMessage: OB11MessageData[] = [];
    if (msg.message_type === 'group') {
      replyMessage.push({
        type: 'reply',
        data: { id: msg.message_id.toString() },
      } as OB11MessageReply);
      if ((quickAction as QuickActionGroupMessage).at_sender) {
        replyMessage.push({
          type: 'at',
          data: { qq: msg.user_id.toString() },
        } as OB11MessageAt);
      }
    }
    delivery.check(ticket, peer);
    const { sendElements, deleteAfterSentFiles } = await this.obContext.apis.MsgApi.prepareSendElements(
      ticket, replyMessage.concat(normalize(reply, quickAction.auto_escape)), peer
    );
    await this.obContext.apis.MsgApi.sendMsgWithOb11UniqueId(peer, sendElements, deleteAfterSentFiles, undefined, ticket);
  }

  async findNotify (flag: string) {
    let notify = (await this.core.apis.GroupApi.getSingleScreenNotifies(false, 100)).find(e => e.seq === flag);
    if (!notify) {
      notify = (await this.core.apis.GroupApi.getSingleScreenNotifies(true, 100)).find(e => e.seq === flag);
      return { doubt: true, notify };
    }
    return { doubt: false, notify };
  }

  async handleGroupRequest (request: OB11GroupRequestEvent, quickAction: QuickActionGroupRequest) {
    const invite_notify = this.obContext.apis.MsgApi.notifyGroupInvite.get(request.flag);
    const { doubt, notify } = invite_notify ? { doubt: false, notify: invite_notify } : await this.findNotify(request.flag);

    if (!isNull(quickAction.approve) && notify) {
      this.core.apis.GroupApi.handleGroupRequest(
        doubt,
        notify,
        quickAction.approve ? NTGroupRequestOperateTypes.KAGREE : NTGroupRequestOperateTypes.KREFUSE,
        quickAction.reason
      ).catch(e => this.core.context.logger.logError(e));
    }
  }

  async handleFriendRequest (request: OB11FriendRequestEvent, quickAction: QuickActionFriendRequest) {
    const notify = (await this.core.apis.FriendApi.getBuddyReq()).buddyReqs.find(e => e.reqTime === request.flag.toString());
    if (!isNull(quickAction.approve) && notify) {
      this.core.apis.FriendApi.handleFriendRequest(notify, !!quickAction.approve).then().catch(e => this.core.context.logger.logError(e));
    }
  }
}
