import { fireEvent, waitFor } from "@testing-library/react-native";
import * as Clipboard from "expo-clipboard";
import { createIdentityCode } from "@/data/api/endpoints/account";
import { renderWithProviders } from "../../../../tests/render";
import { AppLinkCode } from "../app-link-code";

jest.mock("@/data/api/endpoints/account", () => ({ createIdentityCode: jest.fn() }));
jest.mock("expo-clipboard", () => ({ setStringAsync: jest.fn().mockResolvedValue(true) }));

test("link codes are deliberate, scoped, copyable, and cleared when done", async () => {
  const code = `sda_${"A".repeat(32)}`;
  jest.mocked(createIdentityCode).mockResolvedValue({ code, expires_in: 300 });
  const screen = await renderWithProviders(<AppLinkCode />);
  const press = (name: string) => fireEvent.press(screen.getByRole("button", { name }));
  await press("Link an app");
  const domain = screen.getByPlaceholderText("app.example.com");
  await fireEvent.changeText(domain, "evil.example/path");
  expect(screen.getByRole("button", { name: "Create code" })).toBeDisabled();
  expect(createIdentityCode).not.toHaveBeenCalled();
  await fireEvent.changeText(domain, "https://App.Example.com/");
  await press("Create code");
  await waitFor(() => expect(screen.getByText(code)).toBeOnTheScreen());
  expect(jest.mocked(createIdentityCode).mock.calls[0]?.[0]).toBe("app.example.com");
  await press("Copy code");
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith(code);
  await press("Done");
  expect(screen.queryByText(code)).toBeNull();
});
