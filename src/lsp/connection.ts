import type { Readable, Writable } from 'node:stream';

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export class JsonRpcResponseError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(method: string, error: JsonRpcErrorObject) {
    super(`LSP ${method} failed (${error.code}): ${error.message}`);
    this.name = 'JsonRpcResponseError';
    this.code = error.code;
    this.data = error.data;
  }
}

export type NotificationHandler = (params: unknown) => void;
export type ServerRequestHandler = (params: unknown) => unknown | Promise<unknown>;

interface PendingRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer?: NodeJS.Timeout;
  readonly cleanupAbort?: () => void;
}

const HEADER_DELIMITER = Buffer.from('\r\n\r\n', 'ascii');
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/**
 * Byte-accurate JSON-RPC 2.0 / LSP framing over Node streams (`Content-Length: <bytes>\r\n\r\n`).
 */
export class LspConnection {
  private readonly input: Readable;
  private readonly output: Writable;
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly notificationHandlers = new Map<string, Set<NotificationHandler>>();
  private readonly requestHandlers = new Map<string, ServerRequestHandler>();
  private readonly closeHandlers = new Set<(error?: Error) => void>();

  constructor(input: Readable, output: Writable) {
    this.input = input;
    this.output = output;

    this.input.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      this.onData(buf);
    });
    this.input.on('end', () => this.handleClose());
    this.input.on('close', () => this.handleClose());
    this.input.on('error', (error: Error) => this.handleClose(error));
    this.output.on('error', (error: Error) => this.handleClose(error));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onNotification(method: string, handler: NotificationHandler): () => void {
    let set = this.notificationHandlers.get(method);
    if (!set) {
      set = new Set();
      this.notificationHandlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
    };
  }

  onRequest(method: string, handler: ServerRequestHandler): void {
    this.requestHandlers.set(method, handler);
  }

  onClose(handler: (error?: Error) => void): () => void {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  sendNotification(method: string, params?: unknown): void {
    if (this.closed) return;
    const payload: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
    };
    if (params !== undefined) {
      payload['params'] = params;
    }
    this.writeMessage(payload);
  }

  sendRequest<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`Cannot send LSP request '${method}': connection is closed`));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`LSP request '${method}' was cancelled`));
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let cleanupAbort: (() => void) | undefined;

      const cancelPending = (reason: Error): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        this.sendNotification('$/cancelRequest', { id });
        reject(reason);
      };

      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          cancelPending(new Error(`LSP request '${method}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref();
      }

      if (signal) {
        const onAbort = (): void => {
          cancelPending(new Error(`LSP request '${method}' was cancelled`));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        ...(timer ? { timer } : {}),
        ...(cleanupAbort ? { cleanupAbort } : {}),
      });

      const payload: Record<string, unknown> = {
        jsonrpc: '2.0',
        id,
        method,
      };
      if (params !== undefined) {
        payload['params'] = params;
      }

      try {
        this.writeMessage(payload);
      } catch (error) {
        const entry = this.pending.get(id);
        if (entry?.timer) clearTimeout(entry.timer);
        entry?.cleanupAbort?.();
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    this.handleClose();
  }

  private writeMessage(message: Record<string, unknown>): void {
    const json = JSON.stringify(message);
    const body = Buffer.from(json, 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    this.output.write(Buffer.concat([header, body]));
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_FRAME_BYTES + 4096) {
      this.handleClose(new Error(`LSP receive buffer exceeded ${MAX_FRAME_BYTES} bytes`));
      return;
    }

    while (true) {
      const headerEnd = this.buffer.indexOf(HEADER_DELIMITER);
      if (headerEnd === -1) return;

      const headerText = this.buffer.subarray(0, headerEnd).toString('ascii');
      const contentLength = parseContentLength(headerText);
      const bodyStart = headerEnd + HEADER_DELIMITER.length;

      if (contentLength === undefined) {
        this.buffer = this.buffer.subarray(bodyStart);
        continue;
      }

      if (contentLength > MAX_FRAME_BYTES) {
        this.handleClose(
          new Error(`LSP frame Content-Length ${contentLength} exceeds max ${MAX_FRAME_BYTES}`),
        );
        return;
      }

      const messageEnd = bodyStart + contentLength;
      if (this.buffer.length < messageEnd) return;

      const bodyText = this.buffer.subarray(bodyStart, messageEnd).toString('utf8');
      this.buffer = this.buffer.subarray(messageEnd);

      try {
        const parsed: unknown = JSON.parse(bodyText);
        if (typeof parsed === 'object' && parsed !== null) {
          this.dispatchMessage(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore malformed JSON frames rather than crashing the broker.
      }
    }
  }

  private dispatchMessage(message: Record<string, unknown>): void {
    const hasId = 'id' in message && message['id'] !== undefined && message['id'] !== null;
    const method = typeof message['method'] === 'string' ? message['method'] : undefined;

    if (hasId && method === undefined) {
      const rawId = message['id'];
      const id = typeof rawId === 'number' ? rawId : Number(rawId);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.cleanupAbort?.();

      if ('error' in message && message['error'] !== undefined && message['error'] !== null) {
        const errObj = message['error'] as JsonRpcErrorObject;
        pending.reject(new JsonRpcResponseError(pending.method, errObj));
      } else {
        pending.resolve(message['result']);
      }
      return;
    }

    if (hasId && method !== undefined) {
      void this.handleServerRequest(message['id'] as string | number, method, message['params']);
      return;
    }

    if (method !== undefined) {
      const handlers = this.notificationHandlers.get(method);
      if (!handlers) return;
      for (const handler of handlers) {
        try {
          handler(message['params']);
        } catch {
          // Keep dispatching remaining listeners.
        }
      }
    }
  }

  private async handleServerRequest(
    id: string | number,
    method: string,
    params: unknown,
  ): Promise<void> {
    const handler = this.requestHandlers.get(method);
    if (!handler) {
      if (!this.closed) {
        this.writeMessage({ jsonrpc: '2.0', id, result: null });
      }
      return;
    }

    try {
      const result = await handler(params);
      if (!this.closed) {
        this.writeMessage({ jsonrpc: '2.0', id, result: result ?? null });
      }
    } catch (error) {
      if (!this.closed) {
        this.writeMessage({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
  }

  private handleClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;

    const closeError = error ?? new Error('LSP connection closed');
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(closeError);
    }
    this.pending.clear();

    for (const handler of this.closeHandlers) {
      try {
        handler(error);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

function parseContentLength(headerText: string): number | undefined {
  for (const line of headerText.split('\r\n')) {
    const match = /^Content-Length\s*:\s*(\d+)\s*$/i.exec(line);
    if (match?.[1]) {
      return Number.parseInt(match[1], 10);
    }
  }
  return undefined;
}
