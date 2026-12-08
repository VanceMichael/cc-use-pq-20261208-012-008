# 柑橘装柜交接台

用于离线核对仓库分选、装箱和装柜设备送来的二进制交接包。分选机登记可供应的筐，装箱机逐筐扣减果数与重量，装柜机按箱序占用货物。经办人核对封签、装柜包摘要和申报时间后签放，接收方可离线解码回执，逐箱核对来源。所有内置样本和规则都是合成示例。

## 运行

使用 Node.js 22.15 或本系列更新版本。按锁文件预装开发依赖后执行：

    npm test
    npm run build
    npm run demo
    npm start

服务只监听 127.0.0.1，默认端口 4176。可以设置 `PORT` 和独立的 `CITRUS_QUAY_DB` 文件路径。业务数据使用随 Node.js 提供的 SQLite。外部网络无需可用。

## 数据交接

- `POST /shipments` 接收 JSON 出口批次、设备角色和办理窗口。
- `POST /packets/inspect` 检查二进制格式。 `POST /packets` 核验并记账，两者接收 `application/octet-stream`。
- `GET /shipments/{shipment}` 查询库存与装柜状态。其下 `bins`、`cartons`、`packets` 和 `loads` 支持用 `after`、`limit` 分页。
- `POST /shipments/{shipment}/loads/{load}/cancel` 撤销未签放装柜。 `POST /shipments/{shipment}/loads/{load}/release` 签放，额外提交经办人编号。
- `GET /shipments/{shipment}/loads/{load}/receipt` 下载二进制回执。 `POST /receipts/verify` 解码和核验回执内容及内部一致性。
- 分舱运输柜（CQP1 包类型 `cabinet`，kind=4）一个物理柜对应一条装柜台账、一个柜号和一枚封签；包内按舱帧（tag 19）与货位帧（tag 18）组织独立舱位。整柜总重 `grams` 是封签对应的柜内总重约束，各舱重量之和在首柜建档时核对。单个舱位的内层记录失配或业务证据不足只把该舱置为 `broken`/`waiting` 并保留原因码，不拖掉其他已核实舱位：
  - `GET /shipments/{shipment}/loads/{load}` 的 `compartments` 列出每舱状态（`staged`/`released`/`waiting`/`broken`）、申报重量与原因码；`GET /shipments/{shipment}/loads/{load}/compartments` 与 `GET /shipments/{shipment}/compartments` 提供舱位查询，`GET .../compartments/{compartment}` 看单舱明细。
  - `POST /shipments/{shipment}/loads/{load}/compartments/{compartment}/release` 凭本柜封签和柜包/该舱入账摘要签放单舱，请求体与整柜签放相同（`digest`、`seal`、`operator`、`at`）。同一舱同经办人同时刻重放返回 `duplicate` 原回执，更换经办人或时刻返回 `RELEASE_CONFLICT`；未核实舱返回 `COMPARTMENT_NOT_READY`。
  - `GET .../compartments/{compartment}/receipt` 下载分舱回执（CQR1 kind=2）。回执的 `scopes` 同时列明已签放（`released`，附逐箱来源摘要）和仍未签放（`pending`，含申报重量与原因码）的全部舱位，`grams/releasedGrams/pendingGrams` 与各舱重量内部对账；`POST /receipts/verify` 同样可核验。柜级 `GET .../loads/{load}/receipt` 在没有整柜回执时回退到该柜最近一次分舱回执。
  - 后舱补齐使用**新包号**的分舱补投包（manifest 带 `refLoad` 指向原柜包号，沿用同一柜号、封签和相同箱号）合并进同一物理柜，不新增柜台账、不重用封签；已占用箱号重复出现返回 `CARTON_CLAIMED`/`COMPARTMENT_SCOPE_*`，合并后舱重超过本柜登记总重返回 `CABINET_CAPACITY`，整柜申报越过批次 `maxGrams` 返回 `CABINET_OVERWEIGHT`，封签跨柜复用返回 `SEAL_USED`。
  - `GET /shipments/{shipment}/attempts?after=&limit=` 返回交接尝试台账（`packet_attempts`），逐条记录 `accepted`/`duplicate`/`partial`/`rejected` 与可区分的业务或线路错误码（如 `FIELD_TRAILING_BYTES`、`COMPARTMENT_LENGTH_MISMATCH`、`PACKET_DIGEST`、`CABINET_OVERWEIGHT`）。失败事务不写入库存，但尝试记录独立提交、重启后仍可查询。

同包号已确认的同字节重投返回原接收结果。内容冲突、未报前序或无效状态用业务错误区分，失败事务不侦测为已入账。单份二进制输入最多 512 KiB，内层记录和记录数也各有预算。设备包标记为 CQP1，放行回执标记为 CQR1。校验和与摘要用于运输完整性检查；经办人及设备角色来自交接台的登记数据。

## 分舱柜演练

`npm run demo:cabinet` 用合成数据走完整条叙事：第二舱内层字节长度失配被隔离、首舱凭本柜封签先行签放并取得含全部舱位范围的回执、同请求重放幂等、后舱以相同箱号补投后签放全柜，以及超重、封签复用和坏字节在尝试台账中可查询、可区分。
