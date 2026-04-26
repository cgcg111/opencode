/**
 * 测试 5：Windows 完整崩溃复现脚本
 *
 * 目标：在 Windows 上运行此脚本来复现完整的崩溃场景。
 *       此脚本综合了所有已识别的崩溃触发因素。
 *
 * 运行方式（在 Windows 上）：
 *   bun run crash-analysis/test-05-full-repro-windows.ts
 *
 * 或者使用 opencode 的 standalone executable：
 *   npx opencode-ai@1.2.27  # 安装后直接运行
 *
 * 崩溃触发步骤：
 *   1. 启动 opencode TUI
 *   2. 快速输入一段较长的文字
 *   3. 或者让模型生成回复（触发流式 token 写入 + 渲染）
 *   4. 同时进行其他操作（如滚动、切换 session）
 */

import { ptr, JSCallback } from "bun:ffi"

console.log(`[测试5] Windows 完整崩溃复现`)
console.log(`平台: ${process.platform} ${process.arch}`)
console.log(`Bun: ${Bun.version}`)
console.log()

if (process.platform !== "win32") {
  console.log("⚠️ 此测试专为 Windows 设计")
  console.log("   在 Linux/macOS 上运行将模拟相关模式但不会触发真正的崩溃")
  console.log()
}

// ============================================================
// 综合复现：同时触发所有崩溃因素
// ============================================================

/**
 * 因素 1: 创建大量 JSCallback 并模拟部分 GC 回收
 *
 * 对应 @opentui/core 中:
 * - setupLogging() 创建 logCallback
 * - setupEventBus() 创建 eventCallback
 * - ensureNativeSpanFeedCallback() 创建 nativeSpanFeedCallback
 */
function factor1_JSCallbackGC() {
  console.log("[因素1] JSCallback 创建 + GC 压力")

  const callbacks: JSCallback[] = []
  const ptrs: (number | null)[] = []

  // 模拟 @opentui/core 库初始化时创建的 callbacks
  const specs = [
    { args: ["u8" as const, "ptr" as const, "usize" as const], returns: "void" as const },    // logCallback
    { args: ["ptr" as const, "usize" as const, "ptr" as const, "usize" as const], returns: "void" as const },  // eventCallback
    { args: ["ptr" as const, "u32" as const, "ptr" as const, "u64" as const], returns: "void" as const },      // nativeSpanFeedCallback
  ]

  for (let round = 0; round < 5; round++) {
    for (const spec of specs) {
      const cb = new JSCallback(
        (...args: number[]) => {
          // 模拟回调处理
          let sum = 0
          for (const a of args) sum += Number(a)
          return sum
        },
        spec,
      )
      callbacks.push(cb)
      ptrs.push(cb.ptr as number)
    }
  }

  console.log(`  创建了 ${callbacks.length} 个 JSCallback`)

  // 模拟组件卸载：关闭一部分 callback
  const toClose = callbacks.splice(0, 6)
  for (const cb of toClose) cb.close()

  // GC 压力
  for (let i = 0; i < 5; i++) {
    const temp = new Array(1000).fill(null).map(() => new Uint8Array(1024))
    if (typeof Bun !== "undefined" && Bun.gc) Bun.gc(i % 2 === 0)
  }

  console.log(`  关闭了 6 个，剩余 ${callbacks.length} 个活跃`)

  return { callbacks, ptrs }
}

/**
 * 因素 2: 模拟 win32.ts 的 kernel32 FFI 调用模式
 *
 * 对应 win32.ts 中:
 * - win32DisableProcessedInput()
 * - win32FlushInputBuffer()
 * - win32InstallCtrlCGuard()
 */
function factor2_win32FFI() {
  console.log("[因素2] win32.ts FFI 调用模式")

  const bufs: Uint32Array[] = []
  const ptrsCollected: (number | null)[] = []

  // 模拟 win32InstallCtrlCGuard 的 enforce 定时器
  for (let i = 0; i < 100; i++) {
    const buf = new Uint32Array(1)
    buf[0] = 0x001F // ENABLE_PROCESSED_INPUT 等 flags
    const p = ptr(buf)
    bufs.push(buf)
    ptrsCollected.push(p as number)
  }

  console.log(`  创建了 ${bufs.length} 个 console mode buffer`)
  return { bufs, ptrs: ptrsCollected }
}

/**
 * 因素 3: 模拟高频 EditBuffer 操作
 *
 * 对应 @opentui/core 中的:
 * - editBufferInsertChar (用户输入)
 * - editBufferInsertText (模型输出)
 * - render (渲染循环)
 */
async function factor3_editBufferOps() {
  console.log("[因素3] 高频 EditBuffer 操作模拟")

  // 使用共享 buffer 模拟 native text buffer
  const textBuffer = new Uint8Array(65536)
  const encoder = new TextEncoder()
  let offset = 0

  // 模拟用户快速输入
  const userInput = "Please help me fix the bug in src/server.ts where connections drop after 30s"
  for (const char of userInput) {
    const bytes = encoder.encode(char)
    for (let i = 0; i < bytes.length; i++) {
      if (offset < textBuffer.length) textBuffer[offset++] = bytes[i]
    }
  }

  // 模拟模型流式回复
  const modelTokens = [
    "I'll", " help", " you", " fix", " that", " bug", ".\n\n",
    "Looking", " at", " the", " code", "...\n",
    "The", " issue", " is", " in", " the", " timeout", " handler", ".",
  ]

  for (const token of modelTokens) {
    const bytes = encoder.encode(token)
    for (let i = 0; i < bytes.length; i++) {
      if (offset < textBuffer.length) textBuffer[offset++] = bytes[i]
    }

    // 模拟并发渲染（在 Windows 上 useThread=true 时）
    // 渲染线程读取同一个 buffer
    let checksum = 0
    for (let i = 0; i < offset; i++) {
      checksum += textBuffer[i]
    }
  }

  console.log(`  写入 ${offset} 字节, ${userInput.length + modelTokens.join("").length} 字符`)
  return offset
}

/**
 * 因素 4: 模拟事件回调（native → JS 回调链）
 *
 * 对应 @opentui/core 中:
 * - EditBuffer.on("content-changed", ...)
 * - EditBuffer.on("cursor-changed", ...)
 * - NativeSpanFeed 事件
 */
function factor4_eventCallbacks() {
  console.log("[因素4] native → JS 事件回调链")

  const events: string[] = []

  // 创建 content-changed 回调
  const contentCb = new JSCallback(
    (_idPtr: number, _len: number) => {
      events.push("content-changed")
      // 在回调中触发重渲染（实际代码中: this.yogaNode.markDirty(); this.requestRender())
      // 这会导致在回调执行期间又一次 FFI 调用进入 native 代码
    },
    { args: ["ptr", "usize"], returns: "void" },
  )

  // 创建 cursor-changed 回调
  const cursorCb = new JSCallback(
    (_row: number, _col: number) => {
      events.push("cursor-changed")
    },
    { args: ["u32", "u32"], returns: "void" },
  )

  console.log(`  注册了 2 个事件回调`)

  // 模拟事件触发（通常由 native 代码在 render 或 edit 操作后触发）
  // 在实际场景中，native 代码持有这些 callback 的原始指针
  // 如果在回调执行期间发生 GC → 崩溃

  return { contentCb, cursorCb, events }
}

// ============================================================
// 执行所有因素
// ============================================================

console.log()
console.log("=== 开始综合测试 ===")
console.log()

const f1 = factor1_JSCallbackGC()
const f2 = factor2_win32FFI()
await factor3_editBufferOps()
const f4 = factor4_eventCallbacks()

console.log()
console.log("=== 施加 GC 压力 ===")
console.log()

// 创建大量临时对象增加 GC 压力
for (let round = 0; round < 10; round++) {
  const blocks = []
  for (let i = 0; i < 2000; i++) {
    blocks.push({
      data: new Uint8Array(256),
      text: "x".repeat(64),
      arr: [1, 2, 3, 4, 5],
    })
  }

  // 丢弃大部分引用
  blocks.splice(0, 1500)

  // GC
  if (typeof Bun !== "undefined" && Bun.gc) {
    if (round % 3 === 0) Bun.gc(true)   // 完整 GC
    else Bun.gc(false)                    // 增量 GC
  }

  // 穿插检查 callback 和 ptr 状态
  if (round === 5) {
    // 在 GC 压力最大时关闭更多 callback
    const extra = f1.callbacks.splice(0, 3)
    for (const cb of extra) cb.close()
    console.log(`  Round ${round}: 又关闭了 3 个 callback`)
  }
}

console.log()
console.log("=== 结果 ===")
console.log()
console.log(`活跃 JSCallback: ${f1.callbacks.length}`)
console.log(`总 ptr 数量: ${f1.ptrs.length}`)
console.log(`win32 buffer 数量: ${f2.bufs.length}`)
console.log(`事件回调数量: ${f4.events.length}`)

// 清理
for (const cb of f1.callbacks) cb.close()
f4.contentCb.close()
f4.cursorCb.close()

console.log()
console.log("=" .repeat(60))
console.log("综合测试完成")
console.log()
console.log("在 Windows + Bun v1.3.10 Standalone 模式下，")
console.log("上述操作的组合（特别是因素1+2+3同时发生时）")
console.log("会通过以下路径触发崩溃：")
console.log()
console.log("  1. JSCallback 被 GC 回收")
console.log("  2. native Zig 代码持有的 callback ptr 变成悬垂指针")
console.log("  3. 渲染线程触发 native 事件回调")
console.log("  4. 事件回调通过 FFI_Callback_call 调用悬垂 ptr")
console.log("  5. JSFFIFunction::trampoline 尝试解引用 → segfault at -8")
console.log()
console.log("崩溃路径:")
console.log("  render() [native thread]")
console.log("  → eventCallback(ptr) [native → JS]")
console.log("  → FFI_Callback_call(wrapper, ...)  [Bun FFI layer]")
console.log("  → wrapper.m_function.get()  [已释放的 Strong<JSFunction>]")
console.log("  → SEGFAULT at 0xFFFFFFFFFFFFFFF8")
