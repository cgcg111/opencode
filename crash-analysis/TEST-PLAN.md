# 崩溃复现测试方案

## 测试环境要求

| 项目 | 要求 |
|------|------|
| 操作系统 | Windows x86_64 |
| Bun 版本 | v1.3.10 |
| OpenCode 版本 | v1.2.27 |
| 终端 | Windows Terminal / PowerShell |
| 内存 | ≥ 8GB（更容易触发 GC 压力）|

## 测试脚本说明

### test-01-jscallback-gc-race.ts
**目的**：验证 JSCallback 在引用丢失后的 GC 行为

| 场景 | 测试内容 | 预期结果 |
|------|---------|---------|
| A1 | 有引用保护的 JSCallback | 不崩溃 |
| A2 | 引用丢失后的 JSCallback ptr | Linux 不崩溃，Windows Standalone 可能崩溃 |
| B | 高频创建/销毁 JSCallback + GC | 验证 GC 是否回收了活跃的 callback |
| C | ptr() 对临时 Uint32Array | 验证 GC 后 ptr 是否仍有效 |

### test-02-concurrent-ffi-editbuffer.ts
**目的**：模拟 EditBuffer 操作与 Render 循环的并发访问

| 场景 | 测试内容 | 预期结果 |
|------|---------|---------|
| A | 快速连续 insertChar + render | 验证单线程下的交替调用安全性 |
| B | 模型 token 流 + 渲染 | 验证大量 insertText 调用的稳定性 |
| C | GC 压力 + FFI 调用 | 在 Windows useThread=true 下可能触发并发崩溃 |
| D | setTimeout + render 时序 | 验证定时器和渲染循环的交互 |
| E | 快速组件挂载/卸载 | 验证 destroy 后的资源清理 |

### test-03-win32-ptr-dangling.ts
**目的**：精确复现 win32.ts 中的 ptr() 悬垂指针问题

| 场景 | 测试内容 | 预期结果 |
|------|---------|---------|
| A | DisableProcessedInput 模式 | 验证临时 buffer ptr 的 GC 行为 |
| B | CtrlCGuard setInterval 模式 | 检测定时器中 ptr 值是否因 GC 改变 |
| C | setRawMode hook 竞态 | 检测快速 hook 调用产生的重复 ptr |
| D | Standalone Executable 地址空间 | 验证 ptr 在 GC 前后的一致性 |

### test-04-opentui-render-crash.ts
**目的**：使用 @opentui/core 真实 API 复现崩溃

| 场景 | 测试内容 | 预期结果 |
|------|---------|---------|
| A | EditBuffer 快速插入 | 验证基本 insertChar 功能 |
| B | setText + GC 压力 | 模拟模型输出场景 |
| C | 快速 create/destroy | 模拟组件生命周期 |
| D | 非 TTY 渲染器测试 | 验证 testing 模式下的渲染 |
| E | 完整 Prompt 组件行为模拟 | 最接近真实使用场景的测试 |

### test-05-full-repro-windows.ts
**目的**：综合所有因素的完整复现脚本

同时触发 4 个崩溃因素：
1. JSCallback GC 压力
2. win32.ts FFI 调用模式
3. 高频 EditBuffer 操作
4. 事件回调链

## 手动复现步骤

如果自动化脚本无法触发崩溃，请尝试以下手动步骤：

### 步骤 1：安装指定版本
```powershell
npm install -g opencode-ai@1.2.27
# 确认 Bun 版本
bun --version  # 应为 1.3.10
```

### 步骤 2：启动 TUI
```powershell
opencode
```

### 步骤 3：触发崩溃（方法 A - 快速输入）
1. 在输入框中快速输入一段较长的文字（> 50 个字符）
2. 特别是包含中文、emoji 等多字节字符
3. 在输入过程中按 Ctrl+A 全选，然后继续输入
4. 重复以上操作直到崩溃

### 步骤 4：触发崩溃（方法 B - 模型输出 + 输入）
1. 发送一个会导致较长回复的提示
2. 在模型正在回复（流式输出）时，在输入框中开始输入新内容
3. 这会同时触发 insertText（模型输出）和 insertChar（用户输入）
4. 加上 render 循环的并发 → 三路竞态

### 步骤 5：触发崩溃（方法 C - 快速切换）
1. 创建多个 session
2. 快速在 session 之间切换（Tab 键或 session 列表）
3. 每次切换触发组件卸载/重新挂载
4. 在切换过程中输入文字

## 验证分析正确性的标准

| 验证项 | 方法 | 通过标准 |
|--------|------|---------|
| 崩溃是否与 FFI 相关 | 检查崩溃堆栈 | 包含 JSFFIFunction::trampoline |
| 是否与 GC 相关 | 设置 `BUN_JSC_forceGCSlowPaths=1` | 更容易/更快触发崩溃 |
| 是否与线程相关 | 修改 @opentui/core 禁用 useThread | 崩溃消失或显著减少 |
| 是否与 win32.ts 相关 | 注释掉 win32InstallCtrlCGuard | 崩溃仍然存在但可能减少 |
| 是否 Windows 独有 | 在 Linux/macOS 上运行相同操作 | 不崩溃 |

## 建议的修复方向

1. **短期修复**：在 Windows 上将 `useThread` 设为 `false`（与 Linux 一致）
2. **中期修复**：确保 JSCallback 对象在 native 代码使用期间不被 GC
   - 使用 `prevent_gc` 或 strong reference
   - 在 destroy() 时先通知 native 代码清除 callback 指针
3. **长期修复**：
   - 在 @opentui/core 的 Zig 代码中添加适当的互斥锁
   - 使用 `threadsafe_call` 而非直接调用 JS callback
   - 升级 Bun 版本（> 1.3.10 可能已修复部分 FFI 问题）
