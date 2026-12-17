function errorType(error) {
  const name = error && typeof error.name === "string" ? error.name : "Error";
  return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name) ? name : "Error";
}

export function sendError(res, status, code, message, extraHeaders = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(JSON.stringify({ error: { code, message } }));
}

export function createScienceProxy({
  fetchImpl = globalThis.fetch,
  logger = (diagnostic) => console.error("MOLECULE science proxy failure", diagnostic),
  timeoutMs = 10000,
} = {}) {
  return async function proxy(req, res, port, path, { ownerId, maxBodyBytes = 4096, beforeForward } = {}) {
    try {
      const method = req.method || "GET";
      const hasBody = method === "POST" || method === "PATCH";
      let requestBody = Buffer.alloc(0);
      if (hasBody) {
        const declaredLength = req.headers["content-length"];
        if (declaredLength !== undefined) {
          if (!/^\d+$/.test(declaredLength)) {
            req.resume();
            sendError(res, 400, "INVALID_CONTENT_LENGTH", "Request Content-Length is invalid.");
            return;
          }
          if (!Number.isSafeInteger(Number(declaredLength)) || Number(declaredLength) > maxBodyBytes) {
            req.resume();
            sendError(res, 413, "REQUEST_TOO_LARGE", "Request body exceeds the supported size limit.");
            return;
          }
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > maxBodyBytes) {
            chunks.length = 0;
            req.resume();
            sendError(res, 413, "REQUEST_TOO_LARGE", "Request body exceeds the supported size limit.");
            return;
          }
          chunks.push(chunk);
        }
        requestBody = Buffer.concat(chunks, size);
      }
      if (beforeForward && !(await beforeForward())) return;
      const options = {
        method,
        signal: AbortSignal.timeout(timeoutMs),
      };
      if (hasBody) {
        options.headers = { "content-type": req.headers["content-type"] || "application/json" };
        if (ownerId) options.headers["x-molecule-owner"] = ownerId;
        options.body = requestBody;
      } else if (ownerId) {
        options.headers = { "x-molecule-owner": ownerId };
      }

      const upstream = await fetchImpl("http://127.0.0.1:" + port + path, options);
      const body = await upstream.text();
      if (!upstream.ok) {
        // Storage conditions the person can understand; fixed text only, never upstream detail.
        let upstreamCode;
        try { upstreamCode = JSON.parse(body)?.error?.code; } catch { upstreamCode = undefined; }
        if (upstream.status === 507 && upstreamCode === "STORAGE_LIMIT_REACHED") {
          sendError(res, 507, "STORAGE_LIMIT_REACHED", "Saved-molecule storage limit reached. Delete a saved molecule or try again later.");
        } else if (upstream.status === 503 && upstreamCode === "PERSISTENCE_UNAVAILABLE") {
          sendError(res, 503, "PERSISTENCE_UNAVAILABLE", "Saved molecule storage is temporarily unavailable. Please try again shortly.", { "Retry-After": "5" });
        } else if (upstream.status >= 500) {
          sendError(res, 502, "SCIENCE_SERVICE_FAILURE", "The chemistry service could not complete the request.");
        } else {
          sendError(res, upstream.status, "SCIENCE_REQUEST_REJECTED", "The chemistry request could not be completed.");
        }
        return;
      }

      let payload;
      try { payload = JSON.parse(body); }
      catch {
        sendError(res, 502, "SCIENCE_SERVICE_INVALID_RESPONSE", "The chemistry service returned an invalid response.");
        return;
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        sendError(res, 502, "SCIENCE_SERVICE_INVALID_RESPONSE", "The chemistry service returned an invalid response.");
        return;
      }
      res.writeHead(upstream.status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(body);
    } catch (error) {
      const name = errorType(error);
      try { logger({ errorType: name }); } catch { /* diagnostics must never affect the public response */ }
      const timedOut = name === "TimeoutError" || name === "AbortError";
      sendError(
        res,
        timedOut ? 504 : 503,
        timedOut ? "SCIENCE_SERVICE_TIMEOUT" : "SCIENCE_SERVICE_UNAVAILABLE",
        timedOut ? "The chemistry service did not respond in time." : "The chemistry service is temporarily unavailable.",
      );
    }
  };
}
