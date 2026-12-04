import { describe, expect, it } from "vitest";

import {
  DeepSeekClient,
  RequestError,
  type DeepSeekClientOptions,
} from "../src/client.js";

interface StubResponse {
  status: number;
  body: string;
  headers?: Record<string, string>;
}

interface FetchCall {
  input: string | URL | Request;
  init?: RequestInit;
}

function stubFetch(response: StubResponse): {
  fetchImpl: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls.push({ input, init });
    return new Response(response.body, {
      status: response.status,
      headers: response.headers,
    });
  }) as typeof fetch;

  return { fetchImpl, calls };
}

function makeClient(
  fetchImpl: typeof fetch,
  overrides: Partial<DeepSeekClientOptions> = {},
): {
  client: DeepSeekClient;
  logs: string[];
} {
  const logs: string[] = [];

  const client = new DeepSeekClient({
    apiKey: "test-key",
    baseUrl: "https://api.deepseek.com",
    fetchImpl,
    now: () => 0,
    log: (line) => {
      logs.push(line);
    },
    ...overrides,
  });

  return { client, logs };
}

const requestOptions = { timeoutMs: 1000 };

describe("DeepSeekClient", () => {
  it("returns the response body verbatim", async () => {
    const { fetchImpl, calls } = stubFetch({
      status: 200,
      body: ' { "results" : [] } ',
    });
    const { client } = makeClient(fetchImpl);

    const result = await client.post(
      "/v1/tools/search",
      { query: "x" },
      requestOptions,
    );

    expect(calls).toHaveLength(1);
    expect(result).toEqual({ status: 200, text: ' { "results" : [] } ' });
  });

  it("sends the expected headers and body", async () => {
    const { fetchImpl, calls } = stubFetch({ status: 200, body: "{}" });
    const { client } = makeClient(fetchImpl);

    await client.post(
      "/v1/tools/search",
      { query: "x", count: 3 },
      requestOptions,
    );

    const init = calls[0]?.init;
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("user-agent")).toBe("deepseek-app-mcp/0.2.0");
    expect(JSON.parse(String(init?.body))).toEqual({ query: "x", count: 3 });
    expect(calls[0]?.input).toBe(
      "https://api.deepseek.com/v1/tools/search",
    );
  });

  it("preserves a base URL path prefix", async () => {
    const { fetchImpl, calls } = stubFetch({ status: 200, body: "{}" });
    const { client } = makeClient(fetchImpl, {
      baseUrl: "https://proxy.example.com/deepseek/",
    });

    await client.post("/v1/tools/search", {}, requestOptions);

    expect(calls[0]?.input).toBe(
      "https://proxy.example.com/deepseek/v1/tools/search",
    );
  });

  it("returns non-2xx responses without retrying", async () => {
    for (const status of [400, 408, 429, 500, 503]) {
      const { fetchImpl, calls } = stubFetch({
        status,
        body: '{"error":"x"}',
      });
      const { client } = makeClient(fetchImpl);

      const result = await client.post("/v1/tools/search", {}, requestOptions);

      expect(calls).toHaveLength(1);
      expect(result).toEqual({ status, text: '{"error":"x"}' });
    }
  });

  it("throws RequestError on timeout without retrying", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({ input, init });
      const error = new Error("aborted");
      error.name = "TimeoutError";
      throw error;
    }) as typeof fetch;
    const { client } = makeClient(fetchImpl);

    await expect(
      client.post("/v1/tools/search", {}, requestOptions),
    ).rejects.toThrow(/timed out after 1000ms/);
    expect(calls).toHaveLength(1);
  });

  it("wraps network errors without leaking the API key", async () => {
    const fetchImpl = (async () => {
      throw new Error("connection reset");
    }) as typeof fetch;
    const { client } = makeClient(fetchImpl);

    const error = await client
      .post("/v1/tools/search", {}, requestOptions)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RequestError);
    expect((error as Error).message).toContain(
      "Network request failed: connection reset",
    );
    expect((error as Error).message).not.toContain("test-key");
  });

  it("does not log the API key or request body", async () => {
    const { fetchImpl } = stubFetch({ status: 200, body: "{}" });
    const { client, logs } = makeClient(fetchImpl);

    await client.post(
      "/v1/tools/search",
      { query: "secret query" },
      requestOptions,
    );

    const output = logs.join("\n");
    expect(output).toContain("status=200");
    expect(output).not.toContain("test-key");
    expect(output).not.toContain("secret query");
  });
});

describe("DeepSeekClient.postMultipart", () => {
  it("sends multipart form data without an explicit content type", async () => {
    const { fetchImpl, calls } = stubFetch({ status: 200, body: "{}" });
    const { client } = makeClient(fetchImpl);
    const form = new FormData();
    form.append("purpose", "text_recognition");
    form.append("file", new Blob(["data"]), "sample.png");

    const result = await client.postMultipart(
      "/v1/tools/ocr",
      form,
      requestOptions,
    );

    expect(result).toEqual({ status: 200, text: "{}" });
    expect(calls).toHaveLength(1);

    const init = calls[0]?.init;
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(headers.get("user-agent")).toBe("deepseek-app-mcp/0.2.0");
    expect(headers.get("content-type")).toBeNull();
    expect(calls[0]?.input).toBe("https://api.deepseek.com/v1/tools/ocr");
    expect(init?.body).toBe(form);
    expect(form.get("purpose")).toBe("text_recognition");

    const file = form.get("file");
    expect(file).toBeInstanceOf(Blob);
    expect((file as File).name).toBe("sample.png");
  });

  it("returns non-2xx responses without retrying", async () => {
    const { fetchImpl, calls } = stubFetch({
      status: 413,
      body: '{"error":"too large"}',
    });
    const { client } = makeClient(fetchImpl);
    const form = new FormData();
    form.append("purpose", "text_recognition");
    form.append("file", new Blob(["data"]), "sample.png");

    const result = await client.postMultipart(
      "/v1/tools/ocr",
      form,
      requestOptions,
    );

    expect(calls).toHaveLength(1);
    expect(result).toEqual({ status: 413, text: '{"error":"too large"}' });
  });

  it("throws RequestError on timeout", async () => {
    const fetchImpl = (async () => {
      const error = new Error("aborted");
      error.name = "TimeoutError";
      throw error;
    }) as typeof fetch;
    const { client } = makeClient(fetchImpl);
    const form = new FormData();
    form.append("purpose", "text_recognition");
    form.append("file", new Blob(["data"]), "sample.png");

    await expect(
      client.postMultipart("/v1/tools/ocr", form, requestOptions),
    ).rejects.toThrow(/timed out after 1000ms/);
  });
});
