import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";

import { SessionFlagOrb } from "@/components/workspace-detail/session-flag";
import { patchSession } from "@/data/api/endpoints/sessions";
import { qk } from "@/data/queryKeys";
import { makeSession } from "../../../../tests/factories";
import { createTestQueryClient, renderWithProviders } from "../../../../tests/render";

interface MockMenuEntry {
  id: string;
  type?: "item" | "separator" | "label";
  label?: string;
  detail?: string;
  onPress?: () => void;
}

let mockMenu: { visible: boolean; entries: readonly MockMenuEntry[] } | null = null;

jest.mock("@/components/ui/menu", () => ({
  Menu: (props: { visible: boolean; entries: readonly MockMenuEntry[] }) => {
    mockMenu = props;
    return null;
  },
}));
jest.mock("@/components/ui/toast", () => ({
  useToast: () => ({ error: jest.fn(), success: jest.fn() }),
}));
jest.mock("@/data/api/endpoints/sessions", () => ({ patchSession: jest.fn() }));

function entry(id: string): MockMenuEntry {
  const found = mockMenu?.entries.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`no menu entry ${id}`);
  return found;
}

/** A finished mutation otherwise holds a five-minute collection timer, which
 *  keeps Jest from exiting. */
function client() {
  return createTestQueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false, gcTime: 0 },
    },
  });
}

beforeEach(() => {
  mockMenu = null;
  jest.mocked(patchSession).mockReset();
});

test("an unmarked window shows a hollow ring and offers the three marks, mildest first", async () => {
  const session = makeSession();
  await renderWithProviders(<SessionFlagOrb session={session} />, { queryClient: client() });

  expect(screen.getByTestId(`session-flag-orb-${session.id}-none`)).toBeTruthy();
  expect(screen.getByLabelText("Not marked")).toBeTruthy();
  await fireEvent.press(screen.getByTestId(`session-flag-orb-${session.id}`));
  expect(mockMenu?.visible).toBe(true);
  expect(mockMenu?.entries.map((item) => item.label)).toEqual([
    "Fine",
    "Needs attention",
    "Urgent",
  ]);
});

test("choosing a mark saves it and the orb takes its colour", async () => {
  const session = makeSession();
  jest.mocked(patchSession).mockResolvedValue({ ...session, flag: "urgent" });
  const onMenuVisibilityChange = jest.fn();
  const view = await renderWithProviders(
    <SessionFlagOrb onMenuVisibilityChange={onMenuVisibilityChange} session={session} />,
    { queryClient: client() },
  );

  await fireEvent.press(screen.getByTestId(`session-flag-orb-${session.id}`));
  expect(onMenuVisibilityChange).toHaveBeenLastCalledWith(true);
  await act(async () => entry("flag-urgent").onPress?.());

  expect(patchSession).toHaveBeenCalledWith(session.id, { flag: "urgent" });
  expect(onMenuVisibilityChange).toHaveBeenLastCalledWith(false);
  // The screen hands the orb the saved row, which the mutation wrote back.
  await waitFor(() =>
    expect(view.queryClient.getQueryData<typeof session>(qk.session(session.id))?.flag).toBe(
      "urgent",
    ),
  );
  await view.rerender(<SessionFlagOrb session={{ ...session, flag: "urgent" }} />);
  expect(screen.getByTestId(`session-flag-orb-${session.id}-urgent`)).toBeTruthy();
  expect(screen.getByLabelText("Marked urgent")).toBeTruthy();
});

test("a marked window can have its mark cleared", async () => {
  const session = makeSession({ flag: "attention" });
  jest.mocked(patchSession).mockResolvedValue({ ...session, flag: null });
  await renderWithProviders(<SessionFlagOrb session={session} />, { queryClient: client() });

  await fireEvent.press(screen.getByTestId(`session-flag-orb-${session.id}`));
  expect(entry("flag-attention").detail).toBe("Current mark");
  await act(async () => entry("flag-clear").onPress?.());
  expect(patchSession).toHaveBeenCalledWith(session.id, { flag: null });
});
