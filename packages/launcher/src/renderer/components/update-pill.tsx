import React from "react"

import { Button } from "@renderer/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@renderer/components/ui/dialog"

/**
 * An update offer as a small pill in the title bar, with the full offer one
 * click away in a dialog.
 *
 * The offers used to be whole sentences with their buttons: in the Workspace's
 * tab bar that crowded out the tabs, and on This Computer they floated over
 * the top of the page and covered its title. The pill says what is on offer in
 * two or three words; the dialog says what updating does and asks.
 *
 * A dialog rather than a popover on purpose: the Workspace is a native view
 * drawn over the launcher's page, so anything that drops below the bar is
 * painted over — except a dialog, which takes that view off screen while it is
 * open (see useModalOpen).
 */
export function UpdatePill({
  icon,
  label,
  title,
  description,
  footer,
  open,
  onOpenChange,
  disabled = false,
  testId,
}: {
  icon: React.ReactNode
  /** Two or three words: what is on offer. */
  label: string
  title: string
  description: React.ReactNode
  /** The dialog's actions; the confirming one last. */
  footer: React.ReactNode
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Work is under way and there is nothing to ask: the pill only reports it. */
  disabled?: boolean
  testId?: string
}): React.JSX.Element {
  return (
    <>
      <Button
        variant="outline"
        size="xs"
        className="titlebar-no-drag max-w-56 shrink-0 rounded-full"
        disabled={disabled}
        onClick={() => onOpenChange(true)}
        data-testid={testId}
      >
        {icon}
        <span className="truncate">{label}</span>
      </Button>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>{footer}</DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
