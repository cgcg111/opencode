/**
 * 测试 2：并发 FFI 调用复现（EditBuffer + Render 竞态）
 *
 * 目标：模拟 @opentui/core 中 EditBuffer 操作与 Render 循环的并发访问模式。
 *       在 Windows 上 useThread=true 时，渲染线程和 JS 线程同时操作同一个 native buffer。
 *
 * 原理：
 * - 用户输入时，JS 线程调用 editBufferInsertChar/editBufferInsertText (FFI)
 * - 同时，渲染线程调用 render() (FFI) 读取同一个 text buffer
 * - 如果 native Zig 代码缺乏足够的互斥保护，可能导致：
 *   - 读到半更新的 buffer 内容
 *   - 指针在读取过程中被修改 → 解引用无效地址 → segfault
 *
 * 运行方式：
 *   bun run crash-analysis/test-02-concurrent-ffi-editbuffer.ts
 *
 * 注意：此脚本不依赖 @opentui/core native 库，而是用纯 JS 模拟并发 FFI 调用模式。
 *       真正的崩溃需要在 Windows 上使用 opencode 的完整环境。
 */

import { JSCallback, ptr } from "bun:ffi"

console.log(`[测试2] 并发 FFI EditBuffer + Render 竞态模拟`)
console.log(`平台: ${process.platform} ${process.arch}`)
console.log(`Bun: ${Bun.version}`)
console.log()

// ============================================================
// 模拟 @opentui/core 的 EditBuffer 操作模式
// ============================================================

console.log("--- 模拟 EditBuffer 高频操作 ---")

class MockEditBuffer {
  private buffer: Uint8Array
  private ptr: number
  private encoder = new TextEncoder()
  private callbacks: JSCallback[] = []

  constructor(size = 4096) {
    this.buffer = new Uint8Array(size)
    this.ptr = ptr(this.buffer) as number
  }

  // 模拟 editBufferInsertChar - 每次按键调用一次
  insertChar(char: string) {
    const bytes = this.encoder.encode(char)
    // 模拟向 native buffer 写入
    // 实际中这会调用: this.opentui.symbols.editBufferInsertChar(buffer, charBytes, charBytes.length)
    for (let i = 0; i < bytes.length; i++) {
      this.buffer[i] = bytes[i]
    }
  }

  // 模拟 editBufferInsertText - 模型返回时批量调用
  insertText(text: string) {
    const bytes = this.encoder.encode(text)
    for (let i = 0; i < Math.min(bytes.length, this.buffer.length); i++) {
      this.buffer[i] = bytes[i]
    }
  }

  // 模拟 render() - 渲染线程调用
  render() {
    // 实际中这会调用: this.opentui.symbols.render(rendererPtr, force)
    // 渲染过程会读取 text buffer 的内容
    let sum = 0
    for (let i = 0; i < this.buffer.length; i++) {
      sum += this.buffer[i]
    }
    return sum
  }

  // 模拟 JSCallback 创建
  createEventCallback() {
    const cb = new JSCallback(
      (_eventId: number, _arg0: number, _arg1: number) => {
        // 模拟 native 事件回调
        // 这在实际中是 nativeSpanFeedCallback
      },
      { args: ["u32", "ptr", "u64"], returns: "void" },
    )
    this.callbacks.push(cb)
    return cb.ptr
  }

  destroy() {
    for (const cb of this.callbacks) {
      cb.close()
    }
    this.callbacks = []
  }
}

// ============================================================
// 场景 A：快速连续输入（模拟打字）
// ============================================================

console.log("--- 场景 A: 快速连续输入模拟 ---")

{
  const buf = new MockEditBuffer()
  const text = "Hello, 这是一个测试文本，包含中文和特殊字符！🎉"

  const start = performance.now()
  let ops = 0

  // 模拟 100ms 内的快速输入（每个字符一次 FFI 调用）
  for (const char of text) {
    buf.insertChar(char)
    buf.render() // 每次输入后立即触发渲染
    ops += 2 // insertChar + render
  }

  const elapsed = performance.now() - start
  console.log(`  A: ${ops} 次 FFI 调用, ${elapsed.toFixed(2)}ms`)
  console.log(`  A: 在实际场景中，这些调用通过 dlopen 进入 native Zig 代码`)
  console.log(`  A: 使用 useThread=true 时，render() 在独立线程执行`)
  buf.destroy()
}

console.log()

// ============================================================
// 场景 B：模型流式返回（大量 insertText + 持续 render）
// ============================================================

console.log("--- 场景 B: 模型流式返回模拟 ---")

{
  const buf = new MockEditBuffer(65536)

  // 模拟模型返回的 token 流
  const tokens = [
    "I'll", " help", " you", " with", " that", ".\n\n",
    "```typescript\n",
    "function ", "fibonacci", "(n: ", "number)", ": number", " {\n",
    "  if ", "(n <= ", "1) ", "return ", "n\n",
    "  return ", "fibonacci", "(n - ", "1) + ", "fibonacci", "(n - ", "2)\n",
    "}\n",
    "```\n",
  ]

  const start = performance.now()
  let ops = 0
  let renders = 0

  // 模拟 token 到达 + 渲染交替
  for (const token of tokens) {
    buf.insertText(token)
    ops++

    // 每 3 个 token 触发一次渲染（模拟 30fps 渲染循环）
    if (ops % 3 === 0) {
      buf.render()
      renders++
    }
  }

  // 最后一次渲染
  buf.render()
  renders++

  const elapsed = performance.now() - start
  console.log(`  B: ${ops} 次 insertText + ${renders} 次 render = ${ops + renders} 总 FFI 调用`)
  console.log(`  B: 耗时 ${elapsed.toFixed(2)}ms`)
  console.log(`  B: 实际中渲染线程独立运行，insertText 和 render 是真正并发的`)
  buf.destroy()
}

console.log()

// ============================================================
// 场景 C：GC 压力下的并发操作（最可能触发崩溃的组合）
// ============================================================

console.log("--- 场景 C: GC 压力 + 并发 FFI 调用 ---")

{
  const buf = new MockEditBuffer()
  const callbackPtrs: (number | null)[] = []

  // 创建多个 event callback（模拟 @opentui/core 的 callback 注册）
  for (let i = 0; i < 10; i++) {
    const cbPtr = buf.createEventCallback()
    callbackPtrs.push(cbPtr as number)
  }

  console.log(`  C: 创建了 ${callbackPtrs.length} 个事件回调`)

  // 在大量内存分配中穿插 FFI 调用
  let ffiCalls = 0
  const pressure = []
  for (let i = 0; i < 5000; i++) {
    // 内存压力：分配临时对象
    pressure.push(new Uint8Array(2048))
    if (i % 200 === 0) {
      pressure.splice(0, 100)
    }

    // 穿插 FFI 调用
    if (i % 10 === 0) {
      buf.insertChar(String.fromCharCode(65 + (i % 26)))
      ffiCalls++
    }
    if (i % 30 === 0) {
      buf.render()
      ffiCalls++
    }

    // 定期 GC
    if (i % 500 === 0 && typeof Bun !== "undefined" && Bun.gc) {
      Bun.gc(false)
    }
  }

  // 强制完整 GC
  if (typeof Bun !== "undefined" && Bun.gc) {
    Bun.gc(true)
    Bun.gc(true)
  }

  console.log(`  C: ${ffiCalls} 次 FFI 调用在 GC 压力下完成`)
  console.log(`  C: 在 Windows Standalone + useThread=true 环境下，`)
  console.log(`     当 GC 回收了某个 callback 而 native 线程正在回调时 → 崩溃`)
  buf.destroy()
}

console.log()

// ============================================================
// 场景 D：模拟 setTimeout + render 的时序问题
// ============================================================

console.log("--- 场景 D: setTimeout/setInterval + render 时序 ---")

await new Promise<void>((resolve) => {
  const buf = new MockEditBuffer()
  let renderCount = 0
  let inputCount = 0
  const maxIterations = 50

  // 模拟 win32.ts 的 setInterval(enforce, 100)
  const enforceInterval = setInterval(() => {
    // 这模拟了 win32InstallCtrlCGuard 中的 enforce() 函数
    // 每次创建新的临时 buffer 并获取 ptr
    const mode = new Uint32Array(1)
    const modePtr = ptr(mode)
    // 实际中: k32!.symbols.GetConsoleMode(handle, ptr(buf))
    inputCount++
  }, 10)

  // 模拟渲染循环 (requestRender → loop → renderNative)
  const renderLoop = setInterval(() => {
    buf.render()
    renderCount++

    if (renderCount >= maxIterations) {
      clearInterval(enforceInterval)
      clearInterval(renderLoop)
      console.log(`  D: ${renderCount} 次渲染, ${inputCount} 次 win32 enforce 调用`)
      console.log(`  D: 两个 timer 并发运行，模拟实际的 render + win32 enforce 交替`)
      buf.destroy()
      resolve()
    }
  }, 16) // ~60fps
})

console.log()

// ============================================================
// 场景 E：快速组件挂载/卸载（路由切换场景）
// ============================================================

console.log("--- 场景 E: 快速组件挂载/卸载模拟 ---")

{
  for (let cycle = 0; cycle < 10; cycle++) {
    // 模拟组件挂载：创建 EditBuffer + EditorView
    const buf = new MockEditBuffer()
    const cbPtr = buf.createEventCallback()

    // 使用一小段时间
    buf.insertText("test input " + cycle)
    buf.render()

    // 模拟组件卸载：销毁资源
    buf.destroy()

    // 但 cbPtr 仍然存在（native 代码可能仍持有引用）
    // 在真实场景中，如果 native Zig 库的 NativeSpanFeed 线程
    // 在 JS 端 destroy() 后仍然尝试回调 → 崩溃
  }

  // 强制 GC 清理
  if (typeof Bun !== "undefined" && Bun.gc) {
    Bun.gc(true)
  }

  console.log(`  E: 10 轮快速挂载/卸载完成`)
  console.log(`  E: 每轮创建 EditBuffer + callback，使用后立即销毁`)
  console.log(`  E: 在实际中对应路由切换、session 切换等操作`)
}

console.log()
console.log("=" .repeat(60))
console.log("测试完成")
console.log()
console.log("这些场景模拟了导致崩溃的并发访问模式。")
console.log("要触发真正的 segfault，需要在 Windows 上使用 opencode TUI，")
console.log("因为崩溃发生在 @opentui/core 的 native Zig 库 + Bun FFI trampoline 层。")
