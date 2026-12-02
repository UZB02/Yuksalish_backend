import { z } from 'zod';

export const PARENTS_KEY = 'parents';

export const ABSENCE_NOTIFY_MODES = ['immediate', 'delayed', 'end_of_day', 'off'] as const;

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
  /** O'quvchi ketgan/bitirgan bo'lsa: 'close' = ko'rinmaydi, 'keep' = ko'rinadi */
  afterLeave: 'close' | 'keep';
  showPastYears: boolean;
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
  afterLeave: 'close',
  showPastYears: false,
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
  afterLeave: z.enum(['close', 'keep']).optional(),
  showPastYears: z.boolean().optional(),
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
