export const ErrorCodes = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INVALID_PASSWORD: 'INVALID_PASSWORD',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  /** Moliya: ehtimol takroriy to'lov (tasdiq bilan qayta yuboriladi) */
  PROBABLE_DUPLICATE: 'PROBABLE_DUPLICATE',
  /** Moliya: kassa kuni yopilgan */
  CASH_DAY_CLOSED: 'CASH_DAY_CLOSED',
  /** Moliya: qaytarish summasi avansdan katta */
  REFUND_EXCEEDS_ADVANCE: 'REFUND_EXCEEDS_ADVANCE',
  RATE_LIMITED: 'RATE_LIMITED',
  BAD_GATEWAY: 'BAD_GATEWAY',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  INTERNAL: 'INTERNAL',
} as const;
export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export interface ErrorDetail {
  path: string;
  message: string;
}

const STATUS: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  INVALID_PASSWORD: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PROBABLE_DUPLICATE: 409,
  CASH_DAY_CLOSED: 409,
  REFUND_EXCEEDS_ADVANCE: 409,
  RATE_LIMITED: 429,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  INTERNAL: 500,
};

export class AppError extends Error {
  readonly status: number;
  /** Ixtiyoriy qo'shimcha ma'lumot (javobda `error.data`): masalan, takroriy lidlar ro'yxati */
  data?: unknown;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: ErrorDetail[],
  ) {
    super(message);
    this.status = STATUS[code];
  }

  static validation(message = "Ma'lumotlar noto'g'ri", details?: ErrorDetail[]) {
    return new AppError('VALIDATION_ERROR', message, details);
  }
  /** Tasdiqlash paroli noto'g'ri: 400 (401 EMAS: admin frontend 401 da chiqarib yuboradi) */
  static invalidPassword(message = "Parol noto'g'ri") {
    return new AppError('INVALID_PASSWORD', message, [{ path: 'password', message }]);
  }
  static unauthorized(message = "Avtorizatsiyadan o'tilmagan") {
    return new AppError('UNAUTHORIZED', message);
  }
  static forbidden(message = "Bu amalni bajarishga ruxsat yo'q") {
    return new AppError('FORBIDDEN', message);
  }
  static notFound(message = 'Topilmadi') {
    return new AppError('NOT_FOUND', message);
  }
  static conflict(message: string, details?: ErrorDetail[]) {
    return new AppError('CONFLICT', message, details);
  }
  /** 409 + mijozga kerakli qo'shimcha ma'lumot (`error.data`) */
  static conflictWithData(message: string, data: unknown) {
    const e = new AppError('CONFLICT', message);
    e.data = data;
    return e;
  }
  /** Maxsus kodli 409 (frontend kod bo'yicha ajratadi) */
  static coded(
    code: 'PROBABLE_DUPLICATE' | 'CASH_DAY_CLOSED' | 'REFUND_EXCEEDS_ADVANCE',
    message: string,
    details?: ErrorDetail[],
  ) {
    return new AppError(code, message, details);
  }
  static badGateway(message: string) {
    return new AppError('BAD_GATEWAY', message);
  }
  static unavailable(message: string) {
    return new AppError('SERVICE_UNAVAILABLE', message);
  }
  static rateLimited(message = "So'rovlar juda ko'p. Keyinroq urinib ko'ring") {
    return new AppError('RATE_LIMITED', message);
  }
}
