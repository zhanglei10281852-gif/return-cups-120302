import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CaseStore } from '../src/case-store.mjs'
import { runEngine } from '../src/engine.mjs'
import { loadInputs } from '../inspect-inputs.mjs'

test('管理端案卷可追加持久化并与设备来件合并重放', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cup-case-'))
  try {
    const store = new CaseStore(join(directory, 'case.json'))
    await store.load()
    await store.append({ receivedAt: 200, device: 'admin', type: 'admin-claim', payload: { id: 'X1', kind: 'lost', amountFen: 700, at: 199 } })
    await store.append({ receivedAt: 201, device: 'admin', type: 'admin-claim', payload: { id: 'X2', kind: 'difference', amountFen: 50, at: 200 } })

    const reopened = new CaseStore(join(directory, 'case.json'))
    const actions = await reopened.load()
    assert.equal(actions.length, 2)
    assert.equal(actions[0].seq, 1)

    const { site, events } = await loadInputs()
    const result = runEngine(site, reopened.mergeWith(events))
    const claims = [...result.ledger.claims.values()]
    assert.equal(claims.find((c) => c.id === 'X1').amountFen, 500) // 封顶
    assert.equal(claims.find((c) => c.id === 'X2').amountFen, 50)
    assert.equal(result.adminActions.length, 2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
