import type * as React from "react";
import {
  AlertDialog as AlertDialogPrimitive,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent as AlertDialogContentPrimitive,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@ui-sdk/react/alert-dialog";

import { cn } from "@/lib/utils";
import {
  type ShortcutOverlayRootProps,
  useOverlayOpenState,
} from "@/components/shortcut-provider";
import {
  type OpenChangeArgs,
  type OverlayFocus,
  overlayFocus,
  useOverlayContainerElement,
} from "./overlay-container";

type AlertDialogRootProps = React.ComponentProps<typeof AlertDialogPrimitive> &
  ShortcutOverlayRootProps;

function AlertDialog({
  open,
  defaultOpen,
  onOpenChange,
  blocksListShortcuts,
  ...props
}: AlertDialogRootProps) {
  const container = useOverlayContainerElement();
  const overlayProps = useOverlayOpenState<
    OpenChangeArgs<AlertDialogRootProps>
  >({
    open,
    defaultOpen,
    onOpenChange,
    blocksListShortcuts,
  });

  return (
    <AlertDialogPrimitive container={container} {...overlayProps} {...props} />
  );
}

function AlertDialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogBackdrop>) {
  return <AlertDialogBackdrop className={className} {...props} />;
}

type AlertDialogContentProps = Omit<
  React.ComponentProps<typeof AlertDialogContentPrimitive>,
  "children" | "initialFocus" | "finalFocus"
> & {
  children?: React.ReactNode;
  overlayClassName?: string;
  initialFocus?: OverlayFocus;
  finalFocus?: OverlayFocus;
};

function AlertDialogContent({
  className,
  overlayClassName,
  children,
  initialFocus,
  finalFocus,
  ...props
}: AlertDialogContentProps) {
  return (
    <>
      <AlertDialogOverlay className={overlayClassName} />
      <AlertDialogContentPrimitive
        className={className}
        initialFocus={overlayFocus(initialFocus)}
        finalFocus={overlayFocus(finalFocus)}
        {...props}
      >
        {children}
      </AlertDialogContentPrimitive>
    </>
  );
}

function AlertDialogHeader({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn("flex flex-col gap-2", className)}
      {...props}
    />
  );
}

function AlertDialogFooter({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className,
      )}
      {...props}
    />
  );
}

export {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogOverlay,
  AlertDialogTitle,
  AlertDialogTrigger,
};
