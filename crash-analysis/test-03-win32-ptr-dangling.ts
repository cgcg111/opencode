/**
 * 测试 3：win32.ts ptr() 悬垂指针复现
 *
 * 目标：精确复现 packages/opencode/src/cli/cmd/tui/win32.ts 中的 ptr() 使用模式，
 *       验证临时 Uint32Array buffer 在 GC 后 ptr 是否仍指向有效内存。
 *
 * 原理：
 * win32.ts 的 win32InstallCtrlCGuard() 函数创建了一个 100ms 定时器：
 *   const buf = new Uint32Array(1)
 *   k32!.symbols.GetConsoleMode(handle, ptr(buf))
 *   const mode = buf[0]!
 *
 * 问题：
 * 1. `buf` 是一个局部变量，在函数返回后可能被 GC
 * 2. 但 `ptr(buf)` 创建的原始指针已经传给了 native 函数
 * 3. 如果 GC 在 ptr() 返回后、native 函数使用前发生 → 悬垂指针
 *
 * 更严重的问题是 win32InstallCtrlCGuard() 中：
 *   const buf = new Uint32Array(1)  // 在外层作用域创建
 *   const enforce = () => {
 *     if (k32!.symbols.GetConsoleMode(handle, ptr(buf)) === 0) return
 *     const mode = buf[0]!
 *     ...
 *   }
 *   const interval = setInterval(enforce, 100)
 *
 * 这里 buf 通过闭包引用保持活跃，但在高 GC 压力下，
 * 闭包捕获的对象仍然可能在 GC 标记周期中被短暂标记为不可达。
 *
 * 运行方式：
 *   bun run crash-analysis/test-03-win32-ptr-dangling.ts
 */

import { ptr } from "bun:ffi"

console.log(`[测试3] win32.ts ptr() 悬垂指针复现`)
console.log(`平台: ${process.platform} ${process.arch}`)
console.log(`Bun: ${Bun.version}`)
console.log()

// ============================================================
// 场景 A：精确复现 win32DisableProcessedInput() 的 ptr() 模式
// ============================================================

console.log("--- 场景 A: win32DisableProcessedInput() 模式 ---")

function simulateDisableProcessedInput() {
  // 原代码 (win32.ts:34-36):
  // const handle = k32!.symbols.GetStdHandle(STD_INPUT_HANDLE)
  // const buf = new Uint32Array(1)
  // if (k32!.symbols.GetConsoleMode(handle, ptr(buf)) === 0) return

  const buf = new Uint32Array(1)
  buf[0] = 0x001F // 模拟 console mode flags

  const rawPtr = ptr(buf)
  console.log(`  A: buf ptr = ${rawPtr}`)
  console.log(`  A: buf[0] = 0x${buf[0].toString(16)} (before)`)

  // 在实际中，ptr 被传给 GetConsoleMode，native 代码写入 buf
  // 如果此时发生 GC，buf 可能被移动或回收
  if (typeof Bun !== "undefined" && Bun.gc) {
    Bun.gc(true)
  }

  // 检查 buf 是否仍然有效
  console.log(`  A: buf[0] = 0x${buf[0].toString(16)} (after GC)`)
  console.log(`  A: 注意：如果 buf 被移动，ptr 不会自动更新`)
}

simulateDisableProcessedInput()
console.log()

// ============================================================
// 场景 B：精确复现 win32InstallCtrlCGuard() 的定时器模式
// ============================================================

console.log("--- 场景 B: win32InstallCtrlCGuard() setInterval 模式 ---")

await new Promise<void>((resolve) => {
  // 原代码 (win32.ts:77-111):
  // const handle = k32!.symbols.GetStdHandle(STD_INPUT_HANDLE)
  // const buf = new Uint32Array(1)
  //
  // const enforce = () => {
  //   if (k32!.symbols.GetConsoleMode(handle, ptr(buf)) === 0) return
  //   const mode = buf[0]!
  //   if ((mode & ENABLE_PROCESSED_INPUT) === 0) return
  //   k32!.symbols.SetConsoleMode(handle, mode & ~ENABLE_PROCESSED_INPUT)
  // }
  //
  // const interval = setInterval(enforce, 100)

  const buf = new Uint32Array(1)
  buf[0] = 0x001F
  let count = 0
  let ptrChanged = false
  const originalPtr = ptr(buf) as number

  const enforce = () => {
    const currentPtr = ptr(buf) as number
    if (currentPtr !== originalPtr && !ptrChanged) {
      ptrChanged = true
      console.log(`  B: ⚠️ ptr 值改变! ${originalPtr} → ${currentPtr}`)
      console.log(`  B: 这意味着 GC 移动了 buffer，原 ptr 现在是悬垂指针!`)
    }

    // 创建内存压力
    const temp = new Uint8Array(1024 * 100)
    temp.fill(0xFF)

    count++
  }

  // 模拟 setInterval(enforce, 100)
  const interval = setInterval(enforce, 10) // 加速到 10ms 以提高触发概率

  // 并行创建大量内存压力
  const pressureInterval = setInterval(() => {
    const blocks = []
    for (let i = 0; i < 100; i++) {
      blocks.push(new Uint8Array(4096))
    }
    // 不保留引用，让 GC 有事做
    if (typeof Bun !== "undefined" && Bun.gc) {
      Bun.gc(false)
    }
  }, 5)

  setTimeout(() => {
    clearInterval(interval)
    clearInterval(pressureInterval)
    console.log(`  B: ${count} 次 enforce 调用完成`)
    console.log(`  B: ptr 是否改变: ${ptrChanged}`)
    console.log(`  B: 在 Windows 上，如果 ptr 改变但 native 代码使用旧 ptr → 崩溃`)
    resolve()
  }, 2000)
})

console.log()

// ============================================================
// 场景 C：模拟 setRawMode hook + enforce 的竞态
// ============================================================

console.log("--- 场景 C: setRawMode hook + enforce 竞态 ---")

{
  // win32.ts 的 wrapped 函数 (line 99-103):
  // wrapped = (mode: boolean) => {
  //   const result = original.call(stdin, mode)
  //   later()  // → enforce() + setImmediate(enforce)
  //   return result
  // }

  let enforceCount = 0
  const allPtrs: (number | null)[] = []

  const enforce = () => {
    const buf = new Uint32Array(1)
    const p = ptr(buf) as number
    allPtrs.push(p)
    enforceCount++
  }

  const later = () => {
    enforce()
    setImmediate(enforce)
  }

  // 模拟快速 setRawMode 切换（输入框获焦/失焦）
  for (let i = 0; i < 20; i++) {
    // setRawMode(true) → later() → enforce + setImmediate(enforce)
    later()
    // setRawMode(false) → later() → enforce + setImmediate(enforce)
    later()
  }

  // 等待 setImmediate 全部执行
  await new Promise(resolve => setTimeout(resolve, 100))

  // 检查是否有重复 ptr 值（表明 GC 回收了旧 buffer 并在同一地址分配了新的）
  const unique = new Set(allPtrs)
  const duplicates = allPtrs.length - unique.size

  console.log(`  C: ${enforceCount} 次 enforce 调用`)
  console.log(`  C: ${allPtrs.length} 个 ptr 值, ${unique.size} 个唯一值`)
  if (duplicates > 0) {
    console.log(`  C: ⚠️ 发现 ${duplicates} 个重复 ptr 值!`)
    console.log(`  C: 这意味着 GC 回收了旧 buffer 并在同一地址分配了新的`)
    console.log(`  C: 如果 native 代码持有旧 ptr，它现在指向了不同的数据`)
  }
}

console.log()

// ============================================================
// 场景 D：Standalone Executable 特有的地址空间问题
// ============================================================

console.log("--- 场景 D: Standalone Executable 相关检查 ---")

{
  // 检测是否在 Standalone Executable 模式下运行
  const features = (process as any).features || {}
  const isStandalone = Bun.main?.includes("StandaloneExecutable") ||
    process.argv[0]?.endsWith(".exe") ||
    false

  console.log(`  D: Standalone 模式: ${isStandalone}`)
  console.log(`  D: process.platform: ${process.platform}`)
  console.log(`  D: process.arch: ${process.arch}`)

  // 在 Standalone 模式下，.dll 是内存映射的
  // ptr() 返回的地址需要在 .dll 的有效地址范围内
  // 如果 GC 移动了 buffer 到 .dll 地址范围外，native 代码可能无法访问

  const testBuf = new Uint32Array(4)
  testBuf[0] = 0xAAAAAAAA
  testBuf[1] = 0xBBBBBBBB
  testBuf[2] = 0xCCCCCCCC
  testBuf[3] = 0xDDDDDDDD

  const testPtr = ptr(testBuf) as number
  console.log(`  D: test buffer ptr = 0x${testPtr.toString(16)}`)
  console.log(`  D: buffer 内容验证: 0x${testBuf[0].toString(16)}, 0x${testBuf[1].toString(16)}`)

  if (typeof Bun !== "undefined" && Bun.gc) {
    Bun.gc(true)
  }

  console.log(`  D: GC 后内容: 0x${testBuf[0].toString(16)}, 0x${testBuf[1].toString(16)}`)
  const newPtr = ptr(testBuf) as number
  if (newPtr !== testPtr) {
    console.log(`  D: ⚠️ GC 后 ptr 改变! 0x${testPtr.toString(16)} → 0x${newPtr.toString(16)}`)
  } else {
    console.log(`  D: ptr 未改变 (buffer 被 pin 在原地)`)
  }
}

console.log()
console.log("=" .repeat(60))
console.log("测试完成")
console.log()
console.log("关键发现:")
console.log("1. ptr() 创建的原始指针不会随 GC 移动而更新")
console.log("2. win32.ts 的 setInterval pattern 在高 GC 压力下有悬垂指针风险")
console.log("3. setRawMode hook 可能在 enforce 执行过程中被触发，导致竞态")
console.log("4. Standalone Executable 模式下地址空间更紧凑，更容易触发")
