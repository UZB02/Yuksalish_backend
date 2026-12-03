import mongoose from 'mongoose';
import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';

/**
 * Moliya yozuvlari MongoDB tranzaksiyalariga tayanadi (replica set kerak).
 * Natija keshlanadi. Testlarda `vi.spyOn(financeRuntime, 'hasReplicaSet')` bilan almashtiriladi.
 */
export const financeRuntime = {
  cached: null as boolean | null,
  async hasReplicaSet(): Promise<boolean> {
    if (financeRuntime.cached !== null) return financeRuntime.cached;
    const db = mongoose.connection.db;
    if (!db) return false;
    const hello = (await db.admin().command({ hello: 1 })) as { setName?: string };
    financeRuntime.cached = typeof hello.setName === 'string' && hello.setName.length > 0;
    return financeRuntime.cached;
  },
  resetCache() {
    financeRuntime.cached = null;
  },
};

export async function assertReplicaSet(): Promise<void> {
  if (!(await financeRuntime.hasReplicaSet()))
    throw AppError.unavailable('Moliya uchun MongoDB replica set kerak');
}

/** Moliya servislari uchun kontekst (maktab + kim bajardi) */
export interface FinanceCtx {
  schoolId: string;
  actorId: string | null;
  actorType: 'user' | 'system';
  actorRole: 'superadmin' | 'school_admin' | null;
  permissions: string[];
  ip: string | null;
}

export function financeCtx(ctx: Ctx, schoolId: string): FinanceCtx {
  const role = ctx.actor.role === 'superadmin' ? 'superadmin' : 'school_admin';
  return {
    schoolId,
    actorId: ctx.actor.id,
    actorType: 'user',
    actorRole: role,
    permissions: ctx.actor.permissions,
    ip: ctx.ip ?? null,
  };
}

/** Cron / tizim amallari */
export const systemCtx = (schoolId: string): FinanceCtx => ({
  schoolId,
  actorId: null,
  actorType: 'system',
  actorRole: null,
  permissions: [],
  ip: null,
});

export const isSuperadminCtx = (c: FinanceCtx) => c.actorRole === 'superadmin';
export const canApprove = (c: FinanceCtx) =>
  c.actorRole === 'superadmin' || c.permissions.includes('finance.approve');
