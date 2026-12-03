import { missing } from '../rules.js';
import type { State } from '../storage/journal.js';
import { reservedById } from './funding.js';
import { invoiceKey, latestAttempt, workById } from './work.js';
import { claimReceiptKey } from './payment-plan.js';
import { byCase, signedOffer } from '../referrals/case.js';
import { slotById } from '../appointments/calendar.js';

interface MilestoneView {
    stage: string;
    priceLimit: number;
    evidence: string;
    providedAt?: string;
    acceptedAt?: string;
}

function milestonesForEvidence(
    delivery: ReturnType<typeof workById>,
    evidenceSet: Set<string>,
): MilestoneView[] {
    return delivery.stages.flatMap(stage => {
        const latest = latestAttempt(stage);
        if (!latest || latest.decision !== 'accepted' || !evidenceSet.has(latest.evidence)) {
            return [];
        }
        return [{
            stage: stage.stage,
            priceLimit: stage.amount,
            evidence: latest.evidence,
            providedAt: latest.recordedAt,
            acceptedAt: latest.decidedAt,
        }];
    });
}

/**
 * 付款回单复核。
 * 旧回单索引形如 `{referralId}/{invoiceId}`，继续按原整单请款记录对账；
 * 分期回单索引形如 `{referralId}/claim/{claimId}`，按付款批次回读，
 * 两类回单都能对上同一张转介整单、报价与验收事项。
 */
export function paymentDetail(state: State, receipt: string) {
    const link = state.receipts[receipt] ?? missing('receipt_missing', '没有查到该付款回单');
    const parts = link.split('/');
    const caseId = parts[0]!;
    const record = byCase(state.cases, caseId);
    const delivery = workById(state.work, caseId);
    const settlement = reservedById(state.ledger, caseId);
    const offer = signedOffer(record);
    const slot = slotById(state.calendar, offer.slotId);

    if (parts[1] === 'claim') {
        const claimId = parts[2]!;
        const plan = state.plans[caseId];
        const claim = plan?.claims.find(item => item.id === claimId && item.status === 'approved' && item.receipt === receipt);
        if (!plan || !claim || state.receipts[receipt] !== claimReceiptKey(caseId, claimId)) {
            throw new Error('回单索引与实际付款批次不符');
        }
        const milestones = milestonesForEvidence(delivery, new Set(claim.evidence));
        if (milestones.length !== new Set(claim.evidence).size) {
            throw new Error('已核销事项与企业验收凭证不符');
        }
        const approvedClaims = plan.claims.filter(item => item.status === 'approved');
        const grossPaid = approvedClaims.reduce((sum, item) => sum + item.amount, 0);
        const recovered = plan.recoveries.reduce((sum, item) => sum + item.amount, 0);
        return {
            receipt,
            paymentKind: claim.kind,
            programme: settlement.programId,
            referralId: caseId,
            invoiceId: claim.id,
            claimId: claim.id,
            enterprise: record.enterpriseId,
            executingProvider: offer.providerId,
            scope: record.capability,
            accreditation: offer.eligibility,
            serviceDate: { start: slot.start, end: slot.end },
            acceptedQuote: offer.quote,
            paid: claim.amount,
            receiptAmount: claim.amount,
            orderGrossPaid: grossPaid,
            orderRecovered: recovered,
            orderNetPaid: grossPaid - recovered,
            orderCommitted: settlement.committed,
            remainingReleased: offer.quote - grossPaid,
            paidAt: claim.decidedAt,
            filedAt: claim.filedAt,
            decisionNote: claim.decisionNote,
            milestones,
        };
    }

    const invoiceId = parts[1]!;
    const invoice = delivery.invoices.find(item => invoiceKey(delivery, item.id) === link
        && item.status === 'approved' && item.receipt === receipt);
    if (!invoice || settlement.paid !== invoice.amount || record.status !== 'settled') {
        throw new Error('回单索引与实际核销凭证不符');
    }
    const billedEvidence = new Set(invoice.evidence);
    const milestones = milestonesForEvidence(delivery, billedEvidence);
    if (milestones.length !== billedEvidence.size) {
        throw new Error('已核销事项与企业验收凭证不符');
    }
    return {
        receipt,
        programme: settlement.programId,
        referralId: caseId,
        invoiceId,
        enterprise: record.enterpriseId,
        executingProvider: offer.providerId,
        scope: record.capability,
        accreditation: offer.eligibility,
        serviceDate: { start: slot.start, end: slot.end },
        acceptedQuote: offer.quote,
        paid: settlement.paid,
        remainingReleased: settlement.quote - settlement.paid,
        paidAt: settlement.closedAt,
        milestones,
    };
}
