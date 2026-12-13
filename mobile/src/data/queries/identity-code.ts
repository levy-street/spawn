import { useMutation } from "@tanstack/react-query";
import { createIdentityCode } from "@/data/api/endpoints/account";
import { qk } from "@/data/queryKeys";

export function useIdentityCode() {
  return useMutation({
    mutationKey: qk.identityCode(),
    mutationFn: createIdentityCode,
    gcTime: 0,
    retry: false,
    networkMode: "always",
  });
}
