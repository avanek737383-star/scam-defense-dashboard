// Persona model backend (Dan migration, Dec 22 2026).
// Mac rollback path: Apple on-device FM (OpenAI-compatible, port 1976).
// Dan path: Llama 3.2 3B Q3_K_M in local Ollama on the GTX 1050 (2 GB).
// Q3_K_M full offload only fits with a small batch: default num_batch 512
// makes a ~587 MiB Vulkan compute buffer and the runner aborts on OOM;
// num_batch 64 + num_ctx 2048 measured 1,881 MiB VRAM, warm TTFT ~0.5 s,
// total persona reply 1.8-3.0 s (Dec 22 2026 benchmark, real persona prompt).
export const PERSONA_BACKEND = () => (process.env.PERSONA_BACKEND || 'apple').toLowerCase();
export const OLLAMA_BASE = () => (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
export const OLLAMA_MODEL = () => process.env.OLLAMA_MODEL || 'llama3.2:3b-instruct-q3_K_M';
export const APPLE_FM_BASE = () => (process.env.APPLE_FM_BASE_URL || 'http://127.0.0.1:1976/v1').replace(/\/$/, '');
export function ollamaOptions(maxTokens) {
  return {
    num_ctx: Number(process.env.OLLAMA_NUM_CTX || 2048),
    num_gpu: Number(process.env.OLLAMA_NUM_GPU || 99),
    num_batch: Number(process.env.OLLAMA_NUM_BATCH || 64),
    num_predict: maxTokens,
  };
}
export function modelLabel() {
  return PERSONA_BACKEND() === 'ollama'
    ? { provider: 'ollama', model: 'Llama 3.2 3B Q3_K_M (Dan GTX 1050)' }
    : { provider: 'apple', model: 'Apple on-device system model' };
}
export async function modelHealth({ request = fetch } = {}) {
  if (PERSONA_BACKEND() === 'ollama') {
    let r;
    try { r = await request(OLLAMA_BASE() + '/api/tags', { signal: AbortSignal.timeout(5000) }); }
    catch { throw new Error('Local Ollama service is not running on Dan (127.0.0.1:11434). Check the scam-ollama user service.'); }
    if (!r.ok) throw new Error('Local Ollama service is not responding.');
    const d = await r.json().catch(() => ({}));
    if (!(d.models || []).some(m => m.name === OLLAMA_MODEL()))
      throw new Error(`Ollama model ${OLLAMA_MODEL()} is not pulled on Dan.`);
    return true;
  }
  let r;
  try { r = await request(APPLE_FM_BASE().replace(/\/v1$/, '') + '/health', { signal: AbortSignal.timeout(5000) }); }
  catch { throw new Error('Local Apple Foundation Model service is not running on port 1976. Check "sudo fm license" or start the fm service.'); }
  if (!r.ok) throw new Error('Apple model service is not responding.');
  return true;
}
// One chat completion, backend-shaped. Returns plain text content.
export async function modelChat(messages, { temperature = 0.65, maxTokens = 100, signal, request = fetch, timeoutMs = 15000 } = {}) {
  const timeout = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  if (PERSONA_BACKEND() === 'ollama') {
    const response = await request(OLLAMA_BASE() + '/api/chat', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        model: OLLAMA_MODEL(), messages, stream: false,
        keep_alive: process.env.OLLAMA_KEEP_ALIVE || '5m',
        options: { ...ollamaOptions(maxTokens), temperature },
      }),
      signal: timeout,
    });
    const d = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error('Local Llama model unavailable: ' + (d.error || response.status)), { httpFailure: true });
    return String(d.message?.content || '');
  }
  const response = await request(APPLE_FM_BASE() + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ model: 'system', messages, max_tokens: maxTokens, temperature, stream: false }),
    signal: timeout,
  });
  const d = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error('Apple model unavailable: ' + (d.error?.message || response.status)), { httpFailure: true });
  return String(d.choices?.[0]?.message?.content || '');
}
// Load + prompt-cache warm so the first live turn is not the cold one
// (cold load+prompt measured ~6-12 s; warm TTFT ~0.5 s). Best-effort.
export async function warmModel(systemContent, { request = fetch } = {}) {
  if (PERSONA_BACKEND() !== 'ollama') return false;
  try {
    await modelChat(
      [{ role: 'system', content: systemContent }, { role: 'user', content: 'Hello?' }],
      { temperature: 0, maxTokens: 1, request, timeoutMs: 60000 });
    return true;
  } catch { return false; }
}
// Idle unload: frees VRAM so FAH folding can resume (Andrew, Dec 22 2026).
export async function unloadModel({ request = fetch } = {}) {
  if (PERSONA_BACKEND() !== 'ollama') return false;
  try {
    const r = await request(OLLAMA_BASE() + '/api/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: OLLAMA_MODEL(), messages: [], keep_alive: 0 }),
      signal: AbortSignal.timeout(15000),
    });
    return r.ok;
  } catch { return false; }
}
