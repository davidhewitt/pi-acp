import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpSession } from '../../src/acp/session.js'
import type { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

test('PiAcpSession: expands /command before sending to pi', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()

  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    fileCommands: [
      {
        name: 'hello',
        description: '(user)',
        content: 'Expanded $1',
        source: '(user)'
      }
    ]
  })

  const p = session.prompt('/hello world')

  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'turn_end' })
  proc.emit({ type: 'agent_end' })
  proc.emit({ type: 'agent_settled' })
  const reason = await p

  assert.equal(reason, 'end_turn')
  assert.equal(proc.prompts.length, 1)
  assert.equal(proc.prompts[0]!.message, 'Expanded world')
})

test('PiAcpSession: completes a handled command without agent_settled and starts the queued prompt', async () => {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as unknown as PiRpcProcess,
    conn: asAgentConn(conn)
  })

  proc.promptDisposition = 'handled'
  const command = session.prompt('/regenerate-name')
  proc.emit({ type: 'session_info_changed', name: 'New title' })

  proc.promptDisposition = 'started'
  let followupResolved = false
  const followup = session.prompt('hello').then(reason => {
    followupResolved = true
    return reason
  })
  assert.deepEqual(
    proc.prompts.map(({ message }) => message),
    ['/regenerate-name']
  )

  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(
    proc.prompts.map(({ message }) => message),
    ['/regenerate-name', 'hello']
  )
  assert.equal(await command, 'end_turn')
  assert.ok(
    conn.updates.some(({ update }) => update.sessionUpdate === 'session_info_update' && update.title === 'New title')
  )
  assert.equal(followupResolved, false)
  proc.emit({ type: 'agent_settled' })
  assert.equal(await followup, 'end_turn')
})
