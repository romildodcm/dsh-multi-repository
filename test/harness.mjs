/**
 * Test harness: a real cordis context with the services the plugin declares.
 *
 * The fake services reproduce the contracts of their real counterparts closely
 * enough to exercise the plugin end to end:
 *
 * - `tools` keeps the real `defineTool`-built definitions (including the real
 *   argument and output JSON-schema validation, which runs in `defineTool`);
 * - `workingDirectory.ensure` answers the Session directory under test;
 * - `subprocess` runs real child processes with the same spawn/collect shape the
 *   local provider exposes.
 */

import { Context } from '@deepseek-ai/cordis'
import { spawn } from 'node:child_process'
import { build } from 'esbuild'

/**
 * Bundle the plugin entry and the public helpers the tests also exercise, then
 * import them. Bundling keeps a test run independent of a previous `pnpm build`
 * and exercises exactly the code the published `lib/index.js` will contain.
 *
 * @returns the imported plugin entry and registry module.
 */
export async function bundleForTests() {
  const { writeFile } = await import('node:fs/promises')
  const outputs = await Promise.all([
    bundleToText('src/index.ts', 'plugin'),
    bundleToText('src/registry.ts', 'registry'),
    bundleToText('src/detect.ts', 'detect'),
  ])
  const files = []
  for (const output of outputs) {
    const file = new URL(`./dist-${output.stem}.mjs`, import.meta.url)
    await writeFile(file, output.text)
    files.push(file)
  }
  return {
    plugin: await import(files[0].href),
    registry: await import(files[1].href),
    detect: await import(files[2].href),
  }
}

/**
 * Bundle one module to source text.
 *
 * @param entry - module path relative to the repository root.
 * @param stem - output name used by the caller.
 * @returns the bundled text and its stem.
 */
async function bundleToText(entry, stem) {
  const result = await build({
    entryPoints: [new URL(`../${entry}`, import.meta.url).pathname],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    packages: 'external',
  })
  return { stem, text: result.outputFiles[0].text }
}

/** Collected child output. */
class Collected {
  chunks = []
  truncated = false
  constructor(limit) {
    this.limit = limit
  }
  push(chunk) {
    this.chunks.push(chunk)
    let total = 0
    for (const item of this.chunks) total += item.length
    while (this.chunks.length > 1 && total > this.limit) {
      const removed = this.chunks.shift()
      total -= removed.length
      this.truncated = true
    }
  }
  readFrom() {
    return { text: Buffer.concat(this.chunks).toString('utf8'), lossy: this.truncated }
  }
}

/** Spawn implementation matching the local subprocess provider's observable shape. */
function spawnSpec(spec) {
  const stdout = new Collected(spec.stdio.stdout.maxBytes)
  const stderr = new Collected(spec.stdio.stderr.maxBytes)
  const child = spawn(spec.argv[0], spec.argv.slice(1), {
    cwd: spec.cwd,
    env: { ...process.env, ...Object.fromEntries(Object.entries(spec.env).filter(([, value]) => value !== undefined)) },
    // `pipe` mirrors the local provider: a write verb feeds `git commit -F -`.
    stdio: [spec.stdio.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => stdout.push(chunk))
  child.stderr.on('data', (chunk) => stderr.push(chunk))
  const done = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (exitCode, signal) => resolve({ exitCode, signal }))
  })
  const onAbort = () => child.kill('SIGTERM')
  spec.signal?.addEventListener('abort', onAbort, { once: true })
  const exited = done.then(() => {}).catch(() => {})
  return {
    done,
    collected: { stdout, stderr },
    write(data) {
      child.stdin?.write(data)
    },
    end() {
      child.stdin?.end()
    },
    terminate() {
      child.kill('SIGTERM')
    },
    async waitForExit() {
      await exited
      spec.signal?.removeEventListener('abort', onAbort)
    },
  }
}

/**
 * Compose a context that can host the plugin.
 *
 * @param options - working directory the fake Session reports.
 * @returns the root context plus a registry of the tools it holds.
 */
export function createTestContext(options = {}) {
  const ctx = new Context()
  const tools = new Map()
  const cwd = options.cwd ?? process.cwd()
  const provide = (key, value) => {
    if (!ctx.provide) return
    ctx.provide(key)
    ctx[key] = value
  }
  provide('tools', {
    register(definition) {
      tools.set(definition.name, definition)
      ctx.effect(() => () => {
        tools.delete(definition.name)
      })
      return () => tools.delete(definition.name)
    },
    schemas() {
      return [...tools.values()]
    },
  })
  provide('workingDirectory', {
    async ensure() {
      return typeof cwd === 'function' ? cwd() : cwd
    },
  })
  provide('subprocess', {
    async resolveExecutable(command) {
      return command
    },
    spawn: spawnSpec,
  })
  provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
  return { ctx, tools }
}

/**
 * Execute one registered tool as an agent Session would.
 *
 * `defineTool` validates the arguments inside `execute`, so a schema mistake fails
 * in tests exactly as it would in a Session.
 *
 * @param tools - map of registered definitions.
 * @param name - tool name.
 * @param args - raw model arguments.
 * @returns the canonical value the tool returns.
 */
export async function callTool(tools, name, args) {
  const definition = tools.get(name)
  if (definition === undefined) throw new Error(`tool ${name} is not registered`)
  const signal = new AbortController().signal
  // `defineTool` wraps execute with the real argument validation, so calling it
  // directly is exactly what the registry does for a model call.
  return definition.execute(args, {
    signal,
    agent: { session: { header: { cwd: process.cwd() } } },
  })
}
