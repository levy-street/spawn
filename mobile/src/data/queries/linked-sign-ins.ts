import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { listLinkedSignIns, removeLinkedSignIn } from "@/data/api/endpoints/auth";
import { qk } from "@/data/queryKeys";

export function useLinkedSignInsQuery(accountId: string) {
  return useQuery({
    queryKey: qk.linkedSignIns(accountId),
    queryFn: listLinkedSignIns,
    retry: false,
    refetchOnMount: "always",
  });
}

export function useRemoveLinkedSignInMutation(accountId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, password }: { id: string; password?: string }) =>
      removeLinkedSignIn(id, password),
    // After a failure too: it may already have been removed from elsewhere.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: qk.linkedSignIns(accountId) });
    },
  });
}
