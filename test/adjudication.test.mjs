import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildCounters,
  handleIssue,
  handleBeam,
  handleDeposit,
  handleCondition,
  markSealed,
  sweepReviewWindows,
  findReturn,
  RETURN_STATUS,
} from '../src/adjudication.mjs'
import { buildIdentity } from '../src/identity.mjs'

const site = {
  cups: {
    A1: { kind: 'short', label: 'L1', body: 'b1', depositFen: 400 },
    A2: { kind: 'tall', label: 'L2', body: 'b2', depositFen: 500 },
    A3: { kind: 'short', label: 'none', body: 'b3', depositFen: 400 },
  },
  stores: {
    M1: { counter: 'R1' },
    M2: { counter: 'R2' },
  },
  program: { reviewWindowS: 35 },
}

function setup() {
  return { identity: buildIdentity(site.cups), counters: buildCounters(site) }
}

const ev = (device, type, payload) => ({ device, type, payload })

test('嵌套读数先待取证，拆分凭据逐杯承认', () => {
  const { identity, counters } = setup()
  handleBeam(counters, ev('R1', 'beam', { slot: 'k2', labels: ['L1'], bodies: ['b1', 'b3'], nested: true, at: 10 }), identity)
  assert.equal(findReturn(counters, 'b1').status, RETURN_STATUS.PENDING)
  assert.equal(findReturn(counters, 'b1').reasons.includes('嵌套杯需拆分核证'), true)

  handleDeposit(counters, ev('R1', 'deposit', { slot: 'k2', body: 'b1', lease: 'E1', at: 12, nestedRemaining: true }), identity)
  assert.equal(findReturn(counters, 'b1').status, RETURN_STATUS.PENDING) // 仍有剩余嵌套杯
  assert.equal(findReturn(counters, 'b1').reasons.includes('嵌套杯需拆分核证'), true)

  handleDeposit(counters, ev('R1', 'deposit', { slot: 'k2', body: 'b3', lease: 'E3', at: 14, nestedRemaining: false }), identity)
  const r1 = findReturn(counters, 'b1')
  const r3 = findReturn(counters, 'b3')
  assert.equal(r1.status, RETURN_STATUS.ACCEPTED)
  assert.equal(r3.status, RETURN_STATUS.ACCEPTED)
  assert.equal(r1.reasons.includes('嵌套杯需拆分核证'), false) // 临时理由清除
})

test('带杯体刻码的押金凭据即实物核证，封车落格', () => {
  const { identity, counters } = setup()
  handleIssue(counters, ev('M2', 'issue', { cup: 'A2', lease: 'E2', at: 5 }), identity)
  handleDeposit(counters, ev('R2', 'deposit', { slot: 'k6', body: 'b2', lease: 'E2', at: 8 }), identity)
  assert.equal(findReturn(counters, 'b2').status, RETURN_STATUS.ACCEPTED)
  const sealed = markSealed(counters, { cart: 'C1', at: 20, cells: new Map([[1, 'b2']]) }, 20)
  assert.deepEqual(sealed.map((s) => s.ok), [true])
  assert.equal(findReturn(counters, 'b2').cell, 1)
})

test('封车拒绝没有任何凭据的杯', () => {
  const { counters } = setup()
  const sealed = markSealed(counters, { cart: 'C1', at: 20, cells: new Map([[9, 'bx']]) }, 20)
  assert.equal(sealed[0].ok, false)
})

test('跨店归还被标记 crossStore', () => {
  const { identity, counters } = setup()
  handleIssue(counters, ev('M1', 'issue', { cup: 'A1', lease: 'E1', at: 1 }), identity)
  handleBeam(counters, ev('R2', 'beam', { slot: 'k1', labels: ['L1'], bodies: ['b1'], nested: false, at: 5 }), identity)
  handleDeposit(counters, ev('R2', 'deposit', { slot: 'k1', body: 'b1', lease: 'E1', at: 6 }), identity)
  const record = findReturn(counters, 'b1')
  assert.equal(record.status, RETURN_STATUS.ACCEPTED)
  assert.equal(record.crossStore, true)
  assert.equal(record.storeId, 'M2')
})

test('破裂证据保留为持久理由，但不改变已成立的归还', () => {
  const { identity, counters } = setup()
  handleBeam(counters, ev('R1', 'beam', { slot: 'k2', labels: ['L1'], bodies: ['b1'], nested: false, at: 10 }), identity)
  handleDeposit(counters, ev('R1', 'deposit', { slot: 'k2', body: 'b1', lease: 'E1', at: 11 }), identity)
  handleCondition(counters, ev('R1', 'condition', { slot: 'k2', body: 'b1', crack: true, at: 12 }))
  const record = findReturn(counters, 'b1')
  assert.equal(record.status, RETURN_STATUS.ACCEPTED)
  assert.deepEqual(record.reasons, ['杯体破裂'])
})

test('取证窗口超时未补证即拒入', () => {
  const { identity, counters } = setup()
  handleBeam(counters, ev('R1', 'beam', { slot: 'k9', labels: [], bodies: ['b1'], nested: false, at: 10 }), identity)
  assert.equal(findReturn(counters, 'b1').status, RETURN_STATUS.PENDING)
  const swept = sweepReviewWindows(counters, 100)
  assert.equal(swept.length, 1)
  assert.equal(findReturn(counters, 'b1').status, RETURN_STATUS.REFUSED)
  assert.equal(findReturn(counters, 'b1').reasons.some((r) => r.includes('35秒')), true)
})

test('门店发杯与服务台发杯都能解析到同一服务台', () => {
  const { identity, counters } = setup()
  assert.doesNotThrow(() => handleIssue(counters, ev('M1', 'issue', { cup: 'A1', lease: 'E1', at: 1 }), identity))
  assert.doesNotThrow(() => handleIssue(counters, ev('R2', 'issue', { cup: 'A2', lease: 'E2', at: 1 }), identity))
})
