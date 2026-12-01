import mongoose from 'mongoose';
import { describe, expect, it } from 'vitest';
import { Student } from '../src/models/Student';
import {
  buildPhoneReport,
  formatPhoneReport,
  loadPhoneReport,
  surnameKey,
  type PhoneReportRow,
} from '../src/modules/parents/phone-report';
import { makeClass, makeSchool, makeStudent, makeYear, useTestDb } from './helpers';

const row = (fullName: string, parentPhone: string | null, schoolId = 's1'): PhoneReportRow => ({
  schoolId,
  studentId: fullName,
  fullName,
  className: '7-A',
  parentPhone,
});

describe('surnameKey', () => {
  it('ayol va erkak familiyasi bitta oila', () => {
    expect(surnameKey('Karimova Madina')).toBe(surnameKey('Karimov Aziz'));
    expect(surnameKey('Aliyeva Nodira')).toBe(surnameKey('Aliyev Botir'));
    expect(surnameKey('Pushkina Olga')).toBe(surnameKey('Pushkin Ivan'));
    expect(surnameKey('Karimov Aziz')).not.toBe(surnameKey('Rahimov Aziz'));
  });
});

describe('buildPhoneReport (sof funksiya)', () => {
  it("toifalarni to'g'ri sanaydi", () => {
    const rep = buildPhoneReport(
      [
        row('Karimov Aziz', '90 123 45 67'),
        row('Karimova Madina', '+998901234567'), // aka-singil: bitta raqam
        row('Rahimov Ali', null),
        row('Saidov Vali', ''),
        row('Toshev Sardor', '12345'),
        row('Ivanov Petr', '+7 916 123 45 67'),
        row('Umarov Jasur', '901111111, 932222222'),
        row('Qodirov Bek', '71 234 56 78'), // shahar raqami
      ],
      new Map([['s1', 'Demo maktab']]),
    );
    const s = rep.schools[0];
    expect(s).toMatchObject({
      schoolName: 'Demo maktab',
      students: 8,
      empty: 2,
      valid: 3,
      notMobile: 1,
      invalid: 1,
      foreign: 1,
      multiple: 1,
      distinctPhones: 2,
      sharedPhones: 1,
      suspicious: [],
    });
    expect(s.problems.map((p) => p.issue).sort()).toEqual([
      'foreign',
      'invalid',
      'multiple',
      'not_mobile',
    ]);
    // Hisobotda raqam ochiq ko'rinmaydi
    expect(JSON.stringify(rep)).not.toMatch(/1234567|9161234567|2345678/);
  });

  it("shubhali: 3+ turli familiya yoki 5+ o'quvchi", () => {
    const rep = buildPhoneReport(
      [
        row('Karimov A', '901112233'),
        row('Rahimov B', '901112233'),
        row('Saidova C', '901112233'),
        ...['A', 'B', 'C', 'D', 'E'].map((n) => row(`Aliyev ${n}`, '935556677')),
        row('Toshev X', '977778899'),
        row('Tosheva Y', '977778899'),
      ],
      new Map([['s1', 'M']]),
    );
    const s = rep.schools[0];
    expect(s.suspicious.map((x) => x.students.length)).toEqual([5, 3]);
    expect(s.sharedPhones).toBe(1);
    expect(s.suspicious[0].phone).toBe('+99893*****77');
  });

  it('bir nechta maktabdagi umumiy raqam sanaladi', () => {
    const rep = buildPhoneReport(
      [row('Karimov A', '901234567', 's1'), row('Karimova B', '+998901234567', 's2')],
      new Map([
        ['s1', 'Birinchi'],
        ['s2', 'Ikkinchi'],
      ]),
    );
    expect(rep.crossSchoolPhones).toBe(1);
    expect(rep.schools.map((s) => s.schoolName)).toEqual(['Birinchi', 'Ikkinchi']);
  });

  it('matnli hisobot: details siz ism chiqmaydi', () => {
    const rep = buildPhoneReport([row('Toshev Sardor', '12345')], new Map([['s1', 'M']]));
    expect(formatPhoneReport(rep)).not.toContain('Toshev');
    expect(formatPhoneReport(rep, { details: true })).toContain(
      "Toshev Sardor (7-A): noto'g'ri format",
    );
  });
});

describe("loadPhoneReport (baza, faqat o'qish)", () => {
  useTestDb();

  it("faqat faol, o'chirilmagan o'quvchilar; maktab filtri; bazani o'zgartirmaydi", async () => {
    const a = await makeSchool('demo');
    const b = await makeSchool('boshqa');
    const ya = await makeYear(a.id);
    const yb = await makeYear(b.id);
    const ca = await makeClass(a.id, ya.id, '7-A');
    const cb = await makeClass(b.id, yb.id, '5-B');
    await makeStudent(a.id, ca.id, 'Karimov Aziz', { parentPhone: '901234567' });
    await makeStudent(a.id, ca.id, 'Karimova Madina', { parentPhone: '+998 90 123 45 67' });
    await makeStudent(a.id, ca.id, "O'chirilgan", { parentPhone: '931111111', isDeleted: true });
    await makeStudent(a.id, ca.id, 'Bitirgan', { parentPhone: '932222222', status: 'graduated' });
    await makeStudent(b.id, cb.id, 'Karimov Sardor', { parentPhone: '998901234567' });

    const before = await Student.find().sort({ _id: 1 }).lean();
    const collectionsBefore = (await mongoose.connection.db!.listCollections().toArray()).length;

    const all = await loadPhoneReport();
    expect(all.schools).toHaveLength(2);
    const demo = all.schools.find((s) => s.schoolName === 'Maktab demo')!;
    expect(demo).toMatchObject({ students: 2, valid: 2, distinctPhones: 1, sharedPhones: 1 });
    expect(all.crossSchoolPhones).toBe(1);

    const one = await loadPhoneReport({ schoolSlug: 'DEMO' });
    expect(one.schools.map((s) => s.schoolName)).toEqual(['Maktab demo']);
    expect((await loadPhoneReport({ schoolSlug: 'yoq' })).schools).toEqual([]);

    expect(await Student.find().sort({ _id: 1 }).lean()).toEqual(before);
    expect((await mongoose.connection.db!.listCollections().toArray()).length).toBe(
      collectionsBefore,
    );
  });
});
