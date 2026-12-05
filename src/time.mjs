// 设备观测时间提取：payload 内任一时间字段均为设备观测时间，
// 与网关收件时间 receivedAt 分开使用。
export function observedAt(payload = {}) {
  if (Number.isFinite(payload.at)) return payload.at
  if (Number.isFinite(payload.observedAt)) return payload.observedAt
  if (Number.isFinite(payload.readingAt)) return payload.readingAt
  if (Number.isFinite(payload.sampleAt)) return payload.sampleAt
  return null
}

export function intervalOf(payload = {}) {
  return { from: payload.from ?? null, to: payload.to ?? null }
}
