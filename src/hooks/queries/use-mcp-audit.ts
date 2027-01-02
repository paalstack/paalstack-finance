import { useQuery } from '@tanstack/react-query';

import { type ApiResponse } from '@/types';

/**
 * The MCP audit trail, for the settings screen.
 *
 * Read from our own `/api/mcp-audit` rather than Supabase directly. The table has
 * a SELECT-own policy so a direct read would work, but going through the route
 * means the paging cursor, the limit ceiling and the mutating filter are enforced
 * once, on the server, rather than re-implemented in a component.
 */

export type McpAuditEntry = {
  id: string;
  tokenId: string | null;
  tool: string;
  mutating: boolean;
  outcome: 'success' | 'error';
  errorCode: string | null;
  errorMessage: string | null;
  durationMs: number;
  args: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  createdAt: string;
};

export type McpAuditPage = {
  entries: McpAuditEntry[];
  total: number;
  nextBefore: string | null;
};

export const mcpAuditQueryKeys = {
  all: ['mcp-audit'] as const,
  page: (mutatingOnly: boolean) => [...mcpAuditQueryKeys.all, 'page', mutatingOnly] as const,
};

const fetchAudit = async (mutatingOnly: boolean): Promise<McpAuditPage> => {
  const params = new URLSearchParams({ limit: '50' });
  if (mutatingOnly) params.set('mutating', 'true');

  const response = await fetch(`/api/mcp-audit?${params.toString()}`);
  const body = (await response.json()) as ApiResponse<McpAuditPage>;

  if (!body.success) throw new Error(body.error.message);
  return body.data;
};

export const useMcpAudit = (mutatingOnly = false) =>
  useQuery({
    queryKey: mcpAuditQueryKeys.page(mutatingOnly),
    queryFn: () => fetchAudit(mutatingOnly),
  });
