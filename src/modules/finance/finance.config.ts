import { FINANCE_DEFAULTS, FINANCE_KEY, normalizeFinance } from '../settings/finance.settings';
import type { FinanceSettings } from '../settings/finance.settings';
import { settingsService } from '../settings/settings.service';

/** Maktab uchun amaldagi moliya sozlamasi; ichma-ich obyektlar (rounding, midMonthRule) standart bilan to'ldiriladi */
export async function getFinanceSettings(schoolId: string): Promise<FinanceSettings> {
  const s = await settingsService.getEffective<Record<string, unknown>>(FINANCE_KEY, schoolId);
  return normalizeFinance({
    ...s,
    rounding: { ...FINANCE_DEFAULTS.rounding, ...((s.rounding as object) ?? {}) },
    midMonthRule: { ...FINANCE_DEFAULTS.midMonthRule, ...((s.midMonthRule as object) ?? {}) },
    fiscal: { ...FINANCE_DEFAULTS.fiscal, ...((s.fiscal as object) ?? {}) },
    reminders: { ...FINANCE_DEFAULTS.reminders, ...((s.reminders as object) ?? {}) },
    contractFields: { ...FINANCE_DEFAULTS.contractFields, ...((s.contractFields as object) ?? {}) },
    contract: { ...FINANCE_DEFAULTS.contract, ...((s.contract as object) ?? {}) },
    payme: { ...FINANCE_DEFAULTS.payme, ...((s.payme as object) ?? {}) },
  }) as unknown as FinanceSettings;
}
