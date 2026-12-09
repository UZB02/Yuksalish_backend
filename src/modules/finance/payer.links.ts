/**
 * To'lovchi havolasini tanlash (qarzdorlar ro'yxati va ota-ona moliya xabarlari uchun YAGONA qoida).
 * Tartib: shartnomadagi `payerLinkId` (agar ro'yxatda bo'lsa) -> `isPayer` havolalar -> (faqat `fallbackAll`)
 * o'quvchining barcha havolalari. Chaqiruvchi ro'yxatni oldindan filtrlaydi (masalan faqat faol havolalar).
 */
export interface PayerCandidate {
  _id: unknown;
  isPayer?: boolean | null;
}

export function selectPayerLinks<L extends PayerCandidate>(
  payerLinkId: unknown,
  links: L[],
  opts: { fallbackAll: boolean },
): L[] {
  if (payerLinkId) {
    const hit = links.find((l) => String(l._id) === String(payerLinkId));
    if (hit) return [hit];
  }
  const payers = links.filter((l) => l.isPayer);
  if (payers.length) return payers;
  return opts.fallbackAll ? links : [];
}
