import type { TFunction } from "i18next"
import type { CoreUpdateResult } from "@renderer/types"

/**
 * Why a core update failed, in the user's language when main named the
 * failure; npm's own text otherwise (it is often the only clue there is).
 */
export function coreUpdateError(t: TFunction, result: CoreUpdateResult): string {
  if (result.errorCode === "still_loading_old") {
    return t("settings.updates.coreStillLoadingOld", {
      installed: result.installed || "?",
      loaded: result.version || "?",
    })
  }
  return result.error || ""
}
