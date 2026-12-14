import { scrubSecrets } from "./secrets.js";
import type { EndpointHealthResult } from "./types.js";

const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface FetchModelsResult {
  ok: boolean;
  models: string[];
  endpointTried: string;
  resolvedBaseUrl?: string;
  statusCode?: number;
  error?: string;
}

export function normalizeBaseUrl(rawUrl: string): string {
  const input = rawUrl.trim();
  if (!input || /[\s\p{Cc}\\?#]/u.test(input)) return "";

  const scheme = /^https?:\/\//i.exec(input)?.[0];
  if (!scheme && /^https?:/i.test(input)) return "";

  const authority = input.slice(scheme?.length ?? 0).split("/", 1)[0];
  const host = /^(\[[^\]]+\]|[^:[\]@%]+)(?::\d+)?$/.exec(authority)?.[1].toLowerCase();
  if (!host) return "";

  const loopback = LOOPBACK_HOSTS.has(host);
  const defaultScheme = loopback ? "http://" : "https://";
  try {
    const parsed = new URL(scheme ? input : `${defaultScheme}${input}`);
    if (LOOPBACK_HOSTS.has(parsed.hostname) && !loopback) return "";

    const path = parsed.pathname
      .replace(/\/+$/, "")
      .replace(/\/(chat\/completions|responses|models)$/i, "")
      .replace(/\/+$/, "");
    return `${parsed.origin}${path}`;
  } catch {
    return "";
  }
}

async function readBoundedBody(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";

  const decoder = new TextDecoder();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  let bytes = 0;
  let text = "";

  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return text + decoder.decode();

      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        cancel();
        throw new Error("模型接口返回的响应超过 1 MiB");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function extractModelIds(payload: unknown): string[] {
  const out = new Set<string>();
  const pushItem = (item: unknown) => {
    if (typeof item === "string" && item.trim()) {
      out.add(item.trim());
      return;
    }
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const id =
        typeof obj.id === "string"
          ? obj.id
          : typeof obj.slug === "string"
            ? obj.slug
            : typeof obj.name === "string"
              ? obj.name
              : "";
      if (id.trim()) out.add(id.trim());
    }
  };

  if (Array.isArray(payload)) {
    payload.forEach(pushItem);
  } else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      obj.data.forEach(pushItem);
    } else if (Array.isArray(obj.models)) {
      obj.models.forEach(pushItem);
    }
  }

  return Array.from(out).sort((a, b) => a.localeCompare(b));
}

export async function fetchModelsFromEndpoint(
  rawBaseUrl: string,
  apiKey?: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<FetchModelsResult> {
  const baseUrl = normalizeBaseUrl(rawBaseUrl);
  if (!baseUrl) {
    return {
      ok: false,
      models: [],
      endpointTried: "",
      error: "请先填写有效的 API Base URL（例如 https://api.openai.com/v1）",
    };
  }

  const candidates = /\/v\d+$/i.test(baseUrl) ? [baseUrl] : [baseUrl, `${baseUrl}/v1`];
  const key = apiKey?.trim();
  const secrets = key ? [key] : [];
  const headers: Record<string, string> = { Accept: "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;

  const controller = new AbortController();
  const { signal } = controller;
  const budgetMs = Number.isFinite(timeoutMs)
    ? Math.max(1, Math.min(timeoutMs, 2_147_483_647))
    : DEFAULT_TIMEOUT_MS;
  let lastError = "请求失败";
  let lastStatus: number | undefined;
  let lastUrl = `${baseUrl}/models`;
  const failure = (error: string): FetchModelsResult => ({
    ok: false,
    models: [],
    endpointTried: lastUrl,
    statusCode: lastStatus,
    error: scrubSecrets(error, secrets),
  });

  async function tryCandidates(): Promise<FetchModelsResult> {
    for (const resolvedBaseUrl of candidates) {
      signal.throwIfAborted();
      const url = `${resolvedBaseUrl}/models`;
      lastUrl = url;
      lastStatus = undefined;
      let resp: Response;
      try {
        resp = await fetch(url, { method: "GET", headers, signal, redirect: "manual" });
      } catch (err) {
        signal.throwIfAborted();
        lastError = err instanceof Error ? err.message : String(err);
        continue;
      }

      if (signal.aborted) {
        void resp.body?.cancel().catch(() => {});
        signal.throwIfAborted();
      }
      lastStatus = resp.status;
      if (resp.status >= 300 && resp.status < 400) {
        void resp.body?.cancel().catch(() => {});
        return failure(`模型接口返回了重定向 (HTTP ${resp.status})`);
      }

      const text = await readBoundedBody(resp, signal);
      if (!resp.ok) {
        let detail = text.trim();
        try {
          const errJson = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown } | null;
          const message =
            typeof errJson?.error === "string"
              ? errJson.error
              : errJson?.error?.message || errJson?.message;
          detail = typeof message === "string" ? message : "";
        } catch {}
        const safeDetail = scrubSecrets(detail, secrets).slice(0, 140);
        const msg = safeDetail ? `HTTP ${resp.status}: ${safeDetail}` : `HTTP ${resp.status}`;
        if (resp.status === 401 || resp.status === 403) {
          return failure(`鉴权失败 (${msg})，请检查 API Key 是否正确`);
        }
        lastError = msg;
        if (resp.status === 404 || resp.status === 405) {
          continue;
        }
        return failure(msg);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        lastError = `接口返回的不是合法 JSON（${url}）`;
        continue;
      }

      const models = extractModelIds(parsed);
      if (models.length === 0) {
        return failure("接口连接成功，但未返回任何模型条目（data/models 为空）");
      }

      return {
        ok: true,
        models,
        endpointTried: url,
        resolvedBaseUrl,
        statusCode: resp.status,
      };
    }
    return failure(`拉取模型失败 (${lastUrl}): ${lastError}`);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`请求超时（超过 ${budgetMs} 毫秒），请检查网络或代理地址`);
      controller.abort(error);
      reject(error);
    }, budgetMs);
  });

  try {
    return await Promise.race([tryCandidates(), timeout]);
  } catch (err) {
    return failure(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
}

export async function probeEndpointHealth(
  rawBaseUrl: string,
  apiKey?: string,
  model?: string,
  timeoutMs = 15_000,
): Promise<EndpointHealthResult> {
  const modelsRes = await fetchModelsFromEndpoint(rawBaseUrl, apiKey, Math.min(timeoutMs, 10_000));
  const probeModel = model?.trim() || modelsRes.models[0];
  const baseUrl = modelsRes.resolvedBaseUrl || normalizeBaseUrl(rawBaseUrl);
  const key = apiKey?.trim();
  const secrets = key ? [key] : [];
  const result: EndpointHealthResult = {
    ok: false,
    endpointTried: scrubSecrets(modelsRes.endpointTried, secrets),
    resolvedBaseUrl: baseUrl ? scrubSecrets(baseUrl, secrets) : undefined,
    modelsOk: modelsRes.ok,
    modelsCount: modelsRes.models.length,
    checkedAt: new Date().toISOString(),
  };
  if (!baseUrl || !probeModel) {
    result.statusCode = modelsRes.statusCode;
    result.error = scrubSecrets(modelsRes.error || "没有可用于探测的模型", secrets);
    return result;
  }

  const responsesUrl = `${baseUrl}/responses`;
  result.endpointTried = scrubSecrets(responsesUrl, secrets);
  result.responsesOk = false;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  let error = modelsRes.error;
  try {
    const response = await fetch(responsesUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: probeModel, input: "ping", max_output_tokens: 16 }),
      redirect: "manual",
      signal: controller.signal,
    });
    result.ttfbMs = Date.now() - start;
    const { status } = response;
    result.statusCode = status;
    result.responsesOk = response.ok;
    result.ok = modelsRes.ok && response.ok;
    const http = `HTTP ${status}`;
    if (status === 401 || status === 403) {
      error = `鉴权失败（${http}），请检查 API Key`;
    } else if (status === 404 || status === 405) {
      error = `接口可能不支持 Responses 协议（${http}）`;
    } else if (status === 429) {
      error = `接口连通，但网关限流（${http}）`;
    } else if (!response.ok) {
      const text = await readBoundedBody(response, controller.signal);
      let detail = text.trim();
      try {
        const payload = JSON.parse(text);
        const message = payload?.error?.message ?? payload?.error ?? payload?.message;
        detail = typeof message === "string" ? message : "";
      } catch {}
      error = detail ? `${http}: ${detail}` : http;
    }
  } catch (err) {
    error = controller.signal.aborted ? "Responses 探测超时" : err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  if (error) result.error = scrubSecrets(error, secrets).slice(0, 160);
  return result;
}
