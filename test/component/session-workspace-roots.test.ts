import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

test('session/list reports the last successful workspace roots for reopening', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-workspace-roots-'))
  const oldDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  t.after(() => {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldDir
    rmSync(root, { recursive: true, force: true })
  })

  const cwd = join(root, 'workspace')
  const sessionId = 'workspace-roots-session'
  const sessionFile = join(root, 'sessions', 'workspace.jsonl')
  const roots = [join(root, 'shared'), join(root, 'docs')]
  mkdirSync(cwd)
  mkdirSync(join(root, 'sessions'))
  writeFileSync(sessionFile, JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd }) + '\n')

  let failReplay = false
  const spawn = t.mock.method(PiRpcProcess, 'spawn', async (_params: Parameters<typeof PiRpcProcess.spawn>[0]) =>
    Object.assign(new FakePiRpcProcess(), {
      async getState() {
        return { sessionId, sessionFile, thinkingLevel: 'medium' }
      },
      async getMessages() {
        if (failReplay) throw new Error('replay failed')
        return { messages: [] }
      }
    })
  )
  const conn = asAgentConn(new FakeAgentSideConnection())
  const agent = new PiAcpAgent(conn)
  t.after(() => agent.dispose())
  await agent.newSession({ cwd, mcpServers: [], additionalDirectories: [...roots, cwd, roots[0]] })
  agent.dispose()

  const reopened = new PiAcpAgent(conn)
  t.after(() => reopened.dispose())
  const listRoots = async () => (await reopened.listSessions({ cwd })).sessions[0]?.additionalDirectories
  const listedRoots = await listRoots()
  assert.deepEqual(listedRoots, roots)

  const load = (additionalDirectories?: string[]) =>
    reopened.loadSession({ sessionId, cwd, mcpServers: [], additionalDirectories })
  await load(listedRoots)
  assert.deepEqual(spawn.mock.calls.at(-1)?.arguments[0].additionalDirectories, roots)

  const replacement = [join(root, 'replacement')]
  await load(replacement)
  assert.deepEqual(await listRoots(), replacement)

  failReplay = true
  await assert.rejects(load(roots), /replay failed/)
  assert.deepEqual(await listRoots(), replacement)
  failReplay = false

  for (const empty of [undefined, []]) {
    await load(roots)
    await load(empty)
    assert.deepEqual(spawn.mock.calls.at(-1)?.arguments[0].additionalDirectories, [])
    assert.deepEqual(await listRoots(), [])
  }
})
