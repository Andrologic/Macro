import type { ComponentProps } from "react";
import { Input } from "./Input";

/** Leaves the value in the input until the caller sends it through private IPC. */
export function PrivateSecretInput(props: Omit<ComponentProps<typeof Input>, "type" | "value" | "defaultValue" | "name">) {
  return <Input {...props} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} />;
}
