'use client';

import { Badge, Box, Card, HStack, Skeleton, Switch, Text, VStack } from '@paalstack/react-ui';
import { useState } from 'react';

import { EmptyState, PageHeader } from '@/components/ui';
import { useMcpAudit } from '@/hooks/queries';

import type { McpAuditEntry } from '@/hooks/queries';

/**
 * What MCP clients did with this account's tokens.
 *
 * Read-only on purpose. The audit trail is evidence, and evidence with a delete
 * button is not evidence. If a row is wrong the honest fix is to revoke the token
 * and fix the underlying bug, not to edit the record.
 *
 * What the screen has to make obvious, in order:
 *
 *   1. Whether a write happened that the user did not make. A write row is the
 *      thing worth looking at, so the filter starts there for the common question
 *      and the arguments are shown inline rather than hidden behind a click.
 *   2. Why a call failed. A refused write is often the system working, so the
 *      error code is shown as a code, not as an apology.
 *   3. What it cost. `durationMs` is the only signal that a tool is slow, and it
 *      is invisible anywhere else.
 */

const formatWhen = (iso: string): string =>
  new Date(iso).toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

/**
 * The fields worth showing from a redacted argument or result object.
 *
 * Only scalars are printed. A nested object would stringify to `[object Object]`,
 * which is worse than showing nothing: it looks like data and tells the reader
 * nothing.
 */
const summarise = (value: Record<string, unknown> | null): string | null => {
  if (!value) return null;

  const parts: string[] = [];
  for (const key of ['type', 'amount', 'description', 'date', 'accountId', 'id']) {
    const field = value[key];
    if (typeof field === 'string' || typeof field === 'number') {
      parts.push(`${key}: ${field}`);
    }
  }

  return parts.length > 0 ? parts.join(' · ') : null;
};

const EntryRow = ({ entry }: { entry: McpAuditEntry }) => {
  const detail = summarise(entry.args) ?? summarise(entry.result);

  return (
    <VStack className="border-border gap-1 border-b pb-3 last:border-0">
      <HStack className="items-center justify-between gap-3">
        <HStack className="items-center gap-2">
          <Text className="font-mono text-sm">{entry.tool}</Text>
          {entry.mutating && <Badge variant="secondary">write</Badge>}
          {entry.outcome === 'error' ? (
            <Badge variant="outline" className="text-destructive">
              {entry.errorCode ?? 'error'}
            </Badge>
          ) : (
            <Badge variant="outline" className="text-success">
              ok
            </Badge>
          )}
        </HStack>
        <Text className="text-muted-foreground text-xs">{formatWhen(entry.createdAt)}</Text>
      </HStack>

      {detail && <Text className="text-muted-foreground text-xs">{detail}</Text>}
      {entry.errorMessage && <Text className="text-destructive text-xs">{entry.errorMessage}</Text>}

      <Text className="text-muted-foreground text-xs">{entry.durationMs}ms</Text>
    </VStack>
  );
};

export const McpAuditView = () => {
  const [mutatingOnly, setMutatingOnly] = useState(true);
  const { data, isLoading, isError, error } = useMcpAudit(mutatingOnly);

  const entries = data?.entries ?? [];

  return (
    <VStack className="gap-6">
      <PageHeader
        title="Assistant activity"
        description="Every write, and every call that failed, made by an MCP client using your tokens."
      />

      <Card
        header={{
          title: 'Audit trail',
          description: data
            ? `${entries.length} shown of ${data.total} recorded`
            : 'Loading the trail',
        }}
        action={
          <HStack className="items-center gap-2">
            <Text className="text-muted-foreground text-sm">Writes only</Text>
            <Switch checked={mutatingOnly} onCheckedChange={setMutatingOnly} />
          </HStack>
        }
      >
        {isLoading && (
          <VStack className="gap-3">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </VStack>
        )}

        {isError && (
          <Text className="text-destructive text-sm">
            {error instanceof Error ? error.message : 'Could not load the audit trail.'}
          </Text>
        )}

        {!isLoading && !isError && entries.length === 0 && (
          <EmptyState
            title="Nothing recorded yet"
            description={
              mutatingOnly
                ? 'No MCP client has written to this account. Turn the filter off to see failed calls too.'
                : 'No MCP client has used a token on this account yet.'
            }
          />
        )}

        {!isLoading && !isError && entries.length > 0 && (
          <Box className="max-h-[32rem] overflow-y-auto">
            <VStack className="gap-3">
              {entries.map((entry) => (
                <EntryRow key={entry.id} entry={entry} />
              ))}
            </VStack>
          </Box>
        )}
      </Card>
    </VStack>
  );
};
