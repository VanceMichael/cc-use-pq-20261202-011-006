# 助企服务转介与核销台
企业已经从名录找到可能提供服务的机构时，办事台可以继续处理预约、服务验收和费用核销。机构资料、未签邀约、到场记载和已结费用分别可回查。仓库使用合成业务数据。
## 运行
要求 Node.js 20 或更新版本。使用锁文件准备依赖后，执行 `npm run build` 和 `npm start`。默认监听本机 3000 端口，`PORT` 可指定端口，`JOURNAL_PATH` 可指定本地数据目录。用 `npm test` 运行测试，用 `npm run demo` 发起一套独立的预约与核销流程（老式整单后付），用 `npm run demo:plan` 演示含可抵扣启动款与分批次进度款的付款约定流程；演示均使用临时目录。
服务用于可信本机办事端。业务调用需要 `X-Desk-Role` 和 `X-Desk-Actor`，由可信调用端提供。角色包括 desk、provider、enterprise 和 finance。生产环境接入外部身份系统时应由可信网关提供经过认证的身份。POST 使用 JSON 并提供 `Idempotency-Key`。同一办理人用原编号重试同一办理会收到原结果；已用编号携带不同操作或请求数据时返回冲突。业务错误包含 `error` 和 `message`。金额以分为单位，时间为 UTC ISO 8601，时段使用左闭右开区间。
## 办理流程
- 办事员通过 `/providers` 登记服务方及资质，可通过资质替换、暂停和恢复入口维护名录。未确认邀约失去匹配资格时释放名额，原有正式预约保留签约依据。机构在 `/slots` 公布可受理时段，容量调整保护有效占位和正式确认。
- 企业或办事员通过 `/referrals` 提交请求。企业可以查看候选，机构也能查询自己能够承接的线索。机构以带有效期的报价占位，企业确认时冻结时段、报价与资质依据，按服务开始时间查找受益地区的年度资金，释放同单其他邀约。
- 机构在约定时段登记出席，依次报告启动、评估、交接事项。企业接受或退回各次材料；已退回材料可换新编号补齐。已出席服务提前终止时先处理待验收材料。未出席或无已验收事项的终止会释放整笔额度。
- 事项全部验收或提前终止后，机构可按已经接受的证据申请费用。财务审核落款时根据实付额核销并释放余额，付款回单全局唯一。用 `/payments/{receipt}` 复核付款详情，`/funds/{id}/reconcile` 回读计划对账。
- 需要先付可抵扣启动款的项目，企业须先明确确认一份付款约定：约定单回读总报价、可付启动款和三个阶段各自的累计领取额（`schedule[].cumulative`）。启动款经财务审核并登记回单后占用已承诺资金，并按阶段顺序在已验收事项中逐步抵扣；机构随后可分多次提交进度款，进度款只能关联企业已验收、尚未被启动款抵扣或已通过批次支付的凭证。两笔请款若共享验收证据，或金额争夺同一可付余额，先过审的批次锁定凭证与额度，后一笔在审核时收到 `evidence_overlap` 或 `claim_balance_occupied`，不可能同时过审。请款被退回后约定与验收仍然有效，机构可用新编号按当前余款重报。启动款为 0 的约定就是企业只认全额后付的老式约定，原有 `/referrals/{id}/invoices` 整单请款与单张回单流程保持不变。
- 项目提前结束时，若已验收挣得低于已付启动款，付款视图与 `/operations/pending` 的 `recoveryWaiting` 会给出未收回金额；关闭转介不会把仍在承诺中的资金释放为可再分配额度。财务登记收回（可分批）后，再调用结清入口释放剩余承诺并按实际验收与实付结清。企业、机构、财务均可经 `/referrals/{id}/payment-plan`（及 `/payment-agreement`、`/payment-terms`、`/payment` 别名）回读进度款、抵扣、已付款与仍可申请余额；`/payment-claims` 与 `/payment-plans` 提供财务/办事员和各角色的列表回读。分期回单（索引 `{referralId}/claim/{claimId}`）与旧整单回单（索引 `{referralId}/{invoiceId}`）都能经 `/payments/{receipt}` 对上原来的整单记录、报价与验收事项。
- `/operations/pending` 提供待确认、缺席、待验收、逾期和待审核事项。`/operations/outlook` 提供所查业务窗口中待转介的资质、时段、容量与资金障碍。`/operations/expire` 可落盘处理过期待确认邀约与结束服务窗口。`/operations/audit` 支持按事务序号翻页。

## 分期付款约定（启动款 + 阶段进度款）

约定依附于已确认邀约的转介单，金额单位均为分，全部写入同一事务日志并遵守 `Idempotency-Key` 重试规则。

- `POST /referrals/{id}/payment-plan/propose`（机构本人或办事员）：body `{ "startupAmount": 1000 }`，生成待企业确认的约定；`startupAmount` 取 0 即全额后付老式约定。邀约报价也可带可选 `startupAmount`，确认邀约后自动生成待确认约定。
- `POST /referrals/{id}/payment-plan/confirm`（企业本人或办事员）：body 可带 `startupAmount`；不带则沿用机构提出值。确认结果即约定单，含 `totalQuote`、`startupAmount` 与 `schedule: [{ stage, amount, cumulative }]`，`cumulative` 为到该阶段止的累计报价（1000 / 3000 / 6000）。等价入口：`/payment-agreement/confirm`、`/payment-terms/confirm`、`/agreement/confirm`，以及直接对 `/payment-plan`、`/payment-agreement`、`/payment-terms` 的 POST（企业调用即确认，机构/办事员调用即提出）。
- `GET /referrals/{id}/payment-plan`：企业（本单）、签约机构、财务、办事员均可按权限回读；返回约定、全部批次与收回记录，以及 `balance`（`earnedAmount` 已验收挣得、`startupPaidAmount` 已付启动款、`deductedStartup` 已抵扣、`progressPaidAmount` 已通过进度款、`progressFiledAmount` 待审占用、`progressClaimable` 当前可申报余额、`grossPaidAmount` 已付总额、`recoveredAmount` 已收回、`unrecoveredAmount`/`recoverableAmount` 未收回、`committedRemaining` 承诺剩余）。同一路径也有 `/payment-agreement`、`/payment-terms`、`/payment` 别名；`GET /payment-plans` 按角色列出可见约定。
- `POST /referrals/{id}/claims`（签约机构）：body `{ "id": "batch-1", "kind": "startup"|"progress", "amount": 1000, "evidence": ["intake-evidence"], "note": "..." }`。启动款批次金额必须等于约定 `startupAmount` 且不绑定凭证；进度款必须引用企业已验收的最新凭证，金额不得超过所引阶段报价合计。兼容路径：`/startup-claims`、`/progress-claims`、`/installments`、`/payment-claims`（类型也可用 `type` 及 `advance`/`installment` 等别名）。
- `POST /referrals/{id}/claims/{claimId}/review`（财务）：body `{ "decision": "approved"|"declined", "note": "...", "receipt": "回单编号" }`。通过必须带全局唯一回单；审核时再次裁决重叠证据（`evidence_overlap`）与余额占用（`claim_balance_occupied`），并把该笔部分付款记入资金流水（`spend`，以回单为流水键）与回单索引 `{referralId}/claim/{claimId}`。退回不登记回单，批次保留为 `declined`，不占用余额与凭证，机构可用新编号重报。兼容审核路径含 `/payment-claims/.../review`、`/startup-claims/.../review`、`/progress-claims/.../review`、`/installments/.../review`。
- `GET /payment-claims?status=filed&referral=r1`（财务/办事员）列出全部请款批次及金额、凭证、回单。`/operations/pending` 新增 `claimsWaiting`（待审批次）与 `recoveryWaiting`（提前结束后仍有未收回超付款的转介）。
- `POST /referrals/{id}/payment-plan/recoveries`（财务）：履约关闭后登记超付收回 `{ "id": "rec-1", "amount": 2000, "note": "...", "voucher": "收回凭证" }`，金额不得超过当前未收回额；资金记 `recovery` 流水并按净额回减实付。
- `POST /referrals/{id}/payment-plan/settle`（财务）：无待审批次且超付款已收回时结清约定，释放剩余承诺（`release` 流水），置约定、履约与转介为 settled；否则分别返回 `claims_pending` 或 `recovery_required`。整单按报价领足或提前结束且已验收部分领净时，最后一笔批次过审会自动结清。

对账不变量：资金流水满足 `reserve - release - spend = committed`，分期场景另以 `spend - recovery = paid` 对齐承诺记录的净实付；`/funds/{id}/reconcile` 对分期约定额外核对批次金额、收回、回单索引与结清状态，全部一致时 `balanced` 为 true。旧版整单请款（`/referrals/{id}/invoices` 及其审核）与旧回单读取保持原语义；一旦某单已确认分期约定，旧请款入口返回 `payment_plan_active`，避免两套口径并行。

## 数据持久化
每次成功办理在本地持久化一份带上次提交摘要的事务快照。目录文件需要支持原子硬链接和持久化校验。进程异常退出后的临时文件不作为已提交业务；重复办理按已持久化的请求编号回读。保留所有提交文件用于校验与审计，建议只用于小规模办事台。读取有损坏的历史会明确报错。
