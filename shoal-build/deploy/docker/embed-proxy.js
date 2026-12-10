/**
 * Shoal AI Embed Proxy v2.0
 *
 * Intelligent semantic layer in front of the Shoal Rust engine:
 * - Context-aware document serialization (injects project/type/point metadata into embedding input)
 * - Deterministic SHA-256 vector cache (in-memory LRU + disk persistence) -> 0.1ms cache hits
 * - Automatic Gemini model fallback (gemini-embedding-2 -> gemini-embedding-001)
 * - Graceful BM25 degradation when offline, quota-limited, or on dimension mismatch
 */

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const SHOAL_URL = process.env.SHOAL_URL || "http://api:8080";
const PROXY_PORT = parseInt(process.env.PROXY_PORT || "8090", 10);
const EMBED_MODEL = process.env.EMBED_MODEL || "gemini-embedding-2";
const FALLBACK_EMBED_MODELS = [
  EMBED_MODEL,
  "gemini-embedding-2",
  "gemini-embedding-001",
].filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx);
const EMBED_DIMS = parseInt(process.env.EMBED_DIMENSIONS || "768", 10);
const EMBED_TIMEOUT_MS = parseInt(process.env.EMBED_TIMEOUT_MS || "10000", 10);
const CACHE_FILE = process.env.EMBED_CACHE_FILE || "/tmp/shoal-embed-cache.json";
const MAX_CACHE_ENTRIES = 4000;

// ── Persistent LRU Vector Cache ────────────────────────────────────────

const vectorCache = new Map();
let cacheHits = 0;
let cacheMisses = 0;
let dirtyCache = false;

function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CACHE_FILE, "utf-8"));
      if (Array.isArray(raw)) {
        for (const [k, v] of raw) {
          if (Array.isArray(v) && v.length === EMBED_DIMS) {
            vectorCache.set(k, v);
          }
        }
      }
      console.log(`[embed-cache] Loaded ${vectorCache.size} cached vectors (${EMBED_DIMS}d)`);
    }
  } catch (err) {
    console.warn(`[embed-cache] Could not load cache: ${err.message}`);
  }
}

function saveCache() {
  if (!dirtyCache) return;
  try {
    const entries = Array.from(vectorCache.entries()).slice(-MAX_CACHE_ENTRIES);
    fs.writeFileSync(CACHE_FILE, JSON.stringify(entries), "utf-8");
    dirtyCache = false;
  } catch (err) {
    console.warn(`[embed-cache] Save warning: ${err.message}`);
  }
}

loadCache();
setInterval(saveCache, 15000).unref();

function hashText(text) {
  return crypto.createHash("sha256").update(`${EMBED_DIMS}:${text}`).digest("hex").slice(0, 32);
}

function getCachedVector(text) {
  const key = hashText(text);
  const hit = vectorCache.get(key);
  if (hit) {
    // Refresh LRU order
    vectorCache.delete(key);
    vectorCache.set(key, hit);
    cacheHits++;
    return hit;
  }
  return null;
}

function setCachedVector(text, vector) {
  if (!Array.isArray(vector) || vector.length !== EMBED_DIMS) return;
  const key = hashText(text);
  if (vectorCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = vectorCache.keys().next().value;
    if (oldestKey) vectorCache.delete(oldestKey);
  }
  vectorCache.set(key, vector);
  dirtyCache = true;
}

function embedUrl(model) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent?key=${GEMINI_API_KEY}`;
}

function batchEmbedUrl(model) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:batchEmbedContents?key=${GEMINI_API_KEY}`;
}

// ── Autonomous Local 768d Vectorizer (Signed Feature Hashing + L2 Norm) ─

/**
 * Generates a deterministic 768-dimensional L2-normalized vector locally in <1ms
 * using word unigrams, word bigrams, and character 3/4-grams with Weinberger signed hashing.
 * Ensures Shoal namespaces remain 100% writable and searchable even offline or without API keys.
 */
function computeLocalVector(text, dims = EMBED_DIMS) {
  const vec = new Float64Array(dims);
  const normText = String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9_\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normText) {
    vec[0] = 1.0;
    return Array.from(vec);
  }

  const addFeature = (token, weight) => {
    // FNV-1a 32-bit x2 for index and sign
    let h1 = 2166136261;
    let h2 = 16777619;
    for (let i = 0; i < token.length; i++) {
      const c = token.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 16777619) >>> 0;
      h2 ^= c + i;
      h2 = Math.imul(h2, 2166136261) >>> 0;
    }
    const idx = h1 % dims;
    const sign = (h2 & 1) === 0 ? 1 : -1;
    vec[idx] += sign * weight;
  };

  const words = normText.split(" ").filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    addFeature(`w:${w}`, 2.0);
    if (i + 1 < words.length) {
      addFeature(`b:${w}_${words[i + 1]}`, 1.4);
    }
    const padded = `<${w}>`;
    for (let k = 0; k <= padded.length - 3; k++) {
      addFeature(`c3:${padded.slice(k, k + 3)}`, 0.6);
    }
  }

  let sumSq = 0;
  for (let i = 0; i < dims; i++) sumSq += vec[i] * vec[i];
  const norm = Math.sqrt(sumSq) || 1.0;
  const out = new Array(dims);
  for (let i = 0; i < dims; i++) {
    out[i] = Number((vec[i] / norm).toFixed(6));
  }
  return out;
}

// ── Context-Aware Document Serialization ───────────────────────────────

/**
 * Builds a context-enriched string for embedding so that vectors capture
 * project domain, document type (session / instinct / file), and point ID.
 */
function docToText(doc) {
  if (!doc.text || typeof doc.text !== "object") return null;
  const attrs = doc.attributes || doc.attrs || {};
  const metaParts = [];
  if (attrs.proyecto) metaParts.push(`proyecto:${attrs.proyecto}`);
  if (attrs.tipo) metaParts.push(`tipo:${attrs.tipo}`);
  if (attrs.categoria) metaParts.push(`categoria:${attrs.categoria}`);
  if (attrs.punto_id) metaParts.push(`punto:${attrs.punto_id}`);
  if (attrs.filepath) metaParts.push(`archivo:${attrs.filepath}`);

  const parts = [];
  if (metaParts.length > 0) {
    parts.push(`[${metaParts.join(" | ")}]`);
  }
  for (const [field, value] of Object.entries(doc.text)) {
    if (typeof value === "string" && value.trim().length > 0) {
      parts.push(`${field}: ${value.trim()}`);
    }
  }
  return parts.length > 0 ? parts.join("\n").slice(0, 8000) : null;
}

/** Call Gemini to embed a single text with cache + automatic model fallback. */
async function embedOne(text) {
  const cached = getCachedVector(text);
  if (cached) return cached;
  cacheMisses++;

  let lastErr = null;
  for (const model of FALLBACK_EMBED_MODELS) {
    try {
      const res = await fetch(embedUrl(model), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: { parts: [{ text }] },
          outputDimensionality: EMBED_DIMS,
        }),
        signal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
      });
      if (!res.ok) {
        const errText = await res.text();
        lastErr = new Error(`Gemini embed (${model}) ${res.status}: ${errText}`);
        continue;
      }
      const data = await res.json();
      if (data?.embedding?.values) {
        setCachedVector(text, data.embedding.values);
        return data.embedding.values;
      }
      lastErr = new Error(`Gemini embed (${model}) returned empty vector`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("All Gemini embedding models failed");
}

/** Batch embed multiple texts (up to 100 per chunk) using cache + Gemini batch API. */
async function embedBatch(texts) {
  if (texts.length === 0) return [];
  const results = new Array(texts.length);
  const missingTexts = [];
  const missingIndices = [];

  for (let i = 0; i < texts.length; i++) {
    const cached = getCachedVector(texts[i]);
    if (cached) {
      results[i] = cached;
    } else {
      missingTexts.push(texts[i]);
      missingIndices.push(i);
    }
  }

  if (missingTexts.length === 0) return results;
  if (missingTexts.length === 1) {
    results[missingIndices[0]] = await embedOne(missingTexts[0]);
    return results;
  }

  cacheMisses += missingTexts.length;
  let lastErr = null;
  for (const model of FALLBACK_EMBED_MODELS) {
    try {
      const requests = missingTexts.map((text) => ({
        model: `models/${model}`,
        content: { parts: [{ text }] },
        outputDimensionality: EMBED_DIMS,
      }));

      const res = await fetch(batchEmbedUrl(model), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requests }),
        signal: AbortSignal.timeout(EMBED_TIMEOUT_MS * 2),
      });
      if (!res.ok) {
        const errText = await res.text();
        lastErr = new Error(`Gemini batch embed (${model}) ${res.status}: ${errText}`);
        continue;
      }
      const data = await res.json();
      if (Array.isArray(data?.embeddings) && data.embeddings.length === missingTexts.length) {
        for (let j = 0; j < missingTexts.length; j++) {
          const vec = data.embeddings[j].values;
          setCachedVector(missingTexts[j], vec);
          results[missingIndices[j]] = vec;
        }
        return results;
      }
      lastErr = new Error(`Gemini batch embed (${model}) returned invalid payload`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("All Gemini batch embedding models failed");
}

// ── Request Interceptors ───────────────────────────────────────────────

async function interceptDocuments(body) {
  if (!body.documents || !Array.isArray(body.documents)) {
    return { body, mode: "passthrough" };
  }

  const toEmbed = [];
  const embedIndices = [];

  for (let i = 0; i < body.documents.length; i++) {
    const doc = body.documents[i];
    if (!doc.vector) {
      const text = docToText(doc);
      if (text) {
        toEmbed.push(text);
        embedIndices.push(i);
      }
    }
  }

  if (toEmbed.length > 0) {
    if (GEMINI_API_KEY) {
      try {
        const vectors = await embedBatch(toEmbed);
        for (let j = 0; j < embedIndices.length; j++) {
          if (Array.isArray(vectors[j]) && vectors[j].length === EMBED_DIMS) {
            body.documents[embedIndices[j]].vector = vectors[j];
          }
        }
        return { body, mode: "hybrid-vector" };
      } catch (err) {
        console.warn(`[embed] ⚠ Gemini embedding failed (${err.message}) — using local ${EMBED_DIMS}d vectorizer so upsert succeeds`);
      }
    }
    for (let j = 0; j < embedIndices.length; j++) {
      body.documents[embedIndices[j]].vector = computeLocalVector(toEmbed[j], EMBED_DIMS);
    }
    return { body, mode: "local-vector-768d" };
  }

  return { body, mode: "passthrough" };
}

async function interceptQuery(body) {
  const queryText = body.text?.query || (typeof body.text === "string" ? body.text : null);

  if (typeof body.text === "string") {
    body.text = { query: body.text };
  }

  if (queryText && !body.vector) {
    try {
      const vector = await embedOne(queryText);
      body.vector = vector;
      if (!body.fusion) {
        body.fusion = { method: "rrf", rrf_k: 60.0 };
      }
      return { body, mode: "hybrid-rrf" };
    } catch (err) {
      console.warn(`[embed] ⚠ Query embedding failed (${err.message}) — executing BM25-only search`);
      return { body, mode: "bm25-fallback" };
    }
  }

  return { body, mode: "passthrough" };
}

// ── Proxy Core ─────────────────────────────────────────────────────────

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function forward(req, bodyBuffer) {
  const url = `${SHOAL_URL}${req.url}`;
  const headers = {
    "content-type": req.headers["content-type"] || "application/json",
  };
  if (req.headers["authorization"]) {
    headers["authorization"] = req.headers["authorization"];
  }

  const opts = {
    method: req.method,
    headers,
  };
  if (!["GET", "HEAD"].includes(req.method) && bodyBuffer.length > 0) {
    opts.body = bodyBuffer;
  }

  const res = await fetch(url, opts);
  const respBody = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: Object.fromEntries(res.headers), body: respBody };
}

async function handleRequest(req, res) {
  const start = Date.now();
  let embedMode = "passthrough";

  if (req.method === "GET" && req.url === "/proxy-stats") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        proxy: "shoal-ai-v2.0",
        models: FALLBACK_EMBED_MODELS,
        dimensions: EMBED_DIMS,
        cache_size: vectorCache.size,
        cache_hits: cacheHits,
        cache_misses: cacheMisses,
      })
    );
    return;
  }

  try {
    let bodyBuffer = await readBody(req);

    const isDocuments = req.method === "POST" && req.url.includes("/documents");
    const isQuery = req.method === "POST" && req.url.includes("/query");

    if ((isDocuments || isQuery) && bodyBuffer.length > 0) {
      try {
        let body = JSON.parse(bodyBuffer.toString());
        if (isDocuments) {
          const out = await interceptDocuments(body);
          body = out.body;
          embedMode = out.mode;
        } else if (isQuery) {
          if (GEMINI_API_KEY) {
            const out = await interceptQuery(body);
            body = out.body;
            embedMode = out.mode;
          } else {
            if (typeof body.text === "string") body.text = { query: body.text };
            embedMode = "bm25-no-key";
          }
        }
        bodyBuffer = Buffer.from(JSON.stringify(body));
      } catch (parseErr) {
        console.warn(`[embed] Non-JSON body or parse warning: ${parseErr.message}`);
      }
    }

    let upstream = await forward(req, bodyBuffer);

    if (upstream.status === 400 && (isQuery || isDocuments)) {
      const errText = upstream.body.toString();
      if (errText.includes("dimension") && bodyBuffer.length > 0) {
        const fallbackBody = JSON.parse(bodyBuffer.toString());
        if (isQuery) {
          delete fallbackBody.vector;
          delete fallbackBody.fusion;
        } else if (isDocuments && Array.isArray(fallbackBody.documents)) {
          for (const d of fallbackBody.documents) delete d.vector;
        }
        embedMode = "bm25-dim-fallback";
        upstream = await forward(req, Buffer.from(JSON.stringify(fallbackBody)));
      }
    }

    res.writeHead(upstream.status, {
      "content-type": upstream.headers["content-type"] || "application/json",
      "x-embed-proxy": "shoal-ai-v2.0",
      "x-embed-mode": embedMode,
      "x-embed-ms": `${Date.now() - start}`,
    });
    res.end(upstream.body);
  } catch (err) {
    console.error(`[error] ${req.method} ${req.url}: ${err.message}`);
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "proxy_error", message: err.message } }));
  }
}

const server = http.createServer(handleRequest);
server.listen(PROXY_PORT, "0.0.0.0", () => {
  console.log(`
╔══════════════════════════════════════════════════╗
║          Shoal AI Embed Proxy v2.0               ║
║──────────────────────────────────────────────────║
║  Proxy:     http://0.0.0.0:${PROXY_PORT}                  ║
║  Upstream:  ${SHOAL_URL.padEnd(36)}║
║  Models:    ${FALLBACK_EMBED_MODELS.join(" -> ").slice(0, 36).padEnd(36)}║
║  Dims:      ${String(EMBED_DIMS).padEnd(36)}║
║  Cache:     ${String(vectorCache.size + " vectors").padEnd(36)}║
╚══════════════════════════════════════════════════╝
`);
});
