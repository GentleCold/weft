// The caller supplies a bounded prefix and the next characters. A caret
// inside an address or in the middle of a word must never replace a prefix.
export function mentionAt(before: string, after: string): string | undefined {
  if (after && !/^[\s,;:!?，。；：！？、）】」』”’)]|^\.(?:\s|$)/u.test(after)) return;
  return /(?:^|[\s,;:!?，。；：！？、（【「『“‘(])@([\p{L}\p{M}\p{N}_.-]{0,80})$/u.exec(before)?.[1];
}
