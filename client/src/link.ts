import { messageOf, Refused, RpcError, TransportError } from './errors.js';

/** One RPC endpoint: its URL, or its URL and the headers it needs. */
export type Endpoint = string | { url: string; headers?: Record<string, string> };

export type LinkOptions = {
  /** How many calls may share one HTTP request (default 100). Halved for an endpoint that refuses a batch. 1 turns batching off. */
  batchSize?: number;
  /** How long to wait for more calls before sending, in ms (default 0: whatever the same turn of the event loop asks for). */
  batchWaitMs?: number;
  /** Give up on one HTTP request after this long (default 10 s). */
  timeoutMs?: number;
  /** How many more times to go round the endpoints when all of them fail (default 2). */
  retries?: number;
  /** Ask the next endpoint too when one is slow, and take the first answer (default true; needs two endpoints). At most one read in ten is doubled. */
  hedge?: boolean;
  fetch?: typeof fetch;
};

/** Counters for a benchmark or a status page. */
export type LinkStats = { calls: number; shared: number; httpRequests: number; hedged: number };

export type RpcCall = { method: string; params?: unknown };

/** One endpoint, for reads that must agree with each other. */
export type Pinned = {
  request<T>(call: RpcCall): Promise<T>;
  http(path: string, init?: HttpInit): Promise<HttpAnswer>;
};

export type HttpInit = {
  method?: 'GET' | 'POST';
  body?: string | Uint8Array;
  headers?: Record<string, string>;
};
export type HttpAnswer = { status: number; text: string; json<T>(): T };

type EndpointState = {
  url: string;
  headers: Record<string, string>;
  /** Average answer time in ms, or null before the first answer. */
  latency: number | null;
  batchSize: number;
  strikes: number;
  restUntil: number;
};

type Queued = {
  call: RpcCall;
  resolve(value: unknown): void;
  reject(cause: unknown): void;
};

type Outcome = { value: unknown } | { error: RpcError } | { retry: TransportError };

/** Three failures or lost races in a row rest an endpoint, from 1 s up to 30 s. */
const STRIKES_TO_REST = 3;
const MAX_REST_MS = 30_000;
/** How long to leave a node alone that says "too many requests" and not for how long. TronGrid shuts a caller out for 5 s. */
const RATE_LIMIT_REST_MS = 2_000;
/** The longest a read waits out a rate limit. A node that asks for more fails the read instead. */
const MAX_RATE_LIMIT_WAIT_MS = 10_000;
/** A hedge costs one token and a read earns a tenth of one, so hedging never adds more than about 10% to the traffic. */
const HEDGE_EARNED = 0.1;
const HEDGE_BANK = 10;

/** EIP-1474 "limit exceeded", and the codes providers use for a rate limit inside a 200. */
const RATE_LIMIT_CODES = new Set([-32005, -32029, -32097, 429]);

/**
 * The road to one chain's nodes. Calls made together share one HTTP request,
 * equal calls in flight share one answer, a failing endpoint is passed over,
 * and a slow one is raced against the next. Speaks JSON-RPC (`request`) and
 * plain HTTP (`http`).
 */
export class Link {
  readonly stats: LinkStats = { calls: 0, shared: 0, httpRequests: 0, hedged: 0 };
  private readonly endpoints: EndpointState[];
  private readonly options: Required<Omit<LinkOptions, 'fetch'>>;
  private readonly fetch: typeof fetch;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private queue: Queued[] = [];
  private flushing: ReturnType<typeof setTimeout> | null = null;
  private hedgeTokens = 1;
  private nextId = 1;

  constructor(endpoints: Endpoint | readonly Endpoint[], options: LinkOptions = {}) {
    const list = (Array.isArray(endpoints) ? endpoints : [endpoints]) as readonly Endpoint[];
    if (list.length === 0) throw new Error('give at least one endpoint');
    this.options = {
      batchSize: options.batchSize ?? 100,
      batchWaitMs: options.batchWaitMs ?? 0,
      timeoutMs: options.timeoutMs ?? 10_000,
      retries: options.retries ?? 2,
      hedge: options.hedge ?? true,
    };
    // Looked up per call, so a test or a polyfill that replaces the global later still applies.
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.endpoints = list.map((endpoint) => {
      const { url, headers = {} } = typeof endpoint === 'string' ? { url: endpoint } : endpoint;
      return {
        url: url.replace(/\/+$/, ''),
        headers,
        latency: null,
        batchSize: Math.max(1, this.options.batchSize),
        strikes: 0,
        restUntil: 0,
      };
    });
  }

  /** One JSON-RPC read. The same shape as EIP-1193, so it drops into viem's `custom()` transport. */
  request = <T = unknown>(call: RpcCall): Promise<T> => {
    this.stats.calls++;
    return this.share(`${call.method} ${stringify(call.params)}`, () =>
      this.enqueue(call),
    ) as Promise<T>;
  };

  /** One plain HTTP read. Any status below 500 except 429 is an answer, for the chain to judge. */
  http(path: string, init: HttpInit = {}): Promise<HttpAnswer> {
    this.stats.calls++;
    const body =
      typeof init.body === 'string' ? init.body : init.body ? `${init.body.length} bytes` : '';
    // Only text bodies are compared, so two different byte bodies are never taken for one.
    if (init.body !== undefined && typeof init.body !== 'string') {
      return this.race((endpoint, signal) => this.fetchFrom(endpoint, path, init, signal));
    }
    return this.share(`${init.method ?? 'GET'} ${path} ${body}`, () =>
      this.race((endpoint, signal) => this.fetchFrom(endpoint, path, init, signal)),
    );
  }

  /**
   * Runs several reads against one endpoint, one after another, so a later
   * read is never answered by a node further behind than the earlier one's.
   * What a proof that a transaction is dead has to be built from.
   */
  pinned<T>(run: (endpoint: Pinned) => Promise<T>): Promise<T> {
    return this.race(
      (endpoint, signal) =>
        run({
          request: async <R>(call: RpcCall) => {
            const [outcome] = await this.post(endpoint, [call], signal);
            return unwrap(outcome!) as R;
          },
          http: (path, init = {}) => this.fetchFrom(endpoint, path, init, signal),
        }),
      { hedge: false },
    );
  }

  /**
   * Sends to every endpoint at once and answers with the first that takes it.
   * The others keep their copy: more nodes holding the bytes lands them
   * sooner. Rejects with `Refused` only when every endpoint refused.
   */
  async everywhere<T>(send: (endpoint: Pinned) => Promise<T>): Promise<T> {
    const tries = this.endpoints.map(async (endpoint) => {
      const signal = AbortSignal.timeout(this.options.timeoutMs);
      return send({
        request: async <R>(call: RpcCall) => {
          const [outcome] = await this.post(endpoint, [call], signal);
          return unwrap(outcome!) as R;
        },
        http: (path, init = {}) => this.fetchFrom(endpoint, path, init, signal),
      });
    });
    try {
      return await Promise.any(tries);
    } catch (cause) {
      const errors = cause instanceof AggregateError ? (cause.errors as unknown[]) : [cause];
      // One endpoint that did not answer may still have passed the bytes on.
      throw errors.find((error) => !(error instanceof Refused)) ?? errors[0];
    }
  }

  private share<T>(key: string, start: () => Promise<T>): Promise<T> {
    const running = this.inFlight.get(key);
    if (running) {
      this.stats.shared++;
      return running as Promise<T>;
    }
    const promise = start().finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, promise);
    return promise;
  }

  private enqueue(call: RpcCall): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.queue.push({ call, resolve, reject });
      this.flushing ??= setTimeout(() => this.flush(), this.options.batchWaitMs);
    });
  }

  private flush(): void {
    this.flushing = null;
    const queue = this.queue;
    this.queue = [];
    for (let i = 0; i < queue.length; i += this.options.batchSize) {
      void this.settle(queue.slice(i, i + this.options.batchSize), this.options.retries);
    }
  }

  /** Answers every queued call, asking again for the ones a rate limit inside the batch turned away. */
  private async settle(batch: Queued[], retries: number): Promise<void> {
    try {
      const outcomes = await this.race((endpoint, signal) =>
        this.post(
          endpoint,
          batch.map(({ call }) => call),
          signal,
        ),
      );
      const again: Queued[] = [];
      let limited: TransportError | undefined;
      outcomes.forEach((outcome, i) => {
        const queued = batch[i]!;
        if ('value' in outcome) queued.resolve(outcome.value);
        else if ('error' in outcome) queued.reject(outcome.error);
        else if (retries > 0) {
          again.push(queued);
          limited = outcome.retry;
        } else queued.reject(outcome.retry);
      });
      if (again.length > 0) {
        await backoff(this.options.retries - retries, limited);
        await this.settle(again, retries - 1);
      }
    } catch (cause) {
      for (const queued of batch) queued.reject(cause);
    }
  }

  /** Runs `attempt` on the best endpoint, moves to the next when it fails, and races the next when it is slow. */
  private async race<T>(
    attempt: (endpoint: EndpointState, signal: AbortSignal) => Promise<T>,
    { hedge = this.options.hedge }: { hedge?: boolean } = {},
  ): Promise<T> {
    this.hedgeTokens = Math.min(HEDGE_BANK, this.hedgeTokens + HEDGE_EARNED);
    for (let round = 0; ; round++) {
      try {
        return await this.raceOnce(attempt, hedge);
      } catch (cause) {
        if (!(cause instanceof TransportError) || round >= this.options.retries) throw cause;
        await backoff(round, cause);
      }
    }
  }

  private raceOnce<T>(
    attempt: (endpoint: EndpointState, signal: AbortSignal) => Promise<T>,
    hedge: boolean,
  ): Promise<T> {
    const order = this.byHealth();
    return new Promise<T>((resolve, reject) => {
      const running = new Map<EndpointState, AbortController>();
      let next = 0;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (settle: () => void) => {
        settled = true;
        clearTimeout(timer);
        for (const controller of running.values()) controller.abort();
        settle();
      };

      const start = () => {
        const endpoint = order[next++];
        if (!endpoint) return;
        const controller = new AbortController();
        const startedAt = Date.now();
        running.set(endpoint, controller);
        const timeout = setTimeout(
          () => controller.abort(new TransportError(`no answer in ${this.options.timeoutMs} ms`)),
          this.options.timeoutMs,
        );
        attempt(endpoint, controller.signal)
          .then(
            (value) => {
              if (settled) return;
              running.delete(endpoint);
              this.answered(endpoint, Date.now() - startedAt);
              // Whoever was asked first and is still out lost the race.
              for (const slow of running.keys()) this.strike(slow);
              finish(() => resolve(value));
            },
            (cause: unknown) => {
              if (settled) return;
              running.delete(endpoint);
              if (!(cause instanceof TransportError)) {
                this.answered(endpoint, Date.now() - startedAt);
                finish(() => reject(asError(cause)));
                return;
              }
              this.strike(endpoint, cause.waitMs);
              if (next < order.length) start();
              else if (running.size === 0) finish(() => reject(cause));
            },
          )
          .finally(() => clearTimeout(timeout));

        clearTimeout(timer);
        if (hedge && next < order.length) {
          timer = setTimeout(() => {
            if (settled || this.hedgeTokens < 1) return;
            this.hedgeTokens--;
            this.stats.hedged++;
            start();
          }, hedgeDelay(endpoint));
        }
      };
      start();
    });
  }

  /** Rested endpoints last, the rest in the order they were given: put the one you pay for first. */
  private byHealth(): EndpointState[] {
    const now = Date.now();
    const up = this.endpoints.filter((endpoint) => endpoint.restUntil <= now);
    const resting = this.endpoints
      .filter((endpoint) => endpoint.restUntil > now)
      .sort((a, b) => a.restUntil - b.restUntil);
    return [...up, ...resting];
  }

  private answered(endpoint: EndpointState, ms: number): void {
    endpoint.latency = endpoint.latency === null ? ms : endpoint.latency * 0.8 + ms * 0.2;
    endpoint.strikes = 0;
    endpoint.restUntil = 0;
  }

  private strike(endpoint: EndpointState, waitMs?: number): void {
    endpoint.strikes++;
    if (waitMs !== undefined) endpoint.restUntil = Date.now() + waitMs;
    if (endpoint.strikes < STRIKES_TO_REST) return;
    const rest = Math.min(MAX_REST_MS, 1_000 * 2 ** (endpoint.strikes - STRIKES_TO_REST));
    endpoint.restUntil = Math.max(endpoint.restUntil, Date.now() + rest);
  }

  /** Posts calls to one endpoint, in as many HTTP requests as it accepts. */
  private async post(
    endpoint: EndpointState,
    calls: RpcCall[],
    signal: AbortSignal,
  ): Promise<Outcome[]> {
    const size = endpoint.batchSize;
    if (calls.length > size) {
      const parts: RpcCall[][] = [];
      for (let i = 0; i < calls.length; i += size) parts.push(calls.slice(i, i + size));
      return (await Promise.all(parts.map((part) => this.post(endpoint, part, signal)))).flat();
    }

    const requests = calls.map(({ method, params }) => ({
      jsonrpc: '2.0',
      id: this.nextId++,
      method,
      ...(params === undefined ? {} : { params }),
    }));
    // A single call is sent bare, for the endpoints that take no arrays at all.
    const single = requests.length === 1;
    const answer = await this.fetchFrom(
      endpoint,
      '',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(single ? requests[0] : requests),
      },
      signal,
      !single,
    );

    let body: unknown;
    try {
      body = answer.json();
    } catch {
      body = undefined;
    }
    if (single) {
      if (!isAnswer(body))
        throw new TransportError(`HTTP ${answer.status} with no JSON-RPC answer`, answer.status);
      return [outcomeOf(body)];
    }
    const answers = Array.isArray(body) ? body.filter(isAnswer) : [];
    if (answers.length < requests.length && refusesBatch(answers, answer)) {
      endpoint.batchSize = Math.max(1, Math.floor(calls.length / 2));
      return this.post(endpoint, calls, signal);
    }
    const byId = new Map(answers.map((entry) => [entry.id, entry]));
    return requests.map(({ id }) => {
      const entry = byId.get(id);
      return entry
        ? outcomeOf(entry)
        : { retry: new TransportError('the node left this call out') };
    });
  }

  private async fetchFrom(
    endpoint: EndpointState,
    path: string,
    init: HttpInit,
    signal: AbortSignal,
    batch = false,
  ): Promise<HttpAnswer> {
    this.stats.httpRequests++;
    let status: number;
    let text: string;
    let retryAfter: string | null;
    try {
      const response = await this.fetch(endpoint.url + path, {
        method: init.method ?? 'GET',
        headers: { accept: 'application/json', ...init.headers, ...endpoint.headers },
        // Cast: lib.dom's BodyInit wants an ArrayBuffer-backed view, which every Uint8Array here is.
        ...(init.body === undefined ? {} : { body: init.body as BodyInit }),
        signal,
      });
      status = response.status;
      retryAfter = response.headers.get('retry-after');
      text = await response.text();
    } catch (cause) {
      if (signal.aborted && signal.reason instanceof TransportError) throw signal.reason;
      throw new TransportError(messageOf(cause), undefined, { cause });
    }
    // Some nodes answer a JSON-RPC error, or a batch they will not take, with a 5xx. That is still an answer.
    if (status === 429) throw rateLimited(`HTTP 429: ${text.slice(0, 200)}`, retryAfter);
    if (status >= 500 && !batch && !hasRpcError(text))
      throw new TransportError(`HTTP ${status}`, status);
    return { status, text, json: <T>() => JSON.parse(text) as T };
  }
}

type Answer = {
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

function isAnswer(body: unknown): body is Answer {
  return typeof body === 'object' && body !== null && ('result' in body || 'error' in body);
}

function outcomeOf({ result, error }: Answer): Outcome {
  if (!error) return { value: result };
  const code = Number(error.code);
  const message = String(error.message ?? 'the node gave no reason');
  if (RATE_LIMIT_CODES.has(code) || /rate limit|too many requests|request limit/i.test(message)) {
    return { retry: rateLimited(message) };
  }
  return { error: new RpcError(message, code, error.data) };
}

function unwrap(outcome: Outcome): unknown {
  if ('value' in outcome) return outcome.value;
  throw 'error' in outcome ? outcome.error : outcome.retry;
}

/**
 * Whether an endpoint turned the batch away as a batch: an answer with
 * nothing in it for any call. An empty 5xx is an outage instead.
 */
function refusesBatch(answers: Answer[], answer: HttpAnswer): boolean {
  if (answers.length > 1) return false;
  if (answer.status >= 500 && !/batch/i.test(answer.text)) {
    throw new TransportError(`HTTP ${answer.status}`, answer.status);
  }
  return true;
}

function hasRpcError(text: string): boolean {
  try {
    const body = JSON.parse(text) as unknown;
    return isAnswer(body) && typeof body.error?.code === 'number';
  } catch {
    return false;
  }
}

/** Well past this endpoint's usual answer time, so only the slow tail is raced. */
function hedgeDelay(endpoint: EndpointState): number {
  return endpoint.latency === null ? 1_000 : Math.max(50, endpoint.latency * 3);
}

function rateLimited(message: string, retryAfter: string | null = null): TransportError {
  const error = new TransportError(message, 429);
  // Seconds, or a date.
  const seconds = Number(retryAfter ?? Number.NaN);
  const ms = Number.isNaN(seconds) ? Date.parse(retryAfter ?? '') - Date.now() : seconds * 1_000;
  error.waitMs = Number.isNaN(ms) ? RATE_LIMIT_REST_MS : Math.max(0, ms);
  return error;
}

/** Waits before the next round. A rate limit is waited out, and a longer one than a read should take is thrown. */
function backoff(round: number, cause?: TransportError): Promise<void> {
  const jitter = 0.5 + Math.random() / 2;
  let ms = Math.min(5_000, 200 * 2 ** round) * jitter;
  if (cause?.waitMs !== undefined) {
    if (cause.waitMs > MAX_RATE_LIMIT_WAIT_MS) throw cause;
    ms = Math.min(MAX_RATE_LIMIT_WAIT_MS, cause.waitMs * 2 ** round) + 100 * jitter;
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(messageOf(cause));
}

function stringify(params: unknown): string {
  return JSON.stringify(params, (_key, value: unknown) =>
    typeof value === 'bigint' ? `${value}n` : value,
  );
}

/**
 * Joins single lookups made together into one call that answers many, for a
 * chain whose nodes have such a method. Equal keys share one place.
 */
export function gather<K, V>(
  most: number,
  load: (keys: K[]) => Promise<V[]>,
): (key: K) => Promise<V> {
  type Waiting = { resolve(value: V): void; reject(cause: unknown): void };
  let waiting = new Map<K, Waiting[]>();
  const flush = () => {
    const entries = [...waiting];
    waiting = new Map();
    for (let i = 0; i < entries.length; i += most) {
      const part = entries.slice(i, i + most);
      load(part.map(([key]) => key)).then(
        (values) => part.forEach(([, list], at) => list.forEach((w) => w.resolve(values[at]!))),
        (cause: unknown) => part.forEach(([, list]) => list.forEach((w) => w.reject(cause))),
      );
    }
  };
  return (key) =>
    new Promise((resolve, reject) => {
      if (waiting.size === 0) setTimeout(flush, 0);
      const list = waiting.get(key);
      if (list) list.push({ resolve, reject });
      else waiting.set(key, [{ resolve, reject }]);
    });
}
