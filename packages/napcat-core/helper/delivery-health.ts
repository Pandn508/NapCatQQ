import { NTEventError } from './event';

type Outcome = 'unverified' | 'confirmed' | 'failed' | 'rejected' | 'timeout' | 'no_sequence' | 'conflict' | 'error';
const failureLimit = 3;
const pauseMs = 60_000;

// Local to a single QQ session. Never store recipients, message text, or a retry queue.
export class DeliveryHealth {
  private failures = 0;
  private last: Outcome = 'unverified';
  private blockedUntil = 0;
  private probing = false;
  private generation = 0;

  snapshot () {
    const state = this.probing ? 'probing'
      : this.blockedUntil ? (Date.now() < this.blockedUntil ? 'paused' : 'awaiting_probe')
        : this.failures ? 'degraded'
          : this.last === 'confirmed' ? 'healthy' : 'unverified';
    return {
      state,
      last_result: this.last,
      consecutive_failures: this.failures,
      retry_after_ms: Math.max(0, this.blockedUntil - Date.now()),
    };
  }

  // Keep the initial connection usable for clients that check good before the first send.
  get good () {
    return this.failures === 0;
  }

  async track<T> (send: (isCurrent: () => boolean) => Promise<T>, warn: (message: string) => void): Promise<T> {
    if (this.probing || Date.now() < this.blockedUntil) {
      throw new Error('发送已暂停，本次消息不会排队或补发');
    }
    // After the cooldown only a fresh request can test recovery. Never replay old work.
    const probe = this.blockedUntil !== 0;
    if (probe) this.probing = true;
    const generation = this.generation;
    try {
      const result = await send(() => generation === this.generation);
      if (generation === this.generation) {
        this.last = 'confirmed';
        this.failures = 0;
        this.blockedUntil = 0;
      }
      return result;
    } catch (error) {
      if (generation === this.generation) {
        this.last = error instanceof NTEventError ? error.kind : 'error';
        if (++this.failures >= failureLimit) {
          this.generation++; // older in-flight requests must not lift the pause
          this.blockedUntil = Date.now() + pauseMs;
          warn('[Delivery] 连续发送异常，暂停 60 秒。之后仅允许一条新请求验证恢复，不自动重发。');
        }
      }
      throw error;
    } finally {
      if (probe) this.probing = false;
    }
  }
}
