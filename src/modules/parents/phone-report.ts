/**
 * P0 (docs/OTA_ONA_REJA.md): `Student.parentPhone` sifati hisoboti.
 * FAQAT O'QIYDI: bazaga hech narsa yozmaydi. Ota-ona hisoblarini telefon orqali bog'lashdan oldin
 * qaysi raqamlar yaroqli, qaysilari shubhali ekanini ko'rsatadi.
 */
import { Types } from 'mongoose';
import { ClassModel } from '../../models/Class';
import { School } from '../../models/School';
import { Student } from '../../models/Student';
import { isUzMobile, maskPhoneValue, parseUzPhone, type PhoneIssue } from '../../utils/phone';
import { cleanText } from '../../utils/text';

/** Bitta raqam shuncha va undan ko'p o'quvchida bo'lsa — shubhali (masalan, o'qituvchi yoki maktab raqami) */
export const SUSPICIOUS_MIN_STUDENTS = 5;
/** Bitta raqam shuncha va undan ko'p turli familiyada bo'lsa — shubhali */
export const SUSPICIOUS_MIN_SURNAMES = 3;

export interface PhoneReportRow {
  schoolId: string;
  studentId: string;
  fullName: string;
  className: string;
  parentPhone: string | null;
}

interface StudentRef {
  fullName: string;
  className: string;
}

export interface PhoneProblem extends StudentRef {
  issue: Exclude<PhoneIssue, 'empty'> | 'not_mobile';
  /** Yashirilgan qiymat */
  value: string;
}

export interface SuspiciousPhone {
  phone: string; // yashirilgan
  students: StudentRef[];
}

export interface SchoolPhoneReport {
  schoolId: string;
  schoolName: string;
  students: number;
  empty: number;
  valid: number;
  invalid: number;
  foreign: number;
  multiple: number;
  /** Yaroqli, lekin mobil emas (shahar raqami bo'lishi mumkin) */
  notMobile: number;
  /** Yaroqli turli raqamlar soni (taxminan: shuncha ota-ona hisobi yaratiladi) */
  distinctPhones: number;
  /** Bir nechta o'quvchida uchraydigan (aka-uka, opa-singil) va shubhali bo'lmagan raqamlar */
  sharedPhones: number;
  suspicious: SuspiciousPhone[];
  problems: PhoneProblem[];
}

export interface PhoneReport {
  schools: SchoolPhoneReport[];
  /** Bir nechta maktabda uchraydigan raqamlar (bitta ota-ona — turli maktablardagi farzandlar) */
  crossSchoolPhones: number;
}

/** Familiya kaliti: "Karimova Madina" va "Karimov Aziz" bir xil oila hisoblanadi */
export function surnameKey(fullName: string): string {
  const first = cleanText(fullName).split(' ')[0]?.toLowerCase() ?? '';
  return first.replace(/(ov|ev|in|yev)a$/, '$1');
}

export function buildPhoneReport(
  rows: PhoneReportRow[],
  schoolNames: Map<string, string>,
): PhoneReport {
  const bySchool = new Map<string, PhoneReportRow[]>();
  for (const id of schoolNames.keys()) bySchool.set(id, []);
  for (const r of rows) {
    if (!bySchool.has(r.schoolId)) bySchool.set(r.schoolId, []);
    bySchool.get(r.schoolId)!.push(r);
  }

  const phoneSchools = new Map<string, Set<string>>();
  const schools: SchoolPhoneReport[] = [];

  for (const [schoolId, list] of bySchool) {
    const rep: SchoolPhoneReport = {
      schoolId,
      schoolName: schoolNames.get(schoolId) ?? schoolId,
      students: list.length,
      empty: 0,
      valid: 0,
      invalid: 0,
      foreign: 0,
      multiple: 0,
      notMobile: 0,
      distinctPhones: 0,
      sharedPhones: 0,
      suspicious: [],
      problems: [],
    };
    const byPhone = new Map<string, PhoneReportRow[]>();

    for (const r of list) {
      const { phone, issue } = parseUzPhone(r.parentPhone);
      const ref = { fullName: r.fullName, className: r.className };
      if (issue === 'empty') {
        rep.empty++;
        continue;
      }
      if (!phone) {
        rep[issue === 'foreign' ? 'foreign' : issue === 'multiple' ? 'multiple' : 'invalid']++;
        rep.problems.push({ ...ref, issue: issue!, value: maskPhoneValue(r.parentPhone ?? '') });
        continue;
      }
      rep.valid++;
      if (!isUzMobile(phone)) {
        rep.notMobile++;
        rep.problems.push({ ...ref, issue: 'not_mobile', value: maskPhoneValue(phone) });
      }
      if (!byPhone.has(phone)) byPhone.set(phone, []);
      byPhone.get(phone)!.push(r);
      if (!phoneSchools.has(phone)) phoneSchools.set(phone, new Set());
      phoneSchools.get(phone)!.add(schoolId);
    }

    rep.distinctPhones = byPhone.size;
    for (const [phone, students] of byPhone) {
      if (students.length < 2) continue;
      const surnames = new Set(students.map((s) => surnameKey(s.fullName)));
      if (students.length >= SUSPICIOUS_MIN_STUDENTS || surnames.size >= SUSPICIOUS_MIN_SURNAMES) {
        rep.suspicious.push({
          phone: maskPhoneValue(phone),
          students: students.map((s) => ({ fullName: s.fullName, className: s.className })),
        });
      } else {
        rep.sharedPhones++;
      }
    }
    rep.suspicious.sort((a, b) => b.students.length - a.students.length);
    schools.push(rep);
  }

  schools.sort((a, b) => a.schoolName.localeCompare(b.schoolName));
  const crossSchoolPhones = [...phoneSchools.values()].filter((s) => s.size > 1).length;
  return { schools, crossSchoolPhones };
}

/** Bazadan faol o'quvchilarni o'qiydi (faqat `find`, hech qanday yozuv yo'q) */
export async function loadPhoneReport(opts: { schoolSlug?: string } = {}): Promise<PhoneReport> {
  const schoolFilter = opts.schoolSlug ? { slug: opts.schoolSlug.toLowerCase() } : {};
  const schoolDocs = await School.find(schoolFilter).select('name').lean();
  const schoolNames = new Map(schoolDocs.map((s) => [String(s._id), s.name]));
  const schoolIds = schoolDocs.map((s) => s._id as Types.ObjectId);

  const students = await Student.find({
    schoolId: { $in: schoolIds },
    isDeleted: false,
    status: 'active',
  })
    .select('schoolId fullName classId parentPhone')
    .lean();

  const classIds = [...new Set(students.map((s) => String(s.classId)))];
  const classes = await ClassModel.find({ _id: { $in: classIds } })
    .select('name')
    .lean();
  const classNames = new Map(classes.map((c) => [String(c._id), c.name]));

  const rows: PhoneReportRow[] = students.map((s) => ({
    schoolId: String(s.schoolId),
    studentId: String(s._id),
    fullName: s.fullName,
    className: classNames.get(String(s.classId)) ?? '?',
    parentPhone: s.parentPhone ?? null,
  }));
  return buildPhoneReport(rows, schoolNames);
}

const pct = (n: number, total: number) => (total ? `${Math.round((n / total) * 100)}%` : '0%');

const ISSUE_LABEL: Record<PhoneProblem['issue'], string> = {
  invalid: "noto'g'ri format",
  foreign: 'chet el raqami',
  multiple: 'bir nechta raqam',
  not_mobile: 'mobil emas',
};

/** Matnli hisobot. `details` bo'lmasa o'quvchi ismlari chiqmaydi (faqat sonlar) */
export function formatPhoneReport(report: PhoneReport, opts: { details?: boolean } = {}): string {
  const out: string[] = ["Ota-ona telefonlari hisoboti (faqat faol o'quvchilar)", ''];
  for (const s of report.schools) {
    out.push(`== ${s.schoolName} ==`);
    out.push(`  O'quvchilar:            ${s.students}`);
    out.push(`  Telefon yo'q:           ${s.empty} (${pct(s.empty, s.students)})`);
    out.push(`  Yaroqli:                ${s.valid} (${pct(s.valid, s.students)})`);
    out.push(`    shundan mobil emas:   ${s.notMobile}`);
    out.push(`  Noto'g'ri format:       ${s.invalid}`);
    out.push(`  Chet el raqami:         ${s.foreign}`);
    out.push(`  Bir nechta raqam:       ${s.multiple}`);
    out.push(`  Turli raqamlar:         ${s.distinctPhones} (taxminiy ota-ona hisoblari)`);
    out.push(`  Aka-uka umumiy raqami:  ${s.sharedPhones}`);
    out.push(`  Shubhali raqamlar:      ${s.suspicious.length}`);
    if (opts.details) {
      for (const sp of s.suspicious) {
        out.push(`    ${sp.phone}: ${sp.students.length} o'quvchi`);
        for (const st of sp.students) out.push(`      - ${st.fullName} (${st.className})`);
      }
      if (s.problems.length) out.push('  Tuzatish kerak:');
      for (const p of s.problems) {
        out.push(`    - ${p.fullName} (${p.className}): ${ISSUE_LABEL[p.issue]}, ${p.value}`);
      }
    }
    out.push('');
  }
  out.push(`Bir nechta maktabda uchraydigan raqamlar: ${report.crossSchoolPhones}`);
  if (!opts.details) out.push("Ismlar bilan ko'rish uchun: --details");
  return out.join('\n');
}
