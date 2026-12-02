# 周转餐杯归还与洗后权益

杯体、押金订单及清洗设施只接收合成观测。

## 现场资料

- inputs/site.json 是设备能力、场地图和现场登记资料，字段按所在设备的单位读。
- inputs/telemetry.json 是设备观测来件。receivedAt 是网关收件时间，device 标识发送端，type 标识消息，payload 内的 at、readingAt、observedAt、sampleAt 或区间起止是设备观测时间。时间从场景起点按秒计算，各资料使用同一时间轴。原样保留补报与重送。

追踪用刻码加发杯凭据，标签在退役后可被重新绑定。嵌套证据不足以承认每只杯分别进回收格，deposit 的 body/lease 记录独立实物。cart 的格号在同一封车内解释，washed 的 cells 指实际完成的格，清洗秒数按设备过程计。用户退押金根据实际归还及门店条件，低碳积分按真正合格的重新入库杯发放。

## 本地检查

使用 Node.js 22。读取工具会显示资料段、设备和来件数，可传入另一份包含两种 JSON 的目录。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

现有测试检查载荷读取、备用目录及坏记录提示。设备动作由本地合成数据和仿真定义。
