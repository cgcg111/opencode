/**
 * 测试 4：@opentui/core 渲染崩溃精确复现
 *
 * 目标：使用 @opentui/core 的真实 API 复现输入时的崩溃。
 *       这是最接近真实崩溃场景的测试。
 *
 * 前提：
 *   需要在项目根目录运行（需要 node_modules 中的 @opentui/core）
 *   bun run crash-analysis/test-04-opentui-render-crash.ts
 *
 * 如果 @opentui/core 未安装，脚本会优雅退出。
 */

console.log(`[测试4] @opentui/core 渲染崩溃精确复现`)
console.log(`平台: ${process.platform} ${process.arch}`)
console.log(`Bun: ${Bun.version}`)
console.log()

let core: typeof import("@opentui/core")

try {
  core = await import("@opentui/core")
} catch (e) {
  console.log("⚠️ @opentui/core 未找到，使用模拟模式")
  console.log("   请在 opencode 项目根目录执行 bun install 后重试")
  console.log()
  console.log("此测试需要 @opentui/core 的 native 库才能复现真实的 FFI 崩溃。")
  console.log("以下是在有 @opentui/core 时会执行的测试步骤：")
  console.log()
  console.log("1. 创建 EditBuffer 实例")
  console.log("2. 创建 EditorView 实例")
  console.log("3. 在紧密循环中交替执行 insertChar + render")
  console.log("4. 施加 GC 压力")
  console.log("5. 在 Windows useThread=true 模式下触发并发访问")
  console.log()
  process.exit(0)
}

const { EditBuffer, EditorView, createCliRenderer } = core

// ============================================================
// 场景 A：直接使用 EditBuffer API 模拟输入
// ============================================================

console.log("--- 场景 A: EditBuffer 快速插入 ---")

{
  const buf = EditBuffer.create("unicode")
  const view = EditorView.create(buf, 80, 24)

  const text = "Hello World! 这是一个测试。Quick brown fox jumps over the lazy dog. 🎉"

  // 逐字符插入（模拟用户打字）
  for (const char of text) {
    buf.insertChar(char)
  }

  const content = buf.getText()
  console.log(`  A: 插入 ${text.length} 个字符`)
  console.log(`  A: buffer 内容长度: ${content.length}`)
  console.log(`  A: 内容匹配: ${content === text}`)

  buf.destroy()
  view.destroy()
}

console.log()

// ============================================================
// 场景 B：快速 setText + 渲染（模拟模型输出）
// ============================================================

console.log("--- 场景 B: 快速 setText + GC 压力 ---")

{
  const buf = EditBuffer.create("unicode")
  const view = EditorView.create(buf, 120, 40)

  const chunks = [
    "I'll help you implement that feature.\n\n",
    "First, let's look at the existing code:\n\n",
    "```typescript\n",
    "export function processInput(text: string): Result {\n",
    "  const tokens = tokenize(text)\n",
    "  const ast = parse(tokens)\n",
    "  return evaluate(ast)\n",
    "}\n",
    "```\n\n",
    "Now let's modify it to handle the edge case:\n\n",
    "```typescript\n",
    "export function processInput(text: string): Result {\n",
    "  if (!text || text.trim().length === 0) {\n",
    "    return { type: 'empty', value: null }\n",
    "  }\n",
    "  const tokens = tokenize(text)\n",
    "  const ast = parse(tokens)\n",
    "  return evaluate(ast)\n",
    "}\n",
    "```\n",
  ]

  let ops = 0
  for (const chunk of chunks) {
    // 模拟模型流式返回：每个 chunk 用 replaceText 追加
    const current = buf.getText()
    buf.setText(current + chunk)
    ops++

    // GC 压力
    if (ops % 5 === 0) {
      const temp = []
      for (let i = 0; i < 1000; i++) {
        temp.push(new Uint8Array(512))
      }
      if (typeof Bun !== "undefined" && Bun.gc) {
        Bun.gc(false)
      }
    }
  }

  console.log(`  B: ${ops} 次 setText 调用`)
  console.log(`  B: 最终内容长度: ${buf.getText().length}`)

  buf.destroy()
  view.destroy()
}

console.log()

// ============================================================
// 场景 C：快速创建/销毁 EditBuffer（组件生命周期）
// ============================================================

console.log("--- 场景 C: EditBuffer 快速创建/销毁 ---")

{
  for (let i = 0; i < 50; i++) {
    const buf = EditBuffer.create("unicode")
    const view = EditorView.create(buf, 80, 24)

    buf.setText(`Test content ${i}`)
    buf.insertChar("!")

    // 立即销毁（模拟组件快速卸载）
    buf.destroy()
    view.destroy()

    // 间歇 GC
    if (i % 10 === 0 && typeof Bun !== "undefined" && Bun.gc) {
      Bun.gc(true)
    }
  }

  console.log(`  C: 50 轮 create/destroy 完成`)
}

console.log()

// ============================================================
// 场景 D：尝试在 non-TTY 环境创建完整渲染器
// ============================================================

console.log("--- 场景 D: 非 TTY 环境渲染器测试 ---")

try {
  // 尝试创建渲染器（在非 TTY 环境中可能失败）
  if (process.stdin.isTTY) {
    console.log(`  D: 检测到 TTY，可以创建渲染器`)
    // 不在自动化测试中实际创建渲染器，因为它会接管终端
    console.log(`  D: 跳过（避免接管终端）`)
  } else {
    console.log(`  D: 非 TTY 环境，createCliRenderer 会以 testing 模式运行`)

    const renderer = await createCliRenderer({
      testing: true,
      useThread: process.platform === "win32", // Windows 默认启用
    })

    // 模拟几帧渲染
    for (let i = 0; i < 10; i++) {
      // renderer.requestRender() 会触发 renderNative
      renderer.requestRender()
      await new Promise(r => setTimeout(r, 16)) // 等待一帧
    }

    // 清理
    await renderer.destroy()
    console.log(`  D: 渲染器创建/销毁成功`)
  }
} catch (e: any) {
  console.log(`  D: 渲染器测试失败: ${e.message}`)
  console.log(`  D: 这在非 Windows 或非 TTY 环境中是预期的`)
}

console.log()

// ============================================================
// 场景 E：模拟真实的 Prompt 组件行为
// ============================================================

console.log("--- 场景 E: 模拟 Prompt 组件输入行为 ---")

{
  const buf = EditBuffer.create("unicode")
  const view = EditorView.create(buf, 80, 6) // 模拟 maxHeight=6 的输入框

  // 模拟用户输入一段提示
  const prompt = "Fix the bug in src/server.ts where the WebSocket connection drops after 30 seconds of inactivity"

  // 1. 逐字符输入
  for (const char of prompt) {
    buf.insertChar(char)
    // 每次输入后检查视觉光标（这会触发 native 调用）
    const cursor = view.getVisualCursor()
  }

  console.log(`  E1: 输入 ${prompt.length} 个字符`)
  console.log(`  E1: 光标位置: row=${view.getVisualCursor().visualRow}, col=${view.getVisualCursor().visualCol}`)

  // 2. 模拟 Ctrl+A 全选 + 删除
  buf.setText("")
  console.log(`  E2: 清空内容`)

  // 3. 重新输入（模拟用户修改提示）
  const newPrompt = "Refactor the authentication module to use JWT tokens"
  for (const char of newPrompt) {
    buf.insertChar(char)
  }

  // 4. 模拟历史导航（setText 覆盖）
  const historyEntry = "Previous prompt from history"
  buf.setText(historyEntry)
  console.log(`  E3: 从历史恢复: "${historyEntry}"`)

  // 5. 模拟 GC 在操作间隙发生
  if (typeof Bun !== "undefined" && Bun.gc) {
    Bun.gc(true)
  }

  // 6. 继续操作（如果 callback 被 GC，这里会崩溃）
  buf.insertChar("!")
  const finalText = buf.getText()
  console.log(`  E4: GC 后操作成功, 最终内容: "${finalText}"`)

  buf.destroy()
  view.destroy()
}

console.log()
console.log("=" .repeat(60))
console.log("测试完成")
console.log()
console.log("注意：在 Linux 上运行此测试不会触发真正的崩溃，因为：")
console.log("1. Linux 不使用 JSFFIFunction::trampoline（直接调用）")
console.log("2. Linux 上 useThread=false（无并发渲染）")
console.log("3. Linux 不需要 win32.ts 的 kernel32 FFI 调用")
console.log()
console.log("要在 Windows 上复现崩溃：")
console.log("1. 安装 opencode-ai@1.2.27")
console.log("2. 使用 Bun v1.3.10")
console.log("3. 在 TUI 中快速输入文字，同时有模型正在返回内容")
console.log("4. 或者快速切换 session/agent，触发组件快速挂载/卸载")
