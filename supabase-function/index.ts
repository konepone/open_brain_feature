import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const OPENROUTER_API_KEY = Deno.env.get("OPENROUTER_API_KEY")!;
const BRAIN_API_KEY = Deno.env.get("BRAIN_API_KEY")!;

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// --- CORS headers (for Chrome Extension access) ---

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-brain-key",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function errorResponse(message: string, status = 400): Response {
  return jsonResponse({ error: message }, status);
}

// --- Shared helpers ---

async function getEmbedding(text: string): Promise<number[]> {
  const r = await fetch(`${OPENROUTER_BASE}/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "openai/text-embedding-3-small", input: text }),
  });
  if (!r.ok) throw new Error(`Embedding failed: ${r.status}`);
  const d = await r.json();
  return d.data[0].embedding;
}

async function extractMetadata(text: string): Promise<Record<string, unknown>> {
  const r = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `Extract metadata from the user's captured thought. Return JSON with:
- "people": array of people mentioned (empty if none)
- "action_items": array of implied to-dos (empty if none)
- "dates_mentioned": array of dates YYYY-MM-DD (empty if none)
- "topics": array of 1-3 short topic tags (always at least one)
- "type": one of "observation", "task", "idea", "reference", "person_note"
Only extract what's explicitly there.`,
        },
        { role: "user", content: text },
      ],
    }),
  });
  const d = await r.json();
  try {
    return JSON.parse(d.choices[0].message.content);
  } catch {
    return { topics: ["uncategorized"], type: "observation" };
  }
}

// --- Action handlers ---

async function handleSave(content: string): Promise<Response> {
  if (!content || !content.trim()) {
    return errorResponse("Missing 'content' field");
  }

  const [embedding, metadata] = await Promise.all([
    getEmbedding(content),
    extractMetadata(content),
  ]);

  const { error } = await supabase.from("thoughts").insert({
    content,
    embedding,
    metadata: { ...metadata, source: "browser" },
  });

  if (error) {
    return errorResponse(`Supabase insert failed: ${error.message}`, 500);
  }

  return jsonResponse({
    ok: true,
    message: "Thought saved",
    metadata: { ...metadata, source: "browser" },
  });
}

async function handleSearch(query: string, source?: string): Promise<Response> {
  if (!query || !query.trim()) {
    return errorResponse("Missing 'query' field");
  }

  const queryEmbedding = await getEmbedding(query);

  const { data, error } = await supabase.rpc("match_thoughts", {
    query_embedding: queryEmbedding,
    match_threshold: 0.3,
    match_count: 5,
    filter: source ? { source } : {},
  });

  if (error) {
    return errorResponse(`Search failed: ${error.message}`, 500);
  }

  const results = (data || []).map(
    (t: { content: string; metadata: Record<string, unknown>; similarity: number; created_at: string }) => ({
      content: t.content,
      metadata: t.metadata,
      similarity: t.similarity,
      created_at: t.created_at,
    })
  );

  return jsonResponse({ ok: true, results });
}

async function handleStats(): Promise<Response> {
  const { count } = await supabase
    .from("thoughts")
    .select("*", { count: "exact", head: true });

  const { data } = await supabase
    .from("thoughts")
    .select("metadata")
    .order("created_at", { ascending: false });

  const types: Record<string, number> = {};
  const topics: Record<string, number> = {};

  for (const r of data || []) {
    const m = (r.metadata || {}) as Record<string, unknown>;
    if (m.type) types[m.type as string] = (types[m.type as string] || 0) + 1;
    if (Array.isArray(m.topics))
      for (const t of m.topics) topics[t as string] = (topics[t as string] || 0) + 1;
  }

  const sortTop = (o: Record<string, number>, n: number) =>
    Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);

  return jsonResponse({
    ok: true,
    stats: {
      total: count,
      types: Object.fromEntries(sortTop(types, 10)),
      top_topics: Object.fromEntries(sortTop(topics, 10)),
    },
  });
}

async function handleSaveAndRelate(content: string, context?: string): Promise<Response> {
  if (!content || !content.trim()) {
    return errorResponse("Missing 'content' field");
  }

  // If context provided, append it to the saved content
  const saveContent = context
    ? content + "\n\n(Source: " + context + ")"
    : content;

  // Save the thought
  const [embedding, metadata] = await Promise.all([
    getEmbedding(saveContent),
    extractMetadata(saveContent),
  ]);

  const { error: insertError } = await supabase.from("thoughts").insert({
    content: saveContent,
    embedding,
    metadata: { ...metadata, source: "browser" },
  });

  if (insertError) {
    return errorResponse(`Supabase insert failed: ${insertError.message}`, 500);
  }

  // Search for related thoughts using the saved content
  const { data: related, error: searchError } = await supabase.rpc("match_thoughts", {
    query_embedding: embedding,
    match_threshold: 0.3,
    match_count: 4, // fetch one extra in case the just-saved thought is returned
    filter: {},
  });

  if (searchError) {
    // Save succeeded but search failed — still return success with empty related
    return jsonResponse({
      ok: true,
      message: "Thought saved",
      metadata: { ...metadata, source: "browser" },
      related: [],
    });
  }

  // Exclude the just-saved thought by matching content, limit to 3
  const relatedResults = (related || [])
    .filter((t: { content: string }) => t.content !== saveContent)
    .slice(0, 3)
    .map((t: { content: string; similarity: number; created_at: string }) => ({
      content: t.content,
      similarity: t.similarity,
      created_at: t.created_at,
    }));

  return jsonResponse({
    ok: true,
    message: "Thought saved",
    metadata: { ...metadata, source: "browser" },
    related: relatedResults,
  });
}

async function handleDelete(content: string): Promise<Response> {
  if (!content || !content.trim()) {
    return errorResponse("Missing 'content' field");
  }

  const { data, error: selectError } = await supabase
    .from("thoughts")
    .select("id")
    .eq("content", content)
    .limit(1)
    .maybeSingle();

  if (selectError) {
    return errorResponse(`Lookup failed: ${selectError.message}`, 500);
  }

  if (!data) {
    return jsonResponse({ ok: false, error: "Thought not found" }, 404);
  }

  const { error: deleteError } = await supabase
    .from("thoughts")
    .delete()
    .eq("id", data.id);

  if (deleteError) {
    return errorResponse(`Delete failed: ${deleteError.message}`, 500);
  }

  return jsonResponse({ ok: true, message: "Thought deleted" });
}

// --- Main handler ---

Deno.serve(async (req: Request): Promise<Response> => {
  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return errorResponse("Method not allowed", 405);
  }

  // Auth check
  const apiKey = req.headers.get("x-brain-key");
  if (!apiKey || apiKey !== BRAIN_API_KEY) {
    return errorResponse("Unauthorized", 401);
  }

  try {
    const body = await req.json();
    const { action } = body;

    switch (action) {
      case "save":
        return await handleSave(body.content);
      case "search":
        return await handleSearch(body.query, body.source);
      case "save_and_relate":
        return await handleSaveAndRelate(body.content, body.context);
      case "stats":
        return await handleStats();
      case "delete":
        return await handleDelete(body.content);
      default:
        return errorResponse(`Unknown action: ${action}. Valid actions: save, search, save_and_relate, stats, delete`);
    }
  } catch (err) {
    console.error("brain-api error:", err);
    return errorResponse("Internal server error", 500);
  }
});
