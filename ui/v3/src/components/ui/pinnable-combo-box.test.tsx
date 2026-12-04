// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "react-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PinButton, PinnableComboBox } from "./pinnable-combo-box";

const messages = {
  "actions.pin": "Pin",
  "actions.unpin": "Unpin",
};

const options = [
  { value: "date", label: "Date" },
  { value: "title", label: "Title" },
  { value: "rating", label: "Rating" },
];

let root: Root | undefined;
let container: HTMLElement | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

async function render(node: ReactElement) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <IntlProvider locale="en" messages={messages}>
        {node}
      </IntlProvider>,
    ),
  );
}

it("renders a button-triggered Select without any text input when searchable is false", async () => {
  const onSelect = vi.fn();
  const onPin = vi.fn();
  await render(
    <PinnableComboBox
      aria-label="Sort by"
      searchable={false}
      currentLabel="Date"
      options={options}
      selectedValue="date"
      pinnedValues={["rating"]}
      onSelect={onSelect}
      renderItemAddon={(value, isPinned) => (
        <PinButton pinned={isPinned} onToggle={() => onPin(value)} />
      )}
    />,
  );

  expect(document.querySelector("input")).toBeNull();
  const trigger = document.querySelector<HTMLButtonElement>(
    'button[role="combobox"]',
  );
  expect(trigger).not.toBeNull();
  expect(trigger?.getAttribute("aria-label")).toBe("Sort by");
  expect(trigger?.textContent).toContain("Date");

  await act(async () => {
    trigger?.click();
  });

  expect(document.querySelector("input")).toBeNull();
  const optionEls = [...document.querySelectorAll('[role="option"]')];
  expect(optionEls.map((el) => el.textContent?.trim())).toEqual([
    "Rating",
    "Date",
    "Title",
  ]);

  const pinButton = optionEls[2]?.querySelector<HTMLButtonElement>("button");
  expect(pinButton).not.toBeNull();
  await act(async () => {
    pinButton?.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true }),
    );
    pinButton?.click();
  });
  expect(onPin).toHaveBeenCalledWith("title");
  expect(onSelect).not.toHaveBeenCalled();

  await act(async () => {
    (optionEls[2] as HTMLElement).click();
  });
  expect(onSelect).toHaveBeenCalledWith("title");
});
