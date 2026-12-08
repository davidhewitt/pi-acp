import type { AgentSideConnection, PermissionOption, PromptResponse, ToolCall } from '@agentclientprotocol/sdk'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import lockfile from 'proper-lockfile'
import { getAgentDir } from './pi-settings.js'

type TrustDecisions = Map<string, boolean | null>

function pathKey(path: string): string {
  const absolute = resolve(path)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

async function readTrustFile(path: string): Promise<TrustDecisions> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
    throw error
  }

  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected an object')
    const decisions: TrustDecisions = new Map()
    for (const [key, decision] of Object.entries(parsed) as [string, unknown][]) {
      if (typeof decision !== 'boolean' && decision !== null) {
        throw new Error(`decision for ${JSON.stringify(key)} must be true, false, or null`)
      }
      decisions.set(key, decision)
    }
    return decisions
  } catch (error) {
    throw new Error(`Invalid Pi trust store ${path}: ${String(error)}`)
  }
}

async function withTrustFile<T>(path: string, use: (decisions: TrustDecisions) => T | Promise<T>): Promise<T> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true })
  // Use the same lock as Pi so concurrent ACP and Pi sessions preserve each other's decisions.
  const unlock = await lockfile.lock(dir, {
    lockfilePath: `${path}.lock`,
    realpath: false,
    retries: { retries: 9, minTimeout: 20, maxTimeout: 20 }
  })
  try {
    return await use(await readTrustFile(path))
  } finally {
    await unlock()
  }
}

function savedDecision(decisions: TrustDecisions, cwd: string): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    for (const [path, decision] of decisions) {
      if (decision !== null && pathKey(path) === pathKey(dir)) {
        const label = decision ? 'trusted' : 'untrusted'
        return dir === cwd ? label : `${label} (inherited from ${path})`
      }
    }
    if (dir === dirname(dir)) return 'none'
  }
}

export async function promptProjectTrust(
  conn: AgentSideConnection,
  session: { sessionId: string; cwd: string },
  { restart, signal }: { restart: () => Promise<void>; signal?: AbortSignal }
): Promise<PromptResponse> {
  if (signal?.aborted) return { stopReason: 'cancelled' }
  const { sessionId } = session
  const cwd = realpathSync(session.cwd)
  const parent = dirname(cwd)
  const path = join(getAgentDir(cwd), 'trust.json')
  const saved = await withTrustFile(path, decisions => savedDecision(decisions, cwd))
  if (signal?.aborted) return { stopReason: 'cancelled' }

  const options: PermissionOption[] = [
    { optionId: 'trust', name: 'Trust this folder and restart Pi', kind: 'allow_once' }
  ]
  if (parent !== cwd) {
    options.push({ optionId: 'trust-parent', name: `Trust parent (${parent}) and restart Pi`, kind: 'allow_once' })
  }
  options.push(
    { optionId: 'do-not-trust', name: 'Mark this folder untrusted and restart Pi', kind: 'allow_once' },
    { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' }
  )

  const toolCall = {
    toolCallId: `pi-acp-trust-${randomUUID()}`,
    title: `Save project trust and restart Pi for ${cwd}`,
    kind: 'other',
    status: 'pending',
    content: [
      {
        type: 'content',
        content: {
          type: 'text',
          text: `Saved decision: ${saved}. Pi will restart in this chat. Trusting a folder lets Pi immediately run its project extensions and load other project resources.`
        }
      }
    ]
  } satisfies ToolCall

  await conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'tool_call', ...toolCall } })
  let status: 'failed' | 'completed' = 'failed'
  try {
    if (signal?.aborted) return { stopReason: 'cancelled' }
    const { outcome } = await conn.requestPermission({ sessionId, toolCall, options })
    if (signal?.aborted || outcome.outcome === 'cancelled' || outcome.optionId === 'cancel') {
      return { stopReason: 'cancelled' }
    }

    const choice = outcome.optionId
    if (choice !== 'trust' && choice !== 'do-not-trust' && !(choice === 'trust-parent' && parent !== cwd)) {
      throw new Error('The client returned an invalid project trust choice.')
    }

    const target = choice === 'trust-parent' ? parent : cwd
    const trusted = choice !== 'do-not-trust'
    const written = await withTrustFile(path, async decisions => {
      if (signal?.aborted) return false
      // A parent decision must also clear the child's more specific decision.
      for (const key of decisions.keys()) {
        if (pathKey(key) === pathKey(cwd) || pathKey(key) === pathKey(target)) decisions.delete(key)
      }
      decisions.set(target, trusted)
      await writeFile(path, `${JSON.stringify(Object.fromEntries(decisions), null, 2)}\n`, { mode: 0o600 })
      return true
    })
    if (!written) return { stopReason: 'cancelled' }

    const savedText = `Saved Pi project trust: ${target} is ${trusted ? 'trusted' : 'untrusted'}.`
    let text: string
    try {
      await restart()
      status = 'completed'
      text = `${savedText} Pi restarted in this session.`
    } catch (error) {
      text = `${savedText} Could not restart Pi: ${error instanceof Error ? error.message : String(error)} Close and reopen the session to try again.`
    }
    await conn.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text }
      }
    })
    return { stopReason: 'end_turn' }
  } finally {
    await conn.sessionUpdate({
      sessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status }
    })
  }
}
