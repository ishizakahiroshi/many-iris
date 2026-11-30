// The handoff-candidate count on the improvements page, with when it was checked.
// check is the board's record of the VPS reading every Issue・PR to the end
// ({at, count, failedAt}, or null before the first one); live is the count in
// the list now. Before the first finished check the number means nothing, and
// after a failed one the list may hold a half-done import, so both show the
// last finished check instead of the list.
const when = at => new Date(at).toLocaleString('ja-JP');

export function candidateLine(check, live, format = when) {
  if (!check || !check.at) {
    return '引き継ぎ漏れの候補 未集計' + (check && check.failedAt ? '（' + format(check.failedAt) + ' の照合は失敗）' : '');
  }
  if (check.failedAt > check.at) {
    return '引き継ぎ漏れの候補 更新失敗（' + format(check.failedAt) + '）。前回 ' + format(check.at) + ' の照合では ' + check.count + ' 件';
  }
  return '引き継ぎ漏れの候補 ' + live + ' 件（' + format(check.at) + ' に照合）';
}
