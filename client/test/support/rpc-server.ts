import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

type Call = { id: number; method: string; params?: unknown };
export type Answer =
  { result: unknown } | { error: { code: number; message: string; data?: unknown } };

export type RpcServer = {
  url: string;
  /** The calls in each HTTP request, in the order they arrived. */
  requests: Call[][];
  /** Whether each HTTP request carried an array. */
  arrays: boolean[];
  /** Changes how it behaves from here on. */
  answer: (call: Call) => Answer;
  delayMs: number;
  /** Answers instead of the calls when it returns something. */
  refuse: (calls: Call[]) => { status: number; body: string } | undefined;
  close(): Promise<void>;
};

/** A JSON-RPC node over real HTTP, whose answers, slowness and refusals the test sets. */
export async function rpcServer(answer: (call: Call) => Answer): Promise<RpcServer> {
  const state: Omit<RpcServer, 'url' | 'close'> = {
    requests: [],
    arrays: [],
    answer,
    delayMs: 0,
    refuse: () => undefined,
  };
  const server: Server = createServer((request, response) => {
    void (async () => {
      const body = JSON.parse(await textOf(request)) as Call | Call[];
      const calls = Array.isArray(body) ? body : [body];
      state.requests.push(calls);
      state.arrays.push(Array.isArray(body));
      if (state.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      const refused = state.refuse(calls);
      if (refused) {
        response
          .writeHead(refused.status, { 'content-type': 'application/json' })
          .end(refused.body);
        return;
      }
      const answers = calls.map((call) => ({ jsonrpc: '2.0', id: call.id, ...state.answer(call) }));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(Array.isArray(body) ? answers : answers[0]));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return Object.assign(state, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
}

async function textOf(request: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of request) text += String(chunk);
  return text;
}
