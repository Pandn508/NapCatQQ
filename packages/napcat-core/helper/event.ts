import { NodeIQQNTWrapperSession } from '@/napcat-core/wrapper';
import { randomUUID } from 'crypto';
import { ListenerNamingMapping, ServiceNamingMapping } from '@/napcat-core/index';

interface InternalMapKey {
  dispatch: (...args: any[]) => void;
  fail: (reason: unknown) => void;
}

export class NTEventError extends Error {
  // A native call may already have crossed the delivery boundary.
  readonly delivery = 'uncertain';
  constructor (readonly kind: 'timeout' | 'rejected' | 'conflict' | 'failed' | 'no_sequence', message: string) {
    super(message);
  }
}

type EnsureFunc<T> = T extends (...args: any) => any ? T : never;

type FuncKeys<T> = Extract<
  {
    [K in keyof T]: EnsureFunc<T[K]> extends never ? never : K;
  }[keyof T],
  string
>;

export type ListenerClassBase = Record<string, string>;

export class NTEventWrapper {
  private readonly WrapperSession: NodeIQQNTWrapperSession | undefined; // WrapperSession
  private readonly listenerManager: Map<string, ListenerClassBase> = new Map<string, ListenerClassBase>(); // ListenerName-Unique -> Listener实例
  private readonly EventTask = new Map<string, Map<string, Map<string, InternalMapKey>>>(); // tasks ListenerMainName -> ListenerSubName-> uuid -> {timeout,createtime,func}

  constructor (
    wrapperSession: NodeIQQNTWrapperSession
  ) {
    this.WrapperSession = wrapperSession;
  }

  createProxyDispatch (ListenerMainName: string) {
    const dispatcherListenerFunc = this.dispatcherListener.bind(this);
    return new Proxy(
      {},
      {
        get (target: any, prop: any, receiver: any) {
          if (typeof target[prop] === 'undefined') {
            // 如果方法不存在，返回一个函数，这个函数调用existentMethod
            return (...args: any[]) => {
              dispatcherListenerFunc(ListenerMainName, prop, ...args).then();
            };
          }
          // 如果方法存在，正常返回
          return Reflect.get(target, prop, receiver);
        },
      }
    );
  }

  createEventFunction<
    Service extends keyof ServiceNamingMapping,
    ServiceMethod extends FuncKeys<ServiceNamingMapping[Service]>,
    T extends (...args: any) => any = EnsureFunc<ServiceNamingMapping[Service][ServiceMethod]>
  >(eventName: `${Service}/${ServiceMethod}`): T | undefined {
    const eventNameArr = eventName.split('/');
    type eventType = {
      [key: string]: () => { [key: string]: (...params: Parameters<T>) => Promise<ReturnType<T>>; };
    };
    if (eventNameArr.length > 1) {
      const serviceName = 'get' + (eventNameArr[0]?.replace('NodeIKernel', '') ?? '');
      const eventName = eventNameArr[1];
      const services = (this.WrapperSession as unknown as eventType)[serviceName]?.();
      if (!services || !eventName) {
        return undefined;
      }
      let event = services[eventName];

      // 重新绑定this
      event = event?.bind(services);
      if (event) {
        return event as T;
      }
      return undefined;
    }
    return undefined;
  }

  createListenerFunction<T> (listenerMainName: string, uniqueCode: string = ''): T {
    const existListener = this.listenerManager.get(listenerMainName + uniqueCode);
    if (!existListener) {
      const Listener = this.createProxyDispatch(listenerMainName);
      const ServiceSubName = /^NodeIKernel(.*?)Listener$/.exec(listenerMainName)![1];
      const Service = `NodeIKernel${ServiceSubName}Service/addKernel${ServiceSubName}Listener`;

      // @ts-ignore
      this.createEventFunction(Service)(Listener as T);
      this.listenerManager.set(listenerMainName + uniqueCode, Listener);
      return Listener as T;
    }
    return existListener as T;
  }

  async dispatcherListener (main: string, sub: string, ...args: any[]) {
    const tasks = this.EventTask.get(main)?.get(sub);
    if (!tasks) return;
    // A failing predicate must not abort dispatch to other in-flight requests.
    for (const task of [...tasks.values()]) {
      try {
        task.dispatch(...args);
      } catch (error) {
        task.fail(error);
      }
    }
  }

  private waitForEvent<Reply, Args extends any[]> (
    name: string,
    check: (...args: Args) => boolean,
    count: number,
    timeout: number,
    service?: {
      name: string;
      run: () => unknown;
      check: (value: Reply) => boolean;
      requireReturn: boolean;
    }
  ): Promise<[Reply, ...Args]> {
    const [main = '', sub = ''] = name.split('/');
    const id = randomUUID();
    return new Promise<[Reply, ...Args]>((resolve, reject) => {
      const methods = this.EventTask.get(main) ?? new Map<string, Map<string, InternalMapKey>>();
      const tasks = methods.get(sub) ?? new Map<string, InternalMapKey>();
      this.EventTask.set(main, methods);
      methods.set(sub, tasks);

      let settled = false;
      let accepted = !service?.requireReturn;
      let reply = {} as Reply;
      let last: Args | undefined;
      let matches = 0;
      const label = service ? service.name + ' / ' + name : name;
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        tasks.delete(id);
        if (!tasks.size) methods.delete(sub);
        if (!methods.size) this.EventTask.delete(main);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        cleanup();
        reject(error);
      };
      const finish = () => {
        if (settled || !accepted || !last) return;
        cleanup();
        resolve([reply, ...last]);
      };
      const deadline = Date.now() + timeout;
      const expire = () => {
        // Legacy multi-event queries accept a partial batch on timeout.
        if (last && !service?.requireReturn) finish();
        else fail(new NTEventError('timeout', 'Timeout: NTEvent ' + label));
      };
      const timer = setTimeout(expire, timeout);

      tasks.set(id, {
        fail,
        dispatch: (...values: any[]) => {
          const args = values as Args;
          if (settled) return;
          if (Date.now() > deadline) return expire();
          if (!check(...args)) return;
          last = args;
          if (++matches >= count) finish();
        },
      });
      const serviceFailed = (error: unknown) => {
        if (service?.requireReturn && last) {
          // A success callback and a rejected call disagree. Do not invite a retry.
          fail(new NTEventError('conflict', 'Conflicting NTEvent results (treat as timeout): ' + label));
        } else {
          fail(error);
        }
      };
      const onReturn = (value: unknown) => {
        if (settled) return;
        if (Date.now() > deadline) return expire();
        reply = value as Reply;
        if (service && !service.check(reply)) {
          serviceFailed(new NTEventError('rejected', 'EventChecker Failed: NTEvent ' + label));
          return;
        }
        accepted = true;
        if (matches >= count) finish();
      };
      try {
        this.createListenerFunction(main);
        if (!service || settled) return;
        const result = service.run();
        // Synchronous checks can set lookup keys used by the next listener.
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          Promise.resolve(result).then(onReturn).catch(serviceFailed);
        } else {
          onReturn(result);
        }
      } catch (error) {
        serviceFailed(error);
      }
    });
  }

  async callNoListenerEvent<
    Service extends keyof ServiceNamingMapping,
    ServiceMethod extends FuncKeys<ServiceNamingMapping[Service]>,
    EventType extends (...args: any) => any = EnsureFunc<ServiceNamingMapping[Service][ServiceMethod]>
  >(
    serviceAndMethod: `${Service}/${ServiceMethod}`,
    ...args: Parameters<EventType>
  ): Promise<Awaited<ReturnType<EventType>>> {
    return (this.createEventFunction(serviceAndMethod))!(...args);
  }

  async registerListen<
    Listener extends keyof ListenerNamingMapping,
    ListenerMethod extends FuncKeys<ListenerNamingMapping[Listener]>,
    ListenerType extends (...args: any) => any = EnsureFunc<ListenerNamingMapping[Listener][ListenerMethod]>
  >(
    listenerAndMethod: `${Listener}/${ListenerMethod}`,
    checker: (...args: Parameters<ListenerType>) => boolean,
    waitTimes = 1,
    timeout = 5000
  ) {
    const [, ...data] = await this.waitForEvent<undefined, Parameters<ListenerType>>(
      listenerAndMethod, checker, waitTimes, timeout
    );
    return data as Parameters<ListenerType>;
  }

  async callNormalEventV2<
    Service extends keyof ServiceNamingMapping,
    ServiceMethod extends FuncKeys<ServiceNamingMapping[Service]>,
    Listener extends keyof ListenerNamingMapping,
    ListenerMethod extends FuncKeys<ListenerNamingMapping[Listener]>,
    EventType extends (...args: any) => any = EnsureFunc<ServiceNamingMapping[Service][ServiceMethod]>,
    ListenerType extends (...args: any) => any = EnsureFunc<ListenerNamingMapping[Listener][ListenerMethod]>
  >(
    serviceAndMethod: `${Service}/${ServiceMethod}`,
    listenerAndMethod: `${Listener}/${ListenerMethod}`,
    args: Parameters<EventType>,
    checkerEvent: (ret: Awaited<ReturnType<EventType>>) => boolean = () => true,
    checkerListener: (...args: Parameters<ListenerType>) => boolean = () => true,
    callbackTimesToWait = 1,
    timeout = 5000,
    requireServiceReturn = false
  ) {
    return this.waitForEvent<Awaited<ReturnType<EventType>>, Parameters<ListenerType>>(
      listenerAndMethod, checkerListener, callbackTimesToWait, timeout, {
        name: serviceAndMethod,
        run: () => this.createEventFunction(serviceAndMethod)!(...args),
        check: checkerEvent,
        requireReturn: requireServiceReturn,
      }
    );
  }
}
