export interface HttpResponse {
  status: number;
  text: string;
}

export class RequestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RequestError";
  }
}

export interface PostOptions {
  timeoutMs: number;
}

export interface DeepSeekClientOptions {
  apiKey: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

type RequestBody = string | FormData;

export class DeepSeekClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(options: DeepSeekClientOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.error(line));
  }

  async post(
    path: string,
    body: unknown,
    options: PostOptions,
  ): Promise<HttpResponse> {
    let payload: string;
    try {
      payload = JSON.stringify(body);
    } catch (error) {
      throw new RequestError("Failed to serialize the request body.", {
        cause: error,
      });
    }

    return this.request(path, payload, options, "application/json");
  }

  async postMultipart(
    path: string,
    form: FormData,
    options: PostOptions,
  ): Promise<HttpResponse> {
    return this.request(path, form, options);
  }

  private async request(
    path: string,
    body: RequestBody,
    options: PostOptions,
    contentType?: string,
  ): Promise<HttpResponse> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "User-Agent": "deepseek-app-mcp/0.2.0",
    };
    if (contentType) {
      headers["Content-Type"] = contentType;
    }

    const startedAt = this.now();
    let response: Response;

    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch (error) {
      throw new RequestError(describeFetchError(error, options.timeoutMs), {
        cause: error,
      });
    }

    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw new RequestError("Failed to read the HTTP response body.", {
        cause: error,
      });
    }

    this.log(
      `${path} status=${response.status} durationMs=${this.now() - startedAt}`,
    );

    return { status: response.status, text };
  }
}

function describeFetchError(error: unknown, timeoutMs: number): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return `Request timed out after ${timeoutMs}ms.`;
    }
    return `Network request failed: ${error.message}`;
  }
  return "Network request failed.";
}
