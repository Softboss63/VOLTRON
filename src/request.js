export async function request(accountId, path, { method = 'GET', body, signal } = {}) {
  const response = await fetch('/api/accounting' + path, {
    method, signal, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'The accounting request failed.');
  return data;
}
