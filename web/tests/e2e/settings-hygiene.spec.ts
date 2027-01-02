import { expect, test } from "@playwright/test";
import { mockApp, openSettings } from "./app-mocks";

test("Settings signs out every other session and keeps this one signed in", async ({ page }) => {
  const store = await mockApp(page);
  await openSettings(page, "account");

  await page.getByRole("button", { name: "Sign out everywhere", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Sign out everywhere?" });
  await expect(dialog).toContainText(
    "Every other browser and phone signed in to this account will be signed out. This one stays signed in.",
  );
  await dialog.getByRole("button", { name: "Sign out everywhere", exact: true }).click();

  await expect(page.getByText("Signed out everywhere else.", { exact: true })).toBeVisible();
  await expect
    .poll(() => store.requests.auth.filter((row) => row.path === "/api/auth/sign-out-everywhere"))
    .toHaveLength(1);
  await expect(page.getByRole("heading", { name: "Account", exact: true }).last()).toBeVisible();
});

test("Settings explains when sign out everywhere is unavailable", async ({ page }) => {
  await mockApp(page, { signOutEverywhereAvailable: false });
  await openSettings(page, "account");

  await page.getByRole("button", { name: "Sign out everywhere", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Sign out everywhere?" })
    .getByRole("button", { name: "Sign out everywhere", exact: true })
    .click();

  await expect(
    page.getByRole("button", { name: "Not available on this server yet.", exact: true }),
  ).toBeDisabled();
});

const LINKED = [
  {
    id: "00000000-0000-4000-8000-0000000000a1",
    provider: "google",
    name: "Google",
    email: "Tester@Example.com",
    created_at: "2026-05-24T12:00:00Z",
    last_login_at: "2026-06-01T12:00:00Z",
  },
  {
    id: "00000000-0000-4000-8000-0000000000a2",
    provider: "github",
    name: "GitHub",
    email: "someone@example.org",
    created_at: "2026-05-25T12:00:00Z",
    last_login_at: null,
  },
];

test("Settings removes linked sign-ins, and the last one with the password", async ({ page }) => {
  const store = await mockApp(page, { linkedSignIns: LINKED });
  await openSettings(page, "account");
  const section = page.getByTestId("linked-sign-ins");
  await expect(section.getByRole("listitem")).toHaveCount(2);
  await expect(section).toContainText("last used");

  const ownAddress = "It uses this account's own email address";
  const confirmed = async (name: string, own: boolean) => {
    await section.getByRole("button", { name: `Remove ${name}` }).click();
    const dialog = page.getByRole("dialog", { name: `Remove ${name.split(" ")[0]} sign-in?` });
    await expect(dialog).toContainText("This one stays signed in.");
    if (own) {
      await expect(dialog).toContainText(ownAddress);
      await expect(dialog).toContainText("signing in with Google can link it again.");
    } else {
      await expect(dialog).not.toContainText(ownAddress);
    }
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  };
  await confirmed("GitHub someone@example.org", false);
  await expect(page.getByText("GitHub sign-in removed.")).toBeVisible();
  await expect(section.getByRole("listitem")).toHaveCount(1);
  await expect(section.getByLabel("Account password")).toHaveCount(0);

  await confirmed("Google Tester@Example.com", true);
  const submit = section.getByRole("button", { name: "Remove Google sign-in" });
  await expect(section).toContainText("set one with a password reset");
  await section.getByLabel("Account password").fill("wrong");
  await submit.click();
  await expect(section.getByRole("alert")).toHaveText("That password is not correct.");
  await section.getByLabel("Account password").fill("the-password");
  await submit.click();
  await expect(section).toContainText("No linked sign-ins.");
  expect(store.requests.auth.filter((row) => String(row.path).endsWith("/remove"))).toHaveLength(4);
});

test("Settings says when a server has no linked sign-ins route", async ({ page }) => {
  await mockApp(page, { linkedSignIns: null });
  await openSettings(page, "account");
  await expect(page.getByTestId("linked-sign-ins")).toContainText(
    "Not available on this server yet.",
  );
});
