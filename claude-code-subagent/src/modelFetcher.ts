import { scrubSecrets } from "./secrets.js";
import type { AuthMode } from "./types.js";

export function normalizeAnthropicBaseUrl(rawUrl: string): string {
  const value = rawUrl.trim();
  if (!value || /[\s\x00-\x1f\x7f\\<>"`{}|^?#@]/u.test(value) || /%(?![\da-f]{2})/i.test(value)) return "";
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(value);
  if (value.startsWith("/") || (value.includes("://") && !/^https?:\/\/[^/]/i.test(value))) return "";
  try {
    const url = new URL(value.includes("://") ? value : `${local ? "http" : "https"}://${value}`);
    if (url.username || url.password || !/^https?:$/.test(url.protocol)) return "";
    const pathname = url.pathname.replace(/\/+$/, "").replace(/\/(?:v1\/(?:messages|models)|messages|models|v1)$/i, "").replace(/\/+$/, "");
    return url.origin + pathname;
  } catch {
    return "";
  }
}

export async function fetchModelsFromAnthropicEndpoint(
  rawBaseUrl: string,
  apiKey?: string,
  authMode: AuthMode = "auth_token",
  timeoutMs = 12_000,
): Promise<{ ok: boolean; models: string[]; endpointTried: string; statusCode?: number; error?: string }> {
  const baseUrl = normalizeAnthropicBaseUrl(rawBaseUrl);
  if (!baseUrl) return { ok: false, models: [], endpointTried: "", error: "无效的 Anthropic 接口 URL" };

  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey) {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    if (authMode === "auth_token") headers.Authorization = `Bearer ${apiKey}`;
  }
  const secrets = apiKey ? [apiKey] : [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let endpoint = `${baseUrl}/v1/models`;
  let statusCode: number | undefined;
  try {
    let response = await fetch(endpoint, { headers, redirect: "manual", signal: controller.signal });
    if (response.status === 404 || response.status === 405) {
      await response.body?.cancel();
      endpoint = `${baseUrl}/models`;
      response = await fetch(endpoint, { headers, redirect: "manual", signal: controller.signal });
    }
    statusCode = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`模型列表请求失败 (HTTP ${statusCode})`);
    }

    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 1024 * 1024) {
          await reader.cancel();
          throw new Error("模型列表响应超过 1 MiB");
        }
        chunks.push(value);
      }
    }
    const body = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
    const entries: unknown[] = Array.isArray(body?.data) ? body.data : body?.models;
    if (!Array.isArray(entries)) throw new Error("响应缺少 data 或 models 数组");
    const models = new Set<string>();
    for (const entry of entries) {
      const item = entry as { id?: unknown; slug?: unknown; name?: unknown } | null;
      const value = (typeof entry === "string" ? [entry] : [item?.id, item?.slug, item?.name])
        .find((candidate): candidate is string => typeof candidate === "string" && Boolean(candidate.trim()));
      if (value) models.add(scrubSecrets(value.trim(), secrets));
    }
    return { ok: true, models: [...models], endpointTried: scrubSecrets(endpoint, secrets), statusCode };
  } catch (error) {
    const message = controller.signal.aborted ? "模型列表请求超时" : error instanceof Error ? error.message : String(error);
    return { ok: false, models: [], endpointTried: scrubSecrets(endpoint, secrets), statusCode, error: scrubSecrets(message, secrets) };
  } finally {
    clearTimeout(timer);
  }
}
