import assert from 'node:assert/strict'
import { test } from 'node:test'
import { blankLedger, recordRefund, refundDue, refundDiff, applyClaim, grantCredits, markCreditUsed, moneySummary } from '../src/money.mjs'
import { blankInventory, requestSupply, restock, confirmArrival, allocateToRequests, reusableCups, promiseStatus } from '../src/inventory.mjs'
import { buildIdentity } from '../src/identity.mjs'
import { RETURN_STATUS } from '../src/adjudication.mjs'

const program = { washReward: 3, autoRefundFen: 400, lostCupLimitFen: 500, reviewWindowS: 35 }
const site = {
  cups: { A1: { kind: 'short', label: 'L1', body: 'b1', depositFen: 400 } },
  stores: {
    M1: { counter: 'R1', promised: 2, mustBy: 188 },
    M2: { counter: 'R2', promised: 1, mustBy: 300 },
  },
  program,
}

test('押金应退只取决于归还证据，与清洗进度无关', () => {
  const ledger = blankLedger(program)
  const cup = { depositFen: 400 }
  assert.equal(refundDue(site, { status: RETURN_STATUS.ACCEPTED }, cup), 400)
  assert.equal(refundDue(site, { status: RETURN_STATUS.PENDING }, cup), 0)
  assert.equal(refundDue(site, { status: RETURN_STATUS.REFUSED }, cup), 0)

  recordRefund(ledger, { payload: { lease: 'E1', amountFen: 300, at: 10 } }, new Map())
  const diff = refundDiff(site, { status: RETURN_STATUS.ACCEPTED, lease: 'E1' }, cup, ledger)
  assert.deepEqual(diff, { due: 400, paid: 300, diff: 100 })
})

test('遗失杯申请受 lostCupLimitFen 封顶，差额申请按额发放', () => {
  const ledger = blankLedger(program)
  const lost = applyClaim(ledger, { id: 'C1', kind: 'lost', amountFen: 700, at: 20 })
  assert.equal(lost.amountFen, 500)
  assert.equal(lost.capped, true)
  const diff = applyClaim(ledger, { id: 'C2', kind: 'difference', lease: 'E1', amountFen: 100, at: 21 })
  assert.equal(diff.amountFen, 100)
  assert.equal(diff.capped, false)
})

test('低碳权益只按合格洗后杯发放，且每杯只发一次', () => {
  const ledger = blankLedger(program)
  grantCredits(ledger, 'b1', 'E1', 'W1', 50, 3)
  const again = grantCredits(ledger, 'b1', 'E1', 'W1', 50, 3)
  assert.equal(ledger.credits.size, 1)
  assert.equal(again.points, 3)
  markCreditUsed(ledger, 'b1', 60)
  const summary = moneySummary(ledger)
  assert.equal(summary.creditPoints, 3)
  assert.equal(summary.creditsUsed, 1)
})

test('洗后杯补库才算可借，并按 mustBy 紧迫度满足餐峰请求', () => {
  const identity = buildIdentity(site.cups)
  const inventory = blankInventory(site)
  requestSupply({ ...inventory }, { store: 'M2', kind: 'short', count: 1, at: 1 })
  requestSupply(inventory, { store: 'M2', kind: 'short', count: 1, at: 1 })
  restock(inventory, identity, { body: 'b1', cycle: 'W1', at: 40, storeId: null })
  assert.equal(reusableCups(inventory).length, 1)
  const allocations = allocateToRequests(inventory, 'b1', 'short')
  assert.equal(allocations[0].store, 'M2')
  assert.equal(inventory.stores.get('M2').requests[0].remaining, 0)

  confirmArrival(inventory, identity, { body: 'b1', cycle: 'W1', at: 90, store: 'M2' })
  const status = promiseStatus(site, inventory, 100)
  const m2 = status.find((s) => s.store === 'M2')
  assert.equal(m2.fulfilled, true)
  assert.equal(m2.onTime, true)
  const m1 = status.find((s) => s.store === 'M1')
  assert.equal(m1.fulfilled, false)
  assert.equal(m1.onTime, false)
})
