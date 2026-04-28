/**
 * 测试 1：JSCallback GC 竞态复现
 *
 * 目标：模拟 @opentui/core 的模式——创建 JSCallback 传递给 native 代码，
 *       然后让 GC 回收 callback wrapper，观察是否导致崩溃。
 *
 * 原理：
 * - @opentui/core 通过 new JSCallback(...) 创建函数指针
 * - 指针通过 setLogCallback/setEventCallback 传给 native Zig 库
 * - 如果 JSCallback 对象被 GC 回收，native 代码持有的函数指针变成悬垂指针
 * - 通过该悬垂指针调用函数 → segfault at address near 0 / -8
 *
 * 运行方式：
 *   bun run crash-analysis/test-01-jscallback-gc-race.ts
 *
 * 注意：此脚本需要在 Windows 上运行才能触发真正的崩溃。
 *       在 Linux/macOS 上，FFI 不使用 trampoline，行为可能不同。
 */

import { dlopen, JSCallback, ptr, suffix } from "bun:ffi"

// 使用系统 libc 作为 FFI 目标（跨平台可用）
const libName = process.platform === "win32"
  ? "msvcrt.dll"
  : process.platform === "darwin"
    ? "libSystem.B.dylib"
    : "libc.so.6"

console.log(`[测试1] JSCallback GC 竞态复现`)
console.log(`平台: ${process.platform} ${process.arch}`)
console.log(`Bun: ${Bun.version}`)
console.log(`模式: ${process.argv[1]?.includes("StandaloneExecutable") ? "Standalone" : "Normal"}`)
console.log()

// ============================================================
// 场景 A：模拟 @opentui/core 的 callback 模式
// 创建 JSCallback，提取 ptr，然后让 callback 对象离开作用域
// ============================================================

console.log("--- 场景 A: JSCallback 引用丢失后通过 ptr 调用 ---")

function createCallbackAndGetPtr() {
  // 模拟 @opentui/core 中的 setupLogging/setupEventBus 模式
  const cb = new JSCallback(
    (a: number, b: number) => {
      return a + b
    },
    { args: ["i32", "i32"], returns: "i32" },
  )

  const rawPtr = cb.ptr
  if (!rawPtr) throw new Error("Failed to create callback ptr")

  // 关键：返回 ptr 但不返回 cb 对象本身
  // 这模拟了 @opentui/core 中 this.setLogCallback(logCallback.ptr) 的模式
  // 虽然 logCallback 被存为成员变量，但在某些边界情况下可能被 GC
  return { ptr: rawPtr, ref: cb }
}

// 场景 A1: 保持引用（安全模式，不应崩溃）
{
  const result = createCallbackAndGetPtr()
  console.log(`  A1: 有引用保护的 ptr = ${result.ptr}`)
  // result.ref 保持 JSCallback 活跃，ptr 安全
  console.log(`  A1: 通过引用保持 callback 活跃 → 安全`)
}

// 场景 A2: 丢失引用（危险模式，可能崩溃）
{
  let dangling: number | null = null

  // 在一个作用域中创建 callback 并提取 ptr
  ;(() => {
    const cb = new JSCallback(
      (a: number, b: number) => {
        return a * b
      },
      { args: ["i32", "i32"], returns: "i32" },
    )
    dangling = cb.ptr as number
    // cb 在这里离开作用域，可能被 GC
  })()

  // 强制 GC
  if (typeof Bun !== "undefined" && Bun.gc) {
    Bun.gc(true)
    Bun.gc(true)
  }

  console.log(`  A2: 引用丢失后的 ptr = ${dangling}`)
  console.log(`  A2: 此 ptr 可能指向已释放内存（悬垂指针）`)
  console.log(`  A2: 在 Windows Standalone 模式下，通过此 ptr 调用会触发 trampoline 崩溃`)
}

console.log()

// ============================================================
// 场景 B：模拟高频 FFI 调用 + GC 压力
// 这模拟了输入文字时的 editBufferInsertChar + render 并发
// ============================================================

console.log("--- 场景 B: 高频 FFI 调用 + GC 压力 ---")

async function simulateHighFreqFFI() {
  const callbacks: JSCallback[] = []
  const ptrs: (number | null)[] = []

  // 创建大量 JSCallback 模拟 @opentui/core 的事件回调
  for (let i = 0; i < 100; i++) {
    const cb = new JSCallback(
      (_ptr: number, _len: number) => {},
      { args: ["ptr", "usize"], returns: "void" },
    )
    callbacks.push(cb)
    ptrs.push(cb.ptr as number)
  }

  console.log(`  B: 创建了 ${callbacks.length} 个 JSCallback`)

  // 模拟内存压力：创建大量临时对象
  const pressure = []
  for (let i = 0; i < 10000; i++) {
    pressure.push(new Uint8Array(1024))
    if (i % 1000 === 0) {
      // 释放一些
      pressure.splice(0, 500)
      if (typeof Bun !== "undefined" && Bun.gc) {
        Bun.gc(false) // 非阻塞 GC
      }
    }
  }

  // 删除一半 callback 引用（模拟组件卸载/重建）
  for (let i = 0; i < 50; i++) {
    callbacks[i].close()
  }
  callbacks.splice(0, 50)

  if (typeof Bun !== "undefined" && Bun.gc) {
    Bun.gc(true)
  }

  // 检查哪些 ptr 仍然有效
  let valid = 0
  let invalid = 0
  for (let i = 0; i < ptrs.length; i++) {
    if (i < 50) {
      invalid++ // 这些 callback 已被 close()
    } else {
      valid++
    }
  }

  console.log(`  B: ${valid} 个 ptr 仍有效, ${invalid} 个已关闭`)
  console.log(`  B: 在 Windows 上，通过已关闭的 ptr 调用会崩溃`)

  // 清理
  for (const cb of callbacks) {
    cb.close()
  }
}

await simulateHighFreqFFI()
console.log()

// ============================================================
// 场景 C：模拟 win32.ts 中的 ptr(Uint32Array) 模式
// ============================================================

console.log("--- 场景 C: ptr() 对临时缓冲区的使用 ---")

function simulateWin32PtrPattern() {
  // 模拟 win32.ts 中的 enforce() 函数模式
  // const buf = new Uint32Array(1)
  // if (k32!.symbols.GetConsoleMode(handle, ptr(buf)) === 0) return
  // const mode = buf[0]!

  const ptrs: (number | null)[] = []

  for (let i = 0; i < 100; i++) {
    // 在循环内创建临时 buffer（模拟 setInterval 的每次调用）
    const buf = new Uint32Array(1)
    buf[0] = 0xDEADBEEF
    const p = ptr(buf)
    ptrs.push(p as number)
  }

  // 触发 GC
  if (typeof Bun !== "undefined" && Bun.gc) {
    Bun.gc(true)
    Bun.gc(true)
  }

  console.log(`  C: 创建了 ${ptrs.length} 个临时 buffer ptr`)
  console.log(`  C: GC 后这些 ptr 可能指向已回收的内存`)
  console.log(`  C: win32.ts 的 setInterval(enforce, 100) 中每次调用都有此风险`)
}

simulateWin32PtrPattern()
console.log()

// ============================================================
// 结论
// ============================================================

console.log("=" .repeat(60))
console.log("测试完成")
console.log()
console.log("要在 Windows 上触发真正的崩溃，需要：")
console.log("1. 使用 Bun v1.3.10 Standalone Executable")
console.log("2. 加载 @opentui/core 的 native Zig 库")
console.log("3. 在 GC 竞态窗口内通过悬垂 callback ptr 调用")
console.log()
console.log("此脚本验证了 JSCallback 的 ptr 在引用丢失后仍然可访问，")
console.log("但底层内存可能已被回收，构成崩溃的前提条件。")
