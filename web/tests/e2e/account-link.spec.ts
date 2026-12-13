import { expect, test } from "@playwright/test";
import { mockApp } from "./app-mocks";

test("an account code is explicit, scoped to a domain and removed on expiry", async ({ page }) => {
  await mockApp(page, { hosts: [] });
  await page.clock.install();
  await page.routeWebSocket(/\/ws\/alerts/, () => {});
  const code = `sda_${"A".repeat(32)}`;
  const bodies: unknown[] = [];
  await page.route("**/api/identity-codes/account", (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ json: { code, expires_in: 300 } });
  });
  await page.goto("/hosts");
  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await page.getByRole("button", { name: "Link an app" }).click();
  const input = page.getByLabel("App domain");
  const create = page.getByRole("button", { name: "Create code" });
  await input.fill("app.example.com/path");
  await expect(create).toBeDisabled();
  expect(bodies).toEqual([]);
  await input.fill("https://App.Example.com/");
  await create.click();
  await expect(page.getByText(code)).toBeVisible();
  expect(bodies).toEqual([{ audience: "app.example.com" }]);
  expect(page.url()).not.toContain(code);
  await page.clock.fastForward(301000);
  await expect(page.getByText(code)).toHaveCount(0);
  await expect(page.getByText(/Code expired/)).toBeVisible();
  await create.click();
  await expect(page.getByText(code)).toBeVisible();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByText(code)).toHaveCount(0);
});
