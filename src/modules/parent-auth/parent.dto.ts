import type { ParentDoc } from '../../models/Parent';

/** Ota-onaning O'ZI uchun (telefon niqoblanmaydi). passwordHash, chatId hech qachon chiqmaydi */
export function toParentSelfDto(p: ParentDoc) {
  return {
    id: p.id as string,
    fullName: p.fullName,
    phone: p.phone,
    locale: p.locale,
    activatedAt: p.activatedAt,
    telegramLinked: !!p.telegram?.linkedAt,
  };
}
