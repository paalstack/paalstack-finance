import { useMutation, useQueryClient } from '@tanstack/react-query';

import {
  createTransactionAction,
  deleteTransactionAction,
  updateTransactionAction,
} from '@/lib/actions/transaction-actions';
import { newIdempotencyKey } from '@/lib/utils/idempotency';
import { type CreateTransactionInput, type UpdateTransactionInput } from '@/lib/validations';

import { accountsQueryKeys } from '../queries/use-accounts';
import { transactionsQueryKeys } from '../queries/use-transactions';

const invalidateAll = async (queryClient: ReturnType<typeof useQueryClient>) => {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: transactionsQueryKeys.all }),
    queryClient.invalidateQueries({ queryKey: accountsQueryKeys.all }),
  ]);
};

/**
 * Every mutation sends an idempotency token generated per attempt. React Query
 * retries a failed mutation with the same variables, and a user double-tapping
 * submit fires two calls; both reuse the token from the closure, so the second
 * request replays the first result instead of double-posting.
 */
export const useCreateTransaction = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: CreateTransactionInput) => {
      const result = await createTransactionAction(input, newIdempotencyKey());
      if (!result.success) throw new Error(result.error);
      return result.data;
    },
    onSuccess: () => invalidateAll(queryClient),
  });
};

export const useUpdateTransaction = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: UpdateTransactionInput) => {
      const result = await updateTransactionAction(input, newIdempotencyKey());
      if (!result.success) throw new Error(result.error);
      return result.data;
    },
    onSuccess: () => invalidateAll(queryClient),
  });
};

export const useDeleteTransaction = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const result = await deleteTransactionAction(id, newIdempotencyKey());
      if (!result.success) throw new Error(result.error);
      return result.data;
    },
    onSuccess: () => invalidateAll(queryClient),
  });
};
