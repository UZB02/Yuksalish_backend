import { createHash } from 'crypto';
import type { ClientSession } from 'mongoose';
import { AppError } from '../../core/errors';
import { BulkOperation, type BulkKind, type BulkOperationDoc } from '../../models/BulkOperation';
import { FinanceCounter, type CounterKind } from '../../models/FinanceCounter';
import { isDuplicateKeyError } from '../../utils/helpers';

/** Bitta ommaviy operatsiyada eng ko'pi bilan shuncha shartnoma */
export const BULK_LIMIT = 500;

/** Kalitlari tartiblangan JSON: bir xil mazmun doim bir xil xesh beradi */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export const hashOf = (v: unknown): string =>
  createHash('sha256').update(canon(v)).digest('hex');

export const sortedIds = (ids: string[]): string[] => [...new Set(ids)].sort();

/** Natija shakli (create/amend uchun bir xil): operatsiya id, takrormi, natija */
export const bulkResponse = (op: BulkOperationDoc, idempotent: boolean) => ({
  operationId: op.id as string,
  kind: op.kind,
  idempotent,
  createdAt: op.createdAt,
  result: op.result,
});

export const findOperation = (schoolId: string, key: string, session?: ClientSession) =>
  BulkOperation.findOne({ schoolId, idempotencyKey: key }).session(session ?? null);

/** Takror tasdiq: kalit va kirish mos bo'lsa birinchi natija, aks holda 409 */
export function replayOrConflict(op: BulkOperationDoc, kind: BulkKind, inputHash: string) {
  if (op.kind !== kind || op.inputHash !== inputHash)
    throw AppError.conflict("Idempotentlik kaliti boshqa so'rov bilan ishlatilgan");
  return bulkResponse(op, true);
}

/** BulkOperation {schoolId, idempotencyKey} unique to'qnashuvimi (boshqa unique emas) */
export function isBulkKeyRace(err: unknown): boolean {
  if (!isDuplicateKeyError(err)) return false;
  const kp = ((err as { keyPattern?: Record<string, unknown> }).keyPattern ?? {}) as Record<
    string,
    unknown
  >;
  // LedgerEntry ham {schoolId, idempotencyKey} unique: kolleksiya nomi bilan ajratiladi
  return (
    !!kp.idempotencyKey && /bulkoperations/i.test(String((err as { message?: string }).message))
  );
}

/** `$inc: n` bilan n ta ketma-ket raqam ajratadi; birinchi raqamni qaytaradi */
export async function reserveSeq(
  schoolId: string,
  kind: CounterKind,
  key: string,
  n: number,
  session: ClientSession,
): Promise<number> {
  const c = await FinanceCounter.findOneAndUpdate(
    { schoolId, kind, key },
    { $inc: { seq: n } },
    { upsert: true, returnDocument: 'after', session },
  );
  return (c as NonNullable<typeof c>).seq - n + 1;
}
