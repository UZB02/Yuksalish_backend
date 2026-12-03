import { Schema, type SchemaTypeOptions } from 'mongoose';
import { MAX_SOM } from '../utils/money';

/** 'YYYY-MM' */
export const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
/** 'YYYY-MM-DD' (shakl tekshiruvi; kalendar to'g'riligi servis/zod da) */
export const DATE_STR_RE = /^\d{4}-\d{2}-\d{2}$/;

const somValidator = (min: number) => ({
  validator: (v: unknown) =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= MAX_SOM,
  message: "Summa butun son bo'lishi va chegarada bo'lishi kerak (kasr/NaN rad etiladi)",
});

/** Butun so'm, 0..1e12 (kasr, NaN, Infinity rad etiladi) */
export const somPath = (extra: SchemaTypeOptions<number> = {}): SchemaTypeOptions<number> => ({
  type: Number,
  required: true,
  validate: somValidator(0),
  ...extra,
});

/** Ishorali butun so'm: -1e12..1e12 */
export const signedSomPath = (
  extra: SchemaTypeOptions<number> = {},
): SchemaTypeOptions<number> => ({
  type: Number,
  required: true,
  validate: somValidator(-MAX_SOM),
  ...extra,
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const periodPath = (required = true): SchemaTypeOptions<any> => ({
  type: String,
  required,
  ...(required ? {} : { default: null }),
  match: PERIOD_RE,
});

const reject = (what: string) => () => {
  throw new Error(
    `${what} o'zgarmas: yozuvni o'zgartirish/o'chirish mumkin emas (storno/adjustment ishlating)`,
  );
};

/**
 * O'ZGARMAS KOLLEKSIYA: faqat yaratish mumkin. Mongoose orqali har qanday update/replace/delete,
 * mavjud hujjat save()/deleteOne() va bulkWrite (insertOne dan boshqa) xato bilan to'xtatiladi.
 * Eslatma: `Model.collection.*` (native driver) mongoose hook'laridan o'tmaydi: u faqat servis ichida
 * (storno `reversedById`, maktabni o'chirish) ataylab ishlatiladi.
 */
export function immutableCollection(schema: Schema, what: string): void {
  const stop = reject(what);
  schema.pre(
    [
      'updateOne',
      'updateMany',
      'findOneAndUpdate',
      'findOneAndReplace',
      'replaceOne',
      'deleteOne',
      'deleteMany',
      'findOneAndDelete',
    ],
    { query: true, document: false },
    stop,
  );
  schema.pre(['updateOne', 'deleteOne'], { query: false, document: true }, stop);
  schema.pre('save', function () {
    if (!this.isNew) stop();
  });
  schema.pre('bulkWrite', function (ops: unknown) {
    const list = Array.isArray(ops) ? ops : [];
    for (const op of list) {
      const keys = Object.keys((op ?? {}) as object);
      if (keys.length !== 1 || keys[0] !== 'insertOne') stop();
    }
  });
}
