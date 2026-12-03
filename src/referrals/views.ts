import { allow, forbidden, type Actor, type Instant } from '../rules.js';
import * as calendar from '../appointments/calendar.js';
import * as funding from '../delivery/funding.js';
import * as work from '../delivery/work.js';
import { claimReceiptKey, planBalance } from '../delivery/payment-plan.js';
import * as referrals from './case.js';
import { paymentOverview } from './payment-flow.js';
import type { State } from '../storage/journal.js';

export function readable(record: referrals.Case, actor: Actor) {
    if (actor.role === 'enterprise' && actor.id !== record.enterpriseId) {
        forbidden();
    }
    if (actor.role === 'provider' && !record.offers.some(offer => offer.providerId === actor.id)) {
        forbidden();
    }
}

export function referralView(state: State, record: referrals.Case, actor: Actor, now: Instant) {
    readable(record, actor);
    const status = referrals.caseStatus(record, now);
    const onlyOwn = actor.role === 'provider'
        ? status.offers.filter(offer => offer.providerId === actor.id)
        : status.offers;
    const appointed = record.offers.find(offer => offer.id === record.acceptedOffer);
    const visibleAppointment = appointed && (actor.role !== 'provider' || appointed.providerId === actor.id);
    const delivery = visibleAppointment ? state.work[record.id] : undefined;
    return {
        ...status,
        acceptedOffer: visibleAppointment ? appointed.id : undefined,
        offers: onlyOwn,
        appointment: visibleAppointment ? calendar.holdById(state.calendar, record.id + '/' + appointed.id) : undefined,
        delivery: delivery ? work.workStatus(delivery, now) : undefined,
        funding: visibleAppointment && actor.role !== 'provider'
            ? funding.reservedById(state.ledger, record.id)
            : undefined,
        paymentPlan: visibleAppointment ? paymentOverview(state, record) : undefined,
    };
}

export function pendingWork(state: State, actor: Actor, now: Instant, district?: string) {
    allow(actor, 'desk', 'finance');
    const referralsWaiting: { id: string; district: string; expiresAt: Instant; offers: number }[] = [];
    const bookingsMissing: { id: string; provider: string; slotEnd: Instant }[] = [];
    const evidenceWaiting: { id: string; stage: string; evidence: string; reportedAt: Instant }[] = [];
    const milestonesLate: { id: string; stage: string; dueAt: Instant }[] = [];
    const invoicesWaiting: { id: string; invoice: string; filedAt: Instant; amount: number; program: string }[] = [];
    const claimsWaiting: {
        id: string; claim: string; claimId: string; kind: string; filedAt: Instant; amount: number; program?: string;
    }[] = [];
    const recoveryWaiting: {
        id: string; unrecovered: number; grossPaid: number; earned: number; recovered: number; startupPaid: number;
    }[] = [];
    for (const record of Object.values(state.cases)) {
        if (district && record.district !== district) {
            continue;
        }
        const delivery = state.work[record.id];
        if (record.status === 'looking' && record.openUntil > now) {
            referralsWaiting.push({
                id: record.id,
                district: record.district,
                expiresAt: record.openUntil,
                offers: record.offers.filter(offer => referrals.offerIsLive(offer, now)).length,
            });
        }
        if (record.status === 'booked') {
            const offer = referrals.signedOffer(record);
            const slot = calendar.slotById(state.calendar, offer.slotId);
            if (slot.end <= now) {
                bookingsMissing.push({ id: record.id, provider: offer.providerId, slotEnd: slot.end });
            }
        }
        if (!delivery) {
            continue;
        }
        for (const stage of delivery.stages) {
            const latest = work.latestAttempt(stage);
            if (delivery.status === 'open' && latest && !latest.decision) {
                evidenceWaiting.push({ id: record.id, stage: stage.stage, evidence: latest.evidence, reportedAt: latest.recordedAt });
            }
            if (record.status === 'in_service' && stage.dueAt < now && latest?.decision !== 'accepted') {
                milestonesLate.push({ id: record.id, stage: stage.stage, dueAt: stage.dueAt });
            }
        }
        for (const invoice of delivery.invoices.filter(item => item.status === 'filed')) {
            invoicesWaiting.push({
                id: record.id,
                invoice: invoice.id,
                filedAt: invoice.filedAt,
                amount: invoice.amount,
                program: funding.reservedById(state.ledger, record.id).programId,
            });
        }
    }
    for (const plan of Object.values(state.plans)) {
        const record = state.cases[plan.referralId];
        if (!record || (district && record.district !== district)) {
            continue;
        }
        const delivery = state.work[plan.referralId];
        const program = state.ledger.encumbrances[plan.referralId]?.programId;
        for (const claim of plan.claims.filter(item => item.status === 'filed')) {
            claimsWaiting.push({
                id: plan.referralId,
                claim: claim.id,
                claimId: claim.id,
                kind: claim.kind,
                filedAt: claim.filedAt,
                amount: claim.amount,
                program,
            });
        }
        const balance = planBalance(plan, delivery);
        if (delivery?.status === 'closed' && balance.unrecoveredAmount > 0) {
            recoveryWaiting.push({
                id: plan.referralId,
                unrecovered: balance.unrecoveredAmount,
                grossPaid: balance.grossPaidAmount,
                earned: balance.earnedAmount,
                recovered: balance.recoveredAmount,
                startupPaid: balance.startupPaidAmount,
            });
        }
    }
    return {
        referralsWaiting: referralsWaiting.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.id.localeCompare(b.id)),
        bookingsMissing: bookingsMissing.sort((a, b) => a.slotEnd.localeCompare(b.slotEnd) || a.id.localeCompare(b.id)),
        evidenceWaiting: evidenceWaiting.sort((a, b) => a.reportedAt.localeCompare(b.reportedAt) || a.id.localeCompare(b.id)),
        milestonesLate: milestonesLate.sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id)),
        invoicesWaiting: invoicesWaiting.sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.id.localeCompare(b.id)),
        claimsWaiting: claimsWaiting.sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.id.localeCompare(b.id) || a.claim.localeCompare(b.claim)),
        recoveryWaiting: recoveryWaiting.sort((a, b) => a.id.localeCompare(b.id)),
    };
}

export function reconcile(state: State, id: string) {
    const summary = funding.statement(state.ledger, id);
    const commitments = Object.values(state.ledger.encumbrances).filter(item => item.programId === id);
    const problems: { referral: string; code: string }[] = [];
    const entriesByReferral = new Map<string, funding.Entry[]>();
    for (const entry of summary.entries) {
        const group = entriesByReferral.get(entry.link) ?? [];
        group.push(entry);
        entriesByReferral.set(entry.link, group);
    }
    let unrecoveredTotal = 0;
    let paymentPlans = 0;
    for (const commitment of commitments) {
        const entries = entriesByReferral.get(commitment.id) ?? [];
        const posted = entries.reduce((counts, entry) => {
            counts[entry.kind] += entry.amount;
            return counts;
        }, { reserve: 0, release: 0, spend: 0, recovery: 0 });
        const record = state.cases[commitment.id];
        if (!record || record.enterpriseId !== commitment.enterpriseId) {
            problems.push({ referral: commitment.id, code: 'owner_mismatch' });
            entriesByReferral.delete(commitment.id);
            continue;
        }
        const plan = state.plans[commitment.id];
        if (plan) {
            paymentPlans += 1;
            const approvedClaims = plan.claims.filter(claim => claim.status === 'approved');
            const grossPaid = approvedClaims.reduce((sum, claim) => sum + claim.amount, 0);
            const recoveryTotal = plan.recoveries.reduce((sum, recovery) => sum + recovery.amount, 0);
            unrecoveredTotal += planBalance(plan, state.work[commitment.id]).unrecoveredAmount;
            if (posted.reserve !== commitment.quote
                || posted.spend !== grossPaid
                || posted.recovery !== recoveryTotal
                || commitment.paid !== grossPaid - recoveryTotal
                || posted.reserve - posted.release - posted.spend !== commitment.committed) {
                problems.push({ referral: commitment.id, code: 'ledger_unbalanced' });
            }
            for (const claim of approvedClaims) {
                if (!claim.receipt || state.receipts[claim.receipt] !== claimReceiptKey(commitment.id, claim.id)) {
                    problems.push({ referral: commitment.id, code: 'receipt_mismatch' });
                }
            }
            if (commitment.outcome === 'settled'
                && (plan.status !== 'settled' || record.status !== 'settled')) {
                problems.push({ referral: commitment.id, code: 'plan_settlement_mismatch' });
            }
            if (plan.status === 'settled' && commitment.outcome !== 'settled') {
                problems.push({ referral: commitment.id, code: 'plan_settlement_mismatch' });
            }
        } else {
            if (posted.reserve !== commitment.quote
                || posted.spend !== commitment.paid
                || posted.reserve - posted.release - posted.spend !== commitment.committed) {
                problems.push({ referral: commitment.id, code: 'ledger_unbalanced' });
            }
            if (commitment.outcome === 'settled') {
                const invoice = state.work[record.id]?.invoices.find(item => item.status === 'approved');
                if (record.status !== 'settled' || !invoice?.receipt || commitment.paid !== invoice.amount
                    || state.receipts[invoice.receipt] !== work.invoiceKey(state.work[record.id], invoice.id)) {
                    problems.push({ referral: commitment.id, code: 'receipt_mismatch' });
                }
            }
        }
        entriesByReferral.delete(commitment.id);
    }
    for (const referral of entriesByReferral.keys()) {
        problems.push({ referral, code: 'unknown_commitment' });
    }
    return {
        ...summary,
        commitments: commitments.length,
        paymentPlans,
        unrecovered: unrecoveredTotal,
        balanced: !problems.length,
        problems,
    };
}
