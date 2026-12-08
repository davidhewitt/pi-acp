import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { promptProjectTrust } from '../../src/acp/project-trust.js'
import { asAgentConn, FakeAgentSideConnection } from '../helpers/fakes.js'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pi-acp-trust-'))
  const agentDir = join(root, 'agent')
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    await rm(root, { recursive: true, force: true })
  })
  const conn = new FakeAgentSideConnection()
  conn.nextPermissionResponse = { outcome: { outcome: 'selected', optionId: 'trust' } }
  return { root, cwd, agentDir, trustPath: join(agentDir, 'trust.json'), conn }
}

test('project trust saves canonical paths and preserves concurrent decisions', async t => {
  const { root, cwd, trustPath, conn } = await fixture(t)
  const alias = join(root, 'alias')
  const other = join(root, 'other')
  await symlink(cwd, alias, 'junction')
  await mkdir(other)

  let restarts = 0
  const restart = async () => {
    restarts++
  }
  await Promise.all([
    promptProjectTrust(asAgentConn(conn), { sessionId: 'alias', cwd: alias }, { restart }),
    promptProjectTrust(asAgentConn(conn), { sessionId: 'other', cwd: other }, { restart })
  ])
  assert.equal(restarts, 2)
  assert.deepEqual(JSON.parse(await readFile(trustPath, 'utf8')), {
    [realpathSync(cwd)]: true,
    [realpathSync(other)]: true
  })
})

test('project trust does not replace an invalid trust file', async t => {
  const { cwd, agentDir, trustPath, conn } = await fixture(t)
  await mkdir(agentDir)
  const invalid = JSON.stringify({ [cwd]: 'trusted' })
  await writeFile(trustPath, invalid)

  const restart = async () => assert.fail('should not restart')
  await assert.rejects(
    promptProjectTrust(asAgentConn(conn), { sessionId: 'workspace', cwd }, { restart }),
    /Invalid Pi trust store/
  )
  assert.equal(await readFile(trustPath, 'utf8'), invalid)
  assert.equal(conn.permissionRequests.length, 0)
})

test('project trust ignores an approval after cancellation', async t => {
  const { cwd, trustPath, conn } = await fixture(t)
  const controller = new AbortController()
  t.mock.method(conn, 'requestPermission', async () => {
    controller.abort()
    return { outcome: { outcome: 'selected', optionId: 'trust' } }
  })
  const restart = async () => assert.fail('should not restart')
  const response = await promptProjectTrust(
    asAgentConn(conn),
    { sessionId: 'workspace', cwd },
    { restart, signal: controller.signal }
  )
  assert.equal(response.stopReason, 'cancelled')
  await assert.rejects(readFile(trustPath, 'utf8'), { code: 'ENOENT' })
})

test('project trust keeps the saved choice if Pi cannot restart', async t => {
  const { cwd, trustPath, conn } = await fixture(t)
  const restart = async () => {
    throw new Error('Pi startup failed')
  }
  await promptProjectTrust(asAgentConn(conn), { sessionId: 'workspace', cwd }, { restart })
  assert.deepEqual(JSON.parse(await readFile(trustPath, 'utf8')), { [realpathSync(cwd)]: true })
  assert.ok(
    conn.updates.some(
      ({ update }) =>
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content.type === 'text' &&
        update.content.text.includes('Saved Pi project trust') &&
        update.content.text.includes('Could not restart Pi: Pi startup failed')
    )
  )
})
