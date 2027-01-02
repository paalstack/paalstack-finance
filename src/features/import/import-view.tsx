'use client';

import {
  Alert,
  Badge,
  Box,
  Button,
  Card,
  Grid,
  HStack,
  TypographyH2,
  TypographyH3,
  TypographyMuted,
  TypographySmall,
  VStack,
  toast,
} from '@paalstack/react-ui';
import { useState, type ChangeEvent } from 'react';

import { EmptyState, PageHeader } from '@/components/ui';
import { useAccounts } from '@/hooks/queries';

import type { ApiResponse } from '@/types';

/**
 * Statement import.
 *
 * Three steps, and the middle one is the reason the feature is safe:
 *
 *   1. Choose an account and a file.
 *   2. Look at what the parser read: how many rows, what they total, which columns it
 *      mapped, and every line it could not read. Nothing is written yet.
 *   3. Commit, or go back.
 *
 * A one-step import is the version that silently doubles somebody's expenses, and the
 * preview is what makes the difference between a feature and a hazard.
 */

type PreviewReport = {
  rows: {
    line: number;
    date: string | null;
    description: string;
    amount: number;
    direction: string;
  }[];
  skipped: { line: number; reason: string; raw: string }[];
  mapping: {
    date: string | null;
    description: string | null;
    amount: string | null;
    debit: string | null;
    credit: string | null;
  };
  error: string | null;
};

type Preview = {
  report: PreviewReport;
  summary: { debits: number; credits: number; count: number; skipped: number };
  duplicates: number;
  importable: number;
};

type CommitResult = {
  batchId: string;
  imported: number;
  duplicates: number;
  skipped: number;
  failures: { line: number; reason: string }[];
};

type Batch = {
  id: string;
  fileName: string;
  status: 'preview' | 'committed' | 'undone' | 'failed';
  parsedCount: number;
  importedCount: number;
  duplicateCount: number;
  skippedCount: number;
  createdAt: string;
};

const BATCH_STATUS_STYLE: Record<Batch['status'], string> = {
  committed: 'bg-success-soft text-success text-xs',
  undone: 'bg-muted text-muted-foreground text-xs',
  preview: 'bg-warning-soft text-warning text-xs',
  failed: 'bg-destructive-soft text-destructive text-xs',
};

const formatPaise = (minor: number, currency: string): string =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(minor / 100);

export const ImportView = () => {
  const { data: accounts = [] } = useAccounts();
  const [accountId, setAccountId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [committed, setCommitted] = useState<CommitResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currency = accounts[0]?.currency ?? 'INR';

  const submit = async (mode: 'preview' | 'commit') => {
    if (!file || !accountId) {
      toast.error('Choose an account and a file first');
      return;
    }

    setBusy(true);
    setError(null);

    try {
      const form = new FormData();
      form.set('file', file);
      form.set('accountId', accountId);
      form.set('mode', mode);

      const response = await fetch('/api/cashflow/import', { method: 'POST', body: form });
      const body = (await response.json()) as ApiResponse<Preview | CommitResult>;

      if (!body.success) throw new Error(body.error.message);

      if (mode === 'preview') {
        setPreview(body.data as Preview);
        setCommitted(null);
      } else {
        setCommitted(body.data as CommitResult);
        setPreview(null);
        toast.success('Statement imported');
      }
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : 'Import failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Box className="flex flex-1 flex-col overflow-y-auto">
      <PageHeader
        title="Import a statement"
        description="CSV or PDF from your bank. Nothing is written until you confirm."
      />

      <Box className="p-6">
        <VStack className="gap-6">
          <Card header={{ title: 'Choose the file' }}>
            <Grid className="grid-cols-1 gap-4 sm:grid-cols-2">
              <Box>
                <TypographySmall className="mb-1 block font-medium">Account</TypographySmall>
                <Box
                  as="select"
                  value={accountId}
                  onChange={(event: ChangeEvent<HTMLSelectElement>) =>
                    setAccountId(event.target.value)
                  }
                  className="border-input bg-background text-foreground h-9 w-full rounded-md border px-2 text-sm"
                >
                  <option value="">Choose an account</option>
                  {accounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.name}
                    </option>
                  ))}
                </Box>
              </Box>

              <Box>
                <TypographySmall className="mb-1 block font-medium">
                  Statement (CSV or PDF)
                </TypographySmall>
                <Box
                  as="input"
                  type="file"
                  accept=".csv,.pdf,text/csv,application/pdf"
                  onChange={(event: ChangeEvent<HTMLInputElement>) => {
                    setFile(event.target.files?.[0] ?? null);
                    setPreview(null);
                    setCommitted(null);
                  }}
                  className="text-muted-foreground file:bg-muted file:text-foreground h-9 w-full text-sm file:mr-3 file:rounded-md file:border-0 file:px-3 file:py-1.5 file:text-xs"
                />
              </Box>
            </Grid>

            <HStack className="mt-4 justify-end">
              <Button onClick={() => void submit('preview')} disabled={busy || !file || !accountId}>
                {busy ? 'Reading...' : 'Read the statement'}
              </Button>
            </HStack>

            {error && (
              <Alert
                colorVariant="destructive"
                className="mt-3"
                title="Could not read it"
                description={error}
              />
            )}
          </Card>

          {preview && (
            <PreviewCard
              preview={preview}
              currency={currency}
              busy={busy}
              onCommit={() => void submit('commit')}
              onCancel={() => setPreview(null)}
            />
          )}

          {committed && <CommittedCard result={committed} />}

          <RecentImports />
        </VStack>
      </Box>
    </Box>
  );
};

const PreviewCard = ({
  preview,
  currency,
  busy,
  onCommit,
  onCancel,
}: {
  preview: Preview;
  currency: string;
  busy: boolean;
  onCommit: () => void;
  onCancel: () => void;
}) => {
  const { report, summary, duplicates, importable } = preview;

  if (report.error) {
    return (
      <Alert
        colorVariant="destructive"
        title="That file could not be read"
        description={report.error}
      />
    );
  }

  return (
    <Card
      header={{
        title: 'What the parser read',
        description: `${importable} of ${summary.count} rows would be imported`,
      }}
    >
      <VStack className="gap-4">
        {/* The mapping is shown so the user can confirm the columns were read right. */}
        <Box className="bg-muted/40 rounded-md p-3">
          <TypographySmall className="mb-1 font-medium">Columns matched</TypographySmall>
          <Grid className="grid-cols-2 gap-1 sm:grid-cols-3">
            {Object.entries(report.mapping).map(([key, value]) => (
              <TypographyMuted key={key} className="text-xs">
                {key}: {value ?? 'not found'}
              </TypographyMuted>
            ))}
          </Grid>
        </Box>

        <Grid className="grid-cols-3 gap-3">
          <Box>
            <TypographyMuted className="text-xs uppercase">Money out</TypographyMuted>
            <TypographyH3 className="text-destructive text-lg font-bold tabular-nums">
              {formatPaise(summary.debits, currency)}
            </TypographyH3>
          </Box>
          <Box>
            <TypographyMuted className="text-xs uppercase">Money in</TypographyMuted>
            <TypographyH3 className="text-success text-lg font-bold tabular-nums">
              {formatPaise(summary.credits, currency)}
            </TypographyH3>
          </Box>
          <Box>
            <TypographyMuted className="text-xs uppercase">Already there</TypographyMuted>
            <TypographyH3 className="text-lg font-bold tabular-nums">{duplicates}</TypographyH3>
          </Box>
        </Grid>

        {/*
          A statement that reads credits and no debits, or the reverse, is almost always
          a mapping problem. Saying so before the commit is the cheap fix.
        */}
        {(summary.debits === 0 || summary.credits === 0) && summary.count > 1 && (
          <Alert
            colorVariant="warning"
            title="One side is empty"
            description={`This read ${summary.count} rows with no ${summary.debits === 0 ? 'money out' : 'money in'}. That usually means the amount columns were mapped the wrong way. Check the preview below before importing.`}
          />
        )}

        {duplicates > 0 && (
          <Alert
            colorVariant="info"
            title={`${duplicates} rows are already in your ledger`}
            description="They will be skipped, so importing the same statement twice is safe."
          />
        )}

        {report.skipped.length > 0 && (
          <Box>
            <TypographySmall className="mb-1 font-medium">
              {report.skipped.length} lines skipped
            </TypographySmall>
            <Box className="max-h-40 overflow-y-auto">
              {report.skipped.slice(0, 20).map((row) => (
                <TypographyMuted key={row.line} className="text-xs">
                  Line {row.line}: {row.reason}
                </TypographyMuted>
              ))}
            </Box>
          </Box>
        )}

        <Box className="max-h-64 overflow-y-auto">
          <table className="w-full text-xs tabular-nums">
            <thead className="text-muted-foreground bg-card sticky top-0">
              <tr>
                <th className="py-1 text-left font-medium">Date</th>
                <th className="py-1 text-left font-medium">Description</th>
                <th className="py-1 text-right font-medium">Amount</th>
              </tr>
            </thead>
            <tbody>
              {report.rows.slice(0, 100).map((row) => (
                <tr key={row.line} className="border-border border-t">
                  <td className="py-1">{row.date}</td>
                  <td className="py-1">{row.description}</td>
                  <td
                    className={`py-1 text-right ${row.direction === 'debit' ? 'text-destructive' : 'text-success'}`}
                  >
                    {row.direction === 'debit' ? '-' : '+'}
                    {formatPaise(row.amount, currency)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Box>

        <HStack className="justify-end gap-2">
          <Button variant="outline" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={onCommit} disabled={busy || importable === 0}>
            {busy ? 'Importing...' : `Import ${importable} rows`}
          </Button>
        </HStack>
      </VStack>
    </Card>
  );
};

const CommittedCard = ({ result }: { result: CommitResult }) => (
  <Card header={{ title: 'Imported' }}>
    <VStack className="gap-2">
      <TypographyH2 className="text-lg font-semibold">
        {result.imported} transactions written
      </TypographyH2>

      <HStack className="gap-2">
        {result.duplicates > 0 && (
          <Badge variant="outline" className="text-xs">
            {result.duplicates} duplicates skipped
          </Badge>
        )}
        {result.skipped > 0 && (
          <Badge variant="outline" className="text-xs">
            {result.skipped} unreadable
          </Badge>
        )}
      </HStack>

      {result.failures.length > 0 && (
        <Alert
          colorVariant="warning"
          title={`${result.failures.length} rows could not be written`}
          description={result.failures
            .slice(0, 5)
            .map((failure) => `Line ${failure.line}: ${failure.reason}`)
            .join('; ')}
        />
      )}

      <TypographyMuted className="text-xs">
        If this was the wrong file, undo it from the list below. Undoing reverses the account
        balance as well.
      </TypographyMuted>
    </VStack>
  </Card>
);

const RecentImports = () => {
  const [batches, setBatches] = useState<Batch[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [undoing, setUndoing] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const response = await fetch('/api/cashflow/import');
      const body = (await response.json()) as ApiResponse<{ batches: Batch[] }>;
      if (body.success) setBatches(body.data.batches);
    } finally {
      setLoading(false);
    }
  };

  const undo = async (batchId: string) => {
    setUndoing(batchId);
    try {
      const response = await fetch(`/api/cashflow/import?batchId=${batchId}`, { method: 'DELETE' });
      const body = (await response.json()) as ApiResponse<{ undone: number }>;

      if (!body.success) throw new Error(body.error.message);

      toast.success(`Undid ${body.data.undone} transactions`);
      await load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not undo');
    } finally {
      setUndoing(null);
    }
  };

  return (
    <Card
      header={{ title: 'Recent imports' }}
      action={
        <Button size="sm" variant="outline" onClick={() => void load()} disabled={loading}>
          {loading ? 'Loading...' : 'Show'}
        </Button>
      }
    >
      {batches === null && (
        <TypographyMuted className="text-sm">
          Load the list to see what has been imported and undo a mistake.
        </TypographyMuted>
      )}

      {batches?.length === 0 && <EmptyState title="Nothing imported yet" />}

      {batches && batches.length > 0 && (
        <Box className="divide-border divide-y">
          {batches.map((batch) => (
            <HStack key={batch.id} className="justify-between py-2">
              <VStack className="gap-0.5">
                <TypographySmall className="font-medium">{batch.fileName}</TypographySmall>
                <TypographyMuted className="text-xs">
                  {batch.importedCount} written · {batch.duplicateCount} duplicates ·{' '}
                  {new Date(batch.createdAt).toLocaleDateString('en-IN')}
                </TypographyMuted>
              </VStack>

              <HStack className="gap-2">
                <Badge className={BATCH_STATUS_STYLE[batch.status]}>{batch.status}</Badge>

                {batch.status === 'committed' && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void undo(batch.id)}
                    disabled={undoing === batch.id}
                  >
                    {undoing === batch.id ? 'Undoing...' : 'Undo'}
                  </Button>
                )}
              </HStack>
            </HStack>
          ))}
        </Box>
      )}
    </Card>
  );
};
