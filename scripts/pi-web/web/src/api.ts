/**
 * Typed same-origin API helpers. The cookie (set by /api/enroll) is the
 * credential — the root-equivalent token never appears in a URL or in
 * JavaScript state. Every call uses `credentials: "same-origin"`.
 */

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, credentials: "same-origin" });
  if (!response.ok) {
    throw new ApiError(response.status, `Request failed: ${response.status}`);
  }
  return (await response.json()) as T;
}

export function openEventStream(
  handlers: Record<string, (data: unknown) => void>,
  onUnauthorized: () => void,
): EventSource {
  const source = new EventSource("/api/events", { withCredentials: true });
  for (const [name, handler] of Object.entries(handlers)) {
    source.addEventListener(name, (event: MessageEvent) => {
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        data = event.data;
      }
      handler(data);
    });
  }
  source.addEventListener("error", () => {
    if (source.readyState === EventSource.CLOSED) onUnauthorized();
  });
  return source;
}
