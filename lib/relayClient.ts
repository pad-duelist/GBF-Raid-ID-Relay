// lib/relayClient.ts (ブラウザ用)
// DO中継への WebSocket 接続。切断時は最後に受け取った連番（since）を付けて繋ぎ直すので、
// 切れていた間の投稿も再接続時に届く。

export type RelaySession = { url: string; token: string; exp: number };
export type RelayEvent = {
  type: "raid" | "pending" | "retract";
  seq: number;
  group: string;
  row: any;
};

type Options = {
  session: RelaySession;
  /** トークンの再取得。null = 中継は使えない（設定オフ・要ログイン・所属なし）、例外 = 一時的な失敗 */
  fetchSession: () => Promise<RelaySession | null>;
  onEvent: (event: RelayEvent) => void;
  /** fetchSession が null を返したとき。以後は再接続しない */
  onUnavailable: () => void;
};

const REFRESH_BEFORE_MS = 60 * 1000;
const PING_MS = 30 * 1000;
const MAX_BACKOFF_MS = 30 * 1000;

/** 接続を始め、止めるための関数を返す */
export function connectRelay({ session, fetchSession, onEvent, onUnavailable }: Options): () => void {
  let current = session;
  let ws: WebSocket | null = null;
  let since = 0;
  let failures = 0;
  let stopped = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;

  const closeSocket = () => {
    clearInterval(pingTimer);
    clearTimeout(refreshTimer);
    const old = ws;
    ws = null; // 以後、古い接続のイベントは無視される
    old?.close();
  };

  const stop = () => {
    stopped = true;
    clearTimeout(retryTimer);
    closeSocket();
  };

  const reconnect = () => {
    closeSocket();
    if (stopped) return;
    const delay = Math.min(1000 * 2 ** failures++, MAX_BACKOFF_MS);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => void open(), delay * (0.5 + Math.random() / 2));
  };

  const expiresIn = () => current.exp * 1000 - Date.now() - REFRESH_BEFORE_MS;

  const open = async () => {
    // 期限切れが近い、または接続を断られ続けているときはトークンを取り直す
    if (expiresIn() <= 0 || failures > 2) {
      try {
        const next = await fetchSession();
        if (stopped) return;
        if (!next) {
          stop();
          onUnavailable();
          return;
        }
        current = next;
      } catch (e) {
        console.warn("[relay] token refresh failed:", e);
        reconnect();
        return;
      }
    }

    closeSocket();
    const query = new URLSearchParams({ token: current.token, since: String(since) });
    const socket = new WebSocket(`${current.url.replace(/^http/, "ws")}/ws?${query}`);
    ws = socket;
    let waitingPong = false;

    // 所属の変更を反映するため、期限前に新しいトークンで繋ぎ直す
    refreshTimer = setTimeout(() => void open(), Math.max(expiresIn(), 1000));
    pingTimer = setInterval(() => {
      // 応答が無い、または切断処理が終わらないまま止まっている接続は見切って繋ぎ直す
      if (waitingPong || socket.readyState !== WebSocket.OPEN) {
        reconnect();
        return;
      }
      waitingPong = true;
      socket.send("ping");
    }, PING_MS);

    socket.onmessage = (ev) => {
      if (ws !== socket) return;
      waitingPong = false;
      if (ev.data === "pong") return;
      const msg = JSON.parse(ev.data);
      failures = 0;
      const events: RelayEvent[] = msg.type === "snapshot" ? msg.events : [msg];
      since = Math.max(since, msg.seq);
      events.forEach(onEvent);
    };
    socket.onclose = () => {
      if (ws === socket) reconnect();
    };
  };

  void open();
  return stop;
}
