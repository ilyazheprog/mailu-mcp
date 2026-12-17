import { assert } from "./errors.js";

export type DeleteMode = "deny" | "trash" | "full";
export function deleteMode(input: unknown): DeleteMode {
  assert(
    input === "deny" || input === "trash" || input === "full",
    "CONFIG_ERROR",
    "Deletion policy must be deny, trash or full.",
  );
  return input;
}

export function startupGrants(
  args: string[],
  profile: string | undefined,
  mode: DeleteMode,
) {
  let send = false,
    remove = false;
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    assert(
      profile && args[i + 1] === profile,
      "CONFIG_ERROR",
      "Unsigned flags require the exact selected mailbox profile name.",
    );
    if (flag === "--allow-unsigned-send" && !send) send = true;
    else if (flag === "--allow-unsigned-delete" && !remove && mode !== "deny")
      remove = true;
    else
      assert(
        false,
        "CONFIG_ERROR",
        "Unknown, duplicate or prohibited permission flag.",
      );
  }
  return { send, remove };
}
