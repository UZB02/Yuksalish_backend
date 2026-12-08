import { z } from 'zod';

export const PARENTS_KEY = 'parents';

export const ABSENCE_NOTIFY_MODES = ['immediate', 'delayed', 'end_of_day', 'off'] as const;

export const GRADE_NOTIFY_MODES = ['digest', 'instant', 'low_instant', 'off'] as const;
export type GradeNotifyMode = (typeof GRADE_NOTIFY_MODES)[number];

/** HH:mm (24 soat, Asia/Tashkent) */
export const HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface ParentsSettings {
  /** Maktab uchun ota-ona kabineti yoqilganmi (standart: yo'q; faqat superadmin yoqadi) */
  enabled: boolean;
  /** Telegram raqam mosligi bo'yicha avtomatik bog'lash (P4 da ishlatiladi) */
  autoLinkByPhone: boolean;
  showGrades: boolean;
  showAttendance: boolean;
  showConduct: boolean;
  showExams: boolean;
  showRating: boolean;
  showTimetable: boolean;
  showHomeroom: boolean;
  showComments: boolean;
  showConductTeacher: boolean;
  showHomeroomPhone: boolean;
  showPhoto: boolean;
  /** Moliya bo'limi (qoldiq, to'lovlar, kvitansiya); standart o'chiq, faqat superadmin yoqadi. `finance.enabled` ham kerak */
  showFinance: boolean;
  /** O'quvchi ketgan/bitirgan bo'lsa: 'close' = ko'rinmaydi, 'keep' = ko'rinadi */
  afterLeave: 'close' | 'keep';
  showPastYears: boolean;
  /** Baho xabari: kunlik yakun (standart) / har baho / faqat "2" darhol + yakun / o'chiq */
  gradeNotify: GradeNotifyMode;
  /** Kunlik yakun vaqti (HH:mm). 21:00 dan keyin yoki 07:00 dan oldin bo'lsa yakun yuborilmaydi */
  digestTime: string;
  digestIncludeConduct: boolean;
  digestIncludeAttendance: boolean;
  /** Imtihon natijasi (natija ko'rsatish ruxsat etilganda) ota-onaga Telegram orqali */
  examNotify: boolean;
  /** Ichma-ich obyekt: mergeLayers sayoz, shuning uchun normalizeParents/getParentsSettings to'ldiradi */
  absenceNotify: {
    mode: (typeof ABSENCE_NOTIFY_MODES)[number];
    delayMinutes: number;
    /** `end_of_day` rejimida yuborish vaqti (HH:mm, Asia/Tashkent) */
    endOfDayTime: string;
  };
}

export const PARENTS_DEFAULTS: ParentsSettings = {
  enabled: false,
  autoLinkByPhone: true,
  showGrades: true,
  showAttendance: true,
  showConduct: true,
  showExams: true,
  showRating: true,
  showTimetable: true,
  showHomeroom: true,
  showComments: false,
  showConductTeacher: false,
  showHomeroomPhone: true,
  showPhoto: true,
  showFinance: false,
  afterLeave: 'close',
  showPastYears: false,
  gradeNotify: 'digest',
  digestTime: '19:00',
  digestIncludeConduct: true,
  digestIncludeAttendance: true,
  examNotify: true,
  absenceNotify: { mode: 'delayed', delayMinutes: 15, endOfDayTime: '15:00' },
};

export const parentsValuesSchema = z.object({
  enabled: z.boolean().optional(),
  autoLinkByPhone: z.boolean().optional(),
  showGrades: z.boolean().optional(),
  showAttendance: z.boolean().optional(),
  showConduct: z.boolean().optional(),
  showExams: z.boolean().optional(),
  showRating: z.boolean().optional(),
  showTimetable: z.boolean().optional(),
  showHomeroom: z.boolean().optional(),
  showComments: z.boolean().optional(),
  showConductTeacher: z.boolean().optional(),
  showHomeroomPhone: z.boolean().optional(),
  showPhoto: z.boolean().optional(),
  showFinance: z.boolean().optional(),
  afterLeave: z.enum(['close', 'keep']).optional(),
  showPastYears: z.boolean().optional(),
  gradeNotify: z.enum(GRADE_NOTIFY_MODES).optional(),
  digestTime: z.string().regex(HHMM_REGEX).optional(),
  digestIncludeConduct: z.boolean().optional(),
  digestIncludeAttendance: z.boolean().optional(),
  examNotify: z.boolean().optional(),
  absenceNotify: z
    .object({
      mode: z.enum(ABSENCE_NOTIFY_MODES),
      delayMinutes: z.number().int().min(0).max(720).optional(),
      endOfDayTime: z
        .string()
        .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
        .optional(),
    })
    .optional(),
});

/** absenceNotify da yetishmayotgan kalitlarni standart bilan to'ldiradi (saqlashda ham, o'qishda ham) */
export function normalizeParents(values: Record<string, unknown>): Record<string, unknown> {
  if (!values.absenceNotify) return values;
  return {
    ...values,
    absenceNotify: {
      ...PARENTS_DEFAULTS.absenceNotify,
      ...(values.absenceNotify as Record<string, unknown>),
    },
  };
}
