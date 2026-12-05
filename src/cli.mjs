#!/usr/bin/env node
// 回收联调命令行：
//   node src/cli.mjs report [dir]                 全量对账报告
//   node src/cli.mjs cups [dir]                   杯台账与状态
//   node src/cli.mjs returns [dir]                归还裁定明细
//   node src/cli.mjs money [dir]                  押金与低碳权益
//   node src/cli.mjs reusable [dir]               重新可借的杯
//   node src/cli.mjs outstanding [dir]            待处理金额
//   node src/cli.mjs promises [dir]               餐峰预订兑现
//   node src/cli.mjs simulate [name]              合成仿真场景（all 为全部）
//   node src/cli.mjs case <action> key=value ...  管理端案卷动作（写入 cases/inputs.json）
import { stat } from 'node:fs/promises'
import { resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runEngine } from './engine.mjs'
import { loadInputs } from '../inspect-inputs.mjs'
import { scenarios, runAllScenarios } from './simulator.mjs'
import { CaseStore } from './case-store.mjs'

const root = resolve(fileURLToPath(new URL('../', import.meta.url)))
const print = (value) => console.log(JSON.stringify(value, null, 2))

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

// 从命令剩余参数中分离可选资料目录（存在的目录）与业务参数。
async function splitArgs(args) {
  let dirArg = null
  for (const arg of args) {
    if (!arg.includes('=') && !arg.startsWith('--') && (await isDirectory(resolve(arg)))) {
      dirArg = arg
      break
    }
  }
  const inputDir = dirArg ? resolve(dirArg) : resolve(root, 'inputs')
  return { inputDir, rest: args.filter((a) => a !== dirArg), caseFile: resolve(root, 'cases', `${basename(inputDir)}.json`) }
}

function summarize(result) {
  return {
    归还裁定: result.returns.map((r) => ({
      body: r.body,
      cupId: r.cupId,
      lease: r.lease,
      门店: r.storeId,
      跨店: r.crossStore,
      状态: r.status,
      格: r.cell ?? null,
      原因: r.reasons,
      应退分: r.refundDue,
      已退分: r.refund?.amountFen ?? 0,
      差额分: r.refundDiff,
      权益: r.credit?.points ?? 0,
      可再借: r.reusable,
    })),
    清洗线: result.lines.map((l) => ({
      line: l.lineId,
      在手未洗: l.acceptedUnwashed.map((i) => i.body),
      隔离: l.isolated.map((i) => i.body),
      扣持: l.held.map((i) => `${i.body}(${i.reason})`),
      洗程: l.cycles.map((c) => ({ cycle: c.cycle, cells: c.cells, 秒数: c.durationS, 合格: c.qualified })),
    })),
    资金权益: result.query.moneySummary(),
    可借杯: result.query.reusableCups().map((c) => ({ body: c.body, cupId: c.cupId, kind: c.kind, store: c.storeId, cycle: c.cycle })),
    待处理金额: result.query.outstandingMoney(),
    预订兑现: result.query.promises(200),
    异常: result.anomalies,
  }
}

async function withCase(args) {
  const { inputDir, caseFile } = await splitArgs(args)
  const { site, events } = await loadInputs(inputDir)
  const store = new CaseStore(caseFile)
  await store.load()
  return runEngine(site, store.mergeWith(events))
}

function parseKv(tokens) {
  const out = {}
  for (const token of tokens) {
    const index = token.indexOf('=')
    if (index < 0) continue
    const key = token.slice(0, index)
    out[key] = coerce(token.slice(index + 1))
  }
  return out
}

function coerce(raw) {
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (raw !== '' && !Number.isNaN(Number(raw))) return Number(raw)
  return raw
}

const commands = {
  async report(args) {
    print(summarize(await withCase(args)))
  },
  async cups(args) {
    print((await withCase(args)).cupStates)
  },
  async returns(args) {
    print((await withCase(args)).returns)
  },
  async money(args) {
    const result = await withCase(args)
    print({
      summary: result.query.moneySummary(),
      refunds: [...result.ledger.refunds.values()],
      claims: [...result.ledger.claims.values()],
      credits: [...result.ledger.credits.values()],
    })
  },
  async reusable(args) {
    print((await withCase(args)).query.reusableCups())
  },
  async outstanding(args) {
    print((await withCase(args)).query.outstandingMoney())
  },
  async promises(args) {
    print((await withCase(args)).query.promises(200))
  },
  simulate(args) {
    const [name = 'all'] = args
    if (name === 'all') {
      print(runAllScenarios().map(({ name: scenario, result }) => ({ scenario, ...summarize(result) })))
      return
    }
    const fn = scenarios[name]
    if (!fn) throw new Error(`未知仿真场景 ${name}，可选：${Object.keys(scenarios).join(', ')}`)
    print({ scenario: name, ...summarize(fn()) })
  },
  async case(args) {
    const { caseFile, rest } = await splitArgs(args)
    const [action, ...kvArgs] = rest
    const store = new CaseStore(caseFile)
    await store.load()
    const atArg = kvArgs.find((a) => a.startsWith('--at='))
    const receivedAt = Number(atArg?.slice(5) ?? (Date.now() % 100000) + 1000)
    const kv = parseKv(kvArgs.filter((a) => !a.startsWith('--at=')))
    const payload = { ...kv, at: Number(kv.at ?? receivedAt) }
    const typeMap = {
      return: 'admin-return',
      sort: 'admin-sort',
      restock: 'admin-restock',
      claim: 'admin-claim',
      register: 'admin-register-cup',
      retire: 'admin-retire-cup',
      rebind: 'admin-rebind-label',
    }
    const type = typeMap[action]
    if (!type) throw new Error(`未知案卷动作 ${action}，可选：${Object.keys(typeMap).join(', ')}`)
    const saved = await store.append({ receivedAt, device: 'admin', type, payload })
    print({ saved: caseFile, action: saved })
  },
}

const [command, ...rest] = process.argv.slice(2)
const handler = commands[command]
if (!handler) {
  console.error(`用法: node src/cli.mjs <${Object.keys(commands).join('|')}> [inputs-dir] [参数]`)
  process.exit(1)
}
try {
  await handler(rest)
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
