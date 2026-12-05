// 归还裁定：投入光门（beam）、押金/租约凭据（deposit）、停留与实物出格（含封车）。
// 结果分三类：accepted 实际归还 / pending 待取证 / refused 拒入。
// 嵌套杯的一次读数不足以承认每只杯，须拆开后逐杯核证。
import { resolveBody, interpretBeam } from './identity.mjs'
import { observedAt } from './time.mjs'

export const RETURN_STATUS = Object.freeze({
  ACCEPTED: 'accepted', // 实际归还
  PENDING: 'pending', // 待取证
  REFUSED: 'refused', // 拒入
})

function blankCounter(counter, storeId, reviewWindowS) {
  return {
    counter,
    storeId,
    reviewWindowS,
    slots: new Map(),
    returns: new Map(), // body -> 归还记录
    leases: new Map(), // lease -> { body, cupId, storeId, at }
    timeline: [],
  }
}

export function buildCounters(site) {
  const counters = new Map() // counter -> state
  counters.storeOf = new Map() // storeId -> counter
  for (const [storeId, store] of Object.entries(site.stores)) {
    counters.set(store.counter, blankCounter(store.counter, storeId, site.program.reviewWindowS))
    counters.storeOf.set(storeId, store.counter)
  }
  return counters
}

// 设备名可能是服务台（R1）或门店（M1 发杯），统一解析到服务台状态。
function counterStateFor(counters, device) {
  if (counters.has(device)) return counters.get(device)
  const viaStore = counters.storeOf?.get(device)
  if (viaStore && counters.has(viaStore)) return counters.get(viaStore)
  throw new Error(`未知服务台 ${device}`)
}

function sessionFor(counterState, slot) {
  let session = counterState.slots.get(slot)
  if (!session) {
    session = { slot, bodies: new Set(), labels: [], nested: false, firstSeenAt: null, lastSeenAt: null, beams: 0 }
    counterState.slots.set(slot, session)
  }
  return session
}

function recordFor(counterState, body) {
  let record = counterState.returns.get(body)
  if (!record) {
    record = {
      body,
      cupId: null,
      lease: null,
      slot: null,
      storeId: counterState.storeId,
      counter: counterState.counter,
      status: RETURN_STATUS.PENDING,
      firstSeenAt: null, // 光门或封车确认实物的最早时间
      evidenceAt: null,
      depositAt: null,
      sealedAt: null,
      cell: null,
      cart: null,
      flags: {
        nested: false, // 曾以嵌套方式读到
        nestedUnresolved: false, // 嵌套身份尚未完成逐杯拆分核证
        unknownBody: false,
        crack: false,
        contaminated: false,
        reviewTimedOut: false,
      },
      crossStore: false,
      reviewedAt: null,
    }
    counterState.returns.set(body, record)
  }
  return record
}

// 理由每次依据当前持久标志重算，临时性取证缺口在补齐后自动消失。
function reasonsFor(record) {
  const reasons = []
  if (record.firstSeenAt == null) reasons.push('未见实物出格')
  if (!(record.lease && record.depositAt != null)) reasons.push('缺少租约押金凭据')
  if (record.flags.nestedUnresolved) reasons.push('嵌套杯需拆分核证')
  if (record.flags.unknownBody) reasons.push('杯体刻码未登记')
  if (record.flags.crack) reasons.push('杯体破裂')
  if (record.flags.contaminated) reasons.push('污染待检')
  if (record.flags.reviewTimedOut) reasons.push(`超过${record.reviewWindowS ?? ''}秒取证窗口`)
  return reasons
}

function reevaluate(record) {
  if (record.status === RETURN_STATUS.REFUSED) return
  const hasBody = record.firstSeenAt != null
  const hasLease = Boolean(record.lease && record.depositAt != null)
  // 嵌套证据不足以承认每只杯，拆分核证完成前一律待取证
  const splitOk = !record.flags.nestedUnresolved
  if (hasBody && hasLease && splitOk) {
    record.status = RETURN_STATUS.ACCEPTED
    record.evidenceAt = Math.max(record.firstSeenAt, record.depositAt)
  } else {
    record.status = RETURN_STATUS.PENDING
  }
}

// 对外只读理由视图
export function viewOf(record) {
  return { ...record, reasons: reasonsFor(record) }
}

export function handleIssue(counters, event, identity) {
  const { device, payload } = event
  const counterState = counterStateFor(counters, device)
  const cup = identity.cupIndex.get(payload.cup) ?? resolveBody(identity, payload.body)
  if (!cup) throw new Error(`发杯记录指向未知杯 ${payload.cup ?? payload.body}`)
  counterState.leases.set(payload.lease, {
    lease: payload.lease,
    cupId: cup.cupId,
    body: cup.body,
    storeId: counterState.storeId,
    at: observedAt(payload),
  })
  counterState.timeline.push({ at: observedAt(payload), kind: 'issue', lease: payload.lease, body: cup.body })
}

export function handleBeam(counters, event, identity) {
  const { device, payload } = event
  const counterState = counterStateFor(counters, device)
  const session = sessionFor(counterState, payload.slot)
  const at = observedAt(payload)
  session.firstSeenAt = session.firstSeenAt == null ? at : Math.min(session.firstSeenAt, at)
  session.lastSeenAt = at
  session.nested = session.nested || Boolean(payload.nested)
  session.beams += 1
  for (const label of payload.labels ?? []) if (!session.labels.includes(label)) session.labels.push(label)

  const reading = interpretBeam(identity, payload)
  for (const hit of reading.bodyHits) {
    const record = recordFor(counterState, hit.body)
    record.slot = payload.slot
    record.firstSeenAt = record.firstSeenAt == null ? at : Math.min(record.firstSeenAt, at)
    // 只要曾在嵌套读数中出现，就必须等拆分凭据逐杯核证
    record.flags.nested = record.flags.nested || Boolean(payload.nested)
    if (payload.nested) record.flags.nestedUnresolved = true
    record.cupId = hit.cup?.cupId ?? record.cupId
    if (!hit.known) record.flags.unknownBody = true
    session.bodies.add(hit.body)
    reevaluate(record)
  }
  counterState.timeline.push({ at, kind: 'beam', slot: payload.slot, bodies: payload.bodies ?? [], nested: Boolean(payload.nested) })
}

export function findLease(counters, lease) {
  for (const counterState of counters.values()) {
    const hit = counterState.leases.get(lease)
    if (hit) return { ...hit, issuedAt: counterState.storeId }
  }
  return null
}

export function handleDeposit(counters, event, identity) {
  const { device, payload } = event
  const counterState = counterStateFor(counters, device)
  const cup = resolveBody(identity, payload.body)
  const record = recordFor(counterState, payload.body)
  record.slot = payload.slot ?? record.slot
  record.cupId = cup?.cupId ?? record.cupId
  record.lease = payload.lease
  record.depositAt = observedAt(payload)
  // 带杯体刻码的押金凭据本身也是一次实物核证
  record.firstSeenAt = record.firstSeenAt == null ? record.depositAt : record.firstSeenAt
  const lease = findLease(counters, payload.lease)
  if (lease && lease.storeId !== counterState.storeId) record.crossStore = true
  if (payload.nestedRemaining === true) {
    record.flags.nestedUnresolved = true
  } else if (payload.nestedRemaining === false && record.flags.nested) {
    // 该杯的拆分凭据已到且声明无剩余嵌套杯，同格全部记录解除嵌套待证
    record.flags.nestedUnresolved = false
    for (const other of counterState.returns.values()) {
      if (other.slot === record.slot && other.flags.nested) other.flags.nestedUnresolved = false
    }
  }
  for (const target of counterState.returns.values()) reevaluate(target)
  counterState.timeline.push({ at: observedAt(payload), kind: 'deposit', slot: payload.slot, body: payload.body, lease: payload.lease })
}

export function handleCondition(counters, event) {
  const { device, payload } = event
  const counterState = counterStateFor(counters, device)
  const record = recordFor(counterState, payload.body)
  record.slot = payload.slot ?? record.slot
  if (payload.crack) record.flags.crack = true
  if (payload.contaminated) record.flags.contaminated = true
  record.condition = { ...payload }
  if (record.firstSeenAt == null) record.firstSeenAt = observedAt(payload)
  reevaluate(record)
  counterState.timeline.push({ at: observedAt(payload), kind: 'condition', slot: payload.slot, body: payload.body })
}

// 封车：封车清单是实物出格的权威证据。已承认归还的实物落入推车格；
// 仅有租约缺光门的杯可在此补齐实物证据；什么证据都没有的杯拒绝封车。
export function markSealed(counters, manifest, at) {
  const sealed = []
  for (const [cell, body] of manifest.cells.entries()) {
    let found = null
    for (const counterState of counters.values()) {
      const record = counterState.returns.get(body)
      if (record) found = record
    }
    if (!found) {
      sealed.push({ cell, body, ok: false, reason: '封车杯缺少任何归还凭据' })
      continue
    }
    found.firstSeenAt = found.firstSeenAt == null ? at : Math.min(found.firstSeenAt, at)
    reevaluate(found)
    if (found.status !== RETURN_STATUS.ACCEPTED) {
      sealed.push({ cell, body, ok: false, reason: `封车杯仍为${found.status}：${reasonsFor(found).join('、')}` })
      continue
    }
    found.sealedAt = at
    found.cell = cell
    found.cart = manifest.cart
    sealed.push({ cell, body, ok: true, cupId: found.cupId, lease: found.lease })
  }
  return sealed
}

// 取证窗口到期：超过 reviewWindowS 仍未补齐证据的记录判为拒入。
export function sweepReviewWindows(counters, now) {
  const swept = []
  for (const counterState of counters.values()) {
    for (const record of counterState.returns.values()) {
      if (record.status !== RETURN_STATUS.PENDING || record.reviewedAt != null) continue
      const anchor = record.firstSeenAt ?? record.depositAt
      if (anchor != null && now - anchor > counterState.reviewWindowS) {
        record.status = RETURN_STATUS.REFUSED
        record.reviewedAt = now
        record.flags.reviewTimedOut = true
        record.reviewWindowS = counterState.reviewWindowS
        swept.push(record)
      }
    }
  }
  return swept
}

export function allReturns(counters) {
  const list = []
  for (const counterState of counters.values()) list.push(...counterState.returns.values().map(viewOf))
  return list
}

export function findReturn(counters, body) {
  for (const counterState of counters.values()) {
    const record = counterState.returns.get(body)
    if (record) return viewOf(record)
  }
  return null
}
