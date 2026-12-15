import type { Role } from './roles';

export interface PermissionDef {
  key: string;
  group: string;
  label: string;
  roles: Exclude<Role, 'superadmin'>[];
}

// Ruxsatlar katalogi (superadmin hammasiga ega, shuning uchun roles ro'yxatida yo'q)
export const PERMISSION_CATALOG: PermissionDef[] = [
  {
    key: 'dashboard.view',
    group: 'Dashboard',
    label: "Dashboardni ko'rish",
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'classes.manage',
    group: 'Sinflar',
    label: 'Sinflarni boshqarish',
    roles: ['school_admin'],
  },
  {
    key: 'students.view',
    group: "O'quvchilar",
    label: "O'quvchilarni ko'rish",
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'students.manage',
    group: "O'quvchilar",
    label: "O'quvchilarni boshqarish",
    roles: ['school_admin'],
  },
  {
    key: 'teachers.manage',
    group: "O'qituvchilar",
    label: "O'qituvchilarni boshqarish",
    roles: ['school_admin'],
  },
  {
    key: 'teachers.activity',
    group: "O'qituvchilar",
    label: "O'qituvchilar faolligi: ko'rish, kalendar va ta'tillarni yuritish",
    roles: ['school_admin'],
  },
  {
    key: 'scores.create',
    group: 'Baholar',
    label: "Ball qo'yish",
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'scores.edit',
    group: 'Baholar',
    label: "Ballarni tahrirlash va o'chirish",
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'grades.create',
    group: 'Fan baholari',
    label: "Fan bahosi qo'yish",
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'grades.edit',
    group: 'Fan baholari',
    label: "Fan baholarini tahrirlash va o'chirish",
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'subjects.manage',
    group: 'Fanlar',
    label: 'Fanlarni boshqarish',
    roles: ['school_admin'],
  },
  {
    key: 'reports.view',
    group: 'Hisobotlar',
    label: "Hisobotlarni ko'rish",
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'reports.export',
    group: 'Hisobotlar',
    label: 'Hisobotlarni eksport qilish',
    roles: ['school_admin', 'teacher'],
  },
  { key: 'audit.view', group: 'Audit', label: "Audit logni ko'rish", roles: ['school_admin'] },
  {
    key: 'attendance.take',
    group: 'Davomat',
    label: 'Davomat olish',
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'attendance.edit',
    group: 'Davomat',
    label: 'Davomatni tahrirlash',
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'attendance.view',
    group: 'Davomat',
    label: "Davomat statistikasini ko'rish",
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'attendance.settings',
    group: 'Davomat',
    label: 'Davomat sozlamalari',
    roles: ['school_admin'],
  },
  {
    key: 'timetable.view',
    group: 'Dars jadvali',
    label: "Dars jadvalini ko'rish",
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'timetable.manage',
    group: 'Dars jadvali',
    label: 'Dars jadvalini boshqarish',
    roles: ['school_admin'],
  },
  {
    key: 'timetable.substitute',
    group: 'Dars jadvali',
    label: "O'rinbosar qo'yish va darsni bekor qilish",
    roles: ['school_admin'],
  },
  {
    key: 'exams.questions',
    group: 'Imtihonlar',
    label: 'Savollar bankini yuritish',
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'exams.manage',
    group: 'Imtihonlar',
    label: 'Imtihonlarni rejalashtirish va sozlash',
    roles: ['school_admin'],
  },
  {
    key: 'exams.grade',
    group: 'Imtihonlar',
    label: 'Esse javoblarini tekshirish',
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'exams.results',
    group: 'Imtihonlar',
    label: "Imtihon natijalarini ko'rish",
    roles: ['school_admin', 'teacher'],
  },
  {
    key: 'parents.manage',
    group: 'Ota-onalar',
    label: "Ota-onalar hisobi va farzandlarga bog'lashni boshqarish",
    roles: ['school_admin'],
  },
  {
    key: 'parents.announce',
    group: 'Ota-onalar',
    label: "Ota-onalarga e'lon yuborish (butun maktab, sinflar, o'quvchilar)",
    roles: ['school_admin'],
  },
  {
    key: 'parents.announce.class',
    group: 'Ota-onalar',
    label: "Ota-onalarga e'lon yuborish (faqat o'zi sinf rahbari bo'lgan sinflar)",
    roles: ['teacher'],
  },
  {
    key: 'finance.view',
    group: 'Moliya',
    label: "Moliya: qoldiq va tarixni ko'rish",
    roles: ['school_admin'],
  },
  {
    key: 'finance.cash',
    group: 'Moliya',
    label: "Moliya: to'lov qabul qilish (kassa)",
    roles: ['school_admin'],
  },
  {
    key: 'finance.manage',
    group: 'Moliya',
    label: 'Moliya: tarif, shartnoma va hisoblashni boshqarish',
    roles: ['school_admin'],
  },
  {
    key: 'finance.approve',
    group: 'Moliya',
    label: "Moliya: tasdiqlash (qayta hisob, adjustment, o'tgan oy shartnomasi)",
    roles: ['school_admin'],
  },
  {
    key: 'finance.reports',
    group: 'Moliya',
    label: 'Moliya: hisobotlar',
    roles: ['school_admin'],
  },
  {
    // Payme/Click kalitlarini kiritish (F5). Berish faqat superadmin: school-admins endpointlari superadmin-only (M5)
    key: 'finance.providers',
    group: 'Moliya',
    label: "Moliya: onlayn to'lov kalitlarini kiritish (Payme)",
    roles: ['school_admin'],
  },
  // Lidlar (qabul CRM). Barcha /leads/* endpointlari maktabda `leads.enabled` yoqilgan bo'lsagina ishlaydi
  {
    key: 'leads.view',
    group: 'Lidlar',
    label: "Lidlarni ko'rish (telefon to'liq)",
    roles: ['school_admin'],
  },
  {
    key: 'leads.manage',
    group: 'Lidlar',
    label: "Lidlarni boshqarish: yaratish, tahrir, bosqich, izoh, vazifa, mas'ul tayinlash",
    roles: ['school_admin'],
  },
  {
    key: 'leads.convert',
    group: 'Lidlar',
    label: "Lidni o'quvchiga aylantirish",
    roles: ['school_admin'],
  },
  {
    key: 'leads.reports',
    group: 'Lidlar',
    label: 'Lidlar hisobotlari va eksport',
    roles: ['school_admin'],
  },
];

export const ALL_PERMISSION_KEYS = PERMISSION_CATALOG.map((p) => p.key);

// O'qituvchida doim mavjud asosiy ruxsat.
// 'exams.questions' ham shu yerda: u faqat maktabda `exams.enabled` sozlamasi yoqilgan bo'lsa ishlaydi
// (barcha /exams/* endpointlari requireExamsEnabled bilan darvozalangan; o'chiq bo'lsa 403).
export const TEACHER_BASE_PERMISSIONS = [
  'scores.create',
  'grades.create',
  'attendance.take',
  'exams.questions',
];

// Rol uchun berilishi mumkin bo'lgan kalitlar
export function permissionsForRole(role: Role): string[] {
  if (role === 'superadmin') return ALL_PERMISSION_KEYS;
  return PERMISSION_CATALOG.filter((p) => p.roles.includes(role)).map((p) => p.key);
}
