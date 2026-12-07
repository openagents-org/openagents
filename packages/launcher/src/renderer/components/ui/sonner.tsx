import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "lucide-react"
import { Toaster as Sonner, type ToasterProps } from "sonner"

import { useThemeStore } from "@renderer/store/theme"

// Sonner sets `background` as a shorthand, so the surface needs `!`.
const NEUTRAL = "bg-popover! text-popover-foreground! border-border!"

/**
 * Deviates from the stock shadcn file in one way: the theme comes from the
 * launcher's own store rather than `next-themes` — this is Electron, not
 * Next, and the store already resolves `system` down to a concrete
 * light/dark value.
 *
 * Every type sits on the same neutral surface and only its icon carries the
 * status colour, as the Workspace's toasts do. Main repeats launcher toasts
 * inside the Workspace (see useToast), where they are drawn by the
 * Workspace's own Toaster: two looks for one message read as two different
 * apps. A tinted surface also coloured a long error's text red, which made
 * it the hardest toast to read.
 */
const Toaster = ({ ...props }: ToasterProps): React.JSX.Element => {
  const resolved = useThemeStore((s) => s.resolved)

  return (
    <Sonner
      theme={resolved}
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      className="toaster group [&_[data-type=success]_[data-icon]]:text-success [&_[data-type=info]_[data-icon]]:text-info [&_[data-type=warning]_[data-icon]]:text-warning [&_[data-type=error]_[data-icon]]:text-destructive"
      toastOptions={{
        classNames: {
          toast: NEUTRAL,
          success: NEUTRAL,
          error: NEUTRAL,
          warning: NEUTRAL,
          info: NEUTRAL,
          title: "text-inherit!",
          description: "text-muted-foreground!",
        },
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      {...props}
    />
  )
}

export { Toaster }
