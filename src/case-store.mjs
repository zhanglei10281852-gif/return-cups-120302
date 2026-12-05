// 管理端案卷存储：把追加的管理动作持久化为 JSON 案卷，
// 重放时与原始设备来件合并到同一时间轴。
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

export class CaseStore {
  constructor(file) {
    this.file = resolve(file)
    this.actions = []
  }

  async load() {
    try {
      const raw = await readFile(this.file, 'utf8')
      const data = JSON.parse(raw)
      this.actions = Array.isArray(data.actions) ? data.actions : []
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      this.actions = []
    }
    return this.actions
  }

  async append(action) {
    this.actions.push({ ...action, seq: this.actions.length + 1 })
    await mkdir(dirname(this.file), { recursive: true })
    await writeFile(this.file, JSON.stringify({ actions: this.actions }, null, 2) + '\n', 'utf8')
    return this.actions.at(-1)
  }

  // 与设备来件合并，统一按收件时间排序（管理动作的 receivedAt 由调用方给定）。
  mergeWith(events) {
    return [...events, ...this.actions].sort((a, b) => a.receivedAt - b.receivedAt)
  }
}
