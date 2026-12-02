import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import supabaseKeepAlive from "../netlify/functions/supabase-keep-alive.js";
import { pingSupabaseDatabase } from "../shared/supabaseKeepAlive.js";

const SECRET = "sb_secret_server";
const PUBLISHABLE = "sb_publishable_browser";
const EMAIL = "ada@example.com";
const ORIGIN = "https://ldhkqqhlztsaljccazti.supabase.co";
const WHEN = "2026-12-02T15:17:00.000Z";
const WHEN_OFFSET = "2026-12-02T15:17:00+00:00";
const WHEN_FRACTION = "2026-12-02T15:17:00.000000+00:00";

function env(extra = {}) {
  return {
    VITE_SUPABASE_URL: ORIGIN,
    VITE_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE,
    SUPABASE_SECRET_KEY: SECRET,
    ...extra,
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function heartbeatFetch(extra = {}) {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push({ url: String(url), ...options });
    const target = String(url);
    if (extra.onRequest) {
      const handled = await extra.onRequest(target, options);
      if (handled) return handled;
    }
    if (target.includes("/rest/v1/accounts")) {
      return jsonResponse(200, [{ paid: false, email: EMAIL }]);
    }
    if (options.method === "GET") {
      return jsonResponse(200, [{ touched_at: WHEN_FRACTION }]);
    }
    const sent = JSON.parse(options.body);
    return jsonResponse(options.method === "POST" ? 201 : 200, [{
      id: sent.id ?? 1,
      touched_at: WHEN_OFFSET,
      email: EMAIL,
    }]);
  };
  return { seen, fetchImpl };
}

async function capture(run) {
  const logs = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => logs.push(args.map(String).join(" "));
  console.error = (...args) => logs.push(args.map(String).join(" "));
  try {
    await run();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return logs.join("\n");
}

test("the keep-alive saves the heartbeat row and reads that time back", async () => {
  const { seen, fetchImpl } = heartbeatFetch();
  const result = await pingSupabaseDatabase({
    env: env(),
    fetchImpl,
    now: () => new Date(WHEN),
  });

  assert.deepEqual(result, { ok: true, status: 200, wrote: true });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].redirect, "error");
  assert.equal(seen[0].url, `${ORIGIN}/rest/v1/project_keepalive?on_conflict=id`);
  assert.deepEqual(JSON.parse(seen[0].body), { id: 1, touched_at: WHEN });
  assert.equal(seen[0].headers.apikey, SECRET);
  assert.equal(seen[0].headers.Authorization, `Bearer ${SECRET}`);
  assert.equal(seen[0].headers.Prefer, "resolution=merge-duplicates,return=representation");
  assert.equal(seen[0].headers["Content-Type"], "application/json");
  assert.equal(seen[1].method, "GET");
  assert.equal(seen[1].body, undefined);
  assert.equal(seen[1].url, `${ORIGIN}/rest/v1/project_keepalive?select=touched_at&id=eq.1`);
  assert.equal(seen.some((call) => call.url.includes("/rest/v1/accounts")), false);
  assert.equal(seen.some((call) => call.url.includes("/auth/")), false);
  assert.equal(JSON.stringify(seen).includes(PUBLISHABLE), false);
  assert.equal(JSON.stringify(result).includes(EMAIL), false);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
});

test("a conflicting heartbeat write is saved with an update", async () => {
  const { seen, fetchImpl } = heartbeatFetch({
    onRequest(target, options) {
      if (options.method === "POST" && target.includes("/rest/v1/project_keepalive")) {
        return jsonResponse(409, { code: "23505", message: "duplicate key" });
      }
      return null;
    },
  });
  const result = await pingSupabaseDatabase({
    env: { SUPABASE_URL: `${ORIGIN}/`, SUPABASE_SECRET_KEY: SECRET },
    fetchImpl,
    now: () => new Date(WHEN),
  });

  assert.deepEqual(result, { ok: true, status: 200, wrote: true });
  assert.deepEqual(seen.map((call) => call.method), ["POST", "PATCH", "GET"]);
  assert.equal(seen[1].url, `${ORIGIN}/rest/v1/project_keepalive?id=eq.1`);
  assert.deepEqual(JSON.parse(seen[1].body), { touched_at: WHEN });
  assert.equal(seen[1].headers.Prefer, "return=representation");
  assert.equal(seen.some((call) => call.url.includes("/rest/v1/accounts")), false);
});

test("a keep-alive that does not get a saved heartbeat fails closed", async () => {
  const paused = await pingSupabaseDatabase({
    env: env(),
    fetchImpl: async () => jsonResponse(540, { message: "Project is paused" }),
  });
  assert.deepEqual(paused, { ok: false, reason: "http_error", status: 540 });

  const page = await pingSupabaseDatabase({
    env: env(),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("not json");
      },
    }),
  });
  assert.deepEqual(page, { ok: false, reason: "not_a_query", status: 200 });

  const objectBody = await pingSupabaseDatabase({
    env: env(),
    fetchImpl: async () => jsonResponse(200, { paid: false }),
  });
  assert.equal(objectBody.ok, false);
  assert.equal(objectBody.reason, "not_a_query");

  const emptyWrite = await pingSupabaseDatabase({
    env: env(),
    fetchImpl: async () => jsonResponse(201, []),
  });
  assert.deepEqual(emptyWrite, { ok: false, reason: "not_a_query", status: 201 });

  const staleRead = await pingSupabaseDatabase({
    env: env(),
    now: () => new Date(WHEN),
    fetchImpl: async (url, options) => {
      if (options.method === "GET") return jsonResponse(200, [{ touched_at: "2020-01-01T00:00:00.000Z" }]);
      return jsonResponse(201, [{ id: 1, touched_at: WHEN_OFFSET }]);
    },
  });
  assert.equal(staleRead.ok, false);
  assert.equal(staleRead.reason, "not_a_query");

  let called = false;
  const missing = await pingSupabaseDatabase({
    env: { VITE_SUPABASE_URL: ORIGIN, SUPABASE_SECRET_KEY: PUBLISHABLE },
    fetchImpl: async () => {
      called = true;
      return jsonResponse(200, []);
    },
  });
  assert.deepEqual(missing, { ok: false, reason: "missing_config" });
  assert.equal(called, false);

  const dropped = await pingSupabaseDatabase({
    env: env(),
    fetchImpl: async () => {
      throw new Error(`connect failed for ${SECRET}`);
    },
  });
  assert.deepEqual(dropped, { ok: false, reason: "request_failed" });
  assert.equal(JSON.stringify(dropped).includes(SECRET), false);
});

test("a missing heartbeat table is reported and still asks the database a question", async () => {
  const seen = [];
  const result = await pingSupabaseDatabase({
    env: env(),
    now: () => new Date(WHEN),
    fetchImpl: async (url, options) => {
      seen.push({ url: String(url), method: options.method, body: options.body });
      if (String(url).includes("/rest/v1/accounts")) {
        return jsonResponse(200, []);
      }
      return jsonResponse(404, {
        code: "PGRST205",
        message: "Could not find the table 'public.project_keepalive' in the schema cache",
      });
    },
  });

  assert.deepEqual(result, { ok: false, reason: "missing_table", status: 404 });
  assert.deepEqual(seen.map((call) => `${call.method} ${call.url}`), [
    `POST ${ORIGIN}/rest/v1/project_keepalive?on_conflict=id`,
    `GET ${ORIGIN}/rest/v1/accounts?select=paid&limit=1`,
  ]);
  assert.equal(seen[1].body, undefined);
  assert.equal(JSON.stringify(result).includes(EMAIL), false);
});

test("the scheduled function logs the outcome and never the key or the row", async () => {
  const seen = [];
  let savedAt = "";
  const okLog = await capture(async () => {
    await supabaseKeepAlive(new Request("https://internal.test/", {
      method: "POST",
      body: JSON.stringify({ next_run: "2026-12-02T21:17:00.000Z" }),
    }), {
      env: env(),
      fetchImpl: async (url, options) => {
        seen.push(String(url));
        if (options.method === "GET") {
          return jsonResponse(200, [{ touched_at: savedAt.replace(".000Z", ".000000+00:00") }]);
        }
        savedAt = JSON.parse(options.body).touched_at;
        return jsonResponse(201, [{
          id: 1,
          touched_at: savedAt.replace(".000Z", "+00:00"),
          email: EMAIL,
          note: SECRET,
        }]);
      },
    });
  });
  assert.equal(seen.length, 2);
  assert.match(seen[0], /\/rest\/v1\/project_keepalive\?on_conflict=id$/);
  assert.match(seen[1], /\/rest\/v1\/project_keepalive\?select=touched_at&id=eq\.1$/);
  assert.equal(okLog, "supabase keep-alive ok. The heartbeat row was saved. Next run: 2026-12-02T21:17:00.000Z");
  assert.equal(okLog.includes(SECRET), false);
  assert.equal(okLog.includes(EMAIL), false);
  assert.equal(okLog.includes(PUBLISHABLE), false);

  let failed;
  const failLog = await capture(async () => {
    try {
      await supabaseKeepAlive(new Request("https://internal.test/", {
        method: "POST",
        body: JSON.stringify({ next_run: "not-a-time", leak: SECRET }),
      }), {
        env: env(),
        fetchImpl: async () => jsonResponse(503, { message: SECRET }),
      });
    } catch (err) {
      failed = err;
    }
  });
  assert.equal(failed?.message, "supabase keep-alive failed");
  assert.equal(failLog, "supabase keep-alive failed. The database did not answer (HTTP 503).");
  assert.equal(failLog.includes(SECRET), false);

  const missingTableLog = await capture(async () => {
    await assert.rejects(
      () => supabaseKeepAlive({}, {
        env: env(),
        fetchImpl: async (url) => {
          if (String(url).includes("/rest/v1/accounts")) return jsonResponse(200, [{ paid: true, email: EMAIL }]);
          return jsonResponse(404, { code: "PGRST205", message: `missing ${SECRET}` });
        },
      }),
      /supabase keep-alive failed/,
    );
  });
  assert.match(missingTableLog, /heartbeat table is not there yet/);
  assert.match(missingTableLog, /project_keepalive SQL/);
  assert.equal(missingTableLog.includes(SECRET), false);
  assert.equal(missingTableLog.includes(EMAIL), false);
  assert.equal(missingTableLog.includes("supabase keep-alive ok"), false);

  let fetched = false;
  const missingLog = await capture(async () => {
    await assert.rejects(
      () => supabaseKeepAlive({}, {
        env: { SUPABASE_SECRET_KEY: "", SUPABASE_URL: "", VITE_SUPABASE_URL: "" },
        fetchImpl: async () => {
          fetched = true;
          return jsonResponse(200, []);
        },
      }),
      /supabase keep-alive failed/,
    );
  });
  assert.equal(fetched, false);
  assert.match(missingLog, /secret key is missing/);
  assert.equal(missingLog.includes("sb_secret_"), false);
});

test("the keep-alive is scheduled four times a day and is not a public page", () => {
  const toml = readFileSync("netlify.toml", "utf8");
  assert.match(toml, /\[functions\."supabase-keep-alive"\]\s+schedule = "17 3,9,15,21 \* \* \*"/);
  const source = readFileSync("netlify/functions/supabase-keep-alive.js", "utf8");
  assert.equal(source.includes("export async function handler"), false);
  assert.equal(source.includes("export const config"), false);
  assert.equal(source.includes("/auth/v1"), false);
  assert.equal(source.includes(SECRET), false);

  const sql = readFileSync("supabase/migrations/20261202150000_project_keepalive.sql", "utf8");
  assert.match(sql, /create table if not exists public\.project_keepalive/i);
  assert.match(sql, /notify pgrst, 'reload schema'/i);
  assert.match(sql, /enable row level security/i);
  assert.match(sql, /revoke all on table public\.project_keepalive from public, anon, authenticated/i);
  assert.match(sql, /grant all on table public\.project_keepalive to service_role/i);
  assert.match(sql, /on conflict \(id\) do nothing/i);
  assert.match(sql, /check \(id = 1\)/i);
  assert.equal(/accounts/i.test(sql), false);
  assert.equal(/auth\.users/i.test(sql), false);
});
