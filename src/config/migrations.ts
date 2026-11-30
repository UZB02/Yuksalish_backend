import { SubjectGrade, LEGACY_GRADE_INDEX } from '../models/SubjectGrade';
import { ClassSubject, LEGACY_CLASS_SUBJECT_INDEX } from '../models/ClassSubject';
import { LessonOverride, LEGACY_OVERRIDE_INDEX } from '../models/LessonOverride';
import { ExamFile, LEGACY_EXAM_FILE_HASH_INDEX } from '../models/ExamFile';
import { logger } from '../core/logger';
import { User } from '../models/User';
import { rechainAllClasses } from '../modules/timetable/timetable.chain';

/** MongoDB: NamespaceNotFound (26) yoki IndexNotFound (27) */
const isMissing = (e: unknown) => {
  const code = (e as { code?: number } | null)?.code;
  return code === 26 || code === 27;
};

/**
 * Asosiy superadmin (owner) invarianti: faol owner yo'q bo'lsa, eng eski faol superadmin owner bo'ladi.
 * Idempotent: faol owner mavjud bo'lsa hech narsa qilmaydi. Faol bo'lmagan/superadmin bo'lmagan
 * "owner" belgilari tozalanadi (unique indeks yangisini yozishga yo'l qo'ymasligi uchun).
 * @returns yangi owner id si yoki null (o'zgarish bo'lmasa)
 */
export async function ensureOwnerSuperadmin(): Promise<string | null> {
  if (await User.exists({ isOwner: true, role: 'superadmin', isActive: true })) {
    // Ortiqcha belgilar (masalan roli o'zgargan) bo'lsa tozalanadi
    await User.updateMany(
      { isOwner: true, $or: [{ role: { $ne: 'superadmin' } }, { isActive: false }] },
      { $set: { isOwner: false } },
    );
    return null;
  }
  await User.updateMany({ isOwner: true }, { $set: { isOwner: false } });
  const oldest = await User.findOne({ role: 'superadmin', isActive: true }).sort({
    createdAt: 1,
    _id: 1,
  });
  if (!oldest) return null;
  const r = await User.updateOne({ _id: oldest._id }, { $set: { isOwner: true } });
  if (!r.modifiedCount) return null;
  logger.info({ userId: oldest.id }, 'Asosiy superadmin (owner) belgilandi');
  return oldest.id;
}

/**
 * Ishga tushishda bajariladigan idempotent migratsiyalar (ensureIndexes() chaqiradi).
 * P3: SubjectGrade kuniga bitta baho -> darsga bitta baho.
 *  1) eski hujjatlarga lessonNo = 0 yoziladi (yangi unique indeksda null va 0 farq qilmasligi uchun);
 *  2) eski unique indeks (student+subject+date) o'chiriladi — aks holda bir kunda ikkinchi baho rad etiladi;
 *  3) yangi indeksni keyin ensureIndexes() yaratadi.
 */
export async function runMigrations(): Promise<void> {
  await ensureOwnerSuperadmin();
  const col = SubjectGrade.collection;
  try {
    const r = await col.updateMany({ lessonNo: { $exists: false } }, { $set: { lessonNo: 0 } });
    if (r.modifiedCount) logger.info({ n: r.modifiedCount }, 'SubjectGrade.lessonNo = 0 yozildi');
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  try {
    await col.dropIndex(LEGACY_GRADE_INDEX);
    logger.info({ index: LEGACY_GRADE_INDEX }, "Eski SubjectGrade indeksi o'chirildi");
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  // Ko'p o'qituvchi: sinf+fan unique indeksi (bitta o'qituvchi) -> sinf+fan+o'qituvchi.
  // Eski indeks o'chirilmasa ikkinchi o'qituvchi biriktirilmaydi; yangisini ensureIndexes() yaratadi.
  try {
    await ClassSubject.collection.dropIndex(LEGACY_CLASS_SUBJECT_INDEX);
    logger.info({ index: LEGACY_CLASS_SUBJECT_INDEX }, "Eski ClassSubject indeksi o'chirildi");
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  // Dars almashtirishlari: bir slotda bir nechta dars bo'lishi mumkin -> unique (slot + target o'qituvchi).
  try {
    await LessonOverride.collection.dropIndex(LEGACY_OVERRIDE_INDEX);
    logger.info({ index: LEGACY_OVERRIDE_INDEX }, "Eski LessonOverride indeksi o'chirildi");
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  // "Fayl + kalit": eski schoolId+hash unique indeksi bir xil PDF ni boshqa imtihonga yuklashni to'sardi.
  try {
    await ExamFile.collection.dropIndex(LEGACY_EXAM_FILE_HASH_INDEX);
    logger.info({ index: LEGACY_EXAM_FILE_HASH_INDEX }, "Eski ExamFile indeksi o'chirildi");
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  // Eski qo'shimcha (extra) darslarning targeti = o'zining o'qituvchisi/fani (aniq hisoblanadi).
  // Eski substitute/replace/cancel yozuvlarida target qolmaydi (null): ular slotdagi birinchi darsga qo'llanadi.
  try {
    await LessonOverride.collection.updateMany(
      { type: 'extra', targetTeacherId: { $exists: false } },
      [{ $set: { targetTeacherId: '$teacherId', targetSubjectId: '$subjectId' } }],
    );
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  // Dars jadvali: "oxirgi faollashtirilgan versiya o'z validFrom idan boshlab g'olib" qoidasi.
  // Mavjud ma'lumotlardagi zanjirni qayta hisoblaydi (idempotent: ikkinchi marta hech narsa o'zgarmaydi).
  const chain = await rechainAllClasses();
  if (chain.replaced) {
    logger.info(
      { classes: chain.classes, replaced: chain.replaced },
      'Dars jadvali zanjiri qayta hisoblandi: versiyalar almashtirildi',
    );
  }
}
