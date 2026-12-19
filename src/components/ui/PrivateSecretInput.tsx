import type { ComponentProps } from "react";
import { Input } from "./Input";

/** Leaves the value in the input until the caller sends it through private IPC. */
export function PrivateSecretInput({ revealed = false, ...props }: Omit<ComponentProps<typeof Input>, "type" | "value" | "defaultValue" | "name"> & {
  /** Shows the typed value while the user checks it; it still never leaves the input. */
  revealed?: boolean;
}) {
  return <Input {...props} type={revealed ? "text" : "password"} autoComplete="off" autoCapitalize="none" spellCheck={false} />;
}
