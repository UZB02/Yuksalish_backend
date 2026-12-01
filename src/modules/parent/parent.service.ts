import { Types } from 'mongoose';
import type { ReqMeta } from '../../core/context';
import type { ParentRelation } from '../../models/ParentLink';
import { consumeInvite, invalidInviteError, peekInvite, releaseInvite } from '../parents/invites';
import { applyInviteLink, precheckInviteLink } from '../parents/links';
import { countVisibleChildren } from './parent.access';

export const parentCabinetService = {
  /** Tizimga kirgan ota-ona yangi taklif kodi bilan farzand qo'shadi. Farzand ma'lumoti qaytmaydi (P2) */
  async claimChild(
    parentId: string,
    input: { code: string; relation: ParentRelation },
    meta: ReqMeta,
  ) {
    const pid = new Types.ObjectId(parentId);
    const ctx = await peekInvite(input.code);
    const existing = await precheckInviteLink(pid, ctx.student._id);

    if (!(await consumeInvite(ctx.invite._id, pid))) throw invalidInviteError();
    let link;
    try {
      link = await applyInviteLink({
        parentId: pid,
        ctx,
        relation: input.relation,
        existing,
        ip: meta.ip,
      });
    } catch (e) {
      await releaseInvite(ctx.invite._id);
      throw e;
    }
    return { linkId: link.id as string, childrenCount: await countVisibleChildren(parentId) };
  },
};
