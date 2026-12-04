import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  DeepSeekClient,
  RequestError,
  type HttpResponse,
} from "./client.js";
import { ConfigError, readConfig } from "./config.js";
import {
  buildSearchQuery,
  QueryValidationError,
  validateOriQuestion,
} from "./query.js";

const MISSING_KEY_MESSAGE =
  "DEEPSEEK_API_KEY is not set. Configure it in the MCP server environment.";

export class InputFileError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InputFileError";
  }
}

const SEARCH_DESCRIPTION = [
  "Search the web with DeepSeek's search API and return the raw JSON response exactly as received.",
  "",
  "The response is a JSON object with a `results` array; fields include rerank_score, title, url, snippet, summary, content, site_name, site_icon, date, and authority.",
  "Set need_content=true to include full page content (can be very large). Prefer the fetch tool for a specific URL.",
  "",
  "query supports DeepSeek search syntax: site:github.com, -site:example.com, -term, \"exact phrase\", lang:zh,en, after:2025-01-01, before:2026.",
  "Structured filters are appended to query. Results are not filtered or truncated by this server.",
  "Billing: 5 CNY per 1,000 successful requests that produce results. Rate limit: 100 QPS.",
].join("\n");

const FETCH_DESCRIPTION = [
  "Fetch a URL through DeepSeek and return the raw JSON response exactly as received.",
  "",
  "The response is a JSON object with `title` (string) and `content` (Markdown). The content is not truncated by this server.",
  "The URL must be an absolute HTTP/HTTPS URL of at most 8192 characters and must not contain credentials.",
  "Billing: 5 CNY per 1,000 successful fetches. Rate limit: 25 QPS.",
].join("\n");

const MAX_OCR_FILE_BYTES = 100 * 1024 * 1024;

const OCR_DESCRIPTION = [
  "Recognize text in a PDF, Word, PowerPoint document, or image through DeepSeek's OCR API and return the raw JSON response exactly as received.",
  "",
  "The response is a JSON object with `id`, `object` (\"ocr.result\"), `created`, `purpose`, `page_count`, `pages` (each with `index`, `text`, `finish_reason`), and `usage`. Text from page-by-page recognition keeps special markers such as <｜ref｜> and <｜box｜> with coordinates; it is not cleaned or truncated by this server.",
  "purpose=text_recognition extracts text directly from Word/PowerPoint files without images and recognizes other files page by page; rich_layout_recognition recognizes every file page by page.",
  "Supported files: PDF, Word (DOC, DOCX), PowerPoint (PPT, PPTX), and images (PNG, JPEG, WebP, GIF, BMP, TIFF). Limits: 100 MiB, 1,000 pages, 180 seconds. Billing: 1.5 CNY per 1,000 successfully recognized pages.",
].join("\n");

export const searchInputSchema = z.object({
  query: z
    .string()
    .describe(
      "Search text, 1-128 Unicode characters. Supports DeepSeek syntax: site:github.com, -site:example.com, -term, \"exact phrase\", lang:zh,en, after:2025-01-01, before:2026.",
    ),
  count: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe("Number of results to return, 1-50. Default: 10."),
  need_content: z
    .boolean()
    .default(false)
    .describe(
      "Include full page content in each result. Default: false. Responses can be very large.",
    ),
  ori_question: z
    .string()
    .optional()
    .describe(
      "The user's original question, 1-128 characters. Helps the search service understand intent.",
    ),
  site: z
    .array(z.string())
    .optional()
    .describe("Only include these sites. Multiple sites are joined with OR."),
  exclude_sites: z
    .array(z.string())
    .optional()
    .describe("Exclude these sites."),
  lang: z
    .array(z.string())
    .optional()
    .describe('Preferred languages, for example ["zh", "en"].'),
  after: z
    .string()
    .optional()
    .describe(
      "Only results published after this date: YYYY, YYYY-MM, or YYYY-MM-DD.",
    ),
  before: z
    .string()
    .optional()
    .describe(
      "Only results published before this date: YYYY, YYYY-MM, or YYYY-MM-DD.",
    ),
  exact_phrase: z
    .string()
    .optional()
    .describe("Require this exact phrase."),
  exclude_terms: z
    .array(z.string())
    .optional()
    .describe("Exclude pages containing these terms."),
});

export const fetchInputSchema = z.object({
  url: z
    .string()
    .min(1)
    .max(8192)
    .describe(
      "Absolute HTTP/HTTPS URL to fetch. Must not contain credentials.",
    ),
});

export const ocrInputSchema = z.object({
  file_path: z
    .string()
    .min(1)
    .describe(
      "Path to the local file to recognize. Prefer an absolute path; relative paths resolve against the MCP server working directory. Maximum 100 MiB.",
    ),
  purpose: z
    .enum(["text_recognition", "rich_layout_recognition"])
    .describe(
      "text_recognition: extract text directly from Word/PowerPoint files without images and recognize other files page by page. rich_layout_recognition: recognize every file page by page.",
    ),
});

export type SearchArgs = z.infer<typeof searchInputSchema>;
export type FetchArgs = z.infer<typeof fetchInputSchema>;
export type OcrArgs = z.infer<typeof ocrInputSchema>;

export interface ToolDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

export function createSearchHandler(deps: ToolDeps = {}) {
  return async (args: SearchArgs): Promise<CallToolResult> => {
    try {
      const { apiKey, baseUrl } = readConfig(deps.env);
      if (!apiKey) {
        return errorResult(MISSING_KEY_MESSAGE);
      }

      const query = buildSearchQuery({
        query: args.query,
        site: args.site,
        exclude_sites: args.exclude_sites,
        lang: args.lang,
        after: args.after,
        before: args.before,
        exact_phrase: args.exact_phrase,
        exclude_terms: args.exclude_terms,
      });
      const oriQuestion = validateOriQuestion(args.ori_question);

      const body: Record<string, unknown> = {
        query,
        count: args.count,
        need_content: args.need_content,
      };
      if (oriQuestion !== undefined) {
        body.ori_question = oriQuestion;
      }

      const client = new DeepSeekClient({
        apiKey,
        baseUrl,
        fetchImpl: deps.fetchImpl,
        now: deps.now,
        log: deps.log,
      });
      const response = await client.post("/v1/tools/search", body, {
        timeoutMs: 30_000,
      });
      return formatResponse(response);
    } catch (error) {
      return errorResult(describeError(error));
    }
  };
}

export function createFetchHandler(deps: ToolDeps = {}) {
  return async (args: FetchArgs): Promise<CallToolResult> => {
    try {
      const { apiKey, baseUrl } = readConfig(deps.env);
      if (!apiKey) {
        return errorResult(MISSING_KEY_MESSAGE);
      }

      const url = validateFetchUrl(args.url);
      const client = new DeepSeekClient({
        apiKey,
        baseUrl,
        fetchImpl: deps.fetchImpl,
        now: deps.now,
        log: deps.log,
      });
      const response = await client.post(
        "/v1/tools/fetch",
        { url },
        { timeoutMs: 60_000 },
      );
      return formatResponse(response);
    } catch (error) {
      return errorResult(describeError(error));
    }
  };
}

export function createOcrHandler(deps: ToolDeps = {}) {
  return async (args: OcrArgs): Promise<CallToolResult> => {
    try {
      const { apiKey, baseUrl } = readConfig(deps.env);
      if (!apiKey) {
        return errorResult(MISSING_KEY_MESSAGE);
      }

      const { blob, filename } = await readOcrFile(args.file_path);

      const form = new FormData();
      form.append("purpose", args.purpose);
      form.append("file", blob, filename);

      const client = new DeepSeekClient({
        apiKey,
        baseUrl,
        fetchImpl: deps.fetchImpl,
        now: deps.now,
        log: deps.log,
      });
      const response = await client.postMultipart("/v1/tools/ocr", form, {
        timeoutMs: 200_000,
      });
      return formatResponse(response);
    } catch (error) {
      return errorResult(describeError(error));
    }
  };
}

async function readOcrFile(
  filePath: string,
): Promise<{ blob: Blob; filename: string }> {
  const resolved = resolve(filePath);

  const info = await stat(resolved).catch((error: unknown): never => {
    throw new InputFileError(
      `Cannot read file "${filePath}": ${describeFileSystemError(error)}.`,
      { cause: error },
    );
  });

  if (!info.isFile()) {
    throw new InputFileError(`Not a regular file: "${filePath}".`);
  }
  if (info.size > MAX_OCR_FILE_BYTES) {
    throw new InputFileError(
      `File is too large: "${filePath}" is ${info.size} bytes; the OCR API limit is 100 MiB.`,
    );
  }

  const data = await readFile(resolved).catch((error: unknown): never => {
    throw new InputFileError(
      `Cannot read file "${filePath}": ${describeFileSystemError(error)}.`,
      { cause: error },
    );
  });

  return { blob: new Blob([data]), filename: basename(resolved) };
}

function describeFileSystemError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    switch (code) {
      case "ENOENT":
        return "file not found";
      case "EACCES":
        return "permission denied";
      case "EISDIR":
        return "path is a directory";
      case "ENOTDIR":
        return "path component is not a directory";
      default:
        return code ? `filesystem error ${code}` : error.message;
    }
  }
  return "unknown error";
}

export function registerTools(server: McpServer, deps: ToolDeps = {}): void {
  server.registerTool(
    "search",
    {
      title: "DeepSeek Web Search",
      description: SEARCH_DESCRIPTION,
      inputSchema: searchInputSchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    createSearchHandler(deps),
  );

  server.registerTool(
    "fetch",
    {
      title: "Fetch URL as Markdown",
      description: FETCH_DESCRIPTION,
      inputSchema: fetchInputSchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    createFetchHandler(deps),
  );

  server.registerTool(
    "ocr",
    {
      title: "DeepSeek OCR",
      description: OCR_DESCRIPTION,
      inputSchema: ocrInputSchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    createOcrHandler(deps),
  );
}

export function validateFetchUrl(raw: string): string {
  if (raw.length > 8192) {
    throw new QueryValidationError("url must be at most 8192 characters.");
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new QueryValidationError("url must be a valid absolute URL.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new QueryValidationError("url must use http or https.");
  }
  if (!url.hostname) {
    throw new QueryValidationError("url must include a host.");
  }
  if (url.username || url.password) {
    throw new QueryValidationError("url must not contain credentials.");
  }

  return raw;
}

function formatResponse(response: HttpResponse): CallToolResult {
  if (response.status >= 200 && response.status < 300) {
    return {
      content: [{ type: "text", text: response.text }],
    };
  }

  return {
    content: [
      { type: "text", text: `HTTP ${response.status}` },
      { type: "text", text: response.text },
    ],
    isError: true,
  };
}

function errorResult(message: string): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

function describeError(error: unknown): string {
  if (
    error instanceof QueryValidationError ||
    error instanceof ConfigError ||
    error instanceof RequestError ||
    error instanceof InputFileError
  ) {
    return error.message;
  }
  if (error instanceof Error) {
    return `Unexpected error: ${error.message}`;
  }
  return "Unexpected error.";
}
