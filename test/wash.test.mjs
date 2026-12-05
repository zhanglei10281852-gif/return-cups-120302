import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  parseManifest,
  planIntake,
  evaluateLine,
  transferOptions,
  evaluateWash,
  blankLine,
  applyIntake,
  applyWash,
  isUsableForBatch,
} from '../src/wash.mjs'
import { buildIdentity } from '../src/identity.mjs'

const site = {
  cups: {
    A1: { kind: 'short', label: 'L1', body: 'b1', depositFen: 400 },
    A2: { kind: 'tall', label: 'L2', body: 'b2', depositFen: 500 },
    A3: { kind: 'short', label: 'none', body: 'b3', depositFen: 400 },
  },
  lines: {
    L1: { kinds: ['short', 'tall'], cleanSlots: 3, isolationSlots: 1, minWashS: 32 },
    L2: { kinds: ['short'], cleanSlots: 4, isolationSlots: 2, minWashS: 39, travelS: 14 },
  },
  program: { reviewWindowS: 35 },
}

const identity = buildIdentity(site.cups)

test('接车规划：破裂扣持、污染隔离、其余正常接手', () => {
  const manifest = parseManifest({ cart: 'C1', slotCups: { 1: 'b1', 2: 'b2', 3: 'b3' }, at: 50 })
  const conditions = new Map([
    ['b1', { crack: true }],
    ['b3', { contaminated: true }],
  ])
  const plan = planIntake(site, identity, manifest, conditions)
  assert.deepEqual(plan.rows.map((r) => [r.body, r.decision]), [
    ['b1', 'hold'],
    ['b2', 'accept'],
    ['b3', 'isolate'],
  ])
})

test('线容量校验受杯型、保洁位与隔离位约束', () => {
  const rows = [
    { cell: 1, body: 'b2', kind: 'tall', decision: 'accept' },
    { cell: 2, body: 'b3', kind: 'short', decision: 'accept' },
    { cell: 3, body: 'b1', kind: 'short', decision: 'isolate' },
  ]
  const l2 = evaluateLine(site, 'L2', rows)
  assert.equal(l2.ok, false) // tall 不兼容
  assert.deepEqual(l2.incompatibleBodies, ['b2'])
  const l1 = evaluateLine(site, 'L1', rows)
  assert.equal(l1.ok, true)

  const overflow = evaluateLine(site, 'L1', [
    ...rows,
    { cell: 4, body: 'x', kind: 'short', decision: 'accept' },
    { cell: 5, body: 'y', kind: 'short', decision: 'accept' },
  ])
  assert.equal(overflow.ok, false) // 超过 3 个保洁位

  // L2 有 2 个隔离位，3 个污染杯超出
  const isolationOverflow = evaluateLine(site, 'L2', [
    { cell: 1, body: 'x', kind: 'short', decision: 'isolate' },
    { cell: 2, body: 'y', kind: 'short', decision: 'isolate' },
    { cell: 3, body: 'z', kind: 'short', decision: 'isolate' },
  ])
  assert.equal(isolationOverflow.ok, false)
  assert.equal(isolationOverflow.isolated, 3)
})

test('转线方案考虑路程且必须落在取证窗口内', () => {
  const rows = [{ cell: 1, body: 'b3', kind: 'short', decision: 'isolate' }]
  const options = transferOptions(site, rows, 'L1', 100, site.program.reviewWindowS)
  assert.equal(options.length, 1)
  assert.equal(options[0].lineId, 'L2')
  assert.equal(options[0].withinWindow, true)
  assert.equal(options[0].readyAt, 114)
  const tooLate = transferOptions(site, rows, 'L1', 100, 10)
  assert.equal(tooLate[0].withinWindow, false)
})

test('洗程秒数不足则不合格且不产生合格格', () => {
  const short = evaluateWash(site, 'L1', { cart: 'C1', cycle: 'W1', cells: [1, 2], from: 100, to: 120 })
  assert.equal(short.qualified, false)
  assert.deepEqual(short.qualifiedCells, [])
  const ok = evaluateWash(site, 'L1', { cart: 'C1', cycle: 'W2', cells: [1, 2], from: 100, to: 132 })
  assert.equal(ok.qualified, true)
  assert.deepEqual(ok.qualifiedCells, [1, 2])
  // L2 的最低秒数更高
  assert.equal(evaluateWash(site, 'L2', { cart: 'C2', cycle: 'W3', cells: [1], from: 0, to: 35 }).qualified, false)
})

test('已接手未洗与隔离杯都不能用于下一批出杯', () => {
  const line = blankLine('L1', site.lines.L1)
  applyIntake(line, {
    rows: [
      { cell: 1, body: 'b1', cupId: 'A1', kind: 'short', decision: 'accept' },
      { cell: 2, body: 'b3', cupId: 'A3', kind: 'short', decision: 'isolate' },
    ],
  })
  assert.equal(isUsableForBatch(line, 'b1'), false)
  assert.equal(isUsableForBatch(line, 'b3'), false)
  const { washedBodies } = applyWash(line, evaluateWash(site, 'L1', { cart: 'C', cycle: 'W', cells: [1], from: 0, to: 40 }), new Map([[1, 'b1']]))
  assert.deepEqual(washedBodies, ['b1'])
  assert.equal(line.acceptedUnwashed.length, 0)
})
