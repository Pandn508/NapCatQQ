import { NCoreInitShell } from './base';
import { NapCatPathWrapper } from '@/napcat-common/src/path';
import { LogWrapper } from '@/napcat-core/helper/log';
import { MacHostError } from '@/napcat-core/helper/mac-resources';
import { assertMacRuntime, assertMacWorker } from '@/napcat-core/helper/mac-host';
import { connectToNamedPipe } from './pipe';
import { WebUiDataRuntime } from '@/napcat-webui-backend/src/helper/Data';
import { AuthHelper } from '@/napcat-webui-backend/src/helper/SignToken';
import { webUiRuntimePort } from '@/napcat-webui-backend/index';
import { createProcessManager, type IProcessManager, type IWorkerProcess } from './process-api';
import { assertMacRole, MAC_HOST_EXIT, mayExitShell, workerExitAction } from './worker-lifecycle';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
function loadEnvironment () {
  const envPath = path.join(__dirname, 'config', '.env');
  if (fs.existsSync(envPath)) {
    try {
      const data = fs.readFileSync(envPath, 'utf8');
      data.split(/\r?\n/).forEach(line => {
        line = line.trim();
        if (line && !line.startsWith('#')) {
          const parts = line.split('=');
          const key = parts[0]?.trim();
          const value = parts.slice(1).join('=').trim();
          if (key && value) {
            process.env[key] = value;
          }
        }
      });
    } catch {
      console.log('[NapCat] Failed to load .env file');
    }
  }
  return {
    isWorkerProcess: process.env['NAPCAT_WORKER_PROCESS'] === '1',
    isMultiProcessDisabled: process.env['NAPCAT_DISABLE_MULTI_PROCESS'] === '1' || process.env['NAPCAT_DISABLE_MULTIPROCESSING'] === '1',
    isPipeDisabled: process.env['NAPCAT_DISABLE_PIPE'] === '1',
  } as const;
}

let ENV: ReturnType<typeof loadEnvironment>;

// Worker 消息类型
interface WorkerMessage {
  type: 'restart' | 'restart-prepare' | 'shutdown' | 'login-success' | 'native-ready';
  secretKey?: string;
  port?: number;
}

let logger: LogWrapper;

// 进程管理器和当前 Worker 进程引用
let processManager: IProcessManager | null = null;
let currentWorker: IWorkerProcess | null = null;
let isElectron = false;
let isRestarting = false;
let isShuttingDown = false;

// 进程崩溃保护：记录最近的异常退出时间戳
const recentCrashTimestamps: number[] = [];
const CRASH_TIME_WINDOW = 10000; // 10秒时间窗口
const MAX_CRASHES_IN_WINDOW = 3; // 最大崩溃次数

/**
 * 获取进程类型名称（用于日志）
 */
function getProcessTypeName (): string {
  return isElectron ? 'UtilityProcess' : 'Fork';
}

/**
 * 获取 Worker 脚本路径
 */
function getWorkerScriptPath (): string {
  return __filename.endsWith('.mjs')
    ? path.join(__dirname, 'napcat.mjs')
    : path.join(__dirname, 'napcat.js');
}

/**
 * 检查进程是否存在
 */
function isProcessAlive (pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 强制终止进程
 */
function forceKillProcess (pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    // SIGKILL 失败，在 Windows 上使用 taskkill 兜底
    if (process.platform === 'win32') {
      try {
        require('child_process').execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
      } catch {
        logger.logError(`[NapCat] [Process] 强制终止进程失败: PID ${pid}`);
      }
    } else {
      logger.logError('[NapCat] [Process] 强制终止进程失败:', error);
    }
  }
}

/**
 * 清理进程树中的残留子进程（Electron 模式专用）
 * 排除当前主进程和新 worker 进程
 */
async function cleanupOrphanedProcesses (excludePids: number[]): Promise<void> {
  // macOS 应用的其他 Helper 不属于本次 Worker，不得按进程列表清理。
  if (!isElectron || process.platform === 'darwin') return;

  try {
    // 使用 Electron 的 app.getAppMetrics() 获取所有相关进程
    // @ts-ignore - electron 运行时存在但类型声明可能缺失
    const electron = await import('electron');
    if (electron.app && typeof electron.app.getAppMetrics === 'function') {
      const metrics = electron.app.getAppMetrics();
      const mainPid = process.pid;

      for (const metric of metrics) {
        const pid = metric.pid;
        // 排除主进程、新 worker 进程和明确排除的 PID
        if (pid === mainPid || excludePids.includes(pid)) {
          continue;
        }
        // 尝试终止残留进程
        try {
          process.kill(pid, 'SIGTERM');
          logger.log(`[NapCat] [Process] 已清理残留进程: PID ${pid} (${metric.type})`);
        } catch {
          // 进程可能已经不存在，忽略错误
        }
      }
    }
  } catch (error) {
    // Electron API 不可用或出错，静默忽略
    logger.logDebug?.('[NapCat] [Process] 清理残留进程时出错:', error);
  }
}

/**
 * 重启 Worker 进程
 */
export async function restartWorker (secretKey?: string, port?: number): Promise<void> {
  if (isRestarting || isShuttingDown) return;
  if (!currentWorker) {
    await startWorker(false);
    return;
  }
  isRestarting = true;
  try {
    await stopWorker(currentWorker);
  } finally {
    isRestarting = false;
  }
  if (isShuttingDown) return;
  await startWorker(false, secretKey, port);
  if (isElectron && currentWorker?.pid) {
    await cleanupOrphanedProcesses([process.pid, currentWorker.pid]);
  }
}

async function stopWorker (worker: IWorkerProcess): Promise<void> {
  const workerPid = worker.pid;

  // Only address the old child. A late kill timer must not affect its replacement.
  await new Promise<void>((resolve) => {
    let forceTimeout: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(() => {
      logger.logWarn('[NapCat] [Process] Worker进程未在 5 秒内退出，尝试发送强制关闭信号');
      // 再等待 2 秒
      forceTimeout = setTimeout(() => {
        logger.logWarn('[NapCat] [Process] Worker进程仍未退出，尝试 kill');
        worker.kill();
        resolve();
      }, 2000);
      worker.postMessage({ type: 'shutdown' });
    }, 5000);

    worker.once('exit', () => {
      clearTimeout(timeout);
      clearTimeout(forceTimeout);
      resolve();
    });
    worker.postMessage({ type: 'restart-prepare' });
  });

  // macOS 等待该 Worker 的 exit 事件，不按可能已复用的 PID 终止其他进程。
  if (process.platform !== 'darwin' && workerPid && isProcessAlive(workerPid)) {
    logger.logWarn(`[NapCat] [Process] 进程 ${workerPid} 仍在运行，尝试强制杀掉`);
    forceKillProcess(workerPid);
    await new Promise(resolve => setTimeout(resolve, 1000));
    if (isProcessAlive(workerPid)) {
      logger.logError(`[NapCat] [Process] 进程 ${workerPid} 无法终止，可能需要手动处理`);
    }
  }

  await new Promise(resolve => setTimeout(resolve, 3000));

  if (process.platform === 'darwin' && currentWorker === worker) {
    throw new Error('旧 Worker 尚未退出，停止重启以避免重复运行');
  }
}

/**
 * 启动 Worker 进程
 * @param passQuickLogin 是否传递快速登录参数，默认为 true，重启时为 false
 * @param secretKey WebUI JWT 密钥
 * @param preferredPort 优先使用的 WebUI 端口
 */
async function startWorker (passQuickLogin: boolean = true, secretKey?: string, preferredPort?: number): Promise<void> {
  if (isShuttingDown) return;
  if (!processManager) {
    throw new Error('进程管理器未初始化');
  }

  const workerScript = getWorkerScriptPath();
  const processType = getProcessTypeName();

  // 只在首次启动时传递 -q 或 --qq 参数给 worker 进程
  const workerArgs: string[] = [];
  if (passQuickLogin) {
    const args = process.argv.slice(2);
    const qIndex = args.findIndex(arg => arg === '-q' || arg === '--qq');
    if (qIndex !== -1 && qIndex + 1 < args.length) {
      const qFlag = args[qIndex];
      const qValue = args[qIndex + 1];
      if (qFlag && qValue) {
        workerArgs.push(qFlag, qValue);
      }
    }
  }

  const child = processManager.createWorker(workerScript, workerArgs, {
    env: {
      ...process.env,
      NAPCAT_WORKER_PROCESS: '1',
      ...(secretKey ? { NAPCAT_WEBUI_JWT_SECRET_KEY: secretKey } : {}),
      ...(preferredPort ? { NAPCAT_WEBUI_PREFERRED_PORT: String(preferredPort) } : {}),
    },
    stdio: isElectron ? 'pipe' : ['inherit', 'pipe', 'pipe', 'ipc'],
  });

  currentWorker = child;
  let nativeReady = false;

  // 监听标准输出（直接转发）
  if (child.stdout) {
    child.stdout.on('data', (data: Buffer) => {
      process.stdout.write(data);
    });
  }

  // 监听标准错误（直接转发）
  if (child.stderr) {
    child.stderr.on('data', (data: Buffer) => {
      process.stderr.write(data);
    });
  }

  // 监听子进程消息
  child.on('message', (msg: unknown) => {
    if (child !== currentWorker || isShuttingDown || isRestarting) return;
    // 处理重启请求
    if (typeof msg === 'object' && msg !== null && 'type' in msg) {
      const message = msg as WorkerMessage;
      if (message.type === 'native-ready') {
        nativeReady = true;
      } else if (message.type === 'restart') {
        restartWorker(message.secretKey, message.port).catch(e => {
          logger.logError(`[NapCat] [${processType}] 重启Worker进程失败:`, e);
        });
      } else if (message.type === 'login-success') {
        logger.log(`[NapCat] [${processType}] Worker进程已登录成功，切换到正常重试策略`);
      }
    }
  });

  // 监听子进程退出
  child.on('exit', (code: unknown, signal: unknown) => {
    if (child !== currentWorker) return;
    currentWorker = null;
    const action = workerExitAction(process.platform, isRestarting || isShuttingDown, nativeReady, code);
    if (action === 'ignore') return;
    if (code !== 0 || signal) {
      const reason = typeof signal === 'string' && /^SIG[A-Z]+$/.test(signal) ? signal : typeof code === 'number' ? code : 'unknown';
      logger.logError(`[NapCat] [${processType}] Worker 退出 (${reason})`);
    }
    if (action === 'stop') {
      logger.logError(`[NapCat] [${processType}] macOS 宿主或原生初始化失败，已停止自动重试`);
      if (mayExitShell(process, false)) process.exit(MAC_HOST_EXIT);
      return;
    }
    // 如果不是由于主动重启或关闭引起的退出，尝试自动重新拉起
    if (!isRestarting && !isShuttingDown) {
      const now = Date.now();

      // 清理超出时间窗口的崩溃记录
      while (recentCrashTimestamps.length > 0 && now - recentCrashTimestamps[0]! > CRASH_TIME_WINDOW) {
        recentCrashTimestamps.shift();
      }

      // 记录本次崩溃
      recentCrashTimestamps.push(now);

      if (recentCrashTimestamps.length >= MAX_CRASHES_IN_WINDOW) {
        logger.logError(`[NapCat] [${processType}] Worker进程在 ${CRASH_TIME_WINDOW / 1000} 秒内异常退出 ${MAX_CRASHES_IN_WINDOW} 次，停止自动重试`);
        if (mayExitShell(process, false)) process.exit(1);
        return;
      }

      logger.logWarn(`[NapCat] [${processType}] Worker进程意外退出 (${recentCrashTimestamps.length}/${MAX_CRASHES_IN_WINDOW})，正在尝试重新拉起...`);

      startWorker(true).catch(e => {
        logger.logError(`[NapCat] [${processType}] 重新拉起Worker进程失败:`, e);
      });
    }
  });

  // Keep an error listener after spawn for failed IPC and late utility errors.
  if (process.platform === 'darwin') {
    child.on('error', () => logger.logError(`[NapCat] [${processType}] macOS Worker 进程或通信异常`));
  }
  // 等待进程成功 spawn
  await new Promise<void>((resolve, reject) => {
    const onSpawn = () => {
      child.off('error', onError);
      resolve();
    };
    const onError = (...args: unknown[]) => {
      const err = args[0] as Error;
      if (process.platform !== 'darwin') logger.logError(`[NapCat] [${processType}] Worker进程启动失败:`, err);
      child.off('spawn', onSpawn);
      reject(err);
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

/**
 * 启动 Master 进程
 */
async function startMasterProcess (): Promise<void> {
  // 连接命名管道（可通过环境变量禁用）
  if (!ENV.isPipeDisabled) {
    await connectToNamedPipe(logger).catch(e =>
      logger.logError('命名管道连接失败', e)
    );
  }

  // 启动 Worker 进程
  await startWorker();

  if (!mayExitShell(process, false)) return;
  // 优雅关闭处理
  const shutdown = () => {
    isShuttingDown = true;
    if (currentWorker) {
      currentWorker.postMessage({ type: 'shutdown' });
      setTimeout(() => {
        currentWorker?.kill();
        process.exit(0);
      }, 1000);
    } else {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());
}

/**
 * 启动 Worker 进程（子进程入口）
 */
async function startWorkerProcess (): Promise<void> {
  if (process.platform === 'darwin') assertMacWorker();
  if (!processManager) {
    throw new Error('进程管理器未初始化');
  }

  // 预加载 Node Addon（如果设置了环境变量）
  const preloadAddonPath = process.env['NAPCAT_PRELOAD_NODE_ADDON_PATH'];
  if (preloadAddonPath && process.platform !== 'darwin') {
    try {
      const os = await import('os');
      process.dlopen({ exports: {} }, preloadAddonPath, os.constants.dlopen.RTLD_NOW | os.constants.dlopen.RTLD_GLOBAL);
      logger.log(`[NapCat] [Worker] 已预加载 Node Addon: ${preloadAddonPath}`);
    } catch (error) {
      logger.logError(`[NapCat] [Worker] 预加载 Node Addon 失败: ${preloadAddonPath}`, error);
    }
  }

  // 监听来自父进程的消息
  processManager.onParentMessage((msg: unknown) => {
    if (typeof msg === 'object' && msg !== null && 'type' in msg) {
      if ((msg.type === 'restart-prepare' || msg.type === 'shutdown') && mayExitShell(process, true)) {
        setTimeout(() => {
          process.exit(0);
        }, 100);
      }
    }
  });

  // 注册重启进程函数到 WebUI
  WebUiDataRuntime.setRestartProcessCall(async () => {
    try {
      const success = processManager!.sendToParent({
        type: 'restart',
        secretKey: AuthHelper.getSecretKey(),
        port: webUiRuntimePort,
      });

      if (success) {
        return { result: true, message: '进程重启请求已发送' };
      } else {
        return { result: false, message: '无法与主进程通信' };
      }
    } catch (e) {
      logger.logError('[NapCat] [Process] 发送重启请求失败:', e);
      return {
        result: false,
        message: '发送重启请求失败: ' + (e as Error).message,
      };
    }
  });

  // 启动 NapCat 核心
  await NCoreInitShell(() => {
    if (process.platform === 'darwin') processManager?.sendToParent({ type: 'native-ready' });
  });
}

function checkMacStartup () {
  if (process.platform !== 'darwin') return;
  assertMacRuntime();
  assertMacRole(process, process.env);
  if (process.env['NAPCAT_WORKER_PROCESS'] === '1') assertMacWorker();
}

function onMacWillQuit () {
  isShuttingDown = true;
  const worker = currentWorker;
  if (!worker) return;
  try {
    worker.kill();
  } catch {
    logger.logWarn('[NapCat] [Process] Worker 退出时已不可用');
  }
}

async function main (): Promise<void> {
  // Reject unsupported hosts before reading the local .env or creating folders.
  checkMacStartup();
  ENV = loadEnvironment();
  checkMacStartup();
  const pathWrapper = new NapCatPathWrapper();
  logger = new LogWrapper(pathWrapper.logsPath);
  if (!ENV.isWorkerProcess && !ENV.isMultiProcessDisabled) {
    logger.setFileLogEnabled(false);
  }

  // 单进程模式：直接启动核心
  if (process.platform !== 'darwin' && ENV.isMultiProcessDisabled) {
    await NCoreInitShell();
    return;
  }

  // 多进程模式：初始化进程管理器
  const result = await createProcessManager(onMacWillQuit);
  processManager = result.manager;
  isElectron = result.isElectron;

  // 根据进程类型启动
  if (ENV.isWorkerProcess) {
    await startWorkerProcess();
  } else {
    await startMasterProcess();
  }
}

// 启动应用
main().catch((e: unknown) => {
  if (process.platform === 'darwin') {
    const incompatible = e instanceof MacHostError;
    const reason = incompatible && /^[a-z][a-z-]{0,47}$/.test(e.reason) ? ` (${e.reason})` : '';
    const message = incompatible ? `[NapCat] [Process] macOS 宿主不兼容，已停止启动${reason}` : '[NapCat] [Process] macOS 进程启动失败';
    if (logger) logger.logError(message);
    else console.error(message);
    const worker = ENV?.isWorkerProcess ?? process.env['NAPCAT_WORKER_PROCESS'] === '1';
    if (mayExitShell(process, worker)) process.exit(incompatible ? MAC_HOST_EXIT : 1);
    return;
  }
  if (logger) logger.logError('[NapCat] [Process] 启动失败:', e);
  else console.error('[NapCat] [Process] 启动失败:', e);
  process.exit(1);
});
