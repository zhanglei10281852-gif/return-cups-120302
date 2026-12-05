// 押金与低碳权益账。
// 押金退还是否成立只看归还证据与门店规则，与清洗线是否接手、是否洗成相互独立；
// 低碳权益只能按清洗后真实可复用的杯确证。
import { observedAt } from './time.mjs'
import { RETURN_STATUS } from './adjudication.mjs'

export function blankLedger(program) {
  return {
    program,
    refunds: new Map(), // lease -> 退款记录
    claims: new Map(), // 管理端遗失/差额申请
    credits: new Map(), // body -> 权益记录
    refundsByBody: new Map(),
  }
}

// 服务台/现金侧实际发生的退款（可能早于清洗线接手）。
export function recordRefund(ledger, event, counters) {
  const { payload } = event
  const refund = {
    lease: payload.lease,
    amountFen: payload.amountFen,
    at: observedAt(payload),
    basis: '服务台按归还证据退款',
  }
  ledger.refunds.set(payload.lease, refund)
  for (const counter of counters.values()) {
    const leaseInfo = counter.leases.get(payload.lease)
    if (leaseInfo) ledger.refundsByBody.set(leaseInfo.body, refund)
  }
  return refund
}

// 按归还证据与门店规则独立判定押金应退金额。
export function refundDue(site, record, cup) {
  if (!record || record.status !== RETURN_STATUS.ACCEPTED) return 0
  return cup?.depositFen ?? site.program.autoRefundFen
}

// 退款与应退之间的差额：服务台可能多退（负值待追回）或少退（待补发）。
export function refundDiff(site, record, cup, ledger) {
  if (!record || !record.lease) return { due: 0, paid: 0, diff: 0 }
  const due = refundDue(site, record, cup)
  const paid = ledger.refunds.get(record.lease)?.amountFen ?? 0
  return { due, paid, diff: due - paid }
}

// 管理端差额发放或遗失杯申请，受 lostCupLimitFen 上限约束。
export function applyClaim(ledger, request) {
  const limit = request.limitFen ?? ledger.program.lostCupLimitFen
  const requestAmount = Number(request.amountFen ?? 0)
  const capped = Math.max(0, Math.min(requestAmount, limit))
  const claim = {
    id: request.id ?? `claim-${ledger.claims.size + 1}`,
    lease: request.lease ?? null,
    body: request.body ?? null,
    kind: request.kind ?? 'difference', // difference | lost
    requestAmount,
    amountFen: capped,
    capped: capped !== requestAmount,
    at: request.at,
    note: request.note ?? '',
  }
  ledger.claims.set(claim.id, claim)
  return claim
}

// 只有合格洗后杯确证低碳权益，每个可复用杯 washReward 分。
export function grantCredits(ledger, body, lease, cycle, at, reward) {
  const existing = ledger.credits.get(body)
  if (existing) return existing
  const credit = {
    body,
    lease,
    cycle,
    points: reward,
    at,
    used: false,
  }
  ledger.credits.set(body, credit)
  return credit
}

export function markCreditUsed(ledger, body, at) {
  const credit = ledger.credits.get(body)
  if (!credit) return null
  credit.used = true
  credit.usedAt = at
  return credit
}

export function moneySummary(ledger) {
  const paid = [...ledger.refunds.values()].reduce((sum, r) => sum + r.amountFen, 0)
  const claims = [...ledger.claims.values()].reduce((sum, r) => sum + r.amountFen, 0)
  const points = [...ledger.credits.values()].reduce((sum, r) => sum + r.points, 0)
  return {
    refundedFen: paid,
    claimFen: claims,
    totalOutFen: paid + claims,
    creditPoints: points,
    creditsGranted: ledger.credits.size,
    creditsUsed: [...ledger.credits.values()].filter((c) => c.used).length,
  }
}
