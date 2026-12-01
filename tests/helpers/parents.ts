import request from 'supertest';
import { Parent } from '../../src/models/Parent';
import { ParentLink } from '../../src/models/ParentLink';
import { Setting } from '../../src/models/Setting';
import { createInvites, formatInviteCode } from '../../src/modules/parents/invites';
import { hashPassword } from '../../src/utils/password';
import { app, makeClass, makeSchool, makeStudent, makeUser, makeYear, PASSWORD } from './index';

export const PARENT_ORIGIN = 'http://localhost:5180';
export const PARENT_PASSWORD = 'Parent123';

export const parentBearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Maktabda ota-ona kabinetini yoqadi (`parents.enabled`) */
export const enableParents = (schoolId: string, extra: Record<string, unknown> = {}) =>
  Setting.create({
    scope: 'school',
    schoolId,
    key: 'parents',
    value: { enabled: true, ...extra },
  });

/** Maktab + yil + sinf + o'quvchilar + admin (parents.manage) */
export async function setupSchool(slug: string, opts: { enabled?: boolean } = {}) {
  const school = await makeSchool(slug);
  const year = await makeYear(school.id);
  const cls = await makeClass(school.id, year.id, '5-A');
  const admin = await makeUser({
    username: `admin_${slug}`,
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['parents.manage'],
  });
  if (opts.enabled !== false) await enableParents(school.id);
  const student = await makeStudent(school.id, cls.id, 'Karimov Aziz');
  return { school, year, cls, admin, student };
}

/** Taklif kodi yaratadi (formatlangan, masalan `ABCD-2345`) */
export async function makeCode(
  schoolId: string,
  studentId: string,
  createdBy: string,
  relation?: 'father' | 'mother' | 'guardian' | 'other',
) {
  const [inv] = await createInvites(schoolId, [studentId], {
    relation: relation ?? null,
    createdBy,
  });
  return formatInviteCode(inv.code);
}

export async function makeParent(opts: {
  phone: string;
  fullName?: string;
  password?: string | null;
  isActive?: boolean;
}) {
  return Parent.create({
    phone: opts.phone,
    fullName: opts.fullName ?? `Ota-ona ${opts.phone.slice(-4)}`,
    ...(opts.password === null
      ? {}
      : {
          passwordHash: await hashPassword(opts.password ?? PARENT_PASSWORD),
          activatedAt: new Date(),
        }),
    isActive: opts.isActive ?? true,
  });
}

export const linkParent = (
  parentId: string,
  student: { id: string; schoolId: unknown },
  extra: Record<string, unknown> = {},
) =>
  ParentLink.create({
    parentId,
    studentId: student.id,
    schoolId: String(student.schoolId),
    relation: 'mother',
    status: 'active',
    source: 'admin',
    ...extra,
  });

export async function parentLogin(phone: string, password = PARENT_PASSWORD) {
  const res = await request(app).post('/api/v1/parent-auth/login').send({ phone, password });
  return {
    res,
    token: res.body?.data?.accessToken as string,
    cookies: (res.headers['set-cookie'] ?? []) as unknown as string[],
  };
}

/** "parentRefresh=xxx; Path=..." qatoridan faqat name=value qismi */
export const parentCookie = (cookies: string[]) =>
  cookies.find((c) => c.startsWith('parentRefresh='))?.split(';')[0] ?? '';

export { PASSWORD };
