import { test, expect } from "./test";

test("mobile text case toggle persists in URLs and remains independent of the operator", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/lightbox-list?kind=scene");
  await page.getByRole("button", { name: "Filters", exact: true }).tap();
  await page.getByRole("button", { name: "Add first condition" }).tap();
  const condition = page.locator(".filter-condition-shell");
  const field = condition.getByRole("combobox").first();
  await field.tap();
  await page.getByRole("option", { name: /^Details\b/ }).tap();
  await condition.getByRole("textbox").fill("Bright");
  await expect(page).toHaveURL(/fa=/);
  const toggle = condition.getByRole("switch", { name: "Case sensitive" });
  await expect(toggle).not.toBeChecked();
  const ignoreCaseURL = page.url();
  await toggle.tap();
  await expect(toggle).toBeChecked();
  await expect(page).not.toHaveURL(ignoreCaseURL);
  const caseSensitiveURL = page.url();
  await page.reload();
  await page.getByRole("button", { name: "Filters", exact: true }).tap();
  await expect(toggle).toBeChecked();
  await expect(condition.getByRole("textbox")).toHaveValue("Bright");
  await condition.getByRole("combobox").nth(1).tap();
  await page.getByRole("option", { name: "Includes", exact: true }).tap();
  await expect(toggle).toBeChecked();
  await expect(page).not.toHaveURL(caseSensitiveURL);
  await toggle.tap();
  await expect(toggle).not.toBeChecked();
  await page.screenshot({ path: "/tmp/stash-string-case-mobile.png" });
});

for (const kind of ["image", "scene"] as const) {
  for (const width of [390, 1280]) {
    test(`${kind} list retains unfinished filter conditions at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`/lightbox-list?kind=${kind}`);
      await page.getByRole("button", { name: "Filters", exact: true }).tap();
      if (width >= 768) {
        // The sidebar clips its fixed-width contents while opening. Tapping
        // early can make Playwright scroll it horizontally, then miss the
        // button as that scroll offset shrinks before the touch is released.
        await page.getByRole("complementary").evaluate(async (sidebar) => {
          await Promise.all(
            sidebar.getAnimations().map((animation) => animation.finished),
          );
        });
      }
      await page.getByRole("button", { name: "Add first condition" }).tap();
      const conditions = page.locator(".filter-condition-shell");
      await expect(conditions).toHaveCount(1);
      await conditions.first().getByRole("textbox").fill("sample title");
      await expect(page).toHaveURL(/fa=/);
      const appliedURL = page.url();
      const requests = await page.evaluate(() => window.lightboxListRequests);

      await page
        .getByRole("button", { name: "Add condition", exact: true })
        .tap();
      await expect(conditions).toHaveCount(2);
      const field = conditions.nth(1).getByRole("combobox").first();
      await field.tap();
      await expect(field).toHaveAttribute("aria-expanded", "true");
      if (width >= 768) {
        await field.fill("Details");
        await expect(page.getByRole("option")).toHaveCount(1);
      }
      const option = page.getByRole("option", { name: /^Details\b/ });
      if (width < 768) await option.tap();
      else await option.click();
      await expect(field).toHaveAttribute("aria-expanded", "false");
      if (width < 768) await expect(field).toHaveText("Details");
      else await expect(field).toHaveValue("Details");
      await expect(field).toBeFocused();
      await page
        .getByRole("button", { name: "Add subgroup", exact: true })
        .tap();
      await expect(conditions).toHaveCount(3);
      await expect(page).toHaveURL(appliedURL);
      expect(await page.evaluate(() => window.lightboxListRequests)).toEqual(
        requests,
      );

      await conditions.nth(1).getByRole("textbox").fill("sample description");
      await expect(page).not.toHaveURL(appliedURL);
      await expect(conditions).toHaveCount(3);
      await expect(conditions.first().getByRole("textbox")).toHaveValue(
        "sample title",
      );
      await page.getByRole("button", { name: "Clear All", exact: true }).tap();
      await expect(conditions).toHaveCount(0);
      await expect(page).not.toHaveURL(/fa=/);
      await page.getByRole("button", { name: "Add first condition" }).tap();
      await expect(conditions).toHaveCount(1);
      await page.getByRole("button", { name: "Clear All", exact: true }).tap();
      await expect(conditions).toHaveCount(0);
    });
  }
}

test("the mobile filter sheet fits above the on-screen keyboard", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/lightbox-list?kind=scene");
  await page.getByRole("button", { name: "Filters", exact: true }).tap();
  await page.getByRole("button", { name: "Add first condition" }).tap();
  const field = page
    .locator(".filter-condition-shell")
    .getByRole("textbox")
    .first();
  await field.focus();
  // Browsers here have no on-screen keyboard; report one the way iOS does,
  // by shrinking the visual viewport and panning it down.
  for (const offsetTop of [0, 200]) {
    await page.evaluate((top) => {
      const viewport = window.visualViewport;
      if (!viewport) throw new Error("Missing visual viewport");
      Object.defineProperty(viewport, "height", {
        configurable: true,
        get: () => 464,
      });
      Object.defineProperty(viewport, "offsetTop", {
        configurable: true,
        get: () => top,
      });
      viewport.dispatchEvent(new Event("resize"));
      viewport.dispatchEvent(new Event("scroll"));
    }, offsetTop);
    const sheet = page.getByRole("dialog", { name: "Filters", exact: true });
    await expect
      .poll(async () => {
        const box = await sheet.boundingBox();
        return box && [Math.round(box.y), Math.round(box.y + box.height)];
      })
      .toEqual([offsetTop, offsetTop + 464]);
    const box = await field.boundingBox();
    if (!box) throw new Error("Missing filter field");
    expect(box.y).toBeGreaterThanOrEqual(offsetTop);
    expect(box.y + box.height).toBeLessThanOrEqual(offsetTop + 464);
  }
  // Leaving the text field restores the sheet to the bottom even if iOS leaves
  // visualViewport stale after dismissal.
  await field.blur();
  const sheet = page.getByRole("dialog", { name: "Filters", exact: true });
  await expect
    .poll(async () => {
      const box = await sheet.boundingBox();
      return box ? Math.round(box.y + box.height) : null;
    })
    .toBe(844);
});

test("mobile filter drawer uses a normal select and scrolling it does not move the drawer", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/lightbox-list?kind=scene");
  await page.getByRole("button", { name: "Filters", exact: true }).tap();
  const sheet = page.getByRole("dialog", { name: "Filters", exact: true });
  await expect(sheet).toBeVisible();
  await page.getByRole("button", { name: "Add first condition" }).tap();

  const condition = page.locator(".filter-condition-shell");
  const field = condition.getByRole("combobox").first();
  expect(await field.evaluate((el) => el.tagName)).toBe("BUTTON");
  await field.tap();
  await expect(field).toHaveAttribute("aria-expanded", "true");

  const listbox = page.locator('[data-slot="select-content"]');
  await expect(listbox).toBeVisible();
  await expect(listbox.locator("input")).toHaveCount(0);

  // Dragging downward inside the select popup must not drag the background drawer.
  const initialSheetTop = await sheet.evaluate(
    (el) => el.getBoundingClientRect().top,
  );
  const listBox = await listbox.boundingBox();
  if (!listBox) throw new Error("Missing select popup bounding box");
  const lx = listBox.x + listBox.width / 2;
  const ly = listBox.y + 40;
  await page.mouse.move(lx, ly);
  await page.mouse.down();
  await page.mouse.move(lx, ly + 160, { steps: 6 });
  await expect(sheet).not.toHaveAttribute("data-dragging");
  expect(
    Math.round(
      (await sheet.evaluate((el) => el.getBoundingClientRect().top)) -
        initialSheetTop,
    ),
  ).toBe(0);
  await page.mouse.up();

  await page.getByRole("option", { name: /^Details\b/ }).tap();
  await expect(field).toHaveAttribute("aria-expanded", "false");
  await expect(field).toHaveText("Details");

  // Dragging downward inside the filter drawer's scrollable body must not drag the drawer.
  const body = sheet.locator("[data-drawer-no-drag]").first();
  const bodyBox = await body.boundingBox();
  if (!bodyBox) throw new Error("Missing drawer scroll body");
  const bx = bodyBox.x + bodyBox.width / 2;
  const by = bodyBox.y + 40;
  await page.mouse.move(bx, by);
  await page.mouse.down();
  await page.mouse.move(bx, by + 160, { steps: 6 });
  await expect(sheet).not.toHaveAttribute("data-dragging");
  expect(
    Math.round(
      (await sheet.evaluate((el) => el.getBoundingClientRect().top)) -
        initialSheetTop,
    ),
  ).toBe(0);
  await page.mouse.up();
});
