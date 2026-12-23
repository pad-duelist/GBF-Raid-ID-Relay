export function formatTimeAgo(date: Date): string {
  const diffMs = Date.now() - date.getTime();
  // 端末とサーバーの時計のずれで負になることがあるため 0 で止める
  const sec = Math.max(0, Math.floor(diffMs / 1000));

  if (sec < 60) return `${sec}秒前`;

  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分前`;

  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}時間前`;

  const day = Math.floor(hour / 24);
  return `${day}日前`;
}
