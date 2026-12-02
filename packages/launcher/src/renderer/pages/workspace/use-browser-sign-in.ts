import { useTranslation } from "react-i18next"
import { useAccountStore } from "@renderer/store/account"
import { accountError } from "@renderer/lib/account-errors"
import { capture } from "@renderer/lib/analytics"

/**
 * Google, GitHub and Apple sign-in, which happens in the browser. A browser
 * that is already signed in on the web hands its session straight back, so
 * people coming from the web do not sign in twice.
 *
 * Resolves to a message to show, or null when the sign-in went through.
 */
export function useBrowserSignIn(): () => Promise<string | null> {
  const { t } = useTranslation()
  return async () => {
    const store = useAccountStore.getState()
    if (await store.signIn()) {
      capture("sign_in", { method: "browser" })
      return null
    }
    const message = accountError(useAccountStore.getState().error, t)
    useAccountStore.getState().clearError()
    return message
  }
}
