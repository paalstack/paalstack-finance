'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { LuCopy } from '@paalstack/react-icons/lu';
import { Button, Card, Form, HStack, Text, VStack, toast } from '@paalstack/react-ui';
import { useState } from 'react';
import { useForm } from 'react-hook-form';

import { useCreateFamilyInvite } from '@/hooks/mutations';
import {
  assignableFamilyMemberRoles,
  createFamilyInviteSchema,
  type CreateFamilyInviteInput,
} from '@/lib/validations/family';

const ROLE_OPTIONS = assignableFamilyMemberRoles.map((role) => ({
  label: role.charAt(0).toUpperCase() + role.slice(1),
  value: role,
}));

type InviteMemberFormProps = {
  familyId: string;
};

export const InviteMemberForm = ({ familyId }: InviteMemberFormProps) => {
  const { mutateAsync, isPending } = useCreateFamilyInvite();

  const form = useForm<CreateFamilyInviteInput>({
    resolver: zodResolver(createFamilyInviteSchema),
    defaultValues: { familyId, role: 'member' },
  });

  /**
   * The link, when no mail was sent.
   *
   * The action has always returned `acceptUrl`; nothing displayed it. So on a
   * deployment with no mailer the toast said "share the link manually" and there
   * was no link to share - the token existed only in the database and in a mail
   * that was never sent. Kept in state rather than shown as a toast because a
   * toast disappears before it can be selected, and this has to be copied.
   */
  const [manualLink, setManualLink] = useState<string | null>(null);

  const handleSubmit = async (data: CreateFamilyInviteInput) => {
    try {
      const result = await mutateAsync(data);
      if (result?.emailSent) {
        setManualLink(null);
        toast.success(`Invitation sent to ${data.email}`);
      } else {
        setManualLink(result?.acceptUrl ?? null);
        toast.success('Invitation created', {
          description:
            'Email delivery is not configured. Copy the link below and send it yourself.',
        });
      }
      form.reset({ familyId, role: 'member' });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to send invite');
    }
  };

  const copyLink = async () => {
    if (!manualLink) return;
    try {
      await navigator.clipboard.writeText(manualLink);
      toast.success('Link copied');
    } catch {
      /**
       * Clipboard access needs a secure context and a user gesture, and it can be
       * refused by the browser. The link is on screen either way, so the honest
       * response is to say it did not copy rather than claim it did.
       */
      toast.error('Could not copy. Select the link and copy it manually.');
    }
  };

  return (
    <Card
      header={{
        title: 'Invite member',
        description: 'Send an email invitation to join this family',
      }}
    >
      <Form
        form={form}
        onSubmit={handleSubmit}
        fields={[
          {
            type: 'input',
            name: 'email',
            label: 'Email address',
            inputType: 'email',
            required: true,
            placeholder: 'name@example.com',
          },
          {
            type: 'select',
            name: 'role',
            label: 'Role',
            required: true,
            options: ROLE_OPTIONS,
          },
        ]}
        submitText={isPending ? 'Sending…' : 'Send invite'}
        hideResetButton
      />

      {manualLink && (
        <VStack className="border-border mt-4 gap-2 rounded-md border p-3">
          <Text className="text-muted-foreground text-xs">
            Send this link to {form.getValues('email') || 'the invitee'}. It expires in 7 days and
            only works for that email address.
          </Text>
          <HStack className="items-center gap-2">
            {/*
              A readonly input, not a span: it is selectable and it is what the
              browser's own "copy" and a long-press both act on. Truncated visually
              so a 300-character URL does not stretch the card, and full-width so
              the whole thing is still selectable when the copy button fails.
            */}
            <Text
              as="code"
              className="bg-muted min-w-0 flex-1 truncate rounded px-2 py-1.5 text-xs"
            >
              {manualLink}
            </Text>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void copyLink()}
              className="shrink-0 gap-1.5"
            >
              <LuCopy className="size-3.5" />
              Copy
            </Button>
          </HStack>
        </VStack>
      )}
    </Card>
  );
};
