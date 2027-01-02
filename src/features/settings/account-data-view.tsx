'use client';

import {
  Alert,
  Badge,
  Box,
  Button,
  Card,
  HStack,
  TypographyMuted,
  TypographySmall,
  VStack,
  toast,
} from '@paalstack/react-ui';
import { useState, type ChangeEvent } from 'react';

import { PageHeader } from '@/components/ui';
import { useCashflowHome } from '@/hooks/queries';

/**
 * Your data: download it, or close the account.
 *
 * The export is one button and needs no explanation. The delete needs a great deal,
 * because it is the only irreversible action in the product and the honest description
 * of it is longer than the action itself. Four things are said plainly before the
 * button, and none of them is reassurance:
 *
 *   1. **It is immediate and total.** No thirty-day grace period, no "deactivated but
 *      recoverable". A user who expects a recovery window and does not get one has been
 *      misled by the copy, not by the code.
 *   2. **What goes.** Every account, transaction, loan, budget and conversation. The
 *      sign-in itself.
 *   3. **What does not go.** Other members of a shared family keep the family and their
 *      own rows. This is stated because it is the one thing people get wrong: they
 *      expect closing their account to erase the household's history, and it does not.
 *   4. **Billing stops first.** A live subscription is cancelled as part of the delete,
 *      and if that cancellation fails the delete is refused rather than leaving a card
 *      being charged for a service that no longer has an account.
 *
 * The confirmation is the account's own email, typed. That is deliberate friction: it
 * cannot be produced by a stray tap, and it forces the user to look at which account
 * they are about to close, which matters on a shared device.
 */
export const AccountDataView = ({ email }: { email: string }) => {
  /**
   * The email comes from the server layout rather than a client session read.
   *
   * It is the confirmation string, so it has to be the account's real address. Reading
   * it from the page's own session on the client would mean a second auth round trip to
   * learn something the layout already resolved, and a hook that had not loaded yet
   * would leave the confirm box permanently unmatched.
   */
  const { data } = useCashflowHome();
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [blockedFamilies, setBlockedFamilies] = useState<
    { id: string; name: string; memberCount: number }[]
  >([]);
  const [refusal, setRefusal] = useState<string | null>(null);

  const download = async () => {
    setExporting(true);
    try {
      /**
       * Fetched and saved as a blob rather than navigating to the URL. A plain link
       * would leave the file in a tab if the browser decided to render JSON, and the
       * `Content-Disposition` header is a request rather than a guarantee.
       */
      const response = await fetch('/api/account/export');

      if (!response.ok) {
        const body = (await response.json()) as { error?: { message?: string } };
        throw new Error(body.error?.message ?? 'Could not build your export');
      }

      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `paalmoney-export-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);

      toast.success('Export downloaded');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not build your export');
    } finally {
      setExporting(false);
    }
  };

  const closeAccount = async () => {
    setBusy(true);
    setRefusal(null);
    setBlockedFamilies([]);

    try {
      const response = await fetch('/api/account', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm }),
      });

      const body = (await response.json()) as {
        success: boolean;
        error?: { message: string; details?: unknown };
      };

      if (!body.success) {
        setRefusal(body.error?.message ?? 'The account was not deleted.');
        if (Array.isArray(body.error?.details)) {
          setBlockedFamilies(
            body.error.details as { id: string; name: string; memberCount: number }[]
          );
        }
        return;
      }

      /**
       * A full navigation rather than a client-side route change: the session is gone,
       * every cached query is now for a user that does not exist, and the cleanest way
       * to guarantee none of it is rendered again is to load the login page fresh.
       */
      window.location.href = '/login?deleted=1';
    } catch (error) {
      setRefusal(error instanceof Error ? error.message : 'The account was not deleted.');
    } finally {
      setBusy(false);
    }
  };

  const matches = confirm.trim().toLowerCase() === email.trim().toLowerCase() && email.length > 0;

  return (
    <Box className="flex flex-1 flex-col overflow-y-auto">
      <PageHeader title="Your data" description="Download a copy, or close your account" />

      <Box className="p-6">
        <VStack className="gap-6">
          <Card
            header={{
              title: 'Download everything',
              description:
                'A JSON file with every account, transaction, loan, budget and conversation',
            }}
          >
            <VStack className="gap-3">
              <TypographyMuted className="text-sm">
                Amounts are the exact decimal values the database holds, not rounded. The file lists
                anything it leaves out and why, so you can see the boundary rather than guess at it.
                MCP token hashes and family invite links are never included: they are credentials,
                not your data.
              </TypographyMuted>

              <HStack>
                <Button onClick={() => void download()} disabled={exporting}>
                  {exporting ? 'Preparing...' : 'Download my data'}
                </Button>
              </HStack>
            </VStack>
          </Card>

          <Card
            className="border-destructive/40"
            header={{
              title: 'Close your account',
              description: 'This cannot be undone and there is no recovery period',
            }}
          >
            <VStack className="gap-4">
              <Box className="bg-destructive-soft/40 rounded-md p-3">
                <VStack className="gap-1">
                  <TypographySmall className="font-semibold">What happens</TypographySmall>
                  <TypographyMuted className="text-xs">
                    Every account, transaction, budget, loan, statement import, conversation and
                    alert is deleted. Your sign-in is deleted. Any active subscription is cancelled
                    first, and if it cannot be cancelled the account is not deleted.
                  </TypographyMuted>
                  <TypographyMuted className="text-xs">
                    If you belong to a shared family, the family and its other members keep their
                    own data. You are removed from it. If you own a shared family, you have to hand
                    it to another member first.
                  </TypographyMuted>
                </VStack>
              </Box>

              {blockedFamilies.length > 0 && (
                <Alert
                  colorVariant="warning"
                  title="Hand over your family first"
                  description={`You own ${blockedFamilies.length === 1 ? 'a family' : 'families'} with other members: ${blockedFamilies
                    .map(
                      (family) =>
                        `${family.name} (${family.memberCount} other ${family.memberCount === 1 ? 'member' : 'members'})`
                    )
                    .join(', ')}. Deleting your account now would delete their ledger too.`}
                />
              )}

              {refusal && !blockedFamilies.length && (
                <Alert
                  colorVariant="destructive"
                  title="The account was not deleted"
                  description={refusal}
                />
              )}

              <Box>
                <TypographySmall className="mb-1 block font-medium">
                  Type the email address on this account to confirm
                </TypographySmall>
                <Box
                  as="input"
                  type="email"
                  value={confirm}
                  onChange={(event: ChangeEvent<HTMLInputElement>) =>
                    setConfirm(event.target.value)
                  }
                  placeholder="you@example.com"
                  autoComplete="off"
                  className="border-input bg-background text-foreground focus-visible:ring-ring h-9 w-full rounded-md border px-3 text-sm focus-visible:ring-2 focus-visible:outline-none"
                />
                <TypographyMuted className="mt-1 text-xs">
                  {data?.currency ? `Your data is in ${data.currency}. ` : ''}
                  Download it first if you might want it later.
                </TypographyMuted>
              </Box>

              <HStack className="items-center justify-between">
                <Badge variant="outline" className="text-xs">
                  Permanent
                </Badge>

                <Button
                  variant="destructive"
                  onClick={() => void closeAccount()}
                  disabled={busy || !matches}
                >
                  {busy ? 'Closing...' : 'Close my account'}
                </Button>
              </HStack>

              {!matches && confirm.length > 0 && (
                <TypographyMuted className="text-destructive text-xs">
                  That does not match the email on this account. Nothing will be deleted.
                </TypographyMuted>
              )}
            </VStack>
          </Card>
        </VStack>
      </Box>
    </Box>
  );
};
