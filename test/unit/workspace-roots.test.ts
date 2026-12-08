import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { normalizeAdditionalDirectories } from '../../src/acp/workspace-roots.js'
import { buildWorkspaceRootsExtension } from '../../src/pi-rpc/process.js'

const cwd = resolve('/work')

test('normalizeAdditionalDirectories: empty input activates no additional roots', () => {
  assert.deepEqual(normalizeAdditionalDirectories(undefined, cwd), [])
  assert.deepEqual(normalizeAdditionalDirectories(null, cwd), [])
  assert.deepEqual(normalizeAdditionalDirectories([], cwd), [])
})

test('normalizeAdditionalDirectories: keeps absolute paths and preserves order', () => {
  const a = resolve('/work/libs/a')
  const b = resolve('/work/docs/b')

  assert.deepEqual(normalizeAdditionalDirectories([a, b], cwd), [a, b])
})

test('normalizeAdditionalDirectories: drops duplicates and cwd itself', () => {
  const a = resolve('/work/libs/a')

  assert.deepEqual(normalizeAdditionalDirectories([a, a, cwd, resolve('/work')], cwd), [a])
})

test('normalizeAdditionalDirectories: rejects non-absolute entries', () => {
  assert.throws(
    () => normalizeAdditionalDirectories(['relative/path'], cwd),
    (e: any) => e?.code === -32602
  )
})

test('normalizeAdditionalDirectories: rejects non-string entries', () => {
  assert.throws(
    () => normalizeAdditionalDirectories([42] as any, cwd),
    (e: any) => e?.code === -32602
  )
})

test('workspace roots extension augments the prompt on current and older Pi versions', async t => {
  const roots = [resolve('/work/libs/a'), resolve('/work/docs/b')]
  const source = buildWorkspaceRootsExtension(cwd, roots)
  type Event = {
    systemPrompt: string
    systemPromptOptions?: { sections: Record<string, string>; forceSystemPrompt?: string }
  }
  type Handler = (event: Event) => { systemPrompt: string } | undefined
  const extension: { default: (pi: { on: (event: string, handler: Handler) => void }) => void } = await import(
    `data:text/javascript,${encodeURIComponent(source)}`
  )
  const on = t.mock.fn((_event: string, _handler: Handler) => {})
  extension.default({ on })
  assert.equal(on.mock.callCount(), 1)
  const [event, handler] = on.mock.calls[0].arguments
  assert.equal(event, 'before_agent_start')

  const systemPrompt = 'Existing prompt'
  const sections: Record<string, string> = { append: systemPrompt }
  assert.equal(handler({ systemPrompt, systemPromptOptions: { sections } }), undefined)
  assert.equal(sections.append, systemPrompt)
  assert.ok(sections.workspace_roots.includes(`Primary working directory: ${cwd}`))
  for (const root of roots) assert.ok(sections.workspace_roots.includes(`- ${root}`))
  assert.equal(
    handler({ systemPrompt })?.systemPrompt,
    `${systemPrompt}\n\n<workspace_roots>\n${sections.workspace_roots}\n</workspace_roots>`
  )
})
