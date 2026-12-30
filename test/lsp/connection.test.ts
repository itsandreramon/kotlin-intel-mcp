import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { JsonRpcResponseError, LspConnection } from '../../src/lsp/connection.js';

function encodeFrame(payload: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}

function readNextFrame(stream: PassThrough): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let acc = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      acc = Buffer.concat([acc, chunk]);
      const delimiter = acc.indexOf('\r\n\r\n');
      if (delimiter === -1) return;
      const header = acc.subarray(0, delimiter).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      const len = Number.parseInt(match![1]!, 10);
      const bodyStart = delimiter + 4;
      if (acc.length < bodyStart + len) return;
      stream.off('data', onData);
      resolve(JSON.parse(acc.subarray(bodyStart, bodyStart + len).toString('utf8')) as Record<string, unknown>);
    };
    stream.on('data', onData);
  });
}

describe('LspConnection', () => {
  it('handles fragmented multi-byte UTF-8 frames and correlates out-of-order responses', async () => {
    const serverToClient = new PassThrough();
    const clientToServer = new PassThrough();
    const conn = new LspConnection(serverToClient, clientToServer);

    const p1 = conn.sendRequest<{ greeting: string }>('test/first', { name: 'Ümlaut 🚀' });
    const p2 = conn.sendRequest<{ count: number }>('test/second', { n: 2 });

    const frame2 = encodeFrame({ jsonrpc: '2.0', id: 2, result: { count: 42 } });
    const frame1 = encodeFrame({ jsonrpc: '2.0', id: 1, result: { greeting: 'Hallo Ümlaut 🚀' } });
    const combined = Buffer.concat([frame2, frame1]);

    // Feed 3 bytes at a time to stress-test partial header & multi-byte UTF-8 boundary handling.
    for (let offset = 0; offset < combined.length; offset += 3) {
      serverToClient.write(combined.subarray(offset, offset + 3));
    }

    await expect(p2).resolves.toEqual({ count: 42 });
    await expect(p1).resolves.toEqual({ greeting: 'Hallo Ümlaut 🚀' });
    conn.close();
  });

  it('maps JSON-RPC error payloads to JsonRpcResponseError', async () => {
    const serverToClient = new PassThrough();
    const clientToServer = new PassThrough();
    const conn = new LspConnection(serverToClient, clientToServer);

    const promise = conn.sendRequest('textDocument/diagnostic');
    serverToClient.write(
      encodeFrame({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32601, message: 'Method not found' },
      }),
    );

    await expect(promise).rejects.toBeInstanceOf(JsonRpcResponseError);
    conn.close();
  });

  it('replies to server-to-client requests and defaults unknown methods to null', async () => {
    const serverToClient = new PassThrough();
    const clientToServer = new PassThrough();
    const conn = new LspConnection(serverToClient, clientToServer);

    conn.onRequest('workspace/configuration', () => [{ ok: true }]);

    const response1Promise = readNextFrame(clientToServer);
    serverToClient.write(
      encodeFrame({ jsonrpc: '2.0', id: 99, method: 'workspace/configuration', params: { items: [{}] } }),
    );
    expect(await response1Promise).toEqual({ jsonrpc: '2.0', id: 99, result: [{ ok: true }] });

    const response2Promise = readNextFrame(clientToServer);
    serverToClient.write(
      encodeFrame({ jsonrpc: '2.0', id: 100, method: 'window/workDoneProgress/create', params: {} }),
    );
    expect(await response2Promise).toEqual({ jsonrpc: '2.0', id: 100, result: null });

    conn.close();
  });

  it('sends $/cancelRequest and rejects when a request times out', async () => {
    const serverToClient = new PassThrough();
    const clientToServer = new PassThrough();
    const conn = new LspConnection(serverToClient, clientToServer);

    const received: Array<Record<string, unknown>> = [];
    let buf = Buffer.alloc(0);
    clientToServer.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const delim = buf.indexOf('\r\n\r\n');
        if (delim === -1) break;
        const len = Number.parseInt(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, delim).toString('ascii'))![1]!, 10);
        if (buf.length < delim + 4 + len) break;
        received.push(JSON.parse(buf.subarray(delim + 4, delim + 4 + len).toString('utf8')) as Record<string, unknown>);
        buf = buf.subarray(delim + 4 + len);
      }
    });

    await expect(conn.sendRequest('textDocument/hover', {}, 30)).rejects.toThrow(/timed out/);
    expect(received.some((m) => m['method'] === '$/cancelRequest')).toBe(true);
    conn.close();
  });

  it('sends $/cancelRequest and rejects when AbortSignal is aborted', async () => {
    const serverToClient = new PassThrough();
    const clientToServer = new PassThrough();
    const conn = new LspConnection(serverToClient, clientToServer);

    const received: Array<Record<string, unknown>> = [];
    let buf = Buffer.alloc(0);
    clientToServer.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const delim = buf.indexOf('\r\n\r\n');
        if (delim === -1) break;
        const len = Number.parseInt(
          /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, delim).toString('ascii'))![1]!,
          10,
        );
        if (buf.length < delim + 4 + len) break;
        received.push(
          JSON.parse(buf.subarray(delim + 4, delim + 4 + len).toString('utf8')) as Record<
            string,
            unknown
          >,
        );
        buf = buf.subarray(delim + 4 + len);
      }
    });

    const controller = new AbortController();
    const req = conn.sendRequest('textDocument/diagnostic', {}, 5_000, controller.signal);
    controller.abort();

    await expect(req).rejects.toThrow(/cancelled/);
    expect(received.some((m) => m['method'] === '$/cancelRequest')).toBe(true);
    conn.close();
  });

  it('closes the connection when an oversized Content-Length frame arrives', async () => {
    const serverToClient = new PassThrough();
    const clientToServer = new PassThrough();
    const conn = new LspConnection(serverToClient, clientToServer);

    let closeError: Error | undefined;
    conn.onClose((err) => {
      closeError = err;
    });

    serverToClient.write(Buffer.from('Content-Length: 999999999\r\n\r\n', 'ascii'));
    await new Promise((r) => setTimeout(r, 10));

    expect(conn.isClosed).toBe(true);
    expect(closeError?.message).toMatch(/exceeds max/);
  });
});
