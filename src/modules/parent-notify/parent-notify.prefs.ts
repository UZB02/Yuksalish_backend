import { z } from 'zod';
import { Parent } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
import { AppError } from '../../core/errors';
import { childNotFound, listVisibleChildren, type ResolvedChild } from '../parent/parent.access';
import { isId } from '../../utils/helpers';

/** Ota-ona Telegram xabar sozlamalari: umumiy (`Parent.notifyPrefs`) va farzand bo'yicha (`ParentLink.notify`) */
export interface NotifyPrefsDto {
  telegramLinked: boolean;
  attendance: boolean;
  children: {
    linkId: string;
    fullName: string;
    className: string | null;
    schoolName: string;
    attendance: boolean;
  }[];
}

export const notifyPrefsPatch = z
  .object({
    attendance: z.boolean().optional(),
    children: z
      .array(z.object({ linkId: z.string(), attendance: z.boolean() }).strict())
      .max(50)
      .optional(),
  })
  .strict()
  .refine((v) => v.attendance !== undefined || (v.children?.length ?? 0) > 0, {
    message: "Kamida bitta maydon kerak",
  });
export type NotifyPrefsPatch = z.infer<typeof notifyPrefsPatch>;

/** Davomat xabari ko'rinadigan farzandlar: maktab sozlamasida davomat o'chiq bo'lsa ro'yxatda yo'q */
const attendanceChildren = (kids: ResolvedChild[]) => kids.filter((k) => k.settings.showAttendance);

export async function getNotifyPrefs(parentId: string): Promise<NotifyPrefsDto> {
  const parent = await Parent.findById(parentId).select('notifyPrefs +telegram.chatId');
  if (!parent) throw AppError.unauthorized();
  const kids = attendanceChildren(await listVisibleChildren(parentId));
  const links = await ParentLink.find({ _id: { $in: kids.map((k) => k.linkId) }, parentId })
    .select('notify')
    .lean();
  const off = new Set(links.filter((l) => l.notify?.attendance === false).map((l) => String(l._id)));
  return {
    telegramLinked: typeof parent.telegram?.chatId === 'number',
    attendance: parent.notifyPrefs?.attendance !== false,
    children: kids.map((k) => ({
      linkId: k.linkId,
      fullName: k.fullName,
      className: k.className,
      schoolName: k.schoolName,
      attendance: !off.has(k.linkId),
    })),
  };
}

/** Begona/yaroqsiz linkId hamma holatda bir xil 404 (farzand topilmadi) */
export async function setNotifyPrefs(parentId: string, patch: NotifyPrefsPatch): Promise<void> {
  if (patch.children?.length) {
    const visible = new Set((await listVisibleChildren(parentId)).map((k) => k.linkId));
    for (const c of patch.children) if (!isId(c.linkId) || !visible.has(c.linkId)) throw childNotFound();
  }
  if (patch.attendance !== undefined) {
    await Parent.updateOne({ _id: parentId }, { $set: { 'notifyPrefs.attendance': patch.attendance } });
  }
  for (const c of patch.children ?? []) {
    await ParentLink.updateOne(
      { _id: c.linkId, parentId },
      { $set: { 'notify.attendance': c.attendance } },
    );
  }
}
