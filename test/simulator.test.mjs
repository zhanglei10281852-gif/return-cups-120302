import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scenarios } from '../src/simulator.mjs'
import { RETURN_STATUS } from '../src/adjudication.mjs'

test('跨店归还：标记 crossStore，未拆分嵌套杯窗口后拒入', () => {
  const result = scenarios.crossStore()
  const b100 = result.returns.find((r) => r.body === 'b100')
  assert.equal(b100.status, RETURN_STATUS.ACCEPTED)
  assert.equal(b100.crossStore, true)
  for (const body of ['b101', 'b102']) {
    assert.equal(result.returns.find((r) => r.body === body).status, RETURN_STATUS.REFUSED)
  }
  // 拒入杯不得封车、不产生权益
  assert.equal(result.ledger.credits.size, 1)
  assert.equal(result.ledger.credits.has('b100'), true)
})

test('标签报废复用：同一标签按时间解析到新杯体', () => {
  const result = scenarios.labelReuse()
  const cup = result.query.cup('b200')
  assert.equal(cup.label, 'L3')
  assert.equal(cup.state, 'clean-stock')
  assert.equal(result.identity.cupIndex.get('B4').retiredAt != null, true)
  // 旧杯 b103 不会因为标签复用被误认成归还杯
  assert.equal(result.returns.some((r) => r.body === 'b103'), false)
})

test('污染隔离：占隔离位且不进下一批，转线方案在窗口内', () => {
  const result = scenarios.transfer()
  const line = result.lines.find((l) => l.lineId === 'L1')
  assert.deepEqual(line.isolated.map((i) => i.body), ['b102'])
  assert.equal(result.query.cup('b102').reusable, false)
  const option = result.transferPlan.options[0]
  assert.equal(option.lineId, 'L2')
  assert.equal(option.withinWindow, true)
  assert.equal(option.ok, true)
})

test('短洗：秒数不足不确证权益、杯不进可借库存', () => {
  const result = scenarios.shortWash()
  assert.equal(result.ledger.credits.size, 0)
  assert.equal(result.query.cup('b100').reusable, false)
  assert.equal(result.query.cup('b100').state, 'awaiting-wash')
  assert.equal(result.anomalies.some((a) => a.kind === 'wash-unqualified'), true)
  // 押金仍按归还证据独立成立
  assert.equal(result.returns.find((r) => r.body === 'b100').refundDue, 400)
})

test('管理端：新杯归还、洗后补库、差额发放与遗失封顶', () => {
  const result = scenarios.adminMoney()
  const record = result.returns.find((r) => r.body === 'b300')
  assert.equal(record.status, RETURN_STATUS.ACCEPTED)
  assert.equal(result.query.cup('b300').state, 'reusable')
  const claims = [...result.ledger.claims.values()]
  assert.deepEqual(claims.map((c) => [c.id, c.amountFen]), [['C1', 100], ['C2', 500]])
  const summary = result.query.moneySummary()
  assert.equal(summary.refundedFen, 300)
  assert.equal(summary.claimFen, 600)
  assert.equal(summary.creditPoints, 3)
})
