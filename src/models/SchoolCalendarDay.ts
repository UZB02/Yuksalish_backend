import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const CALENDAR_SCOPES = ['global', 'school'] as const;
export type CalendarScope = (typeof CALENDAR_SCOPES)[number];
export const CALENDAR_KINDS = ['holiday', 'vacation', 'exam_week', 'other'] as const;
export type CalendarKind = (typeof CALENDAR_KINDS)[number];

/**
 * O'qituvchilar faolligi uchun kalendar: dam olish/ta'til/imtihon haftasi oralig'i (YYYY-MM-DD, ikkala chegara kiradi).
 * `global` (schoolId = null) — butun tarmoq, faqat superadmin yozadi; `school` — bitta maktab.
 */
export interface ISchoolCalendarDay {
  scope: CalendarScope;
  schoolId: Types.ObjectId | null;
  from: string;
  to: string;
  kind: CalendarKind;
  title: string;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type SchoolCalendarDayDoc = HydratedDocument<ISchoolCalendarDay>;

const schema = new Schema<ISchoolCalendarDay>(
  {
    scope: { type: String, enum: CALENDAR_SCOPES, required: true },
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', default: null },
    from: { type: String, required: true },
    to: { type: String, required: true },
    kind: { type: String, enum: CALENDAR_KINDS, default: 'holiday' },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

schema.index({ scope: 1, schoolId: 1, from: 1 });

export const SchoolCalendarDay = model<ISchoolCalendarDay>('SchoolCalendarDay', schema);
