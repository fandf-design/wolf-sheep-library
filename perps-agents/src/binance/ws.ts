import type { Logger } from '../log.ts';

/**
 * Combined-stream websocket with reconnect. Binance drops connections after 24h and sends
 * pings every few minutes (Node's WebSocket answers pings automatically). A watchdog
 * reconnects if no message arrives for `staleMs`.
 */
export class StreamClient {
  private readonly base: string;
  private readonly streams: string[];
  private readonly onMessage: (stream: string, data: unknown) => void;
  private readonly logger: Logger;
  private readonly staleMs: number;
  private ws: WebSocket | null = null;
  private lastMsg = 0;
  private attempts = 0;
  private stopped = false;
  private watchdog: NodeJS.Timeout | null = null;

  constructor(base: string, streams: string[], onMessage: (stream: string, data: unknown) => void, logger: Logger, staleMs = 60_000) {
    this.base = base;
    this.streams = streams;
    this.onMessage = onMessage;
    this.logger = logger;
    this.staleMs = staleMs;
  }

  start(): void {
    this.stopped = false;
    this.connect();
    this.watchdog = setInterval(() => {
      if (this.ws && Date.now() - this.lastMsg > this.staleMs) {
        this.logger.log('warn', 'ws', 'stream stale, reconnecting');
        this.ws.close();
      }
    }, this.staleMs / 2);
  }

  stop(): void {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    this.ws?.close();
  }

  private connect(): void {
    const url = `${this.base}/stream?streams=${this.streams.join('/')}`;
    const ws = new WebSocket(url);
    this.ws = ws;
    this.lastMsg = Date.now();
    ws.onopen = () => {
      this.attempts = 0;
      this.logger.log('info', 'ws', 'connected', { streams: this.streams.length });
    };
    ws.onmessage = (ev) => {
      this.lastMsg = Date.now();
      try {
        const msg = JSON.parse(String(ev.data)) as { stream?: string; data?: unknown };
        if (msg.stream) this.onMessage(msg.stream, msg.data);
      } catch (e) {
        this.logger.log('warn', 'ws', 'bad message', { error: String(e) });
      }
    };
    ws.onerror = () => this.logger.log('warn', 'ws', 'socket error');
    ws.onclose = () => {
      if (this.stopped) return;
      const delay = Math.min(30_000, 1000 * 2 ** this.attempts++);
      this.logger.log('warn', 'ws', 'closed, reconnecting', { delayMs: delay });
      setTimeout(() => this.connect(), delay);
    };
  }
}
