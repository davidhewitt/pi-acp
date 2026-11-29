import test from 'node:test'
import assert from 'node:assert/strict'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'

for (const disposition of ['handled', 'started', 'queued', undefined]) {
  test(`PiRpcProcess: preserves prompt disposition ${disposition}`, async () => {
    const proc = Object.create(PiRpcProcess.prototype) as PiRpcProcess
    Reflect.set(proc, 'request', async (command: unknown) => {
      assert.deepEqual(command, { type: 'prompt', message: 'hello', images: [] })
      return { success: true, ...(disposition === undefined ? {} : { data: { disposition } }) }
    })

    assert.equal(await proc.prompt('hello'), disposition)
  })
}
