'use client';

import { LuCopy, LuTrash2 } from '@paalstack/react-icons/lu';
import { Badge, Button, Card, HStack, Text, VStack, toast } from '@paalstack/react-ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { RoleGate } from '@/components/auth';
import { ConfirmDialog } from '@/components/shared';
import { familyQueryKeys } from '@/hooks/queries';
import { type FamilySummary, type ApiResponse } from '@/types';

type FamilyInfoCardProps = {
  family: FamilySummary;
};

export const FamilyInfoCard = ({ family }: FamilyInfoCardProps) => {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [isDeleting, setIsDeleting] = useState(false);

  const copyInviteCode = async () => {
    await navigator.clipboard.writeText(family.inviteCode);
    toast.success('Invite code copied');
  };

  /**
   * Deletes the family through the REST route rather than the browser Supabase
   * client.
   *
   * Every other family mutation goes browser-direct through RLS. This one does not,
   * because the rule it enforces ("owner only, and here is exactly what survives")
   * is a decision about financial history rather than a row-level visibility check,
   * and it belongs in one place on the server instead of a policy plus a client that
   * has to agree with it.
   */
  const deleteFamily = useMutation({
    mutationFn: async () => {
      const response = await fetch(`/api/families/${family.id}`, { method: 'DELETE' });
      const body = (await response.json()) as ApiResponse<{ id: string; deleted: true }>;
      if (!body.success) throw new Error(body.error.message);
      return body.data;
    },
    onSuccess: async () => {
      toast.success('Family deleted. Your records are now personal to each member.');
      await queryClient.invalidateQueries({ queryKey: familyQueryKeys.all });
      router.push('/settings/family');
    },
    onError: (error: Error) => {
      toast.error(error.message);
    },
    onSettled: () => setIsDeleting(false),
  });

  return (
    <Card
      header={{ title: family.name, description: family.description ?? undefined }}
      action={<Badge label={`Your role: ${family.myRole}`} variant="outline" />}
    >
      <VStack className="gap-2">
        <Text className="text-muted-foreground text-sm">Currency: {family.currency}</Text>
        <RoleGate role={family.myRole} allow={['owner', 'admin']}>
          <HStack className="items-center gap-2">
            <Text className="text-muted-foreground text-sm">Invite code:</Text>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void copyInviteCode()}
              className="gap-1.5 font-mono text-xs"
            >
              {family.inviteCode}
              <LuCopy className="size-3.5" />
            </Button>
          </HStack>
        </RoleGate>

        {/*
          Owner only, and not reachable by an admin: destroying the container every
          member's rows hang off is the owner's decision. The description spells out
          what survives, because "delete family" reads like it deletes everything and
          a customer who believes that will not use it.
        */}
        {family.myRole === 'owner' && (
          <ConfirmDialog
            trigger={
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive w-fit px-0"
                isLoading={isDeleting}
              >
                <LuTrash2 className="mr-1.5 size-3.5" />
                Delete family
              </Button>
            }
            header={{
              title: 'Delete this family?',
              description:
                'Members lose access to shared data and pending invites stop working. ' +
                'Accounts, transactions, budgets and loans are kept and become personal ' +
                'to whoever owns them. This cannot be undone.',
            }}
            confirmText="Delete family"
            confirmButtonProps={{ color: 'danger' }}
            onConfirm={() => {
              setIsDeleting(true);
              deleteFamily.mutate();
            }}
          />
        )}
      </VStack>
    </Card>
  );
};
