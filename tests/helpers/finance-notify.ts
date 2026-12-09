import { Contract } from '../../src/models/Contract';
import { Parent } from '../../src/models/Parent';
import { ParentTelegramOutbox } from '../../src/models/ParentTelegramOutbox';
import {
  financeEventsIdle,
  resetFinanceReminderMemory,
  runFinanceReminders,
} from '../../src/modules/parent-notify/parent-notify.finance';
import { processParentOutboxOnce } from '../../src/modules/telegram/telegram.parent-outbox';
import { clock } from '../../src/utils/clock';
import { at, fin, financeWorld, makeActiveContract, payBody, setFinance } from './finance';
import { enableParents, linkParent, makeParent } from './parents';
import { expect } from 'vitest';

/** 2026-12-DD Toshkent 10:00 = 05:00Z. Dekabr muddati: 2026-12-10 (dueDay standart 10) */
export const D = (day: string, hhmm = '05:00') => `2026-12-${day}T${hhmm}:00Z`;

/** Telegramga ulangan ota-ona */
export async function tgParent(phone: string, chatId: number) {
  const p = await makeParent({ phone, password: null });
  await Parent.updateOne(
    { _id: p.id },
    { 'telegram.chatId': chatId, 'telegram.linkedAt': new Date(), phoneVerifiedAt: new Date() },
  );
  return p;
}

/** Moliya + ota-ona yoqilgan maktab, dekabrdan shartnoma (1 000 000), to'lovchi p1 (+ p2 boshqa havola) */
export async function setupFinanceNotify(
  opts: { finance?: Record<string, unknown>; parents?: Record<string, unknown> } = {},
  slug = 'a',
) {
  at(D('08'));
  const w = await financeWorld(slug);
  if (opts.finance) await setFinance(w.school.id, opts.finance);
  await enableParents(w.school.id, { showFinance: true, ...opts.parents });
  const p1 = await tgParent('+998901000001', 1001);
  const p2 = await tgParent('+998901000002', 1002);
  const s1 = w.students[0]!;
  const l1 = await linkParent(p1.id, s1, { isPayer: true });
  const l2 = await linkParent(p2.id, s1, { isPayer: false });
  const c = await makeActiveContract(w.tokens.admin, w, { startDate: '2026-12-01' });
  await Contract.updateOne({ _id: c.id }, { payerLinkId: l1.id });
  const api = fin(w.tokens.admin);
  const pay = async (amount: number, over: Record<string, unknown> = {}) => {
    const r = await api.post('/payments', payBody(s1.id, amount, over));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    await financeEventsIdle();
    return r.body.data as { id: string; receiptNo: string };
  };
  return { w, p1, p2, s1, l1, l2, c, api, pay };
}
export type FinanceNotifyCtx = Awaited<ReturnType<typeof setupFinanceNotify>>;

/** Rejali yugurish: xotira belgisi tozalanadi, vaqt qotiriladi; navbat yuboriladi */
export async function runReminders(iso: string) {
  at(iso);
  resetFinanceReminderMemory();
  const stats = await runFinanceReminders(clock.now());
  await processParentOutboxOnce(new Date(clock.now().getTime() + 1000));
  return stats;
}

export const flushOutbox = () => processParentOutboxOnce(new Date(clock.now().getTime() + 1000));
export const outboxCount = () => ParentTelegramOutbox.countDocuments();
