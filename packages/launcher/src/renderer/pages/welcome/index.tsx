import React from "react"
import { Globe, Mail, UserPlus } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@renderer/components/ui/button"
import { FieldError } from "@renderer/components/ui/field"
import { Separator } from "@renderer/components/ui/separator"
import { Spinner } from "@renderer/components/ui/spinner"
import { useAccountStore } from "@renderer/store/account"
import { useUiStore } from "@renderer/store/ui"
import { useThemeStore } from "@renderer/store/theme"
import { BrandWordmark } from "@renderer/components/ui-kit"
import previewEnLight from "./assets/workspace-en-light.png"
import previewEnDark from "./assets/workspace-en-dark.png"
import previewZhLight from "./assets/workspace-zh-light.png"
import previewZhDark from "./assets/workspace-zh-dark.png"
import { useBrowserSignIn } from "../workspace/use-browser-sign-in"

/**
 * The signed-out Workspace. Many people download the app without ever visiting
 * the web, so an account leads: the browser sign-in covers Google, GitHub and
 * Apple, both for new accounts and existing ones, and it reuses a session the
 * browser already has, so people coming from the web are not asked twice.
 * Email sign-in and sign-up sit right below it. Joining with a pairing code
 * needs no account at all and stays available as a quiet link at the bottom.
 */
export default function WelcomePage(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const signingIn = useAccountStore((s) => s.signingIn)
  const startBrowserSignIn = useBrowserSignIn()
  const [error, setError] = React.useState<string | null>(null)
  const theme = useThemeStore((s) => s.resolved)
  const preview = i18n.language.startsWith("zh")
    ? theme === "dark" ? previewZhDark : previewZhLight
    : theme === "dark" ? previewEnDark : previewEnLight
  // Connected Workspaces, with its pairing-code dialog open.
  const joinWithCode = (): void => {
    useAccountStore.getState().exitWorkspace()
    useUiStore.getState().requestCreate("workspace")
  }
  const browserSignIn = async (): Promise<void> => {
    setError(null)
    setError(await startBrowserSignIn())
  }

  return (
    <main className="h-full overflow-y-auto bg-background" data-testid="app-welcome">
      {/* One centred container owns the column gap, and keeps it narrow: the
          copy column is sized to its buttons, so any blank band between it and
          the preview reads as a hole, while the outer margins carry the air. */}
      <div className="mx-auto grid min-h-full w-full max-w-7xl items-center gap-10 px-10 py-12 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] lg:gap-6 xl:px-16">
        <section className="flex min-h-[36rem] flex-col justify-center">
          <BrandWordmark className="mb-12 h-auto w-72" />
          <h1 className="m-0 text-3xl leading-tight font-bold tracking-tight text-foreground xl:text-4xl">{t("account.welcome.title")}</h1>
          <p className="mt-5 max-w-md text-sm leading-7 text-muted-foreground">{t("account.welcome.description")}</p>
          <div className="mt-8 flex flex-col gap-2">
            <Button className="h-11 w-full" onClick={() => void browserSignIn()} disabled={signingIn} data-testid="welcome-browser-sign-in">
              {signingIn ? <Spinner className="size-3.5" /> : <Globe className="size-4" />}
              {t(signingIn ? "account.signingIn" : "account.welcome.continueWithBrowser")}
            </Button>
            <p className="text-center text-xs text-muted-foreground">
              {t(signingIn ? "account.signingInHint" : "account.welcome.browserHint")}
              {/* A closed browser tab never calls back, so the wait can be ended here. */}
              {signingIn && (
                <Button variant="link" className="ml-1 h-auto p-0 text-xs" onClick={() => useAccountStore.getState().cancelSignIn()}>
                  {t("account.cancel")}
                </Button>
              )}
            </p>
            {error && <FieldError>{error}</FieldError>}
          </div>
          <div className="my-5 flex items-center gap-3 text-xs text-muted-foreground">
            <Separator className="flex-1" />{t("account.signInPage.or")}<Separator className="flex-1" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Button
              variant="outline"
              className="h-11"
              onClick={() => useAccountStore.getState().openSignIn()}
              disabled={signingIn}
              data-testid="welcome-sign-in"
            >
              <Mail className="size-4" />{t("account.welcome.emailSignIn")}
            </Button>
            <Button
              variant="outline"
              className="h-11"
              onClick={() => useAccountStore.getState().openSignUp()}
              disabled={signingIn}
              data-testid="welcome-sign-up"
            >
              <UserPlus className="size-4" />{t("account.welcome.emailSignUp")}
            </Button>
          </div>
          {/* Joins this computer to a workspace as a device; no account needed. */}
          <p className="mt-8 flex flex-wrap items-center gap-1 text-sm text-muted-foreground">
            {t("account.welcome.hasCode")}
            <Button variant="link" className="h-auto p-0" onClick={joinWithCode} data-testid="welcome-join-code">
              {t("account.welcome.joinWithCode")}
            </Button>
          </p>
        </section>
        <section className="hidden min-w-0 flex-col justify-center lg:flex" aria-label={t("account.welcome.previewLabel")}>
          <figure className="m-0">
            {/* Generated from the shared web app. See scripts/render-workspace-preview.mjs. */}
            <div className="overflow-hidden rounded-xl border border-border/80 bg-background shadow-lg">
              <img src={preview} width={2240} height={1560} className="block h-auto w-full select-none" alt={t("account.welcome.previewLabel")} draggable={false} />
            </div>
            <figcaption className="mt-4 text-center text-xs text-muted-foreground">{t("account.welcome.previewCaption")}</figcaption>
          </figure>
        </section>
      </div>
    </main>
  )
}
