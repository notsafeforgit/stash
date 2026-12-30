import React from "react";
import { Pin } from "lucide-react";
import { cn } from "@/lib/utils";
import { useIntl } from "react-intl";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxSeparator,
} from "@/components/ui/combobox";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// ── Pin button ────────────────────────────────────────────────────────────────

export interface PinButtonProps {
  pinned: boolean;
  onToggle: () => void;
  pinnedTitle?: string;
  unpinnedTitle?: string;
}

export function PinButton({
  pinned,
  onToggle,
  pinnedTitle,
  unpinnedTitle,
}: PinButtonProps) {
  const intl = useIntl();
  const title = pinned
    ? (pinnedTitle ?? intl.formatMessage({ id: "actions.unpin" }))
    : (unpinnedTitle ?? intl.formatMessage({ id: "actions.pin" }));
  return (
    <Button
      type="button"
      variant={pinned ? "secondary" : "ghost"}
      size="icon-xs"
      title={title}
      aria-label={title}
      aria-pressed={pinned}
      onPointerDown={(e) => {
        e.stopPropagation();
        e.preventDefault();
      }}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      <Pin className={cn("transition-transform", !pinned && "rotate-45")} />
    </Button>
  );
}

// ── PinnableComboBox ──────────────────────────────────────────────────────────

export interface PinnableComboBoxOption {
  value: string;
  label: string;
}

export interface PinnableComboBoxProps {
  id?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  /** Displayed in the trigger. Derived automatically from the selected option;
   *  kept for call-site compatibility. */
  currentLabel: string;
  options: PinnableComboBoxOption[];
  selectedValue: string;
  searchPlaceholder?: string;
  pinnedValues?: string[];
  pinnedSectionLabel?: string;
  allSectionLabel?: string;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "end" | "center";
  disabled?: boolean;
  triggerClassName?: string;
  contentClassName?: string;
  /** Number of items visible before the list scrolls. Default: 8. */
  visibleItems?: number;
  /** When false, renders a button-triggered Select so touch devices don't open the keyboard. */
  searchable?: boolean;
  renderItemAddon?: (value: string, isPinned: boolean) => React.ReactNode;
  onSelect: (value: string) => void;
}

export function PinnableComboBox({
  id,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  currentLabel,
  options,
  selectedValue,
  searchPlaceholder = "Search…",
  pinnedValues,
  pinnedSectionLabel = "Pinned",
  allSectionLabel,
  side,
  align = "start",
  disabled,
  triggerClassName,
  contentClassName,
  visibleItems: _visibleItems,
  searchable = true,
  renderItemAddon,
  onSelect,
}: PinnableComboBoxProps) {
  const [query, setQuery] = React.useState("");
  const [open, setOpen] = React.useState(false);

  // Numeric collation so "20"/"40"/"60"/"100" order numerically, while
  // regular string labels still sort alphabetically.
  const sorted = [...options].sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { numeric: true }),
  );
  const q = query.trim().toLowerCase();
  const filtered = q
    ? sorted.filter((o) => o.label.toLowerCase().includes(q))
    : sorted;
  const pinned = pinnedValues?.length
    ? filtered.filter((o) => pinnedValues.includes(o.value))
    : [];
  const unpinned = pinnedValues?.length
    ? filtered.filter((o) => !pinnedValues.includes(o.value))
    : filtered;

  if (!searchable) {
    const selectedLabel =
      options.find((o) => o.value === selectedValue)?.label ?? currentLabel;
    return (
      <Select
        value={selectedValue}
        disabled={disabled}
        onValueChange={(v) => {
          if (typeof v === "string") onSelect(v);
        }}
      >
        <SelectTrigger
          id={id}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          className={cn("min-h-11 w-full", triggerClassName)}
        >
          <SelectValue>{selectedLabel}</SelectValue>
        </SelectTrigger>
        <SelectContent
          side={side}
          align={align}
          alignItemWithTrigger={false}
          className={cn(
            "no-scrollbar max-h-[min(18rem,calc(var(--available-height)-1rem))] overflow-y-auto overscroll-contain touch-pan-y",
            contentClassName,
          )}
        >
          {pinned.length > 0 && (
            <>
              <SelectGroup>
                <SelectGroupLabel>{pinnedSectionLabel}</SelectGroupLabel>
                {pinned.map((option) =>
                  renderSelectItem(option, pinnedValues, renderItemAddon),
                )}
              </SelectGroup>
              <SelectSeparator />
            </>
          )}
          <SelectGroup>
            {allSectionLabel && (
              <SelectGroupLabel>{allSectionLabel}</SelectGroupLabel>
            )}
            {unpinned.map((option) =>
              renderSelectItem(option, pinnedValues, renderItemAddon),
            )}
          </SelectGroup>
        </SelectContent>
      </Select>
    );
  }

  return (
    <Combobox
      value={selectedValue}
      onValueChange={(v: string | null) => {
        if (v !== null) onSelect(v);
      }}
      onInputValueChange={(v: string) => setQuery(v)}
      filter={false}
      onOpenChange={(nextOpen, details) => {
        setOpen(nextOpen);
        // Typing can open the popup after the input callback has set its query.
        // Clearing it here would show every option while the typed text remains.
        if (nextOpen && details.reason !== "input-change") setQuery("");
      }}
      itemToStringLabel={(v: string | null) =>
        options.find((o) => o.value === v)?.label ??
        (v === selectedValue ? currentLabel : String(v))
      }
    >
      <ComboboxInput
        id={id}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        placeholder={
          open ? searchPlaceholder : currentLabel || searchPlaceholder
        }
        showTrigger
        disabled={disabled}
        className={triggerClassName}
      />
      <ComboboxContent side={side} align={align} className={contentClassName}>
        <ComboboxList>
          {pinned.length > 0 && (
            <>
              <ComboboxGroup>
                <ComboboxGroupLabel>{pinnedSectionLabel}</ComboboxGroupLabel>
                {pinned.map((option) =>
                  renderItem(option, pinnedValues, renderItemAddon),
                )}
              </ComboboxGroup>
              <ComboboxSeparator />
            </>
          )}
          <ComboboxGroup>
            {allSectionLabel && (
              <ComboboxGroupLabel>{allSectionLabel}</ComboboxGroupLabel>
            )}
            {unpinned.map((option) =>
              renderItem(option, pinnedValues, renderItemAddon),
            )}
          </ComboboxGroup>
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

function renderItem(
  option: PinnableComboBoxOption,
  pinnedValues: string[] | undefined,
  renderItemAddon: PinnableComboBoxProps["renderItemAddon"],
) {
  const isPinned = pinnedValues?.includes(option.value) ?? false;
  return (
    <ComboboxItem key={option.value} value={option.value} label={option.label}>
      <span className="min-w-0 flex-1 truncate">{option.label}</span>
      {renderItemAddon?.(option.value, isPinned)}
    </ComboboxItem>
  );
}

function renderSelectItem(
  option: PinnableComboBoxOption,
  pinnedValues: string[] | undefined,
  renderItemAddon: PinnableComboBoxProps["renderItemAddon"],
) {
  const isPinned = pinnedValues?.includes(option.value) ?? false;
  return (
    <SelectItem key={option.value} value={option.value} label={option.label}>
      <span className="min-w-0 flex-1 truncate">{option.label}</span>
      {renderItemAddon?.(option.value, isPinned)}
    </SelectItem>
  );
}
