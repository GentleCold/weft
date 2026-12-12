// What can be done with a session from more than one place.

import type { Session } from "../proto";
import { deleteSession } from "../state/hub";
import { confirm } from "../state/ui";
import { t } from "../strings";

/** Deletes a session once the user has said yes to losing it. */
export async function removeSession(session: Session): Promise<void> {
  const ask = session.worktree ? t.chat.deleteWorktreeConfirm : t.chat.deleteConfirm;
  if (await confirm(ask, t.chat.delete)) deleteSession(session.id);
}
