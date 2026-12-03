import assert from 'node:assert/strict';
import test from 'node:test';
import {
    acceptStage, book, desk, e1, finance, harness, p1, p2, seed, start,
    type Harness,
} from './support.js';
import type { Actor } from '../src/rules.js';

async function rawGet(h: Harness, path: string, who: Actor) {
    const response = await fetch(h.origin + path, {
        headers: { 'x-desk-role': who.role, 'x-desk-actor': who.id },
    });
    return { status: response.status, data: await response.json() as { error?: string } };
}

test('企业确认付款约定时拿到总报价、可付启动款和各阶段累计领取额', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);

    await h.denied('/referrals/r1/payment-plan/confirm', finance, { startupAmount: 1500 }, 403, 'role_forbidden');

    const proposed = await h.ok('/referrals/r1/payment-plan/propose', p1, { startupAmount: 1500 });
    assert.equal(proposed.result.status, 'proposed');
    assert.equal(proposed.result.totalQuote, 6000);
    assert.equal(proposed.result.startupAmount, 1500);
    assert.deepEqual(
        proposed.result.schedule.map((line: { stage: string; amount: number; cumulative: number }) =>
            [line.stage, line.amount, line.cumulative]),
        [['intake', 1000, 1000], ['assessment', 2000, 3000], ['handoff', 3000, 6000]],
    );

    const confirmed = await h.ok('/referrals/r1/payment-plan/confirm', e1, {});
    assert.equal(confirmed.result.status, 'confirmed');
    assert.equal(confirmed.result.confirmedBy, 'e1');
    assert.equal(confirmed.result.mode, 'installment');
    assert.deepEqual(
        confirmed.result.schedule.map((line: { cumulative: number; progressCumulative: number; cumulativeReceivedCeiling: number }) =>
            [line.cumulative, line.progressCumulative, line.cumulativeReceivedCeiling]),
        [[1000, 0, 1500], [3000, 1500, 3000], [6000, 4500, 6000]],
    );

    await h.denied('/referrals/r1/payment-plan/confirm', e1, { startupAmount: 1600 }, 409, 'payment_plan_confirmed');

    for (const who of [e1, p1, finance, desk]) {
        const overview = await h.get('/referrals/r1/payment-plan', who);
        assert.equal(overview.totalQuote, 6000);
        assert.equal(overview.startupAmount, 1500);
        assert.equal(overview.balance.earnedAmount, 0);
        assert.equal(overview.balance.progressClaimable, 0);
    }
    const outsider = await rawGet(h, '/referrals/r1/payment-plan', p2);
    assert.equal(outsider.status, 403);
    assert.equal(outsider.data.error, 'role_forbidden');

    const plans = await h.get('/payment-plans', e1);
    assert.equal(plans.length, 1);
    assert.equal(plans[0].referralId, 'r1');
    assert.deepEqual((await h.get('/payment-plans', p2)), []);
    assert.equal((await h.get('/payment-plans', finance)).length, 1);
});

test('报价可携带启动款，企业在邀约确认后再显式确认付款约定', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/referrals', e1, {
        id: 'r1', enterpriseId: e1.id, district: 'north', capability: 'diagnostics',
        summary: '带启动款的报价', openFrom: '2026-12-08T00:00:00.000Z',
        openUntil: '2026-12-10T00:00:00.000Z', maximumQuote: 7000,
    });
    await h.ok('/referrals/r1/offers', p1, {
        id: 'o1', slotId: 'slot1', minutesHeld: 120,
        scope: [
            { stage: 'intake', amount: 1000, withinHours: 2 },
            { stage: 'assessment', amount: 2000, withinHours: 24 },
            { stage: 'handoff', amount: 3000, withinHours: 48 },
        ],
        startupAmount: 2000,
    });
    const booked = await h.ok('/referrals/r1/offers/o1/accept', e1, {});
    assert.equal(booked.result.paymentPlan.status, 'proposed');
    assert.equal(booked.result.paymentPlan.startupAmount, 2000);

    const confirmed = await h.ok('/referrals/r1/payment-agreement/confirm', e1, {});
    assert.equal(confirmed.result.status, 'confirmed');
    assert.equal(confirmed.result.startupAmount, 2000);
    assert.equal(confirmed.result.schedule[2].cumulative, 6000);
});

test('启动款抵扣已验收事项，多批次进度款与重叠证据、余额占用互斥过审，回单各自对上整单', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);

    const confirmed = await h.ok('/referrals/r1/payment-agreement/confirm', e1, { startupAmount: 1000 });
    assert.equal(confirmed.result.status, 'confirmed');
    // 已确认分期约定后，老式整单请款入口被明确引导到批次接口
    await h.denied('/referrals/r1/invoices', p1,
        { id: 'old-inv', amount: 6000, evidence: ['a', 'b', 'c'] }, 409, 'payment_plan_active');

    const startup = await h.ok('/referrals/r1/claims', p1, {
        id: 'start', kind: 'startup', amount: 1000, note: '启动垫资',
    });
    assert.equal(startup.result.status, 'filed');
    await h.denied('/referrals/r1/claims/start/review', p1,
        { decision: 'approved', receipt: 'rc-start' }, 403, 'role_forbidden');
    await h.denied('/referrals/r1/claims/start/review', finance,
        { decision: 'approved', note: '缺回单' }, 422, 'claim_receipt');
    const approvedStart = await h.ok('/referrals/r1/claims/start/review', finance,
        { decision: 'approved', note: '启动款回单', receipt: 'rc-start' }, 'rev-start');
    const replay = await h.ok('/referrals/r1/claims/start/review', finance,
        { decision: 'approved', note: '启动款回单', receipt: 'rc-start' }, 'rev-start');
    assert.equal(replay.revision, approvedStart.revision);
    assert.equal(replay.replayed, true);

    const startReceipt = await h.get('/payments/rc-start', finance);
    assert.equal(startReceipt.referralId, 'r1');
    assert.equal(startReceipt.acceptedQuote, 6000);
    assert.equal(startReceipt.paymentKind, 'startup');
    assert.equal(startReceipt.paid, 1000);
    assert.equal(startReceipt.milestones.length, 0);

    const fundAfterStart = await h.get('/funds/fund', finance);
    assert.equal(fundAfterStart.paid, 1000);
    assert.equal(fundAfterStart.reserved, 5000);
    assert.equal(fundAfterStart.available, 44000);

    h.setTime(start);
    await h.ok('/referrals/r1/attend', p1, {});
    await acceptStage(h, 'intake', 'a');

    let overview = await h.get('/referrals/r1/payment-plan', e1);
    assert.equal(overview.balance.earnedAmount, 1000);
    assert.equal(overview.balance.startupPaidAmount, 1000);
    assert.equal(overview.balance.deductedStartup, 1000);
    assert.equal(overview.balance.progressClaimable, 0);

    // 启动款已在 intake 中全额抵扣，再就同一事项申报进度款，过审时被余额占用拦截
    await h.ok('/referrals/r1/claims', p1, { id: 'c-intake', kind: 'progress', amount: 1000, evidence: ['a'] });
    await h.denied('/referrals/r1/claims/c-intake/review', finance,
        { decision: 'approved', note: '试图重复领启动部分', receipt: 'rc-bad' }, 409, 'claim_balance_occupied');
    await h.ok('/referrals/r1/claims/c-intake/review', finance,
        { decision: 'declined', note: '启动款已抵扣该事项' });

    await acceptStage(h, 'assessment', 'b');
    overview = await h.get('/referrals/r1/payment-plan', p1);
    assert.equal(overview.balance.earnedAmount, 3000);
    assert.equal(overview.balance.deductedStartup, 1000);
    assert.equal(overview.balance.progressClaimable, 2000);

    await h.ok('/referrals/r1/claims', p1, { id: 'c-assess', amount: 2000, evidence: ['b'], note: '评估阶段' });
    // 同一凭证的第二批次可以提交，但与先通过的批次不能同时过审
    await h.ok('/referrals/r1/claims', p1, { id: 'c-overlap', amount: 2000, evidence: ['b'] });
    const waitingClaims = await h.get('/payment-claims?status=filed', finance);
    assert.deepEqual(waitingClaims.map((item: { id: string }) => item.id).sort(), ['c-assess', 'c-overlap']);

    await h.ok('/referrals/r1/claims/c-assess/review', finance,
        { decision: 'approved', note: '评估验收合格', receipt: 'rc-assess' });
    await h.denied('/referrals/r1/claims/c-overlap/review', finance,
        { decision: 'approved', note: '重复凭证', receipt: 'rc-over' }, 409, 'evidence_overlap');
    await h.ok('/referrals/r1/claims/c-overlap/review', finance,
        { decision: 'declined', note: '凭证已由 c-assess 结算' });

    await acceptStage(h, 'handoff', 'c');
    overview = await h.get('/referrals/r1/payment-plan', finance);
    assert.equal(overview.balance.progressClaimable, 3000);
    await h.ok('/referrals/r1/claims', p1, { id: 'c-hand', amount: 3000, evidence: ['c'] });
    await h.ok('/referrals/r1/claims/c-hand/review', finance,
        { decision: 'approved', note: '交接完成', receipt: 'rc-hand' });

    assert.equal((await h.get('/referrals/r1')).status, 'settled');
    const finalOverview = await h.get('/referrals/r1/payment-plan', finance);
    assert.equal(finalOverview.status, 'settled');
    assert.equal(finalOverview.balance.grossPaidAmount, 6000);
    assert.equal(finalOverview.balance.progressClaimable, 0);
    assert.equal((await h.get('/operations/pending', finance)).claimsWaiting.length, 0);

    const reconcile = await h.get('/funds/fund/reconcile', finance);
    assert.equal(reconcile.balanced, true);
    assert.equal(reconcile.paid, 6000);
    assert.equal(reconcile.reserved, 0);
    assert.deepEqual(
        reconcile.entries.map((entry: { kind: string; amount: number }) => [entry.kind, entry.amount]),
        [['reserve', 6000], ['spend', 1000], ['spend', 2000], ['spend', 3000]],
    );
    for (const receipt of ['rc-start', 'rc-assess', 'rc-hand']) {
        const detail = await h.get('/payments/' + receipt, finance);
        assert.equal(detail.referralId, 'r1');
        assert.equal(detail.acceptedQuote, 6000);
    }
    const assessReceipt = await h.get('/payments/rc-assess', finance);
    assert.deepEqual(assessReceipt.milestones.map((m: { evidence: string }) => m.evidence), ['b']);
});

test('全额后付老式约定下退回请款后承诺与验收保留，可按当前余款换新批次重报', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);

    const confirmed = await h.ok('/referrals/r1/payment-plan/confirm', e1, { startupAmount: 0 });
    assert.equal(confirmed.result.mode, 'final');
    assert.equal(confirmed.result.startupAmount, 0);

    h.setTime(start);
    await h.ok('/referrals/r1/attend', p1, {});
    await acceptStage(h, 'intake', 'a');
    await acceptStage(h, 'assessment', 'b');

    const first = await h.ok('/referrals/r1/claims', p1,
        { id: 'c1', kind: 'progress', amount: 2500, evidence: ['a', 'b'] });
    assert.equal(first.result.status, 'filed');
    await h.ok('/referrals/r1/claims/c1/review', finance,
        { decision: 'declined', note: '金额与阶段报价不符，退回修正' });

    let overview = await h.get('/referrals/r1/payment-plan', e1);
    assert.equal(overview.balance.earnedAmount, 3000);
    assert.equal(overview.balance.progressPaidAmount, 0);
    assert.equal(overview.balance.progressClaimable, 3000);
    assert.equal(overview.claims.find((c: { id: string }) => c.id === 'c1').status, 'declined');

    await h.denied('/referrals/r1/claims', p1,
        { id: 'c-late', amount: 3000, evidence: ['c'] }, 422, 'claim_evidence_unaccepted');

    await h.ok('/referrals/r1/claims', p1,
        { id: 'c2', kind: 'progress', amount: 3000, evidence: ['a', 'b'], note: '按累计验收额重报' });
    await h.ok('/referrals/r1/claims/c2/review', finance,
        { decision: 'approved', note: '与两阶段累计一致', receipt: 'rc-c2' });
    assert.equal((await h.get('/referrals/r1')).status, 'in_service');

    await acceptStage(h, 'handoff', 'c');
    overview = await h.get('/referrals/r1/payment-plan', p1);
    assert.equal(overview.balance.progressClaimable, 3000);
    await h.ok('/referrals/r1/progress-claims', p1, { id: 'c3', amount: 3000, evidence: ['c'] });
    await h.ok('/referrals/r1/progress-claims/c3/review', finance,
        { decision: 'approved', note: '交接验收', receipt: 'rc-c3' });

    const settled = await h.get('/referrals/r1/payment-plan', finance);
    assert.equal(settled.status, 'settled');
    const reconcile = await h.get('/funds/fund/reconcile', finance);
    assert.equal(reconcile.balanced, true);
    assert.deepEqual(
        reconcile.entries.map((entry: { kind: string; amount: number }) => [entry.kind, entry.amount]),
        [['reserve', 6000], ['spend', 3000], ['spend', 3000]],
    );
    assert.equal((await h.get('/payments/rc-c2', finance)).milestones.length, 2);
});

test('提前结束且验收挣得低于已付启动款时财务看到未收回款，收回后才结清且不误释放资金', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);

    await h.ok('/referrals/r1/payment-plan/confirm', e1, { startupAmount: 3000 });
    await h.ok('/referrals/r1/startup-claims', p1, { id: 'su', amount: 3000, note: '启动款' });
    await h.ok('/referrals/r1/startup-claims/su/review', finance,
        { decision: 'approved', note: '启动款已付', receipt: 'rc-adv' });

    const beforeClose = await h.get('/funds/fund', finance);
    assert.equal(beforeClose.reserved, 3000);
    assert.equal(beforeClose.paid, 3000);

    h.setTime(start);
    await h.ok('/referrals/r1/attend', p1, {});
    await acceptStage(h, 'intake', 'a');
    await h.ok('/referrals/r1/terminate', e1, { reason: '企业调整方向，项目提前结束' });

    const endedView = await h.get('/referrals/r1', e1);
    assert.equal(endedView.status, 'ended');
    // 转介关闭不得把已付启动款对应的承诺误报为可再分配：仍保留 3000 承诺占用
    assert.equal(endedView.funding.committed, 3000);
    assert.equal(endedView.funding.paid, 3000);

    const overview = await h.get('/referrals/r1/payment-plan', finance);
    assert.equal(overview.balance.earnedAmount, 1000);
    assert.equal(overview.balance.startupPaidAmount, 3000);
    assert.equal(overview.balance.deductedStartup, 1000);
    assert.equal(overview.balance.unrecoveredAmount, 2000);
    assert.equal(overview.balance.recoverableAmount, 2000);

    const pending = await h.get('/operations/pending', finance);
    assert.deepEqual(pending.recoveryWaiting.map((item: { id: string; unrecovered: number }) =>
        [item.id, item.unrecovered]), [['r1', 2000]]);

    const fundDuringRecovery = await h.get('/funds/fund', finance);
    assert.equal(fundDuringRecovery.reserved, 3000);
    assert.equal(fundDuringRecovery.paid, 3000);
    assert.equal(fundDuringRecovery.available, 44000);

    await h.denied('/referrals/r1/payment-plan/recoveries', finance,
        { id: 'rec-bad', amount: 2001, note: '多收' }, 422, 'recovery_amount');
    const recovery = await h.ok('/referrals/r1/payment-plan/recoveries', finance,
        { id: 'rec1', amount: 2000, note: '机构退回超付启动款', voucher: 'back-voucher-1' });
    assert.equal(recovery.result.amount, 2000);

    const recovered = await h.get('/referrals/r1/payment-plan', finance);
    assert.equal(recovered.status, 'confirmed');
    assert.equal(recovered.balance.recoveredAmount, 2000);
    assert.equal(recovered.balance.unrecoveredAmount, 0);
    // 收回后、财务结清前：净实付已回减，但剩余承诺仍占用，不得提前变成可再分配资金
    const fundRecovered = await h.get('/funds/fund', finance);
    assert.equal(fundRecovered.reserved, 3000);
    assert.equal(fundRecovered.paid, 1000);
    assert.equal(fundRecovered.available, 46000);

    const settled = await h.ok('/referrals/r1/payment-plan/settle', finance,
        { note: '超付款已收回，按实际验收结清' });
    assert.equal(settled.result.status, 'settled');
    assert.equal((await h.get('/referrals/r1')).status, 'settled');

    const fundAfter = await h.get('/funds/fund', finance);
    assert.equal(fundAfter.reserved, 0);
    assert.equal(fundAfter.paid, 1000);
    assert.equal(fundAfter.available, 49000);

    const reconcile = await h.get('/funds/fund/reconcile', finance);
    assert.equal(reconcile.balanced, true);
    assert.equal(reconcile.unrecovered, 0);
    assert.deepEqual(
        reconcile.entries.map((entry: { kind: string; amount: number }) => [entry.kind, entry.amount]),
        [['reserve', 6000], ['spend', 3000], ['recovery', 2000], ['release', 3000]],
    );

    const receipt = await h.get('/payments/rc-adv', finance);
    assert.equal(receipt.referralId, 'r1');
    assert.equal(receipt.acceptedQuote, 6000);
    assert.equal(receipt.paid, 3000);
    assert.equal(receipt.paymentKind, 'startup');

    // 收回结清后资金计划才允许归档
    const archive = await h.ok('/funds/fund/archive', finance, {});
    assert.equal(archive.result.id, 'fund');
});

test('未收回超付款时财务显式结清被拦截，分批收回后可手动结清', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);
    await h.ok('/referrals/r1/payment-plan/confirm', e1, { startupAmount: 3000 });
    await h.ok('/referrals/r1/claims', p1, { id: 'su', kind: 'startup', amount: 3000 });
    await h.ok('/referrals/r1/claims/su/review', finance,
        { decision: 'approved', receipt: 'rc-3k' });
    h.setTime(start);
    await h.ok('/referrals/r1/attend', p1, {});
    await acceptStage(h, 'intake', 'a');
    await h.ok('/referrals/r1/terminate', desk, { reason: '提前终止' });

    await h.denied('/referrals/r1/payment-plan/settle', finance,
        { note: '直接结清' }, 409, 'recovery_required');

    await h.ok('/referrals/r1/payment-plan/recoveries', finance,
        { id: 'rec1', amount: 1000, note: '先收回一部分' });
    const stillOpen = await h.get('/referrals/r1/payment-plan', finance);
    assert.equal(stillOpen.status, 'confirmed');
    assert.equal(stillOpen.balance.unrecoveredAmount, 1000);
    await h.denied('/referrals/r1/payment-plan/settle', finance,
        { note: '尚有未收回' }, 409, 'recovery_required');

    await h.ok('/referrals/r1/payment-plan/recoveries', finance,
        { id: 'rec2', amount: 1000, note: '剩余超付款收回' });
    const recovered = await h.get('/referrals/r1/payment-plan', finance);
    assert.equal(recovered.status, 'confirmed');
    assert.equal(recovered.balance.recoveredAmount, 2000);
    assert.equal(recovered.balance.unrecoveredAmount, 0);

    const settled = await h.ok('/referrals/r1/payment-plan/settle', finance, { note: '按实际结清' });
    assert.equal(settled.result.status, 'settled');
    const reconcile = await h.get('/funds/fund/reconcile', finance);
    assert.equal(reconcile.balanced, true);
    assert.equal(reconcile.paid, 1000);
    assert.deepEqual(
        reconcile.entries.map((entry: { kind: string; amount: number }) => [entry.kind, entry.amount]),
        [['reserve', 6000], ['spend', 3000], ['recovery', 1000], ['recovery', 1000], ['release', 3000]],
    );
});

test('付款约定与批次在进程重启后按日志原样读回', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);
    await h.ok('/referrals/r1/payment-plan/confirm', e1, { startupAmount: 1200 });
    await h.ok('/referrals/r1/claims', p1, { id: 'su', kind: 'startup', amount: 1200 });
    await h.ok('/referrals/r1/claims/su/review', finance,
        { decision: 'approved', receipt: 'rc-restart' });
    await h.close();

    const restored = await harness(t, { directory: h.directory, now: '2026-12-07T09:00:00.000Z' });
    const overview = await restored.get('/referrals/r1/payment-plan', e1);
    assert.equal(overview.status, 'confirmed');
    assert.equal(overview.startupAmount, 1200);
    assert.equal(overview.balance.startupPaidAmount, 1200);
    assert.equal(overview.claims[0].status, 'approved');
    const receipt = await restored.get('/payments/rc-restart', finance);
    assert.equal(receipt.referralId, 'r1');
    assert.equal(receipt.paid, 1200);
});
