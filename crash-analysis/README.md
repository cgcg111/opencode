# OpenCode v1.2.27 TUI 崩溃分析报告

## 崩溃信息

```
Bun v1.3.10 (30e609e) on windows x86_64 [StandaloneExecutable]
Segmentation fault at address 0xFFFFFFFFFFFFFFF8

- ??? at 0x5b8e8 in .defdebebcdf79f7f-00000000.dll
- ??? at 0x5930e in .defdebebcdf79f7f-00000000.dll
- ??? at 0x59dbd in .defdebebcdf79f7f-00000000.dll
- ??? at 0x59da8 in .defdebebcdf79f7f-00000000.dll  (重复3次)
- ??? at 0x5a4d6 in .defdebebcdf79f7f-00000000.dll
- ??? at 0x-b3dae2 in .defdebebcdf79f7f-00000000.dll
- ??? at 0x-db5822 in .defdebebcdf79f7f-00000000.dll
- ??? at 0x6d81e in .defdebebcdf79f7f-00000000.dll
- ??? at 0x68216 in .defdebebcdf79f7f-00000000.dll
- 1 unknown/js code
- JSFFIFunction.cpp:166: Zig::JSFFIFunction::trampoline
```

## 关键分析

### 1. 崩溃地址含义

`0xFFFFFFFFFFFFFFF8 = -8`：这是经典的**空指针偏移解引用**模式。在 64 位系统上，访问 `NULL - 8` 或 `NULL + 某结构体偏移` 会产生这种地址。这通常意味着代码试图通过一个已释放/无效的指针访问结构体成员。

### 2. 崩溃入口点

`JSFFIFunction::trampoline`（JSFFIFunction.cpp:166）是 **Windows 独有的** FFI 蹦床函数：

```cpp
// 仅在 Windows 上编译
JSC_DEFINE_HOST_FUNCTION(JSFFIFunction::trampoline,
    (JSC::JSGlobalObject* globalObject, JSC::CallFrame* callFrame))
{
    const auto* function = jsCast<JSFFIFunction*>(callFrame->jsCallee());
    return function->function()(globalObject, callFrame);  // 第 166 行
}
```

在非 Windows 平台上，FFI 函数直接作为 host function 注册，无需蹦床。Windows 的这个间接调用增加了一层指针解引用，使得无效指针问题更容易触发崩溃。

### 3. 栈帧中的递归模式

地址 `0x59da8` 重复出现 3 次，表明崩溃发生在一个递归调用链中。这与 `@opentui/core` 的渲染循环一致：native Zig 代码在渲染过程中通过 JSCallback 回调 JS，JS 处理事件后又可能触发新的 FFI 调用。

### 4. `.defdebebcdf79f7f-00000000.dll` 的含义

这是 Bun standalone executable 的嵌入式 DLL。当 opencode 以 `bun build --compile` 方式发布时，所有代码打包成一个可执行文件，native 代码部分作为内存中的 DLL 加载。这意味着崩溃发生在 Bun 运行时本身的 FFI 层，而不是 opentui 的 native 库。

## 根因分析

### 主要原因：JSCallback 垃圾回收竞态（GC Race Condition）

`@opentui/core` 在初始化时创建了多个 `JSCallback` 对象并将其原始指针传递给 native Zig 库：

```javascript
// 日志回调
const logCallback = new JSCallback((level, msgPtr, msgLenBigInt) => { ... }, {
    args: ["u8", "ptr", "usize"], returns: "void"
});
this.setLogCallback(logCallback.ptr);  // 传递原始指针给 native

// 事件回调
const eventCallback = new JSCallback((namePtr, nameLenBigInt, dataPtr, dataLenBigInt) => { ... }, {
    args: ["ptr", "usize", "ptr", "usize"], returns: "void"
});
this.setEventCallback(eventCallback.ptr);  // 传递原始指针给 native

// NativeSpanFeed 回调
const callback = new JSCallback((streamPtr, eventId, arg0, arg1) => { ... }, {
    args: ["ptr", "u32", "ptr", "u64"], returns: "void"
});
```

**问题**：这些 `JSCallback` 对象被 JS 引擎管理。如果引用链断裂（例如在组件卸载、热更新、或 GC 周期中），native 代码仍持有原始函数指针。当 native 代码尝试调用已释放的回调时，就会产生段错误。

崩溃地址 `-8` 与 JSCallback 内部的 `FFICallbackFunctionWrapper` 结构体布局一致——当 wrapper 被 `delete` 释放后，其 `m_function` 成员（`JSC::Strong<JSC::JSFunction>`）位于对象起始偏移处，而通过已释放指针访问 vtable 或 strong reference 字段就会产生小的负偏移地址。

### 辅助原因 1：Windows 上 useThread=true 导致的线程安全问题

```javascript
// @opentui/core 渲染器初始化（index-0wbvecnk.js:16750-16756）
if (config.useThread === undefined) {
    config.useThread = true;   // Windows 默认启用多线程渲染
}
if (process.platform === "linux") {
    config.useThread = false;  // Linux 禁用
}
ziglib.setUseThread(rendererPtr, config.useThread);
```

在 Windows 上，渲染默认使用独立线程。当用户输入或模型返回文本时：
- **JS 线程**：处理按键事件 → 调用 `editBufferInsertChar()` / `editBufferInsertText()` via FFI
- **渲染线程**：同时调用 `render()` → 读取同一个 text buffer 内容

这两个操作并发访问同一个 native text buffer，如果 Zig 内部没有充分的锁保护，会导致数据竞态。竞态可能导致 buffer 指针损坏，进而在下一次 FFI 回调时崩溃。

### 辅助原因 2：win32.ts 中 ptr() 对临时缓冲区的使用

```typescript
// packages/opencode/src/cli/cmd/tui/win32.ts
const buf = new Uint32Array(1)
if (k32!.symbols.GetConsoleMode(handle, ptr(buf)) === 0) return

// 以 100ms 间隔持续调用
const interval = setInterval(enforce, 100)
```

`ptr(buf)` 创建了指向 JS 管理的 `Uint32Array` 的原始指针。在 `setInterval` 回调中，每 100ms 创建新的 buffer 并获取指针。如果 GC 在 `ptr()` 调用和 native 函数使用之间发生，buffer 可能被回收，导致 dangling pointer。

### 辅助原因 3：Bun v1.3.10 Standalone Executable + Windows FFI 的已知限制

用户使用的是 `[StandaloneExecutable]` 模式。Bun 的 standalone executable 在 Windows 上有一些已知问题：
- Worker 崩溃（commit 84e4a5ce9 修复的 "fix(windows): avoid standalone worker dotenv crash"）
- FFI 函数地址在打包后可能发生变化
- 内存布局与非打包模式不同

## 触发条件总结

崩溃需要以下条件同时满足：

1. **平台**: Windows x86_64
2. **运行模式**: Bun Standalone Executable (npm 安装的 opencode-ai)
3. **Bun 版本**: v1.3.10
4. **触发操作**: 在 TUI 输入框输入文字或模型流式返回内容
5. **内在条件**:
   - `useThread = true`（Windows 默认）
   - 频繁的 FFI 调用（输入/渲染并发）
   - GC 压力导致 JSCallback 被回收

## 测试脚本

| 脚本 | 目的 | 使用 destroy() |
|------|------|----------------|
| test-01 | JSCallback GC 竞态 | 是 |
| test-02 | 并发 FFI EditBuffer + Render | 是 |
| test-03 | win32.ts ptr() 悬垂指针 | 是 |
| test-04 | @opentui/core 渲染崩溃复现 | **是（不符合实际代码）** |
| test-05 | 完整 Windows 复现 | 是 |
| **test-06** | **基于 opencode 实际代码模式** | **否（与实际代码一致）** |

### test-06 关键改进

test-04 通过 `buf.destroy()` / `view.destroy()` 触发崩溃，但 opencode 1.2.27 代码中**从未调用** `destroy()`。test-06 基于对 opencode 源码的详细分析，使用实际的 API 调用模式：

1. **使用 `TextareaRenderable` + `createTestRenderer`**（不是原始 EditBuffer/EditorView）
   - opencode 使用 `<textarea>` JSX 元素，内部封装了 EditBuffer/EditorView
   - 参见 `packages/opencode/src/cli/cmd/tui/component/prompt/index.tsx`

2. **不调用 `destroy()`** — 通过 `renderer.root.remove()` 移除节点让 GC 回收
   - opencode 在路由切换时由 solid-js reconciler 管理组件生命周期
   - 旧的 TextareaRenderable 在 unmount 后成为垃圾，由 GC 回收

3. **模拟真实操作模式**：
   - **场景 A**: 快速打字（`insertText` + `markDirty` + `requestRender`）
   - **场景 B**: 流式 AI 回复（频繁 `setText` + GC 压力）
   - **场景 C**: 快速 session 切换（组件 unmount/remount，不 destroy）
   - **场景 D**: Extmarks 操作（`create` / `clear` / `getAllForTypeId`）
   - **场景 E**: 多 textarea 并发 + 重度 GC（模拟 Prompt + Dialog 共存）
   - **场景 F**: 快速历史导航（`clear` + `setText` 循环）

### 运行 test-06

```bash
# 从仓库根目录运行
bun run crash-analysis/test-06-actual-opencode-patterns.ts
```

### 实际崩溃 vs 测试崩溃堆栈差异

| 对比项 | 实际崩溃 | test-04 崩溃 |
|--------|----------|-------------|
| 运行模式 | StandaloneExecutable | AutoCommand |
| 崩溃地址 | 0xFFFFFFFFFFFFFFF8 (-8) | 0x2A64BFD0180 |
| 栈深度 | 深（递归渲染） | 浅 |
| 递归模式 | 多次 0x59da8 | 无递归 |
| DLL 名 | .defdebebcdf79f7f-00000000.dll (standalone) | opentui.dll (直接) |
| Features | spawn, standalone_executable, workers_spawned, process_dlopen | tsconfig, fetch |
| 触发方式 | GC 回收未 destroy 的 native 对象 | 显式 destroy() |

**关键结论**: 实际崩溃是 GC 在活跃渲染周期中回收了 native FFI 指针，不是显式 destroy 导致。test-06 通过不调用 destroy() 并施加 GC 压力来更准确地模拟这个场景。

## 文件位置索引

| 文件 | 作用 |
|------|------|
| `packages/opencode/src/cli/cmd/tui/win32.ts` | Windows kernel32 FFI 调用 |
| `packages/opencode/src/cli/cmd/tui/app.tsx` | TUI 入口，调用 win32 函数 |
| `packages/opencode/src/cli/cmd/tui/thread.ts` | Worker 线程管理 |
| `packages/opencode/src/cli/cmd/tui/component/prompt/index.tsx` | Prompt 组件（TextareaRenderable 实际使用方式） |
| `node_modules/@opentui/core/index-0wbvecnk.js:11229` | native Zig 库 dlopen |
| `node_modules/@opentui/core/index-0wbvecnk.js:12357-12454` | JSCallback 创建 |
| `node_modules/@opentui/core/index-0wbvecnk.js:18069-18163` | 渲染循环 + renderNative |
| `node_modules/@opentui/core/index.js:5410-5451` | EditBuffer + 事件监听 |
| `bun/src/bun.js/bindings/JSFFIFunction.cpp:163-167` | Windows FFI 蹦床 |
