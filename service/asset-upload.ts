import type { IncomingMessage, ServerResponse } from "node:http";
import { TLSSocket } from "node:tls";
import * as z from "zod";
import { Assets, MAX_FILES } from "./assets.ts";
import { WorldError } from "./foundry.ts";

const manifest = z.array(z.object({
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
})).min(1).max(MAX_FILES);

const page = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Upload Foundry images</title>
<style>
body { font: 1rem/1.5 system-ui, sans-serif; margin: 3rem auto; max-width: 42rem; padding: 0 1.25rem; color: #222; background: #faf9f6; }
main { background: white; border: 1px solid #d8d5cf; border-radius: .5rem; padding: clamp(1rem, 4vw, 2rem); }
label, input, button { display: block; } input, button { margin-top: .8rem; font: inherit; max-width: 100%; }
button { padding: .45rem .9rem; } li { overflow-wrap: anywhere; }
</style>
<main><h1>Upload Foundry images</h1>
<p>Select up to 20 PNG, JPEG, GIF, or WebP images, at most 4 MiB each and 40 MiB combined.</p>
<form><label for="files">Images</label><input id="files" type="file" accept=".png,.jpg,.jpeg,.gif,.webp" multiple required>
<button disabled>Upload images</button></form>
<p role="status" id="status"></p><ul id="results"></ul></main>
<script src="/asset-upload.js" defer></script></html>`;

const script = `"use strict";
let token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
const form = document.querySelector("form");
const button = form.querySelector("button");
const status = document.querySelector("#status");
const results = document.querySelector("#results");
let requestId;
let claimed = false;
button.disabled = !token;
if (!token) status.textContent = "Open a fresh upload link from Foundry MCP.";

async function call(path, method, body) {
  const headers = { Authorization: "Upload " + token };
  if (typeof body === "string") headers["Content-Type"] = "application/json";
  const response = await fetch("/asset-upload/" + path, { method, headers, body, redirect: "error" });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error.message);
  return data;
}
function render(job) {
  requestId = job.requestId;
  status.textContent = (job.assetState === "complete" ? "Upload finished" : "Uploading") + " · Request " + requestId;
  results.replaceChildren(...job.steps.map(step => {
    const item = document.createElement("li");
    item.dataset.state = step.state;
    item.textContent = step.name + " — " + (step.error?.message ?? (step.state === "confirmed" ? step.path : step.state === "not_run" ? "Waiting" : "Checking upload"));
    return item;
  }));
}
form.addEventListener("submit", async event => {
  event.preventDefault();
  button.disabled = true;
  status.textContent = "Preparing upload…";
  const files = [...document.querySelector("#files").files];
  try {
    const batch = await call("claim", "POST", JSON.stringify(files.map(({ name, size }) => ({ name, size }))));
    claimed = true;
    token = batch.session;
    render(batch);
    for (const step of batch.steps) {
      if (step.state !== "not_run") continue;
      try {
        render(await call("file/" + step.index, "POST", files[step.index]));
      } catch {
        render(await call("status", "GET"));
      }
    }
    if (results.querySelector('[data-state="unknown"], [data-state="not_run"]')) {
      status.textContent = "Some files still need checking. Use request " + requestId + " in Foundry MCP.";
    }
  } catch (error) {
    status.textContent = error.message + (requestId ? " · Request " + requestId : "");
    button.disabled = claimed;
  }
});`;

export function isUploadPath(path: string | undefined) {
  return path === "/asset-upload.js" || path === "/asset-upload" || !!path?.startsWith("/asset-upload/");
}

async function selectedFiles(request: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  request.setTimeout(15000, () => request.destroy());
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 32768) throw new WorldError("BATCH_LIMIT", "The upload selection is too large.");
    chunks.push(chunk);
  }
  try { return manifest.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
  catch { throw new WorldError("BATCH_LIMIT", "Select between 1 and 20 images."); }
}

export async function handleUpload(assets: Assets, request: IncomingMessage, response: ServerResponse, trustedTls = false,
  authorize?: (token: string, claimed: boolean, response: ServerResponse) => Promise<void>) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  const send = (status: number, payload: unknown) => {
    if (!response.destroyed) response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
  };
  try {
    if (!trustedTls && !(request.socket instanceof TLSSocket)) throw new WorldError("FORBIDDEN", "Browser uploads require HTTPS.");
    const path = request.url;
    if (request.method === "GET" && (path === "/asset-upload" || path === "/asset-upload.js")) {
      const html = path === "/asset-upload";
      response.writeHead(200, { "Content-Type": html ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8" }).end(html ? page : script);
      return;
    }
    const token = request.headers.authorization?.match(/^Upload ([a-f0-9]{32}\.[a-f0-9]{64})$/)?.[1];
    if (!token) throw new WorldError("FORBIDDEN", "Open a valid Foundry MCP upload link.");
    await authorize?.(token, path !== "/asset-upload/claim", response);
    const index = path?.match(/^\/asset-upload\/file\/(\d{1,2})$/)?.[1];
    if (request.method === "POST" && path === "/asset-upload/claim") {
      send(200, await assets.claim(token, await selectedFiles(request)));
    } else if (request.method === "POST" && index !== undefined) {
      send(200, await assets.uploadFile(token, Number(index), request));
    } else if (request.method === "GET" && path === "/asset-upload/status") {
      send(200, await assets.uploadStatus(token));
    } else {
      send(404, { error: { code: "NOT_FOUND", message: "Unknown upload endpoint." } });
    }
  } catch (caught) {
    const error = caught instanceof WorldError ? caught : new WorldError("INTERNAL", "The upload could not be completed. Check the request status.");
    const code = { FORBIDDEN: 403, UPLOAD_EXPIRED: 410, UPLOAD_USED: 409, BATCH_LIMIT: 400, INVALID_ARGUMENT: 400, WORLD_UNAVAILABLE: 503 }[error.code] ?? 500;
    send(code, { error: { code: error.code, message: error.message } });
  } finally {
    if (!request.destroyed && !request.readableEnded) request.resume();
  }
}
