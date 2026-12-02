import { AttendanceRecord } from '../../src/models/AttendanceRecord';
import { Parent } from '../../src/models/Parent';
import { ParentTelegramOutbox } from '../../src/models/ParentTelegramOutbox';
import { Setting } from '../../src/models/Setting';
import type { AttendanceCategory } from '../../src/modules/settings/attendance.settings';
import { parentEvents } from '../../src/modules/parent-notify/parent-notify.events';
import { processParentNotifyOnce } from '../../src/modules/parent-notify/parent-notify.worker';
import { processParentOutboxOnce } from '../../src/modules/telegram/telegram.parent-outbox';
import { clock } from '../../src/utils/clock';
import { makeStatus, makeStudent, makeSubject } from './index';
import { enableParents, linkParent, makeParent, setupSchool } from './parents';

/** Chorshanba 2026-11-18, Toshkent 12:00 (ish kuni, tungi soat emas) */
export const T0 = '2026-11-18T07:00:00Z';
export const DAY = '2026-11-18';
export const setNow = (iso = T0) => clock.set(() => new Date(iso));
export const at = (iso: string) => new Date(iso);

export type NotifyCfg = { mode?: string; delayMinutes?: number; endOfDayTime?: string };

/** Maktab (parents yoqilgan) + o'quvchi + Telegramga ulangan ota-ona + davomat yozuvi yordamchilari */
export async function notifyWorld(
  cfg: NotifyCfg = { mode: 'immediate' },
  chatId = 111,
  phone = '+998901234567',
) {
  const w = await setupSchool(`n${Math.random().toString(36).slice(2, 7)}`, { enabled: false });
  await enableParents(w.school.id, { absenceNotify: cfg });
  const parent = await makeParent({ phone, password: null });
  await Parent.updateOne(
    { _id: parent.id },
    { 'telegram.chatId': chatId, 'telegram.linkedAt': new Date(), phoneVerifiedAt: new Date() },
  );
  const link = await linkParent(parent.id, w.student);
  const statuses = {
    present: await makeStatus('Keldi', 'present'),
    late: await makeStatus('Kechikdi', 'late'),
    excused: await makeStatus('Sababli', 'absent_excused'),
    absent: await makeStatus('Sababsiz', 'absent_unexcused'),
  };
  const math = await makeSubject('Matematika');
  const phys = await makeSubject('Fizika');
  const catStatus: Record<AttendanceCategory, (typeof statuses)['present']> = {
    present: statuses.present,
    late: statuses.late,
    absent_excused: statuses.excused,
    absent_unexcused: statuses.absent,
  };

  /** Yozuvni qo'yadi/yangilaydi/o'chiradi va hodisani yuboradi (API dagi kabi, lekin kutiladi) */
  async function set(
    student: { id: string; _id: unknown; classId?: unknown },
    category: AttendanceCategory | 'delete',
    opts: { lessonNo?: number; minutes?: number; subjectId?: string | null; date?: string } = {},
  ) {
    const date = opts.date ?? DAY;
    const lessonNo = opts.lessonNo ?? 0;
    const filter = { schoolId: w.school.id, studentId: student.id, date, lessonNo, isDeleted: false };
    if (category === 'delete') {
      await AttendanceRecord.updateOne(filter, { isDeleted: true });
    } else {
      const st = catStatus[category];
      const patch = {
        statusId: st._id,
        category,
        minutesLate: opts.minutes ?? null,
        subjectId: opts.subjectId ?? null,
      };
      const res = await AttendanceRecord.updateOne(filter, patch);
      if (!res.matchedCount) {
        await AttendanceRecord.create({
          ...filter,
          ...patch,
          classId: w.cls._id,
          academicYearId: w.year._id,
          markedBy: w.admin._id,
          updatedBy: w.admin._id,
        });
      }
    }
    await parentEvents.attendanceChanged({
      schoolId: w.school.id,
      records: [{ studentId: student.id, date, lessonNo }],
    });
  }

  /** Worker + outbox bir marta; yuborilgan matnlar */
  async function flush(nowIso?: string) {
    const now = nowIso ? at(nowIso) : clock.now();
    await processParentNotifyOnce(now);
    return processParentOutboxOnce(new Date(now.getTime() + 1000));
  }
  const rows = () => ParentTelegramOutbox.find().sort({ _id: 1 });
  const setCfg = (value: Record<string, unknown>) =>
    Setting.updateOne({ scope: 'school', schoolId: w.school.id, key: 'parents' }, { value });
  /** Shu ota-onaning ikkinchi farzandi */
  const extraChild = async (name: string) => {
    const st = await makeStudent(w.school.id, w.cls.id, name);
    await linkParent(parent.id, st);
    return st;
  };
  return { ...w, parent, link, statuses, math, phys, set, flush, rows, setCfg, extraChild };
}
