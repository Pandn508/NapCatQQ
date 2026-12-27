import { AsyncLocalStorage } from 'node:async_hooks';
import { NTEventError } from './event';

type Outcome = 'unverified' | 'confirmed' | 'failed' | 'rejected' | 'timeout' | 'no_sequence' | 'conflict' | 'error';
type Origin = Readonly<{ started: number, generation: number, isOpen?: () => boolean }>;
export type DeliveryTicket = Origin & Readonly<{ order: number, deadline: number }>;

export class DeliveryBlocked extends Error {
  readonly delivery = 'paused';
}

const pauseMs = 60_000;
const maxPeers = 2048;

class Gate {
  failures = 0;
  blockedUntil = 0;
  probing = false;
  cutoff = 0;
  freshAfter = 0;
  touched = 0;
  active = 0;

  check (order: number, started: number) {
    if (started < this.freshAfter || order <= this.cutoff || this.probing || Date.now() < this.blockedUntil) {
      throw new DeliveryBlocked('发送已暂停，本次消息不会排队或补发');
    }
  }

  success () {
    this.failures = 0;
    this.blockedUntil = 0;
  }

  pause (order: number) {
    this.blockedUntil = Date.now() + pauseMs;
    this.cutoff = order;
    this.freshAfter = this.blockedUntil;
  }
}

// A ticket belongs to the original OneBot request, including target lookup and media conversion.
export class DeliveryHealth {
  // Keep this out of OneBot params. Nested and concurrent actions on different
  // sockets cannot override each other's origin or cancel an unrelated client.
  private readonly request = new AsyncLocalStorage<{ origin?: Origin }>();
  private readonly account = new Gate();
  private readonly peers = new Map<string, Gate>();
  private readonly faults = new Set<string>();
  private order = 0;
  private generation = 0;
  private last: Outcome = 'unverified';

  async withConnection<T> (isOpen: () => boolean, job: () => Promise<T>): Promise<T> {
    const scope: { origin?: Origin } = { origin: { started: Date.now(), generation: this.generation, isOpen } };
    try {
      return await this.request.run(scope, job);
    } finally {
      // Listener resources created by a native call can outlive the request.
      // Only tickets already issued keep the original connection check.
      delete scope.origin;
    }
  }

  enter (timeout = 25_000): DeliveryTicket {
    const origin = this.request.getStore()?.origin ?? { started: Date.now(), generation: this.generation };
    const budget = Number.isFinite(timeout) && timeout > 0 ? Math.min(timeout, 1_800_000) : 25_000;
    const ticket = { ...origin, deadline: origin.started + budget, order: ++this.order };
    this.check(ticket);
    return ticket;
  }

  check (ticket: DeliveryTicket, peer?: { chatType: number, peerUid: string }) {
    if (peer) this.peers.get(peer.chatType + ':' + peer.peerUid)?.check(ticket.order, ticket.started);
    this.account.check(ticket.order, ticket.started);
    if (this.generation !== ticket.generation || Date.now() >= ticket.deadline || ticket.isOpen?.() === false) {
      throw new DeliveryBlocked('发送准备超时或请求已失效，已取消发送');
    }
  }

  // Actions without correlated send receipts cannot certify recovery for other sends.
  checkDirect (ticket: DeliveryTicket, peer: { chatType: number, peerUid: string }) {
    this.check(ticket, peer);
    if (this.account.blockedUntil || this.peers.get(peer.chatType + ':' + peer.peerUid)?.blockedUntil) {
      throw new DeliveryBlocked('待普通消息确认发送已恢复，暂不执行此操作');
    }
  }

  invalidate () {
    this.generation++;
  }

  async prepare<T> (ticket: DeliveryTicket, job: () => Promise<T>, discard?: (value: T) => void): Promise<T> {
    this.check(ticket);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DeliveryBlocked('发送准备超时，已取消发送')), ticket.deadline - Date.now());
      });
      const work = job();
      try {
        const value = await Promise.race([work, expired]);
        this.check(ticket);
        return value;
      } catch (error) {
        if (discard) void work.then(discard).catch(() => {});
        throw error;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  snapshot () {
    const g = this.account;
    const now = Date.now();
    const state = g.probing ? 'probing'
      : g.blockedUntil ? (now < g.blockedUntil ? 'paused' : 'awaiting_probe')
        : g.failures ? 'degraded'
          : this.last === 'unverified' ? 'unverified' : 'healthy';
    let pausedTargets = 0;
    let awaitingProbeTargets = 0;
    let probingTargets = 0;
    let recentFailures = false;
    for (const peer of this.peers.values()) {
      if (peer.failures && now - peer.touched < pauseMs) recentFailures = true;
      if (!peer.blockedUntil) continue;
      // Uncorrelated actions remain blocked until a real, fresh send succeeds.
      pausedTargets++;
      if (peer.probing) probingTargets++;
      else if (now >= peer.blockedUntil) awaitingProbeTargets++;
    }
    return {
      state: state === 'healthy' && (pausedTargets || recentFailures) ? 'degraded' : state,
      last_result: this.last,
      consecutive_failures: g.failures,
      paused_targets: pausedTargets,
      awaiting_probe_targets: awaitingProbeTargets,
      probing_targets: probingTargets,
      retry_after_ms: Math.max(0, g.blockedUntil - now),
    };
  }

  // A single destination's permissions must never prevent a different chat from sending.
  get good () {
    return !this.account.probing && !this.account.blockedUntil;
  }

  private gate (key: string): Gate {
    let peer = this.peers.get(key);
    if (!peer) {
      if (this.peers.size >= maxPeers) {
        for (const [name, item] of this.peers) {
          if (!item.active && !item.blockedUntil && (!item.cutoff || item.touched + 1_800_000 < Date.now())) { this.peers.delete(name); break; }
          if (!item.active && item.touched + 1_800_000 < Date.now()) { this.peers.delete(name); break; }
        }
        if (this.peers.size >= maxPeers) throw new DeliveryBlocked('发送目标过多，请稍后再试');
      }
      peer = new Gate();
      this.peers.set(key, peer);
    }
    if (!peer.active && !peer.blockedUntil && Date.now() - peer.touched > pauseMs) peer.failures = 0;
    peer.touched = Date.now();
    return peer;
  }

  async track<T> (
    send: (isCurrent: () => boolean, probe: boolean) => Promise<T>,
    warn: (message: string) => void,
    key = '',
    ticket = this.enter(),
    exclusive = false
  ): Promise<T> {
    this.check(ticket);
    const account = this.account;
    const peer = this.gate(key);
    peer.check(ticket.order, ticket.started);
    if (account.active >= 12 || peer.active >= (exclusive ? 1 : 4)) throw new DeliveryBlocked('并发发送过多，已拒绝本次提交');
    const globalProbe = !!account.blockedUntil;
    const localProbe = !!peer.blockedUntil;
    const current = () => this.generation === ticket.generation && ticket.order > peer.cutoff;
    account.probing = globalProbe;
    peer.probing = localProbe;
    account.active++;
    peer.active++;
    try {
      // After native submission keep observing the receipt even if the socket
      // closes. A disconnect must never turn an uncertain send into a refusal.
      const result = await send(() => current() && ticket.isOpen?.() !== false && Date.now() < ticket.deadline, globalProbe || localProbe);
      if (current()) {
        this.last = 'confirmed';
        peer.success();
        account.success();
        this.faults.clear();
      }
      return result;
    } catch (error) {
      if (!current() || error instanceof DeliveryBlocked) throw error;
      this.last = error instanceof NTEventError ? error.kind : 'error';
      if (key && ++peer.failures >= 3) {
        peer.pause(this.order);
        warn('[Delivery] 单个会话发送异常，暂停该目标 60 秒，不自动重发。');
      }
      // Only ambiguous transport failures across multiple destinations imply an account outage.
      if (!key || (error instanceof NTEventError && ['timeout', 'no_sequence', 'conflict'].includes(error.kind))) {
        if (Date.now() - account.touched > pauseMs && !globalProbe) {
          account.failures = 0;
          this.faults.clear();
        }
        account.touched = Date.now();
        this.faults.add(key);
        if (++account.failures >= 3 && (!key || this.faults.size > 1 || globalProbe)) {
          account.pause(this.order);
          this.invalidate();
          warn('[Delivery] 多个会话发送异常，暂停 60 秒，等待新请求验证。');
        }
      }
      throw error;
    } finally {
      peer.active--;
      account.active--;
      if (globalProbe) account.probing = false;
      if (localProbe) peer.probing = false;
    }
  }
}
