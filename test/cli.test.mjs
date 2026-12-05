import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const root = resolve(fileURLToPath(new URL('../', import.meta.url)))

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' })
}

test('CLI report 输出完整对账结构', () => {
  const result = run(['report'])
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.ok(Array.isArray(report.归还裁定))
  assert.equal(report.资金权益.creditPoints, 6)
  assert.deepEqual(report.可借杯.map((c) => c.body).sort(), ['c71', 'c82'])
})

test('CLI reusable 与 outstanding 查询', () => {
  const reusable = JSON.parse(run(['reusable']).stdout)
  assert.equal(reusable.length, 2)
  const outstanding = JSON.parse(run(['outstanding']).stdout)
  assert.equal(outstanding.length, 2)
})

test('CLI simulate 运行指定场景与全部场景', () => {
  const one = JSON.parse(run(['simulate', 'shortWash']).stdout)
  assert.equal(one.scenario, 'shortWash')
  assert.equal(one.资金权益.creditPoints, 0)
  const all = JSON.parse(run(['simulate', 'all']).stdout)
  assert.equal(all.length, 5)
})

test('CLI 未知命令以非零码退出', () => {
  const result = run(['nope'])
  assert.notEqual(result.status, 0)
})

test('CLI 案卷动作落盘后，重放改变对账结果', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cup-cli-'))
  const caseFile = join(root, 'cases', `${dir.split('/').pop()}.json`)
  try {
    await cp(join(root, 'inputs'), dir, { recursive: true })
    const before = JSON.parse(run(['outstanding', dir]).stdout)
    assert.equal(before.some((o) => o.id === 'CLI1'), false)

    const write = run(['case', dir, 'claim', 'id=CLI1', 'lease=D8', 'body=c71', 'kind=difference', 'amountFen=100', '--at=220'])
    assert.equal(write.status, 0, write.stderr)

    const after = JSON.parse(run(['outstanding', dir]).stdout)
    const claim = after.find((o) => o.id === 'CLI1')
    assert.equal(claim.amountFen, 100)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(caseFile, { force: true })
  }
})
