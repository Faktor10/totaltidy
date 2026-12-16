import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  CanvasError,
  createCanvas,
  joinSession,
} from "@github/copilot-sdk/extension";
import declaration from "./extension.json" with { type: "json" };

const pageUrl = new URL("./page.html", import.meta.url);
const pagePath = fileURLToPath(pageUrl);
const instanceServers = new Map();
const instanceViews = new Map();

function sendJson(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 16_384) throw new CanvasError("invalid_input", "Request body is too large.");
  }
  try {
    return JSON.parse(raw || "{}");
  } catch {
    throw new CanvasError("invalid_input", "Request body must be valid JSON.");
  }
}

async function openInstance(instanceId, input) {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(instanceId)) {
    throw new CanvasError("invalid_instance", "Invalid instance ID.");
  }

  const initialView = input?.view;
  if (initialView && !["architecture", "capture", "auth"].includes(initialView)) {
    throw new CanvasError("invalid_input", "View must be architecture, capture, or auth.");
  }
  if (initialView) instanceViews.set(instanceId, initialView);
  if (!instanceViews.has(instanceId)) instanceViews.set(instanceId, "architecture");

  const existing = instanceServers.get(instanceId);
  if (existing) return existing.url;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/") {
      try {
        const html = await readFile(pagePath, "utf8");
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(html);
      } catch (error) {
        session.log("Failed to read architecture canvas", error);
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("Canvas unavailable");
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      sendJson(res, 200, { view: instanceViews.get(instanceId) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/view") {
      try {
        const body = await readJson(req);
        const view = body?.view;
        if (!["architecture", "capture", "auth"].includes(view)) {
          sendJson(res, 400, { error: "View must be architecture, capture, or auth." });
          return;
        }
        instanceViews.set(instanceId, view);
        sendJson(res, 200, { view });
      } catch (error) {
        if (error instanceof CanvasError) {
          sendJson(res, 400, { error: error.message });
        } else {
          sendJson(res, 500, { error: "Unable to update view." });
        }
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new CanvasError("server_start_failed", "Could not start the architecture canvas.");
  }

  const record = { server, url: `http://127.0.0.1:${address.port}/` };
  instanceServers.set(instanceId, record);
  return record.url;
}

const actionHandlers = {
  set_view: async ({ instanceId, input }) => {
    const view = input?.view;
    if (!["architecture", "capture", "auth"].includes(view)) {
      throw new CanvasError("invalid_input", "View must be architecture, capture, or auth.");
    }
    instanceViews.set(instanceId, view);
    return { view };
  },
};

const session = await joinSession({
  canvases: declaration.canvases.map((canvas) =>
    createCanvas({
      ...canvas,
      actions: canvas.actions?.map((action) => ({
        ...action,
        handler: actionHandlers[action.name],
      })),
      open: async ({ instanceId, input }) => ({
        url: await openInstance(instanceId, input),
      }),
      onClose: async ({ instanceId }) => {
        const record = instanceServers.get(instanceId);
        if (record) {
          await new Promise((resolve) => record.server.close(resolve));
          instanceServers.delete(instanceId);
        }
      },
    }),
  ),
});
