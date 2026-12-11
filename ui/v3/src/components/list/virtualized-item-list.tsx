import React, {
  useContext,
  useRef,
  useState,
  useLayoutEffect,
  useMemo,
  useCallback,
  useEffect,
} from "react";
import { useIntl } from "react-intl";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { IHasID } from "@/utils/data";
import { cn } from "@/lib/utils";
import { DisplayMode } from "@/models/list-filter/types";
import { Skeleton } from "@/components/ui/skeleton";
import { ListScrollContext } from "./list-scroll-context";
import { useListActivity } from "./list-activity-context";
import { shouldAdjustVirtualizedListScrollPosition } from "./list-scroll-state";
import { useCardAspect } from "./card-aspect-context";
import {
  listMeasurementsCache,
  matchesListMeasurements,
} from "./list-virtualizer-measurements";

// ── Skeleton card ─────────────────────────────────────────────────────────────

function SkeletonCard({
  isPortrait,
  isDetails,
}: {
  isPortrait?: boolean;
  isDetails?: boolean;
}) {
  return (
    <div
      className={cn(
        "entity-card relative overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10 flex",
        isDetails ? "flex-row" : "flex-col",
      )}
    >
      <Skeleton
        className={cn(
          "shrink-0 rounded-none",
          isDetails
            ? "w-32 self-stretch"
            : cn("w-full", isPortrait ? "aspect-[2/3]" : "aspect-video"),
        )}
      />
      <div className="entity-card-body flex flex-col gap-2 px-3 py-2.5 flex-1">
        <Skeleton className="h-3.5 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
      </div>
    </div>
  );
}

interface MemoCardProps<TItem extends IHasID> {
  item: TItem;
  isMobile: boolean;
  isSelected: boolean;
  onSelectChange?: (id: string, selected: boolean, shiftKey: boolean) => void;
  onCardPreviewClick?: (item: TItem, allItems: TItem[], index: number) => void;
  allItems: TItem[];
  index: number;
  renderCard: (
    item: TItem,
    isMobile: boolean,
    selected: boolean,
    onSelectedChanged: (selected: boolean, shiftKey: boolean) => void,
    onPreviewClick?: () => void,
  ) => React.ReactNode;
}

function MemoCardInner<TItem extends IHasID>({
  item,
  isMobile,
  isSelected,
  onSelectChange,
  onCardPreviewClick,
  allItems,
  index,
  renderCard,
}: MemoCardProps<TItem>) {
  const onSelectedChanged = useCallback(
    (selected: boolean, shiftKey: boolean) =>
      onSelectChange?.(item.id, selected, shiftKey),
    [item.id, onSelectChange],
  );
  const onPreviewClick = useMemo(
    () =>
      onCardPreviewClick
        ? () => onCardPreviewClick(item, allItems, index)
        : undefined,
    [onCardPreviewClick, item, index, allItems],
  );
  return (
    <>
      {renderCard(
        item,
        isMobile,
        isSelected,
        onSelectedChanged,
        onPreviewClick,
      )}
    </>
  );
}
// React.memo erases the generic; reassert it via a casted function signature.
const MemoCard = React.memo(MemoCardInner) as <TItem extends IHasID>(
  props: MemoCardProps<TItem>,
) => React.ReactElement;

// ── VirtualizedItemList ───────────────────────────────────────────────────────
// Row-level virtualizer for grid + details modes. Only the rows whose Y range
// overlaps the scroll viewport (plus a small overscan) mount their cards, so
// a 40-item page mounts ~6–10 cards instead of all 40. This both speeds up
// initial reconcile (back-nav from detail pages no longer waits for 40 cards
// to mount) and keeps interactions smooth as the user scrolls.
//
// Wall mode uses a separate justified-row layout in `PhotoAlbumWall`.

// Min card width for grid mode (auto-fill semantics) per zoom index.
const GRID_MIN_PX = [420, 320, 240, 180, 140] as const;

interface VirtualizedItemListProps<TItem extends IHasID> {
  displayMode: DisplayMode;
  mobileGridCols: 1 | 2;
  zoomIndex: number;
  isMobile: boolean;
  cardIsPortrait?: boolean;
  renderCardLayout?: (item: TItem, isMobile: boolean) => React.ReactNode;
  isLoading: boolean;
  itemsPerPage: number;
  preserveScrollDuringRefill: boolean;
  items: TItem[];
  selectedIds?: ReadonlySet<string>;
  onSelectChange?: (id: string, selected: boolean, shiftKey: boolean) => void;
  onCardPreviewClick?: (item: TItem, allItems: TItem[], index: number) => void;
  renderCard: (
    item: TItem,
    isMobile: boolean,
    selected: boolean,
    onSelectedChanged: (selected: boolean, shiftKey: boolean) => void,
    onPreviewClick?: () => void,
  ) => React.ReactNode;
}

export function VirtualizedItemList<TItem extends IHasID>({
  displayMode,
  mobileGridCols,
  zoomIndex,
  isMobile,
  cardIsPortrait,
  renderCardLayout,
  isLoading,
  itemsPerPage,
  preserveScrollDuringRefill,
  items,
  selectedIds,
  onSelectChange,
  onCardPreviewClick,
  renderCard,
}: VirtualizedItemListProps<TItem>) {
  const isActive = useListActivity();
  // EntityList provides the scroll element and cached offset through context.
  // Null on the first commit, populated on the second; the virtualizer
  // computes 0 rows on the first commit and the actual rows on the second.
  const scrollContext = useContext(ListScrollContext);
  const scrollEl = scrollContext?.element ?? null;
  const gap = isMobile ? 8 : 16;
  const pad = isMobile ? 8 : 16;
  const [scrollMargin, setScrollMargin] = useState(0);
  const cardAspect = useCardAspect();
  const { locale } = useIntl();
  const fontsWereLoadingRef = useRef(
    typeof document !== "undefined" &&
      !!document.fonts &&
      document.fonts.status !== "loaded",
  );
  const [fontRevision, setFontRevision] = useState(0);
  useEffect(() => {
    const fonts = document.fonts;
    if (!fonts) return;
    let active = true;
    const loaded = () => {
      if (!active) return;
      fontsWereLoadingRef.current = false;
      setFontRevision((revision) => revision + 1);
    };
    fonts.addEventListener("loadingdone", loaded);
    // WebKit can resolve document.fonts.ready without dispatching loadingdone
    // for initial @font-face loads, or finish between layout and this effect.
    if (fontsWereLoadingRef.current || fonts.status !== "loaded") {
      void fonts.ready.then(loaded);
    }
    return () => {
      active = false;
      fonts.removeEventListener("loadingdone", loaded);
    };
  }, []);
  const measurementKey = JSON.stringify([
    scrollContext?.restorationKey,
    displayMode,
    zoomIndex,
    isMobile,
    mobileGridCols,
    cardIsPortrait,
    cardAspect,
  ]);
  const savedMeasurements = useMemo(
    () => listMeasurementsCache.get(measurementKey),
    [measurementKey],
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(
    savedMeasurements?.width ?? 0,
  );
  const itemIds = useMemo(() => items.map((item) => item.id), [items]);
  const measurements =
    savedMeasurements &&
    matchesListMeasurements(
      savedMeasurements,
      containerWidth,
      isLoading ? undefined : itemIds,
    )
      ? savedMeasurements
      : undefined;

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!isActive || !el) return;
    let rafId: number | undefined;
    const syncNow = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setContainerWidth((prev) => (prev === w ? prev : w));
      if (scrollEl && el.getClientRects().length) {
        const nextMargin =
          el.getBoundingClientRect().top -
          scrollEl.getBoundingClientRect().top +
          scrollEl.scrollTop -
          scrollEl.clientTop +
          pad;
        setScrollMargin((prev) => (prev === nextMargin ? prev : nextMargin));
      }
    };
    const scheduleSync = () => {
      if (rafId !== undefined) return;
      rafId = requestAnimationFrame(() => {
        rafId = undefined;
        syncNow();
      });
    };
    syncNow();
    const ro = new ResizeObserver(scheduleSync);
    // The list can follow a tall, asynchronously sized profile header. Watch
    // its containing blocks as well as its width so the offset stays current.
    let ancestor: HTMLElement | null = el;
    while (ancestor) {
      ro.observe(ancestor);
      if (ancestor === scrollEl) break;
      ancestor = ancestor.parentElement;
    }
    return () => {
      ro.disconnect();
      if (rafId !== undefined) cancelAnimationFrame(rafId);
    };
  }, [isActive, scrollEl, pad]);

  const isDetails = displayMode === DisplayMode.Details;
  const lanes = useMemo(() => {
    if (isDetails) return 1;
    if (isMobile) return mobileGridCols;
    if (containerWidth === 0) return 1;
    const inner = Math.max(0, containerWidth - pad * 2);
    const minPx = GRID_MIN_PX[Math.max(0, Math.min(4, zoomIndex))] ?? 240;
    // CSS grid auto-fill formula: floor((inner + gap) / (minPx + gap))
    return Math.max(1, Math.floor((inner + gap) / (minPx + gap)));
  }, [
    isDetails,
    isMobile,
    mobileGridCols,
    containerWidth,
    zoomIndex,
    gap,
    pad,
  ]);

  // Only visible rows mount, so a loading page can retain its full geometry.
  // Capping its count would clamp the restored offset and briefly measure
  // unrelated real rows when the data replaces the skeletons.
  const total = isLoading
    ? (measurements?.itemIds.length ?? itemsPerPage)
    : items.length;
  const rowCount = lanes > 0 ? Math.ceil(total / lanes) : 0;

  // Text wrapping and natural preview orientation are known before any media
  // loads. Measure their lightweight layouts in one pre-paint pass, then remove
  // them. This also gives restoration the full page height on its first commit.
  const layoutIdentity = useMemo(
    () => ({
      items,
      renderCardLayout,
      measurementKey,
      containerWidth,
      locale,
      fontRevision,
    }),
    [
      items,
      renderCardLayout,
      measurementKey,
      containerWidth,
      locale,
      fontRevision,
    ],
  );
  const [measuredLayout, setMeasuredLayout] = useState<{
    identity: typeof layoutIdentity;
    rows: number[];
  }>();
  // Keep interactive cards mounted while metadata, fonts, or container width
  // change on the same page. Remeasuring must not unmount media or cancel an
  // in-progress long press.
  const previousLayout = measuredLayout?.identity;
  const sameItems =
    !!previousLayout &&
    previousLayout.measurementKey === measurementKey &&
    previousLayout.items.length === items.length &&
    previousLayout.items.every((item, index) => item.id === items[index]?.id);
  const samePage =
    sameItems && previousLayout.containerWidth === containerWidth;
  const rowSizes = samePage ? measuredLayout?.rows : undefined;
  const measuring =
    isActive &&
    !isLoading &&
    !!renderCardLayout &&
    previousLayout !== layoutIdentity;
  useLayoutEffect(() => {
    if (!measuring || !containerWidth) return;
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      // Kept-mounted tabs can receive data/font/URL updates while hidden.
      // Wait for actual layout instead of retaining zero-height rows.
      if (!el.getClientRects().length) return;
      const rows = Array.from(
        el.querySelectorAll<HTMLElement>("[data-measure-row]"),
        (row) => row.getBoundingClientRect().height,
      );
      if (rows.length !== rowCount || rows.some((height) => height <= 0))
        return;
      setMeasuredLayout({ identity: layoutIdentity, rows });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measuring, containerWidth, layoutIdentity, rowCount]);

  // Custom cards without a lightweight layout retain an aspect-aware estimate.
  const estimateSize = useCallback(
    (index: number) => {
      if (rowSizes?.[index] !== undefined) return rowSizes[index];
      // Reuse measured rows above the viewport as well as the scroll offset;
      // estimates alone would put the returning cards at different positions.
      const savedSize = measurements?.rows[index]?.size;
      if (savedSize !== undefined) return savedSize;
      if (isDetails) return 96;
      if (containerWidth === 0 || lanes === 0) return 280;
      const inner = Math.max(0, containerWidth - pad * 2);
      const colWidth = (inner - gap * (lanes - 1)) / lanes;
      const portrait =
        cardAspect === "auto" ? cardIsPortrait : cardAspect === "portrait";
      const aspectH = portrait ? colWidth * 1.5 : colWidth * 0.5625;
      return Math.round(aspectH + 80) + gap;
    },
    [
      rowSizes,
      measurements,
      isDetails,
      containerWidth,
      lanes,
      gap,
      pad,
      cardIsPortrait,
      cardAspect,
    ],
  );

  // Key rows by page/lanes/item slice — omit containerWidth so resizing or
  // toggling the filter sidebar updates geometry without unmounting/remounting
  // every visible card and aborting active media loads.
  const getRowKey = useCallback(
    (index: number) =>
      isLoading && measurements?.rows[index]
        ? measurements.rows[index].key
        : `${index}|${measurementKey}|${lanes}|${itemIds
            .slice(index * lanes, (index + 1) * lanes)
            .join(",")}`,
    [isLoading, measurements, measurementKey, lanes, itemIds],
  );

  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count: rowCount,
    getItemKey: getRowKey,
    getScrollElement: () => scrollEl,
    scrollMargin,
    initialOffset: scrollContext?.initialOffset,
    initialMeasurementsCache: measurements?.rows,
    estimateSize,
    overscan: 2,
    measureElement:
      typeof ResizeObserver !== "undefined"
        ? (el, _entry, instance) => {
            // Skeletons and hidden panels must not overwrite real geometry.
            if (isActive && !isLoading) {
              const height = el.getBoundingClientRect().height;
              if (height > 0) return height;
            }
            return (
              instance.measurementsCache[Number(el.dataset.index)]?.size ??
              estimateSize(Number(el.dataset.index))
            );
          }
        : undefined,
  });
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (
    item,
    _delta,
    instance,
  ) =>
    shouldAdjustVirtualizedListScrollPosition(
      item.start,
      instance.scrollOffset ?? 0,
      instance.isScrolling,
      preserveScrollDuringRefill,
      instance.scrollElement?.scrollTop ?? 0,
    );

  // The route can stay mounted when its URL or layout changes. Seed those
  // rows from the matching snapshot too, and discard incompatible geometry.
  const layoutRevision = useRef<{
    measurementKey: string;
    containerWidth: number;
    hasMeasurements: boolean;
    rowSizes: number[] | undefined;
  } | null>(null);
  useLayoutEffect(() => {
    const prev = layoutRevision.current;
    if (
      !isActive ||
      (prev &&
        prev.measurementKey === measurementKey &&
        prev.containerWidth === containerWidth &&
        prev.hasMeasurements === !!measurements &&
        prev.rowSizes === rowSizes)
    )
      return;
    layoutRevision.current = {
      measurementKey,
      containerWidth,
      hasMeasurements: !!measurements,
      rowSizes,
    };
    virtualizer.measure();
    containerRef.current
      ?.querySelectorAll<HTMLDivElement>("[data-index]")
      .forEach((row) => {
        virtualizer.measureElement(row);
      });
  }, [
    isActive,
    measurementKey,
    containerWidth,
    measurements,
    rowSizes,
    virtualizer,
  ]);

  useLayoutEffect(() => {
    if (
      !isActive ||
      !scrollContext ||
      isLoading ||
      measuring ||
      preserveScrollDuringRefill ||
      !containerWidth
    )
      return;
    listMeasurementsCache.set(measurementKey, {
      width: containerWidth,
      itemIds,
      rows: virtualizer.measurementsCache.slice(),
    });
  }, [
    isActive,
    scrollContext,
    isLoading,
    measuring,
    preserveScrollDuringRefill,
    containerWidth,
    measurementKey,
    itemIds,
    virtualizer,
  ]);

  // A width change invalidates row estimates before the new layout is
  // measured. Retain the last full height until then so shorter estimates
  // cannot clamp a scroll position near the bottom of the page.
  const spacerRows = rowSizes ?? (measuring ? measuredLayout?.rows : undefined);
  const totalSize = spacerRows
    ? spacerRows.reduce((height, row) => height + row, 0)
    : virtualizer.getTotalSize();
  // Keep visible cards mounted during same-page width remeasurement instead of
  // unmounting the entire grid on sidebar toggles / window resizes.
  const virtualRows =
    measuring && !rowSizes && !sameItems ? [] : virtualizer.getVirtualItems();
  const rowStyle: React.CSSProperties = {
    paddingBottom: gap,
    display: isDetails ? "flex" : "grid",
    flexDirection: isDetails ? "column" : undefined,
    gridTemplateColumns: !isDetails
      ? `repeat(${lanes}, minmax(0, 1fr))`
      : undefined,
    columnGap: !isDetails ? gap : undefined,
  };

  return (
    <div
      ref={containerRef}
      style={{ paddingLeft: pad, paddingRight: pad, paddingTop: pad }}
    >
      {/* Spacer establishes the scrollable height; rows are absolute-positioned within. */}
      <div
        style={{
          position: "relative",
          // Keep the spacer during measurement too. Removing the temporary
          // rows from an auto-height spacer can briefly collapse the list and
          // clamp WebKit's scroll position before the measured height commits.
          height: totalSize + pad,
          paddingBottom: measuring ? pad : undefined,
          width: "100%",
        }}
      >
        {measuring && (
          <div aria-hidden="true" inert className="invisible">
            {Array.from({ length: rowCount }, (_, row) => (
              <div key={row} data-measure-row style={rowStyle}>
                {items.slice(row * lanes, (row + 1) * lanes).map((item) => (
                  <React.Fragment key={item.id}>
                    {renderCardLayout?.(item, isMobile)}
                  </React.Fragment>
                ))}
              </div>
            ))}
          </div>
        )}
        {virtualRows.map((vRow) => {
          const rowStart = vRow.index * lanes;
          const rowEnd = Math.min(rowStart + lanes, total);
          return (
            <div
              key={vRow.key}
              data-index={vRow.index}
              ref={virtualizer.measureElement}
              style={{
                ...rowStyle,
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                transform: `translateY(${vRow.start - scrollMargin}px)`,
              }}
            >
              {Array.from({ length: rowEnd - rowStart }).map((_, i) => {
                const idx = rowStart + i;
                if (isLoading) {
                  return (
                    <SkeletonCard
                      key={idx}
                      isPortrait={
                        cardAspect === "auto"
                          ? cardIsPortrait
                          : cardAspect === "portrait"
                      }
                      isDetails={isDetails}
                    />
                  );
                }
                const item = items[idx];
                if (!item) return null;
                return (
                  <MemoCard<TItem>
                    key={item.id}
                    item={item}
                    isMobile={isMobile}
                    isSelected={selectedIds?.has(item.id) ?? false}
                    onSelectChange={onSelectChange}
                    onCardPreviewClick={onCardPreviewClick}
                    allItems={items}
                    index={idx}
                    renderCard={renderCard}
                  />
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
