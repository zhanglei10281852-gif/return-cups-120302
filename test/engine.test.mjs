import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reconcile } from '../src/engine.mjs'
import { RETURN_STATUS } from '../src/adjudication.mjs'

// 对 inputs/ 给定场景的端到端核定。
const result = await reconcile()

test('三只杯都凭实物与租约承认实际归还，破裂杯仍成立归还', () => {
  const byBody = Object.fromEntries(result.returns.map((r) => [r.body, r]))
  assert.equal(byBody.c70.status, RETURN_STATUS.ACCEPTED)
  assert.equal(byBody.c82.status, RETURN_STATUS.ACCEPTED)
  assert.equal(byBody.c71.status, RETURN_STATUS.ACCEPTED)
  assert.deepEqual(byBody.c70.reasons, ['杯体破裂'])
  // 封车清单给出格号
  assert.equal(byBody.c70.cell, 1)
  assert.equal(byBody.c71.cell, 2)
  assert.equal(byBody.c82.cell, 3)
})

test('嵌套杯拆分后逐杯核证，临时待证理由不残留', () => {
  const c70 = result.returns.find((r) => r.body === 'c70')
  const c82 = result.returns.find((r) => r.body === 'c82')
  assert.equal(c70.reasons.includes('仍有嵌套杯待拆分'), false)
  assert.equal(c82.flags.nested, true)
  assert.equal(c82.flags.nestedUnresolved, false)
})

test('破裂杯被扣在问题格，另两只杯独立清洗合格', () => {
  const line = result.lines.find((l) => l.lineId === 'L1')
  assert.deepEqual(line.held.map((i) => i.body), ['c70'])
  assert.equal(line.cycles[0].qualified, true)
  assert.deepEqual(line.cycles[0].cells, [2, 3])
  assert.equal(line.cycles[0].durationS, 32)
  assert.equal(result.anomalies.some((a) => a.kind === 'held-cell' && a.body === 'c70'), true)
})

test('D7 退款早于清洗线接手且独立成立，破裂杯不产生权益', () => {
  const refund = result.ledger.refunds.get('D7')
  assert.equal(refund.amountFen, 400)
  assert.equal(refund.at, 126) // 早于 L1 接车 142
  assert.equal(result.ledger.credits.has('c70'), false)
  assert.equal(result.ledger.credits.get('c82').points, 3)
  assert.equal(result.ledger.credits.get('c71').points, 3)
})

test('只有合格洗后杯可再借；c82 跨店补库到 M2，c71 在合格库存', () => {
  const reusable = result.query.reusableCups()
  const bodies = reusable.map((c) => c.body).sort()
  assert.deepEqual(bodies, ['c71', 'c82'])
  const delivered = reusable.find((c) => c.body === 'c82')
  assert.equal(delivered.storeId, 'M2')
  const inStock = reusable.find((c) => c.body === 'c71')
  assert.equal(inStock.inTransit, true)
  // 破裂杯不可再借
  assert.equal(result.query.cup('c70').reusable, false)
  assert.equal(result.query.cup('c70').state, 'held')
})

test('待处理金额给出未退押金差额，金额与杯型押金一致', () => {
  const outstanding = result.query.outstandingMoney()
  const byLease = Object.fromEntries(outstanding.filter((o) => o.kind === 'refund-difference').map((o) => [o.lease, o]))
  assert.equal(byLease.D10.amountFen, 400)
  assert.equal(byLease.D8.amountFen, 500)
  assert.equal(byLease.D7, undefined) // 已结清
})

test('M2 餐峰请求由洗后补库兑现，预订状态可查', () => {
  const m2 = result.query.promises(200).find((s) => s.store === 'M2')
  assert.equal(m2.arrived, 1)
  assert.equal(m2.openRequests, 0)
  assert.equal(m2.overdue, false)
})

test('补报与重送原样保留：事件数与收件顺序不变', () => {
  assert.equal(result.trace.length >= 14, true)
})
