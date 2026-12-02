import { supabaseProjectUrl } from "./session.js";

function secretKey(env) {
  const secret = String(env?.SUPABASE_SECRET_KEY || "").trim();
  return secret.startsWith("sb_secret_") ? secret : "";
}

function parsedInstant(value) {
  const text = String(value ?? "").trim();
  if (!text) return NaN;
  const normalized = text.replace(
    /(\.\d{3})\d+(?=(?:Z|[+-]\d{2}:?\d{2})$)/i,
    "$1",
  );
  const time = Date.parse(normalized);
  return Number.isFinite(time) ? time : NaN;
}

function sameInstant(left, right) {
  const a = parsedInstant(left);
  const b = parsedInstant(right);
  return Number.isFinite(a) && a === b;
}

function heartbeatRows(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object" && Object.hasOwn(data, "touched_at")) return [data];
  return [];
}

function savedHeartbeat(data, touchedAt) {
  return heartbeatRows(data).some((row) => sameInstant(row?.touched_at, touchedAt));
}

function failed(result) {
  const out = { ok: false, reason: result.reason || "http_error" };
  if (result.status) out.status = result.status;
  return out;
}

function missingTable(status, data) {
  if (data?.code === "PGRST205") return true;
  const message = String(data?.message || "");
  return status === 404 && message.includes("project_keepalive");
}

async function readBody(response) {
  try {
    return typeof response?.json === "function" ? await response.json() : null;
  } catch {
    return null;
  }
}

async function callDatabase({ origin, secret, fetchImpl, method, path, body, prefer }) {
  const headers = {
    apikey: secret,
    Authorization: `Bearer ${secret}`,
    Accept: "application/json",
    "Cache-Control": "no-cache",
  };
  if (body != null) headers["Content-Type"] = "application/json";
  if (prefer) headers.Prefer = prefer;

  let response;
  try {
    response = await fetchImpl(new URL(path, origin).toString(), {
      method,
      redirect: "error",
      headers,
      body: body == null ? undefined : JSON.stringify(body),
    });
  } catch {
    return { ok: false, reason: "request_failed" };
  }

  const status = Number(response?.status) || 0;
  const data = await readBody(response);
  if (missingTable(status, data)) {
    return { ok: false, reason: "missing_table", status };
  }
  if (!response?.ok) {
    return { ok: false, reason: "http_error", status };
  }
  return { ok: true, status, data };
}

/**
 * Save the single project_keepalive row, then read that time back.
 * A free Supabase project stays active when a few real database
 * requests arrive each day. This write is one private clock row.
 * Account rows are not changed. Until the one-time SQL has created
 * the table, one accounts value is read and thrown away, so the
 * database still receives a request.
 */
export async function pingSupabaseDatabase({ env, fetchImpl = fetch, now = () => new Date() } = {}) {
  const origin = supabaseProjectUrl(env);
  const secret = secretKey(env);
  if (!origin || !secret) {
    return { ok: false, reason: "missing_config" };
  }

  const touchedAt = now().toISOString();
  const payload = { id: 1, touched_at: touchedAt };
  let write = await callDatabase({
    origin,
    secret,
    fetchImpl,
    method: "POST",
    path: "/rest/v1/project_keepalive?on_conflict=id",
    body: payload,
    prefer: "resolution=merge-duplicates,return=representation",
  });

  if (write.reason === "missing_table") {
    await callDatabase({
      origin,
      secret,
      fetchImpl,
      method: "GET",
      path: "/rest/v1/accounts?select=paid&limit=1",
    });
    return { ok: false, reason: "missing_table", status: write.status };
  }

  if (write.status === 409) {
    write = await callDatabase({
      origin,
      secret,
      fetchImpl,
      method: "PATCH",
      path: "/rest/v1/project_keepalive?id=eq.1",
      body: { touched_at: touchedAt },
      prefer: "return=representation",
    });
  }

  if (!write.ok) return failed(write);
  if (!savedHeartbeat(write.data, touchedAt)) {
    return failed({ reason: "not_a_query", status: write.status });
  }

  const read = await callDatabase({
    origin,
    secret,
    fetchImpl,
    method: "GET",
    path: "/rest/v1/project_keepalive?select=touched_at&id=eq.1",
  });
  if (!read.ok) return failed(read);
  if (!savedHeartbeat(read.data, touchedAt)) {
    return failed({ reason: "not_a_query", status: read.status });
  }
  return { ok: true, status: read.status, wrote: true };
}
