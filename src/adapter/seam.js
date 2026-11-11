/**
 * 宿主适配缝（Adapter Seam）。
 *
 * 全项目**唯一**允许知道"宿主是谁"的地方。路由层只拿到一个普通对象，
 * 换 harness 时只改这个文件，其余代码不动。
 *
 * 设计约束（来自上游实践的启示）：
 *   1. 不锁定宿主版本 —— 只接受调用方注入的函数，不 import 任何宿主包
 *   2. 缺失即降级 —— 拿不到归属头就用本项目的默认 UA，绝不让服务启动失败
 *   3. 能力是可选集合 —— 缺 logger 用 no-op，缺 attribution 用默认值
 *
 * @module src/adapter/seam.js
 */

const DEFAULT_UA = 'free-model-router/0.1'

/**
 * @typedef {object} SeamOptions
 * @property {(msg: string) => void} [logger]        可选日志接收器
 * @property {() => string | undefined} [attribution] 可选：宿主提供的 User-Agent
 * @property {(s: string) => string} [redact]         可选：日志脱敏函数
 */

/**
 * 创建适配缝。
 * @param {SeamOptions} [options]
 */
export function createSeam(options = {}) {
  const { logger, attribution, redact } = options
  const sink = typeof logger === 'function' ? logger : () => {}

  const resolveUserAgent = () => {
    if (typeof attribution !== 'function') return DEFAULT_UA
    try {
      const value = attribution()
      if (typeof value === 'string' && value.trim() !== '') return value
    } catch {
      /* 宿主实现异常不影响本服务 */
    }
    return DEFAULT_UA
  }

  return {
    /** 是否接上了宿主的归属能力 */
    capabilities: {
      attribution: typeof attribution === 'function',
      logger: typeof logger === 'function',
      redact: typeof redact === 'function',
    },

    /** 统一的日志出口 */
    log(message) {
      sink(redact && typeof redact === 'function' ? redact(String(message)) : String(message))
    },

    /** 出站请求的 User-Agent */
    userAgent: resolveUserAgent,
  }
}

export const seam = createSeam()
