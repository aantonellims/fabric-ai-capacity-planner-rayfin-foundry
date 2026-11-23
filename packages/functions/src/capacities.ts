/** One capacity the signed-in app identity can see through the Fabric REST API. */
export interface CapacityInfo {
  id: string;
  name: string;
  /** For example "F8". Empty when the API did not return it. */
  sku: string;
  region: string;
  state: string;
}

export interface CapacityList {
  ok: boolean;
  /** no-permission, error. Empty when ok. */
  code: string;
  message: string;
  capacities: CapacityInfo[];
}

const FABRIC_CAPACITIES_URL = 'https://api.fabric.microsoft.com/v1/capacities';

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Lists capacities, or explains why it cannot. The caller falls back to asking the admin. */
export async function listFabricCapacities(token: string, doFetch: typeof fetch = fetch): Promise<CapacityList> {
  try {
    const response = await doFetch(FABRIC_CAPACITIES_URL, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        code: 'no-permission',
        message: 'The app identity cannot list capacities (Capacity.Read.All is missing).',
        capacities: [],
      };
    }
    if (!response.ok) {
      return { ok: false, code: 'error', message: `Fabric returned ${response.status}.`, capacities: [] };
    }
    const body = (await response.json()) as { value?: unknown };
    const rows = Array.isArray(body.value) ? body.value : [];
    const capacities = rows
      .filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null)
      .slice(0, 200)
      .map((row) => ({
        id: text(row.id),
        name: text(row.displayName),
        sku: text(row.sku),
        region: text(row.region),
        state: text(row.state),
      }));
    return { ok: true, code: '', message: '', capacities };
  } catch {
    return { ok: false, code: 'error', message: 'Fabric could not be reached.', capacities: [] };
  }
}
