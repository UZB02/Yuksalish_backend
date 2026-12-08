import request from 'supertest';
import { parentRouter } from '../../src/modules/parent/parent.routes';
import { app } from './index';
import { TODAY, type World } from './parent-world';

interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
}

/** Routerdan avtomatik: `/children/:linkId/...` ostidagi barcha GET yo'llar (yangi yo'l qo'shilsa ham qamraladi) */
export const childRoutes: string[] = (parentRouter.stack as unknown as Layer[])
  .filter(
    (l) =>
      l.route?.methods.get &&
      l.route.path.startsWith('/children/:linkId') &&
      // Moliya yo'llari sozlama yoqilmaguncha 404: ularni tests/parent-finance.test.ts tekshiradi
      !l.route.path.includes('/finance'),
  )
  .map((l) => (l.route as NonNullable<Layer['route']>).path);

/** Yo'l shablonini to'ldiradi; noma'lum parametr bo'lsa xato (yangi parametr kiritilsa test eslatadi) */
export function fillPath(w: World, template: string, linkId: string): string {
  const values: Record<string, string> = {
    linkId,
    subjectId: w.math.id,
    date: TODAY,
    attemptId: w.exams.score.a1Attempt.id,
  };
  return (
    '/api/v1/parent' +
    template.replace(/:(\w+)/g, (_m, k: string) => {
      if (!(k in values)) throw new Error(`parent-routes helper: noma'lum parametr :${k}`);
      return values[k];
    })
  );
}

export const getAs = (token: string, url: string) =>
  request(app)
    .get(url)
    .set({ Authorization: `Bearer ${token}` });
