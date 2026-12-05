// 身份核证：杯体刻码（body）是物理杯的权威身份；
// 标签（label）可在旧杯报废后重新绑定，同一时刻只指向一只在役杯。
export const NO_LABEL = 'none'

export function buildIdentity(cups = {}) {
  const identity = {
    bodyIndex: new Map(), // body -> 杯视图
    cupIndex: new Map(), // cupId -> 杯视图
    labelIndex: new Map(), // label -> 绑定历史 [{ cupId, body, from, to }]
  }
  // 同一标签可能在资料里重复出现：已报废旧杯的绑定在其 retiredAt 结束，
  // 在役杯的绑定从所有旧绑定结束之后开始，保证任一时刻标签只指向一只杯。
  const labelEnds = new Map()
  for (const def of Object.values(cups)) {
    if (!def.label || def.label === NO_LABEL) continue
    if (def.retiredAt != null) labelEnds.set(def.label, Math.max(labelEnds.get(def.label) ?? 0, def.retiredAt))
  }
  for (const [cupId, def] of Object.entries(cups)) {
    identity.cupIndex.set(cupId, makeView(cupId, def, false))
    identity.bodyIndex.set(def.body, identity.cupIndex.get(cupId))
    if (def.label && def.label !== NO_LABEL) {
      const from = def.retiredAt == null ? labelEnds.get(def.label) ?? 0 : 0
      bindLabel(identity, def.label, cupId, def.body, from, def.retiredAt ?? null)
    }
  }
  return identity
}

function makeView(cupId, def, dynamic) {
  return {
    cupId,
    kind: def.kind,
    body: def.body,
    label: def.label ?? NO_LABEL,
    depositFen: def.depositFen ?? 0,
    retiredAt: def.retiredAt ?? null,
    dynamic: Boolean(dynamic),
    state: def.retiredAt == null ? 'registered' : 'retired',
  }
}

function bindLabel(identity, label, cupId, body, from, to) {
  if (!label || label === NO_LABEL) return
  const list = identity.labelIndex.get(label) ?? []
  list.push({ cupId, body, from, to })
  identity.labelIndex.set(label, list)
}

export function resolveBody(identity, body) {
  return identity.bodyIndex.get(body) ?? null
}

export function resolveLabel(identity, label, at = Number.POSITIVE_INFINITY) {
  const bindings = identity.labelIndex.get(label)
  if (!bindings) return null
  const hit = bindings.find((b) => (b.from == null || b.from <= at) && (b.to == null || b.to > at))
  return hit ? identity.cupIndex.get(hit.cupId) ?? null : null
}

// 报废杯体：释放其标签，标签此后可被重新绑定。
export function retireCup(identity, cupId, at) {
  const cup = identity.cupIndex.get(cupId)
  if (!cup) throw new Error(`未知杯号 ${cupId}`)
  cup.retiredAt = at
  cup.state = 'retired'
  const bindings = identity.labelIndex.get(cup.label)
  if (bindings) {
    for (const binding of bindings) {
      if (binding.cupId === cupId && binding.to == null) binding.to = at
    }
  }
  return cup
}

// 管理端登记新杯（可带押金），或把复用标签绑定到新杯体。
export function registerCup(identity, def, at = 0) {
  if (identity.bodyIndex.has(def.body)) throw new Error(`杯体刻码已存在 ${def.body}`)
  if (def.cupId && identity.cupIndex.has(def.cupId)) throw new Error(`杯号已存在 ${def.cupId}`)
  const cup = makeView(def.cupId ?? def.body, def, true)
  identity.cupIndex.set(cup.cupId, cup)
  identity.bodyIndex.set(cup.body, cup)
  bindLabel(identity, cup.label, cup.cupId, cup.body, at, null)
  return cup
}

export function rebindLabel(identity, { label, cupId, body, kind = 'short', depositFen = 0, at }) {
  if (!label || label === NO_LABEL) throw new Error('复用标签不能为空')
  const bindings = identity.labelIndex.get(label)
  if (bindings) {
    for (const binding of bindings) {
      if (binding.to == null) binding.to = at
    }
  }
  let cup = cupId ? identity.cupIndex.get(cupId) : null
  if (!cup) {
    cup = registerCup(identity, { cupId, body, kind, label, depositFen }, at)
  } else {
    cup.label = label
    bindLabel(identity, label, cup.cupId, cup.body, at, null)
  }
  return cup
}

// 解读光门读数：嵌套时标签与杯体无法对位，必须逐杯拆分取证；
// 即使称到重量，也只能依据读到的刻码/标签认定身份。
export function interpretBeam(identity, reading) {
  const { labels = [], bodies = [], nested = false, at } = reading
  const bodyHits = bodies.map((body) => {
    const cup = resolveBody(identity, body)
    return { body, cup, known: Boolean(cup), active: Boolean(cup && cup.retiredAt == null) }
  })
  const labelHits = labels.map((label) => ({ label, cup: resolveLabel(identity, label, at) }))
  let consistent = false
  if (!nested && bodies.length === 1 && labels.length === 1) {
    consistent = labelHits[0]?.cup?.body === bodies[0]
  }
  return { nested, at, bodyHits, labelHits, consistent }
}
