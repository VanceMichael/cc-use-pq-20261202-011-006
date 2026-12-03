import { conflict, type Actor, type Instant } from '../rules.js';
import * as funding from '../delivery/funding.js';
import {
    addRecovery,
    assertClaimApprovable,
    assertPlanSettleable,
    buildSchedule,
    decideClaim,
    fileClaim,
    planBalance,
    claimReceiptKey,
    normalizeStartupAmount,
    shouldAutoSettle,
    type Claim,
    type ClaimInput,
    type ClaimStatus,
    type PaymentPlan,
    type RecoveryInput,
} from '../delivery/payment-plan.js';
import * as referrals from './case.js';
import type { State } from '../storage/journal.js';

export interface PaymentOverview {
    exists: boolean;
    [key: string]: unknown;
}

function requirePlan(state: State, referralId: string): PaymentPlan {
    return state.plans[referralId] ?? conflict('payment_plan_missing', '没有查到该转介单的付款约定，请先由企业确认付款约定');
}

function fundingView(record: funding.Encumbrance) {
    return {
        programId: record.programId,
        outcome: record.outcome,
        quote: record.quote,
        committed: record.committed,
        paid: record.paid,
        openedAt: record.openedAt,
        closedAt: record.closedAt,
    };
}

/** 面向查询的约定视图：保留约定原字段，并平铺余额别名，方便企业/机构/财务各自回读。 */
export function planView(plan: PaymentPlan, work?: State['work'][string]) {
    const balance = planBalance(plan, work);
    return {
        ...plan,
        quote: plan.totalQuote,
        startup: plan.startupAmount,
        schedule: plan.schedule.map(line => ({
            ...line,
            cumulativeAmount: line.cumulative,
            // 启动款按约定先行抵扣后，到本阶段为止还可累计申报的进度款
            progressCumulative: Math.max(0, line.cumulative - plan.startupAmount),
            // 启动款 + 进度款在本阶段验收后累计可领取的上限
            cumulativeReceivedCeiling: Math.max(plan.startupAmount, line.cumulative),
        })),
        balance,
        earnedAmount: balance.earnedAmount,
        startupPaidAmount: balance.startupPaidAmount,
        deductedStartup: balance.deductedStartup,
        deductedAmount: balance.deductedStartup,
        progressPaidAmount: balance.progressPaidAmount,
        progressFiledAmount: balance.progressFiledAmount,
        progressClaimable: balance.progressClaimable,
        claimable: balance.progressClaimable,
        remainingClaimable: balance.progressClaimable,
        grossPaidAmount: balance.grossPaidAmount,
        totalPaid: balance.grossPaidAmount,
        paid: balance.grossPaidAmount,
        recoveredAmount: balance.recoveredAmount,
        unrecoveredAmount: balance.unrecoveredAmount,
        recoverableAmount: balance.unrecoveredAmount,
        recoverable: balance.unrecoveredAmount,
        committedRemaining: balance.committedRemaining,
        pendingClaimCount: balance.pendingClaimCount,
    };
}

/** 任一角色查询某转介单的付款进度；没有约定时回读可确认的报价与阶段累计表。 */
export function paymentOverview(state: State, record: referrals.Case): PaymentOverview {
    const enc = state.ledger.encumbrances[record.id];
    const plan = state.plans[record.id];
    if (!plan) {
        const offer = record.acceptedOffer
            ? record.offers.find(item => item.id === record.acceptedOffer)
            : undefined;
        return {
            exists: false,
            referralId: record.id,
            status: record.status,
            totalQuote: offer?.quote ?? null,
            quote: offer?.quote ?? null,
            startupAmount: null,
            startup: null,
            schedule: offer ? buildSchedule(offer.scope) : [],
            claims: [],
            recoveries: [],
            balance: null,
            funding: enc ? fundingView(enc) : null,
        };
    }
    const delivery = state.work[record.id];
    return {
        ...planView(plan, delivery),
        exists: true,
        referralStatus: record.status,
        funding: enc ? fundingView(enc) : null,
    };
}

export function proposePlan(
    state: State,
    record: referrals.Case,
    startupAmount: number,
    now: Instant,
    actor: Actor,
): PaymentPlan {
    const offer = referrals.signedOffer(record);
    const startup = normalizeStartupAmount(startupAmount, offer.quote);
    const existing = state.plans[record.id];
    if (existing) {
        if (existing.status === 'settled') {
            conflict('payment_plan_settled', '付款约定已结清，不能再提出新约定');
        }
        if (existing.status === 'confirmed') {
            conflict('payment_plan_confirmed', '付款约定已经企业确认，不能修改启动款；如需变更请按退回重报处理');
        }
        existing.startupAmount = startup;
        existing.mode = startup === 0 ? 'final' : 'installment';
        existing.schedule = buildSchedule(state.work[record.id]?.stages ?? offer.scope);
        existing.version += 1;
        return existing;
    }
    const plan: PaymentPlan = {
        referralId: record.id,
        mode: startup === 0 ? 'final' : 'installment',
        totalQuote: offer.quote,
        startupAmount: startup,
        schedule: buildSchedule(state.work[record.id]?.stages ?? offer.scope),
        status: 'proposed',
        version: 1,
        proposedAt: now,
        proposedBy: actor.id,
        claims: [],
        recoveries: [],
    };
    state.plans[record.id] = plan;
    return plan;
}

export function confirmPlan(
    state: State,
    record: referrals.Case,
    startupAmount: number | undefined,
    now: Instant,
    actor: Actor,
): PaymentPlan {
    if (record.status === 'settled') {
        conflict('referral_settled', '该转介单已经结清，不能确认付款约定');
    }
    const delivery = state.work[record.id];
    if (delivery?.invoices.some(invoice => invoice.status === 'filed')) {
        conflict('invoice_pending', '本单已有待审核的整单请款，请先审核或退回后再确认分期付款约定');
    }
    const offer = referrals.signedOffer(record);
    let plan = state.plans[record.id];
    if (!plan) {
        const startup = normalizeStartupAmount(startupAmount ?? 0, offer.quote);
        plan = {
            referralId: record.id,
            mode: startup === 0 ? 'final' : 'installment',
            totalQuote: offer.quote,
            startupAmount: startup,
            schedule: buildSchedule(delivery?.stages ?? offer.scope),
            status: 'confirmed',
            version: 1,
            proposedAt: now,
            proposedBy: actor.id,
            confirmedAt: now,
            confirmedBy: actor.id,
            claims: [],
            recoveries: [],
        };
        state.plans[record.id] = plan;
        return plan;
    }
    if (plan.status === 'settled') {
        conflict('payment_plan_settled', '付款约定已经结清');
    }
    if (plan.status === 'confirmed') {
        if (startupAmount !== undefined && startupAmount !== plan.startupAmount) {
            conflict('payment_plan_confirmed', '付款约定已经企业确认，启动款与累计金额不能重复确认不一致的内容');
        }
        return plan;
    }
    if (startupAmount !== undefined) {
        plan.startupAmount = normalizeStartupAmount(startupAmount, plan.totalQuote);
    }
    plan.mode = plan.startupAmount === 0 ? 'final' : 'installment';
    plan.schedule = buildSchedule(delivery?.stages ?? offer.scope);
    plan.status = 'confirmed';
    plan.confirmedAt = now;
    plan.confirmedBy = actor.id;
    plan.version += 1;
    return plan;
}

export function filePlanClaim(state: State, record: referrals.Case, input: ClaimInput, now: Instant): Claim {
    const plan = requirePlan(state, record.id);
    return fileClaim(plan, state.work[record.id], input, now);
}

function finalizePlan(state: State, record: referrals.Case, plan: PaymentPlan, now: Instant, note: string): PaymentPlan {
    const delivery = state.work[record.id];
    assertPlanSettleable(plan, delivery);
    const enc = state.ledger.encumbrances[record.id];
    if (enc && enc.outcome === 'reserved') {
        funding.releaseRemaining(state.ledger, record.id, now, note);
    }
    plan.status = 'settled';
    plan.settledAt = now;
    plan.settleNote = note;
    if (delivery) {
        delivery.status = 'settled';
        delivery.closedAt ??= now;
    }
    referrals.settleCase(record, now);
    return plan;
}

export function reviewPlanClaim(
    state: State,
    record: referrals.Case,
    claimId: string,
    decision: 'approved' | 'declined',
    note: string,
    receipt: string | undefined,
    actor: Actor,
    now: Instant,
): Claim {
    const plan = requirePlan(state, record.id);
    const delivery = state.work[record.id];
    const pending = plan.claims.find(claim => claim.id === claimId);
    if (!pending || pending.status !== 'filed') {
        // decideClaim 会以 claim_not_pending 抛出；这里保持与旧请款审核一致的错误口径
        return decideClaim(plan, claimId, decision, note, receipt, actor.id, now);
    }
    if (decision === 'approved' && receipt && state.receipts[receipt]) {
        conflict('receipt_used', '该付款回单已用于另一笔结算');
    }
    if (decision === 'approved') {
        assertClaimApprovable(plan, delivery, pending);
    }
    const claim = decideClaim(plan, claimId, decision, note, receipt, actor.id, now);
    if (decision === 'approved' && claim.receipt) {
        const label = claim.kind === 'startup' ? '启动款' : '进度款';
        funding.payPartial(state.ledger, record.id, claim.amount, now, claim.receipt, label);
        state.receipts[claim.receipt] = claimReceiptKey(record.id, claim.id);
        if (shouldAutoSettle(plan, delivery)) {
            finalizePlan(state, record, plan, now, '请款批次审核通过，约定内款项已按验收结清');
        }
    }
    return claim;
}

export function recordPlanRecovery(
    state: State,
    record: referrals.Case,
    input: Omit<RecoveryInput, 'recordedBy'>,
    actor: Actor,
    now: Instant,
) {
    const plan = requirePlan(state, record.id);
    const delivery = state.work[record.id];
    if (!delivery || delivery.status !== 'closed') {
        conflict('recovery_not_closed', '只有提前结束并关闭履约后，才能登记启动款超付收回');
    }
    const recovery = addRecovery(plan, delivery, { ...input, recordedBy: actor.id }, now);
    funding.postRecovery(
        state.ledger,
        record.id,
        recovery.amount,
        now,
        recovery.id,
        `提前结束收回超付启动款 ${recovery.id}`,
    );
    // 收回只调整实付净额；剩余承诺的释放与约定结清由财务随后调用 settle 完成，
    // 对应“收回款项后，剩余承诺和实付款才能按实际情况结清”。
    return recovery;
}

export function settlePlanFlow(state: State, record: referrals.Case, note: string, now: Instant): PaymentPlan {
    const plan = requirePlan(state, record.id);
    return finalizePlan(state, record, plan, now, note || '财务按实际验收与付款结清付款约定');
}

export function activeConfirmedPlan(state: State, referralId: string): PaymentPlan | undefined {
    const plan = state.plans[referralId];
    return plan && plan.status === 'confirmed' ? plan : undefined;
}

export interface ClaimListFilter {
    status?: ClaimStatus;
    referralId?: string;
}

export function listPaymentClaims(state: State, filter: ClaimListFilter = {}) {
    return Object.values(state.plans)
        .filter(plan => !filter.referralId || plan.referralId === filter.referralId)
        .flatMap(plan => plan.claims
            .filter(claim => !filter.status || claim.status === filter.status)
            .map(claim => {
                const record = state.cases[plan.referralId];
                const offer = record?.acceptedOffer
                    ? record.offers.find(item => item.id === record.acceptedOffer)
                    : undefined;
                const enc = state.ledger.encumbrances[plan.referralId];
                return {
                    referralId: plan.referralId,
                    id: claim.id,
                    claimId: claim.id,
                    kind: claim.kind,
                    amount: claim.amount,
                    evidence: claim.evidence,
                    note: claim.note,
                    status: claim.status,
                    filedAt: claim.filedAt,
                    decidedAt: claim.decidedAt,
                    decisionNote: claim.decisionNote,
                    receipt: claim.receipt,
                    startupAmount: plan.startupAmount,
                    totalQuote: plan.totalQuote,
                    enterpriseId: record?.enterpriseId,
                    providerId: offer?.providerId,
                    programId: enc?.programId,
                };
            }))
        .sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.referralId.localeCompare(b.referralId) || a.id.localeCompare(b.id));
}

export function listPaymentPlans(state: State, actor: Actor) {
    return Object.values(state.plans)
        .filter(plan => {
            if (actor.role === 'desk' || actor.role === 'finance') {
                return true;
            }
            const record = state.cases[plan.referralId];
            if (!record) {
                return false;
            }
            if (actor.role === 'enterprise') {
                return record.enterpriseId === actor.id;
            }
            return record.offers.some(offer => offer.providerId === actor.id);
        })
        .map(plan => planView(plan, state.work[plan.referralId]))
        .sort((a, b) => a.referralId.localeCompare(b.referralId));
}
