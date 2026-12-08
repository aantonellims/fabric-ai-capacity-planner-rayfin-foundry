// Fabric IQ, the MCP server the app's functions call (packages/functions/src/fabric-iq.ts), asked from here with the signed-in account: what an item id is. The calls are the same
// JSON-RPC sequence the function makes (initialize, notifications/initialized, tools/call), with a token for https://api.fabric.microsoft.com. Only ResolveFabricItem is used: it
// reads, and answers with the item type and, when it knows it, the workspace.
export const MCP_URL = 'https://api.fabric.microsoft.com/v1/mcp/fabriciq';
const PROTOCOL_VERSION = '2025-03-26';

// The answer of the server is JSON, or an event stream whose "data:" line is the JSON.
function parseRpc(body) {
  const dataLine = String(body).split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : body);
}

const NOT_FOUND = /ArtifactNotFound|could not be found|do not have access|not found/i;
const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);

// { kind: 'found', itemType, workspaceId? } | { kind: 'missing' } | { kind: 'refused', status } | { kind: 'unavailable', detail }, for each id, in a Map. Never throws: a failure is an answer.
//   missing      the item does not exist, or this account may not read it (the server says both the same way);
//   refused      Fabric IQ itself turned the account away (HTTP 401 or 403): the app cannot work for this account either;
//   unavailable  the network, a timeout, HTTP 429 or a 5xx answer, or an answer that could not be read.
export async function resolveFabricItems(ids, { token, request = fetch, timeoutMs = 60_000 } = {}) {
  const results = new Map();
  const all = (answer) => { for (const id of ids) results.set(id, answer); return results; };
  let session = null;
  const post = async (payload) => {
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(session ? { 'Mcp-Session-Id': session } : {}) };
    const response = await request(MCP_URL, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) });
    session = response.headers?.get?.('mcp-session-id') ?? session;
    return { status: response.status, body: await response.text() };
  };
  const failed = (status) => (status === 401 || status === 403 ? { kind: 'refused', status } : { kind: 'unavailable', detail: `HTTP ${status}` });
  try {
    const started = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'ai-cu-planner-deploy', version: '1.0' } } });
    if (started.status < 200 || started.status >= 300) return all(failed(started.status));
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    for (const [index, id] of ids.entries()) {
      const called = await post({ jsonrpc: '2.0', id: index + 2, method: 'tools/call', params: { name: 'ResolveFabricItem', arguments: { fabricItemId: id } } });
      if (called.status < 200 || called.status >= 300) { results.set(id, failed(called.status)); continue; }
      let parsed;
      try { parsed = parseRpc(called.body); } catch { results.set(id, { kind: 'unavailable', detail: 'the answer could not be read' }); continue; }
      const texts = (parsed?.result?.content ?? []).map((part) => (typeof part?.text === 'string' ? part.text : '')).filter(Boolean);
      if (parsed?.error || parsed?.result?.isError) {
        const text = parsed?.error?.message ?? texts.join(' ');
        results.set(id, NOT_FOUND.test(text) ? { kind: 'missing' } : { kind: 'unavailable', detail: oneLine(text) || 'Fabric IQ reported an error' });
        continue;
      }
      let item;
      for (const text of texts) {
        try { const value = JSON.parse(text); if (value && typeof value === 'object' && typeof value.itemType === 'string') { item = value; break; } } catch { /* not the JSON of the item */ }
      }
      results.set(id, item
        ? { kind: 'found', itemType: item.itemType, ...(typeof item.workspaceId === 'string' && item.workspaceId ? { workspaceId: item.workspaceId.toLowerCase() } : {}) }
        : { kind: 'unavailable', detail: 'the answer could not be read' });
    }
    return results;
  } catch (error) {
    const detail = error?.cause?.code ?? (error?.name === 'TimeoutError' ? 'timed out' : error?.message) ?? 'no answer';
    for (const id of ids) if (!results.has(id)) results.set(id, { kind: 'unavailable', detail: String(detail) });
    return results;
  }
}
