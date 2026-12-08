import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { realpathSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, writeFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { createServer } from 'node:http'

const exec = promisify(execFile)
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const extension = `export default function(pi) {
  pi.on('input', async (event, ctx) => {
    if (event.text === 'handled') return { action: 'handled' };
    if (event.text === 'confirm') {
      const approved = await ctx.ui.confirm('Test permission', 'Approve this test?');
      ctx.ui.notify(approved ? 'test approved' : 'test denied');
      return { action: 'handled' };
    }
    if (event.text === 'extension-model') {
      pi.sendUserMessage('Reply with hello.');
      return { action: 'handled' };
    }
    return { action: 'continue' };
  });
}`

function deferred() {
  let resolve
  const promise = new Promise(r => {
    resolve = r
  })
  return { promise, resolve }
}

async function client(t, root, pi, entry, providerUrl, { projectTrusted = false, multiRoot = false } = {}) {
  const directory = await mkdtemp(join(root, 'case-'))
  const home = join(directory, 'home')
  const agent = join(directory, 'agent')
  const workspace = join(directory, 'workspace')
  const extraRoot = join(directory, 'shared files')
  await Promise.all([
    mkdir(home),
    mkdir(join(agent, 'extensions'), { recursive: true }),
    mkdir(join(workspace, '.pi/prompts'), { recursive: true })
  ])
  await writeFile(join(agent, 'extensions/test.ts'), extension)
  await writeFile(
    join(agent, 'models.json'),
    JSON.stringify({
      providers: {
        repro: {
          baseUrl: providerUrl,
          api: 'openai-completions',
          apiKey: 'local-test-only',
          models: [{ id: 'repro-model', name: 'Repro', contextWindow: 8192, maxTokens: 128 }]
        }
      }
    })
  )
  await writeFile(
    join(agent, 'settings.json'),
    JSON.stringify({ defaultProvider: 'repro', defaultModel: 'repro-model' })
  )
  await writeFile(join(workspace, '.pi/settings.json'), '{}')
  await writeFile(join(workspace, '.pi/prompts/project-only.md'), 'A project-only prompt template.')
  if (multiRoot) {
    await mkdir(extraRoot)
    await writeFile(join(agent, 'APPEND_SYSTEM.md'), 'Instructions from the user append file.')
    await writeFile(join(workspace, '.pi/APPEND_SYSTEM.md'), 'Instructions from the project append file.')
  }
  await mkdir(join(workspace, '.pi/extensions'))
  await writeFile(
    join(workspace, '.pi/extensions/trust.ts'),
    `export default function(pi) {
    pi.on('input', async (event) => event.text === 'project-probe' ? { action: 'handled' } : { action: 'continue' });
  }`
  )
  // Key trust the way pi does: realpathSync resolves symlinks (macOS /var -> /private/var) but,
  // unlike fs.promises.realpath, keeps Windows 8.3 names such as the runner's C:\Users\RUNNER~1.
  if (projectTrusted) await writeFile(join(agent, 'trust.json'), JSON.stringify({ [realpathSync(workspace)]: true }))
  const child = spawn(process.execPath, [entry], {
    cwd: workspace,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: `${dirname(process.execPath)}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: agent,
      PI_OFFLINE: '1',
      PI_ACP_PI_COMMAND: pi
    }
  })
  let stderr = ''
  child.stderr.on('data', chunk => {
    stderr = (stderr + chunk).slice(-4000)
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  t.after(async () => {
    if (process.platform === 'win32') {
      // The bridge may exit between the check and taskkill.
      if (child.exitCode === null) await exec('taskkill', ['/PID', String(child.pid), '/T', '/F']).catch(() => {})
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
    await closed
  })
  const pending = new Map()
  const updates = []
  const permissions = []
  let optionId = 'no'
  let id = 0
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    const frame = JSON.parse(line)
    if (frame.method === 'session/update') updates.push(frame.params.update)
    else if (frame.method === 'session/request_permission') {
      permissions.push(frame.params)
      send({
        id: frame.id,
        result: { outcome: optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } }
      })
    } else if (frame.id !== undefined && pending.has(frame.id)) {
      const request = pending.get(frame.id)
      pending.delete(frame.id)
      clearTimeout(request.timer)
      if (frame.error) request.reject(new Error(JSON.stringify(frame.error)))
      else request.resolve(frame.result)
    }
  })
  child.once('close', () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(new Error(`Bridge exited: ${stderr}`))
    }
    pending.clear()
  })
  function request(method, params) {
    const requestId = ++id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new Error(`${method} did not complete within 10 seconds: ${stderr}`))
      }, 10_000)
      pending.set(requestId, { resolve, reject, timer })
      send({ id: requestId, method, params })
    })
  }
  await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'pi-regression', version: '1' }
  })
  const { sessionId } = await request('session/new', {
    cwd: workspace,
    mcpServers: [],
    additionalDirectories: multiRoot ? [extraRoot] : undefined
  })
  return {
    sessionId,
    workspace,
    trustFile: join(agent, 'trust.json'),
    extraRoot,
    updates,
    permissions,
    setPermission(value) {
      optionId = value
    },
    prompt(text) {
      return request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
    },
    async listedRoots() {
      const { sessions } = await request('session/list', { cwd: workspace })
      return sessions.find(session => session.sessionId === sessionId).additionalDirectories
    },
    async reopen(additionalDirectories) {
      await request('session/close', { sessionId })
      await request('session/load', { sessionId, cwd: workspace, mcpServers: [], additionalDirectories })
    }
  }
}

test('real Pi 1.8.0 prompt completion over ACP', { timeout: 600_000 }, async t => {
  const configured = process.env.PI_ACP_TEST_ENTRY
  if (configured !== undefined) assert.ok(isAbsolute(configured), 'PI_ACP_TEST_ENTRY must be absolute')
  const entry = configured ?? join(repository, 'dist/index.js')
  await access(entry)
  const root = await mkdtemp(join(tmpdir(), 'pi-handled-input-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await exec(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    [
      'install',
      '--prefix',
      root,
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '@earendil-works/pi-coding-agent@1.8.0'
    ],
    // Node refuses to spawn .cmd files without a shell (CVE-2024-27980), and npm installs on
    // Windows CI runners can take several minutes.
    { timeout: 480_000, shell: process.platform === 'win32' }
  )
  const pi = join(root, 'node_modules/.bin', process.platform === 'win32' ? 'pi.cmd' : 'pi')
  let modelRequest = deferred()
  let releaseModel = deferred()
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    modelRequest.resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    await releaseModel.promise
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of [
      [{ role: 'assistant', content: 'hello from local provider' }, null],
      [{}, 'stop']
    ]) {
      response.write(
        `data: ${JSON.stringify({ id: 'repro', object: 'chat.completion.chunk', created: 1, model: 'repro-model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      )
    }
    response.end('data: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    releaseModel.resolve()
    server.closeAllConnections()
    server.close()
  })
  const url = `http://127.0.0.1:${server.address().port}/v1`

  await t.test('two handled prompts complete in the same session', async t => {
    const acp = await client(t, root, pi, entry, url)
    assert.equal((await acp.prompt('handled')).stopReason, 'end_turn')
    assert.equal((await acp.prompt('handled')).stopReason, 'end_turn')
  })
  await t.test('confirm permission reaches the client and preserves both choices', async t => {
    const acp = await client(t, root, pi, entry, url)
    for (const [choice, notice] of [
      ['no', 'test denied'],
      ['yes', 'test approved']
    ]) {
      acp.setPermission(choice)
      assert.equal((await acp.prompt('confirm')).stopReason, 'end_turn')
      assert.ok(acp.updates.some(update => update.content?.text === notice))
    }
    assert.equal(acp.permissions.length, 2)
    assert.equal(acp.permissions[0].toolCall.title, 'Test permission')
  })
  for (const prompt of ['Reply with hello.', 'extension-model', 'project-probe']) {
    await t.test(`${prompt} waits for model completion in an untrusted project`, async t => {
      modelRequest = deferred()
      releaseModel = deferred()
      t.after(() => releaseModel.resolve())
      const acp = await client(t, root, pi, entry, url)
      let finished = false
      const result = acp.prompt(prompt).then(value => {
        finished = true
        return value
      })
      await modelRequest.promise
      assert.equal(finished, false)
      releaseModel.resolve()
      assert.equal((await result).stopReason, 'end_turn')
      assert.ok(acp.updates.some(update => update.content?.text?.includes('hello from local provider')))
    })
  }
  await t.test('/trust leaves an active model turn alone', async t => {
    modelRequest = deferred()
    releaseModel = deferred()
    t.after(() => releaseModel.resolve())
    const acp = await client(t, root, pi, entry, url)
    const running = acp.prompt('Reply with hello.')
    await modelRequest.promise
    await assert.rejects(acp.prompt('/trust'), /Wait for the current response to finish/)
    assert.equal(acp.permissions.length, 0)
    releaseModel.resolve()
    assert.equal((await running).stopReason, 'end_turn')
  })
  await t.test('trusted project loads its project extension', async t => {
    const acp = await client(t, root, pi, entry, url, { projectTrusted: true })
    assert.equal((await acp.prompt('project-probe')).stopReason, 'end_turn')
    assert.ok(!acp.updates.some(update => update.content?.text?.includes('hello from local provider')))
  })
  async function requestMessages(acp, text = 'Reply with hello.') {
    modelRequest = deferred()
    releaseModel = deferred()
    const result = acp.prompt(text)
    const { messages } = await Promise.race([modelRequest.promise, result])
    releaseModel.resolve()
    assert.equal((await result).stopReason, 'end_turn')
    assert.ok(messages, 'the prompt should reach the provider')
    return messages
  }

  function systemPrompt(messages) {
    return messages
      .filter(message => message.role === 'system' || message.role === 'developer')
      .map(message => message.content)
      .join('\n')
  }

  const requestSystemPrompt = async acp => systemPrompt(await requestMessages(acp))

  await t.test('/trust restarts Pi without losing history or workspace roots', async t => {
    const acp = await client(t, root, pi, entry, url, { multiRoot: true })
    const cwd = realpathSync(acp.workspace)
    const parent = dirname(cwd)
    const other = realpathSync(acp.extraRoot)
    const readDecisions = async () => JSON.parse(await readFile(acp.trustFile, 'utf8'))
    const advertised = () => acp.updates.findLast(update => update.availableCommands)?.availableCommands
    const earlier = 'A prompt from before changing project trust.'
    assert.ok(systemPrompt(await requestMessages(acp, earlier)).includes('Instructions from the user append file.'))
    assert.ok(
      advertised()?.some(command => command.name === 'trust' && command.description.includes('Pi project trust'))
    )
    assert.ok(!advertised()?.some(command => command.name === 'project-only'))

    assert.equal((await acp.prompt('/trust unexpected')).stopReason, 'end_turn')
    assert.equal(acp.permissions.length, 0)
    acp.setPermission(null)
    assert.equal((await acp.prompt('/trust')).stopReason, 'cancelled')
    await assert.rejects(readDecisions, { code: 'ENOENT' })
    assert.deepEqual(
      acp.permissions[0].options.map(option => option.optionId),
      ['trust', 'trust-parent', 'do-not-trust', 'cancel']
    )
    assert.ok(!acp.updates.some(update => update.content?.text?.includes('Pi restarted')))

    await writeFile(acp.trustFile, JSON.stringify({ [other]: false }))
    acp.setPermission('trust')
    assert.equal((await acp.prompt('/trust')).stopReason, 'end_turn')
    assert.deepEqual(await readDecisions(), { [other]: false, [cwd]: true })
    assert.ok(advertised()?.some(command => command.name === 'project-only'))
    const messagesAfterRestart = await requestMessages(acp)
    assert.ok(
      messagesAfterRestart.some(message => message.role === 'user' && JSON.stringify(message.content).includes(earlier))
    )
    assert.ok(systemPrompt(messagesAfterRestart).includes('Instructions from the project append file.'))
    assert.ok(systemPrompt(messagesAfterRestart).includes(acp.extraRoot))
    assert.deepEqual(await acp.listedRoots(), [acp.extraRoot])
    assert.ok(
      !acp.updates.some(update => update.sessionUpdate === 'user_message_chunk'),
      'restart must not replay history to ACP'
    )

    acp.setPermission('do-not-trust')
    assert.equal((await acp.prompt('/trust')).stopReason, 'end_turn')
    assert.deepEqual(await readDecisions(), { [other]: false, [cwd]: false })
    assert.ok(!advertised()?.some(command => command.name === 'project-only'))
    assert.ok((await requestSystemPrompt(acp)).includes('Instructions from the user append file.'))

    acp.setPermission('trust-parent')
    assert.equal((await acp.prompt('/trust')).stopReason, 'end_turn')
    assert.deepEqual(await readDecisions(), { [other]: false, [parent]: true })
    assert.ok((await requestSystemPrompt(acp)).includes('Instructions from the project append file.'))
  })

  await t.test('/trust can restart a session before its first model prompt', async t => {
    const acp = await client(t, root, pi, entry, url, { multiRoot: true })
    acp.setPermission('trust')
    assert.equal((await acp.prompt('/trust')).stopReason, 'end_turn')
    assert.ok(acp.updates.some(update => update.content?.text?.includes('Pi restarted in this session.')))
    assert.equal((await acp.prompt('/session')).stopReason, 'end_turn')
    assert.ok(acp.updates.some(update => update.content?.text?.startsWith(`Session: ${acp.sessionId}`)))
    assert.ok((await requestSystemPrompt(acp)).includes('Instructions from the project append file.'))
    assert.deepEqual(await acp.listedRoots(), [acp.extraRoot])
  })

  for (const projectTrusted of [true, false]) {
    await t.test(`extra roots preserve the append file selected by Pi (trusted=${projectTrusted})`, async t => {
      const acp = await client(t, root, pi, entry, url, { projectTrusted, multiRoot: true })
      const prompt = await requestSystemPrompt(acp)
      assert.ok(prompt.includes(acp.extraRoot))
      assert.equal(prompt.includes('Instructions from the project append file.'), projectTrusted)
      assert.equal(prompt.includes('Instructions from the user append file.'), !projectTrusted)
    })
  }
  await t.test('extra roots round-trip through session history and clear when omitted', async t => {
    const acp = await client(t, root, pi, entry, url, { multiRoot: true })
    assert.ok((await requestSystemPrompt(acp)).includes(acp.extraRoot))
    const listedRoots = await acp.listedRoots()
    assert.deepEqual(listedRoots, [acp.extraRoot])
    await acp.reopen(listedRoots)
    assert.ok((await requestSystemPrompt(acp)).includes(acp.extraRoot))
    await acp.reopen()
    assert.deepEqual(await acp.listedRoots(), [])
    assert.ok(!(await requestSystemPrompt(acp)).includes(acp.extraRoot))
  })
})
