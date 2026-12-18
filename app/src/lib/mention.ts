// The caller supplies a bounded prefix and the next characters. A caret
// inside an address or in the middle of a word must never replace a prefix.
export function mentionAt(before: string, after: string): string | undefined {
  if (after && !/^[\s,;:!?，。；：！？、）】」』”’)]|^\.(?:\s|$)/u.test(after)) return;
  const token = /(?:^|[\s,;:!?，。；：！？、（【「『“‘(\p{Script=Han}])[@＠]([\p{L}\p{M}\p{N}_.-]{0,80})$/u;
  return token.exec(before)?.[1];
}
