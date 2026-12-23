/** One request as the fake node sees it: JSON-RPC calls by method, everything else by path. */
export type Asked = { method: string; params: unknown; path: string; body: string };
type Reply = { status?: number; body: unknown };

export class NodeError {
  constructor(
    readonly code: number,
    readonly message: string,
    readonly data?: unknown,
  ) {}
}

/**
 * A node that lives in the `fetch` option. `rpc` answers JSON-RPC calls with a
 * result or a `NodeError`, and `rest` answers plain paths. What nobody
 * expected fails the test instead of looking like an outage. A `{ status, body }`
 * from `rest` sets the HTTP status too.
 */
export function fakeNode(answers: {
  rpc?: (method: string, params: never) => unknown;
  rest?: (path: string, body: string) => unknown;
}): { fetch: typeof fetch; asked: Asked[] } {
  const asked: Asked[] = [];
  const respond = (body: unknown, status = 200) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

  const answer = (input: Parameters<typeof fetch>[0], init?: RequestInit): Response => {
    const { pathname, search } = new URL(input as string);
    const path = decodeURIComponent(pathname + search);
    const body = typeof init?.body === 'string' ? init.body : '';
    if (answers.rest) {
      asked.push({ method: init?.method ?? 'GET', params: null, path, body });
      const reply = answers.rest(path, body);
      if (reply === undefined) throw new Error(`the fake node was asked for ${path}`);
      const { status, body: text } = isReply(reply) ? reply : { status: 200, body: reply };
      return respond(text, status);
    }
    type Call = { id: number; method: string; params: never };
    const parsed = JSON.parse(body) as Call | Call[];
    const one = ({ id, method, params }: Call) => {
      asked.push({ method, params, path, body });
      const result = answers.rpc!(method, params);
      if (result === undefined)
        throw new Error(`the fake node was asked for ${method} ${JSON.stringify(params)}`);
      if (result instanceof NodeError) {
        const { code, message, data } = result;
        return { jsonrpc: '2.0', id, error: { code, message, data } };
      }
      return { jsonrpc: '2.0', id, result };
    };
    return respond(Array.isArray(parsed) ? parsed.map(one) : one(parsed));
  };
  return {
    asked,
    fetch: (input, init) => Promise.resolve().then(() => answer(input, init)),
  };
}

function isReply(reply: unknown): reply is Reply {
  return typeof reply === 'object' && reply !== null && 'body' in reply;
}

/** What the client passes to `look`, with only the interesting parts filled in. */
export const ref = (hash: string, more: object = {}) => ({
  hash,
  payload: null,
  expires: null,
  note: null,
  wantFinal: false,
  ...more,
});
