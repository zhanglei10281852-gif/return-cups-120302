// 回收联调主引擎：按收件顺序消费设备来件与管理端动作，
// 串联身份核证、归还裁定、推车封车、清洗接车/洗程、押金权益与洗后补库。
import { loadInputs } from '../inspect-inputs.mjs'
import { observedAt } from './time.mjs'
import { buildIdentity, resolveBody, registerCup, retireCup, rebindLabel } from './identity.mjs'
import {
  buildCounters,
  handleIssue,
  handleBeam,
  handleDeposit,
  handleCondition,
  markSealed,
  sweepReviewWindows,
  allReturns,
  findReturn,
  RETURN_STATUS,
} from './adjudication.mjs'
import {
  parseManifest,
  planIntake,
  evaluateLine,
  transferOptions,
  evaluateWash,
  blankLine,
  applyIntake,
  applyWash,
} from './wash.mjs'
import { blankLedger, recordRefund, refundDue, refundDiff, applyClaim, grantCredits, markCreditUsed, moneySummary } from './money.mjs'
import { blankInventory, requestSupply, restock, confirmArrival, allocateToRequests, reusableCups, isReusable, promiseStatus } from './inventory.mjs'

export async function reconcile(directory) {
  const { site, events } = await loadInputs(directory)
  return runEngine(site, events)
}

export function runEngine(site, inputEvents) {
  const identity = buildIdentity(site.cups)
  const counters = buildCounters(site)
  const lines = new Map(Object.entries(site.lines).map(([id, def]) => [id, blankLine(id, def)]))
  const ledger = blankLedger(site.program)
  const inventory = blankInventory(site)

  const manifests = new Map() // cart -> manifest
  const conditions = new Map() // body -> 最新 condition
  const cartLine = new Map() // cart -> lineId
  const cellBodyByCart = new Map() // cart -> Map(cell->body)
  const washedBodies = new Map() // body -> { cycle, line, at }
  const anomalies = []
  const adminActions = []
  const trace = []

  // 保留补报与重送：仅按收件顺序处理，不做去重；观测时间由各 payload 自带。
  const events = [...inputEvents].sort((a, b) => a.receivedAt - b.receivedAt)
  const now = () => (events.length ? Math.max(...events.map((e) => e.receivedAt)) : 0)

  function log(step, detail) {
    trace.push({ step, ...detail })
  }

  for (const event of events) {
    const { device, type, payload } = event
    const at = observedAt(payload)
    try {
      switch (type) {
        case 'issue':
          handleIssue(counters, event, identity)
          log('issue', { at, device, body: identity.cupIndex.get(payload.cup)?.body, lease: payload.lease })
          break

        case 'beam':
          handleBeam(counters, event, identity)
          log('beam', { at, counter: device, slot: payload.slot, bodies: payload.bodies, nested: Boolean(payload.nested) })
          break

        case 'deposit':
          handleDeposit(counters, event, identity)
          log('deposit', { at, counter: device, body: payload.body, lease: payload.lease })
          break

        case 'condition':
          handleCondition(counters, event)
          conditions.set(payload.body, { ...conditions.get(payload.body), ...payload })
          log('condition', { at, counter: device, body: payload.body, crack: Boolean(payload.crack), contaminated: Boolean(payload.contaminated) })
          break

        case 'sealed': {
          const manifest = parseManifest(payload)
          manifests.set(manifest.cart, manifest)
          const cellBody = new Map([...manifest.cells.entries()].map(([cell, body]) => [cell, body]))
          cellBodyByCart.set(manifest.cart, cellBody)
          const sealed = markSealed(counters, manifest, at)
          for (const row of sealed) {
            if (!row.ok) anomalies.push({ at, kind: 'seal-rejected', cart: manifest.cart, ...row })
          }
          log('sealed', { at, cart: manifest.cart, cells: [...manifest.cells.keys()], rejected: sealed.filter((r) => !r.ok) })
          break
        }

        case 'returned': // 现金/服务台押金退款，独立于清洗线
          recordRefund(ledger, event, counters)
          log('refund', { at, lease: payload.lease, amountFen: payload.amountFen })
          break

        case 'requested': // 门店餐峰调杯请求（supply 终端）
          if (device !== 'supply') throw new Error(`requested 来件来自未知设备 ${device}`)
          requestSupply(inventory, payload)
          log('supply-request', { at, store: payload.store, kind: payload.kind, count: payload.count })
          break

        case 'received': {
          if (lines.has(device)) {
            // 清洗线接车
            const lineState = lines.get(device)
            const manifest = manifests.get(payload.cart)
            if (!manifest) throw new Error(`清洗线 ${device} 收到未知推车 ${payload.cart}`)
            const plan = planIntake(site, identity, manifest, conditions)
            const check = evaluateLine(site, device, plan.rows)
            const options = transferOptions(site, plan.rows, device, at, site.program.reviewWindowS)
            applyIntake(lineState, plan)
            cartLine.set(payload.cart, device)
            for (const row of plan.rows) {
              if (row.decision === 'hold') anomalies.push({ at, kind: 'held-cell', line: device, cart: payload.cart, cell: row.cell, body: row.body, reason: row.reason })
            }
            if (!check.ok) anomalies.push({ at, kind: 'line-capacity', line: device, check })
            log('line-received', { at, line: device, cart: payload.cart, plan, check, transferOptions: options })
          } else if (inventory.stores.has(device)) {
            // 门店收到调杯（洗后补库实物到达）
            const arrival = confirmArrival(inventory, identity, { ...payload, store: device })
            allocateToRequests(inventory, arrival.body, arrival.kind)
            log('store-received', { at, store: device, body: payload.body, cycle: payload.cycle })
          } else {
            throw new Error(`未知接收端 ${device}`)
          }
          break
        }

        case 'washed': {
          const lineState = lines.get(device)
          if (!lineState) throw new Error(`洗程来自未知清洗线 ${device}`)
          const wash = evaluateWash(site, device, payload)
          const cellBody = cellBodyByCart.get(payload.cart) ?? new Map()
          const { washedBodies: bodies } = applyWash(lineState, wash, cellBody)
          for (const body of bodies) {
            const record = findReturn(counters, body)
            // 只有实际归还且洗程合格的杯确证低碳权益；扣持/拒入杯不给权益
            if (record?.status === RETURN_STATUS.ACCEPTED) {
              const credit = grantCredits(ledger, body, record.lease ?? null, wash.cycle, wash.to, site.program.washReward)
              log('credit', { at: wash.to, body, lease: record.lease ?? null, cycle: wash.cycle, points: credit.points })
            } else {
              anomalies.push({ at: wash.to, kind: 'wash-without-accepted-return', body, cycle: wash.cycle })
            }
            washedBodies.set(body, { cycle: wash.cycle, line: device, at: wash.to })
            const cup = resolveBody(identity, body)
            if (cup) cup.state = 'washed'
          }
          if (!wash.qualified) anomalies.push({ at, kind: 'wash-unqualified', line: device, reason: wash.reason, cycle: wash.cycle })
          log('washed', { at, line: device, cycle: wash.cycle, cells: wash.cells, qualified: wash.qualified, washedBodies: bodies })
          break
        }

        // ---- 管理端动作（仿真/CLI 注入，与设备来件同一时间轴）----
        case 'admin-return':
          adminReturn({ ...payload, at: at ?? event.receivedAt })
          break
        case 'admin-sort':
          adminSort({ ...payload, at: at ?? event.receivedAt })
          break
        case 'admin-restock':
          adminRestock({ ...payload, at: at ?? event.receivedAt })
          break
        case 'admin-claim':
          adminClaim({ ...payload, at: at ?? event.receivedAt })
          break
        case 'admin-register-cup':
          adminRegisterCup({ ...payload, at: at ?? event.receivedAt })
          break
        case 'admin-retire-cup':
          adminRetireCup({ ...payload, at: at ?? event.receivedAt })
          break
        case 'admin-rebind-label':
          adminRebindLabel({ ...payload, at: at ?? event.receivedAt })
          break
        case 'credit-used':
          markCreditUsed(ledger, payload.body, at ?? event.receivedAt)
          log('credit-used', { at, body: payload.body })
          break

        default:
          anomalies.push({ at, kind: 'unknown-event', device, type })
      }
    } catch (error) {
      anomalies.push({ at, kind: 'processing-error', device, type, message: error.message })
    }
  }

  // 末端统一做一次取证窗口清扫
  const swept = sweepReviewWindows(counters, now())

  function adminRegisterCup(req) {
    const cup = registerCup(identity, {
      cupId: req.cupId,
      body: req.body,
      kind: req.kind,
      label: req.label ?? 'none',
      depositFen: req.depositFen ?? 0,
    }, req.at)
    adminActions.push({ action: 'register-cup', at: req.at, cupId: cup.cupId, body: cup.body })
    log('admin-register-cup', { at: req.at, body: cup.body })
  }

  function adminRetireCup(req) {
    const cup = identity.cupIndex.get(req.cupId) ?? resolveBody(identity, req.body)
    if (!cup) throw new Error(`报废杯未知 ${req.cupId ?? req.body}`)
    retireCup(identity, cup.cupId, req.at)
    adminActions.push({ action: 'retire-cup', at: req.at, cupId: cup.cupId })
  }

  function adminRebindLabel(req) {
    const cup = rebindLabel(identity, { ...req, at: req.at })
    adminActions.push({ action: 'rebind-label', at: req.at, label: req.label, body: cup.body })
  }

  // 管理端以新的杯及押金申请实际办理归还：登记新杯 -> 注入一条完整归还链路。
  function adminReturn(req) {
    const counterState = [...counters.values()].find((c) => c.counter === req.counter)
    if (!counterState) throw new Error(`管理端归还未知服务台 ${req.counter}`)
    if (!identity.bodyIndex.has(req.body)) {
      registerCup(identity, {
        cupId: req.cupId ?? req.body,
        body: req.body,
        kind: req.kind ?? 'short',
        label: req.label ?? 'none',
        depositFen: req.depositFen ?? site.program.autoRefundFen,
      }, req.at)
    }
    counterState.leases.set(req.lease, {
      lease: req.lease,
      cupId: identity.bodyIndex.get(req.body).cupId,
      body: req.body,
      storeId: counterState.storeId,
      at: req.at,
    })
    handleBeam(counters, { device: req.counter, payload: { slot: req.slot ?? `admin-${req.body}`, bodies: [req.body], labels: [], nested: false, at: req.at } }, identity)
    handleDeposit(counters, { device: req.counter, payload: { slot: req.slot ?? `admin-${req.body}`, body: req.body, lease: req.lease, at: req.at + 1 } }, identity)
    adminActions.push({ action: 'return', at: req.at, body: req.body, lease: req.lease, counter: req.counter })
  }

  // 管理端分拣：对在手杯做隔离释放/扣持决定。
  function adminSort(req) {
    const lineState = lines.get(req.line)
    if (!lineState) throw new Error(`分拣未知清洗线 ${req.line}`)
    if (req.decision === 'release-isolation') {
      const item = lineState.isolated.find((i) => i.body === req.body)
      if (!item) throw new Error(`隔离位中未找到 ${req.body}`)
      lineState.isolated = lineState.isolated.filter((i) => i.body !== req.body)
      lineState.acceptedUnwashed.push(item)
    } else if (req.decision === 'hold') {
      const index = lineState.acceptedUnwashed.findIndex((i) => i.body === req.body)
      if (index >= 0) {
        const [item] = lineState.acceptedUnwashed.splice(index, 1)
        lineState.held.push({ ...item, reason: req.reason ?? '管理端扣持' })
      }
    }
    adminActions.push({ action: 'sort', at: req.at, line: req.line, body: req.body, decision: req.decision })
  }

  function adminRestock(req) {
    const record = restock(inventory, identity, { body: req.body, cycle: req.cycle ?? `admin-${req.body}`, at: req.at, storeId: req.store ?? null })
    allocateToRequests(inventory, record.body, record.kind)
    adminActions.push({ action: 'restock', at: req.at, body: req.body, store: req.store ?? null })
  }

  function adminClaim(req) {
    const claim = applyClaim(ledger, { ...req, at: req.at })
    adminActions.push({ action: 'claim', at: req.at, ...claim })
  }

  // ---- 投影与查询 ----
  const cupStates = [...identity.cupIndex.values()].map((cup) => {
    const record = findReturn(counters, cup.body)
    const lineHold = findInLines(lines, cup.body)
    const washed = washedBodies.get(cup.body) ?? null
    return {
      cupId: cup.cupId,
      body: cup.body,
      kind: cup.kind,
      label: cup.label,
      retired: cup.retiredAt != null,
      state: deriveState(cup, record, lineHold, inventory, washed),
      returnStatus: record?.status ?? null,
      reusable: isReusable(inventory, cup.body) || Boolean(washed),
      restockedStore: inventory.restockedBodies.get(cup.body)?.storeId ?? null,
      credit: ledger.credits.get(cup.body) ?? null,
    }
  })

  const returns = allReturns(counters).map((record) => {
    const cup = resolveBody(identity, record.body)
    const diff = refundDiff(site, record, cup, ledger)
    return {
      ...record,
      cupId: cup?.cupId ?? record.cupId,
      kind: cup?.kind ?? null,
      depositFen: cup?.depositFen ?? null,
      refund: record.lease ? ledger.refunds.get(record.lease) ?? null : null,
      refundDue: diff.due,
      refundDiff: diff.diff,
      credit: ledger.credits.get(record.body) ?? null,
      washed: washedBodies.has(record.body),
      reusable: isReusable(inventory, record.body) || washedBodies.has(record.body),
    }
  })

  const lineViews = [...lines.values()].map((lineState) => ({
    lineId: lineState.lineId,
    acceptedUnwashed: lineState.acceptedUnwashed,
    isolated: lineState.isolated,
    held: lineState.held,
    cycles: [...lineState.washes.values()],
  }))

  return {
    site,
    identity,
    counters,
    lines: lineViews,
    ledger,
    inventory,
    washedBodies,
    returns,
    cupStates,
    anomalies,
    adminActions,
    swept,
    trace,
    query: buildQueries({ site, identity, counters, lines, ledger, inventory, washedBodies, returns, cupStates }),
  }
}

function findInLines(lines, body) {
  for (const line of lines.values()) {
    if (line.acceptedUnwashed.some((i) => i.body === body)) return { line: line.lineId, stage: 'accepted-unwashed' }
    if (line.isolated.some((i) => i.body === body)) return { line: line.lineId, stage: 'isolated' }
    if (line.held.some((i) => i.body === body)) return { line: line.lineId, stage: 'held' }
  }
  return null
}

function deriveState(cup, record, lineHold, inventory, washed) {
  if (cup.retiredAt != null) return 'retired'
  if (inventory.restockedBodies.has(cup.body)) return 'reusable'
  if (washed) return 'clean-stock' // 已洗合格、尚未配送到门店
  if (lineHold?.stage === 'held') return 'held'
  if (lineHold?.stage === 'isolated') return 'isolated'
  if (lineHold?.stage === 'accepted-unwashed') return 'awaiting-wash'
  if (cup.state === 'washed') return 'washed'
  if (record?.status === RETURN_STATUS.ACCEPTED) return 'returned'
  if (record?.status === RETURN_STATUS.PENDING) return 'pending-evidence'
  if (record?.status === RETURN_STATUS.REFUSED) return 'refused'
  return cup.state
}

function buildQueries(ctx) {
  const { site, identity, counters, ledger, inventory, washedBodies, returns, cupStates } = ctx
  return {
    // 哪只杯重新可借：洗后合格库存 + 已配送到店的补库杯
    reusableCups: () => {
      const restocked = reusableCups(inventory)
      const seen = new Set(restocked.map((r) => r.body))
      const clean = [...washedBodies.entries()]
        .filter(([body]) => !seen.has(body))
        .map(([body, wash]) => ({ body, cupId: identity.bodyIndex.get(body)?.cupId ?? null, kind: identity.bodyIndex.get(body)?.kind ?? null, cycle: wash.cycle, at: wash.at, storeId: null, inTransit: true }))
      return [...restocked.map((r) => ({ ...r, inTransit: false })), ...clean].map((r) => ({ ...r, credit: ledger.credits.get(r.body) ?? null }))
    },
    cup: (bodyOrCup) => {
      const cup = identity.bodyIndex.get(bodyOrCup) ?? identity.cupIndex.get(bodyOrCup)
      if (!cup) return null
      return cupStates.find((s) => s.body === cup.body)
    },
    // 已用权益
    usedCredits: () => [...ledger.credits.values()].filter((c) => c.used),
    grantedCredits: () => [...ledger.credits.values()],
    // 还要处理的金额：未退足的差额、待处理申请、待取证/拒入涉及押金
    outstandingMoney: () => {
      const items = []
      for (const record of returns) {
        if (record.refundDiff !== 0) {
          items.push({ body: record.body, lease: record.lease, kind: 'refund-difference', amountFen: record.refundDiff, status: record.status })
        }
      }
      for (const claim of ledger.claims.values()) {
        items.push({ id: claim.id, body: claim.body, lease: claim.lease, kind: claim.kind, amountFen: claim.amountFen, capped: claim.capped })
      }
      return items
    },
    returnsByStatus: (status) => returns.filter((r) => r.status === status),
    moneySummary: () => moneySummary(ledger),
    promises: (now) => promiseStatus(site, inventory, now),
    pendingEvidence: () => returns.filter((r) => r.status === RETURN_STATUS.PENDING),
  }
}

export {
  registerCup,
  restock,
  applyClaim,
  refundDue,
  evaluateLine,
  transferOptions,
  RETURN_STATUS,
}
