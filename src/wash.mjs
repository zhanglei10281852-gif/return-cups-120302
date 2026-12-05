// 清洗线规划与洗程核定。
// 规则：只收本线可承接杯型；污染/待检杯占隔离位；已接手未洗与污染待检
// 都不可用于下一批出杯；洗程秒数不足 minWashS 不算合格；可在取证窗口内
// 转往有兼容隔离位的其他清洗点。
import { observedAt, intervalOf } from './time.mjs'
import { RETURN_STATUS } from './adjudication.mjs'

export function parseManifest(payload) {
  return {
    cart: payload.cart,
    at: observedAt(payload),
    cells: new Map(Object.entries(payload.slotCups).map(([cell, body]) => [Number(cell), body])),
  }
}

// 清洗线接车：逐格核证，问题格可扣住，其余杯正常接手。
export function planIntake(site, identity, manifest, conditions) {
  const rows = []
  for (const [cell, body] of manifest.cells.entries()) {
    const cup = identity.bodyIndex.get(body)
    const condition = conditions.get(body) ?? {}
    const base = { cell, body, cupId: cup?.cupId ?? null, kind: cup?.kind ?? null }
    if (!cup) {
      rows.push({ ...base, decision: 'hold', reason: '杯体未登记' })
      continue
    }
    if (condition.crack) {
      rows.push({ ...base, decision: 'hold', reason: '杯体破裂，扣住问题格' })
      continue
    }
    if (condition.contaminated) {
      rows.push({ ...base, decision: 'isolate', reason: '污染待检，占用隔离位' })
      continue
    }
    rows.push({ ...base, decision: 'accept', reason: '可独立验证，正常接手' })
  }
  return { cart: manifest.cart, at: manifest.at, rows }
}

// 校验某条线能否承接规划结果，受杯型、保洁容量与隔离位约束。
export function evaluateLine(site, lineId, rows) {
  const line = site.lines[lineId]
  if (!line) return null
  const accepted = rows.filter((r) => r.decision === 'accept')
  const isolated = rows.filter((r) => r.decision === 'isolate')
  const incompatible = accepted.filter((r) => !line.kinds.includes(r.kind))
  return {
    lineId,
    ok:
      incompatible.length === 0 &&
      accepted.length <= line.cleanSlots &&
      isolated.length <= line.isolationSlots,
    accepted: accepted.length,
    isolated: isolated.length,
    cleanSlots: line.cleanSlots,
    isolationSlots: line.isolationSlots,
    incompatibleBodies: incompatible.map((r) => r.body),
    kinds: line.kinds,
  }
}

// 在时限内寻找有兼容隔离位的转线方案。
export function transferOptions(site, rows, currentLineId, now, reviewWindowS) {
  return Object.keys(site.lines)
    .filter((lineId) => lineId !== currentLineId)
    .map((lineId) => evaluateLine(site, lineId, rows))
    .filter(Boolean)
    .map((option) => {
      const line = site.lines[option.lineId]
      const readyAt = now + (line.travelS ?? 0)
      return { ...option, travelS: line.travelS ?? 0, readyAt, withinWindow: readyAt - now <= reviewWindowS }
    })
}

// 核定一次洗程：只认 washed.cells 中实际完成且秒数达标的格。
export function evaluateWash(site, lineId, payload) {
  const line = site.lines[lineId]
  const { from, to } = intervalOf(payload)
  const duration = Number.isFinite(from) && Number.isFinite(to) ? to - from : null
  const minWashS = line.minWashS
  const cells = payload.cells ?? []
  return {
    lineId,
    cart: payload.cart,
    cycle: payload.cycle,
    cells,
    from,
    to,
    durationS: duration,
    minWashS,
    qualifiedCells: duration != null && duration >= minWashS ? [...cells] : [],
    qualified: duration != null && duration >= minWashS,
    reason: duration == null ? '缺少洗程区间' : duration < minWashS ? `清洗${duration}秒低于${minWashS}秒` : null,
  }
}

// 一条线当前的在手队列：已接手但未洗、污染待检均不能用于下一批。
export function lineBacklog(lineState) {
  return {
    acceptedUnwashed: [...lineState.acceptedUnwashed],
    isolated: [...lineState.isolated],
    held: [...lineState.held],
    availableForNextBatch: [], // 未洗手杯不参与下一批出杯
  }
}

export function blankLine(lineId, def) {
  return {
    lineId,
    def,
    acceptedUnwashed: [], // { cell, body, cupId, kind }
    isolated: [],
    held: [],
    washes: new Map(), // cycle -> wash 结果
  }
}

export function applyIntake(lineState, plan) {
  for (const row of plan.rows) {
    const item = { cell: row.cell, body: row.body, cupId: row.cupId, kind: row.kind }
    if (row.decision === 'accept') lineState.acceptedUnwashed.push(item)
    else if (row.decision === 'isolate') lineState.isolated.push(item)
    else lineState.held.push({ ...item, reason: row.reason })
  }
}

export function applyWash(lineState, wash, cellBody) {
  lineState.washes.set(wash.cycle, wash)
  const washedBodies = []
  if (!wash.qualified) return { wash, washedBodies }
  for (const cell of wash.cells) {
    const index = lineState.acceptedUnwashed.findIndex((item) => item.cell === cell)
    if (index >= 0) {
      const [item] = lineState.acceptedUnwashed.splice(index, 1)
      washedBodies.push(item.body)
    } else if (cellBody.has(cell)) {
      washedBodies.push(cellBody.get(cell))
    }
  }
  return { wash, washedBodies }
}

export function releaseFromIsolation(lineState, body) {
  const index = lineState.isolated.findIndex((item) => item.body === body)
  if (index < 0) return null
  const [item] = lineState.isolated.splice(index, 1)
  lineState.acceptedUnwashed.push(item)
  return item
}

export function isUsableForBatch(lineState, body) {
  const inBacklog = lineState.acceptedUnwashed.some((i) => i.body === body)
  const inIsolation = lineState.isolated.some((i) => i.body === body)
  return !(inBacklog || inIsolation)
}
