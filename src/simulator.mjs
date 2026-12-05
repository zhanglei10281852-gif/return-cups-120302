// 合成仿真终端：在同一时间轴上构造模拟终端/推车/清洗机/服务台来件，
// 用于联调主场景之外的关键分支（跨店归还、标签复用、转线、短洗、管理端资金）。
// 事件结构与 inputs/telemetry.json 完全一致，可直接喂给 runEngine。
import { runEngine } from './engine.mjs'
import { transferOptions } from './wash.mjs'

let seq = 1000
export function event(device, type, payload, receivedAt) {
  return { receivedAt, device, type, payload }
}

function baseSite() {
  return {
    cups: {
      B1: { kind: 'short', label: 'L1', body: 'b100', depositFen: 400 },
      B2: { kind: 'tall', label: 'L2', body: 'b101', depositFen: 500 },
      B3: { kind: 'short', label: 'none', body: 'b102', depositFen: 400 },
      B4: { kind: 'short', label: 'L3', body: 'b103', depositFen: 400 },
    },
    lines: {
      L1: { kinds: ['short', 'tall'], cleanSlots: 3, isolationSlots: 1, minWashS: 32 },
      L2: { kinds: ['short'], cleanSlots: 4, isolationSlots: 2, minWashS: 39, travelS: 14 },
    },
    stores: {
      M1: { counter: 'R1', promised: 1, mustBy: 300 },
      M2: { counter: 'R2', promised: 1, mustBy: 320 },
    },
    program: { washReward: 3, autoRefundFen: 400, lostCupLimitFen: 500, reviewWindowS: 35 },
  }
}

function clock(start = 300) {
  let t = start
  return {
    get now() {
      return t
    },
    tick(delta = 1) {
      t += delta
      return t
    },
  }
}

// 场景一：跨店归还 + 嵌套拆分拒入。
export function scenarioCrossStore() {
  const site = baseSite()
  const timer = clock()
  const events = []
  const push = (device, type, payload) => events.push(event(device, type, { ...payload, at: timer.tick() }, timer.now + 1))

  push('M1', 'issue', { cup: 'B1', lease: 'E1' })
  push('M2', 'issue', { cup: 'B2', lease: 'E2' })
  // B1 在 M2 跨店归还：先有押金凭据，光门实物稍后到 -> 中间态为待取证
  push('R2', 'deposit', { slot: 'k1', body: 'b100', lease: 'E1' })
  push('R2', 'beam', { slot: 'k1', labels: ['L1'], bodies: ['b100'], nested: false })
  // 嵌套两杯只来一次读数且无拆分凭据 -> 待取证，窗口后拒入
  push('R1', 'beam', { slot: 'k9', labels: ['L2'], bodies: ['b101', 'b102'], nested: true })
  // 合格清洗 B1
  push('cart', 'sealed', { cart: 'X1', slotCups: { 1: 'b100' } })
  push('L1', 'received', { cart: 'X1', cells: [1] })
  push('L1', 'washed', { cart: 'X1', cycle: 'Q1', cells: [1], from: timer.tick(2), to: timer.tick(40) })
  push('cash', 'returned', { lease: 'E1', amountFen: 400 })

  const result = runEngine(site, events)
  result.scenario = 'cross-store-and-nested-refusal'
  return result
}

// 场景二：旧标签报废后复用绑定到新杯体，读数按观测时间解析。
export function scenarioLabelReuse() {
  const site = baseSite()
  const timer = clock()
  const events = []
  const push = (device, type, payload) => events.push(event(device, type, { ...payload, at: timer.tick() }, timer.now + 1))

  push('M1', 'issue', { cup: 'B4', lease: 'E4' })
  // B4 报废，标签 L3 释放
  events.push(event('admin', 'admin-retire-cup', { cupId: 'B4', at: timer.tick() }, timer.now + 1))
  // 新杯 B5 复用标签 L3
  events.push(event('admin', 'admin-register-cup', { cupId: 'B5', body: 'b200', kind: 'short', label: 'L3', depositFen: 400, at: timer.tick() }, timer.now + 1))
  events.push(event('M2', 'issue', { cup: 'B5', lease: 'E5', at: timer.tick() }, timer.now + 1))
  // 光门读到 L3，应解析到新杯 b200 而非旧杯 b103
  push('R2', 'beam', { slot: 'k3', labels: ['L3'], bodies: ['b200'], nested: false })
  push('R2', 'deposit', { slot: 'k3', body: 'b200', lease: 'E5' })
  push('cart', 'sealed', { cart: 'X2', slotCups: { 1: 'b200' } })
  push('L2', 'received', { cart: 'X2', cells: [1] })
  push('L2', 'washed', { cart: 'X2', cycle: 'Q2', cells: [1], from: timer.tick(2), to: timer.tick(45) })

  const result = runEngine(site, events)
  result.scenario = 'label-reuse-after-retirement'
  return result
}

// 场景三：污染杯隔离 + 时限内转线到兼容隔离位。
export function scenarioTransfer() {
  const site = baseSite()
  const timer = clock()
  const events = []
  const push = (device, type, payload) => events.push(event(device, type, { ...payload, at: timer.tick() }, timer.now + 1))

  push('M1', 'issue', { cup: 'B3', lease: 'E3' })
  push('R1', 'beam', { slot: 'k4', labels: [], bodies: ['b102'], nested: false })
  push('R1', 'deposit', { slot: 'k4', body: 'b102', lease: 'E3' })
  push('R1', 'condition', { slot: 'k4', body: 'b102', contaminated: true })
  push('cart', 'sealed', { cart: 'X3', slotCups: { 1: 'b102' } })
  push('L1', 'received', { cart: 'X3', cells: [1] })

  const result = runEngine(site, events)
  // 转线方案由规划函数给出，不改变已接车事实
  result.scenario = 'isolation-and-transfer'
  result.transferPlan = {
    options: transferOptions(site, [
      { cell: 1, body: 'b102', cupId: 'B3', kind: 'short', decision: 'isolate' },
    ], 'L1', timer.now, site.program.reviewWindowS),
  }
  return result
}

// 场景四：洗程秒数不足 -> 不确证权益、杯不可再借。
export function scenarioShortWash() {
  const site = baseSite()
  const timer = clock()
  const events = []
  const push = (device, type, payload) => events.push(event(device, type, { ...payload, at: timer.tick() }, timer.now + 1))

  push('M1', 'issue', { cup: 'B1', lease: 'E1' })
  push('R1', 'beam', { slot: 'k5', labels: ['L1'], bodies: ['b100'], nested: false })
  push('R1', 'deposit', { slot: 'k5', body: 'b100', lease: 'E1' })
  push('cart', 'sealed', { cart: 'X4', slotCups: { 1: 'b100' } })
  push('L1', 'received', { cart: 'X4', cells: [1] })
  // L1 要求 32 秒，只洗 20 秒
  const from = timer.tick(2)
  events.push(event('L1', 'washed', { cart: 'X4', cycle: 'Q4', cells: [1], from, to: from + 20 }, timer.now + 1))

  const result = runEngine(site, events)
  result.scenario = 'short-wash-no-credit'
  return result
}

// 场景五：管理端新杯归还、洗后补库、差额与遗失上限。
export function scenarioAdminMoney() {
  const site = baseSite()
  const timer = clock(400)
  const events = []
  const push = (device, type, payload, at = timer.tick()) =>
    events.push(event(device, type, { ...payload, at }, timer.now + 1))

  // 管理端新杯带押金直接办理归还
  push('admin', 'admin-return', {
    counter: 'R1',
    slot: 'ka1',
    cupId: 'B9',
    body: 'b300',
    kind: 'short',
    label: 'L9',
    depositFen: 400,
    lease: 'E9',
  })
  push('cart', 'sealed', { cart: 'X9', slotCups: { 1: 'b300' } })
  push('L1', 'received', { cart: 'X9', cells: [1] })
  push('L1', 'washed', { cart: 'X9', cycle: 'Q9', cells: [1], from: timer.tick(2), to: timer.tick(40) })
  // 服务台只退了 300，管理端补发差额 100
  push('cash', 'returned', { lease: 'E9', amountFen: 300 })
  push('admin', 'admin-claim', { id: 'C1', lease: 'E9', body: 'b300', kind: 'difference', amountFen: 100 })
  // 遗失杯申请 700，受 500 上限封顶
  push('admin', 'admin-claim', { id: 'C2', lease: 'E-LOST', body: 'b999', kind: 'lost', amountFen: 700 })
  // 洗后补库到 M2
  push('M2', 'received', { body: 'b300', cycle: 'Q9' })

  const result = runEngine(site, events)
  result.scenario = 'admin-return-restock-and-claims'
  return result
}

export const scenarios = {
  crossStore: scenarioCrossStore,
  labelReuse: scenarioLabelReuse,
  transfer: scenarioTransfer,
  shortWash: scenarioShortWash,
  adminMoney: scenarioAdminMoney,
}

export function runAllScenarios() {
  return Object.entries(scenarios).map(([name, fn]) => ({ name, result: fn() }))
}
