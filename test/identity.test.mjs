import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildIdentity, resolveBody, resolveLabel, registerCup, retireCup, rebindLabel, interpretBeam, NO_LABEL } from '../src/identity.mjs'
import { loadInputs } from '../inspect-inputs.mjs'

const site = {
  cups: {
    A7: { kind: 'short', label: 'T3', body: 'c70', depositFen: 400 },
    A9: { kind: 'short', label: 'T3', body: 'c30', retiredAt: 60 },
    A10: { kind: 'short', label: 'none', body: 'c82', depositFen: 400 },
  },
}

test('杯体刻码是权威身份，标签按观测时间解析', () => {
  const identity = buildIdentity(site.cups)
  assert.equal(resolveBody(identity, 'c70').cupId, 'A7')
  // T3 在 60 秒前指向 A9，之后 A9 报废
  assert.equal(resolveLabel(identity, 'T3', 30).cupId, 'A9')
  assert.equal(resolveLabel(identity, 'T3', 61).cupId, 'A7')
  assert.equal(resolveLabel(identity, NO_LABEL, 100), null)
})

test('报废后标签可重新绑定到新杯体', () => {
  const identity = buildIdentity(site.cups)
  retireCup(identity, 'A7', 80)
  rebindLabel(identity, { label: 'T3', cupId: 'A11', body: 'c90', kind: 'short', depositFen: 400, at: 90 })
  assert.equal(resolveLabel(identity, 'T3', 95).body, 'c90')
  assert.equal(resolveLabel(identity, 'T3', 70).body, 'c70')
  assert.equal(resolveBody(identity, 'c70').retiredAt, 80)
})

test('重复刻码与重复杯号被拒绝', () => {
  const identity = buildIdentity(site.cups)
  assert.throws(() => registerCup(identity, { cupId: 'X', body: 'c70', kind: 'short', label: 'none' }, 1), /已存在/)
})

test('嵌套光门读数标记为不一致，需逐杯拆分', () => {
  const identity = buildIdentity(site.cups)
  const reading = interpretBeam(identity, { labels: ['T3'], bodies: ['c70', 'c82'], nested: true, at: 97 })
  assert.equal(reading.nested, true)
  assert.equal(reading.consistent, false)
  assert.deepEqual(reading.bodyHits.map((h) => h.body), ['c70', 'c82'])
  const flat = interpretBeam(identity, { labels: ['T3'], bodies: ['c70'], nested: false, at: 97 })
  assert.equal(flat.consistent, true)
})

test('真实资料中的 T3 复用关系可复算', async () => {
  const { site: real } = await loadInputs()
  const identity = buildIdentity(real.cups)
  assert.equal(resolveLabel(identity, 'T3', 30)?.cupId, 'A9')
  assert.equal(resolveLabel(identity, 'T3', 97)?.cupId, 'A7')
})
