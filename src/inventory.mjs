// 洗后补库与门店调杯：只有合格洗后杯进入可借库存，按门店预订（promised/mustBy）
// 与餐峰请求分配，支持跨店调杯。
import { observedAt } from './time.mjs'

export function blankInventory(site) {
  const stores = new Map()
  for (const [storeId, def] of Object.entries(site.stores)) {
    stores.set(storeId, {
      storeId,
      promised: def.promised ?? 0,
      mustBy: def.mustBy ?? null,
      requests: [], // { kind, count, at, remaining, fulfilled }
      arrivals: [], // { body, cupId, kind, cycle, at }
    })
  }
  return { stores, restockedBodies: new Map() } // body -> 入库记录
}

export function requestSupply(inventory, payload) {
  const store = inventory.stores.get(payload.store)
  if (!store) throw new Error(`未知门店 ${payload.store}`)
  const request = {
    store: payload.store,
    kind: payload.kind,
    count: payload.count,
    at: observedAt(payload),
    remaining: payload.count,
    fulfilled: [],
  }
  store.requests.push(request)
  return request
}

// 合格洗后杯补入库，标记为重新可借。
export function restock(inventory, identity, { body, cycle, at, storeId }) {
  const cup = identity.bodyIndex.get(body)
  if (!cup) throw new Error(`入库杯刻码未登记 ${body}`)
  const record = {
    body,
    cupId: cup.cupId,
    kind: cup.kind,
    cycle,
    at,
    storeId: storeId ?? null,
  }
  inventory.restockedBodies.set(body, record)
  if (storeId) {
    const store = inventory.stores.get(storeId)
    if (!store) throw new Error(`入库门店未知 ${storeId}`)
    store.arrivals.push(record)
  }
  return record
}

// 门店确认收到调杯（telemetry 的 store received）。
export function confirmArrival(inventory, identity, payload) {
  const cup = identity.bodyIndex.get(payload.body)
  return restock(inventory, identity, {
    body: payload.body,
    cycle: payload.cycle,
    at: observedAt(payload),
    storeId: payload.store ?? inferStore(inventory, payload.body),
  })
}

function inferStore(inventory, body) {
  for (const store of inventory.stores.values()) {
    if (store.arrivals.some((a) => a.body === body)) return store.storeId
  }
  return null
}

// 新杯/洗后杯入库时自动消化等待中的同杯型请求（先到先得，紧迫的 mustBy 优先）。
export function allocateToRequests(inventory, body, kind) {
  const pending = []
  for (const store of inventory.stores.values()) {
    for (const request of store.requests) {
      if (request.remaining > 0 && request.kind === kind) pending.push({ store, request })
    }
  }
  pending.sort((a, b) => {
    const deadlineA = inventory.stores.get(a.store.storeId).mustBy ?? Number.POSITIVE_INFINITY
    const deadlineB = inventory.stores.get(b.store.storeId).mustBy ?? Number.POSITIVE_INFINITY
    if (deadlineA !== deadlineB) return deadlineA - deadlineB
    return a.request.at - b.request.at
  })
  const allocations = []
  for (const { store, request } of pending) {
    if (request.remaining <= 0) continue
    request.remaining -= 1
    request.fulfilled.push({ body, at: null })
    allocations.push({ store: store.storeId, request: request, body })
    break
  }
  return allocations
}

export function reusableCups(inventory) {
  return [...inventory.restockedBodies.values()]
}

export function isReusable(inventory, body) {
  return inventory.restockedBodies.has(body)
}

// 餐峰预订兑现情况：在 mustBy 之前按到货量判断，过期后只看是否补齐承诺数。
export function promiseStatus(site, inventory, now = Number.POSITIVE_INFINITY) {
  return [...inventory.stores.values()].map((store) => {
    const def = site.stores[store.storeId]
    const arrived = store.arrivals.length
    const openRequests = store.requests.reduce((sum, r) => sum + r.remaining, 0)
    const overdue = def.mustBy != null && now > def.mustBy
    return {
      store: store.storeId,
      promised: def.promised,
      mustBy: def.mustBy,
      arrived,
      openRequests,
      fulfilled: arrived >= def.promised,
      onTime: !overdue && arrived >= def.promised,
      overdue,
    }
  })
}
