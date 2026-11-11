/**
 * SSE → async iterable 的背压安全通道。
 *
 * 单生产者 / 单消费者：
 *   - push() 永不阻塞生产者；无人消费时入队
 *   - read() 挂起消费者而不是轮询；空闲零成本
 *   - push(undefined) 正常结束；push(Error) 让消费者抛出
 *
 * @module src/channel.js
 */

export function createChannel() {
  /** @type {Array<string | undefined | Error>} */
  const backlog = []
  /** @type {Array<(v: string | undefined | Error) => void>} */
  const pending = []
  let finished = false

  const settle = (value) => {
    if (finished) return
    const waiter = pending.shift()
    if (waiter) waiter(value)
    else backlog.push(value)
    if (value === undefined || value instanceof Error) finished = true
  }

  return {
    /** @param {string | undefined | Error} value */
    push: settle,

    /** 主动结束（等价于 push(undefined)） */
    close() {
      settle(undefined)
    },

    /** 主动失败（等价于 push(Error)） */
    fail(error) {
      settle(error instanceof Error ? error : new Error(String(error)))
    },

    /** @returns {AsyncGenerator<string, void, void>} */
    async * read() {
      for (;;) {
        const next = backlog.length > 0
          ? backlog.shift()
          : await new Promise((resolve) => pending.push(resolve))
        if (next instanceof Error) throw next
        if (next === undefined) return
        yield next
      }
    },
  }
}
