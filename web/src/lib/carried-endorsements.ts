import type { QueryClient } from "@tanstack/react-query";
import type { CarriedEndorsement } from "./hostControl";

/** One account endorsement edge as `GET /api/trust/account-endorsements` lists it. */
export type AccountEndorsementEdge = Omit<CarriedEndorsement, "account_id">;

/**
 * The account's endorsement edges for one offer of a device connection
 * (device mesh §3), shared by every host connection of this tab: a fetch in
 * flight serves every attempt that asks meanwhile. Each attempt asks afresh
 * (`staleTime: 0`): it must see an approval another device granted since the
 * last refused offer.
 *
 * The fetch is never paused and never retried (#182). With the app's
 * `retry: 1`, one failure in a hidden tab left React Query waiting for the tab
 * to be shown before trying again, and every later attempt of every host was
 * handed that same waiting promise: no offer went out, and no request was
 * made, until the tab was shown or reloaded. Now a failure ends this fetch at
 * once, the offer goes without the edges as it always could, and the next
 * attempt fetches again.
 */
export function fetchCarriedEndorsements<Edge extends AccountEndorsementEdge>(
  queryClient: QueryClient,
  accountId: string,
  listEdges: () => Promise<Edge[]>,
): Promise<CarriedEndorsement[]> {
  return queryClient
    .fetchQuery({
      queryKey: ["account-endorsements", accountId],
      queryFn: listEdges,
      staleTime: 0,
      retry: false,
      networkMode: "always",
    })
    .then((edges) => edges.map((edge) => ({ account_id: accountId, ...edge })));
}
