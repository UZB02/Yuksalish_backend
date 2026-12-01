import type { Role } from '../constants/roles';

export interface AuthUser {
  id: string;
  role: Role;
  schoolId: string | null;
  fullName: string;
  username: string;
  /** Samarali ruxsatlar (superadmin — hammasi, teacher — asosiy ruxsat bilan) */
  permissions: string[];
}

/** authenticateParent qo'yadi (ota-ona kabineti). `req.user` bilan HECH QACHON birga bo'lmaydi */
export interface AuthParent {
  id: string;
  phone: string;
  fullName: string;
  locale: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      parent?: AuthParent;
      /** Tenant middleware aniqlagan maktab */
      schoolId?: string;
    }
  }
}
