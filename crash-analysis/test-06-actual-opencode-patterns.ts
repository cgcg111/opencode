/**
 * Test 06: Crash reproduction using actual opencode code patterns
 *
 * This test mirrors the real opencode TUI rendering pipeline:
 *   - Uses createTestRenderer (not raw EditBuffer/EditorView)
 *   - Uses TextareaRenderable via the renderer tree (like <textarea> JSX)
 *   - Does NOT call destroy() explicitly (opencode never does)
 *   - GC handles lifecycle (objects go out of scope, GC collects)
 *   - Simulates insertText + requestRender + markDirty patterns from prompt/index.tsx
 *   - Simulates extmarks operations from prompt component
 *   - Simulates fast session switching (component unmount/remount without destroy)
 *
 * Real crash stack (Windows x86_64 StandaloneExecutable):
 *   Segmentation fault at address 0xFFFFFFFFFFFFFFF8
 *   Recursive calls at 0x59da8 in .defdebebcdf79f7f-00000000.dll
 *   → JSFFIFunction.cpp:166: Zig::JSFFIFunction::trampoline
 *
 * Key observations from actual crash:
 *   1. Recursive rendering (multiple identical addresses in stack)
 *   2. Near-null pointer dereference (0xFFFFFFFFFFFFFFF8 = -8)
 *   3. Features: standalone_executable, workers_spawned, process_dlopen
 *   4. No explicit destroy() — GC collects FFI pointers during active rendering
 *
 * Run from repo root:
 *   bun run crash-analysis/test-06-actual-opencode-patterns.ts
 *
 * Or from packages/opencode:
 *   cd packages/opencode && bun run ../../crash-analysis/test-06-actual-opencode-patterns.ts
 */

console.log(`[Test 06] Crash reproduction using actual opencode patterns`)
console.log(`Platform: ${process.platform} ${process.arch}`)
console.log(`Bun: ${Bun.version}`)
console.log()

// Resolve @opentui/core from packages/opencode/node_modules since
// Bun resolves bare specifiers relative to the file's directory.
import path from "path"

const repoRoot = path.resolve(import.meta.dir, "..")
const pkgNodeModules = path.join(repoRoot, "packages", "opencode", "node_modules")
const corePath = path.join(pkgNodeModules, "@opentui", "core", "index.js")
const testingPath = path.join(pkgNodeModules, "@opentui", "core", "testing.js")

let core: typeof import("@opentui/core")
let coreTesting: typeof import("@opentui/core/testing")

try {
  core = await import(corePath)
  coreTesting = await import(testingPath)
} catch (e) {
  console.log("@opentui/core not found. Run `bun install` in the opencode root first.")
  console.log(`  Tried: ${corePath}`)
  console.log()
  console.log("This test requires the @opentui/core native library to reproduce the FFI crash.")
  console.log("It simulates the actual opencode TUI patterns without calling destroy().")
  process.exit(0)
}

const { EditBuffer, EditorView, TextareaRenderable } = core as any
const { createTestRenderer } = coreTesting

// ============================================================
// Scenario A: Rapid insertText + requestRender (prompt typing)
//
// Mirrors: packages/opencode/src/cli/cmd/tui/component/prompt/index.tsx
// Pattern: input.insertText(text) → input.getLayoutNode().markDirty() → renderer.requestRender()
// ============================================================

console.log("--- Scenario A: Rapid insertText + requestRender (simulates typing in Prompt) ---")

{
  const { renderer, renderOnce } = await createTestRenderer({ width: 120, height: 40 })

  // Create a TextareaRenderable like the <textarea> JSX element does
  const textarea = new TextareaRenderable(renderer, {
    wrapMode: "word",
  })
  renderer.root.add(textarea)
  textarea.focus()

  await renderOnce()

  // Simulate rapid user typing (like the Prompt component's onChange)
  const prompt = "Fix the bug in src/server.ts where the WebSocket connection drops after 30 seconds of inactivity. The issue is related to the heartbeat mechanism not properly resetting the timeout."

  for (const char of prompt) {
    textarea.insertChar(char)
    // Every few chars, trigger the layout + render cycle like opencode does
    // (see prompt/index.tsx lines 160-169: insertText → markDirty → requestRender)
    textarea.getLayoutNode().markDirty()
    renderer.requestRender()
  }

  await renderOnce()

  const content = textarea.plainText
  console.log(`  A: Typed ${prompt.length} chars`)
  console.log(`  A: Buffer length: ${content.length}`)
  console.log(`  A: Content matches: ${content === prompt}`)

  // Do NOT call destroy() — let it go out of scope like opencode does on route change
  await renderer.destroy()
}

console.log()

// ============================================================
// Scenario B: Streaming AI response (rapid setText accumulation)
//
// Mirrors: The session view streaming model output into the editor.
// Pattern: Repeatedly doing setText(currentText + newChunk)
// while rendering continues in the background.
// ============================================================

console.log("--- Scenario B: Streaming response with concurrent GC pressure ---")

{
  const { renderer, renderOnce } = await createTestRenderer({ width: 120, height: 40 })

  const textarea = new TextareaRenderable(renderer, {
    wrapMode: "word",
  })
  renderer.root.add(textarea)

  await renderOnce()

  // Simulate streaming AI response chunks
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

  let accumulated = ""
  for (const chunk of chunks) {
    accumulated += chunk
    textarea.setText(accumulated)
    textarea.getLayoutNode().markDirty()
    renderer.requestRender()

    // GC pressure — allocate and discard (simulates solid-js reactivity overhead)
    const temp = []
    for (let i = 0; i < 500; i++) {
      temp.push({ text: chunk, index: i, metadata: new Uint8Array(256) })
    }
    if (Bun.gc) Bun.gc(false)
  }

  await renderOnce()
  console.log(`  B: Streamed ${chunks.length} chunks`)
  console.log(`  B: Final content length: ${textarea.plainText.length}`)

  await renderer.destroy()
}

console.log()

// ============================================================
// Scenario C: Fast session switching (component remount without destroy)
//
// Mirrors: opencode route changes — when user switches sessions,
// the old Prompt component unmounts (solid-js cleanup runs),
// but the TextareaRenderable is NOT explicitly destroyed.
// A new one is created immediately. The old one becomes garbage.
//
// This is the most likely crash vector: GC collects the old
// TextareaRenderable's native FFI pointers while the new one
// is actively rendering.
// ============================================================

console.log("--- Scenario C: Fast session switching (GC collects old textarea during render) ---")

{
  const { renderer, renderOnce } = await createTestRenderer({ width: 120, height: 40 })

  for (let session = 0; session < 30; session++) {
    // "Mount" new textarea (like creating a new Prompt component)
    const textarea = new TextareaRenderable(renderer, {
      wrapMode: "word",
    })
    renderer.root.add(textarea)
    textarea.focus()

    // Type some text
    const text = `Session ${session}: Fix the authentication bug in module ${session}`
    textarea.insertText(text)
    textarea.getLayoutNode().markDirty()
    renderer.requestRender()
    await renderOnce()

    // "Unmount" — remove from tree but do NOT destroy
    // This mimics what solid-js reconciler does on route change
    renderer.root.remove(textarea.id)

    // GC pressure — old textarea should be collected
    if (session % 5 === 0 && Bun.gc) {
      Bun.gc(true)
    }
  }

  console.log(`  C: Completed 30 session switches without explicit destroy()`)

  await renderer.destroy()
}

console.log()

// ============================================================
// Scenario D: Extmarks operations during render cycle
//
// Mirrors: prompt/index.tsx extmarks.create/clear/getAllForTypeId
// Pattern: Create extmarks → render → clear extmarks → create new ones
// This happens when the user types @file or @agent mentions
// ============================================================

console.log("--- Scenario D: Extmarks operations during rendering ---")

{
  const { renderer, renderOnce } = await createTestRenderer({ width: 120, height: 40 })

  const textarea = new TextareaRenderable(renderer, {
    wrapMode: "word",
  })
  renderer.root.add(textarea)
  textarea.focus()

  await renderOnce()

  for (let i = 0; i < 20; i++) {
    // Type text with @mentions (like typing in the Prompt)
    const mention = `@file:src/module-${i}.ts `
    textarea.insertText(mention)

    // Create extmark for the @mention (like prompt does)
    const startOffset = textarea.cursorOffset - mention.length
    const endOffset = textarea.cursorOffset
    try {
      textarea.extmarks.create({
        start: startOffset,
        end: endOffset,
        virtual: true,
        typeId: 42,
      })
    } catch {
      // extmarks API may differ slightly
    }

    textarea.getLayoutNode().markDirty()
    renderer.requestRender()
    await renderOnce()

    // Every few iterations, clear extmarks and re-create (like syncExtmarksWithPromptParts)
    if (i % 5 === 0) {
      try {
        textarea.extmarks.clear()
      } catch {
        // extmarks API may differ
      }
      if (Bun.gc) Bun.gc(false)
    }
  }

  console.log(`  D: 20 extmark create/render cycles completed`)

  await renderer.destroy()
}

console.log()

// ============================================================
// Scenario E: Concurrent textarea operations with heavy GC
//
// Mirrors: The actual crash scenario — multiple textareas alive
// simultaneously (prompt + question + permission dialogs),
// with GC running while FFI calls are in flight.
//
// The real crash at 0xFFFFFFFFFFFFFFF8 suggests GC collected
// a native pointer (-8 offset from null = accessing a field
// in a freed/null object).
// ============================================================

console.log("--- Scenario E: Multiple textareas with heavy GC (main crash scenario) ---")

{
  const { renderer, renderOnce } = await createTestRenderer({ width: 120, height: 40 })

  // Create multiple textareas like opencode has simultaneously
  // (Prompt + DialogPrompt + QuestionPrompt + PermissionPrompt)
  const textareas: any[] = []
  for (let i = 0; i < 4; i++) {
    const ta = new TextareaRenderable(renderer, {
      wrapMode: "word",
    })
    renderer.root.add(ta)
    textareas.push(ta)
  }

  textareas[0].focus()
  await renderOnce()

  // Simulate interleaved operations across textareas
  for (let cycle = 0; cycle < 50; cycle++) {
    const active = textareas[cycle % textareas.length]

    // Type text
    active.insertText(`Cycle ${cycle}: some text content `)

    // Switch focus (like dialog opening/closing)
    textareas[cycle % textareas.length].focus()

    // Trigger render
    active.getLayoutNode().markDirty()
    renderer.requestRender()

    // Heavy GC pressure every few cycles
    if (cycle % 3 === 0) {
      // Allocate and discard lots of objects
      for (let j = 0; j < 200; j++) {
        new ArrayBuffer(1024)
        new Uint8Array(512)
        JSON.parse(JSON.stringify({ a: cycle, b: j, c: "test".repeat(50) }))
      }
      if (Bun.gc) Bun.gc(false)
    }

    // Occasionally do setText (like history navigation)
    if (cycle % 10 === 0) {
      active.setText(`History entry ${cycle}`)
      active.getLayoutNode().markDirty()
      renderer.requestRender()
    }
  }

  await renderOnce()

  // Remove all textareas without destroying (like unmounting all components)
  for (const ta of textareas) {
    renderer.root.remove(ta.id)
  }

  // Force GC while renderer is still alive
  if (Bun.gc) Bun.gc(true)

  // Try to render after GC — this is where the crash would happen
  // if GC collected native pointers that the renderer still references
  renderer.requestRender()
  await renderOnce()

  console.log(`  E: 50 cycles across 4 textareas, all removed without destroy()`)

  await renderer.destroy()
}

console.log()

// ============================================================
// Scenario F: Rapid clear + setText (like prompt history navigation)
//
// Mirrors: prompt/index.tsx ref.set() and ref.reset()
// Pattern: input.clear() → input.extmarks.clear() → input.setText(newText)
// Rapidly, like pressing Up/Down through prompt history.
// ============================================================

console.log("--- Scenario F: Rapid history navigation (clear + setText loops) ---")

{
  const { renderer, renderOnce } = await createTestRenderer({ width: 120, height: 40 })

  const textarea = new TextareaRenderable(renderer, {
    wrapMode: "word",
  })
  renderer.root.add(textarea)
  textarea.focus()

  await renderOnce()

  const history = [
    "Fix the authentication bug",
    "Refactor the database connection pooling",
    "Add unit tests for the payment module",
    "Update the CI/CD pipeline configuration",
    "Implement rate limiting for the API endpoints",
    "Review and merge the feature branch",
    "Debug the memory leak in the worker process",
    "Optimize the SQL query for user search",
  ]

  // Rapidly cycle through history (like pressing Up/Down quickly)
  for (let cycle = 0; cycle < 100; cycle++) {
    const entry = history[cycle % history.length]

    // Clear current content (like ref.reset())
    textarea.clear()
    try {
      textarea.extmarks.clear()
    } catch {
      // extmarks API may differ
    }

    // Set new content (like ref.set())
    textarea.setText(entry)
    textarea.gotoBufferEnd()

    // Trigger render
    textarea.getLayoutNode().markDirty()
    renderer.requestRender()

    // Occasional GC
    if (cycle % 15 === 0 && Bun.gc) {
      Bun.gc(false)
    }
  }

  await renderOnce()
  console.log(`  F: 100 rapid history navigation cycles completed`)

  await renderer.destroy()
}

console.log()

// ============================================================
// Summary
// ============================================================

console.log("=".repeat(60))
console.log("Test 06 complete — all scenarios use actual opencode code patterns")
console.log()
console.log("Key differences from test-04:")
console.log("  1. No explicit destroy() calls (opencode never calls destroy)")
console.log("  2. Uses TextareaRenderable + renderer tree (not raw EditBuffer)")
console.log("  3. Simulates real patterns: insertText, setText, markDirty, requestRender")
console.log("  4. Simulates session switching with component unmount (remove, not destroy)")
console.log("  5. Simulates extmarks operations from prompt component")
console.log("  6. GC pressure without explicit destroy — objects go out of scope")
console.log()
console.log("To reproduce the real crash on Windows:")
console.log("  1. Build as standalone executable (bun build --compile)")
console.log("  2. Use Bun v1.3.10 on Windows x86_64")
console.log("  3. The useThread=true default on Windows adds concurrency")
console.log("  4. StandaloneExecutable + workers_spawned + process_dlopen combine")
console.log("     to create the conditions for the recursive FFI crash")
