import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { serve } from './server.js';
import type { Actor } from '../rules.js';

// 分期付款约定演示：启动款先付并按阶段抵扣，进度款分批次验收后申报，
// 企业、机构、财务各自回读同一套进度、抵扣、已付与可申请余额。
const directory = mkdtempSync(join(tmpdir(), 'referral-plan-demo-'));
let current = '2026-12-07T09:00:00.000Z';
const server = serve({ directory, clock: () => current, onError: error => console.error(error) });
server.listen(0, '127.0.0.1');
try {
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const desk: Actor = { role: 'desk', id: 'coordinator' };
    const provider: Actor = { role: 'provider', id: 'service-station' };
    const enterprise: Actor = { role: 'enterprise', id: 'factory' };
    const finance: Actor = { role: 'finance', id: 'accountant' };
    let id = 0;
    async function call(actor: Actor, path: string, body?: object) {
        const response = await fetch(url + path, {
            method: body ? 'POST' : 'GET',
            headers: {
                'x-desk-role': actor.role,
                'x-desk-actor': actor.id,
                'content-type': 'application/json',
                'idempotency-key': 'plan-demo-' + ++id,
            },
            body: body && JSON.stringify(body),
        });
        const data = await response.json();
        if (!response.ok) {
            throw new Error(JSON.stringify({ path, status: response.status, data }));
        }
        return data.result;
    }
    await call(desk, '/providers', {
        id: provider.id,
        label: '演示服务站',
        district: 'north',
        accreditations: [{
            id: 'certificate-19', capability: 'diagnostics', districts: ['north'],
            startsAt: '2026-12-01T00:00:00Z', endsAt: '2027-01-01T00:00:00Z', evidence: '演示资质记录',
        }],
    });
    const start = '2026-12-08T10:00:00.000Z';
    await call(provider, '/slots', {
        id: 'slots-a', providerId: provider.id, start, end: '2026-12-08T11:00:00Z',
        capabilities: ['diagnostics'], capacity: 1,
    });
    await call(finance, '/funds', { id: 'fund', district: 'north', year: 2026, budget: 50000, enterpriseLimit: 20000 });
    await call(enterprise, '/referrals', {
        id: 'plan-project', enterpriseId: enterprise.id, district: 'north', capability: 'diagnostics',
        summary: '需要启动款垫资、按阶段验收付款的助企项目', openFrom: start, openUntil: '2026-12-10T00:00:00Z',
        maximumQuote: 7000,
    });
    const stages = [
        { stage: 'intake', amount: 1000, withinHours: 2 },
        { stage: 'assessment', amount: 2000, withinHours: 24 },
        { stage: 'handoff', amount: 3000, withinHours: 48 },
    ] as const;
    await call(provider, '/referrals/plan-project/offers', {
        id: 'offer', slotId: 'slots-a', minutesHeld: 60, scope: stages,
    });
    await call(enterprise, '/referrals/plan-project/offers/offer/accept', {});

    // 企业明确确认付款约定：总报价 6000、启动款 1000、阶段累计 1000/3000/6000
    const agreement = await call(enterprise, '/referrals/plan-project/payment-plan/confirm', { startupAmount: 1000 });
    console.log('付款约定已确认', JSON.stringify({
        totalQuote: agreement.totalQuote,
        startupAmount: agreement.startupAmount,
        schedule: agreement.schedule.map((line: { stage: string; cumulative: number }) =>
            ({ stage: line.stage, cumulative: line.cumulative })),
    }));

    // 启动款先付（可抵扣），财务登记第一张回单
    await call(provider, '/referrals/plan-project/claims', { id: 'startup-claim', kind: 'startup', amount: 1000 });
    await call(finance, '/referrals/plan-project/claims/startup-claim/review', {
        decision: 'approved', note: '启动款回单', receipt: 'plan-receipt-start',
    });

    current = start;
    await call(provider, '/referrals/plan-project/attend', {});

    // 启动款 1000 按阶段顺序抵扣：intake(1000) 被启动款全额覆盖，
    // 因此 intake 验收后没有可申报进度款；assessment、handoff 分别申报 2000、3000。
    const deliver = async (stage: 'intake' | 'assessment' | 'handoff') => {
        await call(provider, `/referrals/plan-project/stages/${stage}/report`, { evidence: stage, note: '完成约定事项' });
        await call(enterprise, `/referrals/plan-project/stages/${stage}/review`, {
            evidence: stage, decision: 'accepted', note: '企业确认本项交付',
        });
        const view = await call(enterprise, '/referrals/plan-project/payment-plan');
        console.log(`阶段 ${stage} 验收后余额`, JSON.stringify({
            earned: view.balance.earnedAmount,
            deductedStartup: view.balance.deductedStartup,
            paid: view.balance.grossPaidAmount,
            claimable: view.balance.progressClaimable,
        }));
        return view;
    };

    await deliver('intake');
    await deliver('assessment');
    await call(provider, '/referrals/plan-project/claims', {
        id: 'progress-assessment', kind: 'progress', amount: 2000, evidence: ['assessment'],
    });
    await call(finance, '/referrals/plan-project/claims/progress-assessment/review', {
        decision: 'approved', note: '评估阶段验收款', receipt: 'plan-receipt-assessment',
    });

    await deliver('handoff');
    await call(provider, '/referrals/plan-project/claims', {
        id: 'progress-handoff', kind: 'progress', amount: 3000, evidence: ['handoff'],
    });
    await call(finance, '/referrals/plan-project/claims/progress-handoff/review', {
        decision: 'approved', note: '交接阶段验收款', receipt: 'plan-receipt-handoff',
    });

    const enterpriseView = await call(enterprise, '/referrals/plan-project/payment-plan');
    const providerView = await call(provider, '/referrals/plan-project/payment-plan');
    const financeView = await call(finance, '/referrals/plan-project/payment-plan');
    const reconcile = await call(finance, '/funds/fund/reconcile');
    const startupReceipt = await call(finance, '/payments/plan-receipt-start');
    console.log(JSON.stringify({
        agreementStatus: enterpriseView.status,
        enterpriseSees: { paid: enterpriseView.balance.grossPaidAmount, claimable: enterpriseView.balance.progressClaimable },
        providerSees: { claims: providerView.claims.length, receipts: providerView.claims.map((c: { receipt?: string }) => c.receipt) },
        financeSees: { paid: financeView.balance.grossPaidAmount, unrecovered: financeView.balance.unrecoveredAmount },
        startupReceiptToOrder: { referral: startupReceipt.referralId, quote: startupReceipt.acceptedQuote, paid: startupReceipt.paid },
        reconciled: reconcile.balanced,
        fundEntries: reconcile.entries.map((e: { kind: string; amount: number }) => [e.kind, e.amount]),
    }, null, 2));
} finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
}
