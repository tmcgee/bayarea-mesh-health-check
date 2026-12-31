// Finished results the app has already dropped, read from the results service
// (a small read-only Cloudflare Worker over the D1 copy). One result at a time,
// by its ID. Never writes.

const MINUTE = 60 * 1000;
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// get(id) answers { record }, { missing: true } or { unavailable: true }.
export function createSavedResults({
  url,
  token,
  timeoutMs = 5000,
  // Finished results never change. A busy one is about 100 KB, so this is a few MB.
  keep = 40,
  missingMs = 10 * MINUTE,
  // An open page asks every 5 s, so an outage must not become a request each time.
  retryMs = 30 * 1000,
  // Made-up IDs cannot use up Cloudflare's 100,000 free requests a day.
  maxPerMinute = 60,
  fetchImpl = fetch,
  now = Date.now,
  onError = () => {},
}) {
  const base = String(url || '').replace(/\/+$/, '');
  const enabled = Boolean(base && token);
  const answers = new Map();
  const pending = new Map();
  let minute = 0;
  let asked = 0;

  function remember(id, answer, ms) {
    answers.delete(id);
    answers.set(id, { answer, until: ms ? now() + ms : Infinity });
    while (answers.size > keep) {
      answers.delete(answers.keys().next().value);
    }
    return answer;
  }

  async function ask(id) {
    const current = Math.floor(now() / MINUTE);
    if (current !== minute) {
      minute = current;
      asked = 0;
    }
    asked += 1;
    if (asked > maxPerMinute) {
      return { unavailable: true };
    }
    try {
      const response = await fetchImpl(`${base}/results/${id}`, {
        headers: { 'x-results-token': token },
        redirect: 'manual', // never pass the token on to another address
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await response.json();
      if (response.status === 200 && body?.session?.session_id === id) {
        return remember(id, { record: body });
      }
      // Only this service's own answer means the result does not exist.
      if (response.status === 404 && body?.error === 'result_not_found') {
        return remember(id, { missing: true }, missingMs);
      }
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      onError(error);
      return remember(id, { unavailable: true }, retryMs);
    }
  }

  async function get(rawId) {
    const id = String(rawId || '').toLowerCase();
    if (!enabled || !ID.test(id)) {
      return { missing: true };
    }
    const kept = answers.get(id);
    if (kept && now() < kept.until) {
      return kept.answer;
    }
    if (!pending.has(id)) {
      pending.set(id, ask(id).finally(() => pending.delete(id)));
    }
    return pending.get(id);
  }

  return { enabled, get };
}
