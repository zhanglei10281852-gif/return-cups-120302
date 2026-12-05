# 周转餐杯归还与洗后权益

杯体、押金订单及清洗设施只接收合成观测。本项目把模拟终端、带格推车、清洗机和
用户端押金/低碳权益接到同一条事件时间轴上，完成门店发杯、跨店归还、分拣清洗、
洗后补库与差额发放的联调核定。

## 领域规则（实现口径）

1. **身份核证（`src/identity.mjs`）**
   - 杯体刻码 `body` 是物理杯的权威身份；新设备直接带刻码。
   - 标签 `label` 只是可复用凭据：旧杯 `retiredAt` 报废后标签释放，可绑定到新杯体，
     解析标签必须带观测时间，任一时刻标签只指向一只在役杯。
   - 光门称到重量不能认杯；嵌套读数里标签与杯体无法对位，只能判“待取证”，
     必须拆分后凭逐杯刻码/押金凭据核证。
2. **归还裁定（`src/adjudication.mjs`）**
   - 三类结果：`accepted` 实际归还、`pending` 待取证、`refused` 拒入。
   - 承认条件：实物出格（光门刻码、带刻码的押金凭据或封车清单）+ 租约押金凭据齐备，
     且嵌套杯已完成逐杯拆分。仅押金未到货或仅到货无押金都先挂待取证。
   - 超过 `program.reviewWindowS` 未补证判拒入；破裂/污染是持久状态标志，不推翻已成立的归还。
   - 封车清单按格解释，无任何凭据的杯拒绝封车。
3. **清洗线（`src/wash.mjs`）**
   - 接车逐格规划：破裂等问题格 `hold` 扣住、污染杯 `isolate` 占隔离位、其余 `accept`，
     问题格可扣住而不影响其他杯独立清洗。
   - 受杯型 `kinds`、保洁容量 `cleanSlots`、隔离位 `isolationSlots` 约束；
     可在取证窗口内按 `travelS` 转往有兼容隔离位的清洗点。
   - 洗程秒数低于 `minWashS` 不合格；已接手未洗与污染待检杯都不能用于下一批出杯。
4. **押金与权益（`src/money.mjs`）**
   - 服务台可在清洗线接手之前退押金；退款是否成立只看归还证据与门店规则，与清洗相互独立。
   - 低碳权益只按**清洗合格的真实可复用杯**确证，每杯 `washReward` 分且只发一次；
     破裂扣持杯、短洗杯不产生权益。
   - 管理端差额/遗失申请受 `lostCupLimitFen` 封顶，`outstandingMoney` 给出所有待处理金额。
5. **补库与调杯（`src/inventory.mjs`）**
   - 只有合格洗后杯进入可借库存，按门店 `promised/mustBy` 与餐峰 `requested` 请求分配，支持跨店。

## 目录结构

```
inspect-inputs.mjs        原始资料读取与来件格式校验（保持收件顺序、原样保留补报重送）
src/
  time.mjs                观测时间/区间提取（receivedAt 与 payload 内时间分离）
  identity.mjs            刻码/标签身份索引、报废复用、光门读数解读
  adjudication.mjs        归还裁定状态机、封车落格、取证窗口清扫
  wash.mjs                接车规划、线容量/转线、洗程秒数核定、在手队列
  money.mjs               押金退款、差额与遗失申请、低碳积分账
  inventory.mjs           洗后补库、餐峰请求分配、预订兑现
  engine.mjs             主引擎：按收件顺序消费事件并输出对账投影与查询
  simulator.mjs          合成仿真终端与五个分支场景
  case-store.mjs         管理端案卷 JSON 持久化与重放合并
  cli.mjs                命令行入口
test/                     node:test 测试套件（43 个用例）
```

## 本地检查

使用 Node.js 22：

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

## 命令行

```sh
node src/cli.mjs report       # 全量对账：裁定、清洗线、资金权益、可借杯、待处理金额、异常
node src/cli.mjs cups         # 杯台账与生命周期状态
node src/cli.mjs returns      # 归还裁定明细（含原因、格号、押金差额）
node src/cli.mjs money        # 退款、申请、低碳积分
node src/cli.mjs reusable     # 哪只杯重新可借（在途合格库存 + 到店补库）
node src/cli.mjs outstanding  # 还要处理的金额
node src/cli.mjs promises     # 餐峰预订兑现
node src/cli.mjs simulate all # 五个合成场景
```

所有查询命令末尾可传入另一份包含 `site.json` 与 `telemetry.json` 的目录。

### 管理端案卷（持久化重放）

动作写入 `cases/<资料目录名>.json`（已 gitignore），重放时与设备来件合并到同一时间轴：

```sh
# 以新杯及押金申请实际办理归还
node src/cli.mjs case return counter=R1 slot=k1 cupId=B9 body=b300 kind=short label=L9 depositFen=400 lease=E9 --at=220
# 分拣：释放隔离位 / 扣持
node src/cli.mjs case sort line=L1 body=b102 decision=release-isolation --at=230
# 洗后补库
node src/cli.mjs case restock body=c71 store=M1 cycle=W9 --at=212
# 差额发放 / 遗失申请（超限自动封顶）
node src/cli.mjs case claim id=C3 lease=D10 body=c82 kind=difference amountFen=400 --at=210
# 新杯登记、报废、标签复用
node src/cli.mjs case register cupId=B5 body=b200 kind=short label=L3 depositFen=400
node src/cli.mjs case retire cupId=B4
node src/cli.mjs case rebind label=L3 cupId=B5 body=b200
```

## 仿真场景

| 场景 | 覆盖分支 |
| --- | --- |
| `crossStore` | 跨店归还标记；未拆分嵌套杯窗口后拒入、不进封车不发权益 |
| `labelReuse` | 旧杯报废后标签绑定新杯体，读数按观测时间解析，不误认旧杯 |
| `transfer` | 污染杯占隔离位、不可出下一批；窗口内转往兼容清洗点的方案 |
| `shortWash` | 洗程秒数不足不确证权益、杯不可再借，押金仍独立成立 |
| `adminMoney` | 管理端新杯归还、洗后补库、差额发放与遗失申请封顶 |

## 给定资料的核定结论

- A7/c70：嵌套拆分后凭 D7 承认归还；126 秒的 400 分退款早于清洗线 142 秒接车，独立有效；
  破裂证据（观测时间 102 秒补报）使其在 L1 被扣在问题格，不参与 W9 洗程、不产生低碳权益。
- A8/c71、A10/c82：封车格 2、3 经 W9（143→175，32 秒达标）洗后合格，各确证 3 分低碳权益；
  c82 跨店补库到 M2 并兑现餐峰请求，c71 在合格库存待调配。
- D10 应退 400 分、D8 应退 500 分尚未退款，列入待处理金额；D7 已结清。
