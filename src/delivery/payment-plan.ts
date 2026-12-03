import { cap, conflict, keyFor, type Instant } from '../rules.js';
import { latestAttempt, stageNames, type StageName, type Work } from './work.js';

/**
 * 分期付款约定（付款约定）。
 *
 * 一笔转介单在企业明确确认后形成一份约定：
 * - totalQuote：总报价，与已确认邀约的报价（资金承诺额度）一致；
 * - startupAmount：可付的启动款（可抵扣预付款），为 0 时就是企业只认全额后付的老式约定；
 * - schedule：三个阶段的报价与“各阶段可累计领取”的累计金额。
 *
 * 资金口径：
 * - 启动款经财务审核并登记回单后才实际付出，按已验收事项的阶段顺序逐步抵扣；
 * - 进度款只能申报“已验收、尚未被启动款抵扣、也未被已通过批次支付”的部分；
 * - 待审批次会占用可申请余额；两笔相互冲突的请款不可能同时通过审核。
 * - 提前结束且验收挣得低于已付启动款时，差额是未收回款，收回后才能结清承诺。
 */

export type PlanMode = 'installment' | 'final';
export type PlanStatus = 'proposed' | 'confirmed' | 'settled';
export type ClaimKind = 'startup' | 'progress';
export type ClaimStatus = 'filed' | 'approved' | 'declined';

export interface ScheduleLine {
    stage: StageName;
    amount: number;
    /** 到本阶段为止的阶段报价累计，即该阶段验收后可累计领取的验收金额 */
    cumulative: number;
}

export interface Claim {
    id: string;
    kind: ClaimKind;
    amount: number;
    /** 进度款关联的企业已验收凭证编号；启动款为空数组 */
    evidence: string[];
    note: string;
    filedAt: Instant;
    status: ClaimStatus;
    decidedAt?: Instant;
    decisionNote?: string;
    receipt?: string;
    reviewedBy?: string;
}

export interface Recovery {
    id: string;
    amount: number;
    note: string;
    at: Instant;
    voucher?: string;
    recordedBy?: string;
}

export interface PaymentPlan {
    referralId: string;
    mode: PlanMode;
    totalQuote: number;
    startupAmount: number;
    schedule: ScheduleLine[];
    status: PlanStatus;
    version: number;
    proposedAt: Instant;
    proposedBy: string;
    confirmedAt?: Instant;
    confirmedBy?: string;
    claims: Claim[];
    recoveries: Recovery[];
    settledAt?: Instant;
    settleNote?: string;
}

export interface AcceptedItem {
    stage: StageName;
    order: number;
    evidence: string;
    amount: number;
}

export interface PlanBalance {
    /** 总报价 */
    totalQuote: number;
    /** 约定启动款（含尚未支付的） */
    startupAmount: number;
    /** 已验收事项挣得的金额合计 E */
    earnedAmount: number;
    /** 已通过的启动款金额 S */
    startupPaidAmount: number;
    /** 待审启动款占用金额 */
    startupFiledAmount: number;
    /** 已被启动款抵扣的金额 D = min(S, E)（按阶段顺序分摊） */
    deductedStartup: number;
    /** 已通过进度款金额 P */
    progressPaidAmount: number;
    /** 待审进度款占用金额 O */
    progressFiledAmount: number;
    /** 已付总额 G = S + P（含启动款） */
    grossPaidAmount: number;
    /** 已登记收回的超付款 R */
    recoveredAmount: number;
    /** 净实付 G - R */
    netPaidAmount: number;
    /** 新进度款当前可申报余额 = max(0, E - D - P - O) */
    progressClaimable: number;
    /** 承诺侧尚未被已通过请款占用的额度 Q - G */
    committedRemaining: number;
    /** 提前结束时仍未收回的超付金额 max(0, G - E - R) */
    unrecoveredAmount: number;
    /** unrecoveredAmount 的别名，便于各角色视图按业务用词回读 */
    recoverableAmount: number;
    recoverable: number;
    /** progressClaimable 的别名 */
    claimable: number;
    /** 是否还有待审核请款 */
    pendingClaimCount: number;
    /** 约定是否已结清 */
    settled: boolean;
}

export function claimReceiptKey(referralId: string, claimId: string): string {
    return keyFor(referralId, 'claim', claimId);
}

export function buildSchedule(lines: readonly { stage: StageName; amount: number }[]): ScheduleLine[] {
    const byStage = new Map(lines.map(line => [line.stage, line.amount]));
    let cumulative = 0;
    return stageNames.map(stage => {
        const amount = byStage.get(stage);
        if (amount === undefined) {
            cap('scope_stage_order', '报价应依次包含启动、评估和交接三个阶段');
        }
        cumulative += amount;
        return { stage, amount, cumulative };
    });
}

export function acceptedItems(work: Work | undefined): AcceptedItem[] {
    if (!work) {
        return [];
    }
    return work.stages
        .map((stage, order) => {
            const attempt = latestAttempt(stage);
            return {
                stage: stage.stage,
                order,
                evidence: attempt?.evidence,
                decision: attempt?.decision,
                amount: stage.amount,
            };
        })
        .filter((item): item is AcceptedItem & { decision: 'accepted' } =>
            item.decision === 'accepted' && typeof item.evidence === 'string')
        .map(({ stage, order, evidence, amount }) => ({ stage, order, evidence, amount }))
        .sort((a, b) => a.order - b.order);
}

function sumAmounts(values: number[]): number {
    return values.reduce((total, value) => total + value, 0);
}

/**
 * 计算约定当前的资金与可申请余额。
 * excludeClaimId 用于审核某一笔待审请款时把它自身的占用排除，
 * 从而按“其他批次 + 已通过款项”判断它能否过审。
 */
export function planBalance(plan: PaymentPlan, work?: Work, excludeClaimId?: string): PlanBalance {
    const items = acceptedItems(work);
    const earnedAmount = sumAmounts(items.map(item => item.amount));

    const liveClaims = plan.claims.filter(claim => claim.id !== excludeClaimId);
    const approved = liveClaims.filter(claim => claim.status === 'approved');
    const filed = liveClaims.filter(claim => claim.status === 'filed');

    const startupPaidAmount = sumAmounts(approved.filter(c => c.kind === 'startup').map(c => c.amount));
    const startupFiledAmount = sumAmounts(filed.filter(c => c.kind === 'startup').map(c => c.amount));
    const progressPaidAmount = sumAmounts(approved.filter(c => c.kind === 'progress').map(c => c.amount));
    const progressFiledAmount = sumAmounts(filed.filter(c => c.kind === 'progress').map(c => c.amount));

    // 启动款按阶段顺序在已验收事项中逐步抵扣。
    let offsetLeft = startupPaidAmount;
    for (const item of items) {
        const offset = Math.min(offsetLeft, item.amount);
        offsetLeft -= offset;
    }
    const deductedStartup = startupPaidAmount - offsetLeft;

    const grossPaidAmount = startupPaidAmount + progressPaidAmount;
    const recoveredAmount = sumAmounts(plan.recoveries.map(recovery => recovery.amount));
    const progressClaimable = Math.max(
        0,
        earnedAmount - deductedStartup - progressPaidAmount - progressFiledAmount,
    );
    const unrecoveredAmount = Math.max(0, grossPaidAmount - earnedAmount - recoveredAmount);

    return {
        totalQuote: plan.totalQuote,
        startupAmount: plan.startupAmount,
        earnedAmount,
        startupPaidAmount,
        startupFiledAmount,
        deductedStartup,
        progressPaidAmount,
        progressFiledAmount,
        grossPaidAmount,
        recoveredAmount,
        netPaidAmount: grossPaidAmount - recoveredAmount,
        progressClaimable,
        claimable: progressClaimable,
        committedRemaining: Math.max(0, plan.totalQuote - grossPaidAmount),
        unrecoveredAmount,
        recoverableAmount: unrecoveredAmount,
        recoverable: unrecoveredAmount,
        pendingClaimCount: plan.claims.filter(claim => claim.status === 'filed').length,
        settled: plan.status === 'settled',
    };
}

export function normalizeStartupAmount(value: number, quote: number): number {
    if (!Number.isSafeInteger(value) || value < 0 || value > quote) {
        cap('startup_amount', `启动款须为 0 到总报价 ${quote} 分之间的整数`);
    }
    return value;
}

export interface ClaimInput {
    id: string;
    kind: ClaimKind;
    amount: number;
    evidence: string[];
    note: string;
}

/**
 * 登记一笔请款批次。提交阶段只做结构性校验和“已付款凭证不得再次申报”的硬约束；
 * 批次之间的重叠证据与余额占用在审核过审时按当前状态再次裁决，
 * 保证多批次可以先后提交，但冲突批次不可能同时过审。
 */
export function fileClaim(plan: PaymentPlan, work: Work | undefined, input: ClaimInput, now: Instant): Claim {
    if (plan.status !== 'confirmed') {
        conflict('payment_plan_not_confirmed', '付款约定尚未经企业明确确认，不能提交请款');
    }
    if (plan.claims.some(claim => claim.id === input.id)) {
        conflict('claim_exists', '请款批次编号已在本约定中使用');
    }
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0 || input.amount > plan.totalQuote) {
        cap('claim_amount', '请款金额须为正整数且不超过总报价');
    }

    const items = acceptedItems(work);
    const byEvidence = new Map(items.map(item => [item.evidence, item]));

    if (input.kind === 'startup') {
        if (plan.startupAmount <= 0) {
            cap('startup_not_agreed', '本约定为全额后付的老式约定，没有可付启动款');
        }
        if (plan.claims.some(claim => claim.kind === 'startup' && claim.status !== 'declined')) {
            conflict('startup_claim_exists', '启动款已有待审核或已通过的批次，不能重复请款');
        }
        if (input.amount !== plan.startupAmount) {
            cap('startup_amount', `启动款请款金额须与企业确认的 ${plan.startupAmount} 分一致`);
        }
        if (input.evidence.length !== 0) {
            cap('startup_evidence', '启动款是约定预付款，不绑定阶段验收凭证');
        }
    } else {
        if (input.evidence.length === 0) {
            cap('claim_evidence', '进度款须关联至少一份已验收凭证');
        }
        if (new Set(input.evidence).size !== input.evidence.length) {
            cap('claim_evidence', '同一批次内的验收凭证不可重复');
        }
        const referenced: AcceptedItem[] = [];
        for (const evidence of input.evidence) {
            const item = byEvidence.get(evidence);
            if (!item) {
                cap('claim_evidence_unaccepted', '所引用的凭证尚未经企业验收，或已被退回后的新凭证替换');
            }
            referenced.push(item);
        }
        const evidenceValue = sumAmounts(referenced.map(item => item.amount));
        if (input.amount > evidenceValue) {
            cap('claim_amount_evidence', '进度款金额不能超过所关联验收事项的阶段报价合计');
        }
        const paidEvidence = new Set(
            plan.claims
                .filter(claim => claim.status === 'approved' && claim.kind === 'progress')
                .flatMap(claim => claim.evidence),
        );
        const reused = input.evidence.find(evidence => paidEvidence.has(evidence));
        if (reused) {
            conflict('evidence_already_paid', '该验收材料已在已通过的批次中付款，不能重复申报');
        }
    }

    const claim: Claim = {
        id: input.id,
        kind: input.kind,
        amount: input.amount,
        evidence: input.evidence,
        note: input.note,
        filedAt: now,
        status: 'filed',
    };
    plan.claims.push(claim);
    return claim;
}

/**
 * 审核前的冲突裁决：只有当前待审的这笔 claim 试图过审时调用。
 * - 与任何已通过批次共享凭证 → 证据重复报销，拒绝；
 * - 金额超过按“其他批次现状”算出的可申请余额 → 被待审/已通过款项占用，拒绝；
 * - 启动款还须落在承诺剩余额度内。
 * 先过审的批次锁定金额与凭证，后到的冲突批次必然被拒，因此双方不能同时过审。
 */
export function assertClaimApprovable(
    plan: PaymentPlan,
    work: Work | undefined,
    claim: Claim,
): void {
    if (plan.status !== 'confirmed') {
        conflict('payment_plan_not_confirmed', '付款约定已结清或未确认，不能审核请款');
    }
    const items = acceptedItems(work);
    const earnedAmount = sumAmounts(items.map(item => item.amount));
    const approved = plan.claims.filter(item => item.status === 'approved');
    const startupPaid = sumAmounts(approved.filter(item => item.kind === 'startup').map(item => item.amount));
    const progressPaid = sumAmounts(approved.filter(item => item.kind === 'progress').map(item => item.amount));

    // 启动款按阶段顺序在已验收事项中逐步抵扣（只认已实际支付的启动款）。
    let offsetLeft = startupPaid;
    for (const item of items) {
        offsetLeft -= Math.min(offsetLeft, item.amount);
    }
    const deductedStartup = startupPaid - offsetLeft;
    const progressCap = Math.max(0, earnedAmount - deductedStartup - progressPaid);
    const committedCap = Math.max(0, plan.totalQuote - (startupPaid + progressPaid));

    const otherApproved = approved.filter(item => item.id !== claim.id);
    if (claim.kind === 'progress') {
        for (const other of otherApproved) {
            const overlap = claim.evidence.find(evidence => other.evidence.includes(evidence));
            if (overlap) {
                conflict('evidence_overlap', `验收凭证 ${overlap} 已由批次 ${other.id} 结算，重叠证据不能重复过审`);
            }
        }
        if (claim.amount > progressCap) {
            conflict(
                'claim_balance_occupied',
                `可申报余额不足：本笔 ${claim.amount} 分，过审后当前可申请额度仅 ${progressCap} 分，其余已被验收抵扣或已通过批次占用`,
            );
        }
    } else {
        if (otherApproved.some(item => item.kind === 'startup')) {
            conflict('startup_claim_exists', '启动款已经支付，不能再次过审');
        }
        if (claim.amount > committedCap) {
            conflict('claim_balance_occupied', '启动款超出承诺剩余额度，可能已被其他款项占用');
        }
    }
}

export function decideClaim(
    plan: PaymentPlan,
    id: string,
    decision: 'approved' | 'declined',
    note: string,
    receipt: string | undefined,
    reviewer: string,
    now: Instant,
): Claim {
    const claim = plan.claims.find(item => item.id === id);
    if (!claim || claim.status !== 'filed') {
        conflict('claim_not_pending', '没有该笔待审核的请款批次');
    }
    if (decision === 'approved' && !receipt) {
        cap('claim_receipt', '通过审核时需要付款回单编号');
    }
    if (decision === 'declined' && receipt) {
        cap('unexpected_receipt', '退回请款不登记付款回单');
    }
    claim.status = decision;
    claim.decidedAt = now;
    claim.decisionNote = note;
    claim.reviewedBy = reviewer;
    if (decision === 'approved' && receipt) {
        claim.receipt = receipt;
    }
    return claim;
}

export interface RecoveryInput {
    id: string;
    amount: number;
    note: string;
    voucher?: string;
    recordedBy: string;
}

/** 登记一笔超付收回；返回应收回的上限，供调用方校验金额。 */
export function recoverableNow(plan: PaymentPlan, work: Work | undefined): number {
    return planBalance(plan, work).unrecoveredAmount;
}

export function addRecovery(plan: PaymentPlan, work: Work | undefined, input: RecoveryInput, now: Instant): Recovery {
    if (plan.status === 'settled') {
        conflict('payment_plan_settled', '付款约定已结清，不能再登记收回');
    }
    if (plan.recoveries.some(item => item.id === input.id)) {
        conflict('recovery_exists', '收回记录编号已使用');
    }
    const outstanding = recoverableNow(plan, work);
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0 || input.amount > outstanding) {
        cap('recovery_amount', `收回金额须为正整数且不超过未收回的 ${outstanding} 分`);
    }
    const recovery: Recovery = {
        id: input.id,
        amount: input.amount,
        note: input.note,
        at: now,
        voucher: input.voucher,
        recordedBy: input.recordedBy,
    };
    plan.recoveries.push(recovery);
    return recovery;
}

/** 结清前的统一校验：没有待审批次、超付款已收回。 */
export function assertPlanSettleable(plan: PaymentPlan, work: Work | undefined): void {
    if (plan.status === 'settled') {
        conflict('payment_plan_settled', '付款约定已经结清');
    }
    if (plan.claims.some(claim => claim.status === 'filed')) {
        conflict('claims_pending', '仍有待审核的请款批次，审核完毕后才能结清约定');
    }
    const balance = planBalance(plan, work);
    if (balance.unrecoveredAmount > 0) {
        conflict('recovery_required', `仍有 ${balance.unrecoveredAmount} 分超付启动款未收回，收回后才能结清`);
    }
}

/**
 * 审核通过后判断是否可以自动结清：
 * - 整单三阶段全部验收且可申报余额为 0（款项已按约定领完）；或
 * - 履约已关闭（提前结束）且已验收部分的可申报余额为 0、无超付。
 * 谈判少付等还有余额的情形留给财务显式结清，由结清动作释放剩余承诺。
 */
export function shouldAutoSettle(plan: PaymentPlan, work: Work | undefined): boolean {
    if (plan.status === 'settled') {
        return false;
    }
    if (plan.claims.some(claim => claim.status === 'filed')) {
        return false;
    }
    const balance = planBalance(plan, work);
    if (balance.unrecoveredAmount > 0 || balance.progressClaimable > 0) {
        return false;
    }
    const allStagesAccepted = work ? acceptedItems(work).length === stageNames.length : false;
    return allStagesAccepted || work?.status === 'closed';
}
